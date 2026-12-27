import { Hono, type MiddlewareHandler } from "hono";
import type { AdminUser, Env } from "../types";
import { authenticateAdmin } from "../lib/auth";
import {
  ALLOWED_UPLOAD_EXTENSIONS,
  CATEGORY_LABELS,
  inferContentType,
  normalizeImageUrl,
  parseOptionalNonNegInt,
  parseOptionalNullableFiniteNum,
  parseOptionalNullablePositiveInt,
  parsePositiveIntId,
  readJsonObject,
  recordAuditLog,
  validateUploadBytes,
} from "../lib/utils";

export const adminRoutes = new Hono<{ Bindings: Env; Variables: { adminUser: AdminUser } }>();

// Scoped auth middleware attached explicitly to admin endpoints (never intercepts unmatched /api/*)
const requireAdmin: MiddlewareHandler<{
  Bindings: Env;
  Variables: { adminUser: AdminUser };
}> = async (c, next) => {
  const auth = await authenticateAdmin(c.req.header("Authorization"), c.env);
  if (!auth.user) {
    return c.json({ detail: auth.error }, (auth.status as 401 | 403) || 401);
  }
  c.set("adminUser", auth.user);
  await next();
};

// --- File Upload (R2) ---
adminRoutes.post("/upload", requireAdmin, async (c) => {
  if (!c.env.UPLOADS) {
    return c.json(
      {
        detail:
          "Upload storage (R2) is not configured on this deployment. Please paste an image URL instead.",
      },
      503
    );
  }
  const adminUser = c.get("adminUser");
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ detail: "Expected multipart/form-data upload." }, 400);
  }
  const file = formData.get("file");

  if (!(file instanceof File)) {
    return c.json({ detail: "No file uploaded." }, 400);
  }

  const name = file.name || "";
  const dotIdx = name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
  if (!ext || !ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    return c.json(
      { detail: `Unsupported format '${ext}'. Allowed: JPG, PNG, WEBP, GIF, PDF` },
      400
    );
  }

  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const validationErr = validateUploadBytes(ext, bytes);
  if (validationErr) {
    const status = validationErr.includes("maximum allowed size") ? 413 : 400;
    return c.json({ detail: validationErr }, status);
  }

  const randomHex = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const cleanFilename = `${Math.floor(Date.now() / 1000)}_${randomHex}${ext}`;
  const r2Key = `uploads/${cleanFilename}`;

  const rawType = (file.type || "").trim().toLowerCase();
  const contentType =
    !rawType || rawType === "application/octet-stream" ? inferContentType(ext) : rawType;

  await c.env.UPLOADS.put(r2Key, bytes, {
    httpMetadata: {
      contentType,
      cacheControl: "public, max-age=2592000, immutable",
    },
  });

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "upload_file",
    "media",
    cleanFilename,
    `Uploaded ${cleanFilename} (${bytes.length} bytes) to R2`
  );

  return c.json({
    success: true,
    filename: cleanFilename,
    url: `/assets/uploads/${cleanFilename}`,
    message: "File uploaded and stored in Cloudflare R2.",
  });
});

adminRoutes.get("/admin/me", requireAdmin, (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  return c.json({ user: c.get("adminUser") });
});

adminRoutes.get("/admin/audit-log", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, actor_email, action, entity_type, entity_id, summary, created_at
     FROM admin_audit_log
     ORDER BY id DESC
     LIMIT 100`
  ).all();
  return c.json({ logs: results });
});

// --- On-Demand Inquiries ---
adminRoutes.get("/admin/onorder", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, customer_name, phone, product_title, brand, category, notes, status, created_at
     FROM catalog_ondemand_order
     ORDER BY id DESC`
  ).all();
  return c.json({ orders: results });
});

adminRoutes.patch("/admin/onorder/:orderId", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const orderId = parsePositiveIntId(c.req.param("orderId"));
  if (!orderId) return c.json({ detail: "Invalid order ID." }, 400);

  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  const statusVal = typeof body.status === "string" ? body.status.trim() : "";
  if (!statusVal || statusVal.length > 30) {
    return c.json({ detail: "Status is required (1 to 30 characters)." }, 422);
  }

  const res = await c.env.DB.prepare("UPDATE catalog_ondemand_order SET status = ? WHERE id = ?")
    .bind(statusVal, orderId)
    .run();
  if (!res.meta.changes) return c.json({ detail: "Order not found." }, 404);

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "update_onorder_status",
    "ondemand_order",
    String(orderId),
    `Order #${orderId} -> ${statusVal}`
  );
  return c.json({ success: true, message: `Order #${orderId} status updated to ${statusVal}.` });
});

adminRoutes.delete("/admin/onorder/:orderId", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const orderId = parsePositiveIntId(c.req.param("orderId"));
  if (!orderId) return c.json({ detail: "Invalid order ID." }, 400);

  const res = await c.env.DB.prepare("DELETE FROM catalog_ondemand_order WHERE id = ?")
    .bind(orderId)
    .run();
  if (!res.meta.changes) return c.json({ detail: "Order not found." }, 404);

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "delete_onorder",
    "ondemand_order",
    String(orderId),
    `Deleted inquiry #${orderId}`
  );
  return c.json({ success: true, message: `Inquiry #${orderId} deleted successfully.` });
});

