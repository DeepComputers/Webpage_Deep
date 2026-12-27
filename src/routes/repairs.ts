import { Hono, type MiddlewareHandler } from "hono";
import type { AdminUser, Env } from "../types";
import { authenticateAdmin } from "../lib/auth";
import { checkRateLimit, getClientIp } from "../lib/ratelimit";
import {
  normalizePhoneDigits,
  parseOptionalNullableFiniteNum,
  parsePositiveIntId,
  readJsonObject,
  recordAuditLog,
} from "../lib/utils";

export const repairsRoutes = new Hono<{ Bindings: Env; Variables: { adminUser: AdminUser } }>();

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

export const VALID_REPAIR_STATUSES = [
  "Received",
  "Diagnosing",
  "Waiting for Parts",
  "In Repair",
  "Ready for Pickup",
  "Delivered",
  "Cancelled",
];

function parseCompletedStages(raw: unknown, fallbackStatus = "Received"): string[] {
  let items: string[] = [];
  if (Array.isArray(raw)) {
    items = raw.map((x) => String(x));
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        items = parsed.map((x) => String(x));
      }
    } catch {
      items = [];
    }
  }
  const ordered = VALID_REPAIR_STATUSES.filter((s) => items.includes(s));
  if (ordered.length === 0 && VALID_REPAIR_STATUSES.includes(fallbackStatus)) {
    return [fallbackStatus];
  }
  return ordered;
}

function resolveStatusAndStages(
  requestedStatus: string | undefined,
  requestedStages: string[] | undefined,
  existingStages: string[] = []
): { statusVal: string; stagesList: string[] } {
  if (requestedStages !== undefined) {
    let stagesList = VALID_REPAIR_STATUSES.filter((s) => requestedStages.includes(s));
    let statusVal = "Received";
    if (requestedStatus && VALID_REPAIR_STATUSES.includes(requestedStatus)) {
      statusVal = requestedStatus;
      if (!stagesList.includes(statusVal)) {
        stagesList = VALID_REPAIR_STATUSES.filter((s) => stagesList.includes(s) || s === statusVal);
      }
    } else if (stagesList.includes("Cancelled")) {
      statusVal = "Cancelled";
    } else if (stagesList.length > 0) {
      statusVal = stagesList[stagesList.length - 1];
    } else {
      stagesList = ["Received"];
    }
    return { statusVal, stagesList };
  }

  const statusVal =
    requestedStatus && VALID_REPAIR_STATUSES.includes(requestedStatus) ? requestedStatus : "Received";
  const merged = existingStages.includes(statusVal) ? existingStages : [...existingStages, statusVal];
  const stagesList = VALID_REPAIR_STATUSES.filter((s) => merged.includes(s));
  return { statusVal, stagesList };
}

