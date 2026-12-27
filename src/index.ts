import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types";
import { publicRoutes } from "./routes/public";
import { repairsRoutes } from "./routes/repairs";
import { adminRoutes } from "./routes/admin";
import { pageRoutes } from "./routes/pages";

const app = new Hono<{ Bindings: Env }>();

// Security headers
app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "SAMEORIGIN");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  c.header("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  if (c.req.url.startsWith("https://")) {
    c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
});

// CORS for /api/*
app.use("/api/*", async (c, next) => {
  const defaultOrigins = [
    "https://deepcomputers.deepcomputers.workers.dev",
    "https://deep-computers-ten.vercel.app",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
    "http://localhost:8787",
    "http://127.0.0.1:8787",
  ];
  const configured = (c.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const allowed = configured.length > 0 ? configured : defaultOrigins;

  const middleware = cors({
    origin: (origin) => (origin && allowed.includes(origin) ? origin : ""),
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Authorization", "Content-Type", "X-Requested-With"],
    maxAge: 86400,
    credentials: true,
  });
  return middleware(c, next);
});

// API Routes
app.route("/api", publicRoutes);
app.route("/api", repairsRoutes);
app.route("/api", adminRoutes);

// Explicit 404 JSON fallback for unmatched /api/* endpoints
app.all("/api/*", (c) => {
  return c.json({ detail: "API endpoint not found" }, 404);
});

// Page routes, OpenGraph product page, and R2 upload serving
app.route("/", pageRoutes);

// Fallback to Cloudflare Workers Static Assets (with FastAPI-parity SPA fallback for non-asset GET/HEAD)
app.all("*", async (c) => {
  const resp = await c.env.ASSETS.fetch(c.req.raw);
  if (resp.status !== 404) {
    return resp;
  }
  if ((c.req.method === "GET" || c.req.method === "HEAD") && !c.req.path.startsWith("/assets/")) {
    const url = new URL(c.req.url);
    url.pathname = "/index.html";
    const fallbackResp = await c.env.ASSETS.fetch(
      new Request(url.toString(), { method: c.req.method })
    );
    const out = new Response(c.req.method === "HEAD" ? null : fallbackResp.body, fallbackResp);
    out.headers.set("Cache-Control", "public, max-age=60");
    return out;
  }
  return resp;
});

export default app satisfies ExportedHandler<Env>;