// --- Admin Stats & Settings ---
adminRoutes.get("/admin/stats", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const [total, inStock, bestsellers, deals, inquiries, onorderProducts, openRepairs] =
    await Promise.all([
      c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM catalog_product").first<{ cnt: number }>(),
      c.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM catalog_product WHERE stock_status = 'in_stock' OR stock_status IS NULL OR stock_status = ''"
      ).first<{ cnt: number }>(),
      c.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM catalog_product WHERE badge = 'bestseller'"
      ).first<{ cnt: number }>(),
      c.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM catalog_product WHERE original_price IS NOT NULL AND original_price > price"
      ).first<{ cnt: number }>(),
      c.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM catalog_ondemand_order WHERE LOWER(status) = 'pending'"
      ).first<{ cnt: number }>(),
      c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM catalog_ondemand_product").first<{ cnt: number }>(),
      c.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM repair_ticket WHERE status NOT IN ('Delivered', 'Cancelled')"
      ).first<{ cnt: number }>(),
    ]);

  return c.json({
    total_products: total?.cnt ?? 0,
    in_stock: inStock?.cnt ?? 0,
    bestsellers: bestsellers?.cnt ?? 0,
    deals: deals?.cnt ?? 0,
    inquiries: inquiries?.cnt ?? 0,
    onorder_products: onorderProducts?.cnt ?? 0,
    open_repairs: openRepairs?.cnt ?? 0,
  });
});

adminRoutes.put("/admin/settings", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  if (
    typeof body.settings !== "object" ||
    body.settings === null ||
    Array.isArray(body.settings)
  ) {
    return c.json({ detail: "Field 'settings' must be an object." }, 422);
  }
  const settings = body.settings as Record<string, unknown>;

  const stmts: D1PreparedStatement[] = [];
  for (const [k, v] of Object.entries(settings)) {
    const cleanKey = String(k).trim().slice(0, 80);
    if (!cleanKey) continue;
    const cleanVal = v !== null && v !== undefined ? String(v) : "";
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO store_settings (key, value, updated_at)
         VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      ).bind(cleanKey, cleanVal)
    );
  }
  if (stmts.length > 0) {
    await c.env.DB.batch(stmts);
  }

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "update_settings",
    "store_settings",
    "global",
    `Updated ${Object.keys(settings).length} storefront settings`
  );
  return c.json({ success: true, message: "Live storefront settings updated." });
});

// --- On-Demand Products ---
adminRoutes.get("/admin/onorder/products", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, brand, category, specs, eta, image_url, is_featured, display_order
     FROM catalog_ondemand_product
     ORDER BY is_featured DESC, display_order ASC, id DESC`
  ).all();
  return c.json({ products: results });
});

adminRoutes.post("/onorder/products", requireAdmin, async (c) => {
  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 200) {
    return c.json({ detail: "Product name is required (1 to 200 characters)." }, 422);
  }
  if (typeof body.brand !== "string" || !body.brand.trim() || body.brand.trim().length > 100) {
    return c.json({ detail: "Brand is required (1 to 100 characters)." }, 422);
  }
  if (typeof body.category !== "string" || !body.category.trim() || body.category.trim().length > 60) {
    return c.json({ detail: "Category is required (1 to 60 characters)." }, 422);
  }
  if (typeof body.specs !== "string" || !body.specs.trim() || body.specs.trim().length > 1000) {
    return c.json({ detail: "Specs are required (1 to 1000 characters)." }, 422);
  }
  const disp = parseOptionalNonNegInt(body.display_order, 0);
  if (!disp.ok) {
    return c.json({ detail: "display_order must be a non-negative integer." }, 422);
  }

  const etaVal = typeof body.eta === "string" && body.eta.trim() ? body.eta.trim() : "24-48 Hours";
  const imageUrl = typeof body.image_url === "string" ? body.image_url : "";

  const res = await c.env.DB.prepare(
    `INSERT INTO catalog_ondemand_product (name, brand, category, specs, eta, image_url, is_featured, display_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      body.name.trim(),
      body.brand.trim(),
      body.category.trim(),
      body.specs.trim(),
      etaVal,
      normalizeImageUrl(imageUrl),
      body.is_featured ? 1 : 0,
      disp.value
    )
    .run();

  return c.json({
    success: true,
    id: res.meta.last_row_id,
    message: "On-Demand product added.",
  });
});

