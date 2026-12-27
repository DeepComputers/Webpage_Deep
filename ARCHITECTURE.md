# Deep Computers & Telecom — Cloudflare Serverless Architecture

## 1. System Overview & Migration Context

Deep Computers & Telecom (`deepcomputers`) is migrating from a local Windows-hosted architecture to a native, 24/7 serverless deployment on the Cloudflare Developer Platform.

### Legacy Local Topology (Preserved as Reference)
- **Application Server:** Local Python FastAPI app (`backend/app.py`, launched via `run.py` / `start.bat`) serving both REST APIs and static files from `frontend/`.
- **Database:** Local SQLite file (`database/db.sqlite3`).
- **Media Storage:** Local filesystem under `frontend/assets/uploads/` (root, `onorder/`, and `products/`).
- **Public Exposure:** `tools/cloudflared.exe` tunnel paired with a proxy Worker (`cloudflare_worker.js`).

### Target Cloudflare Serverless Topology
- **Compute & Routing:** **Cloudflare Workers** (`deepcomputers`) running **Hono** (TypeScript) at the global edge.
- **Static Delivery:** **Workers Static Assets** serving `./frontend` directly from Cloudflare's edge cache (with `frontend/_headers` for production security and cache headers), bypassing Worker CPU execution for static assets.
- **Relational Database:** **Cloudflare D1** (`deepcomputers-db`, ID `1b6fa20d-b2cd-49c8-bbc5-515319e78c51`, binding `DB`), replacing `database/db.sqlite3` with SQLite-compatible edge persistence initialized by `migrations/0001_schema.sql` and `migrations/0002_seed.sql`.
- **Media & Uploads:** All **70** existing media files under `frontend/assets/uploads/` are bundled and served via **Workers Static Assets** (`env.ASSETS`). The `UPLOADS` R2 binding is optional in Worker code and currently omitted from `cloudflare.config.ts` (so `/api/upload` returns `503` prompting for an image URL; R2 can be enabled anytime without code changes).

---

## 2. Component Architecture

```text
                        ┌─────────────────────────────────────────┐
                        │        Client / Browser / WhatsApp      │
                        └────────────────────┬────────────────────┘
                                             │ HTTPS
                                             ▼
                        ┌─────────────────────────────────────────┐
                        │       Cloudflare Edge & Static Layer    │
                        │  • Workers Static Assets (./frontend)   │
                        │  • Edge _headers (nosniff, SAMEORIGIN,  │
                        │    /sw.js no-cache)                     │
                        │  • runWorkerFirst (24 patterns)         │
                        └──────────┬─────────────────┬────────────┘
                                   │                 │
            Static assets          │                 │ Matching runWorkerFirst:
            (CSS/JS/JSON/icons)    │                 │ /api/*, /product/*, /sw.js,
            served at edge         │                 │ /assets/uploads/*, page aliases
                                   │                 ▼
                                   │   ┌──────────────────────────────────┐
                                   │   │  Cloudflare Worker (Hono/TS)     │
                                   │   │  Name: deepcomputers             │
                                   │   │  Entry: src/index.ts             │
                                   │   │  • Security headers & /api/* CORS│
                                   │   │  • publicRoutes   (/api/*)       │
                                   │   │  • repairsRoutes  (/api/*)       │
                                   │   │  • adminRoutes    (/api/*)       │
                                   │   │  • /api/* 404 JSON fallback      │
                                   │   │  • pageRoutes     (/, /product/*)│
                                   │   │  • ASSETS.fetch + SPA fallback   │
                                   │   └───┬──────────┬──────────┬────────┘
                                   │       │          │          │
                      ASSETS.fetch │       │ DB       │ UPLOADS  │ HTTPS JWKS
                                   ▼       ▼          ▼          ▼
                        ┌──────────────┐ ┌────────┐ ┌────────┐ ┌────────────────────┐
                        │ Static Assets│ │   D1   │ │   R2   │ │ Google Firebase    │
                        │ (env.ASSETS) │ │ SQLite │ │ (Opt.) │ │ JWKS (RS256 Auth)  │
                        └──────────────┘ └────────┘ └────────┘ └────────────────────┘
```

