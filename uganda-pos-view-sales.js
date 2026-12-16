// =====================================================================
// QWICKPOS — SALES MODULE
// List, Add New (POS), Sales Return
// =====================================================================
import { getReceiptShareLink,
  supabase, STATE, $, qsa, escapeHtml, toast, openModal, closeModal,
  fmtMoney, fmtDate, sanitizeCsvValue, refreshProducts,
  makePaginationState, paginationHtml, wirePagination,
  printHtml, printThermalReceipt, thermalReceiptHtml, receiptHtml, emptyStateHtml,
  buildEfrisCreditDebitPayload,
} from './uganda-pos-core.js';

let activeTab = 'list';

export async function renderSalesModule(root) {
  root.innerHTML = `
    <div class="page-header">
      <div class="page-header-info"><h1 data-i18n="nav.sales">Sales</h1><p>Manage sales transactions and returns</p></div>
    </div>
    <div class="notif-filters" id="sales-tabs">
      ${[
        ['list', '📋 Sales List'],
        ['add', '➕ Add New Sale'],
        ['returns', '↩️ Sales Returns'],
        ['drafts', '🗂️ Drafts'],
        ['import', '📥 Import Sales'],
      ].map(([k, l]) => `<button class="chip ${activeTab === k ? 'active' : ''}" data-tab="${k}">${l}</button>`).join('')}
    </div>
    <div id="sales-body"></div>
  `;

  root.querySelectorAll('#sales-tabs .chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      root.querySelectorAll('#sales-tabs .chip').forEach((c) => c.classList.toggle('active', c === btn));
      renderTab();
    });
  });

  await renderTab();

  async function renderTab() {
    const body = $('sales-body');
    if (activeTab === 'list') await renderSalesListTab(body);
    else if (activeTab === 'add') { window.location.hash = '#pos'; activeTab = 'list'; renderTab(); }
    else if (activeTab === 'returns') await renderReturnsTab(body);
    else if (activeTab === 'drafts') await renderDraftsTab(body);
    else if (activeTab === 'import') await renderImportTab(body);
  }
}