adminRoutes.put("/onorder/products/:itemId", requireAdmin, async (c) => {
  const itemId = parsePositiveIntId(c.req.param("itemId"));
  if (!itemId) return c.json({ detail: "Invalid on-demand product ID." }, 400);

  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 200) {
    return c.json({ detail: "Product name is required (1 to 200 characters)." }, 422);
  }
  if (typeof body.brand !== "string" || !body.brand.trim() || body.brand.trim().length > 100) {
    return c.json({ detail: "Brand is required (1 to 100 characters)." }, 422);
  }
  if (typeof body.category !== "string" || !body.category.trim() || body.category.trim().length > 60) {
    return c.json({ detail: "Category is required (1 to 60 characters)." }, 422);
  }
  if (typeof body.specs !== "string" || !body.specs.trim() || body.specs.trim().length > 1000) {
    return c.json({ detail: "Specs are required (1 to 1000 characters)." }, 422);
  }
  const disp = parseOptionalNonNegInt(body.display_order, 0);
  if (!disp.ok) {
    return c.json({ detail: "display_order must be a non-negative integer." }, 422);
  }

  const etaVal = typeof body.eta === "string" && body.eta.trim() ? body.eta.trim() : "24-48 Hours";
  const imageUrl = typeof body.image_url === "string" ? body.image_url : "";

  const res = await c.env.DB.prepare(
    `UPDATE catalog_ondemand_product
     SET name=?, brand=?, category=?, specs=?, eta=?, image_url=?, is_featured=?, display_order=?
     WHERE id=?`
  )
    .bind(
      body.name.trim(),
      body.brand.trim(),
      body.category.trim(),
      body.specs.trim(),
      etaVal,
      normalizeImageUrl(imageUrl),
      body.is_featured ? 1 : 0,
      disp.value,
      itemId
    )
    .run();

  if (!res.meta.changes) return c.json({ detail: "On-Demand product not found." }, 404);
  return c.json({ success: true, id: itemId, message: "On-Demand product updated." });
});

adminRoutes.delete("/onorder/products/:itemId", requireAdmin, async (c) => {
  const itemId = parsePositiveIntId(c.req.param("itemId"));
  if (!itemId) return c.json({ detail: "Invalid on-demand product ID." }, 400);

  const res = await c.env.DB.prepare("DELETE FROM catalog_ondemand_product WHERE id = ?")
    .bind(itemId)
    .run();
  if (!res.meta.changes) return c.json({ detail: "On-Demand product not found." }, 404);
  return c.json({ success: true, message: "On-Demand product deleted." });
});

adminRoutes.patch("/onorder/products/:itemId/toggle-featured", requireAdmin, async (c) => {
  const itemId = parsePositiveIntId(c.req.param("itemId"));
  if (!itemId) return c.json({ detail: "Invalid on-demand product ID." }, 400);

  const row = await c.env.DB.prepare(
    "SELECT is_featured FROM catalog_ondemand_product WHERE id = ?"
  )
    .bind(itemId)
    .first<{ is_featured: number }>();
  if (!row) return c.json({ detail: "On-Demand product not found." }, 404);

  const newVal = row.is_featured ? 0 : 1;
  await c.env.DB.prepare("UPDATE catalog_ondemand_product SET is_featured = ? WHERE id = ?")
    .bind(newVal, itemId)
    .run();
  return c.json({ success: true, is_featured: Boolean(newVal) });
});

// --- Visitor Activity ---
adminRoutes.get("/admin/activity", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const [active5m, visitorsToday, viewsToday, recentUsers, recentEvents] = await Promise.all([
    c.env.DB.prepare(
      "SELECT COUNT(DISTINCT client_id) AS cnt FROM site_activity WHERE created_at >= datetime('now', '-5 minutes')"
    ).first<{ cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(DISTINCT client_id) AS cnt FROM site_activity WHERE date(created_at) = date('now')"
    ).first<{ cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM site_activity WHERE event_type = 'page_view' AND date(created_at) = date('now')"
    ).first<{ cnt: number }>(),
    c.env.DB.prepare(
      `SELECT
         client_id,
         MAX(device_info) AS device_info,
         (SELECT page FROM site_activity s2 WHERE s2.client_id = s1.client_id ORDER BY id DESC LIMIT 1) AS last_page,
         COUNT(*) AS hits,
         MAX(created_at) AS last_seen
       FROM site_activity s1
       GROUP BY client_id
       ORDER BY MAX(id) DESC
       LIMIT 25`
    ).all(),
    c.env.DB.prepare(
      `SELECT id, event_type, page, detail, client_id, device_info, created_at
       FROM site_activity
       ORDER BY id DESC
       LIMIT 40`
    ).all(),
  ]);

  return c.json({
    active_users_5m: active5m?.cnt ?? 0,
    visitors_today: visitorsToday?.cnt ?? 0,
    page_views_today: viewsToday?.cnt ?? 0,
    recent_users: recentUsers.results,
    recent_activity: recentEvents.results,
  });
});

adminRoutes.delete("/admin/activity", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  await c.env.DB.prepare("DELETE FROM site_activity").run();
  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "clear_activity",
    "site_activity",
    "all",
    "Cleared visitor activity log"
  );
  return c.json({ success: true, message: "Activity log cleared." });
});

