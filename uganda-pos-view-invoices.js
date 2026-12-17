// =====================================================================
// QWICKPOS — INVOICES (standalone + recurring)
// Standalone invoices are sales rows with source='invoice' (created
// here, not at the POS till): they deduct stock via the sale_items
// trigger, stage an EFRIS fiscal invoice exactly like POS sales, and
// can be paid later via Record Payment. Recurring schedules are
// generated into source='recurring' sales by the recurring-invoices
// edge function (v26) on their due dates.
// =====================================================================
import {
  supabase, STATE, $, qsa, escapeHtml, toast, openModal, closeModal,
  fmtMoney, fmtDate, fmtMoneyRaw, emptyStateHtml, refreshProducts,
  makePaginationState, paginationHtml, wirePagination,
  printHtml, printThermalReceipt, thermalReceiptHtml, receiptHtml,
  buildEfrisPayload, getReceiptShareLink,
  moneyStep,
} from "./uganda-pos-core.js";

let invFilter = "all"; // all | unpaid | paid
const invPState = makePaginationState(25);
let invList = [];
let invEfrisMap = {};

export async function renderInvoices(root) {
  root.innerHTML = `
    <div class="page-header">
      <div class="page-header-info"><h1>Invoices</h1><p>Standalone tax invoices and recurring schedules</p></div>
      <div class="page-header-actions">
        <button class="btn btn-primary" id="inv-new-btn">+ New Invoice</button>
        <button class="btn btn-secondary" id="inv-new-recurring-btn">↻ New Recurring</button>
      </div>
    </div>
    <div class="notif-filters" id="inv-filters">
      ${[["all", "All"], ["unpaid", "Unpaid"], ["paid", "Paid"]].map(([k, l]) =>
        `<button class="chip ${invFilter === k ? "active" : ""}" data-filter="${k}">${l}</button>`).join("")}
    </div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Invoice #</th><th>Date</th><th>Customer</th><th>Items</th><th>Total</th><th>Payment</th><th>EFRIS</th><th></th></tr></thead>
          <tbody id="inv-table-body"><tr><td colspan="8"><div class="empty-state">Loading…</div></td></tr></tbody>
        </table>
      </div>
    </div>
    <div class="card" style="margin-top:16px;">
      <div class="card-title">Recurring Schedules</div>
      <div id="inv-recurring-body"><div class="empty-state">Loading…</div></div>
    </div>
  `;

  $("inv-new-btn")?.addEventListener("click", () => openInvoiceModal());
  $("inv-new-recurring-btn")?.addEventListener("click", () => openRecurringModal());
  qsa("#inv-filters .chip").forEach((btn) =>
    btn.addEventListener("click", () => {
      invFilter = btn.dataset.filter;
      invPState.page = 0;
      qsa("#inv-filters .chip").forEach((c) => c.classList.toggle("active", c === btn));
      renderInvRows();
    }),
  );

  await loadInvoices();
  await loadRecurring();
}

async function loadInvoices() {
  const { data: sales } = await supabase
    .from("sales")
    .select("*, customers(name), sale_items(*), payments(*)")
    .eq("business_id", STATE.business.id)
    .in("source", ["invoice", "recurring"])
    .order("created_at", { ascending: false });
  invList = sales || [];

  invEfrisMap = {};
  if (invList.length) {
    const { data: efrisRows } = await supabase
      .from("efris_invoices")
      .select("sale_id, status, created_at")
      .in("sale_id", invList.map((s) => s.id))
      .order("created_at", { ascending: false });
    (efrisRows || []).forEach((e) => {
      if (!invEfrisMap[e.sale_id]) invEfrisMap[e.sale_id] = e.status;
    });
  }
  renderInvRows();
}

