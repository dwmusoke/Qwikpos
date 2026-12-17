// =====================================================================
// QWICKPOS — SELL (POS / CHECKOUT) VIEW
// =====================================================================
import { getReceiptShareLink, buildEscPosReceipt, sendEscPos,
  supabase,
  STATE,
  $,
  qsa,
  escapeHtml,
  toast,
  openModal,
  closeModal,
  fmtMoney,
  fmtDate,
  fmtMoneyRaw,
  fromBase,
  sanitizeCsvValue,
  uid,
  hasFeature,
  stockFor,
  refreshProducts,
  effectiveUnitPriceBase,
  refreshOpenShift,
  cartTotalsSnapshot,
  toBase,
  buildEfrisPayload,
  queueOfflineSale,
  queueOfflineEfris,
  lowStockProducts,
  createNotification,
  isValidUgandaTin,
  tinValidationError,
  printThermalReceipt,
  thermalReceiptHtml,
  moneyStep,
} from "./uganda-pos-core.js";
import { logAuditAction } from "./uganda-pos-view-audit.js";
import { getReceiptTemplate } from "./uganda-pos-view-templates.js";

let posSaleCurrency = "UGX";
let posDiscountInput = 0;
let posSearchTerm = "";
let posActiveCategory = "all";
let posActiveBrand = "all";
let posGridExpanded = false;
let posGridFilterKey = "";
let posRedeemPoints = 0;
let posRedeemValue = 0; // sale-currency value of posRedeemPoints
let posRedeemClientId = null;
let posMode = "sale"; // 'sale' | 'quotation'
let posBranchId = null; // null = default branch
let posDelivery = false;
let posDeliveryAddress = "";
let posDeliveryLocation = "";
let posDeliveryCost = 0;
let posContactPhone = "";
let posContactEmail = "";
let posTaxEnabled = true;
let posAgentId = null; // selected sales agent for this sale (v29)
let posRoot = null; // last render root (for shift open/close re-renders)

function taxRateFor(code) {
  const t = STATE.taxCategories.find((t) => t.code === code);
  return t ? Number(t.rate) : 0;
}

function cartLines() {
  return STATE.cart.map((item) => {
    const unitPrice = fromBase(item.unitPriceBase, posSaleCurrency);
    const lineGross =
      Math.round((item.qty * unitPrice + Number.EPSILON) * 100) / 100;
    return { ...item, unitPrice, lineGross };
  });
}

function cartTotals() {
  const lines = cartLines();

  // Compute per-line discount
  const lineDiscounts = lines.map((l, i) => {
    const item = STATE.cart[i];
    const d = Math.min(item.discount || 0, l.lineGross);
    return d;
  });
  const totalLineDiscount = lineDiscounts.reduce((a, d) => a + d, 0);
  const subtotalBeforeLineDisc = lines.reduce((a, l) => a + l.lineGross, 0);
  const subtotal = subtotalBeforeLineDisc - totalLineDiscount;

  // Calculate coupon discount
  let couponDiscount = 0;
  if (STATE.cartCouponCode) {
    const coupon = STATE.coupons.find(
      (c) => c.code.toUpperCase() === STATE.cartCouponCode.toUpperCase(),
    );
    if (coupon) {
      if (coupon.discount_type === "percentage") {
        couponDiscount = Math.round((subtotal * coupon.discount_value / 100 + Number.EPSILON) * 100) / 100;
      } else {
        couponDiscount = Math.min(coupon.discount_value, subtotal);
      }
    }
  }
  STATE.cartCouponDiscount = couponDiscount;

  const manualDiscount = Math.min(posDiscountInput || 0, subtotal - couponDiscount);
  const totalDiscount = couponDiscount + manualDiscount;
  let vatTotal = 0;
  const taxByCategory = {};
  const lineDetails = lines.map((l, i) => {
    const lineDisc = lineDiscounts[i];
    const netLine = l.lineGross - lineDisc;
    const lineRatio = netLine > 0 ? (couponDiscount + manualDiscount) * (netLine / (subtotal || 1)) : 0;
    const finalLine = netLine - lineRatio;
    const rate = posTaxEnabled ? taxRateFor(l.taxCode) : 0;
    const vatAmount =
      Math.round(((finalLine * rate) / (100 + rate) + Number.EPSILON) * 100) / 100;
    vatTotal += vatAmount;
    const catKey = l.taxCode || "NONE";
    if (!taxByCategory[catKey]) taxByCategory[catKey] = 0;
    taxByCategory[catKey] += vatAmount;
    return { ...l, lineDiscount: lineDisc, netLine: finalLine, vatAmount, vatRate: rate };
  });
  const grandTotal = lineDetails.reduce((a, l) => a + l.netLine, 0);
  const finalTotal = Math.round((grandTotal + vatTotal + posDeliveryCost + Number.EPSILON) * 100) / 100;
  return { lines: lineDetails, subtotal, couponDiscount, manualDiscount, totalLineDiscount, totalDiscount, vatTotal, grandTotal, finalTotal, taxByCategory };
}

export async function renderPOS(root) {
  posRoot = root;
  posSaleCurrency = hasFeature("multi_currency")
    ? STATE.displayCurrency
    : STATE.business.base_currency;
  if (!posBranchId && STATE.branch) posBranchId = STATE.branch.id;
  await maybeResumeHeldSale();
  root.innerHTML = `
    <div class="pos-layout">
      <div class="pos-catalog">
        <div class="pos-search-row">
          <input id="pos-search" data-i18n-placeholder="pos.search" placeholder="Search product, SKU or scan barcode…" autocomplete="off" />
          <button class="btn btn-secondary" id="pos-scan-btn" title="Focus for barcode scanner">📷</button>
        </div>
        <div class="category-chips" id="pos-categories">
          <button class="chip active" data-cat="all">All</button>
          ${STATE.categories.map((c) => `<button class="chip" data-cat="${c.id}">${escapeHtml(c.icon || "")} ${escapeHtml(c.name)}</button>`).join("")}
        </div>
        ${STATE.brands && STATE.brands.length ? `
        <div class="category-chips" id="pos-brands" style="padding-top:2px;padding-bottom:8px;">
          <button class="chip active" data-brand="all">All Brands</button>
          ${STATE.brands.map((b) => `<button class="chip" data-brand="${b.id}">${escapeHtml(b.name)}</button>`).join("")}
        </div>` : ""}
        <div class="product-grid" id="pos-product-grid"></div>
      </div>

      <div class="cart-panel">
        <div class="cart-header">
          <b>${posMode === "quotation" ? "New Quotation" : "Current Sale"}</b>
          <button class="btn btn-ghost btn-sm" id="pos-ai-btn" title="AI assistant">✨ AI</button>
          <button class="btn btn-ghost btn-sm" id="pos-drafts-btn">🗂️ Drafts</button>
          <button class="btn btn-ghost btn-sm" id="pos-clear-cart" data-i18n="pos.clear">Clear</button>
        </div>

        <div class="cart-scroll">
          <div class="pos-mode-toggle" id="pos-mode-toggle" style="display:flex; gap:6px; padding:0 16px 10px;">
            <button class="chip ${posMode === "sale" ? "active" : ""}" data-mode="sale" style="flex:1;">🧾 Sale</button>
            <button class="chip ${posMode === "quotation" ? "active" : ""}" data-mode="quotation" style="flex:1;">📄 Quotation</button>
          </div>

          <div class="cart-fields">
            <div class="field" style="margin-bottom:0;">
              <label>🏪 Store / Branch</label>
              <select id="pos-branch-select">
                ${STATE.branches.map((b) => `<option value="${b.id}" ${b.id === posBranchId ? "selected" : ""}>${escapeHtml(b.name)}${b.is_main ? " (Main)" : ""}</option>`).join("")}
              </select>
            </div>

            <div class="field" style="margin-bottom:0; position:relative;">
              <label>👤 Customer</label>
              <div style="display:flex;gap:6px;">
                <input type="text" id="pos-customer-input" placeholder="Search or type new name…" autocomplete="off" value="${(STATE.customers.find(c => c.id === STATE.cartCustomerId)?.name) || ""}" style="flex:1;" />
                <button class="btn btn-secondary btn-sm" id="pos-customer-add-btn" title="Add new customer" style="padding:0 10px;">+ New</button>
              </div>
              <div id="pos-customer-dropdown" style="display:none;position:absolute;top:100%;left:0;right:0;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-xs);max-height:160px;overflow-y:auto;z-index:100;box-shadow:var(--shadow-md);"></div>
            </div>

            <div class="field" style="margin-bottom:0;">
              <label>🧑‍💼 Sales Agent</label>
              <select id="pos-agent-select">
                <option value="">— No agent —</option>
                ${(STATE.salesAgents || []).map((a) => `<option value="${a.id}" ${a.id === posAgentId ? "selected" : ""}>${escapeHtml(a.name)} (${a.commission_pct}%)</option>`).join("")}
              </select>
            </div>

            <div class="field" style="margin-bottom:0;">
              <label>🔐 Cash Shift</label>
              ${STATE.openShift
                ? `<div style="display:flex;gap:6px;align-items:center;"><span class="badge badge-green" style="flex:1;text-align:center;">Open · float ${fmtMoney(STATE.openShift.opening_float || 0)}</span><button class="btn btn-secondary btn-sm" id="pos-shift-close-btn">Close Shift</button></div>`
                : `<button class="btn btn-secondary btn-block" id="pos-shift-open-btn">Open Shift</button>`}
            </div>

            <div class="field" style="margin-bottom:0;">
              <label>📞 Contact</label>
              <div style="display:flex;gap:6px;">
                <input type="tel" id="pos-contact-phone" placeholder="Phone" autocomplete="off" value="${posContactPhone}" style="flex:1;" />
                <input type="email" id="pos-contact-email" placeholder="Email (optional)" autocomplete="off" value="${posContactEmail}" style="flex:1;" />
              </div>
            </div>

            <div class="field" style="margin-bottom:0;">
              <label>🎟️ Coupon Code</label>
              <div style="display:flex;gap:6px;">
                <input type="text" id="pos-coupon-input" placeholder="Enter coupon code" autocomplete="off" value="${STATE.cartCouponCode || ""}" style="flex:1;text-transform:uppercase;" />
                <button class="btn btn-secondary btn-sm" id="pos-coupon-apply-btn" style="padding:0 10px;">Apply</button>
              </div>
              <div id="pos-coupon-msg" style="font-size:12px;margin-top:4px;"></div>
            </div>

            <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-top:1px dashed var(--border);border-bottom:1px dashed var(--border);margin:2px 0;">
              <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;margin:0;">
                <input type="checkbox" id="pos-delivery-toggle" ${posDelivery ? "checked" : ""} style="width:18px;height:18px;" />
                <span>🚚 Delivery Required</span>
              </label>
            </div>

            <div id="pos-delivery-fields" style="display:${posDelivery ? "flex" : "none"};flex-direction:column;gap:6px;padding-top:4px;">
              <div class="field" style="margin-bottom:0;">
                <label>📍 Delivery Address</label>
                <input type="text" id="pos-delivery-address" placeholder="Street address, area…" autocomplete="off" value="${posDeliveryAddress}" />
              </div>
              <div class="field" style="margin-bottom:0;">
                <label>🗺️ Location / Landmark</label>
                <input type="text" id="pos-delivery-location" placeholder="Nearby landmark, GPS coords…" autocomplete="off" value="${posDeliveryLocation}" />
              </div>
              <div class="field" style="margin-bottom:0;">
                <label>Delivery Fee (${posSaleCurrency})</label>
                <input type="number" min="0" step="${moneyStep(posSaleCurrency)}" id="pos-delivery-cost" value="${posDeliveryCost || ""}" placeholder="0.00" />
              </div>
            </div>

            <div class="field" style="margin-bottom:0;">
              <label>💵 Currency</label>
              <select id="pos-currency-select" ${hasFeature("multi_currency") ? "" : 'disabled title="Upgrade to Growth or Pro for multi-currency sales"'}>
                ${(hasFeature("multi_currency")
                  ? STATE.currencies
                  : STATE.currencies.filter(
                      (c) => c.code === STATE.business.base_currency,
                    )
                )
                  .map(
                    (c) =>
                      `<option value="${c.code}" ${c.code === posSaleCurrency ? "selected" : ""}>${c.code} — ${escapeHtml(c.name)}</option>`,
                  )
                  .join("")}
              </select>
            </div>
          </div>

          <div class="cart-items" id="pos-cart-items"></div>
        </div>

        <div class="cart-summary" id="pos-cart-summary"></div>
      </div>
    </div>
  `;

  renderProductGrid();
  renderCart();

  // Mobile cart toggle
  const cartPanel = root.querySelector(".cart-panel");
  const cartHeader = root.querySelector(".cart-header");
  if (cartPanel && cartHeader && window.innerWidth <= 980) {
    cartHeader.addEventListener("click", () => {
      cartPanel.classList.toggle("cart-open");
    });
    root.addEventListener("click", (e) => {
      if (window.innerWidth <= 980 && e.target.closest(".product-card")) {
        cartPanel.classList.remove("cart-open");
      }
    });
  }

  // Search
  $("pos-search").addEventListener("input", (e) => {
    posSearchTerm = e.target.value.toLowerCase();
    renderProductGrid();
  });
  // Scanner
  $("pos-scan-btn").addEventListener("click", () => {
    if ("BarcodeDetector" in window) { openCameraScanner(); return; }
    $("pos-search").focus();
  });
  // Categories
  qsa("#pos-categories .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      posActiveCategory = chip.dataset.cat;
      qsa("#pos-categories .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      renderProductGrid();
    }),
  );
  // Brands
  qsa("#pos-brands .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      posActiveBrand = chip.dataset.brand;
      qsa("#pos-brands .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      renderProductGrid();
    }),
  );
  // Clear cart
  $("pos-clear-cart").addEventListener("click", () => {
    STATE.cart = [];
    STATE.cartCouponCode = null;
    STATE.cartCouponDiscount = 0;
    posDiscountInput = 0;
    renderCart();
    renderProductGrid();
  });
  // Currency
  $("pos-currency-select").addEventListener("change", (e) => {
    posSaleCurrency = e.target.value;
    renderCart();
  });
  // Branch
  $("pos-branch-select").addEventListener("change", (e) => {
    posBranchId = e.target.value;
    toast(`Switched to ${STATE.branches.find(b => b.id === posBranchId)?.name || "branch"}`, "default", 2000);
  });
  // Mode toggle
  qsa("#pos-mode-toggle .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      posMode = chip.dataset.mode;
      renderPOS(root);
    }),
  );

  // --- Customer search/add ---
  setupCustomerSearch();

  // --- Coupon ---
  setupCouponInput();

  // --- Delivery toggle ---
  const deliveryToggle = $("pos-delivery-toggle");
  const deliveryFields = $("pos-delivery-fields");
  deliveryToggle?.addEventListener("change", () => {
    posDelivery = deliveryToggle.checked;
    deliveryFields.style.display = posDelivery ? "flex" : "none";
    renderCart();
  });

  // --- Delivery cost ---
  $("pos-delivery-cost")?.addEventListener("input", (e) => {
    posDeliveryCost = parseFloat(e.target.value) || 0;
    renderCart();
  });

  // --- Contact fields ---
  $("pos-contact-phone")?.addEventListener("input", (e) => {
    posContactPhone = e.target.value;
  });
  $("pos-contact-email")?.addEventListener("input", (e) => {
    posContactEmail = e.target.value;
  });

  // --- Delivery address ---
  $("pos-delivery-address")?.addEventListener("input", (e) => {
    posDeliveryAddress = e.target.value;
  });
  $("pos-delivery-location")?.addEventListener("input", (e) => {
    posDeliveryLocation = e.target.value;
  });

  // --- Agent / shift / drafts (v29) ---
  $("pos-agent-select")?.addEventListener("change", (e) => {
    posAgentId = e.target.value || null;
  });
  $("pos-shift-open-btn")?.addEventListener("click", openShiftModal);
  $("pos-shift-close-btn")?.addEventListener("click", closeShiftModal);
  $("pos-drafts-btn")?.addEventListener("click", openHeldDraftsModal);
  $("pos-ai-btn")?.addEventListener("click", openPosAssistantModal);
}