// --- Products ---
adminRoutes.get("/admin/products", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.name, p.category, p.brand_id, p.description,
            p.image_url, p.price, p.original_price, p.stock_status,
            p.badge, p.warranty, p.product_url, p.display_order,
            p.is_published, p.subtype, b.name AS brand_name
     FROM catalog_product p
     LEFT JOIN catalog_brand b ON p.brand_id = b.id
     ORDER BY p.id DESC`
  ).all<Record<string, unknown>>();

  const products = results.map((row) => {
    const catVal = String(row.category || "");
    const subVal = String(row.subtype || "").trim();
    const subLower = subVal.toLowerCase();
    const priceVal = row.price !== null && row.price !== undefined ? Number(row.price) : null;
    const origPriceVal =
      row.original_price !== null && row.original_price !== undefined
        ? Number(row.original_price)
        : null;
    let discountPct: number | null = null;
    let savings: number | null = null;
    if (origPriceVal && priceVal && origPriceVal > priceVal) {
      discountPct = Math.round(((origPriceVal - priceVal) / origPriceVal) * 100);
      savings = Math.round((origPriceVal - priceVal) * 100) / 100;
    }
    return {
      id: row.id,
      name: String(row.name || ""),
      category: catVal,
      category_label: CATEGORY_LABELS[catVal] || catVal.charAt(0).toUpperCase() + catVal.slice(1),
      brand_id: row.brand_id,
      brand: String(row.brand_name || ""),
      description: String(row.description || ""),
      image_url: String(row.image_url || ""),
      price: priceVal,
      original_price: origPriceVal,
      discount_pct: discountPct,
      savings,
      stock_status: String(row.stock_status || "in_stock"),
      badge: String(row.badge || ""),
      warranty: String(row.warranty || ""),
      product_url: String(row.product_url || ""),
      display_order: Number(row.display_order || 0),
      is_published: Boolean(row.is_published),
      subtype: subVal,
      is_usb: subLower.includes("usb"),
      is_wireless: subLower.includes("wireless"),
      is_combo: subLower.includes("combo"),
    };
  });

  return c.json({ products });
});

function escapeCsvCell(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  if (s.includes('"') || s.includes(",") || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

adminRoutes.get("/admin/products/export-csv", requireAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.*, b.name AS brand_name
     FROM catalog_product p
     LEFT JOIN catalog_brand b ON p.brand_id = b.id
     ORDER BY p.id ASC`
  ).all<Record<string, unknown>>();

  const headers = [
    "id",
    "name",
    "category",
    "brand",
    "price",
    "original_price",
    "stock_status",
    "badge",
    "warranty",
    "subtype",
    "is_published",
    "description",
    "image_url",
  ];
  const lines = [headers.join(",")];
  for (const r of results) {
    lines.push(
      [
        r.id,
        r.name,
        r.category,
        r.brand_name || "",
        r.price ?? "",
        r.original_price ?? "",
        r.stock_status || "in_stock",
        r.badge || "",
        r.warranty || "",
        r.subtype || "",
        r.is_published ? 1 : 0,
        r.description || "",
        r.image_url || "",
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }

  const csvBody = "\uFEFF" + lines.join("\r\n");
  return new Response(csvBody, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="deep_computers_inventory.csv"',
    },
  });
});

function parseCsvRows(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cols) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] ?? "";
    });
    return obj;
  });
}

adminRoutes.post("/admin/products/import-csv", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ detail: "Expected multipart/form-data CSV upload." }, 400);
  }
  const file = formData.get("file");
  if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".csv")) {
    return c.json({ detail: "Please upload a .csv file." }, 400);
  }
  if (file.size > 2 * 1024 * 1024) {
    return c.json({ detail: "CSV file must be under 2 MB." }, 413);
  }

  const text = await file.text();
  const rows = parseCsvRows(text);
  if (rows.length === 0) {
    return c.json({ detail: "CSV file is empty or missing headers." }, 400);
  }

  const { results: brandRows } = await c.env.DB.prepare("SELECT id, name FROM catalog_brand").all<{
    id: number;
    name: string;
  }>();
  const brandMap = new Map<string, number>();
  for (const b of brandRows) {
    brandMap.set(b.name.trim().toLowerCase(), b.id);
  }

  let created = 0;
  let updated = 0;

  for (const row of rows) {
    const name = (row.name || "").trim();
    if (!name) continue;
    const category = (row.category || "accessories").trim().toLowerCase() || "accessories";
    const brandName = (row.brand || "").trim();
    let brandId: number | null = brandName ? brandMap.get(brandName.toLowerCase()) ?? null : null;

    if (brandName && brandId === null) {
      const br = await c.env.DB.prepare(
        "INSERT INTO catalog_brand (name, summary, website_url, logo_url, display_order, is_published) VALUES (?, '', '', '', 0, 1)"
      )
        .bind(brandName.slice(0, 120))
        .run();
      brandId = br.meta.last_row_id;
      brandMap.set(brandName.toLowerCase(), brandId);
    }

    const toNum = (v?: string) => {
      const s = (v || "").trim();
      return s && Number.isFinite(Number(s)) ? Number(s) : null;
    };

    const price = toNum(row.price);
    const origPrice = toNum(row.original_price);
    const stockStatus = (row.stock_status || "in_stock").trim() || "in_stock";
    const badge = (row.badge || "").trim();
    const warranty = (row.warranty || "").trim();
    const subtype = (row.subtype || "").trim();
    const desc = (row.description || "").trim();
    const img = normalizeImageUrl(row.image_url);
    const pub = ["0", "false", "False"].includes(String(row.is_published ?? "1").trim()) ? 0 : 1;
    const pidRaw = (row.id || "").trim();

    if (/^\d+$/.test(pidRaw)) {
      const upd = await c.env.DB.prepare(
        `UPDATE catalog_product SET
           name=?, category=?, brand_id=?, description=?, image_url=?,
           price=?, original_price=?, stock_status=?, badge=?, warranty=?,
           is_published=?, subtype=?
         WHERE id=?`
      )
        .bind(
          name.slice(0, 160),
          category.slice(0, 40),
          brandId,
          desc,
          img,
          price,
          origPrice,
          stockStatus.slice(0, 30),
          badge.slice(0, 40),
          warranty.slice(0, 80),
          pub,
          subtype.slice(0, 100),
          Number(pidRaw)
        )
        .run();
      if (upd.meta.changes > 0) {
        updated++;
        continue;
      }
    }

    await c.env.DB.prepare(
      `INSERT INTO catalog_product (
         name, category, brand_id, description, image_url,
         price, original_price, stock_status, badge, warranty,
         product_url, display_order, is_published, subtype
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?)`
    )
      .bind(
        name.slice(0, 160),
        category.slice(0, 40),
        brandId,
        desc,
        img,
        price,
        origPrice,
        stockStatus.slice(0, 30),
        badge.slice(0, 40),
        warranty.slice(0, 80),
        pub,
        subtype.slice(0, 100)
      )
      .run();
    created++;
  }

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "import_csv",
    "product",
    "bulk",
    `CSV import: ${created} created, ${updated} updated`
  );

  return c.json({
    success: true,
    created,
    updated,
    message: `Imported ${created} new products and updated ${updated} existing products.`,
  });
});