### 2.1 Edge Static Assets (`./frontend` via Vite + `@cloudflare/vite-plugin`)
- **Build Wiring (`vite.config.ts`):** Uses `publicDir: "frontend"` with `@cloudflare/vite-plugin` (`cloudflare()`). Because there is no root `index.html`, the plugin's fallback client build copies `./frontend` verbatim into `.cloudflare/output/v1/workers/default/assets/` without transforming HTML, JS, CSS, or JSON paths.
- **Asset Inventory:** 108 original files in `./frontend` (`~19.6 MB`):
  - **38 core app/UI/PWA/data files (`~3.11 MB`):** `index.html`, `catalog.html`, `onorder.html`, `services.html`, `admin.html`, `manifest.json`, `sw.js`, `logo.ico`, `assets/styles.css`, `assets/site.js`, `assets/data/*.json`, `assets/slides/*`, logos/favicons.
  - **70 media files in `frontend/assets/uploads/` (`~16.50 MB`):** retained as static fallback alongside R2.
  - **Edge Header Rules (`frontend/_headers`):** Applies `X-Content-Type-Options: nosniff` and `X-Frame-Options: SAMEORIGIN` to `/*`, plus `Cache-Control: no-cache` on `/sw.js` in production Workers Static Assets. During local `cf dev`, Vite's `server.headers` in `vite.config.ts` mirrors the same security headers for `publicDir` responses.
- **Static Routing (`cloudflare.config.ts`):**
  - `htmlHandling: "none"` prevents automatic `307` trailing-slash or `.html`-stripping redirects on direct `.html` requests (`/index.html`, `/catalog.html`, `/onorder.html`, `/services.html`, `/admin.html`).
  - `notFoundHandling: "none"` delegates unmatched paths cleanly when routed to the Worker.
  - `runWorkerFirst` (24 patterns) invokes the Worker ahead of Static Assets for:
    - `/api/*`, `/product/*`, `/assets/uploads/*`, `/sw.js`
    - All clean URL aliases and `.html` routes: `/`, `/index`, `/index.html`, `/home`, `/admin`, `/admin/`, `/admin.html`, `/catalog`, `/catalog/`, `/catalog.html`, `/products`, `/onorder`, `/onorder/`, `/onorder.html`, `/on-demand`, `/ondemand`, `/services`, `/services/`, `/services.html`, `/repairs`

### 2.2 Cloudflare Worker (`deepcomputers`, Hono + TypeScript)
- **Runtime Configuration (`cloudflare.config.ts`):**
  - `compatibilityDate: "2026-12-25"`
  - `compatibilityFlags: ["nodejs_compat"]`
  - `entrypoint: ./src/index.ts`
- **Global Middleware (`src/index.ts`):**
  - **Security Headers:** Appends `X-Content-Type-Options: nosniff` and `X-Frame-Options: SAMEORIGIN` to all Worker responses.
  - **CORS (`/api/*`):** Reflects `Origin` only when present in configured `env.ALLOWED_ORIGINS` (comma-separated) or default allowed origins (`https://deepcomputers.deepcomputers.workers.dev`, `https://deep-computers-ten.vercel.app`, `http://localhost:8000`, `http://127.0.0.1:8000`, `http://localhost:8787`, `http://127.0.0.1:8787`); disallowed origins receive an empty origin header rather than a fallback allowed origin. Supports `GET, POST, PUT, PATCH, DELETE, OPTIONS` with `credentials: true`.
- **Modular Routers:**
  - `publicRoutes` (`src/routes/public.ts`, mounted at `/api`): `/health`, `/brands`, `/certificates`, `/products`, `/onorder/products`, `/onorder`, `/stats`, `/settings`, `/track`, `/emi/calculate`, `/quote/pdf`.
  - `repairsRoutes` (`src/routes/repairs.ts`, mounted at `/api`): `/repairs/lookup` (public), `/admin/repairs`, `/admin/repairs/:ticketId` (`POST`, `PATCH`, `DELETE`, protected by `requireAdmin`).
  - `adminRoutes` (`src/routes/admin.ts`, mounted at `/api`): `/upload`, `/admin/me`, `/admin/audit-log`, `/admin/onorder*`, `/admin/stats`, `/admin/settings`, `/admin/onorder/products`, `/onorder/products*`, `/admin/activity`, `/admin/products*` (including CSV export/import), `/products*`, `/admin/certificates`, `/certificates*`, `/admin/brands`, `/brands*`. All routes attach `requireAdmin` explicitly per route so unmatched `/api/*` paths are never intercepted with `401`.
  - **API 404 Fallback (`src/index.ts`):** `app.all("/api/*", ...)` returns `404 {"detail": "API endpoint not found"}`.
  - `pageRoutes` (`src/routes/pages.ts`, mounted at `/`): `GET`/`HEAD` handlers for `PAGE_ALIASES`, `/sw.js`, `/assets/uploads/*`, and `/product/:productId` OpenGraph SSR.
  - **Asset & SPA Fallback (`src/index.ts`):** Unmatched requests query `c.env.ASSETS.fetch(c.req.raw)`; if `404` on a non-`/assets/` `GET` or `HEAD` request, serves `/index.html` with `Cache-Control: public, max-age=60` (matching FastAPI parity).