// ── SALES LIST ───────────────────────────────────────────────────────
async function renderSalesListTab(body) {
  const from = new Date(); from.setDate(from.getDate() - 30);
  body.innerHTML = `
    <div class="card">
      <div class="field-row" style="align-items:end;">
        <div class="field"><label>From</label><input type="date" id="sl-from" value="${from.toISOString().slice(0, 10)}" /></div>
        <div class="field"><label>To</label><input type="date" id="sl-to" value="${new Date().toISOString().slice(0, 10)}" /></div>
        <div class="field"><label>Status</label><select id="sl-status"><option value="">All</option><option value="paid">Paid</option><option value="partial">Partial</option><option value="credit">Credit</option><option value="unpaid">Unpaid</option></select></div>
        <button class="btn btn-primary" id="sl-run">Run</button>
        <button class="btn btn-secondary" id="sl-export">Export CSV</button>
      </div>
    </div>
    <div id="sl-output"><div class="empty-state">Loading…</div></div>`;

  let lastSales = [];
  const sState = makePaginationState(25);
  $('sl-run').addEventListener('click', () => { sState.page = 0; load(); });
  $('sl-export').addEventListener('click', () => exportSales());
  await load();

  async function load() {
    const from = $('sl-from').value;
    const to = $('sl-to').value;
    const status = $('sl-status').value;
    const out = $('sl-output');
    out.innerHTML = `<div class="empty-state">Loading…</div>`;

    let query = supabase.from('sales').select('*, sale_items(*), payments(*), cashier:app_users!cashier_id(full_name), customer:customers(name)')
      .eq('business_id', STATE.business.id)
      .neq('status', 'voided')
      .neq('status', 'held')
      .gte('created_at', `${from}T00:00:00`).lte('created_at', `${to}T23:59:59`)
      .order('created_at', { ascending: false });
    if (status) query = query.eq('payment_status', status);

    let { data: sales, error: salesErr } = await query;

    // Fallback: if joins fail, try simple select
    if (salesErr) {
      console.warn('Sales join query failed, trying simple query:', salesErr);
      let simpleQuery = supabase.from('sales').select('*')
        .eq('business_id', STATE.business.id)
        .neq('status', 'voided')
      .neq('status', 'held')
        .gte('created_at', `${from}T00:00:00`).lte('created_at', `${to}T23:59:59`)
        .order('created_at', { ascending: false });
      if (status) simpleQuery = simpleQuery.eq('payment_status', status);
      const simpleResult = await simpleQuery;
      sales = simpleResult.data;
      if (simpleResult.error) console.warn('Simple sales query also failed:', simpleResult.error);
    }
    lastSales = sales || [];

    sState.total = lastSales.length;
    sState.hasMore = (sState.page + 1) * sState.pageSize < lastSales.length;
    const pageSales = lastSales.slice(sState.page * sState.pageSize, (sState.page + 1) * sState.pageSize);

    const total = lastSales.reduce((a, s) => a + Number(s.grand_total_base || 0), 0);
    const vat = lastSales.reduce((a, s) => a + Number(s.vat_total || 0) * Number(s.exchange_rate || 1), 0);
    const paidCount = lastSales.filter((s) => s.payment_status === 'paid').length;
    const partialCount = lastSales.filter((s) => s.payment_status === 'partial').length;
    const creditCount = lastSales.filter((s) => s.payment_status === 'credit').length;
    const paidAmount = lastSales.reduce((a, s) => a + (s.payment_status === 'paid' ? Number(s.grand_total_base || 0) : 0), 0);
    const partialAmount = lastSales.reduce((a, s) => a + (s.payment_status === 'partial' ? Number(s.grand_total_base || 0) : 0), 0);
    const creditAmount = lastSales.reduce((a, s) => a + (s.payment_status === 'credit' ? Number(s.grand_total_base || 0) : 0), 0);

    out.innerHTML = `
      <div class="dash-section" style="margin-bottom:16px;">
        <div class="dash-section-header"><h2 class="dash-section-title">Sales KPIs</h2></div>
        <div class="kpi-grid">
          <div class="kpi-card"><div class="kpi-icon" style="background:#eef7ff;">🧾</div><div class="kpi-content"><div class="label">Total Sales</div><div class="value">${fmtMoney(total, STATE.business?.base_currency)}</div><div class="delta">${lastSales.length} transactions</div></div></div>
          <div class="kpi-card"><div class="kpi-icon" style="background:#f3f0ff;">🏛️</div><div class="kpi-content"><div class="label">VAT Collected</div><div class="value">${fmtMoney(vat, STATE.business?.base_currency)}</div></div></div>
          <div class="kpi-card"><div class="kpi-icon" style="background:#eefaf0;">✅</div><div class="kpi-content"><div class="label">Paid</div><div class="value">${fmtMoney(paidAmount, STATE.business?.base_currency)}</div><div class="delta">${paidCount} transactions</div></div></div>
          <div class="kpi-card"><div class="kpi-icon" style="background:#fff7ed;">⏳</div><div class="kpi-content"><div class="label">Partial / Credit</div><div class="value">${fmtMoney(partialAmount + creditAmount, STATE.business?.base_currency)}</div><div class="delta">${partialCount} partial · ${creditCount} credit</div></div></div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">Sales (${lastSales.length})</div>
        <div class="table-wrap" style="max-height:500px;overflow-y:auto;">
          <table><thead><tr><th>Invoice</th><th>Date</th><th>Customer</th><th>Cashier</th><th>Items</th><th>Total</th><th>Paid</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${pageSales.map((s) => {
              const items = s.sale_items || [];
              return `<tr>
                <td><b>${escapeHtml(s.sale_number)}</b></td>
                <td>${fmtDate(s.created_at)}</td>
                <td>${escapeHtml(s.customer?.name || 'Walk-in')}</td>
                <td>${escapeHtml(s.cashier?.full_name || '—')}</td>
                <td>${items.length}</td>
                <td>${fmtMoney(s.grand_total_base)}</td>
                <td>${fmtMoney((s.payments || []).reduce((a, p) => a + Number(p.amount_base || 0), 0))}</td>
                <td><span class="badge ${s.payment_status === 'paid' ? 'badge-green' : s.payment_status === 'credit' ? 'badge-red' : 'badge-yellow'}">${s.payment_status}</span></td>
                <td class="flex gap">
                  <button class="btn btn-ghost btn-sm" data-view-sale="${s.id}">View</button>
                  <button class="btn btn-ghost btn-sm" data-return-sale="${s.id}" ${s.payment_status === 'credit' ? '' : ''}>Return</button>
                </td></tr>`;
            }).join('')}
            ${!lastSales.length ? `<tr><td colspan="9">${emptyStateHtml("🧾", "No Sales Yet", "Sales will appear here once you start selling from the POS. Date range may also be too narrow.", "Go to POS →", () => { document.querySelector('[data-route="pos"]')?.click(); })}</td></tr>` : ''}
          </tbody></table>
        </div>
        ${lastSales.length ? paginationHtml(sState) : ''}
      </div>`;

    qsa('[data-view-sale]', body).forEach((btn) => btn.addEventListener('click', () => viewSale(btn.dataset.viewSale)));
    qsa('[data-return-sale]', body).forEach((btn) => btn.addEventListener('click', () => initiateReturn(btn.dataset.returnSale)));
    if (lastSales.length) wirePagination(sState, load);
  }

  function exportSales() {
    const rows = lastSales.map((s) => [s.sale_number, s.created_at, s.customer?.name || 'Walk-in', s.cashier?.full_name || '', (s.payments || []).reduce((a, p) => a + Number(p.amount_base || 0), 0), s.grand_total_base, s.payment_status]);
    const csv = [['Invoice', 'Date', 'Customer', 'Cashier', 'Amount Paid', 'Total', 'Status'], ...rows]
      .map((r) => r.map((v) => `"${sanitizeCsvValue(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = `sales-${$('sl-from').value}-to-${$('sl-to').value}.csv`; a.click(); URL.revokeObjectURL(url);
  }

  async function viewSale(saleId) {
    const { data: sale } = await supabase.from('sales').select('*, sale_items(*), payments(*), cashier:app_users!cashier_id(full_name), customer:customers(name)').eq('id', saleId).single();
    if (!sale) { toast('Sale not found', 'error'); return; }

    let thermalWidth = 80;
    openModal(`
      <div class="modal-title-row"><h3>Sale — ${escapeHtml(sale.sale_number)}</h3></div>
      <div class="summary-row"><span>Date</span><span>${fmtDate(sale.created_at)}</span></div>
      <div class="summary-row"><span>Customer</span><span>${escapeHtml(sale.customer?.name || 'Walk-in')}</span></div>
      <div class="summary-row"><span>Cashier</span><span>${escapeHtml(sale.cashier?.full_name || '—')}</span></div>
      <div class="summary-row"><span>Payment Status</span><span class="badge ${sale.payment_status === 'paid' ? 'badge-green' : 'badge-yellow'}">${sale.payment_status}</span></div>
      <div class="card-title" style="margin-top:12px;">Items</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Product</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead>
        <tbody>
          ${(sale.sale_items || []).map((it) => `<tr><td>${escapeHtml(it.product_name)}</td><td>${it.quantity}</td><td>${fmtMoney(it.unit_price)}</td><td>${fmtMoney(it.line_total)}</td></tr>`).join('')}
        </tbody></table></div>
      <div class="summary-row" style="font-weight:700;border-top:2px solid var(--border);padding-top:8px;margin-top:8px;"><span>Total</span><span>${fmtMoney(sale.grand_total_base)}</span></div>
      <div class="card-title" style="margin-top:12px;">Payments</div>
      ${(sale.payments || []).map((p) => `<div class="summary-row"><span style="text-transform:capitalize;">${escapeHtml(p.method)}</span><span>${fmtMoney(p.amount_base)}</span></div>`).join('')}
      <div class="flex gap" style="margin-top:14px;flex-wrap:wrap;">
        <div class="field" style="min-width:160px;">
          <label style="font-size:11px;">Paper Size</label>
          <select id="thermal-paper-size" style="width:100%;padding:8px 10px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);">
            <option value="80" selected>80mm (Standard)</option>
            <option value="58">58mm (Small)</option>
          </select>
        </div>
        <button class="btn btn-secondary" data-print-thermal="${sale.id}">🖨️ Thermal Print</button>
        <button class="btn btn-secondary" data-print-receipt="${sale.id}">🖨️ Print (A4)</button>
        <button class="btn btn-secondary" id="sale-copy-link-btn">🔗 Copy receipt link</button>
        <button class="btn btn-secondary" data-download-csv="${sale.id}">📥 Download CSV</button>
        <button class="btn btn-secondary" data-close-modal>Close</button>
      </div>
    `, {
      large: true,
      onMount: () => {
        const paperSelect = $("thermal-paper-size");
        paperSelect?.addEventListener("change", () => { thermalWidth = parseInt(paperSelect.value); });
        const thermalBtn = document.querySelector("[data-print-thermal]");
        thermalBtn?.addEventListener("click", () => {
          // Pass the sale as fetched (sale_items in DB shape) — the receipt
          // builders read product_name/quantity/unit_price/line_total via
          // cartTotalsSnapshot; remapping fields here blanked the items.
          const thermalHtml = thermalReceiptHtml({
            sale,
            business: STATE.business,
            docLabel: "RECEIPT",
            currencyCode: sale.currency_code || "UGX",
            width: thermalWidth,
          });
          printThermalReceipt(thermalHtml, { width: thermalWidth, title: `Receipt ${sale.sale_number}` });
        });
        document.getElementById("sale-copy-link-btn")?.addEventListener("click", async () => {
          try {
            const link = await getReceiptShareLink(sale);
            await navigator.clipboard.writeText(link);
            toast("Receipt link copied — anyone with it can view this receipt", "success", 4000);
          } catch (e) {
            toast("Could not create receipt link: " + e.message, "error");
          }
        });
        const printBtn = document.querySelector("[data-print-receipt]");
        printBtn?.addEventListener("click", () => {
          // receiptHtml(sale, opts) — defined in view-pos, re-exported via
          // core; reads STATE.business + sale.* directly.
          const receipt = receiptHtml(sale, { docLabel: "RECEIPT" });
          printHtml(receipt, `Receipt ${sale.sale_number}`);
        });
        const csvBtn = document.querySelector("[data-download-csv]");
        csvBtn?.addEventListener("click", () => {
          const rows = (sale.sale_items || []).map((it) => [it.product_name, it.quantity, it.unit_price, it.line_total]);
          const csv = [["Product", "Qty", "Unit Price", "Total"], ...rows]
            .map((r) => r.map((v) => `"${sanitizeCsvValue(v).replace(/"/g, '""')}"`).join(",")).join("\n");
          const blob = new Blob([csv], { type: "text/csv" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a"); a.href = url; a.download = `sale-${sale.sale_number}.csv`; a.click();
          URL.revokeObjectURL(url);
        });
      },
    });
  }
}

