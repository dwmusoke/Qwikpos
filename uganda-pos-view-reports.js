// =====================================================================
// QWICKPOS — REPORTS VIEW (Sales, Purchases, Tax, Expenses)
// =====================================================================
import {
  supabase,
  STATE,
  $,
  qsa,
  escapeHtml,
  fmtMoney,
  fmtDate,
  sanitizeCsvValue,
  toast,
  openModal,
  closeModal,
  stockFor,
  refreshSalesAgents,
  moneyStep,
} from "./uganda-pos-core.js";
import { logAuditAction } from "./uganda-pos-view-audit.js";

function defaultRange() {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - 30);
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
  };
}

const RANGE_PRESETS = [
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["last7", "Last 7 days"],
  ["last30", "Last 30 days"],
  ["thisMonth", "This month"],
  ["lastMonth", "Last month"],
  ["ytd", "Year to date"],
];

function rangeFormHtml(id, range) {
  return `
    <div class="field-row" style="align-items:end;">
      <div class="field"><label>From</label><input type="date" id="${id}-from" value="${range.from}" /></div>
      <div class="field"><label>To</label><input type="date" id="${id}-to" value="${range.to}" /></div>
      <button class="btn btn-primary" id="${id}-run">Run Report</button>
      <button class="btn btn-secondary" id="${id}-export">Export CSV</button>
    </div>
    <div class="field-row" style="margin-top:8px;gap:6px;">
      ${RANGE_PRESETS.map(([k, label]) => `<button class="btn btn-secondary btn-sm" data-preset="${k}" data-preset-for="${id}">${label}</button>`).join("")}
    </div>`;
}

function downloadCsv(rows, header, filename) {
  const csv = [header, ...rows]
    .map((r) =>
      r.map((v) => `"${sanitizeCsvValue(v).replace(/"/g, '""')}"`).join(","),
    )
    .join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ── Shared polish helpers ────────────────────────────────────────────
function fmtDay(d) {
  return d.toISOString().slice(0, 10);
}

function presetRange(key) {
  const now = new Date();
  const daysAgo = (n) => { const d = new Date(now); d.setDate(d.getDate() - n); return d; };
  switch (key) {
    case "today": return { from: fmtDay(now), to: fmtDay(now) };
    case "yesterday": { const d = daysAgo(1); return { from: fmtDay(d), to: fmtDay(d) }; }
    case "last7": return { from: fmtDay(daysAgo(6)), to: fmtDay(now) };
    case "last30": return defaultRange();
    case "thisMonth": return { from: fmtDay(new Date(now.getFullYear(), now.getMonth(), 1)), to: fmtDay(now) };
    case "lastMonth": {
      const s = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const e = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: fmtDay(s), to: fmtDay(e) };
    }
    case "ytd": return { from: fmtDay(new Date(now.getFullYear(), 0, 1)), to: fmtDay(now) };
    default: return defaultRange();
  }
}

function wireRangePresets(prefix, onRun) {
  document
    .querySelectorAll(`[data-preset-for="${prefix}"]`)
    .forEach((btn) =>
      btn.addEventListener("click", () => {
        const r = presetRange(btn.dataset.preset);
        $(`${prefix}-from`).value = r.from;
        $(`${prefix}-to`).value = r.to;
        onRun();
      }),
    );
}

function rangeValid(prefix) {
  const from = $(`${prefix}-from`).value;
  const to = $(`${prefix}-to`).value;
  if (!from || !to || from > to) {
    toast("Choose a valid date range — From must be on or before To.", "error");
    return false;
  }
  return true;
}

// Previous window of equal length (for KPI deltas).
function prevRange(fromStr, toStr) {
  const from = new Date(fromStr + "T00:00:00");
  const to = new Date(toStr + "T00:00:00");
  const days = Math.round((to - from) / 864e5) + 1;
  const pTo = new Date(from);
  pTo.setDate(pTo.getDate() - 1);
  const pFrom = new Date(pTo);
  pFrom.setDate(pFrom.getDate() - (days - 1));
  return { from: fmtDay(pFrom), to: fmtDay(pTo) };
}

function deltaHtml(current, previous, invertGood = false) {
  if (!previous) return `<div class="delta">no prior-period data</div>`;
  const pct = ((current - previous) / previous) * 100;
  const good = invertGood ? pct < 0 : pct > 0;
  const arrow = pct > 0 ? "▲" : pct < 0 ? "▼" : "■";
  const cls = pct === 0 ? "" : good ? " up" : " down";
  return `<div class="delta${cls}">${arrow} ${Math.abs(pct).toFixed(1)}% vs prev period</div>`;
}

function trendBarsHtml(dayTotals, formatVal) {
  const entries = Object.entries(dayTotals).sort();
  if (!entries.length) return '<div class="empty-state">No data in this range.</div>';
  const max = Math.max(...entries.map(([, v]) => v), 1);
  return `
    <div style="display:flex;align-items:flex-end;gap:2px;height:120px;">
      ${entries.map(([d, v]) => `<div title="${d}: ${escapeHtml(formatVal(v))}" style="flex:1;background:var(--brand);opacity:.85;border-radius:2px 2px 0 0;min-height:2px;height:${Math.max(2, (v / max) * 100)}%;"></div>`).join("")}
    </div>
    <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-top:4px;"><span>${entries[0][0]}</span><span>${entries[entries.length - 1][0]}</span></div>`;
}

function sharePct(part, total) {
  return total > 0 ? ((part / total) * 100).toFixed(1) + "%" : "—";
}

