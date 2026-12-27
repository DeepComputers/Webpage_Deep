export const CATEGORY_CHOICES = [
  { value: "laptops", label: "Laptops & Desktops" },
  { value: "cctv", label: "CCTV & Security" },
  { value: "storage", label: "Storage" },
  { value: "ram", label: "RAM" },
  { value: "routers", label: "Routers & Wi-Fi" },
  { value: "printers", label: "Printers" },
  { value: "ink", label: "Ink & Toners" },
  { value: "adapters", label: "Adapters & Chargers" },
  { value: "speakers", label: "Speakers & Audio" },
  { value: "accessories", label: "Accessories" },
  { value: "cables", label: "Cables & Connectors" },
  { value: "daily-use", label: "Daily Tech Essentials" },
] as const;

export const CATEGORY_LABELS: Record<string, string> = {
  ...Object.fromEntries(CATEGORY_CHOICES.map((c) => [c.value, c.label])),
  pendrives: "Storage",
};

export const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".pdf",
]);

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
};

export function inferContentType(pathOrExt: string): string {
  const clean = (pathOrExt || "").split("?")[0].trim().toLowerCase();
  const dotIdx = clean.lastIndexOf(".");
  const ext = dotIdx >= 0 ? clean.slice(dotIdx) : clean.startsWith(".") ? clean : "";
  return MIME_MAP[ext] || "application/octet-stream";
}

export function parsePositiveIntId(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MB

export async function readJsonObject(req: {
  header?: (name: string) => string | undefined;
  text?: () => Promise<string>;
  json: <T = unknown>() => Promise<T>;
}): Promise<Record<string, unknown> | null> {
  try {
    const lenHeader = req.header?.("content-length");
    if (lenHeader) {
      const len = Number(lenHeader);
      if (Number.isFinite(len) && len > MAX_JSON_BODY_BYTES) {
        return null;
      }
    }
    let parsed: unknown;
    if (typeof req.text === "function") {
      const raw = await req.text();
      if (raw.length > MAX_JSON_BODY_BYTES) return null;
      parsed = JSON.parse(raw);
    } else {
      parsed = await req.json<unknown>();
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function mapProductRow(
  row: Record<string, unknown>,
  includePublished = false
): Record<string, unknown> {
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
  const mapped: Record<string, unknown> = {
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
  if (includePublished) {
    mapped.is_published = Boolean(row.is_published);
  }
  return mapped;
}

export function parseOptionalNonNegInt(
  val: unknown,
  fallback = 0
): { ok: true; value: number } | { ok: false } {
  if (val === undefined || val === null || val === "") {
    return { ok: true, value: fallback };
  }
  const n = typeof val === "number" ? val : typeof val === "string" ? Number(val.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) return { ok: false };
  return { ok: true, value: n };
}

export function parseOptionalNullableFiniteNum(
  val: unknown
): { ok: true; value: number | null } | { ok: false } {
  if (val === undefined || val === null || val === "") {
    return { ok: true, value: null };
  }
  const n = typeof val === "number" ? val : typeof val === "string" ? Number(val.trim()) : NaN;
  if (!Number.isFinite(n)) return { ok: false };
  return { ok: true, value: n };
}

export function parseOptionalNullablePositiveInt(
  val: unknown
): { ok: true; value: number | null } | { ok: false } {
  if (val === undefined || val === null || val === "") {
    return { ok: true, value: null };
  }
  const n = typeof val === "number" ? val : typeof val === "string" ? Number(val.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: false };
  return { ok: true, value: n };
}

export function isSafeHttpOrAssetUrl(url: string): boolean {
  const clean = (url || "").trim();
  if (!clean) return true;
  if (clean.startsWith("/") && !clean.startsWith("//")) return true;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function normalizeImageUrl(url?: string | null): string {
  if (!url) return "";
  let clean = url.trim();
  if (clean.startsWith("//")) {
    clean = "https:" + clean;
  }
  if (!isSafeHttpOrAssetUrl(clean)) {
    return "";
  }
  const patterns = [
    /\/file(?:\/u\/\d+)?\/d\/([a-zA-Z0-9_-]+)/i,
    /[?&]id=([a-zA-Z0-9_-]+)/i,
    /drive\.google\.com\/open\?id=([a-zA-Z0-9_-]+)/i,
    /drive\.google\.com\/uc\?(?:.*&)?id=([a-zA-Z0-9_-]+)/i,
    /docs\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i,
  ];
  for (const p of patterns) {
    const m = clean.match(p);
    if (m && m[1]) {
      return `https://drive.google.com/thumbnail?id=${m[1]}&sz=w1000`;
    }
  }
  return clean;
}

export function summarizeDevice(ua: string): string {
  const u = (ua || "").toLowerCase();
  if (!u) return "Unknown Device";
  const platform = ["android", "iphone", "ipad", "mobile"].some((k) => u.includes(k))
    ? "Mobile"
    : "Desktop";
  let browser = "Browser";
  if (u.includes("edg/")) browser = "Edge";
  else if (u.includes("chrome/") && u.includes("safari/")) browser = "Chrome";
  else if (u.includes("firefox/")) browser = "Firefox";
  else if (u.includes("safari/")) browser = "Safari";
  return `${platform} · ${browser}`;
}

export function normalizePhoneDigits(phone: string): string {
  return (phone || "").replace(/\D/g, "");
}

export function escapeHtml(str: string): string {
  return (str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function validateUploadBytes(ext: string, bytes: Uint8Array): string | null {
  if (bytes.length === 0) return "Uploaded file is empty.";
  if (bytes.length > MAX_UPLOAD_BYTES) {
    return "File exceeds maximum allowed size of 5 MB.";
  }
  if (ext === ".webp") {
    const riff = String.fromCharCode(...bytes.slice(0, 4));
    const webp = String.fromCharCode(...bytes.slice(8, 12));
    if (bytes.length < 12 || riff !== "RIFF" || webp !== "WEBP") {
      return "Invalid WEBP file content.";
    }
    return null;
  }
  const sigs: Record<string, number[][]> = {
    ".jpg": [[0xff, 0xd8, 0xff]],
    ".jpeg": [[0xff, 0xd8, 0xff]],
    ".png": [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ".gif": [
      [0x47, 0x49, 0x46, 0x38, 0x37, 0x61],
      [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
    ],
    ".pdf": [[0x25, 0x50, 0x44, 0x46, 0x2d]],
  };
  const allowed = sigs[ext];
  if (allowed) {
    const matches = allowed.some((sig) =>
      sig.every((b, idx) => bytes[idx] === b)
    );
    if (!matches) {
      return `File content does not match ${ext} format.`;
    }
  }
  return null;
}

export async function recordAuditLog(
  db: D1Database,
  actorEmail: string,
  action: string,
  entityType: string,
  entityId = "",
  summary = ""
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO admin_audit_log (actor_email, action, entity_type, entity_id, summary)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(
      (actorEmail || "admin").slice(0, 254),
      action.slice(0, 60),
      entityType.slice(0, 40),
      String(entityId).slice(0, 40),
      (summary || "").slice(0, 300)
    )
    .run();
}
