// =====================================================================
// QWICKPOS — REPORTS VIEW (Sales, Purchases, Tax, Expenses)
// =====================================================================
import {
  supabase,
  STATE,
  $,
  escapeHtml,
  fmtMoney,
  fmtDate,
  sanitizeCsvValue,
  toast,
} from "./uganda-pos-core.js";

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
  }
}

// ── SALES ANALYSIS ───────────────────────────────────────────────────
async function renderSalesTab(output, range) {
  output.innerHTML = `
    <div class="card">${rangeFormHtml("sales", range)}</div>
    <div id="sales-output"><div class="empty-state">Crunching numbers…</div></div>`;

  let lastSales = [];

  $("sales-run").addEventListener("click", () => load());
  $("sales-export").addEventListener("click", () => {
    if (!lastSales.length) {
      load().then(exportSales);
      return;
    }
    exportSales();
  });
  wireRangePresets("sales", () => load());
  await load();

  async function load() {
    const from = $("sales-from").value;
    const to = $("sales-to").value;
    if (!rangeValid("sales")) return;
    const out = $("sales-output");
    out.innerHTML = `<div class="empty-state">Crunching numbers…</div>`;

    const { data: sales } = await supabase
      .from("sales")
      .select(
        "*, sale_items(*), payments(*), cashier:app_users!cashier_id(full_name)",
      )
      .eq("business_id", STATE.business.id)
      .gte("created_at", `${from}T00:00:00`)
      .lte("created_at", `${to}T23:59:59`)
      .order("created_at", { ascending: false });

    lastSales = (sales || []).filter(
      (s) => s.status !== "voided" && s.sale_type !== "quotation",
    );

    const totalSales = lastSales.reduce(
      (a, s) => a + Number(s.grand_total_base),
      0,
    );
    const totalVat = lastSales.reduce(
      (a, s) => a + Number(s.vat_total || 0) * Number(s.exchange_rate || 1),
      0,
    );
    const totalDiscount = lastSales.reduce(
      (a, s) =>
        a + Number(s.discount_total || 0) * Number(s.exchange_rate || 1),
      0,
    );

    const paymentTotals = {};
    lastSales.forEach((s) =>
      (s.payments || []).forEach((p) => {
        if (!paymentTotals[p.method]) paymentTotals[p.method] = { amt: 0, count: 0 };
        paymentTotals[p.method].amt += Number(p.amount_base || 0);
        paymentTotals[p.method].count += 1;
      }),
    );
    const paymentsGrandTotal = Object.values(paymentTotals).reduce((a, t) => a + t.amt, 0);

    const productTally = {};
    lastSales.forEach((s) =>
      (s.sale_items || []).forEach((it) => {
        if (!productTally[it.product_name])
          productTally[it.product_name] = { qty: 0, revenue: 0 };
        productTally[it.product_name].qty += Number(it.quantity);
        productTally[it.product_name].revenue +=
          Number(it.line_total) * Number(s.exchange_rate || 1);
      }),
    );
    const topProducts = Object.entries(productTally)
      .sort((a, b) => b[1].revenue - a[1].revenue)
      .slice(0, 8);

    const cashierTally = {};
    lastSales.forEach((s) => {
      const key = s.cashier_id || "unknown";
      if (!cashierTally[key])
        cashierTally[key] = {
          name: s.cashier?.full_name || "Unknown",
          txns: 0,
          revenue: 0,
          items: 0,
        };
      cashierTally[key].txns += 1;
      cashierTally[key].revenue += Number(s.grand_total_base || 0);
      cashierTally[key].items += (s.sale_items || []).reduce(
        (a, it) => a + Number(it.quantity || 0),
        0,
      );
    });
    const cashierRanking = Object.values(cashierTally).sort(
      (a, b) => b.revenue - a.revenue,
    );
    const medal = ["🥇", "🥈", "🥉"];

    // Previous-period total for the KPI delta (lightweight aggregate query).
    const prev = prevRange(from, to);
    const { data: prevSalesRaw } = await supabase
      .from("sales")
      .select("grand_total_base, status, sale_type")
      .eq("business_id", STATE.business.id)
      .gte("created_at", `${prev.from}T00:00:00`)
      .lte("created_at", `${prev.to}T23:59:59`);
    const prevTotal = (prevSalesRaw || [])
      .filter((s) => s.status !== "voided" && s.sale_type !== "quotation")
      .reduce((a, s) => a + Number(s.grand_total_base || 0), 0);

    const itemsSold = lastSales.reduce(
      (a, s) => a + (s.sale_items || []).reduce((x, it) => x + Number(it.quantity || 0), 0),
      0,
    );
    const netSales = totalSales - totalVat;

    const dayTotals = {};
    lastSales.forEach((s) => {
      const d = String(s.created_at || "").slice(0, 10);
      if (d) dayTotals[d] = (dayTotals[d] || 0) + Number(s.grand_total_base || 0);
    });

    const branchNames = Object.fromEntries((STATE.branches || []).map((b) => [b.id, b.name]));
    const branchTally = {};
    lastSales.forEach((s) => {
      const key = s.branch_id || "main";
      if (!branchTally[key])
        branchTally[key] = { name: branchNames[key] || "Main Branch", txns: 0, revenue: 0 };
      branchTally[key].txns += 1;
      branchTally[key].revenue += Number(s.grand_total_base || 0);
    });
    const branchRanking = Object.values(branchTally).sort((a, b) => b.revenue - a.revenue);

    out.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-content"><div class="label">Total Sales</div><div class="value">${fmtMoney(totalSales)}</div>${deltaHtml(totalSales, prevTotal)}<div class="delta">${lastSales.length} transactions</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Net Sales (excl. VAT)</div><div class="value">${fmtMoney(netSales)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">VAT Collected</div><div class="value">${fmtMoney(totalVat)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Discounts Given</div><div class="value">${fmtMoney(totalDiscount)}</div></div></div>
        <div class="kpi-card"><div class="kpi-content"><div class="label">Avg. Sale Value</div><div class="value">${fmtMoney(lastSales.length ? totalSales / lastSales.length : 0)}</div></div></div>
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
        <div class="card-title">Transactions (${lastSales.length})</div>
        ${lastSales.length > 100 ? `<div class="help-text">Showing latest 100 — Export CSV for the full list.</div>` : ""}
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

  function exportSales() {
    downloadCsv(
      lastSales.map((s) => [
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
      `sales-report-${$("sales-from").value}-to-${$("sales-to").value}.csv`,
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
    <div class="card">${rangeFormHtml("tax", range)}</div>
    <div id="tax-output"><div class="empty-state">Loading…</div></div>`;

  let lastTaxRows = [];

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
  wireRangePresets("tax", () => load());
  await load();

  async function load() {
    const from = $("tax-from").value;
    const to = $("tax-to").value;
    if (!rangeValid("tax")) return;
    const out = $("tax-output");
    out.innerHTML = `<div class="empty-state">Loading…</div>`;

    const [{ data: sales, error: salesErr }, { data: expenses, error: expErr }] = await Promise.all([
      supabase
        .from("sales")
        .select("*, sale_items(*)")
        .eq("business_id", STATE.business.id)
        .gte("created_at", `${from}T00:00:00`)
        .lte("created_at", `${to}T23:59:59`),
      supabase
        .from("expenses")
        .select("amount, amount_base, currency_code, category")
        .eq("business_id", STATE.business.id)
        .gte("expense_date", from)
        .lte("expense_date", to),
    ]);

    if (expErr && (expErr.code === "42P01" || expErr.message?.includes("does not exist") || expErr.message?.includes("schema cache"))) {
      console.warn("Expenses table not found — tax report will exclude input VAT.");
    }

    const validSales = (sales || []).filter(
      (s) => s.status !== "voided" && s.sale_type !== "quotation",
    );

    // Group by tax category
    const taxGroups = {};
    validSales.forEach((s) =>
      (s.sale_items || []).forEach((it) => {
        const code = it.tax_category_code || "VAT";
        if (!taxGroups[code]) taxGroups[code] = { net: 0, vat: 0, gross: 0, items: 0 };
        const rate =
          STATE.taxCategories.find((t) => t.code === code)?.rate || 0;
        const fx = Number(s.exchange_rate || 1);
        const lineGross = Number(it.line_total || 0) * fx;
        // Prefer the VAT snapshot stored at checkout (exact); recompute
        // from the category rate only for legacy rows without one.
        const lineVat =
          it.vat_amount != null
            ? Number(it.vat_amount) * fx
            : rate > 0
              ? (lineGross * rate) / (100 + rate)
              : 0;
        taxGroups[code].gross += lineGross;
        taxGroups[code].vat += lineVat;
        taxGroups[code].net += lineGross - lineVat;
        taxGroups[code].items += 1;
      }),
    );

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