// ── SALES RETURNS ────────────────────────────────────────────────────
async function renderReturnsTab(body) {
  body.innerHTML = `
    <div class="card">
      <div class="card-title" style="justify-content:space-between;">
        <span>Sales Returns</span>
        <button class="btn btn-primary btn-sm" id="new-return-btn">+ New Return</button>
      </div>
    </div>
    <div id="ret-output"><div class="empty-state">Loading…</div></div>`;

  $('new-return-btn').addEventListener('click', () => initiateReturn());
  await loadReturns();

  async function loadReturns() {
    const out = $('ret-output');
    const { data: returns } = await supabase.from('sales_returns').select('*, sale:sales(sale_number), items:sale_return_items(*, product:products(name))')
      .eq('business_id', STATE.business.id).order('created_at', { ascending: false });

    const retList = returns || [];
    out.innerHTML = retList.length ? `
      <div class="card"><div class="table-wrap" style="max-height:500px;overflow-y:auto;">
        <table><thead><tr><th>Return #</th><th>Date</th><th>Original Sale</th><th>Refund</th><th>Method</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${retList.map((r) => `<tr>
            <td><b>${escapeHtml(r.return_number || '—')}</b></td>
            <td>${fmtDate(r.created_at)}</td>
            <td>${escapeHtml(r.sale?.sale_number || '—')}</td>
            <td>${fmtMoney(r.refund_amount)}</td>
            <td style="text-transform:capitalize;">${escapeHtml((r.refund_method || 'cash').replace('_', ' '))}</td>
            <td><span class="badge ${r.status === 'completed' ? 'badge-green' : r.status === 'rejected' ? 'badge-red' : 'badge-yellow'}">${r.status}</span></td>
            <td>${r.status === 'pending' ? `<button class="btn btn-secondary btn-sm" data-approve-ret="${r.id}">Approve</button>` : ''}</td>
          </tr>`).join('')}
        </tbody></table>
      </div></div>` : '<div class="card"><div class="empty-state">No sales returns yet.</div></div>';

    qsa('[data-approve-ret]', body).forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('Approve this return? Stock will be restored.')) return;
      const ret = retList.find((x) => x.id === btn.dataset.approveRet);
      // Atomic restock via RPC (v21): locks the return row, restores to
      // the ORIGINAL sale's branch, completes in one transaction, and
      // errors if already completed. Replaces the client read-modify-
      // write upsert that raced and restocked the approver's branch.
      const { error: rpcErr } = await supabase.rpc('complete_sale_return', { p_return_id: ret.id });
      if (rpcErr) { toast('Failed: ' + rpcErr.message, 'error'); return; }
      await refreshProducts().catch(() => {});

      // Create EFRIS credit note if requested and live mode is on
      if (ret.efris_credit_note && STATE.business.efris_live_enabled && ret.sale_id) {
        try {
          const { data: origSale } = await supabase.from('sales').select('*').eq('id', ret.sale_id).single();
          if (origSale) {
            const { data: origInvoice } = await supabase.from('efris_invoices')
              .select('*').eq('sale_id', ret.sale_id).eq('status', 'accepted')
              .order('created_at', { ascending: false }).limit(1).maybeSingle();
            const returnItemsForEfris = (ret.items || []).map((it) => ({
              ...it,
              tax_category_code: 'VAT',
              product_name: it.product?.name || 'Returned item',
            }));
            const payload = buildEfrisCreditDebitPayload({
              originalInvoice: origInvoice,
              returnItems: returnItemsForEfris,
              business: STATE.business,
              customer: origSale.customer_id ? { id: origSale.customer_id } : null,
              reason: ret.reason || `Credit note for ${ret.return_number}`,
              invoiceType: '2',
              operator: STATE.appUser?.full_name || 'Cashier',
            });
            await supabase.from('efris_invoices').insert({
              business_id: STATE.business.id,
              sale_id: ret.sale_id,
              fiscal_invoice_number: `CN-${ret.return_number}`,
              invoice_type: '2',
              original_invoice_id: origInvoice?.id || null,
              supplier_tin: STATE.business.tin,
              gross_amount: payload.invoice?.summary?.grossAmount || 0,
              vat_amount: payload.invoice?.summary?.taxAmount || 0,
              currency_code: origSale.currency_code || 'UGX',
              status: 'pending',
              payload_json: payload,
              customer_name: origSale.customer?.name || 'Walk-in',
            });
            toast('EFRIS credit note staged — submit from EFRIS tab', 'default', 5000);
          }
        } catch (e) {
          toast('Failed to create EFRIS credit note: ' + e.message, 'error', 6000);
        }
      }

      toast('Return approved, stock restored', 'success');
      loadReturns();
    }));
  }
}

