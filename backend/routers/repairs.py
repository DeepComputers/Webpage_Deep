import json
import time
import urllib.parse

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from starlette.concurrency import run_in_threadpool

from backend.auth import get_current_admin
from backend.database import get_db, record_audit_log
from backend.schemas import RepairTicketPayload, RepairTicketUpdatePayload
from backend.security import enforce_write_rate_limit
from backend.utils import normalize_phone_digits

router = APIRouter(prefix="/api", tags=["repairs"])

VALID_REPAIR_STATUSES = [
    "Received",
    "Diagnosing",
    "Waiting for Parts",
    "In Repair",
    "Ready for Pickup",
    "Delivered",
    "Cancelled",
]


def _parse_completed_stages(raw, fallback_status: str = "Received") -> list[str]:
    items: list[str] = []
    if isinstance(raw, list):
        items = [str(x) for x in raw]
    elif isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                items = [str(x) for x in parsed]
        except Exception:
            items = []
    ordered = [s for s in VALID_REPAIR_STATUSES if s in items]
    if not ordered and fallback_status in VALID_REPAIR_STATUSES:
        return [fallback_status]
    return ordered


def _resolve_status_and_stages(
    requested_status: str | None,
    requested_stages: list[str] | None,
    existing_stages: list[str] | None = None,
) -> tuple[str, list[str]]:
    if requested_stages is not None:
        stages = [s for s in VALID_REPAIR_STATUSES if s in requested_stages]
        if requested_status and requested_status in VALID_REPAIR_STATUSES:
            status_val = requested_status
            if status_val not in stages:
                stages = [s for s in VALID_REPAIR_STATUSES if s in stages or s == status_val]
        elif "Cancelled" in stages:
            status_val = "Cancelled"
        elif stages:
            status_val = stages[-1]
        else:
            status_val = "Received"
            stages = ["Received"]
        return status_val, stages

    status_val = requested_status if (requested_status in VALID_REPAIR_STATUSES) else "Received"
    base = list(existing_stages or [])
    if status_val not in base:
        base.append(status_val)
    stages = [s for s in VALID_REPAIR_STATUSES if s in base]
    return status_val, stages


def _build_repair_wa_link(ticket: dict) -> str:
    digits = normalize_phone_digits(ticket.get("phone", ""))
    if len(digits) == 10:
        digits = "91" + digits
    if not digits:
        return ""
    msg = (
        f"Hello {ticket['customer_name']},\n"
        f"Update from *Deep Computers & Telecom Repair Lab* 🔧\n\n"
        f"🎫 *Ticket:* {ticket['ticket_code']}\n"
        f"💻 *Device:* {ticket['device_type']} {ticket.get('device_model') or ''}\n"
        f"📌 *Status:* *{ticket['status']}*\n"
        + (f"📝 *Notes:* {ticket['diagnosis_notes']}\n" if ticket.get("diagnosis_notes") else "")
        + (f"💰 *Est. Cost:* ₹{float(ticket['estimated_cost']):,.0f}\n" if ticket.get("estimated_cost") is not None else "")
        + "\nTrack anytime at our Services page or call +91 99270 79209."
    )
    return f"https://wa.me/{digits}?text={urllib.parse.quote(msg)}"


@router.get("/repairs/lookup", dependencies=[Depends(enforce_write_rate_limit)])
async def lookup_repair_ticket(
    ticket_code: str = Query(..., min_length=3, max_length=24),
    phone: str = Query(..., min_length=4, max_length=20),
):
    """Public customer lookup for repair status using Ticket ID + Phone (or last 4 digits)."""
    code_clean = ticket_code.strip().upper()
    phone_digits = normalize_phone_digits(phone)
    if len(phone_digits) < 4:
        raise HTTPException(status_code=400, detail="Enter at least the last 4 digits of your phone number.")

    def fetch():
        with get_db() as conn:
            row = conn.execute(
                """
                SELECT ticket_code, customer_name, phone, device_type, device_model,
                       issue_description, diagnosis_notes, estimated_cost, status,
                       completed_stages, created_at, updated_at
                FROM repair_ticket
                WHERE UPPER(ticket_code) = ?
                """,
                (code_clean,),
            ).fetchone()
            if not row:
                return None
            stored_digits = normalize_phone_digits(row["phone"])
            if not (stored_digits.endswith(phone_digits) or phone_digits.endswith(stored_digits[-4:])):
                return "mismatch"
            d = dict(row)
            d["completed_stages"] = _parse_completed_stages(d.get("completed_stages"), d.get("status", "Received"))
            d["phone_masked"] = f"******{stored_digits[-4:]}" if len(stored_digits) >= 4 else "****"
            d.pop("phone", None)
            return d

    result = await run_in_threadpool(fetch)
    if result is None:
        raise HTTPException(status_code=404, detail="Repair ticket not found. Check your Ticket ID.")
    if result == "mismatch":
        raise HTTPException(status_code=403, detail="Phone number does not match this Ticket ID.")
    return {"ticket": result, "stages": VALID_REPAIR_STATUSES[:6]}


