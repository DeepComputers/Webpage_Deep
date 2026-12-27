/**
 * Deep Computers & Telecom — Quote Cart, 0% Bajaj EMI Calculator & PWA Registration
 */
(function () {
  const STORAGE_KEY = "dc_quote_cart_v1";

  // Register Service Worker for offline PWA browsing
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }

  function loadCart() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveCart(items) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    } catch {}
  }

  let cart = loadCart();

  function formatINR(n) {
    return "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 });
  }

  function escapeText(str) {
    return String(str || "");
  }

  function injectStyles() {
    if (document.getElementById("dc-quote-cart-styles")) return;
    const style = document.createElement("style");
    style.id = "dc-quote-cart-styles";
    style.textContent = `
      .dc-cart-fab {
        position: fixed;
        left: 24px;
        right: auto;
        bottom: 24px;
        z-index: 950;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        background: linear-gradient(135deg, #0284c7, #2563eb);
        color: #fff;
        border: none;
        border-radius: 999px;
        padding: 12px 18px;
        font-family: inherit;
        font-size: 14px;
        font-weight: 700;
        box-shadow: 0 10px 25px rgba(2, 132, 199, 0.35);
        cursor: pointer;
        transition: transform .18s ease, box-shadow .18s ease;
      }
      .dc-cart-fab:hover { transform: translateY(-2px); box-shadow: 0 14px 30px rgba(2, 132, 199, 0.45); }
      .dc-cart-badge {
        background: #facc15;
        color: #0f172a;
        border-radius: 999px;
        padding: 2px 8px;
        font-size: 12px;
        font-weight: 800;
      }
      .dc-cart-drawer-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(15, 23, 42, 0.55);
        z-index: 1100;
        display: flex;
        justify-content: flex-end;
      }
      .dc-cart-drawer-backdrop[hidden] { display: none; }
      .dc-cart-drawer {
        width: min(420px, 100vw);
        height: 100%;
        background: #fff;
        color: #0f172a;
        display: flex;
        flex-direction: column;
        box-shadow: -10px 0 35px rgba(15, 23, 42, 0.2);
      }
      .dc-cart-head {
        padding: 16px 20px;
        border-bottom: 1px solid #e2e8f0;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .dc-cart-head h3 { margin: 0; font-size: 17px; font-weight: 800; }
      .dc-cart-close {
        background: #f1f5f9;
        border: none;
        width: 32px;
        height: 32px;
        border-radius: 8px;
        cursor: pointer;
        font-size: 16px;
      }
      .dc-cart-body {
        flex: 1;
        overflow-y: auto;
        padding: 16px 20px;
      }
      .dc-cart-item {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
        padding: 12px 0;
        border-bottom: 1px solid #f1f5f9;
      }
      .dc-cart-item-title { font-weight: 700; font-size: 14px; margin: 0 0 4px; }
      .dc-cart-item-sub { font-size: 12.5px; color: #64748b; }
      .dc-cart-qty {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        background: #f1f5f9;
        border-radius: 8px;
        padding: 4px 6px;
      }
      .dc-cart-qty button {
        border: none;
        background: #fff;
        width: 24px;
        height: 24px;
        border-radius: 6px;
        font-weight: 800;
        cursor: pointer;
      }
      .dc-cart-foot {
        padding: 16px 20px;
        border-top: 1px solid #e2e8f0;
        background: #f8fafc;
      }
      .dc-cart-emi-pill {
        background: #fef3c7;
        color: #92400e;
        padding: 8px 12px;
        border-radius: 8px;
        font-size: 12.5px;
        font-weight: 700;
        margin: 8px 0 12px;
      }
      .dc-cart-actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      .dc-cart-btn {
        border: none;
        border-radius: 10px;
        padding: 11px 12px;
        font-family: inherit;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
        text-align: center;
        text-decoration: none;
      }
      .dc-cart-btn-wa { background: #25d366; color: #fff; }
      .dc-cart-btn-pdf { background: #0f172a; color: #fff; }
      .dc-emi-widget {
        margin-top: 12px;
        padding: 12px 14px;
        background: #fffbeb;
        border: 1px solid #fde68a;
        border-radius: 12px;
      }
      .dc-emi-widget-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-size: 13px;
        font-weight: 800;
        color: #92400e;
        margin-bottom: 8px;
      }
      .dc-emi-controls {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        align-items: center;
      }
      .dc-emi-tenure-btn {
        border: 1px solid #fcd34d;
        background: #fff;
        color: #78350f;
        border-radius: 8px;
        padding: 4px 10px;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
      }
      .dc-emi-tenure-btn.active {
        background: #d97706;
        color: #fff;
        border-color: #d97706;
      }
      @media (max-width: 800px) {
        .dc-cart-fab {
          left: 14px;
          bottom: calc(76px + env(safe-area-inset-bottom, 0px));
          padding: 10px 14px;
          font-size: 13px;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function ensureUI() {
    injectStyles();
    if (!document.getElementById("dc-cart-fab")) {
      const fab = document.createElement("button");
      fab.id = "dc-cart-fab";
      fab.type = "button";
      fab.className = "dc-cart-fab";
      fab.setAttribute("aria-label", "Open Quote Cart");
      fab.innerHTML = '🛒 Quote Cart <span class="dc-cart-badge" id="dc-cart-count">0</span>';
      fab.addEventListener("click", openDrawer);
      document.body.appendChild(fab);
    }
    if (!document.getElementById("dc-cart-backdrop")) {
      const backdrop = document.createElement("div");
      backdrop.id = "dc-cart-backdrop";
      backdrop.className = "dc-cart-drawer-backdrop";
      backdrop.hidden = true;
      backdrop.innerHTML = `
        <div class="dc-cart-drawer" role="dialog" aria-modal="true" aria-label="Quote Cart">
          <div class="dc-cart-head">
            <h3>🛒 Multi-Item Quote Cart</h3>
            <button type="button" class="dc-cart-close" id="dc-cart-close" aria-label="Close">✕</button>
          </div>
          <div class="dc-cart-body" id="dc-cart-body"></div>
          <div class="dc-cart-foot" id="dc-cart-foot"></div>
        </div>
      `;
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeDrawer();
      });
      document.body.appendChild(backdrop);
      document.getElementById("dc-cart-close").addEventListener("click", closeDrawer);
    }
    renderBadge();
  }

  function renderBadge() {
    const countEl = document.getElementById("dc-cart-count");
    const fab = document.getElementById("dc-cart-fab");
    const totalQty = cart.reduce((sum, i) => sum + (i.qty || 1), 0);
    if (countEl) countEl.textContent = String(totalQty);
    if (fab) fab.style.display = totalQty > 0 ? "inline-flex" : "none";
  }

  function renderDrawer() {
    const body = document.getElementById("dc-cart-body");
    const foot = document.getElementById("dc-cart-foot");
    if (!body || !foot) return;

    body.replaceChildren();
    if (!cart.length) {
      const p = document.createElement("p");
      p.style.cssText = "color:#64748b;text-align:center;padding:36px 12px;";
      p.textContent = "Your Quote Cart is empty. Add products from the Catalog or PC Builder to build a combined WhatsApp or PDF quotation.";
      body.appendChild(p);
      foot.replaceChildren();
      return;
    }

    let total = 0;
    let hasUnpriced = false;

    cart.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "dc-cart-item";

      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "dc-cart-item-title";
      title.textContent = escapeText(item.name);
      const sub = document.createElement("div");
      sub.className = "dc-cart-item-sub";
      if (item.price && item.price > 0) {
        total += item.price * item.qty;
        sub.textContent = `${item.brand ? item.brand + " · " : ""}${formatINR(item.price)} each`;
      } else {
        hasUnpriced = true;
        sub.textContent = `${item.brand ? item.brand + " · " : ""}Price on request`;
      }
      info.append(title, sub);

      const qtyWrap = document.createElement("div");
      qtyWrap.className = "dc-cart-qty";
      const minus = document.createElement("button");
      minus.type = "button";
      minus.textContent = "−";
      minus.addEventListener("click", () => updateQty(idx, -1));
      const val = document.createElement("span");
      val.textContent = String(item.qty);
      val.style.cssText = "min-width:18px;text-align:center;font-weight:700;font-size:13px;";
      const plus = document.createElement("button");
      plus.type = "button";
      plus.textContent = "+";
      plus.addEventListener("click", () => updateQty(idx, 1));
      qtyWrap.append(minus, val, plus);

      row.append(info, qtyWrap);
      body.appendChild(row);
    });

    foot.replaceChildren();
    const totalRow = document.createElement("div");
    totalRow.style.cssText = "display:flex;justify-content:space-between;font-weight:800;font-size:16px;";
    const totalLabel = document.createElement("span");
    totalLabel.textContent = "Estimated Total";
    const totalVal = document.createElement("span");
    totalVal.textContent = total > 0 ? formatINR(total) + (hasUnpriced ? " +" : "") : "On Request";
    totalRow.append(totalLabel, totalVal);
    foot.appendChild(totalRow);

    if (total >= 3000) {
      const emiPill = document.createElement("div");
      emiPill.className = "dc-cart-emi-pill";
      emiPill.textContent = `💳 0% Bajaj Finserv EMI: ${formatINR(Math.round(total / 6))}/mo × 6 mos`;
      foot.appendChild(emiPill);
    } else {
      const spacer = document.createElement("div");
      spacer.style.height = "12px";
      foot.appendChild(spacer);
    }

    const actions = document.createElement("div");
    actions.className = "dc-cart-actions";

    const waBtn = document.createElement("a");
    waBtn.className = "dc-cart-btn dc-cart-btn-wa";
    waBtn.target = "_blank";
    waBtn.rel = "noopener noreferrer";
    waBtn.textContent = "💬 WhatsApp Quote";
    const lines = cart.map((i, idx) => `${idx + 1}. ${i.name} × ${i.qty} (${i.price ? formatINR(i.price * i.qty) : "Price on request"})`);
    const waText = `Hello Deep Computers! Please share your best quote for:\n\n${lines.join("\n")}\n\nTotal: ${total > 0 ? formatINR(total) : "Quote requested"}`;
    waBtn.href = `https://wa.me/919927079209?text=${encodeURIComponent(waText)}`;

    const pdfBtn = document.createElement("button");
    pdfBtn.type = "button";
    pdfBtn.className = "dc-cart-btn dc-cart-btn-pdf";
    pdfBtn.textContent = "📄 Download PDF";
    pdfBtn.addEventListener("click", () => downloadPdf(pdfBtn));

    actions.append(waBtn, pdfBtn);
    foot.appendChild(actions);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.style.cssText = "margin-top:10px;width:100%;background:none;border:none;color:#64748b;font-size:12px;cursor:pointer;text-decoration:underline;";
    clearBtn.textContent = "Clear Quote Cart";
    clearBtn.addEventListener("click", () => {
      cart = [];
      saveCart(cart);
      renderBadge();
      renderDrawer();
    });
    foot.appendChild(clearBtn);
  }

  async function downloadPdf(btn) {
    if (!cart.length) return;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Generating...";
    try {
      const res = await fetch("/api/quote/pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customer_name: "Store Visitor",
          items: cart.map((i) => ({
            product_id: i.id || null,
            name: i.name,
            brand: i.brand || "",
            price: i.price || null,
            qty: i.qty || 1,
          })),
        }),
      });
      if (!res.ok) throw new Error("Could not generate PDF");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "DeepComputers_Quote.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert("Failed to generate PDF quotation. Please try WhatsApp Quote.");
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  function updateQty(index, delta) {
    if (!cart[index]) return;
    cart[index].qty += delta;
    if (cart[index].qty <= 0) {
      cart.splice(index, 1);
    }
    saveCart(cart);
    renderBadge();
    renderDrawer();
  }

  function addItem(product) {
    ensureUI();
    const id = product.id || null;
    const name = String(product.name || "Product");
    const existing = cart.find((i) => (id && i.id === id) || (!id && i.name === name));
    if (existing) {
      existing.qty += 1;
    } else {
      cart.push({
        id,
        name,
        brand: product.brand || "",
        price: product.price ? Number(product.price) : null,
        qty: 1,
      });
    }
    saveCart(cart);
    renderBadge();
    openDrawer();
  }

  function openDrawer() {
    ensureUI();
    renderDrawer();
    const backdrop = document.getElementById("dc-cart-backdrop");
    if (backdrop) backdrop.hidden = false;
  }

  function closeDrawer() {
    const backdrop = document.getElementById("dc-cart-backdrop");
    if (backdrop) backdrop.hidden = true;
  }

  function renderEmiWidget(container, price) {
    if (!container) return;
    container.replaceChildren();
    if (!price || price < 3000) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    injectStyles();
    const box = document.createElement("div");
    box.className = "dc-emi-widget";

    const head = document.createElement("div");
    head.className = "dc-emi-widget-head";
    head.innerHTML = '<span>💳 0% Bajaj Finserv EMI Calculator</span><span id="dc-emi-result"></span>';

    const controls = document.createElement("div");
    controls.className = "dc-emi-controls";
    let activeMonths = 6;
    const resultEl = head.querySelector("#dc-emi-result");

    const updateCalc = () => {
      const monthly = Math.round(price / activeMonths);
      resultEl.textContent = `${formatINR(monthly)}/mo × ${activeMonths} mos (0% interest)`;
    };

    [3, 6, 9, 12].forEach((m) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dc-emi-tenure-btn" + (m === activeMonths ? " active" : "");
      btn.textContent = `${m}m`;
      btn.addEventListener("click", () => {
        activeMonths = m;
        controls.querySelectorAll(".dc-emi-tenure-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        updateCalc();
      });
      controls.appendChild(btn);
    });

    updateCalc();
    box.append(head, controls);
    container.appendChild(box);
  }

  window.dcQuoteCart = {
    addItem,
    open: openDrawer,
    close: closeDrawer,
    renderEmiWidget,
    getItems: () => [...cart],
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureUI);
  } else {
    ensureUI();
  }
})();
