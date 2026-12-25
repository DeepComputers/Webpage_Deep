import csv
import io
import logging
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Request, Response, UploadFile, status
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from backend.auth import get_current_admin
from backend.cache import memory_cache
from backend.config import ALLOWED_UPLOAD_EXTENSIONS, CATEGORY_LABELS, UPLOADS_DIR
from backend.database import get_db, record_audit_log
from backend.schemas import (
    BrandPayload,
    CertificatePayload,
    OnDemandProductPayload,
    OnDemandStatusPayload,
    ProductPayload,
    StoreSettingsPayload,
)
from backend.security import validate_upload_bytes
from backend.utils import normalize_image_url

logger = logging.getLogger("deep_computers.admin")

router = APIRouter(prefix="/api", tags=["admin"])


async def _invalidate(request: Request, cb) -> None:
    await memory_cache.invalidate_and_bump(cb, getattr(request.app.state, "redis", None))


@router.post("/upload")
async def upload_file(
    file: UploadFile = File(...),
    admin_user: dict = Depends(get_current_admin),
):
    ext = Path(file.filename or "").suffix.lower()
    if not ext or ext not in ALLOWED_UPLOAD_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported format '{ext}'. Allowed: JPG, PNG, WEBP, GIF, PDF",
        )

    content = await file.read()
    validate_upload_bytes(ext, content)

    clean_filename = f"{int(time.time())}_{uuid.uuid4().hex[:8]}{ext}"
    dest_path = UPLOADS_DIR / clean_filename

    try:
        dest_path.write_bytes(content)
    except Exception as e:
        logger.error("Error saving upload: %s", e)
        raise HTTPException(status_code=500, detail="Could not save file to disk.")

    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "upload_file",
        "media",
        clean_filename,
        f"Uploaded {clean_filename} ({len(content)} bytes)",
    )

    return {
        "success": True,
        "filename": clean_filename,
        "url": f"/assets/uploads/{clean_filename}",
        "message": "File uploaded and stored locally.",
    }