interface ValidatedProduct {
  name: string;
  category: string;
  brand_id: number | null;
  description: string;
  image_url: string;
  price: number | null;
  original_price: number | null;
  stock_status: string;
  badge: string;
  warranty: string;
  product_url: string;
  display_order: number;
  is_published: number;
  subtype: string;
}

function validateProductBody(
  body: Record<string, unknown>
): { data: ValidatedProduct; error?: never } | { data?: never; error: string } {
  if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 160) {
    return { error: "Product name is required (1 to 160 characters)." };
  }
  if (
    typeof body.category !== "string" ||
    !body.category.trim() ||
    body.category.trim().length > 40
  ) {
    return { error: "Category is required (1 to 40 characters)." };
  }
  const brandId = parseOptionalNullablePositiveInt(body.brand_id);
  if (!brandId.ok) {
    return { error: "brand_id must be a positive integer or null." };
  }
  const price = parseOptionalNullableFiniteNum(body.price);
  if (!price.ok || (price.value !== null && price.value < 0)) {
    return { error: "price must be a non-negative number or null." };
  }
  const origPrice = parseOptionalNullableFiniteNum(body.original_price);
  if (!origPrice.ok || (origPrice.value !== null && origPrice.value < 0)) {
    return { error: "original_price must be a non-negative number or null." };
  }
  const disp = parseOptionalNonNegInt(body.display_order, 0);
  if (!disp.ok) {
    return { error: "display_order must be a non-negative integer." };
  }
  for (const optKey of [
    "description",
    "image_url",
    "stock_status",
    "badge",
    "warranty",
    "product_url",
    "subtype",
  ] as const) {
    const val = body[optKey];
    if (val !== undefined && val !== null && typeof val !== "string") {
      return { error: `Field '${optKey}' must be a string.` };
    }
  }
  const str = (k: string, def = "") =>
    typeof body[k] === "string" ? (body[k] as string).trim() : def;

  return {
    data: {
      name: body.name.trim(),
      category: body.category.trim(),
      brand_id: brandId.value,
      description: str("description"),
      image_url: normalizeImageUrl(str("image_url")),
      price: price.value,
      original_price: origPrice.value,
      stock_status: str("stock_status", "in_stock") || "in_stock",
      badge: str("badge"),
      warranty: str("warranty"),
      product_url: str("product_url"),
      display_order: disp.value,
      is_published: body.is_published === undefined || body.is_published ? 1 : 0,
      subtype: str("subtype"),
    },
  };
}

