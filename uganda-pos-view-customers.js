// =====================================================================
// QWICKPOS — CUSTOMERS (CRM) VIEW
// =====================================================================
import { makePaginationState, paginationHtml, wirePagination,
  supabase,
  STATE,
  $,
  qsa,
  escapeHtml,
  toast,
  openModal,
  closeModal,
  fmtMoney,
  refreshCustomers,
  refreshCustomerGroups,
  rowMenuHtml,
  wireRowMenus,
  refreshPriceGroups,
  fmtDate,
  printHtml,
  emptyStateHtml,
  tinValidationError,
  moneyStep,
} from "./uganda-pos-core.js";
import { logAuditAction } from "./uganda-pos-view-audit.js";

const custPState = makePaginationState(25);

export async function renderCustomers(root) {
  root.innerHTML = `
    <div class="page-header">
      <div class="page-header-info">
        <h1>Customers</h1>
        <p>${STATE.customers.length} customers on file</p>
      </div>
      <div class="page-header-actions">
        <button class="btn btn-primary" id="add-customer-btn">+ Add Customer</button>
        <button class="btn btn-secondary" id="import-customers-btn">📥 Import CSV</button>
        <button class="btn btn-secondary" id="customer-groups-btn">🏷️ Customer Groups</button>
      </div>
    </div>
    <div class="card" style="margin-bottom:14px;">
      <div class="card-title">⭐ Loyalty Program</div>
      <div class="field-row" style="align-items:end;">
        <div class="field"><label style="display:flex;gap:6px;align-items:center;"><input type="checkbox" id="loy-enabled" ${STATE.business.loyalty_enabled ? "checked" : ""} style="width:auto;" /> Enabled</label></div>
        <div class="field"><label>Earn 1 pt per (base ccy)</label><input id="loy-earn" type="number" min="1" step="1" value="${STATE.business.loyalty_earn_per_unit || 1000}" /></div>
        <div class="field"><label>1 pt worth (base ccy)</label><input id="loy-redeem" type="number" min="0" step="${moneyStep()}" value="${STATE.business.loyalty_redeem_value || 10}" /></div>
        <button class="btn btn-secondary" id="loy-save">Save</button>
      </div>
      <p class="help-text">Points are earned on the amount paid (excluding redemptions) and printed on receipts.</p>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Name</th><th>Phone</th><th>TIN</th><th>Address</th><th>Group</th><th>Balance</th><th>Actions</th></tr></thead>
        <tbody id="cust-table-body"></tbody>
      </table>
    </div>
  `;
  renderTable();
  $("add-customer-btn").addEventListener("click", () => openCustomerModal());
  $("import-customers-btn")?.addEventListener("click", () => openCustomerImportModal());
  $("customer-groups-btn")?.addEventListener("click", () => openGroupsModal());
  $("loy-save")?.addEventListener("click", async () => {
    const updates = {
      loyalty_enabled: $("loy-enabled")?.checked || false,
      loyalty_earn_per_unit: Math.max(1, Number($("loy-earn")?.value || 1000)),
      loyalty_redeem_value: Math.max(0.01, Number($("loy-redeem")?.value || 10)),
    };
    const { error } = await supabase.from("businesses").update(updates).eq("id", STATE.business.id);
    if (error) { toast("Failed: " + error.message, "error"); return; }
    Object.assign(STATE.business, updates);
    toast("Loyalty settings saved", "success");
  });
}

