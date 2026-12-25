import re
from typing import Optional


def normalize_image_url(url: Optional[str]) -> str:
    """Normalizes Google Drive links or direct URLs to clean thumbnails."""
    if not url:
        return ""
    clean = url.strip()
    if clean.startswith("//"):
        clean = "https:" + clean
    patterns = [
        r"/file(?:/u/\d+)?/d/([a-zA-Z0-9_-]+)",
        r"[?&]id=([a-zA-Z0-9_-]+)",
        r"drive\.google\.com/open\?id=([a-zA-Z0-9_-]+)",
        r"drive\.google\.com/uc\?(?:.*&)?id=([a-zA-Z0-9_-]+)",
        r"docs\.google\.com/file/d/([a-zA-Z0-9_-]+)",
    ]
    for p in patterns:
        m = re.search(p, clean, re.IGNORECASE)
        if m:
            file_id = m.group(1)
            return f"https://drive.google.com/thumbnail?id={file_id}&sz=w1000"
    return clean


def summarize_device(ua: str) -> str:
    u = (ua or "").lower()
    if not u:
        return "Unknown Device"
    platform = "Mobile" if any(k in u for k in ("android", "iphone", "ipad", "mobile")) else "Desktop"
    browser = "Browser"
    if "edg/" in u:
        browser = "Edge"
    elif "chrome/" in u and "safari/" in u:
        browser = "Chrome"
    elif "firefox/" in u:
        browser = "Firefox"
    elif "safari/" in u:
        browser = "Safari"
    return f"{platform} · {browser}"


def normalize_phone_digits(phone: str) -> str:
    return re.sub(r"\D", "", phone or "")
