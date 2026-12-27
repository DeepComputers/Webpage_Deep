import { getApp } from "https://www.gstatic.com/firebasejs/13.0.0/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/13.0.0/firebase-auth.js";

const app = getApp("admin-app");
const auth = getAuth(app);

async function authHeaders() {
  const user = auth.currentUser;
  if (!user) throw new Error("Not authenticated");
  const token = await user.getIdToken();
  return { Authorization: `Bearer ${token}` };
}

function escapeText(v) {
  return String(v ?? "");
}

function statusBoxToneClass(st) {
  if (st === "Cancelled") return "is-cancelled";
  if (st === "Ready for Pickup" || st === "Delivered") return "is-done";
  return "";
}

function syncStatusBoxVisuals(container) {
  const labels = Array.from(container.querySelectorAll(".status-box-option"));
  const checkedValues = labels
    .filter((lbl) => lbl.querySelector('input[type="checkbox"]')?.checked)
    .map((lbl) => lbl.querySelector('input[type="checkbox"]').value);
  const runningStage =
    checkedValues.includes("Cancelled")
      ? "Cancelled"
      : checkedValues.length
      ? checkedValues[checkedValues.length - 1]
      : "";

  labels.forEach((lbl) => {
    const cb = lbl.querySelector('input[type="checkbox"]');
    const isChecked = Boolean(cb?.checked);
    const isRunning = isChecked && cb.value === runningStage && cb.value !== "Delivered" && cb.value !== "Cancelled";
    lbl.classList.toggle("is-checked", isChecked);
    lbl.classList.toggle("is-running", isRunning);
  });
}

function derivePrimaryStatus(statuses, selectedStages) {
  if (selectedStages.includes("Cancelled")) return "Cancelled";
  const ordered = statuses.filter((s) => selectedStages.includes(s));
  return ordered.length ? ordered[ordered.length - 1] : "Received";
}

function buildStatusEditor(statuses, ticket, onSave) {
  const editor = document.createElement("div");
  editor.className = "repair-status-editor";

  const wrap = document.createElement("div");
  wrap.className = "status-boxes-group";

  const currentStages = Array.isArray(ticket.completed_stages) && ticket.completed_stages.length
    ? ticket.completed_stages
    : [ticket.status || "Received"];
  const activeSet = new Set(currentStages);

  const notesRow = document.createElement("div");
  notesRow.className = "repair-notes-row";

  const notesInput = document.createElement("input");
  notesInput.type = "text";
  notesInput.className = "repair-notes-input";
  notesInput.placeholder = "What happened / repair notes...";
  notesInput.value = ticket.diagnosis_notes || "";

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn-save-repair";
  saveBtn.textContent = "Save";

  const markDirty = (dirty) => {
    saveBtn.classList.toggle("is-dirty", dirty);
    saveBtn.textContent = dirty ? "Save*" : "Save";
  };

  statuses.forEach((st) => {
    const lbl = document.createElement("label");
    const tone = statusBoxToneClass(st);
    lbl.className = `status-box-option${tone ? " " + tone : ""}${activeSet.has(st) ? " is-checked" : ""}`;

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = st;
    cb.checked = activeSet.has(st);

    cb.addEventListener("change", () => {
      const checked = Array.from(wrap.querySelectorAll('input[type="checkbox"]:checked')).map((el) => el.value);
      if (!checked.length) {
        cb.checked = true;
        return;
      }
      syncStatusBoxVisuals(wrap);
      markDirty(true);
    });

    lbl.append(cb, document.createTextNode(st));
    wrap.appendChild(lbl);
  });

  syncStatusBoxVisuals(wrap);

  notesInput.addEventListener("input", () => markDirty(true));

  saveBtn.addEventListener("click", async () => {
    const checked = Array.from(wrap.querySelectorAll('input[type="checkbox"]:checked')).map((el) => el.value);
    const nextStages = checked.length ? checked : ["Received"];
    const nextStatus = derivePrimaryStatus(statuses, nextStages);
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
    try {
      await onSave(nextStages, nextStatus, notesInput.value.trim());
      markDirty(false);
    } catch (err) {
      alert(err.message || "Update failed");
      markDirty(true);
    } finally {
      saveBtn.disabled = false;
    }
  });

  notesRow.append(notesInput, saveBtn);
  editor.append(wrap, notesRow);
  return editor;
}