function renderInvRows() {
  const tbody = $("inv-table-body");
  if (!tbody) return;
  let list = invList;
  if (invFilter === "unpaid") list = list.filter((s) => s.payment_status !== "paid");
  else if (invFilter === "paid") list = list.filter((s) => s.payment_status === "paid");

  invPState.total = list.length;
  while (invPState.page > 0 && invPState.page * invPState.pageSize >= list.length) invPState.page--;
  invPState.hasMore = (invPState.page + 1) * invPState.pageSize < list.length;
  const pageList = list.slice(invPState.page * invPState.pageSize, (invPState.page + 1) * invPState.pageSize);

  if (!list.length) {
    tbody.closest(".table-wrap")?.querySelector(".pagination-bar")?.remove();
    tbody.innerHTML = `<tr><td colspan="8">${emptyStateHtml("🧾", "No Invoices Yet", "Create a standalone invoice here, or set up a recurring schedule for regular billing.", "+ New Invoice", () => openInvoiceModal())}</td></tr>`;
    return;
  }

  tbody.innerHTML = pageList.map((s) => {
    const itemCount = (s.sale_items || []).reduce((a, it) => a + Number(it.quantity || 0), 0);
    const efrisStatus = invEfrisMap[s.id];
    return `<tr>
      <td><b>${escapeHtml(s.sale_number)}</b>${s.source === "recurring" ? ' <span class="badge badge-blue" style="font-size:9px;">RECURRING</span>' : ""}</td>
      <td>${fmtDate(s.created_at)}</td>
      <td>${escapeHtml(s.customers?.name || "Walk-in")}</td>
      <td>${itemCount}</td>
      <td><b>${fmtMoney(s.grand_total_base)}</b></td>
      <td><span class="badge ${s.payment_status === "paid" ? "badge-green" : s.payment_status === "partial" ? "badge-yellow" : "badge-red"}">${escapeHtml(s.payment_status || "")}</span></td>
      <td>${efrisStatus ? `<span class="badge ${efrisStatus === "accepted" ? "badge-green" : efrisStatus === "rejected" || efrisStatus === "failed" ? "badge-red" : "badge-yellow"}">${escapeHtml(efrisStatus)}</span>` : '<span class="text-muted">—</span>'}</td>
      <td class="flex gap">
        <button class="btn btn-secondary btn-sm" data-view-inv="${s.id}">View</button>
        ${s.payment_status !== "paid" ? `<button class="btn btn-primary btn-sm" data-pay-inv="${s.id}">Record Payment</button>` : ""}
      </td>
    </tr>`;
  }).join("");

  qsa("[data-view-inv]", tbody).forEach((b) =>
    b.addEventListener("click", () => viewInvoice(b.dataset.viewInv)),
  );
  qsa("[data-pay-inv]", tbody).forEach((b) =>
    b.addEventListener("click", () => openPaymentModal(b.dataset.payInv)),
  );

  const tableWrap = tbody.closest(".table-wrap");
  tableWrap?.querySelector(".pagination-bar")?.remove();
  tableWrap?.insertAdjacentHTML("afterend", paginationHtml(invPState));
  wirePagination(invPState, renderInvRows);
}

function viewInvoice(saleId) {
  const sale = invList.find((s) => s.id === saleId);
  if (!sale) return;
  openModal(`
    <div class="modal-title-row"><h3>Invoice ${escapeHtml(sale.sale_number || "")}</h3></div>
    <div class="summary-row"><span>Customer</span><span>${escapeHtml(sale.customers?.name || "Walk-in")}</span></div>
    <div class="summary-row"><span>Date</span><span>${fmtDate(sale.created_at)}</span></div>
    <div class="summary-row"><span>Payment</span><span>${escapeHtml(sale.payment_status || "")}</span></div>
    <div class="card-title" style="margin-top:12px;">Items</div>
    <div class="table-wrap"><table><thead><tr><th>Product</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead>
      <tbody>${(sale.sale_items || []).map((it) => `<tr><td>${escapeHtml(it.product_name)}</td><td>${escapeHtml(it.quantity)}</td><td>${fmtMoney(it.unit_price)}</td><td>${fmtMoney(it.line_total)}</td></tr>`).join("")}</tbody></table></div>
    <div class="summary-row" style="font-weight:700;border-top:2px solid var(--border);padding-top:8px;margin-top:8px;"><span>Total</span><span>${fmtMoney(sale.grand_total_base)}</span></div>
    <div class="flex gap" style="margin-top:14px;flex-wrap:wrap;">
      <button class="btn btn-secondary" id="inv-copy-link">🔗 Copy receipt link</button>
      <button class="btn btn-secondary" id="inv-print-thermal">🖨️ Thermal Print</button>
      <button class="btn btn-primary" id="inv-print-a4">Print (A4)</button>
      <button class="btn btn-secondary" data-close-modal>Close</button>
    </div>
  `, {
    large: true,
    onMount: () => {
      $("inv-copy-link")?.addEventListener("click", async () => {
        try {
          const link = await getReceiptShareLink(sale);
          await navigator.clipboard.writeText(link);
          toast("Receipt link copied", "success");
        } catch (e) { toast("Could not create receipt link: " + e.message, "error"); }
      });
      $("inv-print-thermal")?.addEventListener("click", () => {
        const thermalHtml = thermalReceiptHtml({ sale, business: STATE.business, docLabel: "RECEIPT", currencyCode: sale.currency_code || "UGX", width: 80 });
        printThermalReceipt(thermalHtml, { width: 80, title: `Receipt ${sale.sale_number}` });
      });
      $("inv-print-a4")?.addEventListener("click", () => {
        printHtml(receiptHtml(sale, { docLabel: "RECEIPT" }), `Receipt ${sale.sale_number}`);
      });
    },
  });
}