function renderProductGrid() {
  const grid = $("pos-product-grid");
  if (!grid) return;
  let list = STATE.products;
  if (posActiveCategory !== "all")
    list = list.filter((p) => p.category_id === posActiveCategory);
  if (posActiveBrand !== "all")
    list = list.filter((p) => p.brand_id === posActiveBrand);
  if (posSearchTerm) {
    list = list.filter(
      (p) =>
        p.name.toLowerCase().includes(posSearchTerm) ||
        (p.sku || "").toLowerCase().includes(posSearchTerm) ||
        (p.barcode || "").toLowerCase().includes(posSearchTerm),
    );
  }

  // Cap initial DOM size on large catalogs (low-end devices): render the
  // first 120 matches, expand on demand. Reset when filters change.
  const filterKey = `${posActiveCategory}|${posActiveBrand}|${posSearchTerm}`;
  if (filterKey !== posGridFilterKey) {
    posGridFilterKey = filterKey;
    posGridExpanded = false;
  }
  const GRID_CAP = 120;
  const capped = posGridExpanded ? list : list.slice(0, GRID_CAP);

  if (!list.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><div class="big-icon">🔍</div>No products found. Add products in Inventory.</div>`;
    return;
  }

  // Fetch batch data for expiry-aware products
  const batchProducts = STATE.products.filter(p => p.has_batches || p.expiry_date);
  const batchMap = {};
  if (batchProducts.length > 0) {
    supabase.from("stock_batches").select("product_id, batch_number, expiry_date, quantity").eq("business_id", STATE.business.id).gt("quantity", 0).then(({ data: batches }) => {
      (batches || []).forEach(b => {
        if (!batchMap[b.product_id]) batchMap[b.product_id] = [];
        batchMap[b.product_id].push(b);
      });
    });
  }

  grid.innerHTML = capped
    .map((p) => {
      const stock = stockFor(p.id);
      const low = stock <= Number(p.reorder_level || 0);
      const cartItem = STATE.cart.find((i) => i.productId === p.id);
      const qtyInCart = cartItem ? cartItem.qty : 0;
      const pb = batchMap[p.id] || [];
      const hasExpiry = p.expiry_date || pb.length > 0;
      let expiryBadge = "";
      if (p.expiry_date) {
        const days = Math.ceil((new Date(p.expiry_date) - new Date()) / (1000*60*60*24));
        if (days < 0) expiryBadge = `<span class="badge badge-red" style="font-size:9px;">EXPIRED</span>`;
        else if (days <= 7) expiryBadge = `<span class="badge badge-yellow" style="font-size:9px;">${days}d left</span>`;
      }
      return `
      <button class="product-card" data-id="${p.id}">
        ${qtyInCart > 0 ? `<span class="qty-badge">${qtyInCart}</span>` : ""}
        ${p.image_url ? `<div class="product-card-img"><img src="${escapeHtml(p.image_url)}" alt="" /></div>` : `<div class="product-emoji">${escapeHtml(categoryIcon(p.category_id))}</div>`}
        <div class="pname">${escapeHtml(p.name)}</div>
        ${p.sku ? `<div class="psku">SKU: ${escapeHtml(p.sku)}</div>` : ""}
        <div class="pprice">${fmtMoneyRaw(fromBase(p.selling_price, posSaleCurrency), posSaleCurrency)}</div>
        <div class="pstock ${low ? "low" : ""}">${stock} ${escapeHtml(p.unit || "pc")} ${hasExpiry ? expiryBadge : ""}</div>
      </button>`;
    })
    .join("") +
    (list.length > GRID_CAP && !posGridExpanded
      ? `<button class="btn btn-secondary" id="pos-grid-show-all" style="grid-column:1/-1;">Show all ${list.length} products</button>`
      : "");

  qsa(".product-card", grid).forEach((card) =>
    card.addEventListener("click", () => openQtyPicker(card.dataset.id)),
  );
  $("pos-grid-show-all")?.addEventListener("click", () => {
    posGridExpanded = true;
    renderProductGrid();
  });
}

function categoryIcon(categoryId) {
  const cat = STATE.categories.find((c) => c.id === categoryId);
  return cat?.icon || "🏷️";
}

// ---------------------------------------------------------------------
// CUSTOMER SEARCH / ADD
// ---------------------------------------------------------------------
function setupCustomerSearch() {
  const input = $("pos-customer-input");
  const dropdown = $("pos-customer-dropdown");
  const addBtn = $("pos-customer-add-btn");
  if (!input || !dropdown) return;

  let debounce;
  input.addEventListener("input", () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const q = input.value.toLowerCase().trim();
      if (q.length < 1) { dropdown.style.display = "none"; return; }
      const matches = STATE.customers.filter(
        (c) => c.name.toLowerCase().includes(q) || (c.phone || "").includes(q),
      ).slice(0, 8);
      if (!matches.length && q.length >= 2) {
        dropdown.innerHTML = `<div style="padding:10px 12px;color:var(--text-muted);font-size:13px;">No matches — click <b>+ New</b> to add</div>`;
        dropdown.style.display = "block";
        return;
      }
      if (!matches.length) { dropdown.style.display = "none"; return; }
      dropdown.innerHTML = matches.map((c) => `
        <div class="pos-customer-opt" data-id="${c.id}" style="padding:8px 12px;cursor:pointer;font-size:13px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;">
          <span>${escapeHtml(c.name)}</span>
          <span style="color:var(--text-muted);font-size:12px;">${escapeHtml(c.phone || "")}</span>
        </div>
      `).join("");
      dropdown.style.display = "block";
      qsa(".pos-customer-opt", dropdown).forEach((opt) =>
        opt.addEventListener("click", () => {
          STATE.cartCustomerId = opt.dataset.id;
          input.value = STATE.customers.find((c) => c.id === opt.dataset.id)?.name || "";
          dropdown.style.display = "none";
          repriceCartForCustomer();
          renderCart();
        }),
      );
    }, 200);
  });

  input.addEventListener("focus", () => { if (input.value.trim()) input.dispatchEvent(new Event("input")); });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#pos-customer-input") && !e.target.closest("#pos-customer-dropdown")) {
      dropdown.style.display = "none";
    }
  });

  // Add new customer inline
  addBtn?.addEventListener("click", () => openAddCustomerModal());
}

async function openAddCustomerModal() {
  openModal(`
    <div class="modal-title-row"><h3>👤 Add Customer</h3></div>
    <div class="field"><label>Full Name *</label><input id="ac-name" required placeholder="Customer name" /></div>
    <div class="field-row">
      <div class="field"><label>Phone</label><input id="ac-phone" type="tel" placeholder="+2567xxxxxxxx" /></div>
      <div class="field"><label>Email</label><input id="ac-email" type="email" placeholder="customer@email.com" /></div>
    </div>
    <div class="field-row">
      <div class="field"><label>TIN (for EFRIS B2B)</label><input id="ac-tin" placeholder="TIN number" /></div>
      <div class="field"><label>Credit Limit (${posSaleCurrency})</label><input type="number" step="${moneyStep(posSaleCurrency)}" id="ac-credit" value="0" /></div>
    </div>
    <div class="field"><label>Address</label><input id="ac-address" placeholder="Street, area, city" /></div>
    <div class="field"><label>Notes</label><input id="ac-notes" placeholder="Any notes about this customer" /></div>
    <div class="flex gap" style="margin-top:16px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="ac-save-btn">💾 Save Customer</button>
    </div>
  `, {
    onMount: () => {
      $("ac-save-btn").addEventListener("click", async () => {
        const name = $("ac-name").value.trim();
        if (!name) { toast("Name is required", "error"); return; }
        const tin = $("ac-tin").value.trim() || null;
        if (tin) {
          const tinErr = tinValidationError(tin);
          if (tinErr) { toast(tinErr, "error"); return; }
        }
        const { data, error } = await supabase.from("customers").insert({
          business_id: STATE.business.id,
          name,
          phone: $("ac-phone").value.trim() || null,
          email: $("ac-email").value.trim() || null,
          tin,
          credit_limit: parseFloat($("ac-credit").value) || 0,
          address: $("ac-address").value.trim() || null,
          notes: $("ac-notes").value.trim() || null,
        }).select().single();
        if (error) { toast("Failed: " + error.message, "error"); return; }
        STATE.customers.push(data);
        STATE.cartCustomerId = data.id;
        repriceCartForCustomer();
        const input = $("pos-customer-input");
        if (input) input.value = data.name;
        closeModal();
        toast("Customer added", "success");
        renderCart();
      });
    },
  });
}

// ---------------------------------------------------------------------
// COUPON INPUT
// ---------------------------------------------------------------------
function setupCouponInput() {
  const applyBtn = $("pos-coupon-apply-btn");
  const msgEl = $("pos-coupon-msg");
  if (!applyBtn) return;

  applyBtn.addEventListener("click", () => {
    const code = ($("pos-coupon-input")?.value || "").trim().toUpperCase();
    if (!code) { toast("Enter a coupon code", "error"); return; }
    const coupon = STATE.coupons.find(
      (c) => c.code.toUpperCase() === code && c.is_active,
    );
    if (!coupon) {
      STATE.cartCouponCode = null;
      STATE.cartCouponDiscount = 0;
      if (msgEl) { msgEl.textContent = "❌ Invalid coupon code"; msgEl.style.color = "var(--danger)"; }
      renderCart();
      return;
    }
    // Check expiry
    if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
      STATE.cartCouponCode = null;
      STATE.cartCouponDiscount = 0;
      if (msgEl) { msgEl.textContent = "❌ Coupon has expired"; msgEl.style.color = "var(--danger)"; }
      renderCart();
      return;
    }
    // Check max uses
    if (coupon.max_uses && (coupon.uses_count || 0) >= coupon.max_uses) {
      STATE.cartCouponCode = null;
      STATE.cartCouponDiscount = 0;
      if (msgEl) { msgEl.textContent = "❌ Coupon fully used"; msgEl.style.color = "var(--danger)"; }
      renderCart();
      return;
    }
    STATE.cartCouponCode = coupon.code;
    const discountText = coupon.discount_type === "percentage"
      ? `${coupon.discount_value}% off`
      : `${fmtMoneyRaw(coupon.discount_value, posSaleCurrency)} off`;
    if (msgEl) { msgEl.textContent = `✅ Applied: ${discountText}`; msgEl.style.color = "var(--brand)"; }
    renderCart();
  });

  // Remove coupon on clear
  const input = $("pos-coupon-input");
  input?.addEventListener("input", () => {
    if (!input.value.trim()) {
      STATE.cartCouponCode = null;
      STATE.cartCouponDiscount = 0;
      if (msgEl) msgEl.textContent = "";
      renderCart();
    }
  });
}

function addToCart(productId, qty = 1) {
  const product = STATE.products.find((p) => p.id === productId);
  if (!product) return;
  const stock = stockFor(productId);
  const existing = STATE.cart.find((i) => i.productId === productId);
  if (existing) {
    const newQty = existing.qty + qty;
    if (stock !== undefined && newQty > stock && stock > 0) {
      toast(`Only ${stock} ${product.unit || "pc"} left in stock`, "error");
      existing.qty = stock;
    } else {
      existing.qty = newQty;
    }
  } else {
    const addQty = stock !== undefined && qty > stock && stock > 0 ? stock : qty;
    STATE.cart.push({
      productId,
      name: product.name,
      imageUrl: product.image_url || null,
      qty: addQty,
      unitPriceBase: effectiveUnitPriceBase(product, STATE.customers.find((c) => c.id === STATE.cartCustomerId) || null),
      taxCode: product.tax_category_code || "VAT",
      discount: 0,
      batchNumber: null,
      expiryDate: product.expiry_date || null,
    });
  }
  renderCart();
  renderProductGrid();
}

function openQtyPicker(productId) {
  const product = STATE.products.find((p) => p.id === productId);
  if (!product) return;
  const stock = stockFor(productId);
  const existing = STATE.cart.find((i) => i.productId === productId);
  let currentQty = existing ? existing.qty : 1;
  const maxQty = stock !== undefined && stock > 0 ? stock : 999;
  const unitPrice = fromBase(effectiveUnitPriceBase(product, STATE.customers.find((c) => c.id === STATE.cartCustomerId) || null), posSaleCurrency);

  const overlay = document.createElement("div");
  overlay.className = "qty-picker-overlay";
  overlay.innerHTML = `
    <div class="qty-picker">
      <h3>${escapeHtml(product.name)}</h3>
      <div class="qp-price">${fmtMoneyRaw(unitPrice, posSaleCurrency)} each · ${stock ?? "∞"} in stock</div>
      <div class="qp-stepper">
        <button data-act="dec">−</button>
        <span class="qp-qty" id="qp-qty-display">${currentQty}</span>
        <button data-act="inc">+</button>
      </div>
      <div class="qp-actions">
        <button class="btn btn-secondary" data-act="cancel">Cancel</button>
        <button class="btn btn-primary" data-act="add">${existing ? "Update Cart" : "Add to Cart"}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const display = overlay.querySelector("#qp-qty-display");

  function updateDisplay() {
    display.textContent = currentQty;
  }

  overlay.querySelector("[data-act='inc']").addEventListener("click", () => {
    if (currentQty < maxQty) { currentQty++; updateDisplay(); }
    else toast(`Max stock: ${maxQty}`, "default", 2000);
  });
  overlay.querySelector("[data-act='dec']").addEventListener("click", () => {
    if (currentQty > 1) { currentQty--; updateDisplay(); }
  });
  overlay.querySelector("[data-act='cancel']").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  overlay.querySelector("[data-act='add']").addEventListener("click", () => {
    addToCart(productId, currentQty);
    overlay.remove();
  });
}

function renderCart() {
  const itemsEl = $("pos-cart-items");
  const summaryEl = $("pos-cart-summary");
  if (!itemsEl || !summaryEl) return;

  const { lines, subtotal, couponDiscount, manualDiscount, totalLineDiscount, totalDiscount, vatTotal, grandTotal, finalTotal, taxByCategory } = cartTotals();
  const subtotalBeforeLineDisc = lines.reduce((a, l) => a + (l.lineGross || 0), 0);

  if (!lines.length) {
    itemsEl.innerHTML = `<div class="empty-state"><div class="big-icon">🛒</div>Cart is empty — tap a product to add it.</div>`;
  } else {
    itemsEl.innerHTML = lines
      .map(
        (l, idx) => `
      <div class="cart-row" data-id="${l.productId}" data-idx="${idx}">
        <div class="cart-row-top">
          ${l.imageUrl ? `<img src="${escapeHtml(l.imageUrl)}" alt="" style="width:28px;height:28px;border-radius:4px;object-fit:cover;flex-shrink:0;margin-right:8px" />` : `<div style="width:28px;height:28px;border-radius:4px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;font-size:14px;flex-shrink:0;margin-right:8px">📦</div>`}
          <div class="info">
            <div class="name">${escapeHtml(l.name)}</div>
            <div class="unit">${fmtMoneyRaw(l.unitPrice, posSaleCurrency)} each${l.expiryDate ? ` · Exp: ${l.expiryDate}` : ""}${l.batchNumber ? ` · Batch: ${escapeHtml(l.batchNumber)}` : ""}</div>
          </div>
          <button class="cart-row-remove" data-action="remove" title="Remove item">✕</button>
        </div>
        <div class="cart-row-controls">
          <div class="cart-qty-group">
            <label>Qty</label>
            <div class="qty-stepper">
              <button data-action="dec" title="Decrease">−</button>
              <span class="qty-val" data-action="edit-qty" title="Tap to type">${l.qty}</span>
              <button data-action="inc" title="Increase">+</button>
            </div>
          </div>
          <div class="cart-tax-group">
            <label>Tax</label>
            <select data-action="tax" class="cart-tax-select">
              ${STATE.taxCategories.map(tc =>
                `<option value="${tc.code}" ${tc.code === l.taxCode ? "selected" : ""}>${escapeHtml(tc.code)} (${tc.rate}%)</option>`
              ).join("")}
            </select>
          </div>
          <div class="cart-price-group">
            <label>Price</label>
            <input type="number" min="0" step="${moneyStep(posSaleCurrency)}" data-action="price" class="cart-disc-input" value="${Math.round(Number(l.unitPrice) * 100) / 100}" title="Unit price (blank = list price)" />
          </div>
          <div class="cart-disc-group">
            <label>Disc</label>
            <input type="number" min="0" step="${moneyStep(posSaleCurrency)}" data-action="disc" class="cart-disc-input" value="${(l.lineDiscount || 0) > 0 ? l.lineDiscount : ""}" placeholder="0" />
          </div>
          <div class="cart-line-total">
            <label>Total</label>
            <div class="line-total">${fmtMoneyRaw(l.lineGross - (l.lineDiscount || 0), posSaleCurrency)}</div>
          </div>
        </div>
      </div>
    `,
      )
      .join("");

    qsa(".cart-row", itemsEl).forEach((row) => {
      const id = row.dataset.id;
      const idx = parseInt(row.dataset.idx);
      const item = STATE.cart[idx];
      if (!item) return;

      row.querySelector('[data-action="inc"]').addEventListener("click", () => {
        changeQty(id, 1);
      });
      row.querySelector('[data-action="dec"]').addEventListener("click", () => {
        changeQty(id, -1);
      });
      row.querySelector('[data-action="remove"]').addEventListener("click", () => {
        removeFromCart(id);
      });
      row.querySelector('[data-action="edit-qty"]').addEventListener("click", () => {
        const span = row.querySelector('[data-action="edit-qty"]');
        const input = document.createElement("input");
        input.type = "number";
        input.min = "1";
        input.className = "qty-input-inline";
        input.value = item.qty;
        span.replaceWith(input);
        input.focus();
        input.select();
        const finish = () => {
          const val = parseInt(input.value) || 1;
          item.qty = Math.max(1, val);
          renderCart();
          renderProductGrid();
        };
        input.addEventListener("blur", finish);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); finish(); }
          if (e.key === "Escape") { renderCart(); }
        });
      });
      // Tax change
      const taxSelect = row.querySelector('[data-action="tax"]');
      if (taxSelect) {
        taxSelect.addEventListener("change", () => {
          item.taxCode = taxSelect.value;
          renderCart();
        });
      }
      // Per-line discount
      const discInput = row.querySelector('[data-action="disc"]');
      if (discInput) {
        discInput.addEventListener("input", () => {
          item.discount = parseFloat(discInput.value) || 0;
          renderCart();
        });
      }
      // Per-line unit price override (change = blur/Enter, so typing
      // doesn't re-render mid-keystroke). Blank resets to list price.
      const priceInput = row.querySelector('[data-action="price"]');
      if (priceInput) {
        priceInput.addEventListener("change", () => {
          const raw = priceInput.value.trim();
          const product = STATE.products.find((p) => p.id === item.productId);
          const customer = STATE.customers.find((c) => c.id === STATE.cartCustomerId) || null;
          const oldBase = Number(item.unitPriceBase);
          if (!raw) {
            item.unitPriceBase = product ? effectiveUnitPriceBase(product, customer) : oldBase;
            toast("Price reset to list price", "default", 2000);
            renderCart();
            return;
          }
          const newPrice = parseFloat(raw);
          if (isNaN(newPrice) || newPrice < 0) {
            toast("Enter a valid price", "error");
            renderCart();
            return;
          }
          item.unitPriceBase = toBase(newPrice, posSaleCurrency);
          const cost = Number(product?.cost_price || 0);
          if (cost > 0 && item.unitPriceBase < cost) {
            toast(`Note: price is below cost (${fmtMoney(cost)})`, "default", 3500);
          }
          logAuditAction({
            action: "price_override",
            entityType: "cart_line",
            entityId: item.productId,
            entityName: item.name,
            oldValue: { unit_price_base: oldBase },
            newValue: { unit_price: newPrice, currency: posSaleCurrency, unit_price_base: item.unitPriceBase },
          });
          renderCart();
        });
      }
    });
  }

  const isQuote = posMode === "quotation";
  const defaultExpiry = new Date(Date.now() + 7 * 86400000)
    .toISOString()
    .slice(0, 10);

  summaryEl.innerHTML = `
    <div class="field" style="margin-bottom:8px;">
      <label>Extra Discount (${posSaleCurrency})</label>
      <input type="number" min="0" step="${moneyStep(posSaleCurrency)}" id="pos-discount-input" value="${posDiscountInput || ""}" placeholder="0.00" />
    </div>
    ${
      isQuote
        ? `
    <div class="field" style="margin-bottom:8px;">
      <label>Valid Until</label>
      <input type="date" id="pos-quote-expiry" value="${defaultExpiry}" />
    </div>`
        : ""
    }
    <div class="summary-row"><span>Subtotal</span><span>${fmtMoneyRaw(subtotalBeforeLineDisc, posSaleCurrency)}</span></div>
    ${totalLineDiscount > 0 ? `<div class="summary-row" style="color:var(--success);"><span>Item Discounts</span><span>− ${fmtMoneyRaw(totalLineDiscount, posSaleCurrency)}</span></div>` : ""}
    <div class="summary-row"><span>After Discounts</span><span>${fmtMoneyRaw(subtotal, posSaleCurrency)}</span></div>
    ${couponDiscount > 0 ? `<div class="summary-row" style="color:var(--brand);"><span>🎟️ Coupon (${escapeHtml(STATE.cartCouponCode)})</span><span>− ${fmtMoneyRaw(couponDiscount, posSaleCurrency)}</span></div>` : ""}
    ${manualDiscount > 0 ? `<div class="summary-row"><span>Extra Discount</span><span>− ${fmtMoneyRaw(manualDiscount, posSaleCurrency)}</span></div>` : ""}
    <div class="summary-row tax-toggle-row">
      <span>Tax</span>
      <label class="tax-toggle">
        <input type="checkbox" id="pos-tax-toggle" ${posTaxEnabled ? "checked" : ""} />
        <span class="tax-toggle-slider"></span>
      </label>
    </div>
    ${posTaxEnabled
      ? Object.keys(taxByCategory).length > 0
        ? Object.entries(taxByCategory).map(([cat, amt]) => {
            const tc = STATE.taxCategories.find(t => t.code === cat);
            const label = tc ? `${tc.code} (${tc.rate}%)` : cat;
            return `<div class="summary-row tax-detail"><span class="tax-label">${escapeHtml(label)}</span><span>${fmtMoneyRaw(amt, posSaleCurrency)}</span></div>`;
          }).join("")
        : `<div class="summary-row tax-detail"><span class="tax-label">No tax applied</span><span>${fmtMoneyRaw(0, posSaleCurrency)}</span></div>`
      : ""
    }
    ${posDeliveryCost > 0 ? `<div class="summary-row"><span>🚚 Delivery</span><span>+ ${fmtMoneyRaw(posDeliveryCost, posSaleCurrency)}</span></div>` : ""}
    <div class="summary-row total"><span>Total to Pay</span><span style="font-size:18px;">${fmtMoneyRaw(finalTotal, posSaleCurrency)}</span></div>
    <button class="btn btn-primary btn-block" id="pos-checkout-btn" style="margin-top:10px;font-size:15px;padding:14px;" ${!lines.length ? "disabled" : ""}>
      ${isQuote ? `📄 Save Quotation` : `💳 Pay ${fmtMoneyRaw(finalTotal, posSaleCurrency)}`}
    </button>
    ${!isQuote ? `<button class="btn btn-secondary btn-block" id="pos-hold-btn" style="margin-top:8px;" ${!lines.length ? "disabled" : ""}>Hold Sale</button>` : ""}
  `;

  const discountInputEl = $("pos-discount-input");
  discountInputEl.addEventListener("input", (e) => {
    posDiscountInput = parseFloat(e.target.value) || 0;
    renderCart();
  });
  if (document.activeElement !== discountInputEl) {
    /* no-op */
  }

  const taxToggle = $("pos-tax-toggle");
  if (taxToggle) {
    taxToggle.addEventListener("change", () => {
      posTaxEnabled = taxToggle.checked;
      renderCart();
    });
  }

  const checkoutBtn = $("pos-checkout-btn");
  if (checkoutBtn)
    checkoutBtn.addEventListener("click", () => {
      isQuote ? saveQuotation() : openCheckoutModal();
    });
  const holdBtn = $("pos-hold-btn");
  if (holdBtn)
    holdBtn.addEventListener("click", () => holdCurrentSale());
}