### 2.3 Cloudflare D1 (`deepcomputers-db`, binding `DB`)
Defined in `migrations/0001_schema.sql` (10 tables + 14 indexes) and seeded by `migrations/0002_seed.sql`:

| Table | Purpose | Seeded Rows |
|---|---|---:|
| `catalog_brand` | Brand directory (`name` unique, `summary`, URLs, `display_order`, `is_published`) | 39 |
| `catalog_product` | Storefront inventory (`category`, `subtype`, pricing, `stock_status`, `badge`, `warranty`, `brand_id` FK) | 140 |
| `catalog_certificate` | Authorized partner/reseller certificates (`document_url`, issuer, dates) | 2 |
| `catalog_ondemand_product` | Special/custom order catalog (`specs`, `eta`, `is_featured`) | 47 |
| `catalog_ondemand_order` | Customer on-demand order inquiries (`status` defaults to `'pending'`) | 0 |
| `repair_ticket` | Repair Lab job tickets (`DC-YYYY-NNNN`, `status`, `estimated_cost`) | 0 |
| `store_settings` | Key/value storefront configuration (`key` PK) | 12 |
| `site_activity` | Visitor page views & analytics events (`client_id`, `device_info`) | 63 |
| `admin_audit_log` | Admin mutation trail (`actor_email`, `action`, `entity_type`, `entity_id`, `summary`) | 0 |
| `catalog_firebaseadminaccessrequest` | Legacy Django/Firebase admin access requests table | 0 |

**D1 SQLite Integrity & Parity Handling:**
- Because D1 enforces `PRAGMA foreign_keys = ON` and `catalog_product.brand_id` does not specify `ON DELETE SET NULL`, `DELETE /api/brands/:brandId` runs an atomic `DB.batch([...])` to set `brand_id = NULL` on referencing products before deleting the brand.
- Product create/update (`POST /api/products`, `PUT /api/products/:productId`) pre-checks `brand_id` existence and maps foreign-key errors to `400`.
- `POST /api/admin/products/import-csv` supplies explicit non-null values (`''`, `0`) for `NOT NULL` columns without SQL defaults (`summary`, `website_url`, `logo_url`, `display_order`, `product_url`).
- `/api/stats` and `/api/admin/stats` query `WHERE LOWER(status) = 'pending'` to match both `'pending'` and `'Pending'`.

### 2.4 Media & Optional Cloudflare R2 (`UPLOADS`)
- **Static Media Delivery:** All 70 existing local upload files across 3 directory tiers (`26` root files, `20` under `uploads/onorder/`, `24` under `uploads/products/`) are bundled in Workers Static Assets and served at `/assets/uploads/<relpath>`.
- **Optional R2 Runtime Uploads (`POST /api/upload`):** The Worker supports an optional `UPLOADS?: R2Bucket` binding (`src/types.ts`, `src/routes/admin.ts`, `src/routes/pages.ts`). In the current production deployment without R2 enabled, `POST /api/upload` returns `503` instructing admins to use an image URL (including Google Drive links, normalized automatically), and `/assets/uploads/*` falls through directly to `env.ASSETS`. If R2 is enabled later, adding `UPLOADS: bindings.r2({ name: "deepcomputers-uploads" })` to `cloudflare.config.ts` activates `POST /api/upload` (allowlist `.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`, `.pdf`, 5 MB cap, magic-byte validation, and `admin_audit_log` tracking).

