import { Hono } from "hono";
import type { Env } from "../types";
import {
  CATEGORY_LABELS,
  escapeHtml,
  inferContentType,
  isSafeHttpOrAssetUrl,
  parsePositiveIntId,
} from "../lib/utils";

export const pageRoutes = new Hono<{ Bindings: Env }>();

function serveStaticAsset(env: Env, req: Request, pathname: string): Promise<Response> {
  const url = new URL(req.url);
  url.pathname = pathname;
  return env.ASSETS.fetch(new Request(url.toString(), { method: req.method }));
}

function buildR2Headers(r2Obj: R2Object, relPath: string): Headers {
  const headers = new Headers();
  r2Obj.writeHttpMetadata(headers);
  const existingCt = (headers.get("Content-Type") || "").trim().toLowerCase();
  if (!existingCt || existingCt === "application/octet-stream") {
    headers.set("Content-Type", inferContentType(relPath));
  }
  headers.set("etag", r2Obj.httpEtag);
  headers.set("Content-Length", String(r2Obj.size));
  headers.set("Cache-Control", "public, max-age=2592000, immutable");
  return headers;
}

// Serve uploaded media from R2 first, falling back to bundled Static Assets
pageRoutes.on(["GET", "HEAD"], "/assets/uploads/*", async (c) => {
  const prefix = "/assets/uploads/";
  const rawPath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : "";
  let relPath: string;
  try {
    relPath = decodeURIComponent(rawPath);
  } catch {
    return c.json({ detail: "Invalid upload path." }, 400);
  }

  relPath = relPath.replace(/^\/+/, "");
  if (!relPath) {
    return c.json({ detail: "Upload not found." }, 404);
  }
  if (
    relPath.includes("\0") ||
    relPath.includes("\\") ||
    relPath.split("/").some((seg) => !seg || seg === "." || seg === "..")
  ) {
    return c.json({ detail: "Invalid upload path." }, 400);
  }

  const r2Key = `uploads/${relPath}`;
  const isHead = c.req.method === "HEAD";
  if (c.env.UPLOADS) {
    if (isHead) {
      const r2Head = await c.env.UPLOADS.head(r2Key);
      if (r2Head) {
        return new Response(null, { status: 200, headers: buildR2Headers(r2Head, relPath) });
      }
    } else {
      const r2Obj = await c.env.UPLOADS.get(r2Key);
      if (r2Obj) {
        return new Response(r2Obj.body, { status: 200, headers: buildR2Headers(r2Obj, relPath) });
      }
    }
  }

  const fallback = await serveStaticAsset(c.env, c.req.raw, `/assets/uploads/${relPath}`);
  if (isHead) {
    return new Response(null, {
      status: fallback.status,
      statusText: fallback.statusText,
      headers: fallback.headers,
    });
  }
  return fallback;
});