function changeQty(productId, delta) {
  const item = STATE.cart.find((i) => i.productId === productId);
  if (!item) return;
  const stock = stockFor(productId);
  item.qty += delta;
  if (item.qty <= 0) {
    STATE.cart = STATE.cart.filter((i) => i.productId !== productId);
  } else if (stock !== undefined && item.qty > stock && stock > 0) {
    item.qty = stock;
    toast(`Max stock: ${stock}`, "default", 2000);
  }
  renderCart();
  renderProductGrid();
}

function removeFromCart(productId) {
  STATE.cart = STATE.cart.filter((i) => i.productId !== productId);
  renderCart();
  renderProductGrid();
}

// ---------------------------------------------------------------------
// CHECKOUT / PAYMENT MODAL
// ---------------------------------------------------------------------
function openCheckoutModal() {
  const { finalTotal } = cartTotals();
  const paymentRows = [{ id: uid(), method: "cash", amount: finalTotal }];
  const customer = STATE.customers.find((c) => c.id === STATE.cartCustomerId);
  const branch = STATE.branches.find((b) => b.id === posBranchId);

  const renderRows = () =>
    paymentRows
      .map(
        (r) => `
    <div class="field-row" data-payrow="${r.id}" style="align-items:end; margin-bottom:6px;">
      <div class="field" style="margin-bottom:0;">
        <label>Method</label>
        <select data-field="method">
          <option value="cash" ${r.method === "cash" ? "selected" : ""}>💵 Cash</option>
          <option value="mobile_money" ${r.method === "mobile_money" ? "selected" : ""}>📱 Mobile Money</option>
          <option value="bank" ${r.method === "bank" ? "selected" : ""}>🏦 Bank Transfer</option>
          <option value="card" ${r.method === "card" ? "selected" : ""}>💳 Card</option>
          <option value="credit" ${r.method === "credit" ? "selected" : ""}>📝 Credit (on account)</option>
        </select>
      </div>
      <div class="field" style="margin-bottom:0;">
        <label>Amount (${posSaleCurrency})</label>
        <input type="number" step="${moneyStep(posSaleCurrency)}" data-field="amount" value="${r.amount}" />
      </div>
    </div>
  `,
      )
      .join("");

  openModal(
    `
    <div class="modal-title-row"><h3>🧾 Complete Order</h3></div>
    <div class="summary-row total" style="margin-bottom:14px;"><span>Amount Due</span><span>${fmtMoneyRaw(finalTotal, posSaleCurrency)}</span></div>

    <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:14px;padding:12px;background:var(--surface-2);border-radius:var(--radius-sm);">
      <div style="display:flex;justify-content:space-between;font-size:13px;">
        <span style="color:var(--text-muted);">Customer</span>
        <span style="font-weight:600;">${customer ? escapeHtml(customer.name) : "Walk-in"}</span>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:13px;">
        <span style="color:var(--text-muted);">Store</span>
        <span style="font-weight:600;">${branch ? escapeHtml(branch.name) : "—"}</span>
      </div>
      ${posContactPhone ? `<div style="display:flex;justify-content:space-between;font-size:13px;"><span style="color:var(--text-muted);">Phone</span><span>${escapeHtml(posContactPhone)}</span></div>` : ""}
      ${posDelivery ? `
        <div style="border-top:1px dashed var(--border);padding-top:8px;margin-top:4px;">
          <div style="font-size:13px;font-weight:600;margin-bottom:4px;">🚚 Delivery</div>
          <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(posDeliveryAddress || "No address")}${posDeliveryLocation ? " — " + escapeHtml(posDeliveryLocation) : ""}</div>
          ${posDeliveryCost > 0 ? `<div style="font-size:12px;color:var(--brand);margin-top:4px;">Fee: +${fmtMoneyRaw(posDeliveryCost, posSaleCurrency)}</div>` : ""}
        </div>
      ` : ""}
    </div>

    ${STATE.business?.loyalty_enabled && customer ? `
    <div style="margin-bottom:14px;padding:12px;background:var(--surface-2);border-radius:var(--radius-sm);">
      <div style="display:flex;justify-content:space-between;font-size:13px;">
        <span style="color:var(--text-muted);">⭐ Loyalty points</span>
        <span style="font-weight:600;">${Number(customer.loyalty_points || 0)} pts = ${fmtMoneyRaw(Number(customer.loyalty_points || 0) * Number(STATE.business.loyalty_redeem_value || 10), STATE.business.base_currency || posSaleCurrency)}</span>
      </div>
      <div class="field-row" style="align-items:end;margin-top:6px;">
        <div class="field"><label>Use points</label><input id="redeem-points" type="number" min="0" step="1" placeholder="0" ${navigator.onLine ? "" : "disabled"} /></div>
        <button class="btn btn-secondary btn-sm" id="redeem-apply" type="button" ${navigator.onLine ? "" : "disabled"}>Apply</button>
        <span class="text-muted" id="redeem-value-note" style="font-size:12px;">${navigator.onLine ? "" : "Needs connection"}</span>
      </div>
    </div>` : ""}

    <div style="margin-bottom:14px;">
      <div style="font-size:13px;font-weight:600;margin-bottom:8px;">Payment Method</div>
      <div id="pay-rows">${renderRows()}</div>
      <button class="btn btn-secondary btn-sm" id="add-pay-row" type="button" style="margin-top:8px;">+ Split Payment</button>
      <div class="summary-row" id="pay-balance-row" style="margin-top:8px;"></div>
    </div>

    <div class="flex gap" style="margin-top:16px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="confirm-checkout-btn">✓ Confirm &amp; Create Order</button>
    </div>
  `,
    {
      onMount: (modalRoot) => {
        const updateBalance = () => {
          const rows = qsa("[data-payrow]", modalRoot);
          let paid = 0;
          rows.forEach((r) => {
            paid +=
              parseFloat(r.querySelector('[data-field="amount"]').value) || 0;
          });
          paid += posRedeemValue || 0;
          const balance =
            Math.round((finalTotal - paid + Number.EPSILON) * 100) / 100;
          $("pay-balance-row").innerHTML =
            `<span>${balance > 0 ? "Balance Due" : "Change"}</span><span style="color:${balance > 0 ? "var(--danger)" : "var(--brand)"};font-weight:700;">${fmtMoneyRaw(Math.abs(balance), posSaleCurrency)}</span>`;
        };
        updateBalance();

        modalRoot.addEventListener("input", updateBalance);

        $("add-pay-row").addEventListener("click", () => {
          paymentRows.push({ id: uid(), method: "cash", amount: 0 });
          $("pay-rows").innerHTML = renderRows();
          updateBalance();
        });

        $("redeem-apply")?.addEventListener("click", () => {
          const pts = parseInt($("redeem-points")?.value || "0", 10) || 0;
          const redeemValue = Number(STATE.business?.loyalty_redeem_value || 10);
          const rate = STATE.rates[posSaleCurrency] ?? 1;
          if (pts < 0) return;
          if (pts > Number(customer?.loyalty_points || 0)) { toast("Customer does not have enough points", "error"); return; }
          const valueSale = Math.round(((pts * redeemValue) / rate) * 100) / 100;
          if (valueSale > finalTotal) { toast("Points value exceeds the amount due", "error"); return; }
          posRedeemPoints = pts;
          posRedeemValue = valueSale;
          posRedeemClientId = pts > 0 ? (posRedeemClientId || crypto.randomUUID()) : null;
          const note = $("redeem-value-note");
          if (note) note.textContent = pts > 0 ? `−${fmtMoneyRaw(valueSale, posSaleCurrency)} from ${pts} pts` : "";
          updateBalance();
        });

        $("confirm-checkout-btn").addEventListener("click", async () => {
          const rows = qsa("[data-payrow]", modalRoot);
          const payments = rows
            .map((r) => ({
              method: r.querySelector('[data-field="method"]').value,
              amount:
                parseFloat(r.querySelector('[data-field="amount"]').value) || 0,
            }))
            .filter((p) => p.amount > 0);

          if (!payments.length) {
            toast("Enter at least one payment amount", "error");
            return;
          }

          if (posRedeemPoints > 0 && posRedeemValue > 0) {
            payments.push({ method: "loyalty_points", amount: posRedeemValue, clientRef: posRedeemClientId });
          }

          const cartCustomer = STATE.customers.find((c) => c.id === STATE.cartCustomerId);
          if (cartCustomer?.tin && !isValidUgandaTin(cartCustomer.tin)) {
            toast(`"${cartCustomer.name}" has an invalid TIN (${cartCustomer.tin}). B2B/B2G invoices require a valid Uganda TIN — fix it in Customers.`, "error", 6000);
            return;
          }

          $("confirm-checkout-btn").disabled = true;
          $("confirm-checkout-btn").textContent = "Creating Order…";
          try {
            const sale = await finalizeSale(payments);
            closeModal();
            STATE.cart = [];
            posDiscountInput = 0;
            posRedeemPoints = 0;
            posRedeemValue = 0;
            posRedeemClientId = null;
            posDelivery = false;
            posDeliveryAddress = "";
            posDeliveryLocation = "";
            posDeliveryCost = 0;
            posContactPhone = "";
            posContactEmail = "";
            STATE.cartCouponCode = null;
            STATE.cartCouponDiscount = 0;
            renderCart();
            renderProductGrid();
            showOrderSuccess(sale);
          } catch (err) {
            console.error(err);
            toast("Could not complete sale: " + err.message, "error", 5000);
            $("confirm-checkout-btn").disabled = false;
            $("confirm-checkout-btn").textContent = "✓ Confirm & Create Order";
          }
        });
      },
    },
  );
}