function renderTable() {
  const tbody = $("cust-table-body");
  if (!STATE.customers.length) {
    tbody.innerHTML = `<tr><td colspan="7">
      ${emptyStateHtml("👥", "No Customers Yet", "Add your first customer or import them from a CSV file to start tracking sales and statements.", "+ Add Customer", () => openCustomerModal())}
      <div style="text-align:center;margin-bottom:14px;"><button class="btn btn-secondary btn-sm" onclick="document.getElementById('import-customers-btn')?.click()">📥 Import from CSV</button></div>
    </td></tr>`;
    tbody.closest(".table-wrap")?.querySelector(".pagination-bar")?.remove();
    return;
  }

  custPState.total = STATE.customers.length;
  while (custPState.page > 0 && custPState.page * custPState.pageSize >= STATE.customers.length) custPState.page--;
  custPState.hasMore = (custPState.page + 1) * custPState.pageSize < STATE.customers.length;
  const pageCustomers = STATE.customers.slice(custPState.page * custPState.pageSize, (custPState.page + 1) * custPState.pageSize);

  tbody.innerHTML = pageCustomers
    .map(
      (c) => `
    <tr>
      <td>
        <div style="display:flex;align-items:center;gap:8px;">
          <div style="width:32px;height:32px;border-radius:50%;background:var(--brand-light);display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;color:var(--brand);">${escapeHtml((c.name || "?")[0])}</div>
          <div><b style="font-size:13px;">${escapeHtml(c.name)}</b><br><span style="font-size:11px;color:var(--text-muted);">${escapeHtml(c.email || c.phone || "—")}</span></div>
        </div>
      </td>
      <td style="font-size:12px;">${escapeHtml(c.phone || "—")}</td>
      <td style="font-size:12px;">${escapeHtml(c.tin || "—")}</td>
      <td style="font-size:12px;">${escapeHtml(c.address || "—")}</td>
      <td>${c.group_id ? `<span class="badge badge-blue">${escapeHtml(STATE.customerGroups.find((g) => g.id === c.group_id)?.name || "—")}</span>` : "—"}</td>
      <td><span class="badge ${Number(c.balance) > 0 ? "badge-yellow" : "badge-green"}">${fmtMoney(c.balance || 0)}</span></td>
      <td>${rowMenuHtml(c.id, [
        { key: "edit", label: "Edit customer", icon: "✏️" },
        { key: "statement", label: "Statement", icon: "📄" },
        { key: "share", label: "Share info", icon: "📋" },
        { key: "delete", label: "Delete", icon: "🗑️", danger: true },
      ])}</td>
    </tr>`,
    )
    .join("");

  wireRowMenus(tbody);
  qsa("[data-menu-action]", tbody).forEach((b) => b.addEventListener("click", async () => {
    const id = b.dataset.menuOwner;
    const act = b.dataset.menuAction;
    if (act === "edit") openCustomerModal(id);
    else if (act === "statement") openStatementModal(id);
    else if (act === "share") {
      const c = STATE.customers.find((x) => x.id === id);
      if (!c) return;
      const info = `Customer: ${c.name}\nPhone: ${c.phone || "—"}\nEmail: ${c.email || "—"}\nTIN: ${c.tin || "—"}\nAddress: ${c.address || "—"}\nBalance: ${fmtMoney(c.balance || 0)}`;
      navigator.clipboard?.writeText(info).then(() => toast("Customer info copied", "success"));
    } else if (act === "delete") {
      if (!confirm("Delete this customer? This cannot be undone.")) return;
      const { error } = await supabase.from("customers").delete().eq("id", id);
      if (error) { toast("Delete failed: " + error.message, "error"); return; }
      toast("Customer deleted", "success");
      await refreshCustomers();
      renderTable();
    }
  }));
  const tableWrap = tbody.closest(".table-wrap");
  tableWrap?.querySelector(".pagination-bar")?.remove();
  tableWrap?.insertAdjacentHTML("afterend", paginationHtml(custPState));
  wirePagination(custPState, renderTable);
}