adminRoutes.post("/products", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  const parsed = validateProductBody(body);
  if (parsed.error !== undefined) {
    return c.json({ detail: parsed.error }, 422);
  }
  const p = parsed.data;

  if (p.brand_id !== null) {
    const brandExists = await c.env.DB.prepare("SELECT id FROM catalog_brand WHERE id = ?")
      .bind(p.brand_id)
      .first();
    if (!brandExists) {
      return c.json({ detail: `Referenced brand_id ${p.brand_id} does not exist.` }, 400);
    }
  }

  let prodId: number;
  try {
    const res = await c.env.DB.prepare(
      `INSERT INTO catalog_product (
         name, category, brand_id, description, image_url,
         price, original_price, stock_status, badge, warranty,
         product_url, display_order, is_published, subtype
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        p.name,
        p.category,
        p.brand_id,
        p.description,
        p.image_url,
        p.price,
        p.original_price,
        p.stock_status,
        p.badge,
        p.warranty,
        p.product_url,
        p.display_order,
        p.is_published,
        p.subtype
      )
      .run();
    prodId = res.meta.last_row_id;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.toUpperCase().includes("FOREIGN KEY")) {
      return c.json({ detail: "Invalid brand_id reference." }, 400);
    }
    throw err;
  }
  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "create_product",
    "product",
    String(prodId),
    `Created product '${p.name}'`
  );
  return c.json({ success: true, id: prodId, message: "Product created successfully." });
});

adminRoutes.put("/products/:productId", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const productId = parsePositiveIntId(c.req.param("productId"));
  if (!productId) return c.json({ detail: "Invalid product ID." }, 400);

  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  const parsed = validateProductBody(body);
  if (parsed.error !== undefined) {
    return c.json({ detail: parsed.error }, 422);
  }
  const p = parsed.data;

  if (p.brand_id !== null) {
    const brandExists = await c.env.DB.prepare("SELECT id FROM catalog_brand WHERE id = ?")
      .bind(p.brand_id)
      .first();
    if (!brandExists) {
      return c.json({ detail: `Referenced brand_id ${p.brand_id} does not exist.` }, 400);
    }
  }

  let changes = 0;
  try {
    const res = await c.env.DB.prepare(
      `UPDATE catalog_product SET
         name = ?, category = ?, brand_id = ?, description = ?,
         image_url = ?, price = ?, original_price = ?, stock_status = ?,
         badge = ?, warranty = ?, product_url = ?, display_order = ?,
         is_published = ?, subtype = ?
       WHERE id = ?`
    )
      .bind(
        p.name,
        p.category,
        p.brand_id,
        p.description,
        p.image_url,
        p.price,
        p.original_price,
        p.stock_status,
        p.badge,
        p.warranty,
        p.product_url,
        p.display_order,
        p.is_published,
        p.subtype,
        productId
      )
      .run();
    changes = res.meta.changes ?? 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.toUpperCase().includes("FOREIGN KEY")) {
      return c.json({ detail: "Invalid brand_id reference." }, 400);
    }
    throw err;
  }

  if (!changes) return c.json({ detail: "Product not found." }, 404);

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "update_product",
    "product",
    String(productId),
    `Updated product '${p.name}'`
  );
  return c.json({ success: true, id: productId, message: "Product updated successfully." });
});

adminRoutes.delete("/products/:productId", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const productId = parsePositiveIntId(c.req.param("productId"));
  if (!productId) return c.json({ detail: "Invalid product ID." }, 400);

  const res = await c.env.DB.prepare("DELETE FROM catalog_product WHERE id = ?")
    .bind(productId)
    .run();
  if (!res.meta.changes) return c.json({ detail: "Product not found." }, 404);

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "delete_product",
    "product",
    String(productId),
    `Deleted product #${productId}`
  );
  return c.json({ success: true, message: "Product deleted successfully." });
});

adminRoutes.patch("/products/:productId/toggle", requireAdmin, async (c) => {
  const productId = parsePositiveIntId(c.req.param("productId"));
  if (!productId) return c.json({ detail: "Invalid product ID." }, 400);

  const row = await c.env.DB.prepare("SELECT is_published FROM catalog_product WHERE id = ?")
    .bind(productId)
    .first<{ is_published: number }>();
  if (!row) return c.json({ detail: "Product not found." }, 404);

  const newVal = row.is_published ? 0 : 1;
  await c.env.DB.prepare("UPDATE catalog_product SET is_published = ? WHERE id = ?")
    .bind(newVal, productId)
    .run();
  return c.json({ success: true, is_published: Boolean(newVal) });
});

adminRoutes.patch("/products/:productId/toggle-stock", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const productId = parsePositiveIntId(c.req.param("productId"));
  if (!productId) return c.json({ detail: "Invalid product ID." }, 400);

  const row = await c.env.DB.prepare("SELECT stock_status FROM catalog_product WHERE id = ?")
    .bind(productId)
    .first<{ stock_status: string }>();
  if (!row) return c.json({ detail: "Product not found." }, 404);

  const curr = (row.stock_status || "in_stock").toLowerCase();
  const newVal = curr === "in_stock" ? "out_of_stock" : "in_stock";
  await c.env.DB.prepare("UPDATE catalog_product SET stock_status = ? WHERE id = ?")
    .bind(newVal, productId)
    .run();

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "toggle_stock",
    "product",
    String(productId),
    `Stock -> ${newVal}`
  );
  return c.json({ success: true, stock_status: newVal });
});

adminRoutes.patch("/products/:productId/toggle-bestseller", requireAdmin, async (c) => {
  const productId = parsePositiveIntId(c.req.param("productId"));
  if (!productId) return c.json({ detail: "Invalid product ID." }, 400);

  const row = await c.env.DB.prepare("SELECT badge FROM catalog_product WHERE id = ?")
    .bind(productId)
    .first<{ badge: string }>();
  if (!row) return c.json({ detail: "Product not found." }, 404);

  const curr = (row.badge || "").toLowerCase();
  const newVal = curr === "bestseller" ? "" : "bestseller";
  await c.env.DB.prepare("UPDATE catalog_product SET badge = ? WHERE id = ?")
    .bind(newVal, productId)
    .run();
  return c.json({ success: true, badge: newVal });
});