function downloadVatWorkbook(d) {
  if (!d) { toast("Run the tax report first", "error"); return; }
  const money = (v) => Number(v || 0).toFixed(2);
  const catRows = Object.entries(d.groups || {}).map(([code, g]) => [
    code,
    `${STATE.taxCategories.find((x) => x.code === code)?.rate || 0}%`,
    g.items || 0,
    money(g.net),
    money(g.vat),
    money(g.gross),
  ]);
  const expRows = (d.expenses || []).map((e) => [
    e.expense_date || "",
    e.category || "",
    e.description || "",
    e.payment_method || "",
    money(e.amount_base ?? e.amount),
  ]);
  const table = (head, rows) =>
    `<table><tr>${head.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(String(c ?? ""))}</td>`).join("")}</tr>`).join("")}</table>`;
  const html = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="UTF-8"><style>body{font-family:Calibri,sans-serif}table{border-collapse:collapse;margin-bottom:18px}td,th{border:1px solid #999;padding:4px 8px;text-align:left}th{background:#eee}</style></head><body>
  <h2>VAT Report — ${escapeHtml(STATE.business.name || "")}</h2>
  <p>Period: ${escapeHtml(d.from)} to ${escapeHtml(d.to)} · Generated ${new Date().toLocaleString("en-UG")}</p>
  <h3>Output VAT by Category</h3>
  ${table(["Category", "Rate", "Items", "Net Amount", "VAT Amount", "Gross Amount"], catRows)}
  <h3>Summary</h3>
  <table>
    <tr><td>Output VAT collected</td><td>${money(d.totalVat)}</td></tr>
    <tr><td>Less: Input VAT claimed</td><td>Not tracked in POS — from supplier invoices</td></tr>
    <tr><td><b>Net VAT payable (before input credits)</b></td><td><b>${money(d.totalVat)}</b></td></tr>
    <tr><td>Net sales (excl. VAT)</td><td>${money(d.totalNet)}</td></tr>
    <tr><td>Gross sales (incl. VAT)</td><td>${money(d.totalGross)}</td></tr>
    <tr><td>Memo: Expenses in period (base ccy)</td><td>${money(d.totalExpenses)}</td></tr>
  </table>
  <h3>Expenses in Period (memo — input VAT not netted)</h3>
  ${table(["Date", "Category", "Description", "Method", "Amount (base)"], expRows)}
  <p>Estimate only — consult your tax advisor for the official URA VAT return.</p>
  </body></html>`;
  const blob = new Blob(["\ufeff" + html], { type: "application/vnd.ms-excel" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `vat-return-${d.from}-to-${d.to}.xls`;
  a.click();
  URL.revokeObjectURL(url);
}

export async function renderReports(root) {
  const range = defaultRange();
  let activeTab = "sales";

  root.innerHTML = `
    <div class="page-header">
      <div class="page-header-info"><h1>Reports</h1><p>Sales, purchases, tax and expense insights</p></div>
    </div>
    <div class="notif-filters" id="report-tabs">
      <button class="chip active" data-tab="sales">Sales Analysis</button>
      <button class="chip" data-tab="purchases">Purchase Analysis</button>
      <button class="chip" data-tab="tax">Tax (VAT) Report</button>
      <button class="chip" data-tab="expenses">Expense Report</button>
      <button class="chip" data-tab="items">Items Report</button>
      <button class="chip" data-tab="productsell">Product Sell Report</button>
      <button class="chip" data-tab="prodpurchase">Product Purchase Report</button>
      <button class="chip" data-tab="purchpay">Purchase Payment Report</button>
      <button class="chip" data-tab="sellpay">Sell Payment Report</button>
      <button class="chip" data-tab="stock">Stock Report</button>
      <button class="chip" data-tab="adjustments">Stock Adjustment Report</button>
      <button class="chip" data-tab="trending">Trending Products</button>
      <button class="chip" data-tab="custgroups">Customer Groups Report</button>
      <button class="chip" data-tab="purchsale">Purchase &amp; Sale</button>
      <button class="chip" data-tab="register">Register Report</button>
      <button class="chip" data-tab="agents">Sales Reps &amp; Commissions</button>
      <button class="chip" data-tab="contacts">Supplier &amp; Customer Report</button>
      <button class="chip" data-tab="paymentaccount">Payment Account Report</button>
      <button class="chip" data-tab="staff">Service Staff Report</button>
    </div>
    <div id="report-content"></div>
  `;

  root.querySelectorAll("#report-tabs .chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      root
        .querySelectorAll("#report-tabs .chip")
        .forEach((c) => c.classList.toggle("active", c === btn));
      renderTab();
    });
  });

  await renderTab();

  async function renderTab() {
    const content = $("report-content");
    const r = defaultRange();
    if (activeTab === "sales") await renderSalesTab(content, r);
    else if (activeTab === "purchases") await renderPurchasesTab(content, r);
    else if (activeTab === "tax") await renderTaxTab(content, r);
    else if (activeTab === "expenses") await renderExpensesTab(content, r);
    else if (activeTab === "items") await renderItemsReport(content);
    else if (activeTab === "productsell") await renderProductSellReport(content, r);
    else if (activeTab === "prodpurchase") await renderProductPurchaseReport(content, r);
    else if (activeTab === "purchpay") await renderPurchasePaymentsReport(content, r);
    else if (activeTab === "sellpay") await renderSellPaymentsReport(content, r);
    else if (activeTab === "stock") await renderStockReport(content);
    else if (activeTab === "adjustments") await renderAdjustmentsReport(content, r);
    else if (activeTab === "trending") await renderTrendingReport(content, r);
    else if (activeTab === "custgroups") await renderCustomerGroupsReport(content, r);
    else if (activeTab === "purchsale") await renderPurchaseSaleReport(content, r);
    else if (activeTab === "register") await renderRegisterReport(content, r);
    else if (activeTab === "agents") await renderAgentsReport(content, r);
    else if (activeTab === "contacts") await renderContactsReport(content);
    else if (activeTab === "paymentaccount") await renderPaymentAccountReport(content, r);
    else if (activeTab === "staff") await renderServiceStaffReport(content, r);
  }
}

// ── SALES ANALYSIS ───────────────────────────────────────────────────
async function renderSalesTab(output, range) {
  output.innerHTML = `
    <div class="card">${rangeFormHtml("sales", range)}</div>
    <div id="sales-output"><div class="empty-state">Crunching numbers…</div></div>`;

  let lastSales = [];

  $("sales-run").addEventListener("click", () => load());
  $("sales-export").addEventListener("click", () => { exportSales(); });
  wireRangePresets("sales", () => load());
  await load();

  async function load() {
    const from = $("sales-from").value;
    const to = $("sales-to").value;
    if (!rangeValid("sales")) return;
    const out = $("sales-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;

    // Server-side aggregates (v23): summaries/series/breakdowns come from
    // Postgres; only the latest-100 transaction rows are fetched for the
    // table. Export refetches the full light-column list on demand.
    const bizId = STATE.business.id;
    const fromTs = `${from}T00:00:00`;
    const toTs = `${to}T23:59:59`;
    const prev = prevRange(from, to);
    const [
      { data: summary },
      { data: series },
      { data: byMethod },
      { data: byCashier },
      { data: byProduct },
      { data: byBranch },
      { data: prevSummary },
      { data: txnRows },
    ] = await Promise.all([
      supabase.rpc("sales_summary", { p_business_id: bizId, p_from: fromTs, p_to: toTs }),
      supabase.rpc("sales_daily_series", { p_business_id: bizId, p_from: fromTs, p_to: toTs }),
      supabase.rpc("sales_by_payment_method", { p_business_id: bizId, p_from: fromTs, p_to: toTs }),
      supabase.rpc("sales_by_cashier", { p_business_id: bizId, p_from: fromTs, p_to: toTs }),
      supabase.rpc("sales_by_product", { p_business_id: bizId, p_from: fromTs, p_to: toTs, p_limit: 8, p_sort: "revenue" }),
      supabase.rpc("sales_by_branch", { p_business_id: bizId, p_from: fromTs, p_to: toTs }),
      supabase.rpc("sales_summary", { p_business_id: bizId, p_from: `${prev.from}T00:00:00`, p_to: `${prev.to}T23:59:59` }),
      supabase
        .from("sales")
        .select("sale_number, created_at, currency_code, vat_total, exchange_rate, grand_total_base, payment_status")
        .eq("business_id", bizId)
        .neq("status", "voided")
        .neq("sale_type", "quotation")
        .gte("created_at", fromTs)
        .lte("created_at", toTs)
        .order("created_at", { ascending: false })
        .limit(100),
    ]);

    const S = summary || {};
    const totalSales = Number(S.total_sales || 0);
    const totalVat = Number(S.total_vat || 0);
    const totalDiscount = Number(S.total_discount || 0);
    const txnCount = Number(S.txn_count || 0);
    const itemsSold = Number(S.items_sold || 0);
    const netSales = totalSales - totalVat;
    const prevTotal = Number(prevSummary?.total_sales || 0);

    lastSales = txnRows || [];

    const paymentTotals = {};
    (byMethod || []).forEach((r) => {
      paymentTotals[r.method] = { amt: Number(r.amount || 0), count: Number(r.payment_count || 0) };
    });
    const paymentsGrandTotal = Object.values(paymentTotals).reduce((a, t) => a + t.amt, 0);

    const topProducts = (byProduct || []).map((r) => [
      r.product_name,
      { qty: Number(r.qty || 0), revenue: Number(r.revenue || 0) },
    ]);

    const cashierRanking = (byCashier || []).map((r) => ({
      name: r.cashier_name || "Unknown",
      txns: Number(r.txns || 0),
      revenue: Number(r.revenue || 0),
      items: Number(r.items || 0),
    }));
    const medal = ["🥇", "🥈", "🥉"];

    const dayTotals = {};
    (series || []).forEach((r) => {
      dayTotals[String(r.day).slice(0, 10)] = Number(r.revenue || 0);
    });

    const branchRanking = (byBranch || []).map((r) => ({
      name: r.branch_name || "Main Branch",
      txns: Number(r.txns || 0),
      revenue: Number(r.revenue || 0),
    }));

    out.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-content"><div class="label">Total Sales</div><div class="value">${fmtMoney(totalSales)}</div>${deltaHtml(totalSales, prevTotal)}<div class="delta">${txnCount} transactions</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Net Sales (excl. VAT)</div><div class="value">${fmtMoney(netSales)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">VAT Collected</div><div class="value">${fmtMoney(totalVat)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Discounts Given</div><div class="value">${fmtMoney(totalDiscount)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Avg. Sale Value</div><div class="value">${fmtMoney(txnCount ? totalSales / txnCount : 0)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Items Sold</div><div class="value">${itemsSold.toLocaleString()}</div></div></div>
      </div>
      <div class="card">
        <div class="card-title">Daily Sales</div>
        ${trendBarsHtml(dayTotals, (v) => fmtMoney(v))}
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Top Products by Revenue</div>
          ${
            topProducts.length
              ? topProducts
                  .map(
                    ([name, d]) => `
            <div class="summary-row"><span>${escapeHtml(name)} <span class="text-muted">(${d.qty})</span></span><span>${fmtMoney(d.revenue)} <span class="text-muted">(${sharePct(d.revenue, totalSales)})</span></span></div>`,
                  )
                  .join("")
              : '<div class="empty-state">No sales in this range.</div>'
          }
        </div>
        <div class="card">
          <div class="card-title">Payments by Method</div>
          ${
            Object.entries(paymentTotals).length
              ? Object.entries(paymentTotals)
                  .map(
                    ([m, t]) => `
              <div class="summary-row"><span style="text-transform:capitalize;">${escapeHtml(m.replace("_", " "))} <span class="text-muted">(${t.count}×)</span></span><span>${fmtMoney(t.amt)} <span class="text-muted">(${sharePct(t.amt, paymentsGrandTotal)})</span></span></div>`,
                  )
                  .join("")
              : '<div class="empty-state">No payments in this range.</div>'
          }
        </div>
      </div>
      ${branchRanking.length > 1 ? `
      <div class="card">
        <div class="card-title">Sales by Branch</div>
        ${branchRanking.map((b) => `
          <div class="summary-row"><span>${escapeHtml(b.name)} <span class="text-muted">(${b.txns} txns)</span></span><span>${fmtMoney(b.revenue)} <span class="text-muted">(${sharePct(b.revenue, totalSales)})</span></span></div>`).join("")}
      </div>` : ""}
      <div class="card">
        <div class="card-title">Cashier Performance</div>
        ${
          cashierRanking.length
            ? `
        <div class="table-wrap"><table>
          <thead><tr><th>Rank</th><th>Cashier</th><th>Transactions</th><th>Items Sold</th><th>Total Sales</th><th>Avg. Sale</th></tr></thead>
          <tbody>
            ${cashierRanking
              .map(
                (c, i) => `
              <tr><td>${medal[i] || `#${i + 1}`}</td><td><b>${escapeHtml(c.name)}</b></td><td>${c.txns}</td><td>${c.items}</td><td>${fmtMoney(c.revenue)}</td><td>${fmtMoney(c.txns ? c.revenue / c.txns : 0)}</td></tr>`,
              )
              .join("")}
          </tbody></table></div>`
            : '<div class="empty-state">No sales in this range.</div>'
        }
      </div>
      <div class="card">
        <div class="card-title">Transactions (${txnCount})</div>
        ${txnCount > 100 ? `<div class="help-text">Showing latest 100 of ${txnCount} — Export CSV for the full list.</div>` : ""}
        <div class="table-wrap" style="max-height:360px; overflow-y:auto;"><table>
          <thead><tr><th>Invoice</th><th>Date</th><th>Currency</th><th>VAT</th><th>Total</th><th>Status</th></tr></thead>
          <tbody>
            ${lastSales
              .slice(0, 100)
              .map(
                (s) => `
              <tr><td>${escapeHtml(s.sale_number)}</td><td>${fmtDate(s.created_at)}</td><td>${escapeHtml(s.currency_code)}</td>
              <td>${fmtMoney(Number(s.vat_total) * Number(s.exchange_rate || 1))}</td><td>${fmtMoney(s.grand_total_base)}</td>
              <td><span class="badge ${s.payment_status === "paid" ? "badge-green" : "badge-yellow"}">${escapeHtml(s.payment_status)}</span></td></tr>`,
              )
              .join("")}
          </tbody></table></div>
      </div>`;
  }

  async function exportSales() {
    if (!rangeValid("sales")) return;
    const from = $("sales-from").value;
    const to = $("sales-to").value;
    const { data: all } = await supabase
      .from("sales")
      .select("sale_number, created_at, currency_code, subtotal, discount_total, vat_total, grand_total_base, payment_status")
      .eq("business_id", STATE.business.id)
      .neq("status", "voided")
      .neq("sale_type", "quotation")
      .gte("created_at", `${from}T00:00:00`)
      .lte("created_at", `${to}T23:59:59`)
      .order("created_at", { ascending: false });
    downloadCsv(
      (all || []).map((s) => [
        s.sale_number,
        s.created_at,
        s.currency_code,
        s.subtotal,
        s.discount_total,
        s.vat_total,
        s.grand_total_base,
        s.payment_status,
      ]),
      [
        "Invoice",
        "Date",
        "Currency",
        "Subtotal",
        "Discount",
        "VAT",
        "Total (base)",
        "Status",
      ],
      `sales-report-${from}-to-${to}.csv`,
    );
  }
}


