import { Hono } from "hono";
import type { Env } from "../types";
import {
  CATEGORY_CHOICES,
  mapProductRow,
  readJsonObject,
  summarizeDevice,
} from "../lib/utils";
import {
  PUBLIC_CACHE_KEYS,
  invalidateEdgeCache,
  matchEdgeCache,
  putEdgeCache,
} from "../lib/cache";
import { checkRateLimit, getClientIp } from "../lib/ratelimit";
import { generateQuotePdfBytes, type QuoteCartItemInput, type QuotePdfInput } from "../lib/pdf";

const TEXT_ENCODER = new TextEncoder();

export const publicRoutes = new Hono<{ Bindings: Env }>();

publicRoutes.on(["GET", "HEAD"], "/health", (c) => {
  return c.json({
    status: "ok",
    engine: c.env.UPLOADS
      ? "Cloudflare Workers (Hono + D1 + R2)"
      : "Cloudflare Workers (Hono + D1)",
    service: "Deep Computers & Telecom API",
    version: "3.0.0",
    timestamp: Math.floor(Date.now() / 1000),
  });
});

publicRoutes.get("/brands", async (c) => {
  const cached = await matchEdgeCache(PUBLIC_CACHE_KEYS.BRANDS);
  if (cached) {
    cached.headers.set("Cache-Control", "no-cache, must-revalidate");
    return cached;
  }
  c.header("Cache-Control", "no-cache, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, summary, website_url, logo_url, display_order
     FROM catalog_brand
     WHERE is_published = 1
     ORDER BY name COLLATE NOCASE ASC`
  ).all();
  return putEdgeCache(c, PUBLIC_CACHE_KEYS.BRANDS, c.json({ brands: results }), 120);
});

publicRoutes.get("/certificates", async (c) => {
  const cached = await matchEdgeCache(PUBLIC_CACHE_KEYS.CERTIFICATES);
  if (cached) {
    cached.headers.set("Cache-Control", "no-cache, must-revalidate");
    return cached;
  }
  c.header("Cache-Control", "no-cache, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, issuer, description, credential_id,
            issued_on, expires_on, document_url, display_order
     FROM catalog_certificate
     WHERE is_published = 1
     ORDER BY display_order ASC, title ASC`
  ).all();
  return putEdgeCache(c, PUBLIC_CACHE_KEYS.CERTIFICATES, c.json({ certificates: results }), 300);
});

publicRoutes.get("/products", async (c) => {
  c.header("Cache-Control", "no-cache, must-revalidate");
  const cleanSearch = (c.req.query("search") || "").slice(0, 100).trim().toLowerCase();
  const cleanCat = (c.req.query("category") || "").trim().toLowerCase();
  const cleanSub = (c.req.query("subtype") || "").trim().toLowerCase();
  const isUnfiltered = !cleanSearch && (!cleanCat || cleanCat === "all") && (!cleanSub || cleanSub === "all");

  if (isUnfiltered) {
    const cached = await matchEdgeCache(PUBLIC_CACHE_KEYS.PRODUCTS);
    if (cached) {
      cached.headers.set("Cache-Control", "no-cache, must-revalidate");
      return cached;
    }
  }

  const whereClauses: string[] = ["p.is_published = 1"];
  const binds: unknown[] = [];

  if (cleanCat && cleanCat !== "all") {
    if (cleanCat === "accessories" || cleanCat === "peripherals") {
      whereClauses.push("LOWER(p.category) IN ('accessories', 'peripherals')");
    } else if (cleanCat === "pendrives") {
      whereClauses.push("LOWER(p.category) IN ('storage', 'pendrives')");
    } else {
      whereClauses.push("LOWER(p.category) = ?");
      binds.push(cleanCat);
    }
  }

  if (cleanSub && cleanSub !== "all") {
    whereClauses.push("LOWER(COALESCE(p.subtype, '')) LIKE ?");
    binds.push(`%${cleanSub}%`);
  }

  const sql = `SELECT p.id, p.name, p.category, p.brand_id, p.description,
            p.image_url, p.price, p.original_price, p.stock_status,
            p.badge, p.warranty, p.product_url, p.display_order,
            p.subtype, b.name AS brand_name
     FROM catalog_product p
     LEFT JOIN catalog_brand b ON p.brand_id = b.id
     WHERE ${whereClauses.join(" AND ")}
     ORDER BY p.id DESC`;

  const stmt = c.env.DB.prepare(sql);
  const { results } = await (binds.length > 0 ? stmt.bind(...binds) : stmt).all<
    Record<string, unknown>
  >();

  let items = results.map((row) => mapProductRow(row, false));

  if (cleanSearch) {
    items = items.filter(
      (p) =>
        String(p.name).toLowerCase().includes(cleanSearch) ||
        String(p.description).toLowerCase().includes(cleanSearch) ||
        String(p.brand).toLowerCase().includes(cleanSearch) ||
        String(p.category).toLowerCase().includes(cleanSearch) ||
        String(p.subtype).toLowerCase().includes(cleanSearch)
    );
  }

  const resp = c.json({
    products: items,
    categories: CATEGORY_CHOICES,
  });
  return isUnfiltered ? putEdgeCache(c, PUBLIC_CACHE_KEYS.PRODUCTS, resp, 60) : resp;
});