function buildRepairWaLink(ticket: Record<string, unknown>): string {
  let digits = normalizePhoneDigits(String(ticket.phone || ""));
  if (digits.length === 10) {
    digits = "91" + digits;
  }
  if (!digits) return "";
  const estCost =
    ticket.estimated_cost !== null && ticket.estimated_cost !== undefined
      ? `💰 *Est. Cost:* ₹${Math.round(Number(ticket.estimated_cost)).toLocaleString("en-IN")}\n`
      : "";
  const msg =
    `Hello ${ticket.customer_name},\n` +
    `Update from *Deep Computers & Telecom Repair Lab* 🔧\n\n` +
    `🎫 *Ticket:* ${ticket.ticket_code}\n` +
    `💻 *Device:* ${ticket.device_type} ${ticket.device_model || ""}\n` +
    `📌 *Status:* *${ticket.status}*\n` +
    (ticket.diagnosis_notes ? `📝 *Notes:* ${ticket.diagnosis_notes}\n` : "") +
    estCost +
    `\nTrack anytime at our Services page or call +91 99270 79209.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
}

repairsRoutes.get("/repairs/lookup", async (c) => {
  const rl = checkRateLimit(`repairs-lookup:${getClientIp(c.req)}`, 15, 60_000);
  if (!rl.allowed) {
    c.header("Retry-After", String(rl.retryAfterSec));
    return c.json({ detail: "Too many lookup attempts. Please wait a minute and try again." }, 429);
  }
  const ticketCode = (c.req.query("ticket_code") || "").trim().toUpperCase();
  const phone = (c.req.query("phone") || "").trim();

  if (ticketCode.length < 3 || ticketCode.length > 24) {
    return c.json({ detail: "Invalid Ticket ID." }, 422);
  }
  if (phone.length < 4 || phone.length > 20) {
    return c.json({ detail: "Phone query must be 4 to 20 characters." }, 422);
  }
  const phoneDigits = normalizePhoneDigits(phone);
  if (phoneDigits.length < 4) {
    return c.json({ detail: "Enter at least the last 4 digits of your phone number." }, 400);
  }

  const row = await c.env.DB.prepare(
    `SELECT ticket_code, customer_name, phone, device_type, device_model,
            issue_description, diagnosis_notes, estimated_cost, status,
            completed_stages, created_at, updated_at
     FROM repair_ticket
     WHERE UPPER(ticket_code) = ?`
  )
    .bind(ticketCode)
    .first<Record<string, unknown>>();

  if (!row) {
    return c.json({ detail: "Repair ticket not found. Check your Ticket ID." }, 404);
  }

  const storedDigits = normalizePhoneDigits(String(row.phone || ""));
  if (
    !storedDigits.endsWith(phoneDigits) &&
    !(storedDigits.length >= 4 && phoneDigits.endsWith(storedDigits.slice(-4)))
  ) {
    return c.json({ detail: "Phone number does not match this Ticket ID." }, 403);
  }

  const masked = storedDigits.length >= 4 ? `******${storedDigits.slice(-4)}` : "****";
  const completedStages = parseCompletedStages(row.completed_stages, String(row.status || "Received"));
  const { phone: _removed, ...rest } = row;
  return c.json({
    ticket: { ...rest, completed_stages: completedStages, phone_masked: masked },
    stages: VALID_REPAIR_STATUSES.slice(0, 6),
  });
});

// Admin-protected repair routes
repairsRoutes.get("/admin/repairs", requireAdmin, async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { results } = await c.env.DB.prepare(
    `SELECT id, ticket_code, customer_name, phone, device_type, device_model,
            issue_description, diagnosis_notes, estimated_cost, status,
            completed_stages, created_at, updated_at
     FROM repair_ticket
     ORDER BY id DESC`
  ).all<Record<string, unknown>>();

  const repairs = results.map((r) => ({
    ...r,
    estimated_cost:
      r.estimated_cost !== null && r.estimated_cost !== undefined
        ? Number(r.estimated_cost)
        : null,
    completed_stages: parseCompletedStages(r.completed_stages, String(r.status || "Received")),
    whatsapp_url: buildRepairWaLink(r),
  }));

  return c.json({ repairs, statuses: VALID_REPAIR_STATUSES });
});

repairsRoutes.post("/admin/repairs", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const body = await readJsonObject(c.req);
  if (!body) {
    return c.json({ detail: "Invalid JSON payload." }, 400);
  }

  if (typeof body.customer_name !== "string" || typeof body.phone !== "string") {
    return c.json({ detail: "Customer name and valid phone are required." }, 422);
  }
  const customerName = body.customer_name.trim();
  const phone = body.phone.trim();
  if (customerName.length < 2 || customerName.length > 120 || phone.length < 10 || phone.length > 20) {
    return c.json({ detail: "Customer name and valid phone are required." }, 422);
  }

  for (const [k, maxLen] of [
    ["device_type", 60],
    ["device_model", 160],
    ["issue_description", 1000],
    ["diagnosis_notes", 1000],
    ["status", 30],
  ] as const) {
    const val = body[k];
    if (val !== undefined && val !== null) {
      if (typeof val !== "string" || val.length > maxLen) {
        return c.json({ detail: `Field '${k}' must be a string up to ${maxLen} characters.` }, 422);
      }
    }
  }

  const estCost = parseOptionalNullableFiniteNum(body.estimated_cost);
  if (!estCost.ok || (estCost.value !== null && estCost.value < 0)) {
    return c.json({ detail: "estimated_cost must be a non-negative number." }, 422);
  }

  let requestedStages: string[] | undefined;
  if (body.completed_stages !== undefined && body.completed_stages !== null) {
    if (!Array.isArray(body.completed_stages) || body.completed_stages.some((x) => typeof x !== "string")) {
      return c.json({ detail: "completed_stages must be an array of status strings." }, 422);
    }
    const invalid = body.completed_stages.filter((s) => !VALID_REPAIR_STATUSES.includes(s));
    if (invalid.length > 0) {
      return c.json({ detail: `Invalid status in completed_stages: ${invalid.join(", ")}` }, 400);
    }
    requestedStages = body.completed_stages;
  }

  const rawStatus = typeof body.status === "string" ? body.status : undefined;
  const { statusVal, stagesList } = resolveStatusAndStages(rawStatus, requestedStages);
  const deviceType =
    typeof body.device_type === "string" && body.device_type.trim()
      ? body.device_type.trim()
      : "Laptop";
  const year = new Date().getUTCFullYear();
  const maxRow = await c.env.DB.prepare(
    "SELECT COALESCE(MAX(id), 0) + 1 AS next_num FROM repair_ticket"
  ).first<{ next_num: number }>();
  const nextNum = maxRow?.next_num ?? 1;
  const code = `DC-${year}-${String(nextNum).padStart(4, "0")}`;

  const res = await c.env.DB.prepare(
    `INSERT INTO repair_ticket (
       ticket_code, customer_name, phone, device_type, device_model,
       issue_description, diagnosis_notes, estimated_cost, status, completed_stages
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      code,
      customerName,
      phone,
      deviceType,
      typeof body.device_model === "string" ? body.device_model.trim() : "",
      typeof body.issue_description === "string" ? body.issue_description.trim() : "",
      typeof body.diagnosis_notes === "string" ? body.diagnosis_notes.trim() : "",
      estCost.value,
      statusVal,
      JSON.stringify(stagesList)
    )
    .run();

  const ticketId = res.meta.last_row_id;
  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "create_repair",
    "repair_ticket",
    String(ticketId),
    `Created ticket ${code} for ${customerName}`
  );

  return c.json({
    success: true,
    id: ticketId,
    ticket_code: code,
    message: `Repair ticket ${code} created.`,
  });
});