async function initiateReturn(saleId) {
  let sale = null;
  if (saleId) {
    const { data } = await supabase.from('sales').select('*, sale_items(*, product:products(name, id))').eq('id', saleId).single();
    sale = data;
  }

  openModal(`
    <div class="modal-title-row"><h3>Sales Return</h3></div>
    ${!sale
      ? `<div class="field"><label>Search Sale</label><input id="ret-search" placeholder="Type invoice number\u2026" /></div>
         <div id="ret-search-results"></div>`
      : `<div class="summary-row"><span>Original Sale</span><span><b>${escapeHtml(sale.sale_number)}</b></span></div>
         <div class="summary-row"><span>Total</span><span>${fmtMoney(sale.grand_total_base)}</span></div>
         <div class="card-title" style="margin-top:12px;">Select Items to Return</div>
         <div id="ret-items">
           ${(sale.sale_items || []).map((it, i) => `
             <div class="field-row" style="align-items:end; margin-bottom:8px;">
               <div class="field" style="flex:2;"><label>${escapeHtml(it.product_name)}</label></div>
               <div class="field" style="flex:1;"><label>Ordered: ${it.quantity}</label></div>
               <div class="field" style="flex:1;"><label>Return Qty</label><input type="number" min="0" max="${it.quantity}" value="0" data-ret-qty="${i}" data-ret-item="${it.id}" data-ret-pid="${it.product_id}" data-ret-price="${it.unit_price}" /></div>
             </div>`).join('')}
         </div>
         <div class="field"><label>Reason</label><input id="ret-reason" placeholder="Reason for return" /></div>
         <div class="field"><label>Refund Method</label><select id="ret-method"><option value="cash">Cash</option><option value="mobile_money">Mobile Money</option><option value="bank">Bank Transfer</option><option value="card">Card</option><option value="exchange">Exchange</option></select></div>
         ${STATE.business.efris_live_enabled ? `<label style="display:flex;align-items:center;gap:8px;margin-top:8px;font-size:12.5px;"><input type="checkbox" id="ret-efris-credit" checked /> Create EFRIS credit note on approval</label>` : ''}
         <button class="btn btn-primary btn-block" id="ret-submit" style="margin-top:14px;">Submit Return</button>`}
    </div>
    <button class="btn btn-secondary btn-block" data-close-modal style="margin-top:8px;">Cancel</button>
  `, {
    large: !!sale,
    onMount: () => {
      if (!sale) {
        $('ret-search')?.addEventListener('input', async (e) => {
          const term = e.target.value.trim();
          if (term.length < 2) { $('ret-search-results').innerHTML = ''; return; }
          const { data } = await supabase.from('sales').select('id, sale_number, created_at, grand_total_base').eq('business_id', STATE.business.id).ilike('sale_number', `%${term}%`).limit(5);
          $('ret-search-results').innerHTML = (data || []).map((s) => `<div class="summary-row" style="cursor:pointer;" data-pick-sale="${s.id}"><span>${escapeHtml(s.sale_number)}</span><span>${fmtMoney(s.grand_total_base)}</span></div>`).join('');
          qsa('[data-pick-sale]', $('ret-search-results')).forEach((el) => el.addEventListener('click', () => { closeModal(); initiateReturn(el.dataset.pickSale); }));
        });
        return;
      }

      $('ret-submit')?.addEventListener('click', async () => {
        const items = [];
        let totalRefund = 0;
        qsa('[data-ret-qty]').forEach((inp) => {
          const qty = parseInt(inp.value) || 0;
          if (qty > 0) {
            const refund = qty * Number(inp.dataset.retPrice);
            totalRefund += refund;
            items.push({ sale_item_id: inp.dataset.retItem, product_id: inp.dataset.retPid, quantity: qty, unit_price: Number(inp.dataset.retPrice), refund_amount: refund });
          }
        });
        if (!items.length) { toast('Select at least one item to return', 'error'); return; }

        const { data: retNum } = await supabase.rpc('next_return_number');
        const { error } = await supabase.from('sales_returns').insert({
          business_id: STATE.business.id, branch_id: STATE.branch?.id,
          sale_id: sale.id, return_number: retNum || `RET-${Date.now()}`,
          reason: $('ret-reason').value.trim() || null,
          refund_amount: totalRefund, refund_method: $('ret-method').value,
          status: 'pending', created_by: STATE.appUser.id,
          efris_credit_note: $('ret-efris-credit')?.checked || false,
        });
        if (error) { toast('Failed: ' + error.message, 'error'); return; }

        // Insert return items
        const { data: ret } = await supabase.from('sales_returns').select('id').eq('return_number', retNum).single();
        if (ret) {
          const returnItems = items.map((it) => ({ ...it, return_id: ret.id }));
          await supabase.from('sale_return_items').insert(returnItems);
        }

        toast('Return submitted for approval', 'success');
        closeModal();
        renderTab();
      });
    }
  });
}