// ── Create invoice ────────────────────────────────────────────────────
function itemsEditorHtml(idPrefix) {
  return `
    <div id="${idPrefix}-rows"></div>
    <button class="btn btn-secondary btn-sm" id="${idPrefix}-add-row" type="button">+ Add item</button>`;
}

function wireItemsEditor(idPrefix) {
  const rowsEl = $(`${idPrefix}-rows`);
  const addRow = () => {
    const row = document.createElement("div");
    row.className = "field-row";
    row.style.alignItems = "end";
    row.innerHTML = `
      <div class="field" style="flex:2;"><label>Product</label>
        <select class="it-product">${STATE.products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></div>
      <div class="field"><label>Qty</label><input class="it-qty" type="number" min="1" step="1" value="1" /></div>
      <div class="field"><label>Unit price</label><input class="it-price" type="number" min="0" step="${moneyStep()}" /></div>
      <button class="btn btn-ghost btn-sm" type="button" data-remove-row>✕</button>`;
    rowsEl.appendChild(row);
    const sel = row.querySelector(".it-product");
    const priceInput = row.querySelector(".it-price");
    const syncPrice = () => {
      const p = STATE.products.find((x) => x.id === sel.value);
      priceInput.value = p ? p.selling_price : "";
    };
    sel.addEventListener("change", syncPrice);
    syncPrice();
    row.querySelector("[data-remove-row]").addEventListener("click", () => row.remove());
  };
  $(`${idPrefix}-add-row`)?.addEventListener("click", addRow);
  addRow();
  return () => {
    const items = [];
    rowsEl.querySelectorAll(".field-row").forEach((row) => {
      const pid = row.querySelector(".it-product")?.value;
      const qty = Number(row.querySelector(".it-qty")?.value || 0);
      const price = Number(row.querySelector(".it-price")?.value || 0);
      if (!pid || qty <= 0) return;
      const product = STATE.products.find((p) => p.id === pid);
      const lineTotal = Math.round(qty * price * 100) / 100;
      const isVat = (product?.tax_category_code || "VAT") === "VAT";
      items.push({
        product_id: pid,
        product_name: product?.name || "Item",
        quantity: qty,
        unit_price: price,
        discount: 0,
        tax_category_code: product?.tax_category_code || "VAT",
        vat_rate: isVat ? 18 : 0,
        vat_amount: isVat ? Math.round((lineTotal * 18) / 118 * 100) / 100 : 0,
        line_total: lineTotal,
        cost_price: Number(product?.cost_price || 0),
      });
    });
    return items;
  };
}