// ---------------------------------------------------------------------
// Price-group repricing, cash shifts, held drafts (v29)
// ---------------------------------------------------------------------
function repriceCartForCustomer() {
  const customer = STATE.customers.find((c) => c.id === STATE.cartCustomerId) || null;
  for (const item of STATE.cart) {
    const product = STATE.products.find((p) => p.id === item.productId);
    if (product) item.unitPriceBase = effectiveUnitPriceBase(product, customer);
  }
}

async function holdCurrentSale() {
  if (!STATE.cart.length) return;
  const { lines, subtotal, totalDiscount, vatTotal, finalTotal } = cartTotals();
  const exchangeRate = STATE.rates[posSaleCurrency] ?? 1;
  try {
    const { data: saleNumberData } = await supabase.rpc("next_sale_number");
    const saleNumber = saleNumberData || `HOLD-${Date.now()}`;
    const { data: held, error } = await supabase
      .from("sales")
      .insert({
        business_id: STATE.business.id,
        branch_id: posBranchId || STATE.branch?.id,
        sale_number: saleNumber,
        customer_id: STATE.cartCustomerId || null,
        agent_id: posAgentId || null,
        shift_id: STATE.openShift?.id || null,
        cashier_id: STATE.appUser.id,
        currency_code: posSaleCurrency,
        exchange_rate: exchangeRate,
        subtotal,
        discount_total: totalDiscount,
        vat_total: vatTotal,
        grand_total: finalTotal,
        grand_total_base: toBase(finalTotal, posSaleCurrency),
        status: "held",
        payment_status: "unpaid",
        sale_type: "retail",
        delivery: posDelivery,
        delivery_address: posDelivery ? posDeliveryAddress : null,
        delivery_location: posDelivery ? posDeliveryLocation : null,
        contact_phone: posContactPhone || null,
        contact_email: posContactEmail || null,
        notes: "Held draft",
      })
      .select()
      .single();
    if (error) throw error;
    const { error: itemsErr } = await supabase.from("sale_items").insert(
      lines.map((l) => ({
        sale_id: held.id,
        product_id: l.productId,
        product_name: l.name,
        quantity: l.qty,
        unit_price: l.unitPrice,
        cost_price: Number(STATE.products.find((p) => p.id === l.productId)?.cost_price || 0),
        discount: Math.round((l.lineGross - l.netLine + Number.EPSILON) * 100) / 100,
        tax_category_code: l.taxCode,
        vat_rate: l.vatRate,
        vat_amount: l.vatAmount,
        line_total: l.netLine,
      })),
    );
    if (itemsErr) throw itemsErr;
    STATE.cart = [];
    STATE.cartCouponCode = null;
    STATE.cartCouponDiscount = 0;
    posDiscountInput = 0;
    posRedeemPoints = 0;
    renderCart();
    renderProductGrid();
    logAuditAction({ action: "hold", entityType: "sale", entityId: held.id, entityName: saleNumber, newValue: { grand_total: finalTotal } });
    toast("Sale held — find it under Drafts to resume.", "success");
  } catch (e) {
    toast("Could not hold sale: " + (e.message || e), "error");
  }
}