async function openGroupsModal() {
  const [{ data: groups }, { data: priceGroups }] = await Promise.all([
    supabase.from("customer_groups").select("*").eq("business_id", STATE.business.id).order("name"),
    supabase.from("price_groups").select("*").eq("business_id", STATE.business.id).order("name"),
  ]);
  const list = groups || [];
  const pgName = (id) => (priceGroups || []).find((p) => p.id === id)?.name || "—";
  openModal(`
    <div class="modal-title-row"><h3>🏷️ Customer Groups</h3></div>
    <p class="help-text" style="margin-bottom:10px;">Groups segment customers (wholesale, retail, VIP…). A group can carry a price group, which reprices that customer's sales at the till. Manage price groups under Products → Price Groups.</p>
    <div class="field-row" style="align-items:end;">
      <div class="field" style="flex:2;"><label>Group Name</label><input id="cg-name" placeholder="e.g. Wholesale" /></div>
      <div class="field"><label>Discount %</label><input id="cg-discount" type="number" step="${moneyStep()}" min="0" value="0" /></div>
      <div class="field"><label>Price Group</label><select id="cg-price-group"><option value="">— None —</option>${(priceGroups || []).map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></div>
      <button class="btn btn-primary" id="cg-save">Add Group</button>
    </div>
    <input type="hidden" id="cg-editing" value="" />
    <div class="table-wrap" style="margin-top:12px;"><table>
      <thead><tr><th>Name</th><th>Discount</th><th>Price Group</th><th>Customers</th><th>Status</th><th></th></tr></thead>
      <tbody>${list.length ? list.map((g) => `<tr>
        <td><b>${escapeHtml(g.name)}</b></td>
        <td>${g.discount_pct || 0}%</td>
        <td>${escapeHtml(pgName(g.price_group_id))}</td>
        <td>${STATE.customers.filter((c) => c.group_id === g.id).length}</td>
        <td><span class="badge ${g.is_active === false ? "badge-gray" : "badge-green"}">${g.is_active === false ? "inactive" : "active"}</span></td>
        <td style="white-space:nowrap;">
          <button class="btn btn-secondary btn-sm" data-cg-edit="${g.id}">Edit</button>
          <button class="btn btn-ghost btn-sm" data-cg-toggle="${g.id}">${g.is_active === false ? "Activate" : "Deactivate"}</button>
          <button class="btn btn-ghost btn-sm" data-cg-delete="${g.id}" style="color:var(--danger);">Delete</button>
        </td></tr>`).join("") : `<tr><td colspan="6"><div class="empty-state">No customer groups yet.</div></td></tr>`}</tbody>
    </table></div>
    <button class="btn btn-secondary btn-block" data-close-modal style="margin-top:12px;">Close</button>
  `, { large: true, onMount: () => {
    qsa("[data-cg-edit]").forEach((btn) => btn.addEventListener("click", () => {
      const g = list.find((x) => x.id === btn.dataset.cgEdit);
      if (!g) return;
      $("cg-name").value = g.name;
      $("cg-discount").value = g.discount_pct || 0;
      $("cg-price-group").value = g.price_group_id || "";
      $("cg-editing").value = g.id;
      $("cg-save").textContent = "Save Group";
    }));
    qsa("[data-cg-delete]").forEach((btn) => btn.addEventListener("click", async () => {
      const g = list.find((x) => x.id === btn.dataset.cgDelete);
      if (!g) return;
      if (!confirm(`Delete group "${g.name}"? Members are kept and become ungrouped.`)) return;
      const { error } = await supabase.from("customer_groups").delete().eq("id", g.id);
      if (error) { toast("Delete failed: " + error.message, "error"); return; }
      toast("Group deleted", "success");
      await refreshCustomerGroups();
      closeModal();
      openGroupsModal();
    }));
    qsa("[data-cg-toggle]").forEach((btn) => btn.addEventListener("click", async () => {
      const g = list.find((x) => x.id === btn.dataset.cgToggle);
      if (!g) return;
      const { error } = await supabase.from("customer_groups").update({ is_active: g.is_active === false }).eq("id", g.id);
      if (error) { toast("Update failed: " + error.message, "error"); return; }
      await refreshCustomerGroups();
      closeModal();
      openGroupsModal();
    }));
    $("cg-save").addEventListener("click", async () => {
      const name = $("cg-name").value.trim();
      if (!name) { toast("Group name is required", "error"); return; }
      const editingId = $("cg-editing").value || null;
      const record = {
        business_id: STATE.business.id,
        name,
        discount_pct: parseFloat($("cg-discount").value) || 0,
        price_group_id: $("cg-price-group").value || null,
      };
      const query = editingId
        ? supabase.from("customer_groups").update(record).eq("id", editingId)
        : supabase.from("customer_groups").insert(record);
      const { error } = await query;
      if (error) { toast("Save failed: " + error.message, "error"); return; }
      toast(editingId ? "Group updated" : "Group added", "success");
      logAuditAction({ action: editingId ? "update" : "create", entityType: "customer_group", entityId: editingId, entityName: name, newValue: record });
      await refreshCustomerGroups();
      closeModal();
      openGroupsModal();
    });
  }});
}