// ── PURCHASE ANALYSIS ────────────────────────────────────────────────
async function renderPurchasesTab(output, range) {
  output.innerHTML = `
    <div class="card">${rangeFormHtml("purchases", range)}</div>
    <div id="purchases-output"><div class="empty-state">Loading…</div></div>`;

  let lastPOs = [];

  $("purchases-run").addEventListener("click", () => load());
  $("purchases-export").addEventListener("click", () => {
    if (!lastPOs.length) {
      load().then(exportPurchases);
      return;
    }
    exportPurchases();
  });
  wireRangePresets("purchases", () => load());
  await load();

  async function load() {
    const from = $("purchases-from").value;
    const to = $("purchases-to").value;
    if (!rangeValid("purchases")) return;
    const out = $("purchases-output");
    out.innerHTML = `<div class="empty-state">Loading…</div>`;

    // Direct PO fetch (items embedded). The previous query filtered on
    // the embedded purchase_orders relation without !inner, which
    // PostgREST does not apply as a filter.
    const fetchPOs = async (f, t) => {
      const { data } = await supabase
        .from("purchase_orders")
        .select("*, supplier:suppliers(name), items:purchase_order_items(*)")
        .eq("business_id", STATE.business.id)
        .gte("created_at", `${f}T00:00:00`)
        .lte("created_at", `${t}T23:59:59`)
        .order("created_at", { ascending: false });
      return (data || []).map((po) => ({
        ...po,
        totalCost: (po.items || []).reduce(
          (a, it) => a + Number(it.quantity || 0) * Number(it.unit_cost || 0),
          0,
        ),
        totalQty: (po.items || []).reduce((a, it) => a + Number(it.quantity || 0), 0),
      }));
    };

    lastPOs = await fetchPOs(from, to);
    const prev = prevRange(from, to);
    const prevPOs = await fetchPOs(prev.from, prev.to);
    const prevTotalPurchases = prevPOs.reduce((a, po) => a + po.totalCost, 0);

    const totalPurchases = lastPOs.reduce((a, po) => a + po.totalCost, 0);
    const totalItems = lastPOs.reduce((a, po) => a + po.totalQty, 0);
    const receivedPOs = lastPOs.filter((po) => po.status === "received");
    const pendingPOs = lastPOs.filter(
      (po) => po.status === "draft" || po.status === "ordered",
    );

    const supplierTally = {};
    lastPOs.forEach((po) => {
      const sName = po.supplier?.name || "Unknown";
      if (!supplierTally[sName])
        supplierTally[sName] = { name: sName, orders: 0, total: 0 };
      supplierTally[sName].orders += 1;
      supplierTally[sName].total += po.totalCost;
    });
    const supplierRanking = Object.values(supplierTally).sort(
      (a, b) => b.total - a.total,
    );

    const statusTally = {};
    lastPOs.forEach((po) => {
      const st = po.status || "draft";
      if (!statusTally[st]) statusTally[st] = { count: 0, total: 0 };
      statusTally[st].count += 1;
      statusTally[st].total += po.totalCost;
    });

    out.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-content"><div class="label">Total Purchases</div><div class="value">${fmtMoney(totalPurchases)}</div>${deltaHtml(totalPurchases, prevTotalPurchases)}<div class="delta">${lastPOs.length} purchase orders</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Avg. PO Value</div><div class="value">${fmtMoney(lastPOs.length ? totalPurchases / lastPOs.length : 0)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Items Ordered</div><div class="value">${totalItems.toLocaleString()}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Received</div><div class="value">${receivedPOs.length}</div><div class="delta badge badge-green">completed · ${sharePct(receivedPOs.length, lastPOs.length)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Pending</div><div class="value">${pendingPOs.length}</div><div class="delta badge badge-yellow">awaiting delivery</div></div></div>
      </div>
      <div class="grid-2">
      <div class="card">
        <div class="card-title">Purchases by Supplier</div>
        ${
          supplierRanking.length
            ? supplierRanking
                .map(
                  (s) => `
          <div class="summary-row"><span>${escapeHtml(s.name)} <span class="text-muted">(${s.orders} orders)</span></span><span>${fmtMoney(s.total)} <span class="text-muted">(${sharePct(s.total, totalPurchases)})</span></span></div>`,
                )
                .join("")
            : '<div class="empty-state">No purchase orders in this range.</div>'
        }
      </div>
      <div class="card">
        <div class="card-title">Orders by Status</div>
        ${Object.entries(statusTally).sort((a, b) => b[1].total - a[1].total).map(([st, t]) => `
          <div class="summary-row"><span style="text-transform:capitalize;">${escapeHtml(st)} <span class="text-muted">(${t.count})</span></span><span>${fmtMoney(t.total)} <span class="text-muted">(${sharePct(t.total, totalPurchases)})</span></span></div>`).join("") || '<div class="empty-state">No purchase orders in this range.</div>'}
      </div>
      </div>
      <div class="card">
        <div class="card-title">Purchase Orders (${lastPOs.length})</div>
        <div class="table-wrap" style="max-height:360px; overflow-y:auto;"><table>
          <thead><tr><th>PO #</th><th>Date</th><th>Supplier</th><th>Items</th><th>Total Cost</th><th>Status</th></tr></thead>
          <tbody>
            ${lastPOs
              .map(
                (po) => `
              <tr>
                <td>${escapeHtml(po.po_number || "—")}</td>
                <td>${fmtDate(po.created_at)}</td>
                <td>${escapeHtml(po.supplier?.name || "—")}</td>
                <td>${po.totalQty}</td>
                <td>${fmtMoney(po.totalCost)}</td>
                <td><span class="badge ${po.status === "received" ? "badge-green" : po.status === "cancelled" ? "badge-red" : "badge-yellow"}">${escapeHtml(po.status)}</span></td>
              </tr>`,
              )
              .join("")}
          </tbody></table></div>
      </div>`;
  }

  function exportPurchases() {
    downloadCsv(
      lastPOs.map((po) => [
        po.po_number,
        po.created_at,
        po.supplier?.name || "",
        po.totalQty,
        po.totalCost,
        po.status,
      ]),
      ["PO #", "Date", "Supplier", "Items", "Total Cost", "Status"],
      `purchase-report-${$("purchases-from").value}-to-${$("purchases-to").value}.csv`,
    );
  }
}

// ── TAX (VAT) REPORT ─────────────────────────────────────────────────
async function renderTaxTab(output, range) {
  output.innerHTML = `
    <div class="card">${rangeFormHtml("tax", range)}
      <button class="btn btn-secondary btn-sm" id="tax-workbook-btn" style="margin-top:8px;">📊 VAT Workbook (.xls)</button>
    </div>
    <div id="tax-output"><div class="empty-state">Loading…</div></div>`;

  let lastTaxRows = [];
  let lastTaxData = null;

  $("tax-run").addEventListener("click", () => load());
  $("tax-export").addEventListener("click", () => {
    load().then(() => {
      downloadCsv(
        lastTaxRows,
        ["Category", "Rate", "Items", "Net Amount", "VAT Amount", "Gross Amount"],
        `tax-report-${$("tax-from").value}-to-${$("tax-to").value}.csv`,
      );
    });
  });
  $("tax-workbook-btn")?.addEventListener("click", () => { load().then(() => downloadVatWorkbook(lastTaxData)); });
  wireRangePresets("tax", () => load());
  await load();

  async function load() {
    const from = $("tax-from").value;
    const to = $("tax-to").value;
    if (!rangeValid("tax")) return;
    const out = $("tax-output");
    out.innerHTML = `<div class="empty-state">Loading…</div>`;

    const [{ data: taxRows, error: salesErr }, { data: expenses, error: expErr }] = await Promise.all([
      supabase.rpc("tax_by_category", {
        p_business_id: STATE.business.id,
        p_from: `${from}T00:00:00`,
        p_to: `${to}T23:59:59`,
      }),
      supabase
        .from("expenses")
        .select("amount, amount_base, currency_code, category, expense_date, description, payment_method")
        .eq("business_id", STATE.business.id)
        .gte("expense_date", from)
        .lte("expense_date", to),
    ]);
    if (salesErr) console.warn("tax_by_category RPC failed (run v23 migration?):", salesErr.message || salesErr);

    if (expErr && (expErr.code === "42P01" || expErr.message?.includes("does not exist") || expErr.message?.includes("schema cache"))) {
      console.warn("Expenses table not found — tax report will exclude input VAT.");
    }

    // Server-side grouping by tax category (v23) from stored per-line
    // VAT snapshots (rate-derived fallback for legacy rows in SQL).
    const taxGroups = {};
    (taxRows || []).forEach((r) => {
      taxGroups[r.code] = {
        net: Number(r.net || 0),
        vat: Number(r.vat || 0),
        gross: Number(r.gross || 0),
        items: Number(r.items || 0),
        qty: Number(r.qty || 0),
      };
    });

    const totalVatSales = Object.values(taxGroups).reduce(
      (a, g) => a + g.vat,
      0,
    );
    const totalNetSales = Object.values(taxGroups).reduce(
      (a, g) => a + g.net,
      0,
    );
    const totalGrossSales = Object.values(taxGroups).reduce(
      (a, g) => a + g.gross,
      0,
    );

    // Memo only: expenses have no VAT split in this schema, so they are
    // NOT netted against output VAT (see Summary note). Base-currency sum.
    const totalExpenses = (expenses || []).reduce(
      (a, e) => a + Number(e.amount_base ?? e.amount ?? 0),
      0,
    );

    lastTaxData = { from, to, groups: taxGroups, totalVat: totalVatSales, totalNet: totalNetSales, totalGross: totalGrossSales, totalExpenses, expenses: expenses || [] };
    lastTaxRows = Object.entries(taxGroups).map(([code, g]) => [
      code,
      `${STATE.taxCategories.find((t) => t.code === code)?.rate || 0}%`,
      g.items || 0,
      g.net.toFixed(2),
      g.vat.toFixed(2),
      g.gross.toFixed(2),
    ]);

    out.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-content"><div class="label">Output VAT (Sales)</div><div class="value">${fmtMoney(totalVatSales)}</div><div class="delta">collected from customers</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Net Sales (excl. VAT)</div><div class="value">${fmtMoney(totalNetSales)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Gross Sales (incl. VAT)</div><div class="value">${fmtMoney(totalGrossSales)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Total Expenses</div><div class="value">${fmtMoney(totalExpenses)}</div><div class="delta">memo — not netted</div></div></div>
      </div>
      <div class="card">
        <div class="card-title">VAT by Tax Category</div>
        <div class="table-wrap"><table>
          <thead><tr><th>Category</th><th>Rate</th><th>Items</th><th>Net Amount</th><th>VAT Amount</th><th>Gross Amount</th></tr></thead>
          <tbody>
            ${Object.entries(taxGroups).length ? Object.entries(taxGroups)
              .map(([code, g]) => {
                const rate =
                  STATE.taxCategories.find((t) => t.code === code)?.rate || 0;
                return `<tr>
                <td><b>${escapeHtml(code)}</b></td>
                <td>${rate}%</td>
                <td>${g.items || 0}</td>
                <td>${fmtMoney(g.net)}</td>
                <td>${fmtMoney(g.vat)}</td>
                <td>${fmtMoney(g.gross)}</td>
              </tr>`;
              })
              .join("") : '<tr><td colspan="6"><div class="empty-state">No sales in this range.</div></td></tr>'}
          </tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-title">Summary</div>
        <div class="summary-row"><span>Total Output VAT (collected)</span><span><b>${fmtMoney(totalVatSales)}</b></span></div>
        <div class="summary-row"><span>Less: Input VAT claimed</span><span class="text-muted">not tracked in POS</span></div>
        <div class="summary-row"><span>Memo: Expenses in period (base ccy)</span><span>${fmtMoney(totalExpenses)}</span></div>
        <div class="summary-row" style="font-weight:700; border-top: 2px solid var(--border); padding-top:12px; margin-top:8px;">
          <span>Net VAT Payable (before input credits)</span><span>${fmtMoney(totalVatSales)}</span></div>
        <p class="help-text" style="margin-top:12px;">⚠️ Estimate only — consult your tax advisor for the official URA VAT return. Purchase items and expenses don't record a VAT split here, so input credits must be computed from supplier invoices outside the POS and deducted before filing.</p>
      </div>`;
  }
}

