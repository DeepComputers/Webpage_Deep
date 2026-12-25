import hashlib
import io
import time
import urllib.parse
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfgen import canvas
from starlette.concurrency import run_in_threadpool

from backend.cache import memory_cache
from backend.config import CATEGORY_CHOICES, CATEGORY_LABELS
from backend.database import get_db
from backend.schemas import OnDemandOrderPayload, QuotePdfPayload, TrackEventPayload
from backend.security import enforce_write_rate_limit
from backend.utils import summarize_device

router = APIRouter(prefix="/api", tags=["public"])


@router.api_route("/health", methods=["GET", "HEAD"])
async def health_check():
    return {
        "status": "ok",
        "engine": "FastAPI (Modular Standalone)",
        "service": "Deep Computers & Telecom API",
        "version": "2.1.0",
        "timestamp": int(time.time()),
    }


@router.get("/brands")
async def list_brands(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-cache, must-revalidate"
    await memory_cache.sync_with_redis(getattr(request.app.state, "redis", None))

    if memory_cache.brands is not None:
        return {"brands": memory_cache.brands}

    def query_brands():
        with get_db() as conn:
            cursor = conn.execute(
                """
                SELECT id, name, summary, website_url, logo_url, display_order
                FROM catalog_brand
                WHERE is_published = 1
                ORDER BY name COLLATE NOCASE ASC
                """
            )
            return [dict(row) for row in cursor.fetchall()]

    brands = await run_in_threadpool(query_brands)
    memory_cache.brands = brands
    return {"brands": brands}


@router.get("/certificates")
async def list_certificates(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-cache, must-revalidate"
    await memory_cache.sync_with_redis(getattr(request.app.state, "redis", None))

    if memory_cache.certificates is not None:
        return {"certificates": memory_cache.certificates}

    def query_certificates():
        with get_db() as conn:
            cursor = conn.execute(
                """
                SELECT id, title, issuer, description, credential_id,
                       issued_on, expires_on, document_url, display_order
                FROM catalog_certificate
                WHERE is_published = 1
                ORDER BY display_order ASC, title ASC
                """
            )
            return [dict(row) for row in cursor.fetchall()]

    certs = await run_in_threadpool(query_certificates)
    memory_cache.certificates = certs
    return {"certificates": certs}


@router.get("/products")
async def list_products(
    request: Request,
    response: Response,
    search: str = Query(default="", max_length=100),
    category: Optional[str] = None,
    subtype: Optional[str] = None,
):
    response.headers["Cache-Control"] = "no-cache, must-revalidate"
    await memory_cache.sync_with_redis(getattr(request.app.state, "redis", None))

    clean_search = search.strip().lower()
    clean_cat = (category or "").strip().lower()
    clean_sub = (subtype or "").strip().lower()

    all_products = memory_cache.products
    if all_products is None:
        def fetch_all_published():
            with get_db() as conn:
                cursor = conn.execute(
                    """
                    SELECT p.id, p.name, p.category, p.brand_id, p.description,
                           p.image_url, p.price, p.original_price, p.stock_status,
                           p.badge, p.warranty, p.product_url, p.display_order,
                           p.subtype, b.name AS brand_name
                    FROM catalog_product p
                    LEFT JOIN catalog_brand b ON p.brand_id = b.id
                    WHERE p.is_published = 1
                    ORDER BY p.id DESC
                    """
                )
                items = []
                for row in cursor.fetchall():
                    cat_val = row["category"]
                    sub_val = (row["subtype"] or "").strip()
                    sub_lower = sub_val.lower()
                    price_val = float(row["price"]) if row["price"] is not None else None
                    orig_price_val = float(row["original_price"]) if row["original_price"] is not None else None
                    discount_pct = None
                    savings = None
                    if orig_price_val and price_val and orig_price_val > price_val:
                        discount_pct = round(((orig_price_val - price_val) / orig_price_val) * 100)
                        savings = round(orig_price_val - price_val, 2)
                    items.append({
                        "id": row["id"],
                        "name": row["name"],
                        "category": cat_val,
                        "category_label": CATEGORY_LABELS.get(cat_val, cat_val.capitalize()),
                        "brand": row["brand_name"] or "",
                        "brand_id": row["brand_id"],
                        "description": row["description"] or "",
                        "image_url": row["image_url"] or "",
                        "price": price_val,
                        "original_price": orig_price_val,
                        "discount_pct": discount_pct,
                        "savings": savings,
                        "stock_status": row["stock_status"] or "in_stock",
                        "badge": row["badge"] or "",
                        "warranty": row["warranty"] or "",
                        "product_url": row["product_url"] or "",
                        "display_order": row["display_order"] or 0,
                        "subtype": sub_val,
                        "is_usb": "usb" in sub_lower,
                        "is_wireless": "wireless" in sub_lower,
                        "is_combo": "combo" in sub_lower,
                    })
                return items

        all_products = await run_in_threadpool(fetch_all_published)
        memory_cache.products = all_products

    filtered = all_products
    if clean_cat and clean_cat != "all":
        if clean_cat in ("accessories", "peripherals"):
            filtered = [p for p in filtered if p["category"].lower() in ("accessories", "peripherals")]
        elif clean_cat == "pendrives":
            filtered = [p for p in filtered if p["category"].lower() in ("storage", "pendrives")]
        else:
            filtered = [p for p in filtered if p["category"].lower() == clean_cat]

    if clean_sub and clean_sub != "all":
        filtered = [p for p in filtered if clean_sub in (p.get("subtype") or "").lower()]

    if clean_search:
        filtered = [
            p for p in filtered
            if clean_search in p["name"].lower()
            or clean_search in p["description"].lower()
            or clean_search in p["brand"].lower()
            or clean_search in p["category"].lower()
            or clean_search in (p.get("subtype") or "").lower()
        ]

    return {
        "products": filtered,
        "categories": CATEGORY_CHOICES,
    }


@router.get("/onorder/products")
async def list_onorder_products(
    request: Request,
    response: Response,
    brand: Optional[str] = None,
    category: Optional[str] = None,
    search: str = Query(default="", max_length=100),
):
    response.headers["Cache-Control"] = "no-cache, must-revalidate"
    await memory_cache.sync_with_redis(getattr(request.app.state, "redis", None))

    products = memory_cache.onorder_products
    if products is None:
        def fetch():
            with get_db() as conn:
                cursor = conn.execute(
                    """
                    SELECT id, name, brand, category, specs, eta, image_url, is_featured, display_order
                    FROM catalog_ondemand_product
                    ORDER BY display_order ASC, id ASC
                    """
                )
                return [dict(row) for row in cursor.fetchall()]

        products = await run_in_threadpool(fetch)
        memory_cache.onorder_products = products

    filtered = products
    clean_brand = (brand or "").strip().lower()
    clean_cat = (category or "").strip().lower()
    clean_search = search.strip().lower()

    if clean_brand and clean_brand != "all":
        filtered = [p for p in filtered if p["brand"].lower() == clean_brand]

    if clean_cat and clean_cat != "all":
        filtered = [p for p in filtered if clean_cat in p["category"].lower()]

    if clean_search:
        filtered = [
            p for p in filtered
            if clean_search in p["name"].lower()
            or clean_search in p["brand"].lower()
            or clean_search in p["specs"].lower()
            or clean_search in p["category"].lower()
        ]

    all_brands = sorted(list({p["brand"] for p in filtered if p.get("brand")}))
    all_categories = sorted(list({p["category"] for p in filtered if p.get("category")}))

    return {
        "products": filtered,
        "brands": all_brands,
        "categories": all_categories,
    }


@router.post("/onorder", dependencies=[Depends(enforce_write_rate_limit)])
async def create_onorder_request(payload: OnDemandOrderPayload):
    def insert_order():
        with get_db() as conn:
            cursor = conn.execute(
                """
                INSERT INTO catalog_ondemand_order (customer_name, phone, product_title, brand, category, notes)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.customer_name.strip(),
                    payload.phone.strip(),
                    payload.product_title.strip(),
                    (payload.brand or "").strip(),
                    (payload.category or "").strip(),
                    (payload.notes or "").strip(),
                ),
            )
            return cursor.lastrowid

    order_id = await run_in_threadpool(insert_order)

    msg = (
        f"Hello Deep Computers Team! 🛍️\n"
        f"I would like to place an *On-Demand Order*:\n\n"
        f"📌 *Product:* {payload.product_title}\n"
        + (f"🏷️ *Brand:* {payload.brand}\n" if payload.brand else "")
        + (f"📂 *Category:* {payload.category}\n" if payload.category else "")
        + f"👤 *Customer:* {payload.customer_name}\n"
        + f"📱 *Phone:* {payload.phone}\n"
        + (f"📝 *Details / Custom Specs:* {payload.notes}\n" if payload.notes else "")
        + f"\n_Order Ref: #ORD-{order_id}_\n"
        f"Please confirm availability and share the best price quotation on WhatsApp. Thank you!"
    )
    encoded_msg = urllib.parse.quote(msg)
    return {
        "success": True,
        "order_id": order_id,
        "whatsapp_url": f"https://wa.me/919927079209?text={encoded_msg}",
        "whatsapp_url_alt": f"https://wa.me/918218762210?text={encoded_msg}",
        "whatsapp_url_3": f"https://wa.me/919837022521?text={encoded_msg}",
        "message": "Your on-demand order inquiry has been logged. WhatsApp will now open with details.",
    }


@router.get("/stats")
async def public_store_stats(response: Response):
    response.headers["Cache-Control"] = "no-cache, must-revalidate"

    def fetch():
        with get_db() as conn:
            total = conn.execute("SELECT COUNT(*) FROM catalog_product WHERE is_published = 1").fetchone()[0]
            in_stock = conn.execute(
                "SELECT COUNT(*) FROM catalog_product WHERE is_published = 1 AND (stock_status = 'in_stock' OR stock_status IS NULL OR stock_status = '')"
            ).fetchone()[0]
            bestsellers = conn.execute("SELECT COUNT(*) FROM catalog_product WHERE is_published = 1 AND badge = 'bestseller'").fetchone()[0]
            deals = conn.execute(
                "SELECT COUNT(*) FROM catalog_product WHERE is_published = 1 AND original_price IS NOT NULL AND original_price > price"
            ).fetchone()[0]
            inquiries = conn.execute("SELECT COUNT(*) FROM catalog_ondemand_order WHERE status = 'Pending'").fetchone()[0]
            onorder_products = conn.execute("SELECT COUNT(*) FROM catalog_ondemand_product").fetchone()[0]
            return {
                "total_products": total,
                "in_stock": in_stock,
                "bestsellers": bestsellers,
                "deals": deals,
                "inquiries": inquiries,
                "onorder_products": onorder_products,
            }

    return await run_in_threadpool(fetch)


@router.get("/settings")
async def get_store_settings(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-cache, must-revalidate"
    await memory_cache.sync_with_redis(getattr(request.app.state, "redis", None))

    if memory_cache.settings is not None:
        return {"settings": memory_cache.settings}

    def fetch():
        with get_db() as conn:
            rows = conn.execute("SELECT key, value FROM store_settings").fetchall()
            return {row["key"]: row["value"] for row in rows}

    settings = await run_in_threadpool(fetch)
    memory_cache.settings = settings
    return {"settings": settings}


@router.post("/track", dependencies=[Depends(enforce_write_rate_limit)])
async def track_visitor_activity(request: Request, payload: TrackEventPayload):
    ua = request.headers.get("user-agent", "")
    device_info = summarize_device(ua)
    raw_ip = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or (
        request.client.host if request.client else "unknown"
    )
    cid = (payload.session_id or "").strip()[:48]
    if not cid:
        cid = "v-" + hashlib.sha256(f"{raw_ip}:{ua}".encode("utf-8", errors="ignore")).hexdigest()[:12]

    ev_type = (payload.event_type or "page_view").strip()[:40]
    page = (payload.page or "/").strip()[:120]
    detail = (payload.detail or "").strip()[:240]

    def insert_event():
        with get_db() as conn:
            conn.execute(
                """
                INSERT INTO site_activity (event_type, page, detail, client_id, device_info)
                VALUES (?, ?, ?, ?, ?)
                """,
                (ev_type, page, detail, cid, device_info),
            )

    await run_in_threadpool(insert_event)
    return {"ok": True}


@router.get("/emi/calculate")
async def calculate_bajaj_emi(
    price: float = Query(..., gt=0, le=10000000),
    down_payment: float = Query(0.0, ge=0),
    months: int = Query(6, ge=3, le=24),
):
    """Calculates 0% Bajaj Finserv EMI breakdown."""
    if down_payment >= price:
        raise HTTPException(status_code=400, detail="Down payment must be less than product price.")
    loan_amount = round(price - down_payment, 2)
    monthly_emi = round(loan_amount / months, 2)
    return {
        "price": round(price, 2),
        "down_payment": round(down_payment, 2),
        "loan_amount": loan_amount,
        "months": months,
        "interest_rate": 0,
        "monthly_emi": monthly_emi,
    }


@router.post("/quote/pdf", dependencies=[Depends(enforce_write_rate_limit)])
async def generate_quote_pdf(payload: QuotePdfPayload):
    """Generates a branded Deep Computers & Telecom PDF quotation from a Quote Cart."""
    def _build_pdf() -> bytes:
        buf = io.BytesIO()
        c = canvas.Canvas(buf, pagesize=A4)
        width, height = A4

        # Header band
        c.setFillColor(colors.HexColor("#0f172a"))
        c.rect(0, height - 34 * mm, width, 34 * mm, fill=1, stroke=0)
        c.setFillColor(colors.HexColor("#38bdf8"))
        c.setFont("Helvetica-Bold", 18)
        c.drawString(18 * mm, height - 15 * mm, "DEEP COMPUTERS & TELECOM")
        c.setFillColor(colors.white)
        c.setFont("Helvetica", 9.5)
        c.drawString(18 * mm, height - 22 * mm, "Authorized Partner Since 1999  |  Ramnagar, Uttarakhand")
        c.drawString(18 * mm, height - 27.5 * mm, "WhatsApp / Call: +91 99270 79209, +91 82187 62210  |  0% Bajaj Finserv EMI Available")

        # Title & Customer Info
        y = height - 46 * mm
        c.setFillColor(colors.HexColor("#0f172a"))
        c.setFont("Helvetica-Bold", 13)
        c.drawString(18 * mm, y, "ESTIMATE / QUOTATION")
        c.setFont("Helvetica", 9.5)
        c.setFillColor(colors.HexColor("#475569"))
        c.drawRightString(width - 18 * mm, y, f"Date: {time.strftime('%d %b %Y')}")

        y -= 8 * mm
        c.setFillColor(colors.HexColor("#0f172a"))
        c.drawString(18 * mm, y, f"Customer: {payload.customer_name or 'Valued Customer'}")
        if payload.phone:
            c.drawRightString(width - 18 * mm, y, f"Phone: {payload.phone}")

        # Table header
        y -= 10 * mm
        c.setFillColor(colors.HexColor("#e0f2fe"))
        c.rect(18 * mm, y - 2 * mm, width - 36 * mm, 8 * mm, fill=1, stroke=0)
        c.setFillColor(colors.HexColor("#0369a1"))
        c.setFont("Helvetica-Bold", 9)
        c.drawString(21 * mm, y + 0.5 * mm, "#")
        c.drawString(30 * mm, y + 0.5 * mm, "Item / Description")
        c.drawRightString(width - 62 * mm, y + 0.5 * mm, "Qty")
        c.drawRightString(width - 40 * mm, y + 0.5 * mm, "Unit Price")
        c.drawRightString(width - 21 * mm, y + 0.5 * mm, "Total")

        y -= 9 * mm
        grand_total = 0.0
        has_unpriced = False

        c.setFont("Helvetica", 9.5)
        for idx, item in enumerate(payload.items, start=1):
            if y < 35 * mm:
                c.showPage()
                y = height - 25 * mm
                c.setFont("Helvetica", 9.5)

            label = f"{item.brand + ' - ' if item.brand else ''}{item.name}"[:58]
            c.setFillColor(colors.HexColor("#0f172a"))
            c.drawString(21 * mm, y, str(idx))
            c.drawString(30 * mm, y, label)
            c.drawRightString(width - 62 * mm, y, str(item.qty))
            if item.price is not None and item.price > 0:
                line_total = round(item.price * item.qty, 2)
                grand_total += line_total
                c.drawRightString(width - 40 * mm, y, f"Rs. {item.price:,.0f}")
                c.drawRightString(width - 21 * mm, y, f"Rs. {line_total:,.0f}")
            else:
                has_unpriced = True
                c.drawRightString(width - 40 * mm, y, "On Request")
                c.drawRightString(width - 21 * mm, y, "Quote")

            c.setStrokeColor(colors.HexColor("#e2e8f0"))
            c.line(18 * mm, y - 3 * mm, width - 18 * mm, y - 3 * mm)
            y -= 8 * mm

        # Total Box
        y -= 4 * mm
        c.setFillColor(colors.HexColor("#0f172a"))
        c.setFont("Helvetica-Bold", 11)
        total_label = f"Estimated Total: Rs. {grand_total:,.0f}" + (" (+ unpriced items)" if has_unpriced else "")
        c.drawRightString(width - 21 * mm, y, total_label)

        if grand_total >= 3000:
            y -= 6 * mm
            c.setFont("Helvetica", 9)
            c.setFillColor(colors.HexColor("#0284c7"))
            c.drawRightString(
                width - 21 * mm,
                y,
                f"0% Bajaj Finserv EMI: Rs. {grand_total / 6:,.0f}/mo for 6 months (approx.)",
            )

        if payload.notes:
            y -= 10 * mm
            c.setFillColor(colors.HexColor("#475569"))
            c.setFont("Helvetica", 9)
            c.drawString(18 * mm, y, f"Notes: {payload.notes[:100]}")

        c.setFont("Helvetica-Oblique", 8)
        c.setFillColor(colors.HexColor("#64748b"))
        c.drawString(18 * mm, 16 * mm, "Prices & stock subject to confirmation at store. 100% Genuine GST Billing & Brand Warranty.")
        c.save()
        return buf.getvalue()

    pdf_bytes = await run_in_threadpool(_build_pdf)
    return StreamingResponse(
        io.BytesIO(pdf_bytes),
        media_type="application/pdf",
        headers={"Content-Disposition": 'attachment; filename="DeepComputers_Quote.pdf"'},
    )