repairsRoutes.patch("/admin/repairs/:ticketId", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const ticketId = parsePositiveIntId(c.req.param("ticketId"));
  if (!ticketId) {
    return c.json({ detail: "Invalid ticket ID." }, 400);
  }

  const body = await readJsonObject(c.req);
  if (!body) {
    return c.json({ detail: "Invalid JSON payload." }, 400);
  }

  let requestedStatus: string | undefined;
  if (body.status !== undefined && body.status !== null) {
    if (typeof body.status !== "string" || body.status.trim().length < 2 || body.status.trim().length > 30) {
      return c.json({ detail: "Status must be a valid string." }, 422);
    }
    requestedStatus = body.status.trim();
    if (!VALID_REPAIR_STATUSES.includes(requestedStatus)) {
      return c.json(
        { detail: `Invalid status. Allowed: ${VALID_REPAIR_STATUSES.join(", ")}` },
        400
      );
    }
  }

  let requestedStages: string[] | undefined;
  if (body.completed_stages !== undefined && body.completed_stages !== null) {
    if (!Array.isArray(body.completed_stages) || body.completed_stages.some((x) => typeof x !== "string")) {
      return c.json({ detail: "completed_stages must be an array of status strings." }, 422);
    }
    const invalid = body.completed_stages.filter((s) => !VALID_REPAIR_STATUSES.includes(s));
    if (invalid.length > 0) {
      return c.json({ detail: `Invalid status in completed_stages: ${invalid.join(", ")}` }, 400);
    }
    requestedStages = body.completed_stages;
  }

  if (requestedStatus === undefined && requestedStages === undefined) {
    return c.json({ detail: "Status or completed_stages is required." }, 422);
  }

  if (body.diagnosis_notes !== undefined && body.diagnosis_notes !== null) {
    if (typeof body.diagnosis_notes !== "string" || body.diagnosis_notes.length > 1000) {
      return c.json({ detail: "diagnosis_notes must be a string up to 1000 characters." }, 422);
    }
  }

  const estCost = parseOptionalNullableFiniteNum(body.estimated_cost);
  if (!estCost.ok || (estCost.value !== null && estCost.value < 0)) {
    return c.json({ detail: "estimated_cost must be a non-negative number." }, 422);
  }

  const row = await c.env.DB.prepare("SELECT * FROM repair_ticket WHERE id = ?")
    .bind(ticketId)
    .first<Record<string, unknown>>();
  if (!row) {
    return c.json({ detail: "Repair ticket not found." }, 404);
  }

  const existingStages = parseCompletedStages(row.completed_stages, String(row.status || "Received"));
  const { statusVal, stagesList } = resolveStatusAndStages(
    requestedStatus,
    requestedStages,
    existingStages
  );

  const newNotes =
    typeof body.diagnosis_notes === "string"
      ? body.diagnosis_notes
      : String(row.diagnosis_notes || "");
  const newCost = estCost.value !== null ? estCost.value : row.estimated_cost ?? null;

  await c.env.DB.prepare(
    `UPDATE repair_ticket
     SET status = ?, completed_stages = ?, diagnosis_notes = ?, estimated_cost = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  )
    .bind(statusVal, JSON.stringify(stagesList), newNotes, newCost, ticketId)
    .run();

  const updated = await c.env.DB.prepare("SELECT * FROM repair_ticket WHERE id = ?")
    .bind(ticketId)
    .first<Record<string, unknown>>();

  if (updated) {
    updated.completed_stages = stagesList;
    updated.whatsapp_url = buildRepairWaLink(updated);
  }

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "update_repair",
    "repair_ticket",
    String(ticketId),
    `Updated ${updated?.ticket_code || ticketId} -> ${statusVal}`
  );

  return c.json({
    success: true,
    ticket: updated,
    message: `Ticket updated to ${statusVal}.`,
  });
});

repairsRoutes.delete("/admin/repairs/:ticketId", requireAdmin, async (c) => {
  const adminUser = c.get("adminUser");
  const ticketId = parsePositiveIntId(c.req.param("ticketId"));
  if (!ticketId) {
    return c.json({ detail: "Invalid ticket ID." }, 400);
  }
  const res = await c.env.DB.prepare("DELETE FROM repair_ticket WHERE id = ?")
    .bind(ticketId)
    .run();

  if (!res.meta.changes) {
    return c.json({ detail: "Repair ticket not found." }, 404);
  }

  await recordAuditLog(
    c.env.DB,
    adminUser.email,
    "delete_repair",
    "repair_ticket",
    String(ticketId),
    `Deleted repair ticket #${ticketId}`
  );
  return c.json({ success: true, message: `Repair ticket #${ticketId} deleted.` });
});
