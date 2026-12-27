(function () {
  const form = document.getElementById("repair-lookup-form");
  const codeInput = document.getElementById("repair-ticket-code");
  const phoneInput = document.getElementById("repair-ticket-phone");
  const resultBox = document.getElementById("repair-lookup-result");
  if (!form || !resultBox) return;

  function showError(msg) {
    resultBox.hidden = false;
    resultBox.replaceChildren();
    const div = document.createElement("div");
    div.style.cssText = "padding:14px 16px;border-radius:10px;background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;font-weight:600;font-size:14px;";
    div.textContent = msg;
    resultBox.appendChild(div);
  }

  function renderTicket(ticket, stages) {
    resultBox.hidden = false;
    resultBox.replaceChildren();

    const card = document.createElement("div");
    card.style.cssText = "margin-top:18px;padding:20px;border-radius:14px;background:#fff;border:1px solid #cbd5e1;box-shadow:0 8px 24px rgba(15,23,42,.06);";

    const top = document.createElement("div");
    top.style.cssText = "display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;";

    const title = document.createElement("div");
    title.style.cssText = "font-size:17px;font-weight:800;color:#0f172a;";
    title.textContent = `${ticket.ticket_code} — ${ticket.device_type}${ticket.device_model ? " (" + ticket.device_model + ")" : ""}`;

    const badge = document.createElement("span");
    const isCancelled = ticket.status === "Cancelled";
    const isReady = ticket.status === "Ready for Pickup" || ticket.status === "Delivered";
    badge.style.cssText = `padding:5px 12px;border-radius:999px;font-size:12.5px;font-weight:800;background:${isCancelled ? "#fef2f2" : (isReady ? "#dcfce7" : "#e0f2fe")};color:${isCancelled ? "#b91c1c" : (isReady ? "#15803d" : "#0369a1")};`;
    badge.textContent = ticket.status;
    top.append(title, badge);
    card.appendChild(top);

    // Stage progress bar: show only the stages that actually took place
    const completedStages = Array.isArray(ticket.completed_stages) && ticket.completed_stages.length
      ? ticket.completed_stages
      : (ticket.status ? [ticket.status] : []);
    if (completedStages.length) {
      const bar = document.createElement("div");
      bar.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin:14px 0 16px;";
      completedStages.forEach((st) => {
        const step = document.createElement("div");
        const isStageCancelled = st === "Cancelled";
        const isDoneStage = st === "Ready for Pickup" || st === "Delivered";
        const isCurrentStage = st === ticket.status && !isDoneStage && !isStageCancelled;
        const border = isStageCancelled ? "#ef4444" : (isDoneStage ? "#16a34a" : (isCurrentStage ? "#d97706" : "#0284c7"));
        const bg = isStageCancelled ? "#fef2f2" : (isDoneStage ? "#dcfce7" : (isCurrentStage ? "#fef3c7" : "#e0f2fe"));
        const color = isStageCancelled ? "#b91c1c" : (isDoneStage ? "#15803d" : (isCurrentStage ? "#92400e" : "#0369a1"));
        step.style.cssText = `padding:8px 10px;border-radius:8px;font-size:12px;font-weight:700;text-align:center;border:1px solid ${border};background:${bg};color:${color};`;
        step.textContent = (isStageCancelled ? "✕ " : "✓ ") + st;
        bar.appendChild(step);
      });
      card.appendChild(bar);
    }

    if (ticket.diagnosis_notes) {
      const updateBox = document.createElement("div");
      updateBox.style.cssText = "margin:0 0 14px;padding:12px 14px;border-radius:10px;background:#f8fafc;border:1px solid #cbd5e1;";
      const updateLabel = document.createElement("div");
      updateLabel.style.cssText = "font-size:11.5px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:#0284c7;margin-bottom:4px;";
      updateLabel.textContent = "What Happened / Repair Update";
      const updateText = document.createElement("div");
      updateText.style.cssText = "font-size:14px;font-weight:600;color:#0f172a;line-height:1.45;";
      updateText.textContent = ticket.diagnosis_notes;
      updateBox.append(updateLabel, updateText);
      card.appendChild(updateBox);
    }

    const details = document.createElement("div");
    details.style.cssText = "display:grid;gap:6px;font-size:13.5px;color:#334155;";
    const addLine = (label, val) => {
      if (!val) return;
      const p = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = label + ": ";
      const span = document.createElement("span");
      span.textContent = val;
      p.append(strong, span);
      details.appendChild(p);
    };
    addLine("Customer", `${ticket.customer_name} (${ticket.phone_masked || ""})`);
    addLine("Reported Issue", ticket.issue_description);
    if (ticket.estimated_cost !== null && ticket.estimated_cost !== undefined) {
      addLine("Estimated Cost", `₹${Number(ticket.estimated_cost).toLocaleString("en-IN")}`);
    }
    addLine("Last Updated", ticket.updated_at || ticket.created_at);
    card.appendChild(details);
    resultBox.appendChild(card);
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = (codeInput?.value || "").trim();
    const phone = (phoneInput?.value || "").trim();
    if (!code || phone.length < 4) {
      showError("Please enter both your Ticket ID and at least the last 4 digits of your phone number.");
      return;
    }

    const btn = form.querySelector('button[type="submit"]');
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Checking...";
    }

    try {
      const res = await fetch(
        `/api/repairs/lookup?ticket_code=${encodeURIComponent(code)}&phone=${encodeURIComponent(phone)}`
      );
      const data = await res.json();
      if (!res.ok) {
        showError(data.detail || "Unable to find that repair ticket.");
        return;
      }
      renderTicket(data.ticket, data.stages);
    } catch {
      showError("Network error while checking repair status. Please call +91 99270 79209.");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Track Repair Status";
      }
    }
  });
})();