@router.get("/admin/me")
async def admin_me(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return {"user": admin_user}


@router.get("/admin/audit-log")
async def admin_get_audit_log(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch():
        with get_db() as conn:
            rows = conn.execute(
                """
                SELECT id, actor_email, action, entity_type, entity_id, summary, created_at
                FROM admin_audit_log
                ORDER BY id DESC
                LIMIT 100
                """
            ).fetchall()
            return [dict(r) for r in rows]

    return {"logs": await run_in_threadpool(fetch)}


@router.get("/admin/onorder")
async def admin_list_onorder(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch():
        with get_db() as conn:
            cursor = conn.execute(
                """
                SELECT id, customer_name, phone, product_title, brand, category, notes, status, created_at
                FROM catalog_ondemand_order
                ORDER BY id DESC
                """
            )
            return [dict(row) for row in cursor.fetchall()]

    return {"orders": await run_in_threadpool(fetch)}


@router.patch("/admin/onorder/{order_id}")
async def admin_update_onorder_status(
    order_id: int,
    payload: OnDemandStatusPayload,
    admin_user: dict = Depends(get_current_admin),
):
    def update():
        with get_db() as conn:
            cursor = conn.execute(
                "UPDATE catalog_ondemand_order SET status = ? WHERE id = ?",
                (payload.status.strip(), order_id),
            )
            return cursor.rowcount > 0

    success = await run_in_threadpool(update)
    if not success:
        raise HTTPException(status_code=404, detail="Order not found.")
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "update_onorder_status",
        "ondemand_order",
        str(order_id),
        f"Order #{order_id} -> {payload.status.strip()}",
    )
    return {"success": True, "message": f"Order #{order_id} status updated to {payload.status}."}


@router.delete("/admin/onorder/{order_id}")
async def admin_delete_onorder(order_id: int, admin_user: dict = Depends(get_current_admin)):
    def delete():
        with get_db() as conn:
            cursor = conn.execute("DELETE FROM catalog_ondemand_order WHERE id = ?", (order_id,))
            return cursor.rowcount > 0

    success = await run_in_threadpool(delete)
    if not success:
        raise HTTPException(status_code=404, detail="Order not found.")
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "delete_onorder",
        "ondemand_order",
        str(order_id),
        f"Deleted inquiry #{order_id}",
    )
    return {"success": True, "message": f"Inquiry #{order_id} deleted successfully."}


@router.get("/admin/stats")
async def admin_stats(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch():
        with get_db() as conn:
            total = conn.execute("SELECT COUNT(*) FROM catalog_product").fetchone()[0]
            in_stock = conn.execute(
                "SELECT COUNT(*) FROM catalog_product WHERE stock_status = 'in_stock' OR stock_status IS NULL OR stock_status = ''"
            ).fetchone()[0]
            bestsellers = conn.execute("SELECT COUNT(*) FROM catalog_product WHERE badge = 'bestseller'").fetchone()[0]
            deals = conn.execute(
                "SELECT COUNT(*) FROM catalog_product WHERE original_price IS NOT NULL AND original_price > price"
            ).fetchone()[0]
            inquiries = conn.execute("SELECT COUNT(*) FROM catalog_ondemand_order WHERE status = 'Pending'").fetchone()[0]
            onorder_products = conn.execute("SELECT COUNT(*) FROM catalog_ondemand_product").fetchone()[0]
            open_repairs = conn.execute(
                "SELECT COUNT(*) FROM repair_ticket WHERE status NOT IN ('Delivered', 'Cancelled')"
            ).fetchone()[0]
            return {
                "total_products": total,
                "in_stock": in_stock,
                "bestsellers": bestsellers,
                "deals": deals,
                "inquiries": inquiries,
                "onorder_products": onorder_products,
                "open_repairs": open_repairs,
            }

    return await run_in_threadpool(fetch)


@router.put("/admin/settings")
async def update_store_settings(
    request: Request,
    payload: StoreSettingsPayload,
    admin_user: dict = Depends(get_current_admin),
):
    def save():
        with get_db() as conn:
            for k, v in payload.settings.items():
                clean_key = str(k).strip()[:80]
                clean_val = str(v) if v is not None else ""
                if not clean_key:
                    continue
                conn.execute(
                    """
                    INSERT INTO store_settings (key, value, updated_at)
                    VALUES (?, ?, CURRENT_TIMESTAMP)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
                    """,
                    (clean_key, clean_val),
                )

    await run_in_threadpool(save)
    await _invalidate(request, memory_cache.invalidate_settings)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "update_settings",
        "store_settings",
        "global",
        f"Updated {len(payload.settings)} storefront settings",
    )
    return {"success": True, "message": "Live storefront settings updated."}


@router.get("/admin/onorder/products")
async def admin_list_onorder_products(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch():
        with get_db() as conn:
            rows = conn.execute(
                """
                SELECT id, name, brand, category, specs, eta, image_url, is_featured, display_order
                FROM catalog_ondemand_product
                ORDER BY is_featured DESC, display_order ASC, id DESC
                """
            ).fetchall()
            return [dict(r) for r in rows]

    return {"products": await run_in_threadpool(fetch)}


@router.post("/onorder/products")
async def create_onorder_product(
    request: Request,
    payload: OnDemandProductPayload,
    admin_user: dict = Depends(get_current_admin),
):
    norm_img = normalize_image_url(payload.image_url)

    def insert():
        with get_db() as conn:
            cur = conn.execute(
                """
                INSERT INTO catalog_ondemand_product (name, brand, category, specs, eta, image_url, is_featured, display_order)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.name.strip(),
                    payload.brand.strip(),
                    payload.category.strip(),
                    payload.specs.strip(),
                    (payload.eta or "24-48 Hours").strip(),
                    norm_img,
                    1 if payload.is_featured else 0,
                    payload.display_order or 0,
                ),
            )
            return cur.lastrowid

    new_id = await run_in_threadpool(insert)
    await _invalidate(request, memory_cache.invalidate_onorder)
    return {"success": True, "id": new_id, "message": "On-Demand product added."}


@router.put("/onorder/products/{item_id}")
async def update_onorder_product(
    request: Request,
    item_id: int,
    payload: OnDemandProductPayload,
    admin_user: dict = Depends(get_current_admin),
):
    norm_img = normalize_image_url(payload.image_url)

    def update():
        with get_db() as conn:
            cur = conn.execute(
                """
                UPDATE catalog_ondemand_product
                SET name=?, brand=?, category=?, specs=?, eta=?, image_url=?, is_featured=?, display_order=?
                WHERE id=?
                """,
                (
                    payload.name.strip(),
                    payload.brand.strip(),
                    payload.category.strip(),
                    payload.specs.strip(),
                    (payload.eta or "24-48 Hours").strip(),
                    norm_img,
                    1 if payload.is_featured else 0,
                    payload.display_order or 0,
                    item_id,
                ),
            )
            return cur.rowcount > 0

    ok = await run_in_threadpool(update)
    if not ok:
        raise HTTPException(status_code=404, detail="On-Demand product not found.")
    await _invalidate(request, memory_cache.invalidate_onorder)
    return {"success": True, "id": item_id, "message": "On-Demand product updated."}


@router.delete("/onorder/products/{item_id}")
async def delete_onorder_product(request: Request, item_id: int, admin_user: dict = Depends(get_current_admin)):
    def delete():
        with get_db() as conn:
            cur = conn.execute("DELETE FROM catalog_ondemand_product WHERE id = ?", (item_id,))
            return cur.rowcount > 0

    ok = await run_in_threadpool(delete)
    if not ok:
        raise HTTPException(status_code=404, detail="On-Demand product not found.")
    await _invalidate(request, memory_cache.invalidate_onorder)
    return {"success": True, "message": "On-Demand product deleted."}


@router.patch("/onorder/products/{item_id}/toggle-featured")
async def toggle_onorder_featured(request: Request, item_id: int, admin_user: dict = Depends(get_current_admin)):
    def toggle():
        with get_db() as conn:
            row = conn.execute("SELECT is_featured FROM catalog_ondemand_product WHERE id = ?", (item_id,)).fetchone()
            if not row:
                return None
            new_val = 0 if row["is_featured"] else 1
            conn.execute("UPDATE catalog_ondemand_product SET is_featured = ? WHERE id = ?", (new_val, item_id))
            return bool(new_val)

    res = await run_in_threadpool(toggle)
    if res is None:
        raise HTTPException(status_code=404, detail="On-Demand product not found.")
    await _invalidate(request, memory_cache.invalidate_onorder)
    return {"success": True, "is_featured": res}


@router.get("/admin/activity")
async def admin_get_activity(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch():
        with get_db() as conn:
            active_5m = conn.execute(
                "SELECT COUNT(DISTINCT client_id) FROM site_activity WHERE created_at >= datetime('now', '-5 minutes')"
            ).fetchone()[0]
            visitors_today = conn.execute(
                "SELECT COUNT(DISTINCT client_id) FROM site_activity WHERE date(created_at) = date('now')"
            ).fetchone()[0]
            views_today = conn.execute(
                "SELECT COUNT(*) FROM site_activity WHERE event_type = 'page_view' AND date(created_at) = date('now')"
            ).fetchone()[0]

            recent_users_rows = conn.execute(
                """
                SELECT
                    client_id,
                    MAX(device_info) AS device_info,
                    (SELECT page FROM site_activity s2 WHERE s2.client_id = s1.client_id ORDER BY id DESC LIMIT 1) AS last_page,
                    COUNT(*) AS hits,
                    MAX(created_at) AS last_seen
                FROM site_activity s1
                GROUP BY client_id
                ORDER BY MAX(id) DESC
                LIMIT 25
                """
            ).fetchall()

            recent_events_rows = conn.execute(
                """
                SELECT id, event_type, page, detail, client_id, device_info, created_at
                FROM site_activity
                ORDER BY id DESC
                LIMIT 40
                """
            ).fetchall()

            return {
                "active_users_5m": active_5m,
                "visitors_today": visitors_today,
                "page_views_today": views_today,
                "recent_users": [dict(r) for r in recent_users_rows],
                "recent_activity": [dict(r) for r in recent_events_rows],
            }

    return await run_in_threadpool(fetch)


@router.delete("/admin/activity")
async def admin_clear_activity(admin_user: dict = Depends(get_current_admin)):
    def clear():
        with get_db() as conn:
            conn.execute("DELETE FROM site_activity")

    await run_in_threadpool(clear)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "clear_activity",
        "site_activity",
        "all",
        "Cleared visitor activity log",
    )
    return {"success": True, "message": "Activity log cleared."}


@router.get("/admin/products")
async def admin_list_products(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch_all():
        with get_db() as conn:
            cursor = conn.execute(
                """
                SELECT p.id, p.name, p.category, p.brand_id, p.description,
                       p.image_url, p.price, p.original_price, p.stock_status,
                       p.badge, p.warranty, p.product_url, p.display_order,
                       p.is_published, p.subtype, b.name AS brand_name
                FROM catalog_product p
                LEFT JOIN catalog_brand b ON p.brand_id = b.id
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
                    "brand_id": row["brand_id"],
                    "brand": row["brand_name"] or "",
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
                    "is_published": bool(row["is_published"]),
                    "subtype": sub_val,
                    "is_usb": "usb" in sub_lower,
                    "is_wireless": "wireless" in sub_lower,
                    "is_combo": "combo" in sub_lower,
                })
            return items

    return {"products": await run_in_threadpool(fetch_all)}


@router.get("/admin/products/export-csv")
async def admin_export_products_csv(admin_user: dict = Depends(get_current_admin)):
    """Exports all catalog products as a downloadable CSV."""
    def build_csv() -> str:
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow([
            "id", "name", "category", "brand", "price", "original_price",
            "stock_status", "badge", "warranty", "subtype", "is_published", "description", "image_url",
        ])
        with get_db() as conn:
            rows = conn.execute(
                """
                SELECT p.*, b.name AS brand_name
                FROM catalog_product p
                LEFT JOIN catalog_brand b ON p.brand_id = b.id
                ORDER BY p.id ASC
                """
            ).fetchall()
            for r in rows:
                writer.writerow([
                    r["id"], r["name"], r["category"], r["brand_name"] or "",
                    r["price"] if r["price"] is not None else "",
                    r["original_price"] if r["original_price"] is not None else "",
                    r["stock_status"] or "in_stock", r["badge"] or "",
                    r["warranty"] or "", r["subtype"] or "",
                    1 if r["is_published"] else 0,
                    r["description"] or "", r["image_url"] or "",
                ])
        return buf.getvalue()

    csv_text = await run_in_threadpool(build_csv)
    return StreamingResponse(
        io.BytesIO(csv_text.encode("utf-8-sig")),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="deep_computers_inventory.csv"'},
    )


@router.post("/admin/products/import-csv")
async def admin_import_products_csv(
    request: Request,
    file: UploadFile = File(...),
    admin_user: dict = Depends(get_current_admin),
):
    """Bulk imports or updates products from a CSV file (matches by id if provided, else inserts)."""
    ext = Path(file.filename or "").suffix.lower()
    if ext != ".csv":
        raise HTTPException(status_code=400, detail="Please upload a .csv file.")

    raw = await file.read()
    if len(raw) > 2 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="CSV file must be under 2 MB.")

    text = raw.decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(text))
    rows = list(reader)
    if not rows:
        raise HTTPException(status_code=400, detail="CSV file is empty or missing headers.")

    def upsert_rows():
        created = 0
        updated = 0
        with get_db() as conn:
            brand_map = {
                r["name"].strip().lower(): r["id"]
                for r in conn.execute("SELECT id, name FROM catalog_brand").fetchall()
            }
            for row in rows:
                name = (row.get("name") or "").strip()
                category = (row.get("category") or "accessories").strip().lower()
                if not name:
                    continue
                brand_name = (row.get("brand") or "").strip()
                brand_id = brand_map.get(brand_name.lower()) if brand_name else None
                if brand_name and brand_id is None:
                    cur_b = conn.execute(
                        "INSERT INTO catalog_brand (name, is_published) VALUES (?, 1)",
                        (brand_name[:120],),
                    )
                    brand_id = cur_b.lastrowid
                    brand_map[brand_name.lower()] = brand_id

                def _num(val):
                    v = (val or "").strip()
                    return float(v) if v else None

                price = _num(row.get("price"))
                orig_price = _num(row.get("original_price"))
                stock_status = (row.get("stock_status") or "in_stock").strip() or "in_stock"
                badge = (row.get("badge") or "").strip()
                warranty = (row.get("warranty") or "").strip()
                subtype = (row.get("subtype") or "").strip()
                desc = (row.get("description") or "").strip()
                img = normalize_image_url(row.get("image_url"))
                pub = 0 if str(row.get("is_published", "1")).strip() in ("0", "false", "False") else 1
                pid_raw = (row.get("id") or "").strip()

                if pid_raw.isdigit():
                    cur = conn.execute(
                        """
                        UPDATE catalog_product SET
                            name=?, category=?, brand_id=?, description=?, image_url=?,
                            price=?, original_price=?, stock_status=?, badge=?, warranty=?,
                            is_published=?, subtype=?
                        WHERE id=?
                        """,
                        (name[:160], category[:40], brand_id, desc, img, price, orig_price, stock_status[:30], badge[:40], warranty[:80], pub, subtype[:100], int(pid_raw)),
                    )
                    if cur.rowcount > 0:
                        updated += 1
                        continue

                conn.execute(
                    """
                    INSERT INTO catalog_product (
                        name, category, brand_id, description, image_url,
                        price, original_price, stock_status, badge, warranty,
                        is_published, subtype
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (name[:160], category[:40], brand_id, desc, img, price, orig_price, stock_status[:30], badge[:40], warranty[:80], pub, subtype[:100]),
                )
                created += 1
        return created, updated

    created, updated = await run_in_threadpool(upsert_rows)
    await _invalidate(request, memory_cache.invalidate_brands)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "import_csv",
        "product",
        "bulk",
        f"CSV import: {created} created, {updated} updated",
    )
    return {
        "success": True,
        "created": created,
        "updated": updated,
        "message": f"Imported {created} new products and updated {updated} existing products.",
    }


@router.post("/products")
async def create_product(request: Request, payload: ProductPayload, admin_user: dict = Depends(get_current_admin)):
    clean_image = normalize_image_url(payload.image_url)

    def insert():
        with get_db() as conn:
            cursor = conn.execute(
                """
                INSERT INTO catalog_product (
                    name, category, brand_id, description, image_url,
                    price, original_price, stock_status, badge, warranty,
                    product_url, display_order, is_published, subtype
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.name.strip(),
                    payload.category,
                    payload.brand_id,
                    (payload.description or "").strip(),
                    clean_image,
                    payload.price,
                    payload.original_price,
                    (payload.stock_status or "in_stock").strip(),
                    (payload.badge or "").strip(),
                    (payload.warranty or "").strip(),
                    (payload.product_url or "").strip(),
                    payload.display_order or 0,
                    1 if (payload.is_published is None or payload.is_published) else 0,
                    (payload.subtype or "").strip(),
                ),
            )
            return cursor.lastrowid

    prod_id = await run_in_threadpool(insert)
    await _invalidate(request, memory_cache.invalidate_products)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "create_product",
        "product",
        str(prod_id),
        f"Created product '{payload.name.strip()}'",
    )
    return {"success": True, "id": prod_id, "message": "Product created successfully."}