async function loadHeldSaleIntoCart(sale) {
  const { data: items, error } = await supabase
    .from("sale_items")
    .select("*")
    .eq("sale_id", sale.id);
  if (error) throw error;
  const fx = Number(sale.exchange_rate || 1);
  STATE.cart = (items || []).map((it) => ({
    productId: it.product_id,
    name: it.product_name,
    imageUrl: null,
    qty: Number(it.quantity),
    unitPriceBase: Math.round(Number(it.unit_price) * fx * 100) / 100,
    taxCode: it.tax_category_code || "VAT",
    discount: Number(it.discount || 0),
    batchNumber: null,
    expiryDate: null,
  }));
  STATE.cartCustomerId = sale.customer_id || null;
  STATE.cartCouponCode = null;
  STATE.cartCouponDiscount = 0;
  posDiscountInput = 0;
  posRedeemPoints = 0;
  posAgentId = sale.agent_id || null;
  if (sale.branch_id) posBranchId = sale.branch_id;
  if (sale.currency_code && STATE.rates[sale.currency_code] != null) posSaleCurrency = sale.currency_code;
  posDelivery = !!sale.delivery;
  posDeliveryAddress = sale.delivery_address || "";
  posDeliveryLocation = sale.delivery_location || "";
  posContactPhone = sale.contact_phone || "";
  posContactEmail = sale.contact_email || "";
  // The draft is consumed by resuming: delete the held row (items cascade).
  // Checking out creates a fresh completed sale, which deducts stock then.
  await supabase.from("sales").delete().eq("id", sale.id);
  repriceCartForCustomer();
}

async function maybeResumeHeldSale() {
  const id = sessionStorage.getItem("ugpos_resume_held");
  if (!id) return;
  sessionStorage.removeItem("ugpos_resume_held");
  try {
    const { data: sale } = await supabase.from("sales").select("*").eq("id", id).maybeSingle();
    if (sale && sale.status === "held") {
      await loadHeldSaleIntoCart(sale);
      toast("Draft resumed into the cart.", "success");
    }
  } catch (e) {
    console.warn("Resume held sale failed:", e);
  }
}