function openInvoiceModal() {
  openModal(`
    <div class="modal-title-row"><h3>New Invoice</h3><button class="btn btn-ghost" data-close-modal>&times;</button></div>
    <form id="inv-form">
      <div class="field"><label>Customer</label>
        <select id="inv-customer">
          <option value="">Walk-in Customer</option>
          ${STATE.customers.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("")}
        </select></div>
      <div class="field"><label>Items</label>${itemsEditorHtml("inv")}</div>
      <div class="field-row" style="margin-top:10px;">
        <div class="field"><label><input type="checkbox" id="inv-paid-now" /> Record payment now</label></div>
        <div class="field"><label>Amount</label><input id="inv-paid-amount" type="number" min="0" step="${moneyStep()}" placeholder="Full total" /></div>
        <div class="field"><label>Method</label>
          <select id="inv-paid-method">
            <option value="cash">Cash</option><option value="mobile_money">Mobile Money</option>
            <option value="bank">Bank</option><option value="card">Card</option><option value="credit">Credit</option>
          </select></div>
      </div>
      <p class="help-text">Prices are VAT-inclusive (as at the POS). Stock deducts on save; an EFRIS fiscal invoice is staged like a POS sale.</p>
      <button class="btn btn-primary btn-block" type="submit" id="inv-save-btn">Create Invoice</button>
    </form>
  `, {
    large: true,
    onMount: () => {
      const collectItems = wireItemsEditor("inv");
      $("inv-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const items = collectItems();
        if (!items.length) { toast("Add at least one item", "error"); return; }
        const btn = $("inv-save-btn");
        btn.disabled = true; btn.textContent = "Creating…";
        try {
          await createInvoiceSale(items, {
            customerId: $("inv-customer")?.value || null,
            paidNow: $("inv-paid-now")?.checked,
            paidAmount: Number($("inv-paid-amount")?.value || 0),
            paidMethod: $("inv-paid-method")?.value || "cash",
          });
          toast("Invoice created", "success");
          closeModal();
          await loadInvoices();
        } catch (err) {
          toast("Failed: " + (err.message || err), "error");
        } finally {
          btn.disabled = false; btn.textContent = "Create Invoice";
        }
      });
    },
  });
}

async function createInvoiceSale(items, { customerId, paidNow, paidAmount, paidMethod }) {
  const base = STATE.business.base_currency || "UGX";
  const subtotal = items.reduce((a, it) => a + it.line_total, 0);
  const vatTotal = items.reduce((a, it) => a + it.vat_amount, 0);
  const grand = subtotal;
  const { data: saleNumberData } = await supabase.rpc("next_sale_number");
  const saleNumber = saleNumberData || `INV-${Date.now()}`;
  const paid = paidNow ? Math.min(Number(paidAmount) || grand, grand) : 0;
  const paymentStatus = paid >= grand && grand > 0 ? "paid" : paid > 0 ? "partial" : "credit";

  const { data: sale, error: saleErr } = await supabase.from("sales").insert({
    business_id: STATE.business.id,
    branch_id: STATE.branch?.id || null,
    sale_number: saleNumber,
    customer_id: customerId || null,
    cashier_id: STATE.appUser?.id || null,
    currency_code: base,
    exchange_rate: 1,
    subtotal,
    discount_total: 0,
    coupon_code: null,
    vat_total: vatTotal,
    grand_total: grand,
    grand_total_base: grand,
    payment_status: paymentStatus,
    source: "invoice",
  }).select().single();
  if (saleErr) throw saleErr;

  const { error: itemsErr } = await supabase.from("sale_items")
    .insert(items.map((it) => ({ ...it, sale_id: sale.id })));
  if (itemsErr) throw itemsErr;

  const paymentsArr = [];
  if (paid > 0) {
    const { error: payErr } = await supabase.from("payments").insert({
      sale_id: sale.id, method: paidMethod, amount: paid, amount_base: paid,
      currency_code: base, received_by: STATE.appUser?.id || null,
    });
    if (payErr) throw payErr;
    paymentsArr.push({ method: paidMethod, amount: paid });
  }

  await stageEfrisForSale(sale, items, paymentsArr);
  await refreshProducts().catch(() => {});
  return sale;
}