@router.put("/products/{product_id}")
async def update_product(
    request: Request,
    product_id: int,
    payload: ProductPayload,
    admin_user: dict = Depends(get_current_admin),
):
    clean_image = normalize_image_url(payload.image_url)

    def update():
        with get_db() as conn:
            cursor = conn.execute(
                """
                UPDATE catalog_product SET
                    name = ?, category = ?, brand_id = ?, description = ?,
                    image_url = ?, price = ?, original_price = ?, stock_status = ?,
                    badge = ?, warranty = ?, product_url = ?, display_order = ?,
                    is_published = ?, subtype = ?
                WHERE id = ?
                """,
                (
                    payload.name.strip(),
                    payload.category,
                    payload.brand_id,
                    (payload.description or "").strip(),
                    clean_image,
                    payload.price,
                    payload.original_price,
                    (payload.stock_status or "in_stock").strip(),
                    (payload.badge or "").strip(),
                    (payload.warranty or "").strip(),
                    (payload.product_url or "").strip(),
                    payload.display_order or 0,
                    1 if (payload.is_published is None or payload.is_published) else 0,
                    (payload.subtype or "").strip(),
                    product_id,
                ),
            )
            return cursor.rowcount > 0

    success = await run_in_threadpool(update)
    if not success:
        raise HTTPException(status_code=404, detail="Product not found.")
    await _invalidate(request, memory_cache.invalidate_products)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "update_product",
        "product",
        str(product_id),
        f"Updated product '{payload.name.strip()}'",
    )
    return {"success": True, "id": product_id, "message": "Product updated successfully."}