publicRoutes.get("/onorder/products", async (c) => {
  c.header("Cache-Control", "no-cache, must-revalidate");
  const cleanBrand = (c.req.query("brand") || "").trim().toLowerCase();
  const cleanCat = (c.req.query("category") || "").trim().toLowerCase();
  const cleanSearch = (c.req.query("search") || "").slice(0, 100).trim().toLowerCase();
  const isUnfiltered =
    (!cleanBrand || cleanBrand === "all") && (!cleanCat || cleanCat === "all") && !cleanSearch;

  if (isUnfiltered) {
    const cached = await matchEdgeCache(PUBLIC_CACHE_KEYS.ONORDER_PRODUCTS);
    if (cached) {
      cached.headers.set("Cache-Control", "no-cache, must-revalidate");
      return cached;
    }
  }

  const whereClauses: string[] = [];
  const binds: unknown[] = [];
  if (cleanBrand && cleanBrand !== "all") {
    whereClauses.push("LOWER(brand) = ?");
    binds.push(cleanBrand);
  }
  if (cleanCat && cleanCat !== "all") {
    whereClauses.push("LOWER(category) LIKE ?");
    binds.push(`%${cleanCat}%`);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const stmt = c.env.DB.prepare(
    `SELECT id, name, brand, category, specs, eta, image_url, is_featured, display_order
     FROM catalog_ondemand_product
     ${whereSql}
     ORDER BY display_order ASC, id ASC`
  );
  const { results } = await (binds.length > 0 ? stmt.bind(...binds) : stmt).all<
    Record<string, unknown>
  >();

  let filtered = results;
  if (cleanSearch) {
    filtered = filtered.filter(
      (p) =>
        String(p.name || "").toLowerCase().includes(cleanSearch) ||
        String(p.brand || "").toLowerCase().includes(cleanSearch) ||
        String(p.specs || "").toLowerCase().includes(cleanSearch) ||
        String(p.category || "").toLowerCase().includes(cleanSearch)
    );
  }

  const allBrands = Array.from(
    new Set(filtered.map((p) => String(p.brand || "")).filter(Boolean))
  ).sort();
  const allCategories = Array.from(
    new Set(filtered.map((p) => String(p.category || "")).filter(Boolean))
  ).sort();

  const resp = c.json({
    products: filtered,
    brands: allBrands,
    categories: allCategories,
  });
  return isUnfiltered ? putEdgeCache(c, PUBLIC_CACHE_KEYS.ONORDER_PRODUCTS, resp, 120) : resp;
});

publicRoutes.post("/onorder", async (c) => {
  const rl = checkRateLimit(`onorder:${getClientIp(c.req)}`, 12, 60_000);
  if (!rl.allowed) {
    c.header("Retry-After", String(rl.retryAfterSec));
    return c.json({ detail: "Too many order requests. Please wait a minute and try again." }, 429);
  }
  const body = await readJsonObject(c.req);
  if (!body) {
    return c.json({ detail: "Invalid JSON payload." }, 400);
  }

  if (typeof body.customer_name !== "string") {
    return c.json({ detail: "Customer name must be 2 to 120 characters." }, 422);
  }
  if (typeof body.phone !== "string") {
    return c.json({ detail: "Phone number must be 10 to 20 characters." }, 422);
  }
  if (typeof body.product_title !== "string") {
    return c.json({ detail: "Product title must be 2 to 200 characters." }, 422);
  }
  for (const optKey of ["brand", "category", "notes"] as const) {
    const val = body[optKey];
    if (val !== undefined && val !== null && typeof val !== "string") {
      return c.json({ detail: `Field '${optKey}' must be a string.` }, 422);
    }
  }

  const customerName = body.customer_name.trim();
  const phone = body.phone.trim();
  const productTitle = body.product_title.trim();
  const brand = typeof body.brand === "string" ? body.brand.trim() : "";
  const category = typeof body.category === "string" ? body.category.trim() : "";
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";

  if (customerName.length < 2 || customerName.length > 120) {
    return c.json({ detail: "Customer name must be 2 to 120 characters." }, 422);
  }
  if (phone.length < 10 || phone.length > 20) {
    return c.json({ detail: "Phone number must be 10 to 20 characters." }, 422);
  }
  if (productTitle.length < 2 || productTitle.length > 200) {
    return c.json({ detail: "Product title must be 2 to 200 characters." }, 422);
  }

  const res = await c.env.DB.prepare(
    `INSERT INTO catalog_ondemand_order (customer_name, phone, product_title, brand, category, notes)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(customerName, phone, productTitle, brand, category, notes)
    .run();

  const orderId = res.meta.last_row_id;
  invalidateEdgeCache(c, [PUBLIC_CACHE_KEYS.STATS]);
  const msg =
    `Hello Deep Computers Team! 🛍️\n` +
    `I would like to place an *On-Demand Order*:\n\n` +
    `📌 *Product:* ${productTitle}\n` +
    (brand ? `🏷️ *Brand:* ${brand}\n` : "") +
    (category ? `📂 *Category:* ${category}\n` : "") +
    `👤 *Customer:* ${customerName}\n` +
    `📱 *Phone:* ${phone}\n` +
    (notes ? `📝 *Details / Custom Specs:* ${notes}\n` : "") +
    `\n_Order Ref: #ORD-${orderId}_\n` +
    `Please confirm availability and share the best price quotation on WhatsApp. Thank you!`;

  const encodedMsg = encodeURIComponent(msg);
  return c.json({
    success: true,
    order_id: orderId,
    whatsapp_url: `https://wa.me/919927079209?text=${encodedMsg}`,
    whatsapp_url_alt: `https://wa.me/918218762210?text=${encodedMsg}`,
    whatsapp_url_3: `https://wa.me/919837022521?text=${encodedMsg}`,
    message: "Your on-demand order inquiry has been logged. WhatsApp will now open with details.",
  });
});

publicRoutes.get("/stats", async (c) => {
  const cached = await matchEdgeCache(PUBLIC_CACHE_KEYS.STATS);
  if (cached) {
    cached.headers.set("Cache-Control", "no-cache, must-revalidate");
    return cached;
  }
  c.header("Cache-Control", "no-cache, must-revalidate");

  const [prodRes, inqRes, onorderRes] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT
         COUNT(*) AS total_products,
         COALESCE(SUM(CASE WHEN stock_status = 'in_stock' OR stock_status IS NULL OR stock_status = '' THEN 1 ELSE 0 END), 0) AS in_stock,
         COALESCE(SUM(CASE WHEN badge = 'bestseller' THEN 1 ELSE 0 END), 0) AS bestsellers,
         COALESCE(SUM(CASE WHEN original_price IS NOT NULL AND original_price > price THEN 1 ELSE 0 END), 0) AS deals
       FROM catalog_product
       WHERE is_published = 1`
    ),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM catalog_ondemand_order WHERE LOWER(status) = 'pending'"
    ),
    c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM catalog_ondemand_product"),
  ]);

  const prodRow = (prodRes.results?.[0] || {}) as Record<string, number>;
  const inqRow = (inqRes.results?.[0] || {}) as { cnt?: number };
  const onorderRow = (onorderRes.results?.[0] || {}) as { cnt?: number };

  const resp = c.json({
    total_products: Number(prodRow.total_products ?? 0),
    in_stock: Number(prodRow.in_stock ?? 0),
    bestsellers: Number(prodRow.bestsellers ?? 0),
    deals: Number(prodRow.deals ?? 0),
    inquiries: Number(inqRow.cnt ?? 0),
    onorder_products: Number(onorderRow.cnt ?? 0),
  });
  return putEdgeCache(c, PUBLIC_CACHE_KEYS.STATS, resp, 60);
});

publicRoutes.get("/settings", async (c) => {
  const cached = await matchEdgeCache(PUBLIC_CACHE_KEYS.SETTINGS);
  if (cached) {
    cached.headers.set("Cache-Control", "no-cache, must-revalidate");
    return cached;
  }
  c.header("Cache-Control", "no-cache, must-revalidate");
  const { results } = await c.env.DB.prepare("SELECT key, value FROM store_settings").all<{
    key: string;
    value: string;
  }>();
  const settings: Record<string, string> = {};
  for (const row of results) {
    settings[row.key] = row.value;
  }
  return putEdgeCache(c, PUBLIC_CACHE_KEYS.SETTINGS, c.json({ settings }), 120);
});

publicRoutes.post("/track", async (c) => {
  const rl = checkRateLimit(`track:${getClientIp(c.req)}`, 120, 60_000);
  if (!rl.allowed) {
    return c.json({ ok: true });
  }
  const body = await readJsonObject(c.req);
  if (!body) {
    return c.json({ detail: "Invalid JSON payload." }, 400);
  }

  for (const [k, maxLen] of [
    ["event_type", 40],
    ["page", 120],
    ["detail", 240],
    ["session_id", 64],
  ] as const) {
    const val = body[k];
    if (val !== undefined && val !== null) {
      if (typeof val !== "string") {
        return c.json({ detail: `Field '${k}' must be a string.` }, 422);
      }
      if (val.length > maxLen) {
        return c.json({ detail: `Field '${k}' must be at most ${maxLen} characters.` }, 422);
      }
    }
  }

  const ua = c.req.header("user-agent") || "";
  const deviceInfo = summarizeDevice(ua);
  const rawIp =
    c.req.header("cf-connecting-ip") ||
    (c.req.header("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";

  let cid = (typeof body.session_id === "string" ? body.session_id : "").trim().slice(0, 48);
  if (!cid) {
    const hashBuf = await crypto.subtle.digest(
      "SHA-256",
      TEXT_ENCODER.encode(`${rawIp}:${ua}`)
    );
    const hex = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    cid = `v-${hex.slice(0, 12)}`;
  }

  const evType =
    (typeof body.event_type === "string" ? body.event_type : "page_view").trim().slice(0, 40) ||
    "page_view";
  const page = (typeof body.page === "string" ? body.page : "/").trim().slice(0, 120) || "/";
  const detail = (typeof body.detail === "string" ? body.detail : "").trim().slice(0, 240);

  await c.env.DB.prepare(
    `INSERT INTO site_activity (event_type, page, detail, client_id, device_info)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(evType, page, detail, cid, deviceInfo)
    .run();

  return c.json({ ok: true });
});

publicRoutes.get("/emi/calculate", (c) => {
  const price = Number(c.req.query("price"));
  const downPayment = Number(c.req.query("down_payment") || "0");
  const months = Number(c.req.query("months") || "6");

  if (!Number.isFinite(price) || price <= 0 || price > 10000000) {
    return c.json({ detail: "Invalid price." }, 422);
  }
  if (!Number.isFinite(downPayment) || downPayment < 0) {
    return c.json({ detail: "Invalid down payment." }, 422);
  }
  if (!Number.isInteger(months) || months < 3 || months > 24) {
    return c.json({ detail: "Months must be between 3 and 24." }, 422);
  }
  if (downPayment >= price) {
    return c.json({ detail: "Down payment must be less than product price." }, 400);
  }

  const loanAmount = Math.round((price - downPayment) * 100) / 100;
  const monthlyEmi = Math.round((loanAmount / months) * 100) / 100;
  return c.json({
    price: Math.round(price * 100) / 100,
    down_payment: Math.round(downPayment * 100) / 100,
    loan_amount: loanAmount,
    months,
    interest_rate: 0,
    monthly_emi: monthlyEmi,
  });
});

publicRoutes.post("/quote/pdf", async (c) => {
  const rl = checkRateLimit(`quote-pdf:${getClientIp(c.req)}`, 20, 60_000);
  if (!rl.allowed) {
    c.header("Retry-After", String(rl.retryAfterSec));
    return c.json({ detail: "Too many quotation PDF requests. Please wait a minute." }, 429);
  }
  const body = await readJsonObject(c.req);
  if (!body) {
    return c.json({ detail: "Invalid JSON payload." }, 400);
  }

  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 40) {
    return c.json({ detail: "Quote must include between 1 and 40 items." }, 422);
  }

  for (const [k, maxLen] of [
    ["customer_name", 120],
    ["phone", 20],
    ["notes", 500],
  ] as const) {
    const val = body[k];
    if (val !== undefined && val !== null) {
      if (typeof val !== "string" || val.length > maxLen) {
        return c.json({ detail: `Field '${k}' must be a string up to ${maxLen} characters.` }, 422);
      }
    }
  }

  const validItems: QuoteCartItemInput[] = [];
  for (let i = 0; i < body.items.length; i++) {
    const raw = body.items[i];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return c.json({ detail: `Item ${i + 1} must be an object.` }, 422);
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.name !== "string" || item.name.trim().length === 0 || item.name.length > 200) {
      return c.json({ detail: `Item ${i + 1} name must be 1 to 200 characters.` }, 422);
    }
    if (item.brand !== undefined && item.brand !== null && typeof item.brand !== "string") {
      return c.json({ detail: `Item ${i + 1} brand must be a string.` }, 422);
    }
    let priceVal: number | null = null;
    if (item.price !== undefined && item.price !== null) {
      if (typeof item.price !== "number" || !Number.isFinite(item.price) || item.price < 0) {
        return c.json({ detail: `Item ${i + 1} price must be a non-negative number.` }, 422);
      }
      priceVal = item.price;
    }
    let qtyVal = 1;
    if (item.qty !== undefined && item.qty !== null) {
      if (typeof item.qty !== "number" || !Number.isInteger(item.qty) || item.qty < 1 || item.qty > 99) {
        return c.json({ detail: `Item ${i + 1} qty must be an integer between 1 and 99.` }, 422);
      }
      qtyVal = item.qty;
    }
    let productIdVal: number | null = null;
    if (item.product_id !== undefined && item.product_id !== null) {
      if (typeof item.product_id !== "number" || !Number.isInteger(item.product_id)) {
        return c.json({ detail: `Item ${i + 1} product_id must be an integer.` }, 422);
      }
      productIdVal = item.product_id;
    }
    validItems.push({
      product_id: productIdVal,
      name: item.name.trim(),
      brand: typeof item.brand === "string" ? item.brand.trim() : "",
      price: priceVal,
      qty: qtyVal,
    });
  }

  const quoteInput: QuotePdfInput = {
    customer_name: typeof body.customer_name === "string" ? body.customer_name : "Valued Customer",
    phone: typeof body.phone === "string" ? body.phone : "",
    notes: typeof body.notes === "string" ? body.notes : "",
    items: validItems,
  };

  const pdfBytes = await generateQuotePdfBytes(quoteInput);
  return new Response(pdfBytes, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="DeepComputers_Quote.pdf"',
    },
  });
});