function openCustomerModal(customerId) {
  const editing = !!customerId;
  const c = editing ? STATE.customers.find((x) => x.id === customerId) : {};
  openModal(
    `
    <div class="modal-title-row"><h3>${editing ? "Edit" : "Add"} Customer</h3></div>
    <div class="field"><label>Full Name *</label><input id="cf-name" value="${escapeHtml(c.name || "")}" /></div>
    <div class="field-row">
      <div class="field"><label>Phone</label><input id="cf-phone" value="${escapeHtml(c.phone || "")}" /></div>
      <div class="field"><label>Email</label><input id="cf-email" value="${escapeHtml(c.email || "")}" /></div>
    </div>
    <div class="field-row">
      <div class="field"><label>TIN (for EFRIS B2B invoices)</label><input id="cf-tin" value="${escapeHtml(c.tin || "")}" /></div>
      <div class="field"><label>Credit Limit (UGX)</label><input type="number" step="${moneyStep()}" id="cf-credit" value="${c.credit_limit ?? 0}" /></div>
    </div>
    <div class="field"><label>Address</label><input id="cf-address" value="${escapeHtml(c.address || "")}" /></div>
    <div class="field"><label style="display:flex;gap:8px;align-items:center;font-size:13px;"><input type="checkbox" id="cf-rem-optout" ${c.reminder_opt_out ? "checked" : ""} style="width:auto;" /> Do not send payment reminders to this customer</label></div>
    <div class="field-row">
      <div class="field"><label>Customer Group</label><select id="cf-group"><option value="">— None —</option>${(STATE.customerGroups || []).filter((g) => g.is_active !== false).map((g) => `<option value="${g.id}" ${c.group_id === g.id ? "selected" : ""}>${escapeHtml(g.name)}</option>`).join("")}</select></div>
      <div class="field"><label>Price Group (overrides group)</label><select id="cf-price-group"><option value="">— Default —</option>${(STATE.priceGroups || []).filter((g) => g.is_active !== false).map((g) => `<option value="${g.id}" ${c.price_group_id === g.id ? "selected" : ""}>${escapeHtml(g.name)} (${g.adjustment_pct}%)</option>`).join("")}</select></div>
    </div>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="save-customer-btn">${editing ? "Save Changes" : "Add Customer"}</button>
    </div>
  `,
    {
      onMount: () => {
        $("save-customer-btn").addEventListener("click", async () => {
          const name = $("cf-name").value.trim();
          if (!name) {
            toast("Customer name is required", "error");
            return;
          }
          const record = {
            business_id: STATE.business.id,
            name,
            phone: $("cf-phone").value.trim() || null,
            email: $("cf-email").value.trim() || null,
            tin: $("cf-tin").value.trim() || null,
            credit_limit: parseFloat($("cf-credit").value) || 0,
            address: $("cf-address").value.trim() || null,
            group_id: $("cf-group")?.value || null,
            price_group_id: $("cf-price-group")?.value || null,
            reminder_opt_out: $("cf-rem-optout")?.checked || false,
          };
          if (record.tin) {
            const tinErr = tinValidationError(record.tin);
            if (tinErr) {
              toast(tinErr, "error");
              return;
            }
          }
          const query = editing
            ? supabase.from("customers").update(record).eq("id", customerId)
            : supabase.from("customers").insert(record);
          const { error } = await query;
          if (error) {
            toast("Save failed: " + error.message, "error");
            return;
          }
          toast(editing ? "Customer updated" : "Customer added", "success");
          logAuditAction({ action: editing ? 'update' : 'create', entityType: 'customer', entityId: editing ? customerId : null, entityName: name, newValue: record });
          closeModal();
          await refreshCustomers();
          renderTable();
        });
      },
    },
  );
}

