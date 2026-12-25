import html
import urllib.parse

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse
from starlette.concurrency import run_in_threadpool

from backend.config import CATEGORY_LABELS, FRONTEND_DIR
from backend.database import get_db

router = APIRouter(tags=["pages"])

HTML_CACHE_HEADERS = {"Cache-Control": "public, max-age=60"}


@router.get("/manifest.json")
async def manifest_file():
    return FileResponse(FRONTEND_DIR / "manifest.json", media_type="application/manifest+json")


@router.get("/sw.js")
async def service_worker_file():
    return FileResponse(
        FRONTEND_DIR / "sw.js",
        media_type="application/javascript",
        headers={"Cache-Control": "no-cache"},
    )


@router.get("/logo.ico")
async def favicon_file():
    return FileResponse(FRONTEND_DIR / "logo.ico", media_type="image/x-icon")


@router.get("/admin")
@router.get("/admin/")
@router.get("/admin.html")
async def admin_page():
    return FileResponse(FRONTEND_DIR / "admin.html")


@router.api_route("/catalog", methods=["GET", "HEAD"])
@router.api_route("/catalog/", methods=["GET", "HEAD"])
@router.api_route("/catalog.html", methods=["GET", "HEAD"])
@router.api_route("/products", methods=["GET", "HEAD"])
async def catalog_page():
    return FileResponse(FRONTEND_DIR / "catalog.html", headers=HTML_CACHE_HEADERS)


@router.api_route("/onorder", methods=["GET", "HEAD"])
@router.api_route("/onorder/", methods=["GET", "HEAD"])
@router.api_route("/onorder.html", methods=["GET", "HEAD"])
@router.api_route("/on-demand", methods=["GET", "HEAD"])
@router.api_route("/ondemand", methods=["GET", "HEAD"])
async def onorder_page():
    return FileResponse(FRONTEND_DIR / "onorder.html", headers=HTML_CACHE_HEADERS)


@router.api_route("/services", methods=["GET", "HEAD"])
@router.api_route("/services/", methods=["GET", "HEAD"])
@router.api_route("/services.html", methods=["GET", "HEAD"])
@router.api_route("/repairs", methods=["GET", "HEAD"])
async def services_page():
    return FileResponse(FRONTEND_DIR / "services.html", headers=HTML_CACHE_HEADERS)


@router.api_route("/product/{product_id}", methods=["GET", "HEAD"])
async def product_share_page(product_id: int, request: Request):
    """Server-rendered shareable product page with OpenGraph tags for rich WhatsApp/social previews."""
    def fetch():
        with get_db() as conn:
            return conn.execute(
                """
                SELECT p.*, b.name AS brand_name
                FROM catalog_product p
                LEFT JOIN catalog_brand b ON p.brand_id = b.id
                WHERE p.id = ? AND p.is_published = 1
                """,
                (product_id,),
            ).fetchone()

    row = await run_in_threadpool(fetch)
    if not row:
        raise HTTPException(status_code=404, detail="Product not found.")

    name = html.escape(row["name"])
    brand = html.escape(row["brand_name"] or "Deep Computers")
    cat_label = html.escape(CATEGORY_LABELS.get(row["category"], row["category"].capitalize()))
    desc = html.escape((row["description"] or f"Genuine {row['name']} available at Deep Computers & Telecom, Ramnagar.").strip())
    price = float(row["price"]) if row["price"] is not None else None
    orig_price = float(row["original_price"]) if row["original_price"] is not None else None
    price_str = f"₹{price:,.0f}" if price else "Ask for Best Price"
    warranty = html.escape(row["warranty"] or "Genuine Brand Warranty")
    stock = "In Stock" if (row["stock_status"] or "in_stock") == "in_stock" else "On Order / Check Store"

    base_url = str(request.base_url).rstrip("/")
    img_raw = row["image_url"] or "/assets/logo-square.png"
    og_img = img_raw if img_raw.startswith("http") else f"{base_url}{img_raw if img_raw.startswith('/') else '/' + img_raw}"
    og_url = f"{base_url}/product/{product_id}"
    wa_text = urllib.parse.quote(f"Hello Deep Computers! I'm interested in {row['name']} ({price_str}). Link: {og_url}")
    emi_html = ""
    if price and price >= 3000:
        emi_html = f'<div style="margin-top:10px;padding:10px 14px;border-radius:10px;background:#fef3c7;color:#92400e;font-weight:700;font-size:14px;">💳 0% Bajaj Finserv EMI from ₹{price / 6:,.0f}/mo (6 months)</div>'

    page_html = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{name} | Deep Computers &amp; Telecom</title>
  <meta name="description" content="{desc}">
  <meta property="og:type" content="product">
  <meta property="og:title" content="{name} — {price_str}">
  <meta property="og:description" content="{brand} · {cat_label} · {stock} · {desc[:140]}">
  <meta property="og:image" content="{html.escape(og_img)}">
  <meta property="og:url" content="{html.escape(og_url)}">
  <link rel="icon" type="image/png" href="/assets/favicon.png">
  <link rel="stylesheet" href="/assets/styles.css">