// ── HELD DRAFTS TAB (v29) ────────────────────────────────────────────
async function renderDraftsTab(body) {
  body.innerHTML = `<div class="empty-state">Loading drafts…</div>`;
  const { data, error } = await supabase
    .from('sales')
    .select('*, sale_items(*), customers(name)')
    .eq('business_id', STATE.business.id)
    .eq('status', 'held')
    .order('created_at', { ascending: false })
    .limit(100);
  const drafts = data || [];
  body.innerHTML = `
    <div class="card">
      <div class="card-title">🗂️ Held Drafts (${drafts.length})</div>
      <p class="help-text" style="margin-bottom:12px;">Carts parked from the POS with “Hold Sale”. Resuming loads the draft back into the till — stock is only deducted when the resumed sale is checked out.</p>
      ${error ? `<div class="empty-state">Could not load drafts: ${escapeHtml(error.message)}</div>` : `
      <div class="table-wrap"><table>
        <thead><tr><th>Draft</th><th>Date</th><th>Customer</th><th>Items</th><th>Total</th><th></th></tr></thead>
        <tbody>${drafts.length ? drafts.map((d) => `<tr>
          <td><b>${escapeHtml(d.sale_number)}</b></td>
          <td>${fmtDate(d.created_at)}</td>
          <td>${escapeHtml(d.customers?.name || 'Walk-in')}</td>
          <td>${(d.sale_items || []).length}</td>
          <td>${fmtMoney(d.grand_total_base || d.grand_total || 0)}</td>
          <td style="white-space:nowrap;">
            <button class="btn btn-primary btn-sm" data-draft-resume="${d.id}">Resume at POS</button>
            <button class="btn btn-ghost btn-sm" data-draft-delete="${d.id}">Delete</button>
          </td></tr>`).join('') : `<tr><td colspan="6"><div class="empty-state">No held drafts. Park a cart from the POS with “Hold Sale”.</div></td></tr>`}</tbody>
      </table></div>`}
    </div>`;
  qsa('[data-draft-resume]', body).forEach((btn) => btn.addEventListener('click', () => {
    sessionStorage.setItem('ugpos_resume_held', btn.dataset.draftResume);
    window.location.hash = '#pos';
    if (window.location.hash === '#pos') {
      // Already on the POS route hash — nudge the router by re-entering.
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  }));
  qsa('[data-draft-delete]', body).forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('Delete this held draft?')) return;
    const { error: delErr } = await supabase.from('sales').delete().eq('id', btn.dataset.draftDelete);
    if (delErr) { toast('Delete failed: ' + delErr.message, 'error'); return; }
    toast('Draft deleted', 'success');
    renderDraftsTab(body);
  }));
}

