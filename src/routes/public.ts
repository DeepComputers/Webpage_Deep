import { Hono } from "hono";
import type { Env } from "../types";
import { CATEGORY_CHOICES, CATEGORY_LABELS, readJsonObject, summarizeDevice } from "../lib/utils";
import { generateQuotePdfBytes, type QuoteCartItemInput, type QuotePdfInput } from "../lib/pdf";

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
  c.header("Cache-Control", "no-cache, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, summary, website_url, logo_url, display_order
     FROM catalog_brand
     WHERE is_published = 1
     ORDER BY name COLLATE NOCASE ASC`
  ).all();
  return c.json({ brands: results });
});

publicRoutes.get("/certificates", async (c) => {
  c.header("Cache-Control", "no-cache, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, issuer, description, credential_id,
            issued_on, expires_on, document_url, display_order
     FROM catalog_certificate
     WHERE is_published = 1
     ORDER BY display_order ASC, title ASC`
  ).all();
  return c.json({ certificates: results });
});

publicRoutes.get("/products", async (c) => {
  c.header("Cache-Control", "no-cache, must-revalidate");
  const cleanSearch = (c.req.query("search") || "").slice(0, 100).trim().toLowerCase();
  const cleanCat = (c.req.query("category") || "").trim().toLowerCase();
  const cleanSub = (c.req.query("subtype") || "").trim().toLowerCase();

  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.name, p.category, p.brand_id, p.description,
            p.image_url, p.price, p.original_price, p.stock_status,
            p.badge, p.warranty, p.product_url, p.display_order,
            p.subtype, b.name AS brand_name
     FROM catalog_product p
     LEFT JOIN catalog_brand b ON p.brand_id = b.id
     WHERE p.is_published = 1
     ORDER BY p.id DESC`
  ).all<Record<string, unknown>>();

  let items = results.map((row) => {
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
      brand: String(row.brand_name || ""),
      brand_id: row.brand_id,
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
      subtype: subVal,
      is_usb: subLower.includes("usb"),
      is_wireless: subLower.includes("wireless"),
      is_combo: subLower.includes("combo"),
    };
  });

  if (cleanCat && cleanCat !== "all") {
    if (cleanCat === "accessories" || cleanCat === "peripherals") {
      items = items.filter((p) => ["accessories", "peripherals"].includes(p.category.toLowerCase()));
    } else if (cleanCat === "pendrives") {
      items = items.filter((p) => ["storage", "pendrives"].includes(p.category.toLowerCase()));
    } else {
      items = items.filter((p) => p.category.toLowerCase() === cleanCat);
    }
  }

  if (cleanSub && cleanSub !== "all") {
    items = items.filter((p) => p.subtype.toLowerCase().includes(cleanSub));
  }

  if (cleanSearch) {
    items = items.filter(
      (p) =>
        p.name.toLowerCase().includes(cleanSearch) ||
        p.description.toLowerCase().includes(cleanSearch) ||
        p.brand.toLowerCase().includes(cleanSearch) ||
        p.category.toLowerCase().includes(cleanSearch) ||
        p.subtype.toLowerCase().includes(cleanSearch)
    );
  }

  return c.json({
    products: items,
    categories: CATEGORY_CHOICES,
  });
});

publicRoutes.get("/onorder/products", async (c) => {
  c.header("Cache-Control", "no-cache, must-revalidate");
  const cleanBrand = (c.req.query("brand") || "").trim().toLowerCase();
  const cleanCat = (c.req.query("category") || "").trim().toLowerCase();
  const cleanSearch = (c.req.query("search") || "").slice(0, 100).trim().toLowerCase();

  const { results } = await c.env.DB.prepare(
    `SELECT id, name, brand, category, specs, eta, image_url, is_featured, display_order
     FROM catalog_ondemand_product
     ORDER BY display_order ASC, id ASC`
  ).all<Record<string, unknown>>();

  let filtered = results;
  if (cleanBrand && cleanBrand !== "all") {
    filtered = filtered.filter((p) => String(p.brand || "").toLowerCase() === cleanBrand);
  }
  if (cleanCat && cleanCat !== "all") {
    filtered = filtered.filter((p) => String(p.category || "").toLowerCase().includes(cleanCat));
  }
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

  return c.json({
    products: filtered,
    brands: allBrands,
    categories: allCategories,
  });
});

publicRoutes.post("/onorder", async (c) => {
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
  c.header("Cache-Control", "no-cache, must-revalidate");
  const [total, inStock, bestsellers, deals, inquiries, onorderProducts] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM catalog_product WHERE is_published = 1").first<{ cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM catalog_product WHERE is_published = 1 AND (stock_status = 'in_stock' OR stock_status IS NULL OR stock_status = '')"
    ).first<{ cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM catalog_product WHERE is_published = 1 AND badge = 'bestseller'"
    ).first<{ cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM catalog_product WHERE is_published = 1 AND original_price IS NOT NULL AND original_price > price"
    ).first<{ cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM catalog_ondemand_order WHERE LOWER(status) = 'pending'"
    ).first<{ cnt: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM catalog_ondemand_product").first<{ cnt: number }>(),
  ]);

  return c.json({
    total_products: total?.cnt ?? 0,
    in_stock: inStock?.cnt ?? 0,
    bestsellers: bestsellers?.cnt ?? 0,
    deals: deals?.cnt ?? 0,
    inquiries: inquiries?.cnt ?? 0,
    onorder_products: onorderProducts?.cnt ?? 0,
  });
});

publicRoutes.get("/settings", async (c) => {
  c.header("Cache-Control", "no-cache, must-revalidate");
  const { results } = await c.env.DB.prepare("SELECT key, value FROM store_settings").all<{
    key: string;
    value: string;
  }>();
  const settings: Record<string, string> = {};
  for (const row of results) {
    settings[row.key] = row.value;
  }
  return c.json({ settings });
});

publicRoutes.post("/track", async (c) => {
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
      new TextEncoder().encode(`${rawIp}:${ua}`)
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