@router.get("/admin/repairs")
async def admin_list_repairs(response: Response, admin_user: dict = Depends(get_current_admin)):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"

    def fetch():
        with get_db() as conn:
            rows = conn.execute(
                """
                SELECT id, ticket_code, customer_name, phone, device_type, device_model,
                       issue_description, diagnosis_notes, estimated_cost, status,
                       completed_stages, created_at, updated_at
                FROM repair_ticket
                ORDER BY id DESC
                """
            ).fetchall()
            items = []
            for r in rows:
                d = dict(r)
                d["estimated_cost"] = float(d["estimated_cost"]) if d["estimated_cost"] is not None else None
                d["completed_stages"] = _parse_completed_stages(d.get("completed_stages"), d.get("status", "Received"))
                d["whatsapp_url"] = _build_repair_wa_link(d)
                items.append(d)
            return items

    return {"repairs": await run_in_threadpool(fetch), "statuses": VALID_REPAIR_STATUSES}


@router.post("/admin/repairs")
async def admin_create_repair(payload: RepairTicketPayload, admin_user: dict = Depends(get_current_admin)):
    if payload.completed_stages is not None:
        invalid = [s for s in payload.completed_stages if s not in VALID_REPAIR_STATUSES]
        if invalid:
            raise HTTPException(status_code=400, detail=f"Invalid status: {', '.join(invalid)}")
    status_val, stages_list = _resolve_status_and_stages(payload.status, payload.completed_stages)

    def insert():
        with get_db() as conn:
            year = time.strftime("%Y")
            next_num = conn.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM repair_ticket").fetchone()[0]
            code = f"DC-{year}-{next_num:04d}"
            cur = conn.execute(
                """
                INSERT INTO repair_ticket (
                    ticket_code, customer_name, phone, device_type, device_model,
                    issue_description, diagnosis_notes, estimated_cost, status, completed_stages
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    code,
                    payload.customer_name.strip(),
                    payload.phone.strip(),
                    payload.device_type.strip(),
                    (payload.device_model or "").strip(),
                    (payload.issue_description or "").strip(),
                    (payload.diagnosis_notes or "").strip(),
                    payload.estimated_cost,
                    status_val,
                    json.dumps(stages_list),
                ),
            )
            return cur.lastrowid, code

    ticket_id, code = await run_in_threadpool(insert)
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "create_repair",
        "repair_ticket",
        str(ticket_id),
        f"Created ticket {code} for {payload.customer_name.strip()}",
    )
    return {"success": True, "id": ticket_id, "ticket_code": code, "message": f"Repair ticket {code} created."}


@router.patch("/admin/repairs/{ticket_id}")
async def admin_update_repair(
    ticket_id: int,
    payload: RepairTicketUpdatePayload,
    admin_user: dict = Depends(get_current_admin),
):
    if payload.status is not None and payload.status not in VALID_REPAIR_STATUSES:
        raise HTTPException(status_code=400, detail=f"Invalid status. Allowed: {', '.join(VALID_REPAIR_STATUSES)}")
    if payload.completed_stages is not None:
        invalid = [s for s in payload.completed_stages if s not in VALID_REPAIR_STATUSES]
        if invalid:
            raise HTTPException(status_code=400, detail=f"Invalid status in completed_stages: {', '.join(invalid)}")
    if payload.status is None and payload.completed_stages is None:
        raise HTTPException(status_code=422, detail="Provide status or completed_stages.")

    def update():
        with get_db() as conn:
            row = conn.execute("SELECT * FROM repair_ticket WHERE id = ?", (ticket_id,)).fetchone()
            if not row:
                return None
            existing_stages = _parse_completed_stages(row["completed_stages"], row["status"])
            status_val, stages_list = _resolve_status_and_stages(
                payload.status,
                payload.completed_stages,
                existing_stages,
            )
            new_notes = payload.diagnosis_notes if payload.diagnosis_notes is not None else row["diagnosis_notes"]
            new_cost = payload.estimated_cost if payload.estimated_cost is not None else row["estimated_cost"]
            conn.execute(
                """
                UPDATE repair_ticket
                SET status = ?, completed_stages = ?, diagnosis_notes = ?, estimated_cost = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (status_val, json.dumps(stages_list), new_notes, new_cost, ticket_id),
            )
            updated = dict(conn.execute("SELECT * FROM repair_ticket WHERE id = ?", (ticket_id,)).fetchone())
            updated["completed_stages"] = stages_list
            updated["whatsapp_url"] = _build_repair_wa_link(updated)
            return updated

    updated_ticket = await run_in_threadpool(update)
    if not updated_ticket:
        raise HTTPException(status_code=404, detail="Repair ticket not found.")
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "update_repair",
        "repair_ticket",
        str(ticket_id),
        f"Updated {updated_ticket['ticket_code']} -> {updated_ticket['status']}",
    )
    return {"success": True, "ticket": updated_ticket, "message": f"Ticket updated to {updated_ticket['status']}."}


@router.delete("/admin/repairs/{ticket_id}")
async def admin_delete_repair(ticket_id: int, admin_user: dict = Depends(get_current_admin)):
    def delete():
        with get_db() as conn:
            cur = conn.execute("DELETE FROM repair_ticket WHERE id = ?", (ticket_id,))
            return cur.rowcount > 0

    ok = await run_in_threadpool(delete)
    if not ok:
        raise HTTPException(status_code=404, detail="Repair ticket not found.")
    await run_in_threadpool(
        record_audit_log,
        admin_user.get("email", ""),
        "delete_repair",
        "repair_ticket",
        str(ticket_id),
        f"Deleted repair ticket #{ticket_id}",
    )
    return {"success": True, "message": f"Repair ticket #{ticket_id} deleted."}
