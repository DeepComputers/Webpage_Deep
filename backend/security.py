import logging
import threading
import time
from collections import defaultdict, deque
from typing import Optional

from fastapi import HTTPException, Request, status

from backend.config import API_RATE_LIMIT, API_RATE_WINDOW_SECONDS, MAX_UPLOAD_BYTES, WRITE_RATE_LIMIT

logger = logging.getLogger("deep_computers.security")

# Magic byte signatures for safe upload verification
_IMAGE_SIGNATURES = {
    ".jpg": [b"\xff\xd8\xff"],
    ".jpeg": [b"\xff\xd8\xff"],
    ".png": [b"\x89PNG\r\n\x1a\n"],
    ".gif": [b"GIF87a", b"GIF89a"],
    ".pdf": [b"%PDF-"],
}


def validate_upload_bytes(ext: str, content: bytes) -> None:
    """Validates file size and magic-byte header to prevent spoofed/malicious uploads."""
    if len(content) == 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Uploaded file is empty.")
    if len(content) > MAX_UPLOAD_BYTES:
        max_mb = round(MAX_UPLOAD_BYTES / (1024 * 1024), 1)
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"File exceeds maximum allowed size of {max_mb} MB.",
        )

    if ext == ".webp":
        if not (len(content) >= 12 and content[:4] == b"RIFF" and content[8:12] == b"WEBP"):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid WEBP file content.")
        return

    sigs = _IMAGE_SIGNATURES.get(ext)
    if sigs and not any(content.startswith(sig) for sig in sigs):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"File content does not match {ext} format.",
        )


class RateLimiter:
    """Sliding-window rate limiter backed by Redis when available, with thread-safe in-memory fallback."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str, deque[float]] = defaultdict(deque)

    def _client_ip(self, request: Request) -> str:
        forwarded = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        if forwarded:
            return forwarded
        return request.client.host if request.client else "unknown"

    async def check(
        self,
        request: Request,
        scope: str = "global",
        limit: Optional[int] = None,
        window_seconds: int = API_RATE_WINDOW_SECONDS,
    ) -> None:
        max_hits = limit if limit is not None else API_RATE_LIMIT
        if max_hits <= 0:
            return

        ip = self._client_ip(request)
        key = f"rl:{scope}:{ip}"
        redis_client = getattr(request.app.state, "redis", None)

        if redis_client is not None:
            try:
                count = await redis_client.incr(key)
                if count == 1:
                    await redis_client.expire(key, window_seconds)
                if count > max_hits:
                    raise HTTPException(
                        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                        detail="Too many requests. Please wait a moment and try again.",
                    )
                return
            except HTTPException:
                raise
            except Exception as exc:
                logger.debug("Redis rate-limit fallback to memory: %s", exc)

        now = time.monotonic()
        cutoff = now - window_seconds
        with self._lock:
            dq = self._buckets[key]
            while dq and dq[0] < cutoff:
                dq.popleft()
            if len(dq) >= max_hits:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Too many requests. Please wait a moment and try again.",
                )
            dq.append(now)


rate_limiter = RateLimiter()


async def enforce_write_rate_limit(request: Request) -> None:
    """Stricter rate limit dependency for public write/lookup endpoints."""
    await rate_limiter.check(request, scope="public_write", limit=WRITE_RATE_LIMIT)