// --- Certificates ---
adminRoutes.get("/admin/certificates", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, issuer, description, credential_id,
            issued_on, expires_on, document_url, display_order, is_published
     FROM catalog_certificate
     ORDER BY display_order ASC, id DESC`
  ).all<Record<string, unknown>>();

  const certificates = results.map((r) => ({
    id: r.id,
    title: r.title,
    issuer: r.issuer || "",
    description: r.description || "",
    credential_id: r.credential_id || "",
    issued_on: r.issued_on,
    expires_on: r.expires_on,
    document_url: r.document_url || "",
    display_order: r.display_order || 0,
    is_published: Boolean(r.is_published),
  }));
  return c.json({ certificates });
});

function validateCertificateBody(body: Record<string, unknown>) {
  if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 160) {
    return { error: "Certificate title is required (1 to 160 characters)." };
  }
  const disp = parseOptionalNonNegInt(body.display_order, 0);
  if (!disp.ok) {
    return { error: "display_order must be a non-negative integer." };
  }
  for (const k of ["issuer", "description", "credential_id", "issued_on", "expires_on", "document_url"] as const) {
    const v = body[k];
    if (v !== undefined && v !== null && typeof v !== "string") {
      return { error: `Field '${k}' must be a string.` };
    }
  }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  return {
    data: {
      title: body.title.trim(),
      issuer: str("issuer"),
      description: str("description"),
      credential_id: str("credential_id"),
      issued_on: str("issued_on") || null,
      expires_on: str("expires_on") || null,
      document_url: normalizeImageUrl(str("document_url")),
      display_order: disp.value,
      is_published: body.is_published === undefined || body.is_published ? 1 : 0,
    },
  };
}

adminRoutes.post("/certificates", requireAdmin, async (c) => {
  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  const parsed = validateCertificateBody(body);
  if (parsed.error !== undefined) {
    return c.json({ detail: parsed.error }, 422);
  }
  const cert = parsed.data;

  const res = await c.env.DB.prepare(
    `INSERT INTO catalog_certificate (
       title, issuer, description, credential_id,
       issued_on, expires_on, document_url, display_order, is_published
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      cert.title,
      cert.issuer,
      cert.description,
      cert.credential_id,
      cert.issued_on,
      cert.expires_on,
      cert.document_url,
      cert.display_order,
      cert.is_published
    )
    .run();

  return c.json({
    success: true,
    id: res.meta.last_row_id,
    message: "Certificate added successfully.",
  });
});

adminRoutes.put("/certificates/:certId", requireAdmin, async (c) => {
  const certId = parsePositiveIntId(c.req.param("certId"));
  if (!certId) return c.json({ detail: "Invalid certificate ID." }, 400);

  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  const parsed = validateCertificateBody(body);
  if (parsed.error !== undefined) {
    return c.json({ detail: parsed.error }, 422);
  }
  const cert = parsed.data;

  const res = await c.env.DB.prepare(
    `UPDATE catalog_certificate SET
       title = ?, issuer = ?, description = ?, credential_id = ?,
       issued_on = ?, expires_on = ?, document_url = ?,
       display_order = ?, is_published = ?
     WHERE id = ?`
  )
    .bind(
      cert.title,
      cert.issuer,
      cert.description,
      cert.credential_id,
      cert.issued_on,
      cert.expires_on,
      cert.document_url,
      cert.display_order,
      cert.is_published,
      certId
    )
    .run();

  if (!res.meta.changes) return c.json({ detail: "Certificate not found." }, 404);
  return c.json({ success: true, id: certId, message: "Certificate updated successfully." });
});

adminRoutes.delete("/certificates/:certId", requireAdmin, async (c) => {
  const certId = parsePositiveIntId(c.req.param("certId"));
  if (!certId) return c.json({ detail: "Invalid certificate ID." }, 400);

  const res = await c.env.DB.prepare("DELETE FROM catalog_certificate WHERE id = ?")
    .bind(certId)
    .run();
  if (!res.meta.changes) return c.json({ detail: "Certificate not found." }, 404);
  return c.json({ success: true, message: "Certificate deleted successfully." });
});

adminRoutes.patch("/certificates/:certId/toggle", requireAdmin, async (c) => {
  const certId = parsePositiveIntId(c.req.param("certId"));
  if (!certId) return c.json({ detail: "Invalid certificate ID." }, 400);

  const row = await c.env.DB.prepare("SELECT is_published FROM catalog_certificate WHERE id = ?")
    .bind(certId)
    .first<{ is_published: number }>();
  if (!row) return c.json({ detail: "Certificate not found." }, 404);

  const newVal = row.is_published ? 0 : 1;
  await c.env.DB.prepare("UPDATE catalog_certificate SET is_published = ? WHERE id = ?")
    .bind(newVal, certId)
    .run();
  return c.json({ success: true, is_published: Boolean(newVal) });
});