@router.delete("/products/{product_id}")
async def delete_product(request: Request, product_id: int, admin_user: dict = Depends(get_current_admin)):
    def delete():
        with get_db() as conn:
            cursor = conn.execute("DELETE FROM catalog_product WHERE id = ?", (product_id,))
            return cursor.rowcount > 0

    success = await run_in_threadpool(delete)
    if not success:
        raise HTTPException(status_code=404, detail="Product not found.")
    await _invalidate(request, memory_cache.invalidate_products)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "delete_product",
        "product",
        str(product_id),
        f"Deleted product #{product_id}",
    )
    return {"success": True, "message": "Product deleted successfully."}


@router.patch("/products/{product_id}/toggle")
async def toggle_product_published(request: Request, product_id: int, admin_user: dict = Depends(get_current_admin)):
    def toggle():
        with get_db() as conn:
            row = conn.execute("SELECT is_published FROM catalog_product WHERE id = ?", (product_id,)).fetchone()
            if not row:
                return None
            new_val = 0 if row["is_published"] else 1
            conn.execute("UPDATE catalog_product SET is_published = ? WHERE id = ?", (new_val, product_id))
            return bool(new_val)

    status_val = await run_in_threadpool(toggle)
    if status_val is None:
        raise HTTPException(status_code=404, detail="Product not found.")
    await _invalidate(request, memory_cache.invalidate_products)
    return {"success": True, "is_published": status_val}