async function loadRepairs() {
  const tbody = document.getElementById("repairs-tbody");
  const countEl = document.getElementById("count-repairs");
  if (!tbody) return;
  try {
    const headers = await authHeaders();
    const res = await fetch("/api/admin/repairs", { headers });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Failed to load repairs");

    const repairs = data.repairs || [];
    const statuses = data.statuses || ["Received", "Diagnosing", "Waiting for Parts", "In Repair", "Ready for Pickup", "Delivered", "Cancelled"];
    if (countEl) countEl.textContent = String(repairs.length);

    tbody.replaceChildren();
    if (!repairs.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 6;
      td.className = "text-center py-4 text-muted";
      td.textContent = "No repair tickets yet. Create one above.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    repairs.forEach((t) => {
      const tr = document.createElement("tr");

      const tdCode = document.createElement("td");
      const strongCode = document.createElement("strong");
      strongCode.textContent = escapeText(t.ticket_code);
      tdCode.appendChild(strongCode);

      const tdCust = document.createElement("td");
      const custName = document.createElement("div");
      custName.style.fontWeight = "700";
      custName.textContent = escapeText(t.customer_name);
      const custPhone = document.createElement("div");
      custPhone.style.cssText = "font-size:12px;color:#64748b;";
      custPhone.textContent = escapeText(t.phone);
      tdCust.append(custName, custPhone);

      const tdDevice = document.createElement("td");
      const devTitle = document.createElement("div");
      devTitle.style.fontWeight = "600";
      devTitle.textContent = `${t.device_type}${t.device_model ? " · " + t.device_model : ""}`;
      const devIssue = document.createElement("div");
      devIssue.style.cssText = "font-size:12px;color:#64748b;";
      devIssue.textContent = escapeText(t.issue_description || "");
      tdDevice.append(devTitle, devIssue);

      const tdCost = document.createElement("td");
      tdCost.textContent = t.estimated_cost !== null && t.estimated_cost !== undefined ? `₹${Number(t.estimated_cost).toLocaleString("en-IN")}` : "—";

      const tdStatus = document.createElement("td");
      const editor = buildStatusEditor(statuses, t, async (nextStages, nextStatus, nextNotes) => {
        const h = await authHeaders();
        const r = await fetch(`/api/admin/repairs/${t.id}`, {
          method: "PATCH",
          headers: { ...h, "Content-Type": "application/json" },
          body: JSON.stringify({
            status: nextStatus,
            completed_stages: nextStages,
            diagnosis_notes: nextNotes,
          }),
        });
        if (!r.ok) {
          const errData = await r.json().catch(() => ({}));
          throw new Error(errData.detail || "Update failed");
        }
        await loadRepairs();
      });
      tdStatus.appendChild(editor);

      const tdAct = document.createElement("td");
      tdAct.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;";
      if (t.whatsapp_url) {
        const wa = document.createElement("a");
        wa.href = t.whatsapp_url;
        wa.target = "_blank";
        wa.rel = "noopener noreferrer";
        wa.className = "btn-action edit";
        wa.textContent = "💬 Notify";
        tdAct.appendChild(wa);
      }
      const del = document.createElement("button");
      del.type = "button";
      del.className = "btn-action delete";
      del.textContent = "Delete";
      del.addEventListener("click", async () => {
        if (!confirm(`Delete repair ticket ${t.ticket_code}?`)) return;
        const h = await authHeaders();
        await fetch(`/api/admin/repairs/${t.id}`, { method: "DELETE", headers: h });
        await loadRepairs();
      });
      tdAct.appendChild(del);

      tr.append(tdCode, tdCust, tdDevice, tdCost, tdStatus, tdAct);
      tbody.appendChild(tr);
    });
  } catch (err) {
    tbody.replaceChildren();
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "text-danger py-4";
    td.textContent = `Error loading repairs: ${err.message}`;
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

async function loadAuditLog() {
  const tbody = document.getElementById("audit-tbody");
  if (!tbody) return;
  try {
    const headers = await authHeaders();
    const res = await fetch("/api/admin/audit-log", { headers });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Failed to load audit log");
    const logs = data.logs || [];
    tbody.replaceChildren();
    if (!logs.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.className = "text-center py-4 text-muted";
      td.textContent = "No admin audit events recorded yet.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    logs.forEach((l) => {
      const tr = document.createElement("tr");
      [l.created_at, l.actor_email, l.action, `${l.entity_type} #${l.entity_id}`, l.summary].forEach((val) => {
        const td = document.createElement("td");
        td.textContent = escapeText(val);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  } catch (err) {
    tbody.replaceChildren();
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "text-danger py-4";
    td.textContent = `Error loading audit log: ${err.message}`;
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

function setupCSV() {
  const exportBtn = document.getElementById("btn-export-csv");
  const importBtn = document.getElementById("btn-import-csv");
  const fileInput = document.getElementById("csv-file-input");

  if (exportBtn) {
    exportBtn.addEventListener("click", async () => {
      try {
        const headers = await authHeaders();
        const res = await fetch("/api/admin/products/export-csv", { headers });
        if (!res.ok) throw new Error("Export failed");
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "deep_computers_inventory.csv";
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        alert(err.message);
      }
    });
  }

  if (importBtn && fileInput) {
    importBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        const headers = await authHeaders();
        const fd = new FormData();
        fd.append("file", file);
        const res = await fetch("/api/admin/products/import-csv", {
          method: "POST",
          headers,
          body: fd,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "CSV import failed");
        alert(data.message || "CSV imported!");
        if (window.adminApp?.loadProducts) window.adminApp.loadProducts();
      } catch (err) {
        alert(err.message);
      } finally {
        fileInput.value = "";
      }
    });
  }
}

function setupRepairForm() {
  const form = document.getElementById("form-new-repair");
  if (!form) return;
  const boxesWrap = document.getElementById("rep-status-boxes");
  const defaultStatuses = ["Received", "Diagnosing", "Waiting for Parts", "In Repair", "Ready for Pickup", "Delivered", "Cancelled"];

  if (boxesWrap) {
    boxesWrap.querySelectorAll(".status-box-option").forEach((lbl) => {
      const cb = lbl.querySelector('input[type="checkbox"]');
      if (!cb) return;
      const tone = statusBoxToneClass(cb.value);
      if (tone) lbl.classList.add(tone);
      cb.addEventListener("change", () => {
        const checked = boxesWrap.querySelectorAll('input[type="checkbox"]:checked');
        if (!checked.length) cb.checked = true;
        syncStatusBoxVisuals(boxesWrap);
      });
    });
    syncStatusBoxVisuals(boxesWrap);
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const headers = await authHeaders();
      const costRaw = document.getElementById("rep-cost")?.value;
      const selectedStages = boxesWrap
        ? Array.from(boxesWrap.querySelectorAll('input[type="checkbox"]:checked')).map((el) => el.value)
        : ["Received"];
      const completedStages = selectedStages.length ? selectedStages : ["Received"];
      const payload = {
        customer_name: document.getElementById("rep-cust-name").value.trim(),
        phone: document.getElementById("rep-cust-phone").value.trim(),
        device_type: document.getElementById("rep-device-type").value,
        device_model: document.getElementById("rep-device-model").value.trim(),
        issue_description: document.getElementById("rep-issue").value.trim(),
        diagnosis_notes: document.getElementById("rep-notes")?.value.trim() || "",
        estimated_cost: costRaw ? Number(costRaw) : null,
        status: derivePrimaryStatus(defaultStatuses, completedStages),
        completed_stages: completedStages,
      };
      const res = await fetch("/api/admin/repairs", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Could not create ticket");
      form.reset();
      if (boxesWrap) {
        boxesWrap.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
          cb.checked = cb.value === "Received";
        });
        syncStatusBoxVisuals(boxesWrap);
      }
      alert(data.message || "Repair ticket created!");
      await loadRepairs();
    } catch (err) {
      alert(err.message);
    }
  });
}

document.getElementById("tab-btn-repairs")?.addEventListener("click", loadRepairs);
document.getElementById("btn-refresh-repairs")?.addEventListener("click", loadRepairs);
document.getElementById("tab-btn-audit")?.addEventListener("click", loadAuditLog);
document.getElementById("btn-refresh-audit")?.addEventListener("click", loadAuditLog);

setupCSV();
setupRepairForm();

onAuthStateChanged(auth, (user) => {
  if (user) {
    loadRepairs();
  }
});