// Service Worker with no-cache and explicit application/javascript Content-Type
pageRoutes.on(["GET", "HEAD"], "/sw.js", async (c) => {
  const resp = await serveStaticAsset(c.env, c.req.raw, "/sw.js");
  const headers = new Headers(resp.headers);
  headers.set("Cache-Control", "no-cache");
  if (resp.ok) {
    headers.set("Content-Type", "application/javascript; charset=utf-8");
  }
  return new Response(c.req.method === "HEAD" ? null : resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
});

// Clean URL aliases
const PAGE_ALIASES: Record<string, string> = {
  "/": "/index.html",
  "/index": "/index.html",
  "/home": "/index.html",
  "/admin": "/admin.html",
  "/admin/": "/admin.html",
  "/catalog": "/catalog.html",
  "/catalog/": "/catalog.html",
  "/products": "/catalog.html",
  "/onorder": "/onorder.html",
  "/onorder/": "/onorder.html",
  "/on-demand": "/onorder.html",
  "/ondemand": "/onorder.html",
  "/services": "/services.html",
  "/services/": "/services.html",
  "/repairs": "/services.html",
};

for (const [routePath, targetFile] of Object.entries(PAGE_ALIASES)) {
  pageRoutes.on(["GET", "HEAD"], routePath, async (c) => {
    const resp = await serveStaticAsset(c.env, c.req.raw, targetFile);
    const out = new Response(c.req.method === "HEAD" ? null : resp.body, resp);
    if (targetFile !== "/admin.html") {
      out.headers.set("Cache-Control", "public, max-age=60");
    }
    return out;
  });
}

// Server-rendered shareable product page with OpenGraph tags
pageRoutes.on(["GET", "HEAD"], "/product/:productId", async (c) => {
  const productId = parsePositiveIntId(c.req.param("productId"));
  if (!productId) {
    return c.json({ detail: "Product not found." }, 404);
  }

  const row = await c.env.DB.prepare(
    `SELECT p.*, b.name AS brand_name
     FROM catalog_product p
     LEFT JOIN catalog_brand b ON p.brand_id = b.id
     WHERE p.id = ? AND p.is_published = 1`
  )
    .bind(productId)
    .first<Record<string, unknown>>();

  if (!row) {
    return c.json({ detail: "Product not found." }, 404);
  }

  if (c.req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=60",
      },
    });
  }

  const name = escapeHtml(String(row.name || ""));
  const brand = escapeHtml(String(row.brand_name || "Deep Computers"));
  const catRaw = String(row.category || "");
  const catLabel = escapeHtml(
    CATEGORY_LABELS[catRaw] || catRaw.charAt(0).toUpperCase() + catRaw.slice(1)
  );
  const desc = escapeHtml(
    String(
      row.description ||
        `Genuine ${row.name} available at Deep Computers & Telecom, Ramnagar.`
    ).trim()
  );
  const price = row.price !== null && row.price !== undefined ? Number(row.price) : null;
  const origPrice =
    row.original_price !== null && row.original_price !== undefined
      ? Number(row.original_price)
      : null;
  const priceStr = price ? `₹${Math.round(price).toLocaleString("en-IN")}` : "Ask for Best Price";
  const warranty = escapeHtml(String(row.warranty || "Genuine Brand Warranty"));
  const stock =
    String(row.stock_status || "in_stock") === "in_stock"
      ? "In Stock"
      : "On Order / Check Store";

  const reqUrl = new URL(c.req.url);
  const baseUrl = `${reqUrl.protocol}//${reqUrl.host}`;
  const candidateImg = String(row.image_url || "/assets/logo-square.png");
  const imgRaw = isSafeHttpOrAssetUrl(candidateImg) ? candidateImg : "/assets/logo-square.png";
  const ogImg = imgRaw.startsWith("http")
    ? imgRaw
    : `${baseUrl}${imgRaw.startsWith("/") ? imgRaw : "/" + imgRaw}`;
  const ogUrl = `${baseUrl}/product/${productId}`;
  const waText = encodeURIComponent(
    `Hello Deep Computers! I'm interested in ${row.name} (${priceStr}). Link: ${ogUrl}`
  );

  const emiHtml =
    price && price >= 3000
      ? `<div style="margin-top:10px;padding:10px 14px;border-radius:10px;background:#fef3c7;color:#92400e;font-weight:700;font-size:14px;">💳 0% Bajaj Finserv EMI from ₹${Math.round(price / 6).toLocaleString("en-IN")}/mo (6 months)</div>`
      : "";

  const origHtml =
    origPrice && price && origPrice > price
      ? `<span style="text-decoration:line-through;color:#64748b;font-size:16px;">₹${Math.round(origPrice).toLocaleString("en-IN")}</span>`
      : "";

  const pageHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${name} | Deep Computers &amp; Telecom</title>
  <meta name="description" content="${desc}">
  <meta property="og:type" content="product">
  <meta property="og:title" content="${name} — ${priceStr}">
  <meta property="og:description" content="${brand} · ${catLabel} · ${stock} · ${desc.slice(0, 140)}">
  <meta property="og:image" content="${escapeHtml(ogImg)}">
  <meta property="og:url" content="${escapeHtml(ogUrl)}">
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
        <img src="${escapeHtml(imgRaw)}" alt="${name}" style="max-width:100%;max-height:320px;object-fit:contain;border-radius:10px;">
      </div>
      <div>
        <div style="font-size:12px;font-weight:800;color:#0284c7;text-transform:uppercase;letter-spacing:.08em;">${brand} · ${catLabel}</div>
        <h1 style="margin:8px 0 12px;font-size:26px;line-height:1.25;">${name}</h1>
        <div style="display:flex;align-items:baseline;gap:12px;margin-bottom:8px;">
          <span style="font-size:28px;font-weight:800;color:#0f172a;">${priceStr}</span>
          ${origHtml}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0;">
          <span style="padding:4px 10px;border-radius:999px;background:#dcfce7;color:#15803d;font-size:12px;font-weight:700;">${stock}</span>
          <span style="padding:4px 10px;border-radius:999px;background:#e0f2fe;color:#0369a1;font-size:12px;font-weight:700;">🛡️ ${warranty}</span>
        </div>
        ${emiHtml}
        <p style="color:#475569;line-height:1.65;margin:16px 0 22px;">${desc}</p>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <a href="https://wa.me/919927079209?text=${waText}" target="_blank" rel="noopener noreferrer" style="background:#25d366;color:#fff;padding:12px 20px;border-radius:10px;font-weight:700;text-decoration:none;">💬 Buy / Inquire on WhatsApp</a>
          <a href="tel:+919927079209" style="background:#0f172a;color:#fff;padding:12px 20px;border-radius:10px;font-weight:700;text-decoration:none;">📞 Call Store</a>
        </div>
      </div>
    </div>
  </main>
</body>
</html>`;

  return c.html(pageHtml, 200, { "Cache-Control": "public, max-age=60" });
});