async function openStatementModal(customerId) {
  const c = STATE.customers.find((x) => x.id === customerId);
  openModal(
    `<div class="modal-title-row"><h3>Statement — ${escapeHtml(c.name)}</h3></div><div class="empty-state">Loading…</div>`,
    { large: true },
  );

  const { data: sales } = await supabase
    .from("sales")
    .select("*")
    .eq("customer_id", customerId)
    .neq("status", "voided")
    .order("created_at", { ascending: false })
    .limit(50);
  // Quotations aren't purchases yet — leave them out of the statement/lifetime total.
  const rows = (sales || []).filter((s) => s.sale_type !== "quotation");
  const total = rows.reduce((a, s) => a + Number(s.grand_total_base || 0), 0);

  openModal(
    `
    <div class="modal-title-row"><h3>Statement — ${escapeHtml(c.name)}</h3></div>
    <div class="summary-row"><span>Current Balance</span><span><b>${fmtMoney(c.balance || 0)}</b></span></div>
    <div class="summary-row"><span>Lifetime Purchases</span><span>${fmtMoney(total)}</span></div>
    <div class="table-wrap" style="margin-top:12px; max-height:340px; overflow-y:auto;">
      <table>
        <thead><tr><th>Invoice</th><th>Date</th><th>Status</th><th>Total</th></tr></thead>
        <tbody>
          ${
            rows.length
              ? rows
                  .map(
                    (s) => `
            <tr><td>${escapeHtml(s.sale_number)}</td><td>${fmtDate(s.created_at)}</td>
            <td><span class="badge ${s.payment_status === "paid" ? "badge-green" : "badge-yellow"}">${s.payment_status}</span></td>
            <td>${fmtMoney(s.grand_total_base)}</td></tr>
          `,
                  )
                  .join("")
              : '<tr><td colspan="4"><div class="empty-state">No purchases yet.</div></td></tr>'
          }
        </tbody>
      </table>
    </div>
    <button class="btn btn-secondary btn-block" data-close-modal style="margin-top:14px;">Close</button>
    <button class="btn btn-primary btn-block" id="print-stmt-btn" style="margin-top:8px;">🖨️ Print Statement</button>
    `,
    { large: true },
  );

  // Print statement handler
  const printBtn = document.getElementById("print-stmt-btn");
  if (printBtn) {
    printBtn.addEventListener("click", () => {
      const stmtHtml = `
        <div style="font-family:sans-serif; max-width:600px; margin:0 auto; padding:20px;">
          <div style="text-align:center; border-bottom:2px solid #333; padding-bottom:12px; margin-bottom:16px;">
            <h1 style="margin:0; font-size:20px;">${escapeHtml(STATE.business?.name || "Qwickpos")}</h1>
            <p style="margin:4px 0 0; color:#666; font-size:12px;">Customer Statement</p>
          </div>
          <div style="display:flex; justify-content:space-between; margin-bottom:16px;">
            <div><b>Customer:</b> ${escapeHtml(c.name)}<br><b>Phone:</b> ${escapeHtml(c.phone || "—")}</div>
            <div style="text-align:right;"><b>Balance:</b> ${fmtMoney(c.balance || 0)}<br><b>Date:</b> ${new Date().toLocaleDateString()}</div>
          </div>
          <div style="margin-bottom:12px;"><b>Lifetime Purchases:</b> ${fmtMoney(total)}</div>
          <table style="width:100%; border-collapse:collapse; font-size:13px;">
            <thead><tr style="background:#f4f4f4;"><th style="padding:8px; text-align:left; border-bottom:1px solid #ddd;">Invoice</th><th style="padding:8px; text-align:left; border-bottom:1px solid #ddd;">Date</th><th style="padding:8px; text-align:left; border-bottom:1px solid #ddd;">Status</th><th style="padding:8px; text-align:right; border-bottom:1px solid #ddd;">Total</th></tr></thead>
            <tbody>
              ${rows.map((s) => `<tr><td style="padding:6px 8px; border-bottom:1px solid #eee;">${escapeHtml(s.sale_number)}</td><td style="padding:6px 8px; border-bottom:1px solid #eee;">${fmtDate(s.created_at)}</td><td style="padding:6px 8px; border-bottom:1px solid #eee;">${s.payment_status}</td><td style="padding:6px 8px; border-bottom:1px solid #eee; text-align:right;">${fmtMoney(s.grand_total_base)}</td></tr>`).join("")}
            </tbody>
          </table>
          <div style="margin-top:24px; text-align:center; color:#999; font-size:11px;">Generated by Qwickpos</div>
        </div>`;
      printHtml(stmtHtml, `Statement — ${c.name}`);
    });
  }
}