// ── IMPORT SALES TAB (v29) ───────────────────────────────────────────
// Opening sales history from a previous system. Rows sharing a
// sale_number become one multi-item sale. Imported sales carry
// source='imported': the DB excludes them from stock deduction, GL
// posting and operational balance sync (they are history, not new
// transactions). Duplicate sale numbers are skipped.
async function renderImportTab(body) {
  body.innerHTML = `
    <div class="card">
      <div class="card-title">📥 Import Opening Sales</div>
      <p class="help-text" style="margin-bottom:12px;">
        CSV columns: <b>sale_number</b> (required, unique), <b>date</b>, <b>customer_name</b>, <b>customer_phone</b>,
        <b>sku</b> (or barcode / product_name), <b>qty</b>, <b>unit_price</b>, <b>method</b> (cash/mobile_money/bank/card/credit),
        <b>payment_status</b> (paid/partial/credit/unpaid). One row per item — repeat the sale_number for multi-item sales.
        Imported sales do <b>not</b> deduct stock or post to the GL.
      </p>
      <div class="flex gap" style="margin-bottom:14px;">
        <button class="btn btn-secondary" id="imp-sample-btn">📄 Download Sample CSV</button>
      </div>
      <div class="field"><label>CSV File</label><input type="file" id="imp-file" accept=".csv,.tsv,.txt" /></div>
      <button class="btn btn-primary btn-block" id="imp-run-btn" style="margin-top:14px;">Import Sales</button>
      <div id="imp-result" style="margin-top:14px;"></div>
    </div>`;

  $('imp-sample-btn').addEventListener('click', () => {
    const csv = 'sale_number,date,customer_name,customer_phone,sku,qty,unit_price,method,payment_status\n' +
      'INV-1001,2026-11-02,Jane Customer,+256700111222,SUG1,2,4000,mobile_money,paid\n' +
      'INV-1001,2026-11-02,Jane Customer,+256700111222,OIL2,1,10500,mobile_money,paid\n' +
      'INV-1002,2026-11-03,,,,SUG1,5,4000,cash,paid\n';
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'import-sales-sample.csv'; a.click();
    URL.revokeObjectURL(url);
  });

  $('imp-run-btn').addEventListener('click', async () => {
    const file = $('imp-file').files?.[0];
    if (!file) { toast('Choose a CSV file first', 'error'); return; }
    const btn = $('imp-run-btn');
    btn.disabled = true;
    const resultEl = $('imp-result');
    try {
      const text = await file.text();
      const parsed = parseCsv(text);
      if (!parsed.rows.length) throw new Error('No data rows found in the file.');
      const { data: existing } = await supabase.from('sales').select('sale_number').eq('business_id', STATE.business.id).limit(10000);
      const numbers = new Set((existing || []).map((s) => String(s.sale_number)));
      const groups = new Map();
      for (const row of parsed.rows) {
        const num = String(row.sale_number || row.invoice || '').trim();
        const key = num || `IMP-${Date.now()}-${groups.size}`;
        if (!groups.has(key)) groups.set(key, { number: num || key, rows: [] });
        groups.get(key).rows.push(row);
      }
      let imported = 0, skippedDup = 0, skippedItems = 0;
      const errors = [];
      const customerCache = new Map();
      const findCustomer = async (name, phone) => {
        const key = (phone || name || '').toLowerCase();
        if (!key) return null;
        if (customerCache.has(key)) return customerCache.get(key);
        let cust = STATE.customers.find((c) => (phone && c.phone === phone) || (name && c.name.toLowerCase() === name.toLowerCase())) || null;
        if (!cust && name) {
          const { data: created, error } = await supabase.from('customers').insert({
            business_id: STATE.business.id,
            name,
            phone: phone || null,
          }).select().single();
          if (!error) { cust = created; STATE.customers.push(created); }
        }
        customerCache.set(key, cust);
        return cust;
      };
      const baseCcy = STATE.business.base_currency || 'UGX';
      for (const group of groups.values()) {
        if (numbers.has(String(group.number))) { skippedDup++; continue; }
        const items = [];
        let vatTotal = 0, subtotalNet = 0;
        for (const row of group.rows) {
          const sku = String(row.sku || '').trim();
          const barcode = String(row.barcode || '').trim();
          const pname = String(row.product_name || row.product || '').trim();
          const product = STATE.products.find((p) => (sku && p.sku === sku) || (barcode && p.barcode === barcode) || (pname && p.name.toLowerCase() === pname.toLowerCase())) || null;
          if (!product) { skippedItems++; continue; }
          const qty = parseFloat(row.qty || row.quantity) || 1;
          const unitPrice = parseFloat(row.unit_price) || Number(product.selling_price || 0);
          const gross = qty * unitPrice;
          const rate = Number(STATE.taxCategories.find((t) => t.code === (product.tax_category_code || 'VAT'))?.rate || 0);
          const vat = Math.round((gross * rate / (100 + rate) + Number.EPSILON) * 100) / 100;
          const net = Math.round((gross - vat) * 100) / 100;
          vatTotal += vat;
          subtotalNet += net;
          items.push({
            product_id: product.id,
            product_name: product.name,
            quantity: qty,
            unit_price: unitPrice,
            cost_price: Number(product.cost_price || 0),
            discount: 0,
            tax_category_code: product.tax_category_code || 'VAT',
            vat_rate: rate,
            vat_amount: vat,
            line_total: net,
          });
        }
        if (!items.length) { errors.push(`${group.number}: no matching products`); continue; }
        const first = group.rows[0];
        const customer = await findCustomer(String(first.customer_name || '').trim(), String(first.customer_phone || '').trim());
        const rawMethod = String(first.method || first.payment_method || '').trim().toLowerCase();
        const method = ['cash', 'mobile_money', 'bank', 'card', 'credit'].includes(rawMethod) ? rawMethod : 'cash';
        let paymentStatus = String(first.payment_status || '').trim().toLowerCase();
        if (!['paid', 'partial', 'credit', 'unpaid'].includes(paymentStatus)) paymentStatus = method === 'credit' ? 'credit' : 'paid';
        const grand = Math.round((subtotalNet + vatTotal) * 100) / 100;
        const dateStr = String(first.date || '').trim();
        const createdAt = /^\d{4}-\d{2}-\d{2}/.test(dateStr) ? `${dateStr.slice(0, 10)}T12:00:00` : new Date().toISOString();
        const { data: sale, error: saleErr } = await supabase.from('sales').insert({
          business_id: STATE.business.id,
          branch_id: STATE.branch?.id || null,
          sale_number: String(group.number),
          customer_id: customer?.id || null,
          cashier_id: STATE.appUser.id,
          currency_code: baseCcy,
          exchange_rate: 1,
          subtotal: subtotalNet,
          discount_total: 0,
          vat_total: vatTotal,
          grand_total: grand,
          grand_total_base: grand,
          status: 'completed',
          payment_status: paymentStatus,
          sale_type: 'retail',
          source: 'imported',
          notes: 'Imported opening sale',
          created_at: createdAt,
        }).select().single();
        if (saleErr) { errors.push(`${group.number}: ${saleErr.message}`); continue; }
        const { error: itemsErr } = await supabase.from('sale_items').insert(items.map((it) => ({ ...it, sale_id: sale.id })));
        if (itemsErr) { errors.push(`${group.number}: items — ${itemsErr.message}`); continue; }
        if (paymentStatus !== 'unpaid' && paymentStatus !== 'credit') {
          const paidAmt = paymentStatus === 'partial' ? grand / 2 : grand;
          const { error: payErr } = await supabase.from('payments').insert({
            sale_id: sale.id,
            method,
            provider: null,
            currency_code: baseCcy,
            amount: paidAmt,
            amount_base: paidAmt,
            reference: null,
            received_by: STATE.appUser.id,
          });
          if (payErr) errors.push(`${group.number}: payment — ${payErr.message}`);
        }
        imported++;
      }
      logAuditAction({ action: 'import', entityType: 'sale', entityId: null, entityName: 'Sales import', newValue: { imported, skippedDup, skippedItems } });
      resultEl.innerHTML = `
        <div class="card" style="margin:0;">
          <div class="card-title">Import Summary</div>
          <div class="summary-row"><span>Sales imported</span><span><b>${imported}</b></span></div>
          <div class="summary-row"><span>Skipped (duplicate sale numbers)</span><span>${skippedDup}</span></div>
          <div class="summary-row"><span>Skipped item rows (product not found)</span><span>${skippedItems}</span></div>
          ${errors.length ? `<div class="help-text" style="margin-top:8px;color:var(--danger);">${errors.slice(0, 10).map((e) => escapeHtml(e)).join('<br>')}${errors.length > 10 ? `<br>…and ${errors.length - 10} more` : ''}</div>` : ''}
        </div>`;
      toast(`Imported ${imported} sale(s)${skippedDup ? `, skipped ${skippedDup} duplicate(s)` : ''}`, 'success');
    } catch (e) {
      toast('Import failed: ' + (e.message || e), 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

function parseCsv(text) {
  const splitLine = (line) => {
    const out = [];
    let cur = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',' || ch === '	') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length);
  if (!lines.length) return { headers: [], rows: [] };
  const headers = splitLine(lines[0]).map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const rows = lines.slice(1).map((line) => {
    const cells = splitLine(line);
    const row = {};
    headers.forEach((h, i) => { row[h] = (cells[i] || '').trim(); });
    return row;
  });
  return { headers, rows };
}