</head>
<body style="background:#f8fafc;color:#0f172a;font-family:'DM Sans',sans-serif;margin:0;">
  <header class="site-header">
    <div class="header-left">
      <a class="wordmark" href="/">
        <span class="wordmark-icon"><img src="/assets/logo.png" alt="Deep Computers" /></span>
        <span class="wordmark-copy">
          <span class="wordmark-name">Deep Computers <span class="wordmark-light">&amp; Telecom</span></span>
          <span class="wordmark-since">SINCE 1999 · RAMNAGAR</span>
        </span>
      </a>
    </div>
    <nav class="desktop-nav">
      <a href="/catalog.html">Catalog</a>
      <a href="/services.html">Services</a>
    </nav>
  </header>
  <main style="max-width:960px;margin:32px auto;padding:0 16px;">
    <a href="/catalog.html" style="display:inline-block;margin-bottom:16px;color:#0284c7;font-weight:700;text-decoration:none;">← Back to Full Catalog</a>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:28px;background:#fff;border:1px solid #e2e8f0;border-radius:18px;padding:24px;box-shadow:0 10px 30px rgba(15,23,42,.06);">
      <div style="background:#f1f5f9;border-radius:14px;display:flex;align-items:center;justify-content:center;padding:20px;min-height:280px;">
        <img src="{html.escape(img_raw)}" alt="{name}" style="max-width:100%;max-height:320px;object-fit:contain;border-radius:10px;">
      </div>
      <div>
        <div style="font-size:12px;font-weight:800;color:#0284c7;text-transform:uppercase;letter-spacing:.08em;">{brand} · {cat_label}</div>
        <h1 style="margin:8px 0 12px;font-size:26px;line-height:1.25;">{name}</h1>
        <div style="display:flex;align-items:baseline;gap:12px;margin-bottom:8px;">
          <span style="font-size:28px;font-weight:800;color:#0f172a;">{price_str}</span>
          {f'<span style="text-decoration:line-through;color:#64748b;font-size:16px;">₹{orig_price:,.0f}</span>' if orig_price and price and orig_price > price else ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0;">
          <span style="padding:4px 10px;border-radius:999px;background:#dcfce7;color:#15803d;font-size:12px;font-weight:700;">{stock}</span>
          <span style="padding:4px 10px;border-radius:999px;background:#e0f2fe;color:#0369a1;font-size:12px;font-weight:700;">🛡️ {warranty}</span>
        </div>
        {emi_html}
        <p style="color:#475569;line-height:1.65;margin:16px 0 22px;">{desc}</p>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <a href="https://wa.me/919927079209?text={wa_text}" target="_blank" rel="noopener noreferrer" style="background:#25d366;color:#fff;padding:12px 20px;border-radius:10px;font-weight:700;text-decoration:none;">💬 Buy / Inquire on WhatsApp</a>
          <a href="tel:+919927079209" style="background:#0f172a;color:#fff;padding:12px 20px;border-radius:10px;font-weight:700;text-decoration:none;">📞 Call Store</a>
        </div>
      </div>
    </div>
  </main>
</body>
</html>"""
    return HTMLResponse(content=page_html, headers=HTML_CACHE_HEADERS)


@router.api_route("/", methods=["GET", "HEAD"])
@router.api_route("/index.html", methods=["GET", "HEAD"])
@router.api_route("/index", methods=["GET", "HEAD"])
@router.api_route("/home", methods=["GET", "HEAD"])
async def homepage():
    return FileResponse(FRONTEND_DIR / "index.html", headers=HTML_CACHE_HEADERS)
