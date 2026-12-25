import os
from pathlib import Path

# Paths
BASE_DIR = Path(__file__).resolve().parent.parent
DB_PATH = BASE_DIR / "database" / "db.sqlite3"
FRONTEND_DIR = BASE_DIR / "frontend"
ASSETS_DIR = FRONTEND_DIR / "assets"
UPLOADS_DIR = ASSETS_DIR / "uploads"

# Server Network Settings
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))
WEB_CONCURRENCY = os.environ.get("WEB_CONCURRENCY", "1")

# CORS Settings
_default_origins = ",".join([
    "https://deepcomputers.deepcomputers.workers.dev",
    "https://deep-computers-ten.vercel.app",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
])
ALLOWED_ORIGINS = [
    o.strip()
    for o in os.environ.get("ALLOWED_ORIGINS", _default_origins).split(",")
    if o.strip()
]

# Redis Cache & Rate Limit Settings
REDIS_URL = os.environ.get("REDIS_URL", "").strip() or None
API_RATE_LIMIT = int(os.environ.get("API_RATE_LIMIT", "120"))
API_RATE_WINDOW_SECONDS = int(os.environ.get("API_RATE_WINDOW_SECONDS", "60"))
WRITE_RATE_LIMIT = int(os.environ.get("WRITE_RATE_LIMIT", "15"))

# Analytics Retention
ACTIVITY_RETENTION_DAYS = int(os.environ.get("ACTIVITY_RETENTION_DAYS", "60"))

# Authentication Settings
ADMIN_MASTER_KEY = os.environ.get("ADMIN_MASTER_KEY", "").strip()
FIREBASE_PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "deep-computers-4528c")
ADMIN_ALLOWED_EMAILS = {
    e.strip().lower()
    for e in os.environ.get("ADMIN_ALLOWED_EMAILS", "").split(",")
    if e.strip()
}

# File Upload Settings (SVG excluded to prevent stored XSS)
ALLOWED_UPLOAD_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".pdf"}
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_BYTES", str(5 * 1024 * 1024)))  # 5 MB

# Product Categories
CATEGORY_CHOICES = [
    {"value": "laptops", "label": "Laptops & Desktops"},
    {"value": "cctv", "label": "CCTV & Security"},
    {"value": "storage", "label": "Storage"},
    {"value": "ram", "label": "RAM"},
    {"value": "routers", "label": "Routers & Wi-Fi"},
    {"value": "printers", "label": "Printers"},
    {"value": "ink", "label": "Ink & Toners"},
    {"value": "adapters", "label": "Adapters & Chargers"},
    {"value": "speakers", "label": "Speakers & Audio"},
    {"value": "accessories", "label": "Accessories"},
    {"value": "cables", "label": "Cables & Connectors"},
    {"value": "daily-use", "label": "Daily Tech Essentials"},
]
CATEGORY_LABELS = {c["value"]: c["label"] for c in CATEGORY_CHOICES}
CATEGORY_LABELS["pendrives"] = "Storage"