@router.patch("/products/{product_id}/toggle-stock")
async def toggle_product_stock(request: Request, product_id: int, admin_user: dict = Depends(get_current_admin)):
    def toggle():
        with get_db() as conn:
            row = conn.execute("SELECT stock_status FROM catalog_product WHERE id = ?", (product_id,)).fetchone()
            if not row:
                return None
            curr = (row["stock_status"] or "in_stock").lower()
            new_val = "out_of_stock" if curr == "in_stock" else "in_stock"
            conn.execute("UPDATE catalog_product SET stock_status = ? WHERE id = ?", (new_val, product_id))
            return new_val

    status_val = await run_in_threadpool(toggle)
    if status_val is None:
        raise HTTPException(status_code=404, detail="Product not found.")
    await _invalidate(request, memory_cache.invalidate_products)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "toggle_stock",
        "product",
        str(product_id),
        f"Stock -> {status_val}",
    )
    return {"success": True, "stock_status": status_val}


@router.patch("/products/{product_id}/toggle-bestseller")
async def toggle_product_bestseller(request: Request, product_id: int, admin_user: dict = Depends(get_current_admin)):
    def toggle():
        with get_db() as conn:
            row = conn.execute("SELECT badge FROM catalog_product WHERE id = ?", (product_id,)).fetchone()
            if not row:
                return None
            curr = (row["badge"] or "").lower()
            new_val = "" if curr == "bestseller" else "bestseller"
            conn.execute("UPDATE catalog_product SET badge = ? WHERE id = ?", (new_val, product_id))
            return new_val

    badge_val = await run_in_threadpool(toggle)
    if badge_val is None:
        raise HTTPException(status_code=404, detail="Product not found.")
    await _invalidate(request, memory_cache.invalidate_products)
    return {"success": True, "badge": badge_val}