// Mirror of the POS staging flow: fiscal invoice row + queue row +
// auto-submit in live mode. Failures never block the invoice itself.
async function stageEfrisForSale(sale, items, paymentsArr) {
  try {
    const customer = STATE.customers.find((c) => c.id === sale.customer_id) || null;
    const { data: fiscalNoData } = await supabase.rpc("next_fiscal_invoice_number");
    const fiscalNumber = fiscalNoData || `FDN-${Date.now()}`;
    const efrisPayload = buildEfrisPayload({
      sale,
      items,
      business: STATE.business,
      customer,
      payments: paymentsArr,
      operator: STATE.appUser?.full_name,
    });
    const { data: efrisInvoice } = await supabase.from("efris_invoices").insert({
      business_id: STATE.business.id,
      sale_id: sale.id,
      fiscal_invoice_number: fiscalNumber,
      supplier_tin: STATE.business.tin,
      customer_tin: customer?.tin || null,
      customer_name: customer?.name || "Walk-in Customer",
      currency_code: sale.currency_code,
      gross_amount: sale.grand_total,
      vat_amount: sale.vat_total,
      status: "pending",
      payload_json: efrisPayload,
    }).select().single();
    if (efrisInvoice) {
      await supabase.from("efris_queue").insert({ efris_invoice_id: efrisInvoice.id, status: "pending" });
      if (STATE.business?.efris_live_enabled) {
        const fnName = STATE.business.efris_provider === "direct_s2s" ? "efris-s2s" : "efris-submit-invoice";
        const body = fnName === "efris-s2s"
          ? { action: "fiscalise_invoice", payload: { efris_invoice_id: efrisInvoice.id } }
          : { efrisInvoiceId: efrisInvoice.id };
        const { error: submitErr } = await supabase.functions.invoke(fnName, { body });
        if (submitErr) console.warn("EFRIS auto-submit failed — invoice remains queued:", submitErr.message || submitErr);
      }
    }
  } catch (e) {
    console.warn("EFRIS staging failed (invoice still recorded):", e);
  }
}

function openPaymentModal(saleId) {
  const sale = invList.find((s) => s.id === saleId);
  if (!sale) return;
  const paidSoFar = (sale.payments || []).reduce((a, p) => a + Number(p.amount_base || 0), 0);
  const balance = Math.max(0, Number(sale.grand_total_base || 0) - paidSoFar);
  openModal(`
    <div class="modal-title-row"><h3>Record Payment — ${escapeHtml(sale.sale_number || "")}</h3><button class="btn btn-ghost" data-close-modal>&times;</button></div>
    <form id="inv-pay-form">
      <p class="help-text">Balance due: <b>${fmtMoney(balance)}</b></p>
      <div class="field-row">
        <div class="field"><label>Amount</label><input id="inv-pay-amount" type="number" min="0" step="${moneyStep()}" value="${balance}" required /></div>
        <div class="field"><label>Method</label>
          <select id="inv-pay-method">
            <option value="cash">Cash</option><option value="mobile_money">Mobile Money</option>
            <option value="bank">Bank</option><option value="card">Card</option><option value="credit">Credit</option>
          </select></div>
      </div>
      <button class="btn btn-primary btn-block" type="submit">Record Payment</button>
    </form>
  `, {
    onMount: () => {
      $("inv-pay-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const amount = Number($("inv-pay-amount")?.value || 0);
        if (!(amount > 0)) { toast("Enter an amount", "error"); return; }
        const method = $("inv-pay-method")?.value || "cash";
        const { error } = await supabase.from("payments").insert({
          sale_id: sale.id, method, amount, amount_base: amount,
          currency_code: sale.currency_code, received_by: STATE.appUser?.id || null,
        });
        if (error) { toast("Failed: " + error.message, "error"); return; }
        const newPaid = paidSoFar + amount;
        const status = newPaid >= Number(sale.grand_total_base || 0) ? "paid" : "partial";
        await supabase.from("sales").update({ payment_status: status }).eq("id", sale.id);
        toast("Payment recorded", "success");
        closeModal();
        await loadInvoices();
      });
    },
  });
}