### 2.5 External Integrations & Libraries
- **Firebase Authentication (`src/lib/auth.ts`):** Verifies `RS256` JWTs against Google's public JWKS (`https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`) with `Cache-Control` `max-age` caching, enforcing `exp`, `iat`, `sub`, `aud == FIREBASE_PROJECT_ID` (`deep-computers-4528c`), `iss == https://securetoken.google.com/deep-computers-4528c`, and optional `ADMIN_ALLOWED_EMAILS` allowlist (`403` when unauthorized).
- **Master Key Fallback (`src/lib/auth.ts`):** Compares `Bearer <token>` against `env.ADMIN_MASTER_KEY` using SHA-256 + `crypto.subtle.timingSafeEqual` (and length check).
- **Quotation PDF Generator (`src/lib/pdf.ts`):** Uses `pdf-lib` (`StandardFonts.Helvetica*`) to generate A4 estimate/quotation PDFs (`POST /api/quote/pdf`) with 0% Bajaj Finserv EMI calculation (`>= Rs. 3,000`). All strings pass through `sanitizeWinAnsi()` (converting `₹` / U+20B9 to `Rs.`, normalizing typographic dashes/quotes, and stripping unsupported non-WinAnsi codepoints) to prevent font-encoding runtime errors.
- **WhatsApp Deep-Links:** `POST /api/onorder` returns pre-encoded `https://wa.me/...` links for 3 store numbers; `GET /api/admin/repairs` and `PATCH /api/admin/repairs/:ticketId` generate customer ticket-update `wa.me` links.

---

## 3. Request & Data Flows

1. **Static Assets & Page Aliases:**
   - Pure static assets (`/assets/styles.css`, `/assets/site.js`, `/manifest.json`, `/logo.ico`, `/assets/data/*.json`, `/assets/slides/*`) bypass the Worker in production and are served at the edge by Workers Static Assets with `frontend/_headers`.
   - Page aliases (`/`, `/index`, `/home`, `/catalog`, `/products`, `/onorder`, `/on-demand`, `/ondemand`, `/services`, `/repairs`, `/admin`, plus `.html` routes) hit `pageRoutes` (`GET`/`HEAD`) via `runWorkerFirst`, fetch the target `.html` from `env.ASSETS` preserving HTTP method (`HEAD` returns `null` body), and apply `Cache-Control: public, max-age=60` on public pages (omitted on `/admin.html`). `/sw.js` enforces `Cache-Control: no-cache` and `Content-Type: application/javascript; charset=utf-8`.
2. **Shareable Product OG Pages (`GET`/`HEAD /product/:productId`):**
   - Validates positive integer ID, queries published `catalog_product` joined with `catalog_brand` in D1, and renders server-side OpenGraph HTML (`og:title`, `og:description`, `og:image`, `og:url`), INR formatting, 0% EMI badge, and WhatsApp CTA (returns `404` JSON if missing/unpublished).
3. **Media Serving (`GET`/`HEAD /assets/uploads/*`):**
   - Rejects malformed URI encoding, empty paths, backslashes, NUL bytes, and `.` / `..` traversal segments (`400`/`404`).
   - Checks `c.env.UPLOADS.head` (`HEAD`) or `c.env.UPLOADS.get` (`GET`) for `uploads/<relpath>`; infers MIME type from extension via `inferContentType()` if missing/`application/octet-stream`; sets `ETag`, `Content-Length`, and `Cache-Control: public, max-age=2592000, immutable`.
   - Falls back to `env.ASSETS` if the object is absent from R2.
4. **Public APIs & Interactive Tools:**
   - Catalog/brands/certificates/on-demand/settings/stats read from D1 with `Cache-Control: no-cache, must-revalidate`.
   - `GET /api/emi/calculate` computes 0% EMI (`3..24` months).
   - `POST /api/quote/pdf` validates `items` (`1..40`, `qty` `1..99`) and returns `application/pdf` bytes.
   - `GET /api/repairs/lookup` verifies `ticket_code` and last 4+ digits of `phone` (`403` mismatch, `404` unknown), returning masked `phone_masked` (`******1234`).
   - `POST /api/track` hashes anonymized `IP + UA` (unless `session_id` provided) and logs device/page events into `site_activity`.