# --- Certificates ---
@router.get("/admin/certificates")
async def admin_list_certificates(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch_all():
        with get_db() as conn:
            cursor = conn.execute(
                """
                SELECT id, title, issuer, description, credential_id,
                       issued_on, expires_on, document_url, display_order, is_published
                FROM catalog_certificate
                ORDER BY display_order ASC, id DESC
                """
            )
            return [
                {
                    "id": r["id"],
                    "title": r["title"],
                    "issuer": r["issuer"] or "",
                    "description": r["description"] or "",
                    "credential_id": r["credential_id"] or "",
                    "issued_on": r["issued_on"],
                    "expires_on": r["expires_on"],
                    "document_url": r["document_url"] or "",
                    "display_order": r["display_order"] or 0,
                    "is_published": bool(r["is_published"]),
                }
                for r in cursor.fetchall()
            ]

    return {"certificates": await run_in_threadpool(fetch_all)}


@router.post("/certificates")
async def create_certificate(request: Request, payload: CertificatePayload, admin_user: dict = Depends(get_current_admin)):
    clean_doc = normalize_image_url(payload.document_url)

    def insert():
        with get_db() as conn:
            cursor = conn.execute(
                """
                INSERT INTO catalog_certificate (
                    title, issuer, description, credential_id,
                    issued_on, expires_on, document_url, display_order, is_published
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.title.strip(),
                    (payload.issuer or "").strip(),
                    (payload.description or "").strip(),
                    (payload.credential_id or "").strip(),
                    payload.issued_on or None,
                    payload.expires_on or None,
                    clean_doc,
                    payload.display_order or 0,
                    1 if (payload.is_published is None or payload.is_published) else 0,
                ),
            )
            return cursor.lastrowid

    cert_id = await run_in_threadpool(insert)
    await _invalidate(request, memory_cache.invalidate_certificates)
    return {"success": True, "id": cert_id, "message": "Certificate added successfully."}


@router.put("/certificates/{cert_id}")
async def update_certificate(
    request: Request,
    cert_id: int,
    payload: CertificatePayload,
    admin_user: dict = Depends(get_current_admin),
):
    clean_doc = normalize_image_url(payload.document_url)

    def update():
        with get_db() as conn:
            cursor = conn.execute(
                """
                UPDATE catalog_certificate SET
                    title = ?, issuer = ?, description = ?, credential_id = ?,
                    issued_on = ?, expires_on = ?, document_url = ?,
                    display_order = ?, is_published = ?
                WHERE id = ?
                """,
                (
                    payload.title.strip(),
                    (payload.issuer or "").strip(),
                    (payload.description or "").strip(),
                    (payload.credential_id or "").strip(),
                    payload.issued_on or None,
                    payload.expires_on or None,
                    clean_doc,
                    payload.display_order or 0,
                    1 if (payload.is_published is None or payload.is_published) else 0,
                    cert_id,
                ),
            )
            return cursor.rowcount > 0

    success = await run_in_threadpool(update)
    if not success:
        raise HTTPException(status_code=404, detail="Certificate not found.")
    await _invalidate(request, memory_cache.invalidate_certificates)
    return {"success": True, "id": cert_id, "message": "Certificate updated successfully."}


@router.delete("/certificates/{cert_id}")
async def delete_certificate(request: Request, cert_id: int, admin_user: dict = Depends(get_current_admin)):
    def delete():
        with get_db() as conn:
            cursor = conn.execute("DELETE FROM catalog_certificate WHERE id = ?", (cert_id,))
            return cursor.rowcount > 0

    success = await run_in_threadpool(delete)
    if not success:
        raise HTTPException(status_code=404, detail="Certificate not found.")
    await _invalidate(request, memory_cache.invalidate_certificates)
    return {"success": True, "message": "Certificate deleted successfully."}


@router.patch("/certificates/{cert_id}/toggle")
async def toggle_certificate_published(request: Request, cert_id: int, admin_user: dict = Depends(get_current_admin)):
    def toggle():
        with get_db() as conn:
            row = conn.execute("SELECT is_published FROM catalog_certificate WHERE id = ?", (cert_id,)).fetchone()
            if not row:
                return None
            new_val = 0 if row["is_published"] else 1
            conn.execute("UPDATE catalog_certificate SET is_published = ? WHERE id = ?", (new_val, cert_id))
            return bool(new_val)

    status_val = await run_in_threadpool(toggle)
    if status_val is None:
        raise HTTPException(status_code=404, detail="Certificate not found.")
    await _invalidate(request, memory_cache.invalidate_certificates)
    return {"success": True, "is_published": status_val}


# --- Brands ---
@router.get("/admin/brands")
async def admin_list_brands(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch_all():
        with get_db() as conn:
            cursor = conn.execute(
                """
                SELECT id, name, summary, website_url, logo_url, display_order, is_published
                FROM catalog_brand
                ORDER BY name COLLATE NOCASE ASC
                """
            )
            return [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "summary": r["summary"] or "",
                    "website_url": r["website_url"] or "",
                    "logo_url": r["logo_url"] or "",
                    "display_order": r["display_order"] or 0,
                    "is_published": bool(r["is_published"]),
                }
                for r in cursor.fetchall()
            ]

    return {"brands": await run_in_threadpool(fetch_all)}


@router.post("/brands")
async def create_brand(request: Request, payload: BrandPayload, admin_user: dict = Depends(get_current_admin)):
    clean_logo = normalize_image_url(payload.logo_url)

    def insert():
        with get_db() as conn:
            cursor = conn.execute(
                """
                INSERT INTO catalog_brand (
                    name, summary, website_url, logo_url, display_order, is_published
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.name.strip(),
                    (payload.summary or "").strip(),
                    (payload.website_url or "").strip(),
                    clean_logo,
                    payload.display_order or 0,
                    1 if (payload.is_published is None or payload.is_published) else 0,
                ),
            )
            return cursor.lastrowid

    brand_id = await run_in_threadpool(insert)
    await _invalidate(request, memory_cache.invalidate_brands)
    return {"success": True, "id": brand_id, "message": "Brand added successfully."}


@router.put("/brands/{brand_id}")
async def update_brand(
    request: Request,
    brand_id: int,
    payload: BrandPayload,
    admin_user: dict = Depends(get_current_admin),
):
    clean_logo = normalize_image_url(payload.logo_url)

    def update():
        with get_db() as conn:
            cursor = conn.execute(
                """
                UPDATE catalog_brand SET
                    name = ?, summary = ?, website_url = ?, logo_url = ?,
                    display_order = ?, is_published = ?
                WHERE id = ?
                """,
                (
                    payload.name.strip(),
                    (payload.summary or "").strip(),
                    (payload.website_url or "").strip(),
                    clean_logo,
                    payload.display_order or 0,
                    1 if (payload.is_published is None or payload.is_published) else 0,
                    brand_id,
                ),
            )
            return cursor.rowcount > 0

    success = await run_in_threadpool(update)
    if not success:
        raise HTTPException(status_code=404, detail="Brand not found.")
    await _invalidate(request, memory_cache.invalidate_brands)
    return {"success": True, "id": brand_id, "message": "Brand updated successfully."}


@router.delete("/brands/{brand_id}")
async def delete_brand(request: Request, brand_id: int, admin_user: dict = Depends(get_current_admin)):
    def delete():
        with get_db() as conn:
            cursor = conn.execute("DELETE FROM catalog_brand WHERE id = ?", (brand_id,))
            return cursor.rowcount > 0

    success = await run_in_threadpool(delete)
    if not success:
        raise HTTPException(status_code=404, detail="Brand not found.")
    await _invalidate(request, memory_cache.invalidate_brands)
    return {"success": True, "message": "Brand deleted successfully."}


@router.patch("/brands/{brand_id}/toggle")
async def toggle_brand_published(request: Request, brand_id: int, admin_user: dict = Depends(get_current_admin)):
    def toggle():
        with get_db() as conn:
            row = conn.execute("SELECT is_published FROM catalog_brand WHERE id = ?", (brand_id,)).fetchone()
            if not row:
                return None
            new_val = 0 if row["is_published"] else 1
            conn.execute("UPDATE catalog_brand SET is_published = ? WHERE id = ?", (new_val, brand_id))
            return bool(new_val)

    status_val = await run_in_threadpool(toggle)
    if status_val is None:
        raise HTTPException(status_code=404, detail="Brand not found.")
    await _invalidate(request, memory_cache.invalidate_brands)
    return {"success": True, "is_published": status_val}
