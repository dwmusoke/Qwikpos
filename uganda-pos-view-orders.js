// =====================================================================
// QWICKPOS — ORDERS (customer orders with line items + inventory)
// Completing an order deducts stock; editing or deleting it adjusts
// inventory back (all handled atomically by the v33 RPCs).
// =====================================================================
import { makePaginationState, paginationHtml, wirePagination, supabase, STATE, $, qsa, escapeHtml, toast, openModal, closeModal, fmtMoney, fmtDate, moneyStep,
} from "./uganda-pos-core.js";
import { logAuditAction } from "./uganda-pos-view-audit.js";

let orderFilter = "all";
const oPState = makePaginationState(25);

export async function renderOrders(root) {
  root.innerHTML = `
    <div class="page-header">
      <div class="page-header-info">
        <h1>Orders</h1>
        <p>Manage customer orders and fulfillments</p>
      </div>
      <div class="page-header-actions">
        <button class="btn btn-primary" id="order-add-btn">+ New Order</button>
      </div>
    </div>
    <div class="notif-filters" id="order-filters">
      ${["all", "pending", "processing", "completed", "cancelled"].map((f) =>
        `<button class="chip ${orderFilter === f ? "active" : ""}" data-filter="${f}">${f.charAt(0).toUpperCase() + f.slice(1)}</button>`
      ).join("")}
    </div>
    <div class="card">
      <div class="table-wrap" style="max-height:600px;overflow-y:auto;">
        <table>
          <thead><tr><th>Order #</th><th>Customer</th><th>Items</th><th>Total</th><th>Status</th><th>Date</th><th></th></tr></thead>
          <tbody id="orders-tbody"><tr><td colspan="7" style="text-align:center;padding:30px;color:var(--text-muted);">Loading…</td></tr></tbody>
        </table>
      </div>
    </div>
  `;

  $("order-add-btn").addEventListener("click", () => openOrderModal());
  qsa("#order-filters .chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      orderFilter = btn.dataset.filter;
      oPState.page = 0;
      qsa("#order-filters .chip").forEach((c) => c.classList.toggle("active", c === btn));
      loadOrders();
    });
  });
  await loadOrders();
}

async function loadOrders() {
  const tbody = $("orders-tbody");
  let query = supabase.from("orders").select("*, customers(name)").eq("business_id", STATE.business.id).order("created_at", { ascending: false });
  if (orderFilter !== "all") query = query.eq("status", orderFilter);
  const { data: orders } = await query;

  if (!orders || orders.length === 0) {
    tbody.closest(".table-wrap")?.querySelector(".pagination-bar")?.remove();
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:40px;color:var(--text-muted);">No orders found</td></tr>`;
    return;
  }

  oPState.total = orders.length;
  while (oPState.page > 0 && oPState.page * oPState.pageSize >= orders.length) oPState.page--;
  oPState.hasMore = (oPState.page + 1) * oPState.pageSize < orders.length;
  const pageOrders = orders.slice(oPState.page * oPState.pageSize, (oPState.page + 1) * oPState.pageSize);

  tbody.innerHTML = pageOrders.map((o) => `
    <tr data-order-id="${o.id}">
      <td style="font-weight:700;font-family:var(--font-mono);">${escapeHtml(o.order_number || o.id.slice(0, 8))}</td>
      <td>${escapeHtml(o.customers?.name || "Walk-in")}</td>
      <td>${o.items_count ?? "—"}</td>
      <td style="font-weight:700;">${fmtMoney(o.total_base || 0)}</td>
      <td><span class="order-status-badge order-status-${o.status}">${o.status}</span>${o.stock_applied ? ' <span class="badge badge-blue" style="font-size:10px;">stock</span>' : ""}</td>
      <td style="font-size:12px;color:var(--text-muted);">${fmtDate(o.created_at)}</td>
      <td>
        <div style="display:flex;gap:4px;flex-wrap:wrap;">
          <button class="btn btn-sm btn-secondary" data-action="view" data-id="${o.id}">View</button>
          <button class="btn btn-sm btn-secondary" data-action="edit" data-id="${o.id}">Edit</button>
          <button class="btn btn-sm btn-danger" data-action="delete" data-id="${o.id}">Delete</button>
        </div>
      </td>
    </tr>
  `).join("");

  qsa('[data-action="view"]').forEach((btn) => {
    btn.addEventListener("click", () => viewOrder(orders.find((o) => o.id === btn.dataset.id)));
  });
  qsa('[data-action="edit"]').forEach((btn) => {
    btn.addEventListener("click", () => openOrderModal(orders.find((o) => o.id === btn.dataset.id)));
  });
  qsa('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener("click", () => deleteOrderById(btn.dataset.id, loadOrders));
  });
  const tableWrap = tbody.closest(".table-wrap");
  tableWrap?.querySelector(".pagination-bar")?.remove();
  tableWrap?.insertAdjacentHTML("afterend", paginationHtml(oPState));
  wirePagination(oPState, loadOrders);
}

