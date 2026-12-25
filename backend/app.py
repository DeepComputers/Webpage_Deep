import logging
import mimetypes
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from starlette.concurrency import run_in_threadpool
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware
from starlette.staticfiles import StaticFiles

from backend.config import (
    ACTIVITY_RETENTION_DAYS,
    ALLOWED_ORIGINS,
    ASSETS_DIR,
    FRONTEND_DIR,
    REDIS_URL,
    UPLOADS_DIR,
)
from backend.database import cleanup_old_activity, init_db
from backend.routers import admin, pages, public, repairs
from backend.security import rate_limiter

# Ensure modern web formats are registered
mimetypes.init()
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("image/svg+xml", ".svg")

logger = logging.getLogger("deep_computers")
logging.basicConfig(level=logging.INFO)

# Initialize database schema on startup
init_db()


@asynccontextmanager
async def lifespan(application: FastAPI):
    redis_client = None
    if REDIS_URL:
        try:
            import redis.asyncio as aioredis

            redis_client = aioredis.from_url(REDIS_URL, decode_responses=True)
            await redis_client.ping()
            logger.info("Connected to Redis for multi-worker cache sync and rate limiting.")
        except Exception as e:
            logger.warning("Redis not available: %s. Continuing with in-memory caching.", e)
            redis_client = None

    application.state.redis = redis_client

    # Purge stale analytics events on startup to keep SQLite lean
    try:
        purged = await run_in_threadpool(cleanup_old_activity, ACTIVITY_RETENTION_DAYS)
        if purged:
            logger.info("Purged %d stale site_activity rows (>%d days).", purged, ACTIVITY_RETENTION_DAYS)
    except Exception as e:
        logger.warning("Activity cleanup skipped: %s", e)

    try:
        yield
    finally:
        if redis_client is not None:
            await redis_client.aclose()


app = FastAPI(
    title="Deep Computers & Telecom API",
    version="2.1.0",
    description="High-performance, modular FastAPI catalog, repair tracker & admin system",
    lifespan=lifespan,
)

app.add_middleware(GZipMiddleware, minimum_size=500)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Requested-With"],
)


@app.middleware("http")
async def add_tunnel_rate_limit_and_headers(request: Request, call_next):
    host = request.headers.get("host", "").lower()
    forwarded_host = request.headers.get("x-forwarded-host", "").lower()

    if not forwarded_host and "trycloudflare.com" in host:
        if request.method in ("GET", "HEAD") and not request.url.path.startswith("/api/"):
            target_url = f"https://deepcomputers.deepcomputers.workers.dev{request.url.path}"
            if request.url.query:
                target_url += f"?{request.url.query}"
            return RedirectResponse(url=target_url, status_code=307)

    if request.url.path.startswith("/api/") and request.url.path != "/api/health":
        try:
            await rate_limiter.check(request, scope="api_global")
        except Exception as exc:
            status_code = getattr(exc, "status_code", 429)
            detail = getattr(exc, "detail", "Rate limit exceeded.")
            return JSONResponse({"detail": detail}, status_code=status_code)

    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    return response


class CachedStaticFiles(StaticFiles):
    """StaticFiles mount with HTTP Cache-Control headers."""

    def file_response(self, *args, **kwargs) -> Response:
        resp = super().file_response(*args, **kwargs)
        scope = args[1] if len(args) > 1 else kwargs.get("scope")
        path = scope.get("path", "") if isinstance(scope, dict) else ""

        if any(path.endswith(ext) for ext in [".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico", ".woff2"]):
            resp.headers["Cache-Control"] = "public, max-age=2592000, immutable"
        else:
            resp.headers["Cache-Control"] = "public, max-age=3600"
        return resp


ASSETS_DIR.mkdir(parents=True, exist_ok=True)
UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/assets", CachedStaticFiles(directory=ASSETS_DIR), name="assets")

app.include_router(public.router)
app.include_router(repairs.router)
app.include_router(admin.router)
app.include_router(pages.router)


@app.exception_handler(404)
async def custom_404_handler(request: Request, exc: Exception):
    """Fallback handler: Serves HTML files or homepage gracefully."""
    if request.url.path.startswith("/api/"):
        detail = getattr(exc, "detail", "API endpoint not found")
        return JSONResponse({"detail": detail}, status_code=404)
    clean_path = request.url.path.lstrip("/")
    file_path = (FRONTEND_DIR / clean_path).resolve()
    try:
        file_path.relative_to(FRONTEND_DIR.resolve())
    except ValueError:
        return FileResponse(FRONTEND_DIR / "index.html", headers=pages.HTML_CACHE_HEADERS)
    if clean_path and file_path.is_file():
        return FileResponse(file_path, headers=pages.HTML_CACHE_HEADERS)
    return FileResponse(FRONTEND_DIR / "index.html", headers=pages.HTML_CACHE_HEADERS)