async function openHeldDraftsModal() {
  openModal(`<div class="modal-title-row"><h3>🗂️ Held Drafts</h3></div><div class="empty-state">Loading…</div>`, { large: true });
  const { data, error } = await supabase
    .from("sales")
    .select("*, customers(name)")
    .eq("business_id", STATE.business.id)
    .eq("status", "held")
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) { toast("Could not load drafts: " + error.message, "error"); return; }
  const drafts = data || [];
  const body = document.querySelector(".modal .modal-body") || document.querySelector(".modal");
  const host = body || document;
  host.innerHTML = `
    <div class="modal-title-row"><h3>🗂️ Held Drafts (${drafts.length})</h3></div>
    ${drafts.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Draft</th><th>Date</th><th>Customer</th><th>Total</th><th></th></tr></thead>
      <tbody>${drafts.map((d) => `<tr>
        <td><b>${escapeHtml(d.sale_number)}</b></td>
        <td>${fmtDate(d.created_at)}</td>
        <td>${escapeHtml(d.customers?.name || "Walk-in")}</td>
        <td>${fmtMoney(d.grand_total_base || d.grand_total || 0)}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-primary btn-sm" data-resume="${d.id}">Resume</button>
          <button class="btn btn-ghost btn-sm" data-delete-draft="${d.id}">Delete</button>
        </td></tr>`).join("")}</tbody></table></div>`
      : `<div class="empty-state">No held drafts. Use “Hold Sale” at the till to park a cart here.</div>`}
    <button class="btn btn-secondary btn-block" data-close-modal style="margin-top:12px;">Close</button>`;
  host.querySelectorAll("[data-resume]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const sale = drafts.find((d) => d.id === btn.dataset.resume);
      if (!sale) return;
      closeModal();
      try {
        await loadHeldSaleIntoCart(sale);
        if (posRoot) renderPOS(posRoot);
        toast("Draft resumed into the cart.", "success");
      } catch (e) {
        toast("Could not resume draft: " + (e.message || e), "error");
      }
    }),
  );
  host.querySelectorAll("[data-delete-draft]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this held draft?")) return;
      const { error: delErr } = await supabase.from("sales").delete().eq("id", btn.dataset.deleteDraft);
      if (delErr) { toast("Delete failed: " + delErr.message, "error"); return; }
      closeModal();
      openHeldDraftsModal();
    }),
  );
}

function openShiftModal() {
  openModal(`
    <div class="modal-title-row"><h3>🔐 Open Cash Shift</h3></div>
    <div class="field"><label>Opening Float (cash in drawer)</label><input id="shift-opening" type="number" min="0" step="${moneyStep(posSaleCurrency)}" value="0" /></div>
    <p class="help-text">Cash sales on this shift are tracked against your opening float. Close the shift at the end of the day and count the drawer.</p>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="shift-open-save">Open Shift</button>
    </div>`, { onMount: () => {
    $("shift-open-save").addEventListener("click", async () => {
      const amount = parseFloat($("shift-opening").value) || 0;
      const { data, error } = await supabase.rpc("open_cash_shift", {
        p_opening_float: amount,
        p_branch_id: posBranchId || STATE.branch?.id || null,
      });
      if (error) { toast("Could not open shift: " + error.message, "error"); return; }
      await refreshOpenShift();
      closeModal();
      toast("Shift opened.", "success");
      if (posRoot) renderPOS(posRoot);
    });
  }});
}

function closeShiftModal() {
  if (!STATE.openShift) return;
  openModal(`
    <div class="modal-title-row"><h3>🔐 Close Cash Shift</h3></div>
    <div class="field"><label>Opening Float</label><input value="${fmtMoney(STATE.openShift.opening_float || 0)}" disabled /></div>
    <div class="field"><label>Counted Cash in Drawer *</label><input id="shift-counted" type="number" min="0" step="${moneyStep(posSaleCurrency)}" placeholder="0.00" /></div>
    <div class="field"><label>Notes</label><textarea id="shift-notes" rows="2" placeholder="Variance explanation (optional)"></textarea></div>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="shift-close-save">Close Shift</button>
    </div>`, { onMount: () => {
    $("shift-close-save").addEventListener("click", async () => {
      const counted = parseFloat($("shift-counted").value);
      if (isNaN(counted)) { toast("Enter the counted cash amount", "error"); return; }
      const { data, error } = await supabase.rpc("close_cash_shift", {
        p_shift_id: STATE.openShift.id,
        p_counted_cash: counted,
        p_notes: $("shift-notes").value.trim() || null,
      });
      if (error) { toast("Could not close shift: " + error.message, "error"); return; }
      await refreshOpenShift();
      closeModal();
      const variance = Number(data?.variance || 0);
      toast(`Shift closed — expected ${fmtMoney(data?.expected_cash || 0)}, variance ${fmtMoney(variance)}`, variance === 0 ? "success" : "default", 7000);
      logAuditAction({ action: "shift_close", entityType: "cash_shift", entityId: data?.shift_id || null, entityName: "Cash shift", newValue: data });
      if (posRoot) renderPOS(posRoot);
    });
  }});
}

// ---------------------------------------------------------------------
// AI ASSISTANT (POS) — reuses the deployed ai-notifications function:
//   summarize        -> today's-shop digest (sales, drafts, low stock)
//   smart_priority   -> restock priorities for low-stock products
//   generate_template-> customer thank-you / receipt message from cart
// Plan-gated by the ai_assistant feature (server enforces as well).
// ---------------------------------------------------------------------
function aiPlanAllowed() {
  return STATE.isSuperadmin || hasFeature("ai_assistant");
}

async function invokePosAI(body) {
  const { error, data } = await supabase.functions.invoke("ai-notifications", { body });
  if (error) {
    let upgradeNeeded = false;
    try { upgradeNeeded = !!(await error.context?.json())?.upgrade; } catch {}
    throw new Error(upgradeNeeded ? "upgrade" : error.message || String(error));
  }
  return data || {};
}

function aiErrorMessage(e) {
  if (e.message === "upgrade") return "AI assistant is not included in your plan — upgrade to a plan with AI to use the POS assistant.";
  if (/not configured|AI_API_KEY/i.test(e.message || "")) return "AI is not configured on the server yet (AI_API_KEY secret) — showing rule-based results where available.";
  return "AI request failed: " + (e.message || e);
}

async function posAiContext() {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const [{ data: todaySales }, { count: heldCount }] = await Promise.all([
    supabase
      .from("sales")
      .select("grand_total_base, payment_status, status")
      .eq("business_id", STATE.business.id)
      .gte("created_at", startOfDay.toISOString())
      .neq("status", "voided")
      .neq("status", "held")
      .limit(2000),
    supabase
      .from("sales")
      .select("id", { count: "exact", head: true })
      .eq("business_id", STATE.business.id)
      .eq("status", "held"),
  ]);
  const rows = todaySales || [];
  const total = rows.reduce((a, s) => a + Number(s.grand_total_base || 0), 0);
  const credit = rows.filter((s) => s.payment_status === "credit" || s.payment_status === "partial").length;
  const low = lowStockProducts();
  return { count: rows.length, total, credit, low, heldCount: heldCount || 0 };
}

async function openPosAssistantModal() {
  if (!aiPlanAllowed()) {
    toast("AI assistant is available on plans with AI (Pro). Upgrade from Billing to use it.", "default", 5000);
    return;
  }
  const ctx = await posAiContext();
  const lowList = ctx.low.slice(0, 20);
  const cartSummary = STATE.cart.length
    ? STATE.cart.map((i) => `${i.qty}x ${i.name}`).join(", ")
    : "empty cart";

  openModal(`
    <div class="modal-title-row"><h3>✨ AI Assistant</h3></div>
    <p class="help-text" style="margin-bottom:10px;">Context: ${ctx.count} sale(s) today (${fmtMoney(ctx.total)}), ${ctx.heldCount} held draft(s), ${ctx.low.length} product(s) at/below reorder level, cart: ${escapeHtml(cartSummary)}.</p>
    <div class="notif-filters" id="pos-ai-actions" style="margin-bottom:10px;">
      <button class="chip active" data-ai-act="summary">📊 Summarize today</button>
      <button class="chip" data-ai-act="restock">📦 Restock priorities</button>
      <button class="chip" data-ai-act="message">✉️ Customer message</button>
    </div>
    <div class="card" id="pos-ai-out" style="margin:0;min-height:110px;white-space:pre-wrap;">Choose an action above.</div>
    <button class="btn btn-secondary btn-block" data-close-modal style="margin-top:12px;">Close</button>
  `, { large: true, onMount: () => {
    const out = () => $("pos-ai-out");
    const run = async (act) => {
      const el = out();
      el.textContent = "Thinking…";
      try {
        if (act === "summary") {
          const notifs = [
            { type: "sales", title: `${ctx.count} sales today`, body: `Total ${fmtMoney(ctx.total)}; ${ctx.credit} credit/partial` },
            { type: "drafts", title: `${ctx.heldCount} held drafts`, body: "Carts parked at the till" },
            ...lowList.map((p) => ({ type: "stock", title: `Low stock: ${p.name}`, body: `${stockFor(p.id)} left (reorder at ${p.reorder_level ?? 0})` })),
          ];
          const data = await invokePosAI({ action: "summarize", notifications: notifs, period: "today" });
          el.textContent = (data.summary || "No summary available.") + `\n\n— ${data.source || "ai"}`;
        } else if (act === "restock") {
          if (!lowList.length) { el.textContent = "Nothing is at or below its reorder level right now. 👍"; return; }
          const data = await invokePosAI({
            action: "smart_priority",
            notifications: lowList.map((p) => ({ id: p.id, type: "stock", title: `Low stock: ${p.name}`, body: `${stockFor(p.id)} left, reorder at ${p.reorder_level ?? 0}` })),
          });
          const rank = { high: 0, medium: 1, low: 2 };
          const items = (data.priorities || []).slice().sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3));
          const nameOf = (id) => lowList.find((p) => p.id === id)?.name || id;
          el.innerHTML = items.length
            ? items.map((x) => `<div class="summary-row"><span><span class="badge ${x.priority === "high" ? "badge-red" : x.priority === "medium" ? "badge-yellow" : "badge-gray"}">${escapeHtml(x.priority || "low")}</span> ${escapeHtml(nameOf(x.id))}</span><span>${stockFor(x.id)} left</span></div>`).join("")
              + `<div class="help-text" style="margin-top:6px;">Source: ${escapeHtml(data.source || "ai")}</div>`
            : "No priorities returned.";
        } else if (act === "message") {
          const customer = STATE.customers.find((c) => c.id === STATE.cartCustomerId);
          const description = `Short SMS thank-you message for a customer after a purchase${customer ? ` (customer: ${customer.name})` : ""}. Items: ${cartSummary}. Total: ${fmtMoney(cartTotals().finalTotal, posSaleCurrency)}. Include a place for the business name.`;
          const data = await invokePosAI({ action: "generate_template", description, channel: "sms", name: "POS thank-you" });
          el.innerHTML = `<div style="font-weight:700;margin-bottom:6px;">${escapeHtml(data.subject || "Thank-you message")}</div>
            <div style="white-space:pre-wrap;margin-bottom:10px;">${escapeHtml(data.body_template || "")}</div>
            <button class="btn btn-secondary btn-sm" id="pos-ai-copy">📋 Copy message</button>
            <div class="help-text">Source: ${escapeHtml(data.source || "ai")}</div>`;
          $("pos-ai-copy")?.addEventListener("click", () => {
            navigator.clipboard?.writeText(data.body_template || "");
            toast("Message copied", "success");
          });
        }
      } catch (e) {
        el.textContent = aiErrorMessage(e);
        console.warn("POS AI action failed:", e);
      }
    };
    document.querySelectorAll("#pos-ai-actions .chip").forEach((chip) =>
      chip.addEventListener("click", () => {
        document.querySelectorAll("#pos-ai-actions .chip").forEach((c) => c.classList.toggle("active", c === chip));
        run(chip.dataset.aiAct);
      }),
    );
    run("summary");
  }});
}

async function finalizeSale(payments) {
  const { lines, subtotal, totalDiscount, vatTotal, grandTotal, finalTotal } = cartTotals();
  const exchangeRate = STATE.rates[posSaleCurrency] ?? 1;
  const finalTotalBase = toBase(finalTotal, posSaleCurrency);
  const totalPaid = payments.reduce((a, p) => a + p.amount, 0);
  const paymentStatus = payments.some((p) => p.method === "credit")
    ? totalPaid >= finalTotal
      ? "paid"
      : "credit"
    : totalPaid >= finalTotal
      ? "paid"
      : "partial";

  // Loyalty redemption (v27): debit points atomically before submitting
  // the sale. Idempotent per checkout attempt via clientRef — a retry of
  // this same checkout does not double-debit. Online only.
  const bizLoyalty = STATE.business || {};
  const pointsTender = payments.find((p) => p.method === "loyalty_points");
  let loyaltyRedeemed = 0;
  if (pointsTender && bizLoyalty.loyalty_enabled && STATE.cartCustomerId) {
    if (!navigator.onLine) throw new Error("Loyalty redemption needs a connection — remove the points or reconnect.");
    const redeemValue = Number(bizLoyalty.loyalty_redeem_value || 10);
    const pts = Math.round((Number(pointsTender.amount) * exchangeRate) / redeemValue);
    if (pts > 0) {
      const { data: newBalance, error: redeemErr } = await supabase.rpc("redeem_loyalty_points", {
        p_customer_id: STATE.cartCustomerId,
        p_points: pts,
        p_client_sale_id: pointsTender.clientRef || null,
      });
      if (redeemErr) throw redeemErr;
      loyaltyRedeemed = pts;
      const cust = STATE.customers.find((c) => c.id === STATE.cartCustomerId);
      if (cust && newBalance != null) cust.loyalty_points = Number(newBalance);
    }
  }

  const items = lines.map((l) => ({
    product_id: l.productId,
    product_name: l.name,
    quantity: l.qty,
    unit_price: l.unitPrice,
    // Snapshot cost at sale time for historical COGS (v18); the DB
    // trigger backfills this if a client doesn't send it.
    cost_price: Number(STATE.products.find((p) => p.id === l.productId)?.cost_price || 0),
    discount:
      Math.round((l.lineGross - l.netLine + Number.EPSILON) * 100) / 100,
    tax_category_code: l.taxCode,
    vat_rate: l.vatRate,
    vat_amount: l.vatAmount,
    line_total: l.netLine,
  }));

  const orderNotes = [];
  if (posDelivery) orderNotes.push(`DELIVERY: ${posDeliveryAddress}${posDeliveryLocation ? " — " + posDeliveryLocation : ""}`);
  if (posContactPhone) orderNotes.push(`Phone: ${posContactPhone}`);
  if (posContactEmail) orderNotes.push(`Email: ${posContactEmail}`);
  if (posDeliveryCost > 0) orderNotes.push(`Delivery fee: ${posDeliveryCost}`);

  const payload = {
    currency_code: posSaleCurrency,
    exchange_rate: exchangeRate,
    subtotal,
    discount_total: totalDiscount,
    coupon_code: STATE.cartCouponCode || null,
    vat_total: vatTotal,
    delivery_cost: posDeliveryCost,
    grand_total: grandTotal,
    final_total: finalTotal,
    grand_total_base: toBase(grandTotal, posSaleCurrency),
    final_total_base: finalTotalBase,
    customer_id: STATE.cartCustomerId || null,
    agent_id: posAgentId || null,
    shift_id: STATE.openShift?.id || null,
    branch_id: posBranchId || STATE.branch?.id,
    payment_status: paymentStatus,
    delivery: posDelivery,
    delivery_address: posDelivery ? posDeliveryAddress : null,
    delivery_location: posDelivery ? posDeliveryLocation : null,
    contact_phone: posContactPhone || null,
    contact_email: posContactEmail || null,
    notes: orderNotes.join(" | ") || null,
    client_sale_id: crypto.randomUUID(),
    loyalty_redeemed: loyaltyRedeemed,
    items,
    payments: payments.map((p) => ({
      method: p.method,
      currency_code: posSaleCurrency,
      amount: p.amount,
      amount_base: toBase(p.amount, posSaleCurrency),
    })),
  };

  if (!navigator.onLine) {
    queueOfflineSale(payload);
    // Also queue the EFRIS payload for later submission
    try {
      const customer = STATE.customers.find((c) => c.id === payload.customer_id);
      const efrisPayload = buildEfrisPayload({
        sale: payload,
        items: payload.items,
        business: STATE.business,
        customer,
        payments: payload.payments,
        operator: STATE.appUser?.full_name,
      });
      queueOfflineEfris({ efrisPayload, salePayload: payload });
    } catch (e) {
      console.warn("Offline EFRIS queue failed:", e);
    }
    toast(
      "You are offline — sale saved and will sync automatically.",
      "default",
      5000,
    );
    return { offline: true, ...payload, sale_number: "OFFLINE-" + Date.now() };
  }

  const savedSale = await submitSaleToSupabase(payload);
  return { ...savedSale, items: payload.items };
}

export async function submitSaleToSupabase(payload) {
  // Idempotent submission (v20): an offline-queue retry of a payload whose
  // first attempt partially succeeded must RESUME that sale, not duplicate
  // it (duplicate sale => double stock deduction + duplicate EFRIS staging).
  // client_sale_id is stamped at checkout and persisted in the offline
  // queue before the first attempt; the unique index backs the lookup.
  let sale = null;
  if (payload.client_sale_id) {
    const { data: existing } = await supabase
      .from("sales")
      .select("*")
      .eq("client_sale_id", payload.client_sale_id)
      .maybeSingle();
    sale = existing || null;
  }
  let resumed = !!sale;

  if (!sale) {
    const { data: saleNumberData } = await supabase.rpc("next_sale_number");
    const saleNumber = saleNumberData || `INV-${Date.now()}`;

    const { data: inserted, error: saleErr } = await supabase
      .from("sales")
      .insert({
        business_id: STATE.business.id,
        branch_id: payload.branch_id || STATE.branch?.id,
        sale_number: saleNumber,
        client_sale_id: payload.client_sale_id || null,
        loyalty_redeemed: payload.loyalty_redeemed || 0,
        customer_id: payload.customer_id,
        agent_id: payload.agent_id || null,
        shift_id: payload.shift_id || null,
        cashier_id: STATE.appUser.id,
        currency_code: payload.currency_code,
        exchange_rate: payload.exchange_rate,
        subtotal: payload.subtotal,
        discount_total: payload.discount_total,
        coupon_code: payload.coupon_code || null,
        vat_total: payload.vat_total,
        delivery_cost: payload.delivery_cost || 0,
        grand_total: payload.final_total || payload.grand_total,
        grand_total_base: payload.final_total_base || payload.grand_total_base,
        payment_status: payload.payment_status,
        delivery: payload.delivery || false,
        delivery_address: payload.delivery_address || null,
        delivery_location: payload.delivery_location || null,
        contact_phone: payload.contact_phone || null,
        contact_email: payload.contact_email || null,
        notes: payload.notes || null,
      })
      .select()
      .single();
    if (saleErr) {
      // Concurrent retry won the race to insert this client_sale_id.
      if (saleErr.code === "23505" && payload.client_sale_id) {
        const { data: existing } = await supabase
          .from("sales")
          .select("*")
          .eq("client_sale_id", payload.client_sale_id)
          .maybeSingle();
        if (!existing) throw saleErr;
        sale = existing;
        resumed = true;
      } else {
        throw saleErr;
      }
    } else {
      sale = inserted;
    }
  }
  const saleNumber = sale.sale_number;

  // Insert items/payments only if a previous (partial) attempt didn't
  // already — the stock trigger fires per sale_item row, so re-inserting
  // would double-deduct stock.
  const { count: itemCount } = await supabase
    .from("sale_items")
    .select("id", { count: "exact", head: true })
    .eq("sale_id", sale.id);
  if (!itemCount) {
    const { error: itemsErr } = await supabase
      .from("sale_items")
      .insert(payload.items.map((it) => ({ ...it, sale_id: sale.id })));
    if (itemsErr) throw itemsErr;
  }

  const { count: paymentCount } = await supabase
    .from("payments")
    .select("id", { count: "exact", head: true })
    .eq("sale_id", sale.id);
  if (!paymentCount) {
    const { error: paymentsErr } = await supabase.from("payments").insert(
      payload.payments.map((p) => ({
        ...p,
        sale_id: sale.id,
        received_by: STATE.appUser.id,
      })),
    );
    if (paymentsErr) throw paymentsErr;
  }

  // Warranty registrations (v29): one per warrantied item on this sale.
  if (!resumed && sale.customer_id && !payload.imported) {
    try {
      const now = new Date();
      for (const it of payload.items || []) {
        const prod = STATE.products.find((p) => p.id === it.product_id);
        const months = Number(prod?.warranty_months || 0);
        if (!months) continue;
        const exp = new Date(now);
        exp.setMonth(exp.getMonth() + months);
        await supabase.from("warranty_registrations").insert({
          business_id: STATE.business.id,
          customer_id: sale.customer_id,
          sale_id: sale.id,
          product_id: it.product_id,
          serial_number: null,
          start_date: now.toISOString().slice(0, 10),
          expires_at: exp.toISOString().slice(0, 10),
          status: "active",
        });
      }
    } catch (e) {
      console.warn("Warranty registration failed (sale still recorded):", e);
    }
  }

  // Loyalty earn credit (idempotent per sale via sales.loyalty_credited):
  // runs on fresh and resumed paths so a crash before crediting on the
  // first attempt still credits exactly once on retry.
  sale.loyalty_redeemed = Number(payload.loyalty_redeemed || 0);
  if (sale.customer_id && STATE.business?.loyalty_enabled) {
    try {
      const { data: loy } = await supabase.rpc("credit_sale_loyalty", { p_sale_id: sale.id });
      if (loy) {
        sale.loyalty_earned = Number(loy.earned || 0);
        sale.loyalty_balance = Number(loy.balance || 0);
        const cust = STATE.customers.find((c) => c.id === sale.customer_id);
        if (cust && loy.balance != null) cust.loyalty_points = Number(loy.balance);
      }
    } catch (e) {
      console.warn("Loyalty credit failed (sale still recorded):", e);
    }
  }

  // Audit log (skipped on idempotent resume — already recorded)
  if (!resumed) logAuditAction({
    action: "create",
    entityType: "sale",
    entityId: sale.id,
    entityName: saleNumber,
    newValue: {
      grand_total: payload.grand_total,
      payment_status: payload.payment_status,
      items: payload.items.length,
    },
  });

  // Auto-create delivery record if this sale requires delivery
  if (payload.delivery) {
    try {
      const { data: deliveryData, error: delErr } = await supabase.rpc("create_delivery_from_sale", {
        p_sale_id: sale.id,
        p_priority: "normal",
      });
      if (delErr) console.warn("Auto-create delivery failed:", delErr);
      else if (deliveryData) {
        createNotification({
          title: "Delivery scheduled",
          body: `${deliveryData.delivery_number} — ${payload.delivery_address || "No address"}`,
          type: "delivery",
          route: "deliveries",
        }).catch(() => {});
      }
    } catch (e) {
      console.warn("Auto-create delivery failed:", e);
    }
  }

  // ---- EFRIS: stage a fiscal invoice for this sale. The invoice is only
  // submitted to URA when you press "Submit" on the EFRIS tab (or
  // automatically once you enable live mode) — see uganda-pos-view-efris.js ----
  try {
    // Idempotent resume: don't stage a second fiscal invoice for a sale
    // whose first attempt already staged one.
    const { data: existingEfris } = await supabase
      .from("efris_invoices")
      .select("id")
      .eq("sale_id", sale.id)
      .limit(1)
      .maybeSingle();
    if (!existingEfris) {
    const { data: fiscalNoData } = await supabase.rpc(
      "next_fiscal_invoice_number",
    );
    const fiscalNumber = fiscalNoData || `FDN-${Date.now()}`;
    const customer = STATE.customers.find((c) => c.id === payload.customer_id);
    const efrisPayload = buildEfrisPayload({
      sale: { ...sale, ...payload },
      items: payload.items,
      business: STATE.business,
      customer,
      payments: payload.payments,
      operator: STATE.appUser?.full_name,
    });

    const { data: efrisInvoice } = await supabase
      .from("efris_invoices")
      .insert({
        business_id: STATE.business.id,
        sale_id: sale.id,
        fiscal_invoice_number: fiscalNumber,
        supplier_tin: STATE.business.tin,
        customer_tin: customer?.tin || null,
        customer_name: customer?.name || "Walk-in Customer",
        currency_code: payload.currency_code,
        gross_amount: payload.grand_total,
        vat_amount: payload.vat_total,
        status: "pending",
        payload_json: efrisPayload,
      })
      .select()
      .single();

    if (efrisInvoice) {
      await supabase
        .from("efris_queue")
        .insert({ efris_invoice_id: efrisInvoice.id, status: "pending" });
    }
    // Auto-submit in live mode so online sales fiscalise without a trip
    // to the EFRIS tab (offline sales already auto-submit on reconnect
    // via flushOfflineEfrisQueue). Failures stay queued (pending/failed)
    // for manual submit — never block the sale.
    if (efrisInvoice && STATE.business?.efris_live_enabled) {
      const autoFn = STATE.business.efris_provider === "direct_s2s" ? "efris-s2s" : "efris-submit-invoice";
      const autoBody = autoFn === "efris-s2s"
        ? { action: "fiscalise_invoice", payload: { efris_invoice_id: efrisInvoice.id } }
        : { efrisInvoiceId: efrisInvoice.id };
      const { error: submitErr } = await supabase.functions.invoke(autoFn, { body: autoBody });
      if (submitErr) console.warn("EFRIS auto-submit failed — invoice remains queued for manual submit:", submitErr.message || submitErr);
    }
    }
  } catch (e) {
    console.warn("EFRIS staging failed (sale still recorded):", e);
  }

  await refreshProducts();
  if (!resumed) {
  // In-app notification: sale completed
  createNotification({
    title: "Sale completed",
    body: `${sale.sale_number} — ${fmtMoneyRaw(payload.grand_total, payload.currency_code)}`,
    type: "sale",
  }).catch(() => {});
  // Check for low stock after sale
  try {
    const low = lowStockProducts();
    if (low.length > 0) {
      createNotification({
        title: "Low stock alert",
        body: `${low.length} product(s) are at or below reorder level`,
        type: "stock",
        route: "inventory",
      }).catch(() => {});
    }
  } catch (_) {}
  }
  return sale;
}

// ---------------------------------------------------------------------
// QUOTATIONS — "Quotation" mode skips payment + EFRIS entirely. Items are
// still snapshotted into sale_items (sale_type='quotation'), so the row
// carries everything needed to later print it or convert it into a real
// sale (see uganda-pos-view-quotations.js). The stock trigger already
// no-ops for sale_type='quotation' (see 20260101030000_v2.sql).
// ---------------------------------------------------------------------
async function saveQuotation() {
  const { lines, subtotal, totalDiscount, vatTotal, grandTotal } = cartTotals();
  const exchangeRate = STATE.rates[posSaleCurrency] ?? 1;
  const grandTotalBase = toBase(grandTotal, posSaleCurrency);
  const expiry = $("pos-quote-expiry")?.value || null;

  const items = lines.map((l) => ({
    product_id: l.productId,
    product_name: l.name,
    quantity: l.qty,
    unit_price: l.unitPrice,
    // Snapshot cost at sale time for historical COGS (v18); the DB
    // trigger backfills this if a client doesn't send it.
    cost_price: Number(STATE.products.find((p) => p.id === l.productId)?.cost_price || 0),
    discount:
      Math.round((l.lineGross - l.netLine + Number.EPSILON) * 100) / 100,
    tax_category_code: l.taxCode,
    vat_rate: l.vatRate,
    vat_amount: l.vatAmount,
    line_total: l.netLine,
  }));

  const payload = {
    currency_code: posSaleCurrency,
    exchange_rate: exchangeRate,
    subtotal,
    discount_total: totalDiscount,
    coupon_code: STATE.cartCouponCode || null,
    vat_total: vatTotal,
    grand_total: grandTotal,
    grand_total_base: grandTotalBase,
    customer_id: STATE.cartCustomerId || null,
    agent_id: posAgentId || null,
    shift_id: STATE.openShift?.id || null,
    branch_id: posBranchId || STATE.branch?.id,
    quote_expires_at: expiry,
    items,
  };

  const btn = $("pos-checkout-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Saving…";
  }

  try {
    const sale = await submitQuotationToSupabase(payload);
    STATE.cart = [];
    posDiscountInput = 0;
    posMode = "sale";
    const root = $("view-root");
    if (root) renderPOS(root);
    toast(
      `Quotation ${sale.sale_number} saved — find it in the Quotations tab`,
      "success",
      5000,
    );
    printableModal(
      { ...sale, items: payload.items },
      {
        docLabel: "QUOTATION",
        footNote: expiry ? `Valid until ${expiry}` : "",
      },
    );
  } catch (err) {
    console.error(err);
    toast("Could not save quotation: " + err.message, "error", 5000);
    if (btn) {
      btn.disabled = false;
      btn.textContent = `Save Quotation — ${fmtMoneyRaw(grandTotal, posSaleCurrency)}`;
    }
  }
}

export async function submitQuotationToSupabase(payload) {
  const { data: saleNumberData } = await supabase.rpc("next_sale_number");
  const saleNumber = saleNumberData || `QUO-${Date.now()}`;

  const { data: sale, error: saleErr } = await supabase
    .from("sales")
    .insert({
      business_id: STATE.business.id,
      branch_id: payload.branch_id || STATE.branch?.id,
      sale_number: saleNumber,
      customer_id: payload.customer_id,
      cashier_id: STATE.appUser.id,
      currency_code: payload.currency_code,
      exchange_rate: payload.exchange_rate,
      subtotal: payload.subtotal,
      discount_total: payload.discount_total,
      coupon_code: payload.coupon_code || null,
      vat_total: payload.vat_total,
      grand_total: payload.grand_total,
      grand_total_base: payload.grand_total_base,
      payment_status: "unpaid",
      sale_type: "quotation",
      quote_expires_at: payload.quote_expires_at || null,
    })
    .select()
    .single();
  if (saleErr) throw saleErr;

  const { error: itemsErr } = await supabase
    .from("sale_items")
    .insert(payload.items.map((it) => ({ ...it, sale_id: sale.id })));
  if (itemsErr) throw itemsErr;

  // No payments row and no EFRIS staging — a quotation is neither paid nor fiscalised yet.
  return sale;
}

// ---------------------------------------------------------------------
// RECEIPT / QUOTATION PRINTABLE DOCUMENT
// ---------------------------------------------------------------------
function showReceipt(sale) {
  printableModal(sale, {
    docLabel: "TAX INVOICE",
    footNote: "EFRIS fiscal invoice staged — see EFRIS tab",
  });
}

function showOrderSuccess(sale) {
  const saleNum = sale.sale_number || sale.id?.slice(0, 8) || "—";
  const total = fmtMoneyRaw(sale.grand_total || 0, sale.currency_code || posSaleCurrency);
  const isDelivery = sale.delivery || posDelivery;
  const statusColor = sale.payment_status === "paid" ? "var(--brand)" : sale.payment_status === "credit" ? "var(--warning)" : "var(--text-muted)";

  openModal(
    `
    <div style="text-align:center;padding:8px 0;">
      <div style="font-size:56px;margin-bottom:8px;">✅</div>
      <h3 style="margin:0 0 4px;">Order Created!</h3>
      <div style="color:var(--text-muted);font-size:14px;margin-bottom:16px;">
        ${escapeHtml(saleNum)} · ${total}
        <span style="color:${statusColor};font-weight:600;margin-left:6px;">(${sale.payment_status || "paid"})</span>
      </div>
      ${isDelivery ? `<div style="background:var(--brand-light);color:var(--brand);padding:8px 12px;border-radius:var(--radius-xs);font-size:13px;margin-bottom:16px;">🚚 Delivery scheduled</div>` : ""}
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
      <button class="btn btn-primary" id="order-cta-view" style="display:flex;align-items:center;justify-content:center;gap:6px;">👁️ View Order</button>
      <button class="btn btn-secondary" id="order-cta-print" style="display:flex;align-items:center;justify-content:center;gap:6px;">🖨️ Print Receipt</button>
      <button class="btn btn-secondary" id="order-cta-edit" style="display:flex;align-items:center;justify-content:center;gap:6px;">✏️ Edit Order</button>
      <button class="btn btn-secondary" id="order-cta-return" style="display:flex;align-items:center;justify-content:center;gap:6px;">🔄 Add Return</button>
      <button class="btn btn-secondary" id="order-cta-sms" style="display:flex;align-items:center;justify-content:center;gap:6px;">📱 Send SMS</button>
      <button class="btn btn-danger" id="order-cta-delete" style="display:flex;align-items:center;justify-content:center;gap:6px;">🗑️ Delete</button>
    </div>
    <div style="margin-top:12px;">
      <button class="btn btn-ghost btn-block" data-close-modal>Done</button>
    </div>
  `,
    {
      onMount: () => {
        $("order-cta-view")?.addEventListener("click", () => {
          closeModal();
          if (typeof navigateTo === "function") navigateTo("sales");
          else window.location.hash = "#/sales";
        });
        $("order-cta-print")?.addEventListener("click", () => {
          printableModal({ ...sale, items: sale.items || [] }, {
            docLabel: sale.payment_status === "paid" ? "TAX INVOICE" : "RECEIPT",
            footNote: isDelivery ? "Delivery order" : "",
          });
        });
        $("order-cta-edit")?.addEventListener("click", () => {
          closeModal();
          toast("Edit from the Sales tab", "default", 3000);
          if (typeof navigateTo === "function") navigateTo("sales");
          else window.location.hash = "#/sales";
        });
        $("order-cta-return")?.addEventListener("click", () => {
          closeModal();
          toast("Go to Sales → select this order → Add Return", "default", 4000);
          if (typeof navigateTo === "function") navigateTo("sales");
          else window.location.hash = "#/sales";
        });
        $("order-cta-sms")?.addEventListener("click", async () => {
          const btn = $("order-cta-sms");
          btn.disabled = true;
          btn.textContent = "Sending…";
          try {
            const { SUPABASE_URL, SUPABASE_ANON_KEY, supabase } = await import("./uganda-pos-core.js");
            const { data: { session } } = await supabase.auth.getSession();
            const res = await fetch(`${SUPABASE_URL}/functions/v1/send-receipt`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${session?.access_token || SUPABASE_ANON_KEY}`,
                apikey: SUPABASE_ANON_KEY,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ sale_id: sale.id, channel: "sms" }),
            });
            const result = await res.json();
            toast(result.success ? "SMS receipt sent" : (result.note || result.error || "SMS failed"), result.success ? "success" : "default", 4000);
          } catch (e) {
            toast("SMS failed: " + e.message, "error");
          }
          btn.disabled = false;
          btn.textContent = "📱 Send SMS";
        });
        $("order-cta-delete")?.addEventListener("click", async () => {
          if (!confirm("Delete this order? This cannot be undone.")) return;
          try {
            await supabase.from("sale_items").delete().eq("sale_id", sale.id);
            await supabase.from("payments").delete().eq("sale_id", sale.id);
            await supabase.from("sales").delete().eq("id", sale.id);
            toast("Order deleted", "success");
            closeModal();
          } catch (e) {
            toast("Delete failed: " + e.message, "error");
          }
        });
      },
    },
  );
}