// --- Brands ---
adminRoutes.get("/admin/brands", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, summary, website_url, logo_url, display_order, is_published
     FROM catalog_brand
     ORDER BY name COLLATE NOCASE ASC`
  ).all<Record<string, unknown>>();

  const brands = results.map((r) => ({
    id: r.id,
    name: r.name,
    summary: r.summary || "",
    website_url: r.website_url || "",
    logo_url: r.logo_url || "",
    display_order: r.display_order || 0,
    is_published: Boolean(r.is_published),
  }));
  return c.json({ brands });
});

function validateBrandBody(body: Record<string, unknown>) {
  if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 120) {
    return { error: "Brand name is required (1 to 120 characters)." };
  }
  const disp = parseOptionalNonNegInt(body.display_order, 0);
  if (!disp.ok) {
    return { error: "display_order must be a non-negative integer." };
  }
  for (const k of ["summary", "website_url", "logo_url"] as const) {
    const v = body[k];
    if (v !== undefined && v !== null && typeof v !== "string") {
      return { error: `Field '${k}' must be a string.` };
    }
  }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  return {
    data: {
      name: body.name.trim(),
      summary: str("summary"),
      website_url: str("website_url"),
      logo_url: normalizeImageUrl(str("logo_url")),
      display_order: disp.value,
      is_published: body.is_published === undefined || body.is_published ? 1 : 0,
    },
  };
}

adminRoutes.post("/brands", requireAdmin, async (c) => {
  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  const parsed = validateBrandBody(body);
  if (parsed.error !== undefined) {
    return c.json({ detail: parsed.error }, 422);
  }
  const brand = parsed.data;

  let brandId: number;
  try {
    const res = await c.env.DB.prepare(
      `INSERT INTO catalog_brand (
         name, summary, website_url, logo_url, display_order, is_published
       ) VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(
        brand.name,
        brand.summary,
        brand.website_url,
        brand.logo_url,
        brand.display_order,
        brand.is_published
      )
      .run();
    brandId = res.meta.last_row_id;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.toUpperCase().includes("UNIQUE")) {
      return c.json({ detail: "A brand with this name already exists." }, 400);
    }
    throw err;
  }

  return c.json({
    success: true,
    id: brandId,
    message: "Brand added successfully.",
  });
});

adminRoutes.put("/brands/:brandId", requireAdmin, async (c) => {
  const brandId = parsePositiveIntId(c.req.param("brandId"));
  if (!brandId) return c.json({ detail: "Invalid brand ID." }, 400);

  const body = await readJsonObject(c.req);
  if (!body) return c.json({ detail: "Invalid JSON payload." }, 400);

  const parsed = validateBrandBody(body);
  if (parsed.error !== undefined) {
    return c.json({ detail: parsed.error }, 422);
  }
  const brand = parsed.data;

  let changes = 0;
  try {
    const res = await c.env.DB.prepare(
      `UPDATE catalog_brand SET
         name = ?, summary = ?, website_url = ?, logo_url = ?,
         display_order = ?, is_published = ?
       WHERE id = ?`
    )
      .bind(
        brand.name,
        brand.summary,
        brand.website_url,
        brand.logo_url,
        brand.display_order,
        brand.is_published,
        brandId
      )
      .run();
    changes = res.meta.changes ?? 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.toUpperCase().includes("UNIQUE")) {
      return c.json({ detail: "A brand with this name already exists." }, 400);
    }
    throw err;
  }

  if (!changes) return c.json({ detail: "Brand not found." }, 404);
  return c.json({ success: true, id: brandId, message: "Brand updated successfully." });
});

adminRoutes.delete("/brands/:brandId", requireAdmin, async (c) => {
  const brandId = parsePositiveIntId(c.req.param("brandId"));
  if (!brandId) return c.json({ detail: "Invalid brand ID." }, 400);

  // D1 enforces PRAGMA foreign_keys = ON; nullify referencing products before deleting brand
  const [, delRes] = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE catalog_product SET brand_id = NULL WHERE brand_id = ?").bind(
      brandId
    ),
    c.env.DB.prepare("DELETE FROM catalog_brand WHERE id = ?").bind(brandId),
  ]);
  if (!delRes.meta.changes) return c.json({ detail: "Brand not found." }, 404);
  return c.json({ success: true, message: "Brand deleted successfully." });
});

adminRoutes.patch("/brands/:brandId/toggle", requireAdmin, async (c) => {
  const brandId = parsePositiveIntId(c.req.param("brandId"));
  if (!brandId) return c.json({ detail: "Invalid brand ID." }, 400);

  const row = await c.env.DB.prepare("SELECT is_published FROM catalog_brand WHERE id = ?")
    .bind(brandId)
    .first<{ is_published: number }>();
  if (!row) return c.json({ detail: "Brand not found." }, 404);

  const newVal = row.is_published ? 0 : 1;
  await c.env.DB.prepare("UPDATE catalog_brand SET is_published = ? WHERE id = ?")
    .bind(newVal, brandId)
    .run();
  return c.json({ success: true, is_published: Boolean(newVal) });
});