function openCustomerImportModal() {
  const csvSample = 'name,phone,email,address,opening_balance\n' +
    'John Mukasa,+256772123456,john@example.com,Kampala Rd 12,0\n' +
    'Sarah Nabatanzi,+256701234567,sarah@example.com,Entebbe Rd 45,50000\n' +
    'Peter Okello,+256751234567,peter@example.com,Gulu Town,0';
  openModal(`
    <div class="modal-title-row"><h3>Import Customers from CSV</h3></div>
    <p class="help-text" style="margin-bottom:12px;">Download the sample template to see the expected format, then upload your file.</p>
    <div class="flex gap" style="margin-bottom:14px;">
      <button class="btn btn-secondary" id="cust-dl-sample">📄 Download Sample CSV</button>
    </div>
    <div class="field"><label>CSV File</label><input type="file" id="cust-import-file" accept=".csv" /></div>
    <div class="field"><label>Default Balance (if not in CSV)</label><input type="number" id="cust-default-balance" value="0" /></div>
    <button class="btn btn-primary btn-block" id="cust-import-run" style="margin-top:14px;">Import</button>
  `, { onMount: () => {
    $('cust-dl-sample').addEventListener('click', () => {
      const blob = new Blob([csvSample], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'qwickpos-customer-import-sample.csv'; a.click();
      URL.revokeObjectURL(url);
    });
    $('cust-import-run').addEventListener('click', async () => {
      const file = $('cust-import-file').files[0];
      if (!file) { toast('Select a CSV file', 'error'); return; }
      const text = await file.text();
      const lines = text.split('\n').filter((l) => l.trim());
      if (lines.length < 2) { toast('CSV is empty', 'error'); return; }
      const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
      const nameIdx = headers.indexOf('name');
      if (nameIdx < 0) { toast('CSV must have a name column', 'error'); return; }
      const phoneIdx = headers.indexOf('phone');
      const emailIdx = headers.indexOf('email');
      const addressIdx = headers.indexOf('address');
      const balanceIdx = headers.indexOf('opening_balance');
      const defaultBalance = parseFloat($('cust-default-balance').value) || 0;
      let count = 0;
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',');
        const name = cols[nameIdx]?.trim();
        if (!name) continue;
        const { error } = await supabase.from('customers').insert({
          business_id: STATE.business.id, name,
          phone: cols[phoneIdx]?.trim() || null,
          email: cols[emailIdx]?.trim() || null,
          address: cols[addressIdx]?.trim() || null,
          balance: parseFloat(cols[balanceIdx]) || defaultBalance,
        });
        if (!error) count++;
      }
      toast(`Imported ${count} customers`, 'success');
      await refreshCustomers();
      closeModal();
      renderTable();
    });
  }});
}