// Shared by receipts (view-pos.js) and quotations (view-quotations.js) so
// both print from one consistent layout.
export function printableModal(sale, opts = {}) {
  const { docLabel = "RECEIPT", footNote = "" } = opts;
  const showSendSms = docLabel !== "QUOTATION" && sale.customer_id;
  let thermalWidth = 80; // default 80mm
  openModal(
    `
    <div class="modal-title-row"><h3>${escapeHtml(docLabel === "QUOTATION" ? "Quotation" : "Receipt")}</h3></div>
    ${receiptHtml(sale, opts)}
    <div class="flex gap" style="margin-top:16px;flex-wrap:wrap;">
      <button class="btn btn-secondary btn-block" data-close-modal>Close</button>
      ${showSendSms ? `<button class="btn btn-secondary" id="send-sms-btn" title="Send receipt via SMS">📱 SMS</button>` : ""}
      ${docLabel !== "QUOTATION" && sale.id ? `<button class="btn btn-secondary" id="receipt-share-btn" title="Copy a shareable link to this receipt">🔗 Copy receipt link</button>` : ""}
      <div class="field" style="min-width:160px;">
        <label style="font-size:11px;">Paper Size</label>
        <select id="thermal-paper-size" style="width:100%;padding:8px 10px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);">
          <option value="80" selected>80mm (Standard)</option>
          <option value="58">58mm (Small)</option>
        </select>
      </div>
      <button class="btn btn-secondary btn-block" id="print-thermal-btn">🖨️ Thermal Print</button>
      <button class="btn btn-primary btn-block" id="print-receipt-btn">Print (A4)</button>
    </div>
  `,
    {
      onMount: () => {
        const paperSelect = $("thermal-paper-size");
        paperSelect?.addEventListener("change", () => { thermalWidth = parseInt(paperSelect.value); });
        $("print-receipt-btn").addEventListener("click", () =>
          printHtml(
            $("receipt-print-area").outerHTML,
            docLabel === "QUOTATION" ? "Quotation" : "Receipt",
          ),
        );
        $("print-thermal-btn").addEventListener("click", async () => {
          if (localStorage.getItem("ugpos_printer_mode") === "escpos") {
            try {
              const bytes = buildEscPosReceipt(sale, STATE.business, { width: thermalWidth, kickDrawer: localStorage.getItem("ugpos_printer_kick") === "1" });
              await sendEscPos(bytes);
              toast("Sent to thermal printer", "success");
              return;
            } catch (e) {
              toast("Direct print failed (" + e.message + ") — falling back to browser print", "error", 5000);
            }
          }
          printThermalReceipt(
            thermalReceiptHtml({
              sale,
              business: STATE.business,
              docLabel,
              footNote,
              currencyCode: sale.currency_code || posSaleCurrency,
              width: thermalWidth,
            }),
            { width: thermalWidth, title: docLabel },
          );
        });
        $("receipt-share-btn")?.addEventListener("click", async () => {
          try {
            const link = await getReceiptShareLink(sale);
            await navigator.clipboard.writeText(link);
            toast("Receipt link copied — anyone with it can view this receipt", "success", 4000);
          } catch (e) {
            toast("Could not create receipt link: " + e.message, "error");
          }
        });
        if (showSendSms) {
          $("send-sms-btn")?.addEventListener("click", async () => {
            const btn = $("send-sms-btn");
            btn.disabled = true;
            btn.textContent = "Sending…";
            try {
              const { SUPABASE_URL, SUPABASE_ANON_KEY, supabase } =
                await import("./uganda-pos-core.js");
              const { data: { session } } = await supabase.auth.getSession();
              const res = await fetch(
                `${SUPABASE_URL}/functions/v1/send-receipt`,
                {
                  method: "POST",
                  headers: {
                    Authorization: `Bearer ${session?.access_token || SUPABASE_ANON_KEY}`,
                    apikey: SUPABASE_ANON_KEY,
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({ sale_id: sale.id, channel: "sms" }),
                },
              );
              const result = await res.json();
              if (result.success) {
                toast("SMS receipt sent to customer", "success");
              } else {
                toast(
                  result.note || result.error || "SMS failed",
                  "default",
                  4000,
                );
              }
            } catch (e) {
              toast("SMS failed: " + e.message, "error");
            }
            btn.disabled = false;
            btn.textContent = "📱 SMS";
          });
        }
      },
    },
  );
}

export function receiptHtml(sale, opts = {}) {
  const { docLabel = "RECEIPT", footNote = "" } = opts;
  const { lines, subtotal, discountTotal, vatTotal, grandTotal } =
    cartTotalsSnapshot(sale);
  const business = STATE.business;
  const tpl = getReceiptTemplate();
  const color = tpl.primaryColor || "#0f6b4a";
  const textColor = tpl.secondaryColor || "#333333";
  const fontSize = tpl.fontSize || "13";
  return `
    <div class="receipt" id="receipt-print-area" style="font-size:${fontSize}px; color:${textColor};">
      ${tpl.showLogo && (tpl.logoUrl || business.logo_url) ? `<div class="center"><img src="${escapeHtml(tpl.logoUrl || business.logo_url || "")}" style="max-height:50px; max-width:100%;" /></div>` : ""}
      ${tpl.headerText ? `<div class="center" style="font-size:10px; color:#999;">${escapeHtml(tpl.headerText)}</div>` : ""}
      ${tpl.showBusinessName ? `<div class="center"><b style="color:${color}; font-size:${parseInt(fontSize) + 3}px;">${escapeHtml(business.name)}</b></div>` : ""}
      ${tpl.showAddress ? `<div class="center">${escapeHtml(business.address || "")}</div>` : ""}
      ${tpl.showTin ? `<div class="center">TIN: ${escapeHtml(business.tin || "N/A")}</div>` : ""}
      ${tpl.showPhone && business.phone ? `<div class="center">${escapeHtml(business.phone)}</div>` : ""}
      ${tpl.showEmail && business.email ? `<div class="center">${escapeHtml(business.email)}</div>` : ""}
      <hr style="border-color:${color};"/>
      <div class="center"><b style="color:${color};">${escapeHtml(docLabel || tpl.invoiceTitle)}</b></div>
      ${tpl.showInvoiceNumber ? `<div>No: ${escapeHtml(sale.sale_number)}</div>` : ""}
      ${tpl.showDate ? `<div>Date: ${new Date(sale.created_at || Date.now()).toLocaleString("en-UG")}</div>` : ""}
      ${tpl.showServerName ? `<div>Served by: ${escapeHtml(STATE.appUser.full_name)}</div>` : ""}
      <hr style="border-color:${color};"/>
      <table>
        ${lines
          .map(
            (l) => `
          <tr><td colspan="2">${escapeHtml(l.name)}</td></tr>
          <tr><td>${l.qty} x ${fmtMoneyRaw(l.unitPrice, sale.currency_code)}</td><td style="text-align:right;">${fmtMoneyRaw(l.lineGross, sale.currency_code)}</td></tr>
        `,
          )
          .join("")}
      </table>
      <hr style="border-color:${color};"/>
      <table>
        <tr><td>Subtotal</td><td style="text-align:right;">${fmtMoneyRaw(subtotal, sale.currency_code)}</td></tr>
        ${tpl.showDiscount ? `<tr><td>Discount</td><td style="text-align:right;">- ${fmtMoneyRaw(discountTotal, sale.currency_code)}</td></tr>` : ""}
        ${tpl.showTaxBreakdown ? `<tr><td>VAT (incl.)</td><td style="text-align:right;">${fmtMoneyRaw(vatTotal, sale.currency_code)}</td></tr>` : ""}
        <tr><td><b>TOTAL</b></td><td style="text-align:right;"><b style="color:${color};">${fmtMoneyRaw(grandTotal, sale.currency_code)}</b></td></tr>
        ${Number(sale.loyalty_redeemed || 0) > 0 ? `<tr><td>Loyalty redeemed</td><td style="text-align:right;">-${Number(sale.loyalty_redeemed)} pts</td></tr>` : ""}
        ${Number(sale.loyalty_earned || 0) > 0 ? `<tr><td>Loyalty earned</td><td style="text-align:right;">+${Number(sale.loyalty_earned)} pts${sale.loyalty_balance != null ? ` (bal ${Number(sale.loyalty_balance)})` : ""}</td></tr>` : ""}
      </table>
      <hr style="border-color:${color};"/>
      ${tpl.showFooter ? `<div class="center">${escapeHtml(footNote || tpl.footerText)}</div>` : ""}
    </div>`;
}

// Camera barcode scanner using native BarcodeDetector API
async function openCameraScanner() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: "environment",
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });
  } catch (_) {
    // Laptops only have a front camera — fall back to "user" or any camera
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (_2) {
      toast("Camera access denied or unavailable", "error");
      return;
    }
  }

  const overlay = document.createElement("div");
  overlay.id = "barcode-scanner-overlay";
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.85);display:flex;flex-direction:column;align-items:center;justify-content:center;";
  overlay.innerHTML = `
    <video id="scanner-video" autoplay playsinline style="max-width:90%;max-height:70vh;border-radius:12px;border:2px solid #0f6b4a;"></video>
    <div id="scanner-hint" style="color:white;margin-top:16px;font-size:14px;">Point camera at barcode…</div>
    <button id="scanner-close" style="margin-top:12px;padding:8px 24px;border:none;border-radius:8px;background:#d64545;color:white;font-size:14px;cursor:pointer;">Cancel</button>
  `;
  document.body.appendChild(overlay);

  const video = document.getElementById("scanner-video");
  video.srcObject = stream;
  await video.play();

  let detector;
  try {
    detector = new BarcodeDetector({
      formats: [
        "ean_13",
        "ean_8",
        "upc_a",
        "upc_e",
        "code_128",
        "code_39",
        "qr_code",
        "codabar",
        "itf",
      ],
    });
  } catch (e) {
    document.getElementById("scanner-hint").textContent =
      "Barcode detection not available on this browser";
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  let scanning = true;

  // Wait until the video has actual frames before starting detection
  while (video.readyState < 2) {
    await new Promise((r) => setTimeout(r, 100));
  }

  async function scan() {
    if (!scanning) return;
    try {
      const barcodes = await detector.detect(video);
      if (barcodes.length > 0) {
        const value = barcodes[0].rawValue;
        scanning = false;
        closeScanner();
        const searchEl = $("pos-search");
        if (searchEl) {
          searchEl.value = value;
          searchEl.dispatchEvent(new Event("input"));
        }
        const matched = STATE.products.filter(
          (p) => p.barcode === value && (STATE.stockByProduct[p.id] || 0) > 0,
        );
        if (matched.length === 1) {
          addToCart(matched[0].id);
          toast(`Added: ${matched[0].name}`, "success", 2000);
        }
        return;
      }
    } catch (_) {}
    setTimeout(() => requestAnimationFrame(scan), 200);
  }
  video.addEventListener("playing", () => requestAnimationFrame(scan));

  function closeScanner() {
    scanning = false;
    stream.getTracks().forEach((t) => t.stop());
    overlay.remove();
  }
  document
    .getElementById("scanner-close")
    ?.addEventListener("click", closeScanner);
}

export function printHtml(innerHtml, title = "Document") {
  const w = window.open("", "_blank", "width=380,height=600");
  w.document.write(
    `<html><head><title>${title}</title></head><body>${innerHtml}</body></html>`,
  );
  w.document.close();
  w.focus();
  w.print();
}

// Implemented in core (thermalReceiptHtml needs a real local binding);
// re-exported here for existing importers.
export { cartTotalsSnapshot };