5. **Admin Mutations & Audit Trail:**
   - `requireAdmin` authenticates via `ADMIN_MASTER_KEY` or Firebase RS256 JWT.
   - Product/brand/certificate/on-demand/repair/settings/upload/CSV endpoints validate inputs (`400`/`422`), write to D1/R2, and insert audit records into `admin_audit_log`.

---

## 4. Deployment Topology, Build Pipeline, Observability & Secrets

### 4.1 Build & Local Development Pipeline
- **Tooling:** `cf` CLI (`1.4.0`) delegating build/dev to `@cloudflare/vite-plugin` (`^2.2.3`) and `vite` (`^8.4.6`).
- **Commands (`package.json`):**
  - `npx cf workers types` -> generates `.cloudflare/types/index.d.ts` from `cloudflare.config.ts` and `workerd` runtime types.
  - `npm run typecheck` -> `tsc --noEmit` checking `src/**/*.ts`, `cloudflare.config.ts`, and `vite.config.ts`.
  - `npm run build` -> `cf build` (produces `.cloudflare/output/v1/workers/default/bundle/index.js`, `assets/`, and `worker.config.json`).
  - `npm run dev` -> `cf dev` (runs Vite + Miniflare/`workerd` locally, persisting D1/R2 state under `.cloudflare/state/v3`).
  - `npm run deploy` -> `cf deploy` (provisions/uploads Worker, Static Assets, and bindings).
- **Environment-Specific D1 Binding (`cloudflare.config.ts`):**
  - `defineConfig(({ mode }) => ...)` attaches deterministic local UUID `00000000-0000-4000-8000-000000000001` in `mode === "development"` so `cf d1 migrations apply <id> --local` / `cf d1 raw <id> --local` and `cf dev` share the same local SQLite file.
  - In production builds (`mode !== "development"`), `id` is omitted (or set to the provisioned remote D1 UUID) so `cf deploy` binds the remote `deepcomputers-db` resource.

### 4.2 Observability
`cloudflare.config.ts` enables Workers Observability:
- `observability.enabled: true` (Workers Logs)
- `observability.traces.enabled: true` (Workers Traces)

### 4.3 Secrets & Environment Variables
| Name | Type | Local Source | Production Mechanism | Purpose |
|---|---|---|---|---|
| `FIREBASE_PROJECT_ID` | Plain text (`bindings.text`) | `cloudflare.config.ts` | `cloudflare.config.ts` | Firebase project audience/issuer (`deep-computers-4528c`) |
| `ADMIN_MASTER_KEY` | Secret (`bindings.secret`) | `.dev.vars` (git-ignored) | `cf workers secrets update` / `cf deploy --secrets-file` | Timing-safe admin Bearer fallback key |
| `ADMIN_ALLOWED_EMAILS` | Optional env/secret | `.dev.vars` (optional) | Worker secret (optional) | Comma-separated Firebase admin email allowlist |
| `ALLOWED_ORIGINS` | Optional env/secret | `.dev.vars` (optional) | Worker secret/text | Comma-separated CORS origin allowlist for `/api/*` |

### 4.4 Current Provisioning & Deployment Status
- **Live Production Deployment:**
  - **Live URL:** `https://deepcomputers.deepcomputers.workers.dev` (Version ID `60af2352-5779-47e7-a2e4-84330206cbbe`, Account `94391e539414b990ec068e5724b3c2dd`).
  - **Remote D1:** `deepcomputers-db` (`1b6fa20d-b2cd-49c8-bbc5-515319e78c51`, APAC) provisioned and seeded with `migrations/0001_schema.sql` and `migrations/0002_seed.sql`.
  - **Static Assets:** 115 files uploaded to Workers Static Assets (including all 70 existing media files under `frontend/assets/uploads/`).
  - **Secrets:** `ADMIN_MASTER_KEY` deployed as a Worker secret; `FIREBASE_PROJECT_ID` set to `deep-computers-4528c`.
- **Verified Checks:**
  - `npm run typecheck` (`tsc --noEmit`) and `npm run build` (`cf build`) pass (`exit 0`).
  - Local parity suite (`tests/test_worker_parity.py`) passed `11/11` under `cf dev`, and live read-only verification (`WORKER_BASE_URL=https://deepcomputers.deepcomputers.workers.dev WORKER_READ_ONLY=1`) passed `7/7` executed checks (`4` write tests skipped in read-only mode).
