import type { AdminUser, Env } from "../types";

const GOOGLE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

interface JwkCache {
  expiresAt: number;
  keys: Record<string, JsonWebKey>;
  cryptoKeys: Record<string, CryptoKey>;
}

let jwksCache: JwkCache = { expiresAt: 0, keys: {}, cryptoKeys: {} };

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(a)),
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(b)),
  ]);
  const bufA = new Uint8Array(hashA);
  const bufB = new Uint8Array(hashB);
  return crypto.subtle.timingSafeEqual(bufA, bufB) && a.length === b.length;
}

function base64UrlToUint8Array(b64url: string): Uint8Array {
  const pad = "=".repeat((4 - (b64url.length % 4)) % 4);
  const b64 = (b64url + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

function decodeBase64UrlJson<T>(b64url: string): T {
  const bytes = base64UrlToUint8Array(b64url);
  return JSON.parse(TEXT_DECODER.decode(bytes)) as T;
}

async function fetchGoogleJwks(forceRefresh = false): Promise<JwkCache> {
  const now = Date.now();
  if (!forceRefresh && jwksCache.expiresAt > now && Object.keys(jwksCache.keys).length > 0) {
    return jwksCache;
  }

  const resp = await fetch(GOOGLE_JWKS_URL, {
    headers: { "User-Agent": "DeepComputers/3.0" },
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch Google JWKS: ${resp.status}`);
  }

  const data = (await resp.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  const cacheControl = resp.headers.get("Cache-Control") || "";
  const match = cacheControl.match(/max-age=(\d+)/);
  const maxAgeSec = match ? Math.max(60, parseInt(match[1], 10)) : 3600;

  const keyMap: Record<string, JsonWebKey> = {};
  for (const jwk of data.keys || []) {
    if (jwk.kid) {
      keyMap[jwk.kid] = jwk;
    }
  }
  jwksCache = { expiresAt: now + maxAgeSec * 1000, keys: keyMap, cryptoKeys: {} };
  return jwksCache;
}

async function getVerifyKey(kid: string): Promise<CryptoKey> {
  let cache = await fetchGoogleJwks(false);
  if (cache.cryptoKeys[kid]) {
    return cache.cryptoKeys[kid];
  }
  let jwk = cache.keys[kid];
  if (!jwk) {
    cache = await fetchGoogleJwks(true);
    jwk = cache.keys[kid];
    if (!jwk) {
      throw new Error("Unknown signing key ID.");
    }
  }
  const imported = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  cache.cryptoKeys[kid] = imported;
  return imported;
}

async function verifyFirebaseJwt(token: string, projectId: string): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed JWT.");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Invalid JWT header algorithm or key ID.");
  }

  const cryptoKey = await getVerifyKey(header.kid);

  const signedBytes = TEXT_ENCODER.encode(`${headerB64}.${payloadB64}`);
  const signatureBytes = base64UrlToUint8Array(sigB64);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signatureBytes,
    signedBytes
  );
  if (!valid) {
    throw new Error("Invalid JWT signature.");
  }

  const payload = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(payload.exp || 0);
  const iat = Number(payload.iat || 0);
  const sub = String(payload.sub || "");
  const aud = String(payload.aud || "");
  const iss = String(payload.iss || "");
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;

  if (!exp || exp <= nowSec) {
    throw new Error("TOKEN_EXPIRED");
  }
  if (!iat || iat > nowSec + 300) {
    throw new Error("Invalid issued-at claim.");
  }
  if (!sub || aud !== projectId || iss !== expectedIssuer) {
    throw new Error("Invalid token claims.");
  }

  return payload;
}

export async function authenticateAdmin(
  authHeader: string | undefined,
  env: Env
): Promise<{ user?: AdminUser; error?: string; status?: number }> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return {
      error: "Firebase Authentication token required. Please sign in to the Admin page.",
      status: 401,
    };
  }

  const token = authHeader.slice(7).trim();
  if (!token || token.length > 8192) {
    return { error: "Invalid authentication token.", status: 401 };
  }

  if (env.ADMIN_MASTER_KEY && (await timingSafeStringEqual(token, env.ADMIN_MASTER_KEY))) {
    return {
      user: {
        uid: "master-admin",
        email: "owner@deepcomputers.com",
        name: "Store Owner",
        role: "admin",
      },
    };
  }

  const projectId = env.FIREBASE_PROJECT_ID || "deep-computers-4528c";
  try {
    const payload = await verifyFirebaseJwt(token, projectId);
    const email = String(payload.email || "").trim();
    const allowedSet = new Set(
      (env.ADMIN_ALLOWED_EMAILS || "")
        .split(",")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    );

    if (allowedSet.size > 0) {
      const emailVerified = payload.email_verified === true;
      if (
        (!email || !emailVerified || !allowedSet.has(email.toLowerCase())) &&
        payload.role !== "admin"
      ) {
        return {
          error: "Your account is not authorized for admin access.",
          status: 403,
        };
      }
    }

    return {
      user: {
        uid: String(payload.user_id || payload.sub || ""),
        email,
        name: String(payload.name || (email ? email.split("@")[0] : "Admin")),
        role: "admin",
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "TOKEN_EXPIRED") {
      return {
        error: "Authentication token has expired. Please sign in again.",
        status: 401,
      };
    }
    return {
      error: "Unable to verify Firebase credentials. Please sign in again.",
      status: 401,
    };
  }
}