async function deleteOrderById(id, after) {
  if (!confirm("Delete this order? If it was completed, its stock is returned to inventory. This cannot be undone.")) return;
  const { error } = await supabase.rpc("delete_order", { p_order_id: id });
  if (error) { toast("Delete failed: " + error.message, "error"); return; }
  toast("Order deleted" + " (stock restored if it had been fulfilled)", "success");
  logAuditAction({ action: "delete", entityType: "order", entityId: id, entityName: id });
  if (after) await after();
}

// ── CREATE / EDIT MODAL ──────────────────────────────────────────────
async function openOrderModal(order = null) {
  const editing = !!order;
  let orderItems = [];
  if (editing) {
    const { data } = await supabase.from("order_items").select("*").eq("order_id", order.id).order("created_at");
    orderItems = data || [];
  }

  const productRow = (it = {}) => `
    <div class="order-item-row" style="display:flex;gap:6px;align-items:flex-end;margin-bottom:6px;">
      <div class="field" style="flex:2;margin:0;">
        <label>Product</label>
        <select class="oi-product">
          ${STATE.products.map((p) => `<option value="${p.id}" data-price="${Number(p.selling_price || 0)}" ${it.product_id === p.id ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}
        </select>
      </div>
      <div class="field" style="width:76px;margin:0;"><label>Qty</label><input class="oi-qty" type="number" min="1" step="1" value="${it.quantity ?? 1}" /></div>
      <div class="field" style="width:104px;margin:0;"><label>Price</label><input class="oi-price" type="number" min="0" step="${moneyStep()}" value="${it.unit_price ?? ""}" /></div>
      <button type="button" class="btn btn-ghost btn-sm oi-remove" style="color:var(--danger);margin-bottom:2px;" title="Remove line">✕</button>
    </div>`;

  openModal(`
    <div class="modal-title-row"><h3>${editing ? "✏️ Edit" : "New"} Order${editing ? " — " + escapeHtml(order.order_number || order.id.slice(0, 8)) : ""}</h3><button class="btn btn-ghost" data-close-modal>&times;</button></div>
    <form id="order-form">
      <div class="field-row">
        <div class="field">
          <label>Customer</label>
          <select id="om-customer">
            <option value="">Walk-in Customer</option>
            ${STATE.customers.map((c) => `<option value="${c.id}" ${editing && c.id === order.customer_id ? "selected" : ""}>${escapeHtml(c.name)}</option>`).join("")}
          </select>
        </div>
        <div class="field"><label>Status</label>
          <select id="om-status">
            ${["pending", "processing", "completed", "cancelled"].map((s) => `<option value="${s}" ${editing && order.status === s ? "selected" : ""}>${s.charAt(0).toUpperCase() + s.slice(1)}</option>`).join("")}
          </select>
        </div>
      </div>
      <p class="help-text" style="margin:0 0 8px;">Status <b>Completed</b> deducts stock now; editing or deleting a completed order adjusts inventory back.</p>
      <div id="om-items">${(orderItems.length ? orderItems : [{}]).map(productRow).join("")}</div>
      <div class="flex gap" style="margin-bottom:10px;">
        <button type="button" class="btn btn-secondary btn-sm" id="om-add-line">+ Add Item</button>
        <span style="margin-left:auto;font-weight:700;" id="om-total">Total: ${fmtMoney(0)}</span>
      </div>
      <div class="field"><label>Notes</label><input id="om-notes" value="${escapeHtml(order?.notes || "")}" placeholder="Optional notes for this order" /></div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" type="button" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" type="submit">${editing ? "Save Changes" : "Create Order"}</button>
      </div>
    </form>
  `, { large: true, onMount: () => {
    const itemsEl = $("om-items");

    const updateTotal = () => {
      const total = qsa(".order-item-row", itemsEl).reduce((a, row) => {
        const qty = parseFloat(row.querySelector(".oi-qty").value) || 0;
        const price = parseFloat(row.querySelector(".oi-price").value) || 0;
        return a + qty * price;
      }, 0);
      $("om-total").textContent = "Total: " + fmtMoney(total);
    };

    const wireRow = (row) => {
      const sel = row.querySelector(".oi-product");
      const price = row.querySelector(".oi-price");
      // Default the price from the selected product when empty.
      const syncPrice = () => {
        if (!price.value) price.value = sel.selectedOptions[0]?.dataset.price || "";
        updateTotal();
      };
      sel.addEventListener("change", () => { price.value = sel.selectedOptions[0]?.dataset.price || ""; updateTotal(); });
      price.addEventListener("input", updateTotal);
      row.querySelector(".oi-qty").addEventListener("input", updateTotal);
      row.querySelector(".oi-remove").addEventListener("click", () => {
        row.remove();
        if (!qsa(".order-item-row", itemsEl).length) itemsEl.insertAdjacentHTML("beforeend", productRow());
        wireRow(itemsEl.lastElementChild);
        updateTotal();
      });
      syncPrice();
    };
    qsa(".order-item-row", itemsEl).forEach(wireRow);

    $("om-add-line").addEventListener("click", () => {
      itemsEl.insertAdjacentHTML("beforeend", productRow());
      wireRow(itemsEl.lastElementChild);
      updateTotal();
    });
    updateTotal();

    $("order-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const items = qsa(".order-item-row", itemsEl)
        .map((row) => ({
          product_id: row.querySelector(".oi-product").value,
          quantity: parseFloat(row.querySelector(".oi-qty").value) || 0,
          unit_price: parseFloat(row.querySelector(".oi-price").value) || 0,
        }))
        .filter((it) => it.product_id && it.quantity > 0);
      if (!items.length) { toast("Add at least one item with a quantity", "error"); return; }

      const submitBtn = document.querySelector('#order-form [type="submit"]');
      submitBtn.disabled = true;
      try {
        const { error } = await supabase.rpc("save_order", {
          p_order_id: editing ? order.id : null,
          p_customer_id: $("om-customer").value || null,
          p_status: $("om-status").value,
          p_items: items,
          p_notes: $("om-notes").value.trim() || null,
          p_branch_id: STATE.branch?.id || null,
        });
        if (error) throw error;
        toast(editing ? "Order updated (inventory adjusted)" : "Order created", "success");
        logAuditAction({ action: editing ? "update" : "create", entityType: "order", entityId: editing ? order.id : null, entityName: order?.order_number || "Order", newValue: { items, status: $("om-status").value } });
        closeModal();
        await loadOrders();
      } catch (err) {
        toast("Save failed: " + (err.message || err), "error");
        submitBtn.disabled = false;
      }
    });
  }});
}

// ── VIEW MODAL ──────────────────────────────────────────────────────
async function viewOrder(order) {
  const { data: items } = await supabase.from("order_items").select("*").eq("order_id", order.id).order("created_at");
  const lines = items || [];
  openModal(`
    <div class="modal-title-row"><h3>Order ${escapeHtml(order.order_number || order.id.slice(0, 8))}</h3><button class="btn btn-ghost" data-close-modal>&times;</button></div>
    <div style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);">
        <span class="text-muted">Customer</span><span>${escapeHtml(order.customers?.name || "Walk-in")}</span>
      </div>
      <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);">
        <span class="text-muted">Status</span><span><span class="order-status-badge order-status-${order.status}">${order.status}</span>${order.stock_applied ? ' <span class="badge badge-blue" style="font-size:10px;">stock applied</span>' : ""}</span>
      </div>
      <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);">
        <span class="text-muted">Date</span><span style="font-size:13px;">${fmtDate(order.created_at)}</span>
      </div>
      ${order.notes ? `<div style="padding:8px 0;border-bottom:1px solid var(--border);"><span class="text-muted">Notes:</span> ${escapeHtml(order.notes)}</div>` : ""}
    </div>
    <div class="card" style="margin:0 0 14px;">
      <div class="card-title">Items (${lines.length})</div>
      ${lines.length ? `<table style="width:100%;font-size:13px;">
        <thead><tr><th style="text-align:left;">Product</th><th>Qty</th><th style="text-align:right;">Price</th><th style="text-align:right;">Line</th></tr></thead>
        <tbody>${lines.map((it) => `<tr><td>${escapeHtml(it.product_name)}</td><td style="text-align:center;">${it.quantity}</td><td style="text-align:right;">${fmtMoney(it.unit_price)}</td><td style="text-align:right;">${fmtMoney(it.line_total)}</td></tr>`).join("")}</tbody>
      </table>` : `<div class="empty-state" style="padding:12px;">No line items (legacy order).</div>`}
      <div style="display:flex;justify-content:space-between;padding-top:10px;font-weight:700;border-top:1px solid var(--border);margin-top:8px;">
        <span>Total</span><span>${fmtMoney(order.total_base || 0)}</span>
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      ${order.status !== "processing" ? `<button class="btn btn-secondary" data-action="processing" data-id="${order.id}">Mark Processing</button>` : ""}
      ${order.status !== "completed" ? `<button class="btn btn-primary" data-action="completed" data-id="${order.id}">Mark Completed</button>` : ""}
      ${order.status !== "cancelled" ? `<button class="btn btn-danger" data-action="cancelled" data-id="${order.id}">Cancel</button>` : ""}
      <button class="btn btn-secondary" data-action="delete" data-id="${order.id}" style="color:var(--danger);">Delete</button>
    </div>
  `, { large: true });

  qsa("[data-action]").forEach((btn) => {
    if (btn.dataset.closeModal !== undefined || btn.dataset.id !== order.id) return;
    btn.addEventListener("click", async () => {
      const action = btn.dataset.action;
      if (action === "delete") {
        closeModal();
        await deleteOrderById(order.id, loadOrders);
        return;
      }
      const { error } = await supabase.rpc("set_order_status", { p_order_id: order.id, p_status: action });
      if (error) { toast("Update failed: " + error.message, "error"); return; }
      toast(action === "completed" ? "Order completed — stock deducted" : action === "cancelled" ? "Order cancelled (stock restored if it was fulfilled)" : "Order updated", "success");
      closeModal();
      await loadOrders();
    });
  });
}