// ── EXPENSE REPORT ──────────────────────────────────────────────────
async function renderExpensesTab(output, range) {
  output.innerHTML = `
    <div class="card">${rangeFormHtml("expenses", range)}</div>
    <div id="expenses-output"><div class="empty-state">Loading…</div></div>`;

  let lastExpenses = [];

  $("expenses-run").addEventListener("click", () => load());
  $("expenses-export").addEventListener("click", () => {
    if (!lastExpenses.length) { load().then(exportExpenses); return; }
    exportExpenses();
  });
  wireRangePresets("expenses", () => load());
  await load();

  async function load() {
    const from = $("expenses-from").value;
    const to = $("expenses-to").value;
    if (!rangeValid("expenses")) return;
    const out = $("expenses-output");
    out.innerHTML = `<div class="empty-state">Loading…</div>`;

    const { data: expenses, error } = await supabase
      .from("expenses")
      .select("*")
      .eq("business_id", STATE.business.id)
      .gte("expense_date", from)
      .lte("expense_date", to)
      .order("expense_date", { ascending: false });

    if (error) {
      out.innerHTML = `<div class="empty-state">Could not load expenses (${escapeHtml(error.message || "database error")}). If the expenses table is missing, apply the migrations in <code>supabase/migrations/</code> (expenses is created by v2).</div>`;
      return;
    }

    lastExpenses = expenses || [];

    if (!lastExpenses.length) {
      out.innerHTML = `<div class="empty-state"><div class="big-icon">📭</div>No expenses recorded in this date range.</div>`;
      return;
    }

    const totalExpenses = lastExpenses.reduce((a, e) => a + Number(e.amount_base || e.amount || 0), 0);
    const avgExpense = totalExpenses / lastExpenses.length;

    const prevExp = prevRange(from, to);
    const { data: prevExpenses } = await supabase
      .from("expenses")
      .select("amount_base, amount")
      .eq("business_id", STATE.business.id)
      .gte("expense_date", prevExp.from)
      .lte("expense_date", prevExp.to);
    const prevTotalExpenses = (prevExpenses || []).reduce(
      (a, e) => a + Number(e.amount_base ?? e.amount ?? 0),
      0,
    );

    const expDayTotals = {};
    lastExpenses.forEach((e) => {
      const d = String(e.expense_date || e.created_at || "").slice(0, 10);
      if (d) expDayTotals[d] = (expDayTotals[d] || 0) + Number(e.amount_base || e.amount || 0);
    });

    const categoryTotals = {};
    lastExpenses.forEach((e) => {
      const cat = e.category || "Other";
      categoryTotals[cat] = (categoryTotals[cat] || 0) + Number(e.amount_base || e.amount || 0);
    });
    const catRanking = Object.entries(categoryTotals).sort((a, b) => b[1] - a[1]);
    const topCat = catRanking[0];
    const maxCatAmt = topCat ? topCat[1] : 1;

    const methodTotals = {};
    lastExpenses.forEach((e) => {
      const m = e.payment_method || "cash";
      methodTotals[m] = (methodTotals[m] || 0) + Number(e.amount_base || e.amount || 0);
    });
    const methodRanking = Object.entries(methodTotals).sort((a, b) => b[1] - a[1]);

    const maxMethodAmt = methodRanking.length ? methodRanking[0][1] : 1;

    out.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-content"><div class="label">Total Expenses</div><div class="value">${fmtMoney(totalExpenses)}</div>${deltaHtml(totalExpenses, prevTotalExpenses, true)}<div class="delta">${lastExpenses.length} entries</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Avg. Expense</div><div class="value">${fmtMoney(avgExpense)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Top Category</div><div class="value">${topCat ? fmtMoney(topCat[1]) : "—"}</div><div class="delta">${topCat ? topCat[0] : "—"}</div></div></div>
      </div>

      <div class="card">
        <div class="card-title">Daily Expenses</div>
        ${trendBarsHtml(expDayTotals, (v) => fmtMoney(v))}
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-title">Expenses by Category</div>
          <div class="category-bars">
            ${catRanking.map(([cat, amt]) => {
              const pct = totalExpenses > 0 ? ((amt / totalExpenses) * 100) : 0;
              return `
              <div class="cat-bar-row">
                <div class="cat-bar-label"><span class="cat-bar-name">${escapeHtml(cat)}</span><span class="cat-bar-amt">${fmtMoney(amt)}</span></div>
                <div class="cat-bar-track"><div class="cat-bar-fill" style="width:${pct}%"></div></div>
                <div class="cat-bar-meta">${pct.toFixed(1)}% of total</div>
              </div>`;
            }).join("")}
          </div>
        </div>
        <div class="card">
          <div class="card-title">By Payment Method</div>
          <div class="category-bars">
            ${methodRanking.map(([m, amt]) => {
              const pct = totalExpenses > 0 ? ((amt / totalExpenses) * 100) : 0;
              return `
              <div class="cat-bar-row">
                <div class="cat-bar-label"><span class="cat-bar-name" style="text-transform:capitalize;">${escapeHtml(m)}</span><span class="cat-bar-amt">${fmtMoney(amt)}</span></div>
                <div class="cat-bar-track"><div class="cat-bar-fill method-fill" style="width:${pct}%"></div></div>
                <div class="cat-bar-meta">${pct.toFixed(1)}% of total</div>
              </div>`;
            }).join("")}
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Expense Details</div>
        <div class="table-wrap" style="max-height:400px; overflow-y:auto;">
          <table>
            <thead><tr><th>Date</th><th>Category</th><th>Description</th><th>Method</th><th style="text-align:right;">Amount</th></tr></thead>
            <tbody>
              ${lastExpenses.map((e) => `
                <tr>
                  <td>${fmtDate(e.expense_date || e.created_at)}</td>
                  <td><span class="badge badge-gray">${escapeHtml(e.category || "—")}</span></td>
                  <td>${escapeHtml(e.description || "—")}</td>
                  <td style="text-transform:capitalize;">${escapeHtml(e.payment_method || "cash")}</td>
                  <td style="text-align:right;font-weight:600;">${fmtMoney(Number(e.amount_base || e.amount || 0))}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function exportExpenses() {
    downloadCsv(
      lastExpenses.map((e) => [
        e.expense_date || e.created_at,
        e.category,
        e.description,
        e.payment_method,
        e.amount_base || e.amount,
        e.currency_code,
      ]),
      ["Date", "Category", "Description", "Method", "Amount", "Currency"],
      `expense-report-${$("expenses-from").value}-to-${$("expenses-to").value}.csv`,
    );
  }
}

// ── v29 REPORT SUITE ─────────────────────────────────────────────────
// Shared helpers for the additional reports. Money is base currency.

function kpiCard(label, value, delta = "", color = "") {
  return `<div class="kpi-card"><div class="kpi-content"><div class="label">${label}</div><div class="value" ${color ? `style="color:${color};"` : ""}>${value}</div>${delta ? `<div class="delta">${delta}</div>` : ""}</div></div>`;
}

function rangedReportShell(output, prefix, range, title) {
  output.innerHTML = `
    <div class="card">${rangeFormHtml(prefix, range)}</div>
    <div id="${prefix}-output"><div class="empty-state">Crunching numbers…</div></div>`;
}

function wireRanged(prefix, load, onExport) {
  $(`${prefix}-run`).addEventListener("click", () => load());
  $(`${prefix}-export`).addEventListener("click", () => onExport && onExport());
  wireRangePresets(prefix, () => load());
  return load();
}

function readRange(prefix) {
  if (!rangeValid(prefix)) return null;
  return { from: $(`${prefix}-from`).value, to: $(`${prefix}-to`).value };
}

function rpcRange(prefix) {
  const r = readRange(prefix);
  if (!r) return null;
  return { ...r, fromTs: `${r.from}T00:00:00`, toTs: `${r.to}T23:59:59` };
}

// ── Items Report ─────────────────────────────────────────────────────
async function renderItemsReport(output) {
  const rows = [...(STATE.products || [])]
    .map((p) => {
      const stock = Number(stockFor(p.id) || 0);
      return {
        name: p.name, sku: p.sku || "", barcode: p.barcode || "",
        category: STATE.categories.find((c) => c.id === p.category_id)?.name || "—",
        unit: p.unit || "pc", stock,
        cost: Number(p.cost_price || 0), price: Number(p.selling_price || 0),
        wholesale: p.wholesale_price != null ? Number(p.wholesale_price) : null,
        valueCost: stock * Number(p.cost_price || 0),
        valueRetail: stock * Number(p.selling_price || 0),
        low: stock <= Number(p.reorder_level || 0),
      };
    })
    .sort((a, b) => b.valueCost - a.valueCost);
  const totalCost = rows.reduce((a, r) => a + r.valueCost, 0);
  const totalRetail = rows.reduce((a, r) => a + r.valueRetail, 0);
  const lowCount = rows.filter((r) => r.low).length;
  output.innerHTML = `
    <div class="kpi-grid" style="margin-bottom:16px;">
      ${kpiCard("Products", rows.length)}
      ${kpiCard("Stock Value (at cost)", fmtMoney(totalCost))}
      ${kpiCard("Stock Value (at selling)", fmtMoney(totalRetail))}
      ${kpiCard("Low Stock", lowCount, "", lowCount ? "var(--danger)" : "")}
    </div>
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">Items
        <button class="btn btn-secondary btn-sm" id="items-export">Export CSV</button></div>
      <div class="table-wrap" style="max-height:560px;overflow-y:auto;"><table>
        <thead><tr><th>Product</th><th>SKU</th><th>Category</th><th>Stock</th><th>Cost</th><th>Price</th><th>Wholesale</th><th>Value (cost)</th></tr></thead>
        <tbody>${rows.length ? rows.map((r) => `<tr>
          <td><b>${escapeHtml(r.name)}</b>${r.low ? ' <span class="badge badge-red">low</span>' : ""}</td>
          <td>${escapeHtml(r.sku || r.barcode || "—")}</td>
          <td>${escapeHtml(r.category)}</td>
          <td>${r.stock} ${escapeHtml(r.unit)}</td>
          <td>${fmtMoney(r.cost)}</td><td>${fmtMoney(r.price)}</td>
          <td>${r.wholesale != null ? fmtMoney(r.wholesale) : "—"}</td>
          <td>${fmtMoney(r.valueCost)}</td></tr>`).join("") : `<tr><td colspan="8"><div class="empty-state">No products yet.</div></td></tr>`}</tbody>
      </table></div>
    </div>`;
  $("items-export")?.addEventListener("click", () =>
    downloadCsv(rows.map((r) => [r.name, r.sku, r.barcode, r.category, r.stock, r.cost, r.price, r.wholesale ?? "", r.valueCost]),
      "Product,SKU,Barcode,Category,Stock,Cost,Selling Price,Wholesale,Value (cost)", "items-report.csv"));
}

// ── Product Sell Report ──────────────────────────────────────────────
async function renderProductSellReport(output, range) {
  rangedReportShell(output, "psell", range);
  let last = [];
  const load = async () => {
    const r = rpcRange("psell");
    if (!r) return;
    const out = $("psell-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase.rpc("sales_by_product", {
      p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs, p_limit: null, p_sort: "revenue",
    });
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    const revenue = last.reduce((a, x) => a + Number(x.revenue || 0), 0);
    const cost = last.reduce((a, x) => a + Number(x.cost || 0), 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Products Sold", last.length)}
        ${kpiCard("Revenue", fmtMoney(revenue))}
        ${kpiCard("Cost of Goods", fmtMoney(cost))}
        ${kpiCard("Gross Profit", fmtMoney(revenue - cost), sharePct(revenue - cost, revenue) + " margin")}
      </div>
      <div class="card"><div class="card-title">Product Sell Report (${r.from} → ${r.to})</div>
      <div class="table-wrap" style="max-height:560px;overflow-y:auto;"><table>
        <thead><tr><th>Product</th><th>Qty Sold</th><th>Revenue</th><th>Cost</th><th>Profit</th><th>Margin</th></tr></thead>
        <tbody>${last.length ? last.map((x) => { const profit = Number(x.revenue || 0) - Number(x.cost || 0); return `<tr>
          <td><b>${escapeHtml(x.product_name || "—")}</b></td><td>${x.qty}</td>
          <td>${fmtMoney(x.revenue)}</td><td>${fmtMoney(x.cost)}</td><td>${fmtMoney(profit)}</td>
          <td>${sharePct(profit, Number(x.revenue || 0))}</td></tr>`; }).join("") : `<tr><td colspan="6"><div class="empty-state">No sales in this range.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("psell", load, () =>
    downloadCsv(last.map((x) => [x.product_name, x.qty, Number(x.revenue || 0).toFixed(2), Number(x.cost || 0).toFixed(2)]),
      "Product,Qty Sold,Revenue,Cost", "product-sell-report.csv"));
}

// ── Product Purchase Report ──────────────────────────────────────────
async function renderProductPurchaseReport(output, range) {
  rangedReportShell(output, "ppur", range);
  let last = [];
  const load = async () => {
    const r = rpcRange("ppur");
    if (!r) return;
    const out = $("ppur-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase.rpc("purchases_by_product", {
      p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs, p_limit: null,
    });
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    const totalCost = last.reduce((a, x) => a + Number(x.total_cost || 0), 0);
    const totalQty = last.reduce((a, x) => a + Number(x.qty || 0), 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Products Purchased", last.length)}
        ${kpiCard("Units Bought", totalQty)}
        ${kpiCard("Purchase Value", fmtMoney(totalCost))}
      </div>
      <div class="card"><div class="card-title">Product Purchase Report (${r.from} → ${r.to})</div>
      <div class="table-wrap" style="max-height:560px;overflow-y:auto;"><table>
        <thead><tr><th>Product</th><th>Qty Bought</th><th>Total Cost</th><th>Avg Unit Cost</th><th>Orders</th></tr></thead>
        <tbody>${last.length ? last.map((x) => `<tr>
          <td><b>${escapeHtml(x.product_name || "—")}</b></td><td>${x.qty}</td>
          <td>${fmtMoney(x.total_cost)}</td>
          <td>${Number(x.qty) > 0 ? fmtMoney(Number(x.total_cost) / Number(x.qty)) : "—"}</td>
          <td>${x.orders}</td></tr>`).join("") : `<tr><td colspan="5"><div class="empty-state">No purchases in this range.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("ppur", load, () =>
    downloadCsv(last.map((x) => [x.product_name, x.qty, Number(x.total_cost || 0).toFixed(2), x.orders]),
      "Product,Qty Purchased,Total Cost,Orders", "product-purchase-report.csv"));
}

// ── Purchase Payment Report ──────────────────────────────────────────
async function renderPurchasePaymentsReport(output, range) {
  rangedReportShell(output, "ppay", range);
  let last = [];
  const load = async () => {
    const r = readRange("ppay");
    if (!r) return;
    const out = $("ppay-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase
      .from("supplier_payments")
      .select("*, suppliers(name)")
      .gte("created_at", `${r.from}T00:00:00`)
      .lte("created_at", `${r.to}T23:59:59`)
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    const total = last.reduce((a, x) => a + Number(x.amount || 0), 0);
    const byMethod = {};
    for (const x of last) byMethod[x.method || "unspecified"] = (byMethod[x.method || "unspecified"] || 0) + Number(x.amount || 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Payments Made", last.length)}
        ${kpiCard("Total Paid to Suppliers", fmtMoney(total))}
        ${kpiCard("Methods", Object.keys(byMethod).length)}
      </div>
      <div class="card"><div class="card-title">By Method</div>
        ${Object.entries(byMethod).sort((a, b) => b[1] - a[1]).map(([m, v]) => `<div class="summary-row"><span style="text-transform:capitalize;">${escapeHtml(m)}</span><span>${fmtMoney(v)} (${sharePct(v, total)})</span></div>`).join("") || '<div class="empty-state">No payments in this range.</div>'}
      </div>
      <div class="card"><div class="card-title">Purchase Payments (${r.from} → ${r.to})</div>
      <div class="table-wrap" style="max-height:440px;overflow-y:auto;"><table>
        <thead><tr><th>Date</th><th>Supplier</th><th>Method</th><th>Reference</th><th>Amount</th></tr></thead>
        <tbody>${last.map((x) => `<tr>
          <td>${fmtDate(x.created_at)}</td><td>${escapeHtml(x.suppliers?.name || "—")}</td>
          <td><span class="badge badge-gray">${escapeHtml(x.method || "—")}</span></td>
          <td>${escapeHtml(x.reference || "—")}</td><td>${fmtMoney(x.amount)}</td></tr>`).join("")}</tbody>
      </table></div></div>`;
  };
  await wireRanged("ppay", load, () =>
    downloadCsv(last.map((x) => [x.created_at, x.suppliers?.name || "", x.method || "", x.reference || "", Number(x.amount || 0).toFixed(2)]),
      "Date,Supplier,Method,Reference,Amount", "purchase-payments-report.csv"));
}

// ── Sell Payment Report ──────────────────────────────────────────────
async function renderSellPaymentsReport(output, range) {
  rangedReportShell(output, "spay", range);
  let last = [];
  const load = async () => {
    const r = rpcRange("spay");
    if (!r) return;
    const out = $("spay-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase.rpc("sales_by_payment_method", {
      p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs,
    });
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    const total = last.reduce((a, x) => a + Number(x.amount || 0), 0);
    const count = last.reduce((a, x) => a + Number(x.payment_count || 0), 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Payments Received", count)}
        ${kpiCard("Total Received", fmtMoney(total))}
        ${kpiCard("Methods", last.length)}
      </div>
      <div class="card"><div class="card-title">Sell Payments by Method (${r.from} → ${r.to})</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Method</th><th>Payments</th><th>Amount</th><th>Share</th><th>Avg Payment</th></tr></thead>
        <tbody>${last.length ? last.map((x) => `<tr>
          <td style="text-transform:capitalize;"><b>${escapeHtml(x.method)}</b></td><td>${x.payment_count}</td>
          <td>${fmtMoney(x.amount)}</td><td>${sharePct(Number(x.amount || 0), total)}</td>
          <td>${Number(x.payment_count) > 0 ? fmtMoney(Number(x.amount) / Number(x.payment_count)) : "—"}</td></tr>`).join("") : `<tr><td colspan="5"><div class="empty-state">No payments in this range.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("spay", load, () =>
    downloadCsv(last.map((x) => [x.method, x.payment_count, Number(x.amount || 0).toFixed(2)]),
      "Method,Payments,Amount", "sell-payments-report.csv"));
}

// ── Stock Report ─────────────────────────────────────────────────────
async function renderStockReport(output) {
  const rows = (STATE.products || []).map((p) => {
    const stock = Number(stockFor(p.id) || 0);
    return { p, stock, valueCost: stock * Number(p.cost_price || 0), valueRetail: stock * Number(p.selling_price || 0), low: stock <= Number(p.reorder_level || 0) };
  });
  const totalCost = rows.reduce((a, r) => a + r.valueCost, 0);
  const totalRetail = rows.reduce((a, r) => a + r.valueRetail, 0);
  const lowRows = rows.filter((r) => r.low).sort((a, b) => a.stock - b.stock);
  output.innerHTML = `
    <div class="kpi-grid" style="margin-bottom:16px;">
      ${kpiCard("Stock Value (cost)", fmtMoney(totalCost))}
      ${kpiCard("Stock Value (selling)", fmtMoney(totalRetail))}
      ${kpiCard("Potential Profit in Stock", fmtMoney(totalRetail - totalCost), sharePct(totalRetail - totalCost, totalRetail) + " of retail value")}
      ${kpiCard("Out / Low Lines", lowRows.length, "", lowRows.length ? "var(--danger)" : "")}
    </div>
    <div class="grid-2" style="gap:16px;">
      <div class="card"><div class="card-title">Low Stock / Reorder</div>
        <div class="table-wrap" style="max-height:420px;overflow-y:auto;"><table>
          <thead><tr><th>Product</th><th>Stock</th><th>Reorder Level</th><th>Cost</th></tr></thead>
          <tbody>${lowRows.length ? lowRows.map((r) => `<tr>
            <td><b>${escapeHtml(r.p.name)}</b></td><td>${r.stock} ${escapeHtml(r.p.unit || "pc")}</td>
            <td>${r.p.reorder_level ?? 0}</td><td>${fmtMoney(r.p.cost_price)}</td></tr>`).join("") : `<tr><td colspan="4"><div class="empty-state">Nothing at or below reorder level.</div></td></tr>`}</tbody>
        </table></div>
      </div>
      <div class="card"><div class="card-title">Top Stock by Value (cost)</div>
        <div class="table-wrap" style="max-height:420px;overflow-y:auto;"><table>
          <thead><tr><th>Product</th><th>Stock</th><th>Value</th></tr></thead>
          <tbody>${[...rows].sort((a, b) => b.valueCost - a.valueCost).slice(0, 25).map((r) => `<tr>
            <td><b>${escapeHtml(r.p.name)}</b></td><td>${r.stock}</td><td>${fmtMoney(r.valueCost)}</td></tr>`).join("") || `<tr><td colspan="3"><div class="empty-state">No stock.</div></td></tr>`}</tbody>
        </table></div>
      </div>
    </div>`;
}

// ── Stock Adjustment Report ──────────────────────────────────────────
async function renderAdjustmentsReport(output, range) {
  rangedReportShell(output, "adjrep", range);
  let last = [];
  const load = async () => {
    const r = readRange("adjrep");
    if (!r) return;
    const out = $("adjrep-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase
      .from("stock_movements")
      .select("*, products(name)")
      .eq("business_id", STATE.business.id)
      .eq("type", "adjustment")
      .gte("created_at", `${r.from}T00:00:00`)
      .lte("created_at", `${r.to}T23:59:59`)
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    const qtyIn = last.filter((x) => Number(x.quantity) > 0).reduce((a, x) => a + Number(x.quantity), 0);
    const qtyOut = last.filter((x) => Number(x.quantity) < 0).reduce((a, x) => a + Number(x.quantity), 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Adjustments", last.length)}
        ${kpiCard("Stock Added", qtyIn)}
        ${kpiCard("Stock Removed", qtyOut, "", qtyOut < 0 ? "var(--danger)" : "")}
        ${kpiCard("Net Adjustment", qtyIn + qtyOut)}
      </div>
      <div class="card"><div class="card-title">Stock Adjustments (${r.from} → ${r.to})</div>
      <div class="table-wrap" style="max-height:520px;overflow-y:auto;"><table>
        <thead><tr><th>Date</th><th>Product</th><th>Quantity</th><th>Reference</th><th>Notes</th></tr></thead>
        <tbody>${last.length ? last.map((x) => `<tr>
          <td>${fmtDate(x.created_at)}</td><td><b>${escapeHtml(x.products?.name || "—")}</b></td>
          <td style="color:${Number(x.quantity) < 0 ? "var(--danger)" : "var(--success)"};font-weight:700;">${Number(x.quantity) > 0 ? "+" : ""}${x.quantity}</td>
          <td>${escapeHtml(x.reference || "—")}</td><td>${escapeHtml(x.notes || "—")}</td></tr>`).join("") : `<tr><td colspan="5"><div class="empty-state">No manual adjustments in this range.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("adjrep", load, () =>
    downloadCsv(last.map((x) => [x.created_at, x.products?.name || "", x.quantity, x.reference || "", x.notes || ""]),
      "Date,Product,Quantity,Reference,Notes", "stock-adjustment-report.csv"));
}

// ── Trending Products ────────────────────────────────────────────────
async function renderTrendingReport(output, range) {
  rangedReportShell(output, "trend", range);
  let last = [];
  const load = async () => {
    const r = rpcRange("trend");
    if (!r) return;
    const out = $("trend-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase.rpc("trending_products", {
      p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs, p_limit: 50,
    });
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    out.innerHTML = `
      <div class="card"><div class="card-title">Trending Products — vs previous period of equal length (${r.from} → ${r.to})</div>
      <div class="table-wrap" style="max-height:560px;overflow-y:auto;"><table>
        <thead><tr><th>Product</th><th>Qty (period)</th><th>Qty (prev)</th><th>Revenue</th><th>Revenue (prev)</th><th>Growth</th></tr></thead>
        <tbody>${last.length ? last.map((x) => { const g = x.growth_pct == null ? null : Number(x.growth_pct); return `<tr>
          <td><b>${escapeHtml(x.product_name || "—")}</b></td><td>${x.qty_current}</td><td>${x.qty_prev}</td>
          <td>${fmtMoney(x.revenue_current)}</td><td>${fmtMoney(x.revenue_prev)}</td>
          <td>${g == null ? '<span class="badge badge-blue">new</span>' : `<span class="badge ${g >= 0 ? "badge-green" : "badge-red"}">${g >= 0 ? "▲" : "▼"} ${Math.abs(g).toFixed(1)}%</span>`}</td></tr>`; }).join("") : `<tr><td colspan="6"><div class="empty-state">No sales in this range.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("trend", load, () =>
    downloadCsv(last.map((x) => [x.product_name, x.qty_current, x.qty_prev, Number(x.revenue_current || 0).toFixed(2), Number(x.revenue_prev || 0).toFixed(2), x.growth_pct ?? ""]),
      "Product,Qty Current,Qty Prev,Revenue Current,Revenue Prev,Growth %", "trending-products.csv"));
}

// ── Customer Groups Report ───────────────────────────────────────────
async function renderCustomerGroupsReport(output, range) {
  rangedReportShell(output, "cgrp", range);
  let last = [];
  const load = async () => {
    const r = rpcRange("cgrp");
    if (!r) return;
    const out = $("cgrp-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase.rpc("sales_by_customer_group", {
      p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs,
    });
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    const revenue = last.reduce((a, x) => a + Number(x.revenue || 0), 0);
    const roster = (STATE.customerGroups || []).map((g) => ({ name: g.name, members: STATE.customers.filter((c) => c.group_id === g.id).length, discount: g.discount_pct || 0 }));
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Groups Selling", last.length)}
        ${kpiCard("Revenue", fmtMoney(revenue))}
        ${kpiCard("Transactions", last.reduce((a, x) => a + Number(x.txn_count || 0), 0))}
      </div>
      <div class="card"><div class="card-title">Sales by Customer Group (${r.from} → ${r.to})</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Group</th><th>Customers</th><th>Transactions</th><th>Revenue</th><th>Share</th></tr></thead>
        <tbody>${last.length ? last.map((x) => `<tr>
          <td><b>${escapeHtml(x.group_name)}</b></td><td>${x.customers}</td><td>${x.txn_count}</td>
          <td>${fmtMoney(x.revenue)}</td><td>${sharePct(Number(x.revenue || 0), revenue)}</td></tr>`).join("") : `<tr><td colspan="5"><div class="empty-state">No sales in this range.</div></td></tr>`}</tbody>
      </table></div></div>
      <div class="card"><div class="card-title">Group Roster</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Group</th><th>Members</th><th>Group Discount</th></tr></thead>
        <tbody>${roster.length ? roster.map((g) => `<tr><td><b>${escapeHtml(g.name)}</b></td><td>${g.members}</td><td>${g.discount}%</td></tr>`).join("") : `<tr><td colspan="3"><div class="empty-state">No customer groups defined yet — add them under Customers.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("cgrp", load, () =>
    downloadCsv(last.map((x) => [x.group_name, x.customers, x.txn_count, Number(x.revenue || 0).toFixed(2)]),
      "Group,Customers,Transactions,Revenue", "customer-groups-report.csv"));
}

// ── Purchase & Sale (combined) ───────────────────────────────────────
async function renderPurchaseSaleReport(output, range) {
  rangedReportShell(output, "pscombined", range);
  let lastRow = null;
  const load = async () => {
    const r = rpcRange("pscombined");
    if (!r) return;
    const out = $("pscombined-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const [{ data: summary }, { data: purchases }, { count: poCount }] = await Promise.all([
      supabase.rpc("sales_summary", { p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs }),
      supabase.rpc("purchases_by_product", { p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs, p_limit: null }),
      supabase.from("purchase_orders").select("id", { count: "exact", head: true })
        .eq("business_id", STATE.business.id)
        .gte("created_at", r.fromTs).lte("created_at", r.toTs),
    ]);
    const revenue = Number(summary?.total_sales || 0);
    const cogs = Number(summary?.cogs || 0);
    const purchaseValue = (purchases || []).reduce((a, x) => a + Number(x.total_cost || 0), 0);
    lastRow = [["Sales revenue", revenue], ["COGS", cogs], ["Gross profit", Number(summary?.gross_profit || 0)], ["Purchases from suppliers", purchaseValue], ["Purchase orders", poCount || 0], ["Sales transactions", Number(summary?.txn_count || 0)]];
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Sales Revenue", fmtMoney(revenue))}
        ${kpiCard("Gross Profit", fmtMoney(summary?.gross_profit || 0), sharePct(Number(summary?.gross_profit || 0), revenue) + " margin")}
        ${kpiCard("Purchases (supplier cost)", fmtMoney(purchaseValue), `${poCount || 0} orders`)}
        ${kpiCard("Stock Movement (purchases − COGS)", fmtMoney(purchaseValue - cogs), purchaseValue >= cogs ? "stock built up" : "stock drawn down")}
      </div>
      <div class="card"><div class="card-title">Combined Purchase &amp; Sale (${r.from} → ${r.to})</div>
        ${lastRow.map(([label, v]) => `<div class="summary-row"><span>${label}</span><span>${label === "Purchase orders" || label === "Sales transactions" ? v : fmtMoney(v)}</span></div>`).join("")}
      </div>`;
  };
  await wireRanged("pscombined", load, () => lastRow && downloadCsv(lastRow, "Measure,Value", "purchase-and-sale.csv"));
}

// ── Register Report (cash shifts) ────────────────────────────────────
async function renderRegisterReport(output, range) {
  rangedReportShell(output, "regrep", range);
  let last = [];
  const load = async () => {
    const r = readRange("regrep");
    if (!r) return;
    const out = $("regrep-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const [{ data: shifts, error }, { data: cashiers }] = await Promise.all([
      supabase.from("cash_shifts").select("*, cashier:app_users!cashier_id(full_name)")
        .eq("business_id", STATE.business.id)
        .gte("opened_at", `${r.from}T00:00:00`).lte("opened_at", `${r.to}T23:59:59`)
        .order("opened_at", { ascending: false }).limit(200),
      supabase.rpc("sales_by_cashier", { p_business_id: STATE.business.id, p_from: `${r.from}T00:00:00`, p_to: `${r.to}T23:59:59` }),
    ]);
    if (error) { out.innerHTML = `<div class="empty-state">Could not load register report: ${escapeHtml(error.message)}</div>`; return; }
    last = shifts || [];
    const closed = last.filter((s) => s.status === "closed");
    const totalExpected = closed.reduce((a, s) => a + Number(s.expected_cash || 0), 0);
    const totalCounted = closed.reduce((a, s) => a + Number(s.counted_cash || 0), 0);
    const totalVariance = closed.reduce((a, s) => a + Number(s.variance || 0), 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Shifts", last.length)}
        ${kpiCard("Expected Cash (closed shifts)", fmtMoney(totalExpected))}
        ${kpiCard("Counted Cash", fmtMoney(totalCounted))}
        ${kpiCard("Net Variance", fmtMoney(totalVariance), "", totalVariance !== 0 ? "var(--danger)" : "")}
      </div>
      <div class="card"><div class="card-title">Cash Shifts (${r.from} → ${r.to})</div>
      <div class="table-wrap" style="max-height:440px;overflow-y:auto;"><table>
        <thead><tr><th>Opened</th><th>Cashier</th><th>Float</th><th>Expected</th><th>Counted</th><th>Variance</th><th>Status</th></tr></thead>
        <tbody>${last.length ? last.map((s) => `<tr>
          <td>${fmtDate(s.opened_at)}</td><td>${escapeHtml(s.cashier?.full_name || "—")}</td>
          <td>${fmtMoney(s.opening_float || 0)}</td>
          <td>${s.expected_cash != null ? fmtMoney(s.expected_cash) : "—"}</td>
          <td>${s.counted_cash != null ? fmtMoney(s.counted_cash) : "—"}</td>
          <td style="color:${Number(s.variance || 0) !== 0 ? "var(--danger)" : "var(--success)"};font-weight:700;">${s.variance != null ? fmtMoney(s.variance) : "—"}</td>
          <td><span class="badge ${s.status === "open" ? "badge-green" : "badge-gray"}">${s.status}</span></td></tr>`).join("") : `<tr><td colspan="7"><div class="empty-state">No shifts in this range. Open a shift from the POS to start tracking the drawer.</div></td></tr>`}</tbody>
      </table></div></div>
      <div class="card"><div class="card-title">Sales by Cashier</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Cashier</th><th>Transactions</th><th>Revenue</th><th>Items</th></tr></thead>
        <tbody>${(cashiers || []).map((c) => `<tr><td><b>${escapeHtml(c.cashier_name)}</b></td><td>${c.txns}</td><td>${fmtMoney(c.revenue)}</td><td>${c.items}</td></tr>`).join("") || `<tr><td colspan="4"><div class="empty-state">No sales in this range.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("regrep", load, () =>
    downloadCsv(last.map((s) => [s.opened_at, s.cashier?.full_name || "", s.opening_float || 0, s.expected_cash ?? "", s.counted_cash ?? "", s.variance ?? "", s.status]),
      "Opened,Cashier,Float,Expected,Counted,Variance,Status", "register-report.csv"));
}

// ── Sales Reps & Commissions ─────────────────────────────────────────
async function renderAgentsReport(output, range) {
  const { data: agentsData } = await supabase.from("sales_agents").select("*").eq("business_id", STATE.business.id).order("name");
  const agents = agentsData || [];
  output.innerHTML = `
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">Sales Agents
        <button class="btn btn-primary btn-sm" id="agent-add-btn">+ Add Agent</button></div>
      <p class="help-text" style="margin-bottom:10px;">Pick an agent at the POS on a sale; commission accrues automatically at their rate. Mark payouts paid below.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Name</th><th>Phone</th><th>Code</th><th>Commission</th><th>Status</th><th></th></tr></thead>
        <tbody>${agents.length ? agents.map((a) => `<tr>
          <td><b>${escapeHtml(a.name)}</b></td><td>${escapeHtml(a.phone || "—")}</td><td>${escapeHtml(a.code || "—")}</td>
          <td>${a.commission_pct}%</td>
          <td><span class="badge ${a.is_active === false ? "badge-gray" : "badge-green"}">${a.is_active === false ? "inactive" : "active"}</span></td>
          <td style="white-space:nowrap;">
            <button class="btn btn-secondary btn-sm" data-agent-edit="${a.id}">Edit</button>
            <button class="btn btn-ghost btn-sm" data-agent-toggle="${a.id}">${a.is_active === false ? "Activate" : "Deactivate"}</button>
          </td></tr>`).join("") : `<tr><td colspan="6"><div class="empty-state">No sales agents yet.</div></td></tr>`}</tbody>
      </table></div>
    </div>
    <div id="agents-range-card"></div>
    <div id="agents-output"></div>`;

  const openAgentModal = (a) => {
    const editing = !!a;
    openModal(`
      <div class="modal-title-row"><h3>${editing ? "Edit" : "Add"} Sales Agent</h3></div>
      <div class="field"><label>Full Name *</label><input id="ag-name" value="${escapeHtml(a?.name || "")}" /></div>
      <div class="field-row">
        <div class="field"><label>Phone</label><input id="ag-phone" value="${escapeHtml(a?.phone || "")}" /></div>
        <div class="field"><label>Code</label><input id="ag-code" value="${escapeHtml(a?.code || "")}" placeholder="e.g. AG-01" /></div>
      </div>
      <div class="field"><label>Commission % of sale total</label><input id="ag-rate" type="number" step="${moneyStep()}" min="0" value="${a?.commission_pct ?? 0}" /></div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" id="ag-save">${editing ? "Save Changes" : "Add Agent"}</button>
      </div>`, { onMount: () => {
      $("ag-save").addEventListener("click", async () => {
        const name = $("ag-name").value.trim();
        if (!name) { toast("Name is required", "error"); return; }
        const record = {
          business_id: STATE.business.id,
          name,
          phone: $("ag-phone").value.trim() || null,
          code: $("ag-code").value.trim() || null,
          commission_pct: parseFloat($("ag-rate").value) || 0,
          is_active: true,
        };
        const query = editing
          ? supabase.from("sales_agents").update(record).eq("id", a.id)
          : supabase.from("sales_agents").insert(record);
        const { error } = await query;
        if (error) { toast("Save failed: " + error.message, "error"); return; }
        toast(editing ? "Agent updated" : "Agent added", "success");
        logAuditAction({ action: editing ? "update" : "create", entityType: "sales_agent", entityId: editing ? a.id : null, entityName: name, newValue: record });
        await refreshSalesAgents();
        closeModal();
        renderAgentsReport(output, range);
      });
    }});
  };

  $("agent-add-btn")?.addEventListener("click", () => openAgentModal(null));
  qsa("[data-agent-edit]", output).forEach((b) => b.addEventListener("click", () => openAgentModal(agents.find((x) => x.id === b.dataset.agentEdit))));
  qsa("[data-agent-toggle]", output).forEach((b) => b.addEventListener("click", async () => {
    const a = agents.find((x) => x.id === b.dataset.agentToggle);
    if (!a) return;
    const { error } = await supabase.from("sales_agents").update({ is_active: a.is_active === false }).eq("id", a.id);
    if (error) { toast("Update failed: " + error.message, "error"); return; }
    await refreshSalesAgents();
    renderAgentsReport(output, range);
  }));

  const rangeHost = $("agents-range-card");
  rangeHost.innerHTML = `<div class="card">${rangeFormHtml("agents", range)}</div>`;
  let lastSummary = [];
  const load = async () => {
    const r = rpcRange("agents");
    if (!r) return;
    const out = $("agents-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const [{ data: summary }, { data: commissions }] = await Promise.all([
      supabase.rpc("sales_by_agent", { p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs }),
      supabase.from("commissions").select("*, sales_agents(name), sales(sale_number, grand_total_base)")
        .eq("business_id", STATE.business.id)
        .gte("created_at", r.fromTs).lte("created_at", r.toTs)
        .order("created_at", { ascending: false }).limit(100),
    ]);
    lastSummary = summary || [];
    const pending = (commissions || []).filter((c) => c.status === "pending");
    const pendingTotal = pending.reduce((a, c) => a + Number(c.amount || 0), 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Agents Selling", lastSummary.length)}
        ${kpiCard("Commission Accrued", fmtMoney(lastSummary.reduce((a, x) => a + Number(x.commission_amount || 0), 0)))}
        ${kpiCard("Commission Paid", fmtMoney(lastSummary.reduce((a, x) => a + Number(x.paid_amount || 0), 0)))}
        ${kpiCard("Pending Payouts", fmtMoney(pendingTotal), `${pending.length} sale(s)`)}
      </div>
      <div class="card"><div class="card-title">Sales by Agent (${r.from} → ${r.to})</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Agent</th><th>Rate</th><th>Sales</th><th>Revenue</th><th>Commission</th><th>Paid</th></tr></thead>
        <tbody>${lastSummary.length ? lastSummary.map((x) => `<tr>
          <td><b>${escapeHtml(x.agent_name)}</b></td><td>${x.commission_pct}%</td><td>${x.sales_count}</td>
          <td>${fmtMoney(x.revenue)}</td><td>${fmtMoney(x.commission_amount)}</td><td>${fmtMoney(x.paid_amount)}</td></tr>`).join("") : `<tr><td colspan="6"><div class="empty-state">No agent-attributed sales in this range. Select an agent at the POS when ringing up a sale.</div></td></tr>`}</tbody>
      </table></div></div>
      <div class="card"><div class="card-title">Commission Payouts</div>
      <div class="table-wrap" style="max-height:420px;overflow-y:auto;"><table>
        <thead><tr><th>Date</th><th>Agent</th><th>Sale</th><th>Sale Total</th><th>Commission</th><th>Status</th><th></th></tr></thead>
        <tbody>${(commissions || []).length ? commissions.map((c) => `<tr>
          <td>${fmtDate(c.created_at)}</td><td>${escapeHtml(c.sales_agents?.name || "—")}</td>
          <td>${escapeHtml(c.sales?.sale_number || "—")}</td><td>${fmtMoney(c.sales?.grand_total_base || 0)}</td>
          <td>${fmtMoney(c.amount)}</td>
          <td><span class="badge ${c.status === "paid" ? "badge-green" : c.status === "pending" ? "badge-yellow" : "badge-gray"}">${c.status}</span></td>
          <td>${c.status === "pending" ? `<button class="btn btn-primary btn-sm" data-pay="${c.id}">Mark Paid</button>` : ""}</td></tr>`).join("") : `<tr><td colspan="7"><div class="empty-state">No commissions in this range.</div></td></tr>`}</tbody>
      </table></div></div>`;
    qsa("[data-pay]", out).forEach((b) => b.addEventListener("click", async () => {
      const { error } = await supabase.from("commissions").update({ status: "paid", paid_at: new Date().toISOString() }).eq("id", b.dataset.pay);
      if (error) { toast("Could not mark paid: " + error.message, "error"); return; }
      toast("Commission marked paid", "success");
      load();
    }));
  };
  await wireRanged("agents", load, () =>
    downloadCsv(lastSummary.map((x) => [x.agent_name, x.commission_pct, x.sales_count, Number(x.revenue || 0).toFixed(2), Number(x.commission_amount || 0).toFixed(2), Number(x.paid_amount || 0).toFixed(2)]),
      "Agent,Rate %,Sales,Revenue,Commission,Paid", "sales-reps-commissions.csv"));
}

// ── Supplier & Customer Report (AR/AP outstanding) ───────────────────
async function renderContactsReport(output) {
  const { data: suppliers } = await supabase.from("suppliers").select("*").eq("business_id", STATE.business.id).order("balance", { ascending: false });
  const customers = [...(STATE.customers || [])].sort((a, b) => Number(b.balance || 0) - Number(a.balance || 0));
  const supplierRows = (suppliers || []).filter((s) => Number(s.balance || 0) !== 0);
  const customerRows = customers.filter((c) => Number(c.balance || 0) !== 0);
  const arTotal = customerRows.reduce((a, c) => a + Number(c.balance || 0), 0);
  const apTotal = supplierRows.reduce((a, s) => a + Number(s.balance || 0), 0);
  output.innerHTML = `
    <div class="kpi-grid" style="margin-bottom:16px;">
      ${kpiCard("Receivables (customers owe you)", fmtMoney(arTotal), `${customerRows.length} customer(s) owing`)}
      ${kpiCard("Payables (you owe suppliers)", fmtMoney(apTotal), `${supplierRows.length} supplier(s)`)}
      ${kpiCard("Net Position", fmtMoney(arTotal - apTotal), arTotal >= apTotal ? "receivables cover payables" : "payables exceed receivables")}
    </div>
    <div class="grid-2" style="gap:16px;">
      <div class="card"><div class="card-title">Customer Balances (receivables)</div>
        <div class="table-wrap" style="max-height:480px;overflow-y:auto;"><table>
          <thead><tr><th>Customer</th><th>Phone</th><th>Balance</th></tr></thead>
          <tbody>${customerRows.length ? customerRows.map((c) => `<tr>
            <td><b>${escapeHtml(c.name)}</b></td><td>${escapeHtml(c.phone || "—")}</td>
            <td><span class="badge ${Number(c.balance) > 0 ? "badge-yellow" : "badge-green"}">${fmtMoney(c.balance || 0)}</span></td></tr>`).join("") : `<tr><td colspan="3"><div class="empty-state">No outstanding customer balances.</div></td></tr>`}</tbody>
        </table></div>
      </div>
      <div class="card"><div class="card-title">Supplier Balances (payables)</div>
        <div class="table-wrap" style="max-height:480px;overflow-y:auto;"><table>
          <thead><tr><th>Supplier</th><th>Phone</th><th>Balance</th></tr></thead>
          <tbody>${supplierRows.length ? supplierRows.map((s) => `<tr>
            <td><b>${escapeHtml(s.name)}</b></td><td>${escapeHtml(s.phone || "—")}</td>
            <td><span class="badge ${Number(s.balance) > 0 ? "badge-yellow" : "badge-green"}">${fmtMoney(s.balance || 0)}</span></td></tr>`).join("") : `<tr><td colspan="3"><div class="empty-state">No outstanding supplier balances.</div></td></tr>`}</tbody>
        </table></div>
      </div>
    </div>`;
}

// ── Payment Account Report (v30) ────────────────────────────────────
// Per-account statement from payments, expenses, supplier payments,
// deposits and transfers. Opening is derived from the current balance
// minus postings since the range start, so opening + flows = closing
// reconciles with the Account Balances tab.
async function renderPaymentAccountReport(output, range) {
  const { data: accounts, error: acctErr } = await supabase
    .from("account_balances")
    .select("*")
    .eq("business_id", STATE.business.id)
    .order("account_name");
  if (acctErr) { output.innerHTML = `<div class="empty-state">Could not load accounts: ${escapeHtml(acctErr.message)}</div>`; return; }
  const accountList = accounts || [];
  output.innerHTML = `
    <div class="card">
      <div class="field-row" style="align-items:end;">
        <div class="field" style="flex:2;"><label>Account</label>
          <select id="pacct-account">${accountList.map((a) => `<option value="${a.account_name}">${escapeHtml(a.account_name.replace(/_/g, " "))} (${fmtMoney(a.balance)})</option>`).join("")}</select></div>
        <div class="field"><label>From</label><input type="date" id="pacct-from" value="${range.from}" /></div>
        <div class="field"><label>To</label><input type="date" id="pacct-to" value="${range.to}" /></div>
        <button class="btn btn-primary" id="pacct-run">Run Report</button>
        <button class="btn btn-secondary" id="pacct-export">Export CSV</button>
      </div>
      <div class="field-row" style="margin-top:8px;gap:6px;">
        ${RANGE_PRESETS.map(([k, label]) => `<button class="btn btn-secondary btn-sm" data-preset="${k}" data-preset-for="pacct">${label}</button>`).join("")}
      </div>
    </div>
    <div id="pacct-output"><div class="empty-state">Choose an account and run the report.</div></div>`;

  let last = null;
  const load = async () => {
    if (!rangeValid("pacct")) return;
    const account = $("pacct-account")?.value;
    if (!account) { toast("No payment account configured yet", "error"); return; }
    const from = $("pacct-from").value;
    const to = $("pacct-to").value;
    const out = $("pacct-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase.rpc("payment_account_statement", {
      p_business_id: STATE.business.id,
      p_account: account,
      p_from: `${from}T00:00:00`,
      p_to: `${to}T23:59:59`,
    });
    if (error) { out.innerHTML = `<div class="empty-state">Could not load statement: ${escapeHtml(error.message)}</div>`; return; }
    last = data || null;
    if (!last) { out.innerHTML = `<div class="empty-state">No data for this account.</div>`; return; }
    const rows = last.rows || [];
    const KIND_ICON = { payment: "🧾", expense: "💸", supplier_payment: "📦", deposit: "🏦", transfer_in: "⬅️", transfer_out: "➡️" };
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Opening Balance", fmtMoney(last.opening))}
        ${kpiCard("Money In", fmtMoney(last.inflow), "", "var(--success)")}
        ${kpiCard("Money Out", fmtMoney(last.outflow), "", "var(--danger)")}
        ${kpiCard("Closing Balance", fmtMoney(last.closing), `current balance ${fmtMoney(last.current_balance)}`)}
      </div>
      <div class="card"><div class="card-title" style="text-transform:capitalize;">${escapeHtml(String(account).replace(/_/g, " "))} Statement (${from} → ${to})</div>
      <div class="table-wrap" style="max-height:540px;overflow-y:auto;"><table>
        <thead><tr><th>Date</th><th>Type</th><th>Description</th><th>In</th><th>Out</th></tr></thead>
        <tbody>
          <tr style="background:var(--surface-2);font-weight:700;"><td colspan="3">Opening Balance</td><td></td><td>${fmtMoney(last.opening)}</td></tr>
          ${rows.length ? rows.map((r) => `<tr>
            <td style="white-space:nowrap;">${fmtDate(r.entry_date)}</td>
            <td style="white-space:nowrap;">${KIND_ICON[r.kind] || "•"} ${escapeHtml(String(r.kind).replace(/_/g, " "))}</td>
            <td>${escapeHtml(r.description || "—")}</td>
            <td style="color:var(--success);">${Number(r.inflow) ? fmtMoney(r.inflow) : ""}</td>
            <td style="color:var(--danger);">${Number(r.outflow) ? fmtMoney(r.outflow) : ""}</td></tr>`).join("") : `<tr><td colspan="5"><div class="empty-state">No movements in this range.</div></td></tr>`}
          <tr style="background:var(--surface-2);font-weight:700;"><td colspan="3">Closing Balance</td><td></td><td>${fmtMoney(last.closing)}</td></tr>
        </tbody>
      </table></div></div>`;
  };
  $("pacct-run")?.addEventListener("click", load);
  $("pacct-export")?.addEventListener("click", () => {
    if (!last) { toast("Run the report first", "error"); return; }
    downloadCsv([
      ["Opening", "", "", "", Number(last.opening).toFixed(2)],
      ...(last.rows || []).map((r) => [r.entry_date, r.kind, r.description || "", Number(r.inflow || 0).toFixed(2), Number(r.outflow || 0).toFixed(2)]),
      ["Closing", "", "", "", Number(last.closing).toFixed(2)],
    ], "Date,Type,Description,In,Out", `payment-account-${last.account}.csv`);
  });
  wireRangePresets("pacct", () => load());
}

// ── Service Staff Report (v30) ──────────────────────────────────────
async function renderServiceStaffReport(output, range) {
  rangedReportShell(output, "staffrep", range);
  let last = [];
  const load = async () => {
    const r = rpcRange("staffrep");
    if (!r) return;
    const out = $("staffrep-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;
    const { data, error } = await supabase.rpc("service_staff_report", {
      p_business_id: STATE.business.id, p_from: r.fromTs, p_to: r.toTs,
    });
    if (error) { out.innerHTML = `<div class="empty-state">Could not load report: ${escapeHtml(error.message)}</div>`; return; }
    last = data || [];
    const revenue = last.reduce((a, x) => a + Number(x.revenue || 0), 0);
    const shifts = last.reduce((a, x) => a + Number(x.shifts || 0), 0);
    const variance = last.reduce((a, x) => a + Number(x.cash_variance || 0), 0);
    out.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:16px;">
        ${kpiCard("Staff", last.length)}
        ${kpiCard("Team Revenue", fmtMoney(revenue))}
        ${kpiCard("Shifts Worked", shifts)}
        ${kpiCard("Net Cash Variance", fmtMoney(variance), "", variance !== 0 ? "var(--danger)" : "")}
      </div>
      <div class="card"><div class="card-title">Service Staff Report (${r.from} → ${r.to})</div>
      <div class="table-wrap" style="max-height:560px;overflow-y:auto;"><table>
        <thead><tr><th>Staff</th><th>Role</th><th>Sales</th><th>Revenue</th><th>Items</th><th>Shifts</th><th>Shift Hours</th><th>Cash Variance</th><th>Attendance</th></tr></thead>
        <tbody>${last.length ? last.map((x) => `<tr>
          <td><b>${escapeHtml(x.staff_name)}</b></td>
          <td><span class="badge badge-blue">${escapeHtml(String(x.role || "—").replace(/_/g, " "))}</span></td>
          <td>${x.sales_count}</td><td>${fmtMoney(x.revenue)}</td><td>${x.items}</td>
          <td>${x.shifts}</td><td>${Number(x.shift_hours || 0).toFixed(1)}h</td>
          <td style="color:${Number(x.cash_variance || 0) !== 0 ? "var(--danger)" : "var(--success)"};font-weight:700;">${fmtMoney(x.cash_variance)}</td>
          <td>${Number(x.attendance_days || 0)} days · ${Number(x.attendance_hours || 0).toFixed(1)}h</td></tr>`).join("") : `<tr><td colspan="9"><div class="empty-state">No staff in this business yet.</div></td></tr>`}</tbody>
      </table></div></div>`;
  };
  await wireRanged("staffrep", load, () =>
    downloadCsv(last.map((x) => [x.staff_name, x.role || "", x.sales_count, Number(x.revenue || 0).toFixed(2), x.items, x.shifts, Number(x.shift_hours || 0).toFixed(1), Number(x.cash_variance || 0).toFixed(2), x.attendance_days, Number(x.attendance_hours || 0).toFixed(1)]),
      "Staff,Role,Sales,Revenue,Items,Shifts,Shift Hours,Cash Variance,Attendance Days,Attendance Hours", "service-staff-report.csv"));
}