// ── Recurring schedules ───────────────────────────────────────────────
async function loadRecurring() {
  const body = $("inv-recurring-body");
  if (!body) return;
  const { data: rows } = await supabase
    .from("recurring_invoices")
    .select("*, customers(name)")
    .eq("business_id", STATE.business.id)
    .order("next_run_date", { ascending: true });
  const list = rows || [];
  if (!list.length) {
    body.innerHTML = `<div class="empty-state">No recurring schedules yet. Add one for rent, subscriptions or regular deliveries — invoices generate automatically on their due dates.</div>`;
    return;
  }
  body.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th>Customer</th><th>Description</th><th>Amount</th><th>Every</th><th>Next Run</th><th>Active</th><th></th></tr></thead>
      <tbody>
        ${list.map((r) => `<tr>
          <td>${escapeHtml(r.customers?.name || "Walk-in")}</td>
          <td>${escapeHtml(r.description || "—")}</td>
          <td>${fmtMoneyRaw(Number(r.amount || 0), r.currency_code)}</td>
          <td>${r.interval_months} mo</td>
          <td>${fmtDate(r.next_run_date)}</td>
          <td><input type="checkbox" data-rec-active="${r.id}" ${r.is_active ? "checked" : ""} /></td>
          <td><button class="btn btn-secondary btn-sm" data-rec-del="${r.id}">Delete</button></td>
        </tr>`).join("")}
      </tbody>
    </table></div>`;
  body.querySelectorAll("[data-rec-active]").forEach((cb) =>
    cb.addEventListener("change", async () => {
      await supabase.from("recurring_invoices").update({ is_active: cb.checked }).eq("id", cb.dataset.recActive);
      toast(cb.checked ? "Recurring invoice resumed" : "Recurring invoice paused", "success");
    }),
  );
  body.querySelectorAll("[data-rec-del]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this recurring schedule? Generated invoices already issued are kept.")) return;
      const { error } = await supabase.from("recurring_invoices").delete().eq("id", btn.dataset.recDel);
      if (error) { toast("Delete failed: " + error.message, "error"); return; }
      toast("Schedule deleted", "success");
      await loadRecurring();
    }),
  );
}

function openRecurringModal() {
  const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  openModal(`
    <div class="modal-title-row"><h3>New Recurring Invoice</h3><button class="btn btn-ghost" data-close-modal>&times;</button></div>
    <form id="rec-form">
      <div class="field"><label>Customer</label>
        <select id="rec-customer">
          <option value="">Walk-in Customer</option>
          ${STATE.customers.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("")}
        </select></div>
      <div class="field"><label>Description</label><input id="rec-desc" placeholder="e.g. Monthly rent — Shop 4" /></div>
      <div class="field-row">
        <div class="field"><label>Every (months)</label>
          <select id="rec-interval"><option value="1">1 month</option><option value="3">3 months</option><option value="6">6 months</option><option value="12">12 months</option></select></div>
        <div class="field"><label>First run</label><input id="rec-next" type="date" value="${tomorrow}" required /></div>
      </div>
      <div class="field"><label>Items (stock lines)</label>${itemsEditorHtml("rec")}</div>
      <p class="help-text">On each due date an invoice sale is generated from these items (stock deducts, EFRIS stages; auto-submits in live mode).</p>
      <button class="btn btn-primary btn-block" type="submit" id="rec-save-btn">Create Schedule</button>
    </form>
  `, {
    large: true,
    onMount: () => {
      const collectItems = wireItemsEditor("rec");
      $("rec-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const items = collectItems();
        if (!items.length) { toast("Add at least one item line", "error"); return; }
        const amount = items.reduce((a, it) => a + it.line_total, 0);
        const { error } = await supabase.from("recurring_invoices").insert({
          business_id: STATE.business.id,
          customer_id: $("rec-customer")?.value || null,
          description: $("rec-desc")?.value.trim() || null,
          amount,
          currency_code: STATE.business.base_currency || "UGX",
          interval_months: Number($("rec-interval")?.value || 1),
          next_run_date: $("rec-next")?.value || tomorrow,
          items,
          is_active: true,
          created_by: STATE.appUser?.id || null,
        });
        if (error) { toast("Failed: " + error.message, "error"); return; }
        toast("Recurring schedule created", "success");
        closeModal();
        await loadRecurring();
      });
    },
  });
}
