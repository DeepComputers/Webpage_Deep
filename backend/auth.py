import hmac
import json
import logging
import re
import time
import urllib.request
from typing import Any, Optional

import jwt
from cryptography.x509 import load_pem_x509_certificate
from fastapi import Header, HTTPException, status

from backend.config import ADMIN_ALLOWED_EMAILS, ADMIN_MASTER_KEY, FIREBASE_PROJECT_ID

logger = logging.getLogger("deep_computers.auth")

_token_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_certs_cache: tuple[float, dict[str, Any]] = (0.0, {})
GOOGLE_CERTS_URL = (
    "https://www.googleapis.com/robot/v1/metadata/x509/"
    "securetoken@system.gserviceaccount.com"
)

# Optional Firebase Admin SDK initialization
firebase_available = False
try:
    import firebase_admin
    from firebase_admin import auth as fb_auth

    try:
        firebase_admin.get_app()
        firebase_available = True
    except ValueError:
        try:
            firebase_admin.initialize_app(options={"projectId": FIREBASE_PROJECT_ID})
            firebase_available = True
        except Exception as e:
            logger.info("Firebase Admin running in JWKS direct verify mode: %s", e)
except ImportError:
    fb_auth = None
    logger.info("firebase_admin package not installed; using Google X.509 JWKS verification.")


def _fetch_google_public_keys() -> dict[str, Any]:
    """Fetches and caches Google's X.509 public keys for Firebase ID token verification."""
    global _certs_cache
    now = time.time()
    expires_at, keys = _certs_cache
    if keys and now < expires_at:
        return keys

    req = urllib.request.Request(GOOGLE_CERTS_URL, headers={"User-Agent": "DeepComputers/2.0"})
    with urllib.request.urlopen(req, timeout=8) as resp:
        raw = json.loads(resp.read().decode("utf-8"))
        cache_control = resp.headers.get("Cache-Control", "")
        max_age = 3600
        m = re.search(r"max-age=(\d+)", cache_control)
        if m:
            max_age = max(60, int(m.group(1)))

    parsed_keys: dict[str, Any] = {}
    for kid, pem in raw.items():
        cert = load_pem_x509_certificate(pem.encode("utf-8"))
        parsed_keys[kid] = cert.public_key()

    _certs_cache = (now + max_age, parsed_keys)
    return parsed_keys


def _verify_firebase_jwt(token: str) -> dict[str, Any]:
    """Cryptographically verifies a Firebase ID token (RS256 signature + claims)."""
    if firebase_available and fb_auth is not None:
        try:
            return fb_auth.verify_id_token(token, check_revoked=False)
        except Exception as exc:
            # If firebase_admin fails due to network/transport, fall through only for cert fetch;
            # invalid signatures/expired tokens must still fail.
            logger.debug("firebase_admin.verify_id_token failed: %s", exc)

    header = jwt.get_unverified_header(token)
    kid = header.get("kid")
    alg = header.get("alg")
    if alg != "RS256" or not kid:
        raise ValueError("Invalid JWT header algorithm or key ID.")

    keys = _fetch_google_public_keys()
    public_key = keys.get(kid)
    if public_key is None:
        # Force refresh once in case of key rotation
        global _certs_cache
        _certs_cache = (0.0, {})
        keys = _fetch_google_public_keys()
        public_key = keys.get(kid)
        if public_key is None:
            raise ValueError("Unknown signing key ID.")

    expected_issuer = f"https://securetoken.google.com/{FIREBASE_PROJECT_ID}"
    return jwt.decode(
        token,
        public_key,
        algorithms=["RS256"],
        audience=FIREBASE_PROJECT_ID,
        issuer=expected_issuer,
        options={"require": ["exp", "iat", "sub", "aud", "iss"]},
    )


def _authorize_claims(payload: dict[str, Any]) -> dict[str, Any]:
    """Extracts user identity and enforces optional admin email allowlist."""
    email = (payload.get("email") or "").strip()
    if ADMIN_ALLOWED_EMAILS:
        if not email or email.lower() not in ADMIN_ALLOWED_EMAILS:
            if payload.get("role") != "admin":
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Your account is not authorized for admin access.",
                )

    return {
        "uid": payload.get("user_id") or payload.get("sub"),
        "email": email,
        "name": payload.get("name") or (email.split("@")[0] if email else "Admin"),
        "role": "admin",
    }


async def get_current_admin(authorization: Optional[str] = Header(None)) -> dict[str, Any]:
    """
    Validates Firebase Auth JWT signatures or store owner Master Key.
    Caches verified tokens in memory until expiry (capped at 15 minutes).
    """
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Firebase Authentication token required. Please sign in to the Admin page.",
        )

    token = authorization[7:].strip()
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication token.",
        )

    # 1. Constant-time Master Key Support for Store Owner
    if ADMIN_MASTER_KEY and hmac.compare_digest(token, ADMIN_MASTER_KEY):
        return {
            "uid": "master-admin",
            "email": "owner@deepcomputers.com",
            "name": "Store Owner",
            "role": "admin",
        }

    now = time.time()

    # 2. In-Memory Verified Token Cache Check
    cached = _token_cache.get(token)
    if cached:
        exp, user_info = cached
        if exp > now:
            return user_info
        _token_cache.pop(token, None)

    # 3. Cryptographic Signature & Claims Verification
    try:
        payload = _verify_firebase_jwt(token)
        user_info = _authorize_claims(payload)
        exp = float(payload.get("exp", now + 900))
        _token_cache[token] = (min(exp, now + 900), user_info)
        return user_info
    except HTTPException:
        raise
    except jwt.ExpiredSignatureError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication token has expired. Please sign in again.",
        )
    except Exception as verify_err:
        logger.warning("Token verification failed: %s", verify_err)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unable to verify Firebase credentials. Please sign in again.",
        )
