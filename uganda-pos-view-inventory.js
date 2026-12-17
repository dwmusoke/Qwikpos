// =====================================================================
// QWICKPOS — INVENTORY VIEW (v2)
// Full inventory management: products, stock, transfers, imports, counts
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
  fmtDate,
  refreshProducts,
  stockFor,
  hasFeature,
  bizFlags,
  createNotification,
  resizeImage,
  moneyStep,
} from "./uganda-pos-core.js";
import { logAuditAction } from "./uganda-pos-view-audit.js";

const JSBARCODE_CDN =
  "https://cdnjs.cloudflare.com/ajax/libs/jsbarcode/3.11.5/JsBarcode.all.min.js";

let invSearch = "";
let invTab = "products";

export async function renderInventory(root) {
  const _f = bizFlags();
  const _allowTab = {
    products: true,
    batches: _f.batches || _f.expiry,
    transfers: !_f.service,
    stockcount: !_f.service,
    counthistory: !_f.service,
    movements: !_f.service,
    purchase: !_f.service,
    production: _f.production,
    valuation: !_f.service,
  };
  if (!_allowTab[invTab]) invTab = "products";

  root.innerHTML = `
    <div class="page-header">
      <div class="page-header-info">
        <h1>Inventory</h1>
        <p>${STATE.products.length} products · ${STATE.categories.length} categories · ${STATE.branches.length} branches</p>
      </div>
    </div>

    <div class="admin-tabs" id="inv-tabs">
      ${([
        ["products", "Products"],
        ["batches", "Batches"],
        ["transfers", "Transfers"],
        ["stockcount", "Stock Count"],
        ["counthistory", "Count History"],
        ["movements", "History"],
        ["purchase", "Purchase Orders"],
        ["production", "Production"],
        ["valuation", "Valuation"],
      ].filter(([k]) => _allowTab[k]))
        .map(
          ([k, l]) =>
            `<button class="admin-tab ${invTab === k ? "active" : ""}" data-tab="${k}">${l}</button>`,
        )
        .join("")}
    </div>

    <div id="inv-tab-content"></div>
  `;

  qsa(".admin-tab", root).forEach((tab) => {
    tab.addEventListener("click", () => {
      if (!_allowTab[tab.dataset.tab]) return;
      invTab = tab.dataset.tab;
      qsa(".admin-tab", root).forEach((t) =>
        t.classList.toggle("active", t.dataset.tab === invTab),
      );
      renderInvTab();
    });
  });

  function renderInvTab() {
    const el = $("inv-tab-content");
    if (invTab === "products") renderProductsTab(el);
    else if (invTab === "batches") renderBatchesTab(el);
    else if (invTab === "transfers") renderTransfersTab(el);
    else if (invTab === "stockcount") renderStockCountTab(el);
    else if (invTab === "counthistory") renderCountHistoryTab(el);
    else if (invTab === "movements") renderMovementsTab(el);
    else if (invTab === "purchase") renderPurchaseTab(el);
    else if (invTab === "production") renderProductionTab(el);
    else if (invTab === "valuation") renderValuationTab(el);
  }

  renderInvTab();
}

// ---------------------------------------------------------------------
// PRODUCTS TAB
// ---------------------------------------------------------------------
const invPState = makePaginationState(25);

function renderProductsTab(el) {
  el.innerHTML = `
    <div class="flex gap" style="margin-bottom:14px;flex-wrap:wrap">
      <div class="pos-search-row" style="flex:1;min-width:200px;max-width:380px">
        <input id="inv-search" placeholder="Search products, SKU or scan barcode…" />
      </div>
      <button class="btn btn-secondary" id="manage-categories-btn">🏷️ Categories</button>
      <button class="btn btn-secondary" id="import-products-btn">📥 Import CSV</button>
      <button class="btn btn-secondary" id="bulk-labels-btn">🏷️ Print Labels</button>
      <button class="btn btn-secondary" id="scan-camera-btn" title="Scan barcode with camera">📷 Scan</button>
      <button class="btn btn-primary" id="add-product-btn">+ Add Product</button>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Product</th><th>Category</th><th>Cost</th><th>Price</th><th>Stock</th><th>Tax</th>${STATE.business.efris_live_enabled ? "<th>EFRIS</th>" : ""}<th>Expiry</th><th>Batches</th><th></th></tr>
        </thead>
        <tbody id="inv-table-body"></tbody>
      </table>
    </div>
  `;

  renderProductTable();
  $("inv-search")?.addEventListener("input", (e) => {
    invSearch = e.target.value.toLowerCase();
    invPState.page = 0;
    renderProductTable();
  });
  $("add-product-btn")?.addEventListener("click", () => openProductModal());
  $("manage-categories-btn")?.addEventListener("click", () =>
    openCategoriesModal(),
  );
  $("bulk-labels-btn")?.addEventListener("click", () => openBulkLabelsModal());
  $("import-products-btn")?.addEventListener("click", () => openImportModal());
  $("scan-camera-btn")?.addEventListener("click", () => openCameraScanner());
}

function renderProductTable() {
  const tbody = $("inv-table-body");
  if (!tbody) return;
  let list = STATE.products;
  if (invSearch) {
    list = list.filter(
      (p) =>
        p.name.toLowerCase().includes(invSearch) ||
        (p.sku || "").toLowerCase().includes(invSearch) ||
        (p.barcode || "").toLowerCase().includes(invSearch),
    );
  }

  invPState.total = list.length;
  while (invPState.page > 0 && invPState.page * invPState.pageSize >= list.length) invPState.page--;
  invPState.hasMore = (invPState.page + 1) * invPState.pageSize < list.length;
  const pageList = list.slice(invPState.page * invPState.pageSize, (invPState.page + 1) * invPState.pageSize);

  if (!list.length) {
    tbody.closest(".table-wrap")?.querySelector(".pagination-bar")?.remove();
    const colSpan = STATE.business.efris_live_enabled ? 11 : 10;
    tbody.innerHTML = `<tr><td colspan="${colSpan}"><div class="empty-state">No products yet. Click "Add Product" or "Import CSV" to get started.</div></td></tr>`;
    return;
  }

  const efrisOn = STATE.business.efris_live_enabled;

  tbody.innerHTML = pageList
    .map((p) => {
      const cat = STATE.categories.find((c) => c.id === p.category_id);
      const stock = stockFor(p.id);
      const low = stock <= Number(p.reorder_level || 0);
      const expiringSoon =
        p.expiry_date &&
        (new Date(p.expiry_date) - new Date()) / (1000 * 60 * 60 * 24) <= 30 &&
        new Date(p.expiry_date) > new Date();
      const expired = p.expiry_date && new Date(p.expiry_date) < new Date();
      return `
      <tr>
        <td>
          <div style="display:flex;align-items:center;gap:10px">
            ${p.image_url ? `<div class="inv-product-img"><img src="${escapeHtml(p.image_url)}" alt="" /></div>` : `<div class="inv-product-emoji">📦</div>`}
            <div><b>${escapeHtml(p.name)}</b>${expired ? ' <span class="badge badge-red" style="font-size:10px;">EXPIRED</span>' : expiringSoon ? ' <span class="badge badge-yellow" style="font-size:10px;">EXPIRING SOON</span>' : ""}<br/><span class="text-muted" style="font-size:11.5px;">SKU: ${escapeHtml(p.sku || "—")} · Barcode: ${escapeHtml(p.barcode || "—")}</span></div>
          </div>
        </td>
        <td>${escapeHtml(cat?.name || "—")}</td>
        <td>${fmtMoney(p.cost_price)}</td>
        <td>${fmtMoney(p.selling_price)}</td>
        <td><span class="badge ${low ? "badge-red" : "badge-green"}">${stock} ${escapeHtml(p.unit || "pc")}</span></td>
        <td><span class="badge badge-blue">${escapeHtml(p.tax_category_code || "VAT")}</span></td>
        ${efrisOn ? `<td>${p.efris_registered_at ? '<span class="badge badge-green">registered</span>' : `<button class="btn btn-secondary btn-sm" data-efris-register="${p.id}">Register</button>`}</td>` : ""}
        <td>${expired ? `<span class="badge badge-red">EXPIRED</span>` : expiringSoon ? `<span class="badge badge-yellow">${Math.ceil((new Date(p.expiry_date) - new Date()) / (1000*60*60*24))}d</span>` : p.expiry_date ? `<span style="font-size:12px;color:var(--text-muted)">${p.expiry_date}</span>` : `<span style="font-size:12px;color:var(--text-faint)">—</span>`}</td>
        <td>${p.has_batches ? `<span class="badge badge-blue">tracked</span>` : `<span style="font-size:12px;color:var(--text-faint)">—</span>`}</td>
        <td class="flex gap">
          <button class="btn btn-secondary btn-sm" data-edit="${p.id}">Edit</button>
          <button class="btn btn-secondary btn-sm" data-stock="${p.id}">Stock</button>
          <button class="btn btn-secondary btn-sm" data-label="${p.id}">Label</button>
        </td>
      </tr>`;
    })
    .join("");

  const tableWrap = tbody.closest(".table-wrap");
  tableWrap?.querySelector(".pagination-bar")?.remove();
  tableWrap?.insertAdjacentHTML("afterend", paginationHtml(invPState));
  wirePagination(invPState, renderProductTable);

  qsa("[data-edit]", tbody).forEach((b) =>
    b.addEventListener("click", () => openProductModal(b.dataset.edit)),
  );
  qsa("[data-stock]", tbody).forEach((b) =>
    b.addEventListener("click", () => openStockModal(b.dataset.stock)),
  );
  qsa("[data-label]", tbody).forEach((b) =>
    b.addEventListener("click", () => printBarcodeLabels([b.dataset.label])),
  );
  qsa("[data-efris-register]", tbody).forEach((b) =>
    b.addEventListener("click", async () => {
      b.disabled = true;
      b.textContent = "Registering…";
      const { data, error } = await supabase.functions.invoke(
        "efris-register-product",
        { body: { productId: b.dataset.efrisRegister } },
      );
      if (error || !data?.success) {
        toast(
          "EFRIS registration failed: " +
            (data?.error || error?.message || "unknown error"),
          "error",
          6000,
        );
        b.disabled = false;
        b.textContent = "Register";
        return;
      }
      toast("Product registered with EFRIS", "success");
      await refreshProducts();
      renderProductTable();
    }),
  );
}

// ---------------------------------------------------------------------
// ADD / EDIT PRODUCT
// ---------------------------------------------------------------------
function openProductModal(productId) {
  const editing = !!productId;
  const p = editing ? STATE.products.find((x) => x.id === productId) : {};

  openModal(
    `
    <div class="modal-title-row"><h3>${editing ? "Edit" : "Add"} Product</h3></div>
    <div class="field"><label>Product Name *</label><input id="pf-name" value="${escapeHtml(p.name || "")}" /></div>
    <div class="field-row">
      <div class="field"><label>SKU</label><input id="pf-sku" value="${escapeHtml(p.sku || "")}" /></div>
      <div class="field"><label>Barcode</label><input id="pf-barcode" value="${escapeHtml(p.barcode || "")}" /></div>
    </div>
    <div class="field-row">
      <div class="field"><label>Category</label>
        <select id="pf-category"><option value="">—</option>${STATE.categories.map((c) => `<option value="${c.id}" ${p.category_id === c.id ? "selected" : ""}>${escapeHtml(c.name)}</option>`).join("")}</select>
      </div>
      <div class="field"><label>Unit</label><input id="pf-unit" value="${escapeHtml(p.unit || "pc")}" /></div>
    </div>
    <div class="field-row">
      <div class="field"><label>Cost Price (${STATE.business.base_currency})</label><input type="number" step="${moneyStep()}" id="pf-cost" value="${p.cost_price ?? 0}" /></div>
      <div class="field"><label>Selling Price (${STATE.business.base_currency}) *</label><input type="number" step="${moneyStep()}" id="pf-price" value="${p.selling_price ?? 0}" /></div>
    </div>
    <div class="field-row">
      <div class="field"><label>Wholesale Price</label><input type="number" step="${moneyStep()}" id="pf-wholesale" value="${p.wholesale_price ?? ""}" /></div>
      <div class="field"><label>Reorder Level</label><input type="number" step="1" id="pf-reorder" value="${p.reorder_level ?? 5}" /></div>
    </div>
    <div class="field-row">
      <div class="field"><label>VAT / Tax Category</label>
        <select id="pf-tax">${STATE.taxCategories.map((t) => `<option value="${t.code}" ${p.tax_category_code === t.code ? "selected" : ""}>${escapeHtml(t.name)}</option>`).join("")}</select>
      </div>
    </div>

    <div style="margin:14px 0 8px;padding:12px;background:var(--surface-2);border-radius:var(--radius-sm);border:1px solid var(--border)">
      <div style="font-size:13px;font-weight:700;margin-bottom:10px;">🍎 Food / Pharmacy</div>
      <div class="field-row">
        <div class="field">
          <label>
            <input type="checkbox" id="pf-has-batches" ${p.has_batches ? "checked" : ""} style="width:auto;margin-right:6px" />
            Track batches
          </label>
          <p class="help-text" style="margin-top:4px">Assign stock to specific batches for traceability</p>
        </div>
        <div class="field"><label>Expiry Date</label><input type="date" id="pf-expiry" value="${p.expiry_date || ""}" /></div>
      </div>
    </div>
    <div class="field"><label>Initial Stock (this branch)</label><input type="number" step="1" id="pf-stock" value="${editing ? "" : "0"}" ${editing ? "disabled" : ""} placeholder="${editing ? "Use Stock button to adjust" : "0"}" /></div>
    <div class="field">
      <label>Product Image</label>
      <div class="product-image-upload" id="pf-image-wrap">
        <div class="product-image-preview" id="pf-image-preview">
          ${p.image_url ? `<img src="${escapeHtml(p.image_url)}" alt="Product" />` : `<span class="product-image-placeholder">📷<br>Click to upload</span>`}
        </div>
        <input type="file" id="pf-image-file" accept="image/*" style="display:none" />
        <p class="help-text">JPG, PNG or WebP. Max 2MB. Recommended: 400×400px</p>
      </div>
    </div>
    ${
      STATE.business.efris_live_enabled
        ? `
    <div class="field-row">
      <div class="field"><label>EFRIS Commodity Category ID</label><input id="pf-efris-cat" value="${escapeHtml(p.efris_commodity_category_id || "")}" placeholder="e.g. 22011000" /></div>
      <div class="field"><label>EFRIS Measure Unit</label><input id="pf-efris-unit" value="${escapeHtml(p.efris_measure_unit || "101")}" placeholder="101 = Pieces" /></div>
    </div>`
        : ""
    }
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="save-product-btn">${editing ? "Save Changes" : "Add Product"}</button>
    </div>
  `,
    {
      onMount: () => {
        // Image upload preview
        let pendingImageFile = null;
        const preview = $("pf-image-preview");
        const fileInput = $("pf-image-file");

        preview?.addEventListener("click", () => fileInput?.click());
        fileInput?.addEventListener("change", (e) => {
          const file = e.target.files[0];
          if (!file) return;
          if (file.size > 2 * 1024 * 1024) {
            toast("Image must be under 2MB", "error");
            return;
          }
          pendingImageFile = file;
          const reader = new FileReader();
          reader.onload = (ev) => {
            preview.innerHTML = `<img src="${ev.target.result}" alt="Preview" />`;
          };
          reader.readAsDataURL(file);
        });

        $("save-product-btn").addEventListener("click", async () => {
          const name = $("pf-name").value.trim();
          const price = parseFloat($("pf-price").value);
          if (!name || isNaN(price)) {
            toast("Product name and selling price are required", "error");
            return;
          }
          const unitVal = $("pf-unit").value.trim() || "pc";
          let efrisCat = null, efrisUnit = null, efrisReset = false;
          if (STATE.business.efris_live_enabled) {
            efrisCat = $("pf-efris-cat").value.trim() || null;
            efrisUnit = $("pf-efris-unit").value.trim() || "101";
            if (editing && efrisCat !== (p.efris_commodity_category_id || ""))
              efrisReset = true;
          }

          const expiryDate = $("pf-expiry").value || null;
          const hasBatches = $("pf-has-batches")?.checked || false;

          const { data: saved, error } = await supabase.rpc(
            editing ? "upsert_product" : "upsert_product",
            {
              p_business_id: STATE.business.id,
              p_name: name,
              p_sku: $("pf-sku").value.trim() || null,
              p_barcode: $("pf-barcode").value.trim() || null,
              p_description: null,
              p_category_id: $("pf-category").value || null,
              p_supplier_id: null,
              p_unit: unitVal,
              p_cost_price: parseFloat($("pf-cost").value) || 0,
              p_selling_price: price,
              p_wholesale_price: $("pf-wholesale").value ? parseFloat($("pf-wholesale").value) : null,
              p_tax_category_code: $("pf-tax").value,
              p_reorder_level: parseFloat($("pf-reorder").value) || 0,
              p_is_active: true,
              p_brand_id: null,
              p_id: editing ? productId : null,
              p_efris_commodity_category_id: efrisCat,
              p_efris_measure_unit: efrisUnit,
              p_reset_efris_registration: efrisReset,
              p_expiry_date: expiryDate,
              p_has_batches: hasBatches,
            },
          );
          if (error) {
            toast("Save failed: " + error.message, "error");
            return;
          }

          // Upload image (auto-resized)
          if (pendingImageFile && saved) {
            const resized = await resizeImage(pendingImageFile);
            const ext = resized.name.split(".").pop() || "jpg";
            const path = `${STATE.business.id}/${saved.id}.${ext}`;
            const { error: uploadErr } = await supabase.storage
              .from("product-images")
              .upload(path, resized, { upsert: true });
            if (uploadErr?.message?.includes("Bucket not found")) {
              toast("Run 20260101110000_v8c.sql to create storage buckets, then try again.", "error", 6000);
            } else if (uploadErr) {
              toast("Image upload is: " + uploadErr.message, "error");
            } else {
              const { data: urlData } = supabase.storage
                .from("product-images")
                .getPublicUrl(path);
              await supabase.from("products").update({ image_url: urlData.publicUrl }).eq("id", saved.id);
            }
          }

          // Set initial stock for new products
          if (!editing && STATE.branch) {
            const initStock = parseFloat($("pf-stock").value) || 0;
            if (initStock > 0 && saved?.id) {
              await supabase.rpc("upsert_product_stock", { p_product_id: saved.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_quantity: initStock });
              await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_product_id: saved.id, p_type: "in", p_quantity: initStock, p_notes: "Initial stock", p_created_by: STATE.appUser.id });
            }
          }

          toast(editing ? "Product updated" : "Product added", "success");
          closeModal();
          await refreshProducts();
          renderProductTable();
        });
      },
    },
  );
}

// ---------------------------------------------------------------------
// STOCK IN / OUT / ADJUSTMENT
// ---------------------------------------------------------------------
function openStockModal(productId) {
  if (!STATE.branches.length) {
    toast("No branches found. Go to Settings > Warehouses to create one first.", "error", 5000);
    return;
  }
  const p = STATE.products.find((x) => x.id === productId);
  const currentStock = stockFor(productId);

  openModal(
    `
    <div class="modal-title-row"><h3>Adjust Stock — ${escapeHtml(p.name)}</h3></div>
    ${STATE.branches.length >= 1 ? `
    <div class="field">
      <label>Branch</label>
      <select id="sm-branch">
        ${STATE.branches.map((b) => `<option value="${b.id}" ${b.id === (STATE.branch?.id || STATE.branches[0]?.id || STATE.branches[0].id) ? "selected" : ""}>${escapeHtml(b.name)}</option>`).join("")}
      </select>
    </div>` : ""}
    <p class="help-text" id="sm-stock-info">Current stock: <b>${currentStock} ${escapeHtml(p.unit || "pc")}</b></p>
    <div class="field">
      <label>Movement Type</label>
      <select id="sm-type">
        <option value="in">Stock In (received)</option>
        <option value="out">Stock Out</option>
        <option value="adjustment">Adjustment (set exact quantity)</option>
        <option value="damaged">Damaged / Written Off</option>
        <option value="return">Customer Return (add back)</option>
      </select>
    </div>
    <div class="field"><label>Quantity</label><input type="number" step="${moneyStep()}" id="sm-qty" value="0" /></div>
    <div class="field"><label>Batch Number (optional)</label>
      <div style="display:flex;gap:8px">
        <select id="sm-batch" style="flex:1"><option value="">— No batch —</option></select>
        <button class="btn btn-secondary btn-sm" id="sm-new-batch-btn" style="white-space:nowrap">+ New</button>
      </div>
      <p class="help-text">Assign to a batch for expiry tracking. Leave empty for general stock.</p>
    </div>
    <div class="field-row" id="sm-new-batch-fields" style="display:none">
      <div class="field"><label>New Batch #</label><input id="sm-new-batch-num" placeholder="e.g. BN-001" /></div>
      <div class="field"><label>Expiry Date</label><input type="date" id="sm-new-batch-expiry" /></div>
    </div>
    <div class="field"><label>Notes</label><input id="sm-notes" placeholder="Optional reference / reason" /></div>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="save-stock-btn">Save</button>
    </div>
  `,
    {
      onMount: () => {
        // Load existing batches for this product
        async function loadBatchesForProduct() {
          const batchSel = $("sm-batch");
          if (!batchSel) return;
          const branchId = $("sm-branch")?.value || STATE.branch?.id || STATE.branches[0]?.id;
          if (!branchId) return;
          const { data: batches } = await supabase
            .from("stock_batches")
            .select("id, batch_number, quantity, expiry_date")
            .eq("product_id", productId)
            .eq("branch_id", branchId)
            .order("expiry_date", { ascending: true, nullsFirst: false });
          batchSel.innerHTML = `<option value="">— No batch —</option>` +
            (batches || []).map(b =>
              `<option value="${b.id}">${escapeHtml(b.batch_number)} (Qty: ${b.quantity}${b.expiry_date ? ', Exp: ' + b.expiry_date : ''})</option>`
            ).join("");
        }
        loadBatchesForProduct();

        // When branch changes, refresh batches and display stock
        const branchSel = $("sm-branch");
        if (branchSel) {
          branchSel.addEventListener("change", async () => {
            const { data } = await supabase
              .from("product_stock")
              .select("quantity")
              .eq("product_id", productId)
              .eq("branch_id", branchSel.value)
              .maybeSingle();
            const qty = Number(data?.quantity || 0);
            $("sm-stock-info").innerHTML = `Current stock: <b>${qty} ${escapeHtml(p.unit || "pc")}</b>`;
            loadBatchesForProduct();
          });
        }

        // Toggle new batch fields
        $("sm-new-batch-btn")?.addEventListener("click", () => {
          const fields = $("sm-new-batch-fields");
          if (fields) fields.style.display = fields.style.display === "none" ? "flex" : "none";
        });

        $("save-stock-btn").addEventListener("click", async () => {
          const type = $("sm-type").value;
          const qty = parseFloat($("sm-qty").value);
          if (isNaN(qty) || qty < 0) {
            toast("Enter a valid quantity", "error");
            return;
          }

          const branchId = $("sm-branch")?.value || STATE.branch?.id || STATE.branches[0]?.id;
          if (!branchId) {
            toast("No branch selected. Create a branch in Settings first.", "error");
            return;
          }

          // Fetch current stock for the selected branch
          const { data: stockRow } = await supabase
            .from("product_stock")
            .select("quantity")
            .eq("product_id", productId)
            .eq("branch_id", branchId)
            .maybeSingle();
          const branchStock = Number(stockRow?.quantity || 0);

          let delta = 0;
          if (type === "in" || type === "return") delta = qty;
          else if (type === "out" || type === "damaged") delta = -qty;
          else if (type === "adjustment") delta = qty - branchStock;

          const newQty = branchStock + delta;
          const selectedBatchId = $("sm-batch")?.value || null;
          const newBatchNum = $("sm-new-batch-num")?.value?.trim() || null;
          const newBatchExpiry = $("sm-new-batch-expiry")?.value || null;
          const useBatch = selectedBatchId || newBatchNum;

          if (useBatch) {
            // Batch-level adjustment
            const batchNum = newBatchNum || (selectedBatchId
              ? (await supabase.from("stock_batches").select("batch_number").eq("id", selectedBatchId).maybeSingle()).data?.batch_number
              : null);
            if (!batchNum) {
              toast("Invalid batch selection", "error");
              return;
            }
            // Fetch existing batch qty
            let batchQty = 0;
            if (selectedBatchId) {
              const { data: bRow } = await supabase.from("stock_batches").select("quantity").eq("id", selectedBatchId).maybeSingle();
              batchQty = Number(bRow?.quantity || 0);
            }
            let newBatchQty = batchQty + delta;
            if (type === "adjustment") newBatchQty = qty; // absolute for adjustment

            const { error: batchErr } = await supabase.rpc("adjust_stock_batch", {
              p_product_id: productId,
              p_branch_id: branchId,
              p_batch_number: batchNum,
              p_quantity: Math.max(0, newBatchQty),
              p_expiry_date: newBatchExpiry || null,
            });
            if (batchErr) {
              toast("Batch update failed: " + batchErr.message, "error");
              return;
            }
            // Also update product_stock total — adjust_stock_batch already re-syncs
            // the total from the sum of batches, so don't overwrite it here (that
            // would clobber the batch-derived total and desync the two tables).
            // No-op for the batch path.
            } else {
            // Simple stock update (no batch)
            const { error: stockErr } = await supabase.rpc("upsert_product_stock", {
              p_product_id: productId,
              p_branch_id: branchId,
              p_quantity: newQty,
            });
            if (stockErr) {
              toast("Stock update failed: " + stockErr.message, "error");
              return;
            }
          }

          await supabase.rpc("insert_stock_movement", {
            p_business_id: STATE.business.id,
            p_branch_id: branchId,
            p_product_id: productId,
            p_type: type,
            p_quantity: type === "adjustment" ? delta : qty,
            p_notes: $("sm-notes").value || (useBatch ? `Batch: ${newBatchNum || selectedBatchId}` : null),
            p_created_by: STATE.appUser.id,
          });

          toast("Stock updated", "success");

          // Notify if stock is now below reorder level
          const updatedProd = STATE.products.find(x => x.id === productId);
          if (updatedProd && newQty <= Number(updatedProd.reorder_level || 0) && newQty >= 0) {
            createNotification({
              title: "Stock below reorder level",
              body: `${updatedProd.name} is now at ${newQty} ${updatedProd.unit || "pc"} (reorder: ${updatedProd.reorder_level})`,
              type: "stock",
              route: "inventory",
            }).catch(() => {});
          }

          closeModal();
          await refreshProducts();
          renderProductTable();
        });
      },
    },
  );
}

// ---------------------------------------------------------------------
// BATCHES TAB — per-batch stock tracking with expiry dates
// ---------------------------------------------------------------------
async function renderBatchesTab(el) {
  const branchId = STATE.branch?.id || STATE.branches[0]?.id;
  el.innerHTML = `
    <div class="flex gap" style="margin-bottom:14px;flex-wrap:wrap">
      <div class="pos-search-row" style="flex:1;min-width:200px;max-width:380px">
        <input id="batch-search" placeholder="Search batches by product, batch number…" />
      </div>
      <button class="btn btn-primary" id="add-batch-btn">+ Add Batch</button>
    </div>
    <div class="table-wrap" style="max-height:600px;overflow-y:auto">
      <table>
        <thead><tr><th>Product</th><th>Batch #</th><th>Expiry</th><th>Qty</th><th>Cost</th><th>Total</th><th>Status</th><th></th></tr></thead>
        <tbody id="batch-table-body"></tbody>
      </table>
    </div>
  `;

  async function loadBatches(search) {
    const tbody = $("batch-table-body");
    if (!tbody) return;
    let q = supabase
      .from("stock_batches")
      .select("*, product:products(name, sku, unit), branch:branches(name)")
      .eq("business_id", STATE.business.id)
      .order("expiry_date", { ascending: true, nullsFirst: false })
      .order("created_at", { ascending: false });
    if (branchId) q = q.eq("branch_id", branchId);
    const { data: batches } = await q;

    let list = batches || [];
    if (search) {
      const s = search.toLowerCase();
      list = list.filter(b =>
        (b.product?.name || "").toLowerCase().includes(s) ||
        (b.batch_number || "").toLowerCase().includes(s) ||
        (b.product?.sku || "").toLowerCase().includes(s)
      );
    }

    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state">No batches found. Click "Add Batch" to start tracking batch stock.</div></td></tr>`;
      return;
    }

    const now = new Date();
    tbody.innerHTML = list.map(b => {
      const exp = b.expiry_date ? new Date(b.expiry_date) : null;
      const daysLeft = exp ? Math.ceil((exp - now) / (1000*60*60*24)) : null;
      let statusHtml = "";
      if (daysLeft !== null) {
        if (daysLeft < 0) statusHtml = `<span class="badge badge-red">EXPIRED ${Math.abs(daysLeft)}d ago</span>`;
        else if (daysLeft <= 7) statusHtml = `<span class="badge badge-red">EXPIRING ${daysLeft}d</span>`;
        else if (daysLeft <= 30) statusHtml = `<span class="badge badge-yellow">Exp in ${daysLeft}d</span>`;
        else statusHtml = `<span class="badge badge-green">OK (${daysLeft}d)</span>`;
      } else {
        statusHtml = `<span class="badge badge-blue">No expiry</span>`;
      }
      return `
      <tr>
        <td><b>${escapeHtml(b.product?.name || "—")}</b><br><span class="text-muted" style="font-size:11px">${escapeHtml(b.product?.sku || "")}</span></td>
        <td>${escapeHtml(b.batch_number)}</td>
        <td>${b.expiry_date || "—"}</td>
        <td><span class="badge badge-blue">${b.quantity} ${escapeHtml(b.product?.unit || "pc")}</span></td>
        <td>${fmtMoney(b.cost_price)}</td>
        <td>${fmtMoney(b.cost_price * b.quantity)}</td>
        <td>${statusHtml}</td>
        <td class="flex gap">
          <button class="btn btn-secondary btn-sm" data-edit-batch="${b.id}">Edit</button>
          <button class="btn btn-secondary btn-sm btn-danger" data-del-batch="${b.id}" data-batch-name="${escapeHtml(b.batch_number)}" data-batch-qty="${b.quantity}">Del</button>
        </td>
      </tr>`;
    }).join("");

    qsa("[data-edit-batch]", tbody).forEach(btn => {
      btn.addEventListener("click", () => openBatchModal(btn.dataset.editBatch));
    });
    qsa("[data-del-batch]", tbody).forEach(btn => {
      btn.addEventListener("click", async () => {
        if (!confirm(`Delete batch "${btn.dataset.batchName}" (${btn.dataset.batchQty} units)? This cannot be undone.`)) return;
        const { error } = await supabase.rpc("delete_stock_batch", { p_batch_id: btn.dataset.delBatch });
        if (error) { toast("Delete failed: " + error.message, "error"); return; }
        toast("Batch deleted", "success");
        await refreshProducts();
        loadBatches($("batch-search")?.value || "");
      });
    });
  }

  $("batch-search")?.addEventListener("input", (e) => loadBatches(e.target.value));
  $("add-batch-btn")?.addEventListener("click", () => openBatchModal());
  loadBatches();
}

function openBatchModal(batchId) {
  const editing = !!batchId;
  openModal(`
    <div class="modal-title-row"><h3>${editing ? "Edit" : "Add"} Batch</h3></div>
    <div class="field"><label>Product *</label>
      <select id="bm-product"><option value="">Select product…</option>${STATE.products.map(p => `<option value="${p.id}">${escapeHtml(p.name)} (${escapeHtml(p.sku || "—")})</option>`).join("")}</select>
    </div>
    <div class="field"><label>Batch Number *</label><input id="bm-batch" placeholder="e.g. BN-2026-001" /></div>
    <div class="field-row">
      <div class="field"><label>Expiry Date</label><input type="date" id="bm-expiry" /></div>
      <div class="field"><label>Cost Price</label><input type="number" step="${moneyStep()}" id="bm-cost" value="0" /></div>
    </div>
    <div class="field"><label>Quantity</label><input type="number" step="${moneyStep()}" id="bm-qty" value="0" /></div>
    <div class="field"><label>Notes</label><input id="bm-notes" placeholder="Optional notes" /></div>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="bm-save">${editing ? "Save Changes" : "Add Batch"}</button>
    </div>
  `, {
    onMount: () => {
      if (editing) {
        supabase.from("stock_batches").select("*").eq("id", batchId).maybeSingle().then(({ data: b }) => {
          if (b) {
            $("bm-product").value = b.product_id;
            $("bm-batch").value = b.batch_number || "";
            $("bm-expiry").value = b.expiry_date || "";
            $("bm-cost").value = b.cost_price ?? 0;
            $("bm-qty").value = b.quantity ?? 0;
            $("bm-notes").value = b.notes || "";
          }
        });
      }
      $("bm-save").addEventListener("click", async () => {
        const productId = $("bm-product").value;
        const batchNum = $("bm-batch").value.trim();
        const expiry = $("bm-expiry").value || null;
        const cost = parseFloat($("bm-cost").value) || 0;
        const qty = parseFloat($("bm-qty").value) || 0;
        const notes = $("bm-notes").value.trim() || null;
        if (!productId || !batchNum) {
          toast("Product and batch number are required", "error");
          return;
        }
        if (qty < 0) {
          toast("Quantity cannot be negative", "error");
          return;
        }
        const { error } = await supabase.rpc("adjust_stock_batch", {
          p_product_id: productId,
          p_branch_id: STATE.branch?.id || STATE.branches[0]?.id,
          p_batch_number: batchNum,
          p_quantity: qty,
          p_expiry_date: expiry,
          p_cost_price: cost,
          p_notes: notes,
        });
        if (error) {
          toast("Save failed: " + error.message, "error");
          return;
        }
        await supabase.rpc("insert_stock_movement", {
          p_business_id: STATE.business.id,
          p_branch_id: STATE.branch?.id || STATE.branches[0]?.id,
          p_product_id: productId,
          p_type: qty > 0 ? "in" : "adjustment",
          p_quantity: qty,
          p_notes: `Batch ${batchNum}${notes ? ": " + notes : ""}`,
          p_created_by: STATE.appUser.id,
        });
        toast(editing ? "Batch updated" : "Batch added", "success");

        // Notify if batch expires within 7 days
        if (expiry) {
          const expDate = new Date(expiry);
          const daysLeft = Math.ceil((expDate - new Date()) / (1000*60*60*24));
          if (daysLeft <= 7 && daysLeft >= 0) {
            const prod = STATE.products.find(x => x.id === productId);
            createNotification({
              title: "Batch expiring soon",
              body: `${prod?.name || "Product"} batch "${batchNum}" expires in ${daysLeft} day(s)`,
              type: "warning",
              route: "inventory",
            }).catch(() => {});
          } else if (daysLeft < 0) {
            const prod = STATE.products.find(x => x.id === productId);
            createNotification({
              title: "Batch already expired",
              body: `${prod?.name || "Product"} batch "${batchNum}" expired ${Math.abs(daysLeft)} day(s) ago`,
              type: "error",
              route: "inventory",
            }).catch(() => {});
          }
        }

        closeModal();
        await refreshProducts();
        renderBatchesTab($("inv-tab-content"));
      });
    },
  });
}

// ---------------------------------------------------------------------
// CSV IMPORT
// ---------------------------------------------------------------------
function openImportModal() {
  openModal(
    `
    <div class="modal-title-row"><h3>Import Products from CSV</h3></div>
    <p class="help-text" style="margin-bottom:12px">Upload a CSV file with columns: <b>name</b> (required), <b>sku</b>, <b>barcode</b>, <b>category</b>, <b>unit</b>, <b>cost_price</b>, <b>selling_price</b> (required), <b>wholesale_price</b>, <b>reorder_level</b>, <b>tax_category</b>, <b>stock</b> (initial quantity at this branch).</p>
    <div class="field">
      <label>CSV File</label>
      <input type="file" id="csv-file" accept=".csv,.tsv,.txt" />
    </div>
    <div id="csv-preview" style="max-height:240px;overflow-y:auto;margin-top:10px"></div>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="csv-import-btn" disabled>Import</button>
    </div>
  `,
    {
      large: true,
      onMount: () => {
        let parsedRows = [];
        $("csv-file").addEventListener("change", (e) => {
          const file = e.target.files[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = (ev) => {
            const text = ev.target.result;
            parsedRows = parseCSV(text);
            if (!parsedRows.length) {
              toast("No data found in CSV", "error");
              return;
            }
            const preview = parsedRows
              .slice(0, 5)
              .map(
                (r) =>
                  `<tr><td>${escapeHtml(r.name || "")}</td><td>${escapeHtml(r.sku || "")}</td><td>${escapeHtml(r.barcode || "")}</td><td>${r.selling_price || ""}</td><td>${r.stock || 0}</td></tr>`,
              )
              .join("");
            $("csv-preview").innerHTML = `
              <p class="help-text">${parsedRows.length} rows found. Preview:</p>
              <table style="font-size:12px"><thead><tr><th>Name</th><th>SKU</th><th>Barcode</th><th>Price</th><th>Stock</th></tr></thead><tbody>${preview}</tbody></table>
            `;
            $("csv-import-btn").disabled = false;
          };
          reader.readAsText(file);
        });

        $("csv-import-btn").addEventListener("click", async () => {
          if (!parsedRows.length) return;
          const btn = $("csv-import-btn");
          btn.disabled = true;
          btn.textContent = `Importing… 0/${parsedRows.length}`;

          const { data: brandRows } = await supabase.from('brands').select('id,name').eq('business_id', STATE.business.id);
          const brandList = brandRows || [];

          // Build lookup of existing products for dedup (by name and sku)
          const existingByName = new Map();
          const existingBySku = new Map();
          STATE.products.forEach((p) => {
            existingByName.set(p.name.trim().toLowerCase(), p);
            if (p.sku) existingBySku.set(p.sku.trim().toLowerCase(), p);
          });

          let imported = 0;
          let skipped = 0;
          let failed = 0;

          const BATCH = 10;
          for (let i = 0; i < parsedRows.length; i += BATCH) {
            const batch = parsedRows.slice(i, i + BATCH);
            const results = await Promise.allSettled(batch.map(async (row) => {
              if (!row.name || !row.selling_price) return { ok: false };

              const trimmedName = row.name.trim();
              const trimmedSku = (row.sku || "").trim();
              let existingProduct = null;
              if (trimmedSku && existingBySku.has(trimmedSku.toLowerCase())) {
                existingProduct = existingBySku.get(trimmedSku.toLowerCase());
              } else if (existingByName.has(trimmedName.toLowerCase())) {
                existingProduct = existingByName.get(trimmedName.toLowerCase());
              }

              if (existingProduct) {
                const catId = row.category
                  ? STATE.categories.find((c) => c.name.toLowerCase() === row.category.toLowerCase())?.id || existingProduct.category_id
                  : existingProduct.category_id;
                const brandId = row.brand
                  ? brandList.find((b) => b.name.toLowerCase() === row.brand.toLowerCase())?.id || existingProduct.brand_id
                  : existingProduct.brand_id;

                const { error: updErr } = await supabase.rpc("upsert_product", {
                  p_business_id: STATE.business.id,
                  p_name: trimmedName,
                  p_sku: trimmedSku || existingProduct.sku,
                  p_barcode: row.barcode || existingProduct.barcode,
                  p_description: existingProduct.description,
                  p_category_id: catId,
                  p_supplier_id: existingProduct.supplier_id,
                  p_unit: row.unit || existingProduct.unit || "pc",
                  p_cost_price: parseFloat(cleanNumber(row.cost_price)) || existingProduct.cost_price,
                  p_selling_price: parseFloat(cleanNumber(row.selling_price)) || existingProduct.selling_price,
                  p_wholesale_price: row.wholesale_price ? parseFloat(cleanNumber(row.wholesale_price)) : existingProduct.wholesale_price,
                  p_tax_category_code: row.tax_category || existingProduct.tax_category_code || "VAT",
                  p_reorder_level: parseFloat(cleanNumber(row.reorder_level)) || existingProduct.reorder_level,
                  p_is_active: true,
                  p_brand_id: brandId,
                  p_id: existingProduct.id,
                  p_expiry_date: row.expiry_date || existingProduct.expiry_date,
                  p_has_batches: existingProduct.has_batches || false,
                });
                if (updErr) return { ok: false };

                const stockQty = parseFloat(cleanNumber(row.stock)) || 0;
                if (stockQty > 0 && STATE.branch) {
                  await supabase.rpc("upsert_product_stock", { p_product_id: existingProduct.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_quantity: stockQty });
                  await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_product_id: existingProduct.id, p_type: "in", p_quantity: stockQty, p_notes: "CSV import (update)", p_created_by: STATE.appUser.id });
                }
                return { ok: true };
              }

              const catId = row.category
                ? STATE.categories.find((c) => c.name.toLowerCase() === row.category.toLowerCase())?.id || null
                : null;
              const brandId = row.brand
                ? brandList.find((b) => b.name.toLowerCase() === row.brand.toLowerCase())?.id || null
                : null;

              const { data: product, error } = await supabase.rpc("upsert_product", {
                p_business_id: STATE.business.id,
                p_name: trimmedName,
                p_sku: trimmedSku || null,
                p_barcode: row.barcode || null,
                p_description: null,
                p_category_id: catId,
                p_supplier_id: null,
                p_unit: row.unit || "pc",
                p_cost_price: parseFloat(cleanNumber(row.cost_price)) || 0,
                p_selling_price: parseFloat(cleanNumber(row.selling_price)) || 0,
                p_wholesale_price: row.wholesale_price ? parseFloat(cleanNumber(row.wholesale_price)) : null,
                p_tax_category_code: row.tax_category || "VAT",
                p_reorder_level: parseFloat(cleanNumber(row.reorder_level)) || 5,
                p_is_active: true,
                p_brand_id: brandId,
                p_id: null,
                p_expiry_date: row.expiry_date || null,
                p_has_batches: false,
              });
              if (error) return { ok: false };

              const stockQty = parseFloat(cleanNumber(row.stock)) || 0;
              if (stockQty > 0 && STATE.branch) {
                await supabase.rpc("upsert_product_stock", { p_product_id: product.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_quantity: stockQty });
                await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_product_id: product.id, p_type: "in", p_quantity: stockQty, p_notes: "CSV import", p_created_by: STATE.appUser.id });
              }
              return { ok: true };
            }));

            for (const r of results) {
              if (r.status === "fulfilled" && r.value?.ok) imported++;
              else failed++;
            }
            btn.textContent = `Importing… ${imported}/${parsedRows.length}`;
          }

          toast(
            `Imported ${imported} products (${skipped} updated, ${failed} failed)`,
            imported > 0 ? "success" : "error",
          );
          closeModal();
          await refreshProducts();
          renderProductTable();
        });
      },
    },
  );
}

function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const delim = lines[0].includes("\t") ? "\t" : ",";
  const headers = lines[0]
    .split(delim)
    .map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  return lines.slice(1).map((line) => {
    const values = delim === "\t" ? line.split("\t").map((v) => v.trim()) : parseCSVLine(line);
    const row = {};
    headers.forEach((h, i) => {
      row[h] = values[i] || "";
    });
    return row;
  });
}

function cleanNumber(v) {
  if (typeof v !== "string") return v;
  return v.replace(/,/g, "");
}

function parseCSVLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        result.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
  }
  result.push(current.trim());
  return result;
}

// ---------------------------------------------------------------------
// CAMERA BARCODE SCANNER
// ---------------------------------------------------------------------
function openCameraScanner() {
  openModal(
    `
    <div class="modal-title-row"><h3>Scan Barcode</h3></div>
    <div id="scanner-area" style="width:100%;height:300px;background:#000;border-radius:8px;overflow:hidden;position:relative">
      <video id="scanner-video" style="width:100%;height:100%;object-fit:cover" autoplay playsinline></video>
      <div style="position:absolute;bottom:12px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,0.7);color:#fff;padding:6px 16px;border-radius:999px;font-size:12px">Point camera at barcode</div>
    </div>
    <p class="help-text" style="margin-top:10px;text-align:center">Or type barcode manually:</p>
    <div class="field" style="margin-top:6px"><input id="manual-barcode" placeholder="Type barcode and press Enter" autofocus /></div>
    <div id="scan-result" style="margin-top:10px;text-align:center;font-weight:600"></div>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Close</button>
    </div>
  `,
    {
      large: true,
      onMount: (root) => {
        let stream = null;
        const video = $("scanner-video");
        const resultEl = $("scan-result");

        // Start camera (rear cam first, fall back to front/any for laptops)
        navigator.mediaDevices
          ?.getUserMedia({ video: { facingMode: "environment" } })
          .then((s) => {
            stream = s;
            video.srcObject = stream;
          })
          .catch(() => {
            navigator.mediaDevices
              ?.getUserMedia({ video: true })
              .then((s) => {
                stream = s;
                video.srcObject = stream;
              })
              .catch(() => {
                resultEl.textContent =
                  "Camera not available — use manual entry below";
              });
          });

        // Try to use BarcodeDetector API if available
        if ("BarcodeDetector" in window) {
          let detector;
          try {
            detector = new BarcodeDetector({
              formats: [
                "ean_13",
                "ean_8",
                "code_128",
                "code_39",
                "upc_a",
                "upc_e",
              ],
            });
          } catch (_) {
            resultEl.textContent = "Barcode detection not supported on this browser";
            return;
          }
          const scan = async () => {
            if (!stream || !video.videoWidth) {
              setTimeout(() => requestAnimationFrame(scan), 200);
              return;
            }
            try {
              const barcodes = await detector.detect(video);
              if (barcodes.length) {
                handleBarcode(barcodes[0].rawValue);
                return;
              }
            } catch (_) {}
            setTimeout(() => requestAnimationFrame(scan), 200);
          };
          video.addEventListener("playing", () => requestAnimationFrame(scan));
        }

        function handleBarcode(code) {
          const product = STATE.products.find(
            (p) =>
              p.barcode === code ||
              p.sku === code ||
              p.name.toLowerCase() === code.toLowerCase(),
          );
          if (product) {
            resultEl.innerHTML = `✅ Found: <b>${escapeHtml(product.name)}</b> — ${fmtMoney(product.selling_price)}`;
          } else {
            resultEl.innerHTML = `❌ No product found for: <b>${escapeHtml(code)}</b>`;
          }
        }

        // Manual entry
        $("manual-barcode")?.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            handleBarcode(e.target.value.trim());
            e.target.value = "";
          }
        });

        // Cleanup on close
        const observer = new MutationObserver(() => {
          if (!$("scanner-area")) {
            stream?.getTracks().forEach((t) => t.stop());
            observer.disconnect();
          }
        });
        observer.observe(root, { childList: true, subtree: true });
      },
    },
  );
}

// ---------------------------------------------------------------------
// STOCK TRANSFERS TAB
// ---------------------------------------------------------------------
function renderTransfersTab(el) {
  el.innerHTML = `
    <div class="flex gap" style="margin-bottom:14px">
      <button class="btn btn-primary" id="new-transfer-btn">+ New Transfer</button>
    </div>
    <div id="transfers-list"></div>
  `;
  $("new-transfer-btn")?.addEventListener("click", () => openTransferModal());
  loadTransfersList();
}

async function loadTransfersList() {
  const listEl = $("transfers-list");
  if (!listEl) return;

  const { data: movements } = await supabase
    .from("stock_movements")
    .select(
      "*, product:products(name, sku), from_branch:branches!stock_movements_branch_id_fkey(name)",
    )
    .eq("business_id", STATE.business.id)
    .eq("type", "transfer")
    .order("created_at", { ascending: false })
    .limit(50);

  if (!movements?.length) {
    listEl.innerHTML = `<div class="card"><div class="empty-state">No stock transfers yet. Click "New Transfer" to move stock between branches.</div></div>`;
    return;
  }

  listEl.innerHTML = `
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Date</th><th>Product</th><th>From Branch</th><th>Quantity</th><th>Notes</th><th>By</th></tr></thead>
          <tbody>
            ${movements
              .map(
                (m) => `
              <tr>
                <td>${fmtDate(m.created_at)}</td>
                <td>${escapeHtml(m.product?.name || "—")} <span class="text-muted" style="font-size:11px">(${escapeHtml(m.product?.sku || "")})</span></td>
                <td>${escapeHtml(m.from_branch?.name || STATE.branch?.name || "—")}</td>
                <td><span class="badge badge-blue">${m.quantity > 0 ? "+" : ""}${m.quantity}</span></td>
                <td>${escapeHtml(m.notes || "—")}</td>
                <td>${escapeHtml(m.created_by || "—")}</td>
              </tr>
            `,
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function openTransferModal() {
  if (STATE.branches.length < 2) {
    toast("You need at least 2 branches to make transfers", "default");
    return;
  }

  openModal(
    `
    <div class="modal-title-row"><h3>Transfer Stock Between Branches</h3></div>
    <div class="field"><label>Product</label>
      <select id="tf-product"><option value="">Select product…</option>${STATE.products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)} (SKU: ${escapeHtml(p.sku || "—")}) — Stock: ${stockFor(p.id)}</option>`).join("")}</select>
    </div>
    <div class="field-row">
      <div class="field"><label>From Branch</label>
        <select id="tf-from">${STATE.branches.map((b) => `<option value="${b.id}" ${b.id === STATE.branch?.id || STATE.branches[0]?.id ? "selected" : ""}>${escapeHtml(b.name)}</option>`).join("")}</select>
      </div>
      <div class="field"><label>To Branch</label>
        <select id="tf-to">${STATE.branches.map((b) => `<option value="${b.id}" ${b.id !== STATE.branch?.id || STATE.branches[0]?.id ? "selected" : ""}>${escapeHtml(b.name)}</option>`).join("")}</select>
      </div>
    </div>
    <div class="field"><label>Quantity to Transfer</label><input type="number" step="${moneyStep()}" id="tf-qty" min="1" value="1" /></div>
    <div class="field"><label>Notes</label><input id="tf-notes" placeholder="e.g. Restock from warehouse" /></div>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="tf-save">Transfer</button>
    </div>
  `,
    {
      onMount: () => {
        $("tf-save").addEventListener("click", async () => {
          const productId = $("tf-product").value;
          const fromId = $("tf-from").value;
          const toId = $("tf-to").value;
          const qty = parseFloat($("tf-qty").value);
          const notes = $("tf-notes").value.trim();
          const productName = STATE.products.find((p) => p.id === productId)?.name || "Product";
          const fromName = STATE.branches.find((b) => b.id === fromId)?.name || "Branch";
          const toName = STATE.branches.find((b) => b.id === toId)?.name || "Branch";

          if (!productId) {
            toast("Select a product", "error");
            return;
          }
          if (fromId === toId) {
            toast("Source and destination must be different", "error");
            return;
          }
          if (isNaN(qty) || qty <= 0) {
            toast("Enter a valid quantity", "error");
            return;
          }

          // Fetch actual stock from both branches
          const { data: fromStockData } = await supabase
            .from("product_stock")
            .select("quantity")
            .eq("product_id", productId)
            .eq("branch_id", fromId)
            .maybeSingle();
          const fromStockQty = Number(fromStockData?.quantity || 0);

          const { data: toStockData } = await supabase
            .from("product_stock")
            .select("quantity")
            .eq("product_id", productId)
            .eq("branch_id", toId)
            .maybeSingle();
          const toStockQty = Number(toStockData?.quantity || 0);

          if (qty > fromStockQty) {
            toast(`Insufficient stock at source. Available: ${fromStockQty}`, "error");
            return;
          }

          let usedRpc = false;
          const { error: rpcErr } = await supabase.rpc("transfer_stock", {
            p_business_id: STATE.business.id,
            p_product_id: productId,
            p_from_branch: fromId,
            p_to_branch: toId,
            p_quantity: qty,
            p_notes: notes || null,
            p_user_id: STATE.appUser?.id || null,
          });
          if (!rpcErr) usedRpc = true;
          else if (!/transfer_stock/i.test(rpcErr.message || '')) { toast("Transfer failed: " + rpcErr.message, "error"); return; }

          if (!usedRpc) {
            await supabase.rpc("upsert_product_stock", { p_product_id: productId, p_branch_id: fromId, p_quantity: fromStockQty - qty });
            await supabase.rpc("upsert_product_stock", { p_product_id: productId, p_branch_id: toId, p_quantity: toStockQty + qty });
            await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: fromId, p_product_id: productId, p_type: "transfer", p_quantity: -qty, p_notes: "Transfer to " + (STATE.branches.find(b => b.id === toId)?.name || "branch") + (notes ? ": " + notes : ""), p_created_by: STATE.appUser.id });
            await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: toId, p_product_id: productId, p_type: "transfer", p_quantity: qty, p_notes: "Transfer from " + (STATE.branches.find(b => b.id === fromId)?.name || "branch") + (notes ? ": " + notes : ""), p_created_by: STATE.appUser.id });
          }

          toast("Stock transferred", "success");
          logAuditAction({
            action: "transfer",
            entityType: "stock_transfer",
            entityName: productName + " x " + qty,
            newValue: { from: fromId, to: toId, product: productName, quantity: qty, notes },
          });
          closeModal();
          await refreshProducts();
          loadTransfersList();
        });
      },
    },
  );
}

// ---------------------------------------------------------------------
// STOCK COUNT / VARIANCE TAB
// ---------------------------------------------------------------------
function renderStockCountTab(el) {
  el.innerHTML = `
    <div class="card">
      <div class="card-title">Stock Count at ${escapeHtml(STATE.branch?.name || "Current Branch")}</div>
      <p class="help-text" style="margin-bottom:12px">Enter the physically counted quantity for each product. The system will show the variance (difference) between recorded and counted stock.</p>
      <div class="table-wrap" style="max-height:500px;overflow-y:auto">
        <table>
          <thead><tr><th>Product</th><th>SKU</th><th>System Stock</th><th>Counted</th><th>Variance</th></tr></thead>
          <tbody id="count-body"></tbody>
        </table>
      </div>
      <div class="flex gap" style="margin-top:14px;justify-content:flex-end">
        <button class="btn btn-secondary" id="count-export-btn">📥 Export Variance</button>
        <button class="btn btn-primary" id="count-save-btn">Save Adjustments</button>
      </div>
    </div>
  `;

  const countData = {};
  const tbody = $("count-body");
  tbody.innerHTML = STATE.products
    .map((p) => {
      const sys = stockFor(p.id);
      countData[p.id] = { system: sys, counted: sys };
      return `
      <tr>
        <td><b>${escapeHtml(p.name)}</b></td>
        <td>${escapeHtml(p.sku || "—")}</td>
        <td>${sys}</td>
        <td><input type="number" step="${moneyStep()}" data-count="${p.id}" value="${sys}" style="width:80px;padding:4px 6px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text)" /></td>
        <td class="variance-cell" data-var="${p.id}">0</td>
      </tr>
    `;
    })
    .join("");

  // Live variance calculation
  qsa("[data-count]", tbody).forEach((inp) => {
    inp.addEventListener("input", () => {
      const pid = inp.dataset.count;
      const sys = countData[pid].system;
      const counted = parseFloat(inp.value) || 0;
      const variance = counted - sys;
      countData[pid].counted = counted;
      const varCell = $(`[data-var="${pid}"]`);
      if (varCell) {
        varCell.textContent = variance > 0 ? `+${variance}` : variance;
        varCell.className = `variance-cell badge ${variance === 0 ? "badge-green" : variance > 0 ? "badge-blue" : "badge-red"}`;
      }
    });
  });

  // Export variance
  $("count-export-btn")?.addEventListener("click", () => {
    const rows = [["Product", "SKU", "System Stock", "Counted", "Variance"]];
    STATE.products.forEach((p) => {
      const sys = countData[p.id].system;
      const counted = countData[p.id].counted;
      rows.push([p.name, p.sku || "", sys, counted, counted - sys]);
    });
    const csv = rows.map((r) => r.map((v) => `"${v}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `stock-count-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
  });

  // Save adjustments (now saves as a count session)
  $("count-save-btn")?.addEventListener("click", async () => {
    const changedProducts = STATE.products.filter(p => {
      const sys = countData[p.id]?.system;
      const counted = countData[p.id]?.counted;
      return counted !== undefined && counted !== sys;
    });

    if (!changedProducts.length) {
      toast("No variances to save", "default");
      return;
    }

    // Create a count session header
    const { data: countSession, error: sessionErr } = await supabase
      .from("stock_counts")
      .insert({
        business_id: STATE.business.id,
        branch_id: STATE.branch?.id || STATE.branches[0]?.id,
        count_date: new Date().toISOString().slice(0, 10),
        status: "completed",
        notes: `Manual count — ${changedProducts.length} products adjusted`,
        counted_by: STATE.appUser.id,
        completed_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (sessionErr) {
      toast("Failed to save count session: " + sessionErr.message, "error");
      return;
    }

    // Insert count items for ALL products (including unchanged ones for the record)
    const items = STATE.products.map(p => ({
      count_id: countSession.id,
      product_id: p.id,
      system_qty: countData[p.id].system,
      counted_qty: countData[p.id].counted,
    }));

    // Batch insert in chunks of 50
    for (let i = 0; i < items.length; i += 50) {
      const chunk = items.slice(i, i + 50);
      await supabase.from("stock_count_items").insert(chunk);
    }

    // Apply the actual stock adjustments
    let adjusted = 0;
    for (const p of changedProducts) {
      const sys = countData[p.id].system;
      const counted = countData[p.id].counted;
      const delta = counted - sys;

      await supabase.rpc("upsert_product_stock", {
        p_product_id: p.id,
        p_branch_id: STATE.branch?.id || STATE.branches[0]?.id,
        p_quantity: counted,
      });

      await supabase.rpc("insert_stock_movement", {
        p_business_id: STATE.business.id,
        p_branch_id: STATE.branch?.id || STATE.branches[0]?.id,
        p_product_id: p.id,
        p_type: "adjustment",
        p_quantity: delta,
        p_notes: `Stock count ${countSession.id.slice(0, 8)}: ${sys} → ${counted}`,
        p_created_by: STATE.appUser.id,
      });
      adjusted++;
    }

    toast(`Count session saved — ${adjusted} products adjusted`, "success");
    await refreshProducts();
    renderStockCountTab(el);
  });
}

// ---------------------------------------------------------------------
// COUNT HISTORY TAB — view past stock count sessions
// ---------------------------------------------------------------------
async function renderCountHistoryTab(el) {
  el.innerHTML = `
    <div class="card">
      <div class="card-title">Stock Count History — ${escapeHtml(STATE.branch?.name || "All Branches")}</div>
      <div class="table-wrap" style="max-height:600px;overflow-y:auto">
        <table>
          <thead><tr><th>Date</th><th>Status</th><th>Products</th><th>Variances</th><th>Counted By</th><th></th></tr></thead>
          <tbody id="count-history-body"></tbody>
        </table>
      </div>
    </div>
  `;

  const tbody = $("count-history-body");
  let q = supabase
    .from("stock_counts")
    .select("*, counted_by_user:app_users!stock_counts_counted_by_fkey(name)")
    .eq("business_id", STATE.business.id)
    .order("created_at", { ascending: false })
    .limit(50);
  if (STATE.branch) q = q.eq("branch_id", STATE.branch?.id || STATE.branches[0]?.id);
  const { data: sessions } = await q;

  if (!sessions?.length) {
    tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state">No count sessions yet. Go to Stock Count to create one.</div></td></tr>`;
    return;
  }

  // Load item counts for each session
  const sessionIds = sessions.map(s => s.id);
  const { data: allItems } = await supabase
    .from("stock_count_items")
    .select("count_id, system_qty, counted_qty, variance")
    .in("count_id", sessionIds);

  const itemsByCount = {};
  (allItems || []).forEach(item => {
    if (!itemsByCount[item.count_id]) itemsByCount[item.count_id] = [];
    itemsByCount[item.count_id].push(item);
  });

  tbody.innerHTML = sessions.map(s => {
    const items = itemsByCount[s.id] || [];
    const totalProducts = items.length;
    const variances = items.filter(i => i.variance !== 0).length;
    const statusBadge = s.status === "completed" ? "badge-green"
      : s.status === "draft" ? "badge-yellow"
      : s.status === "cancelled" ? "badge-red" : "badge-blue";

    return `
    <tr>
      <td>${fmtDate(s.created_at)}</td>
      <td><span class="badge ${statusBadge}">${s.status}</span></td>
      <td>${totalProducts}</td>
      <td>${variances > 0 ? `<span class="badge badge-red">${variances} adjusted</span>` : '<span class="badge badge-green">Matched</span>'}</td>
      <td>${escapeHtml(s.counted_by_user?.name || "—")}</td>
      <td><button class="btn btn-secondary btn-sm" data-view-count="${s.id}">View</button></td>
    </tr>`;
  }).join("");

  qsa("[data-view-count]", tbody).forEach(btn => {
    btn.addEventListener("click", async () => {
      const { data: items } = await supabase
        .from("stock_count_items")
        .select("*, product:products(name, sku)")
        .eq("count_id", btn.dataset.viewCount);
      if (!items?.length) {
        toast("No items in this count", "default");
        return;
      }
      openModal(`
        <div class="modal-title-row"><h3>Stock Count — ${fmtDate(items[0]?.created_at)}</h3></div>
        <div class="table-wrap" style="max-height:400px;overflow-y:auto">
          <table>
            <thead><tr><th>Product</th><th>SKU</th><th>System</th><th>Counted</th><th>Variance</th></tr></thead>
            <tbody>
              ${items.map(i => `
              <tr>
                <td>${escapeHtml(i.product?.name || "—")}</td>
                <td>${escapeHtml(i.product?.sku || "—")}</td>
                <td>${i.system_qty}</td>
                <td>${i.counted_qty}</td>
                <td><span class="badge ${i.variance === 0 ? "badge-green" : i.variance > 0 ? "badge-blue" : "badge-red"}">${i.variance > 0 ? "+" : ""}${i.variance}</span></td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
        <div class="flex gap" style="margin-top:14px;justify-content:flex-end">
          <button class="btn btn-secondary" data-close-modal>Close</button>
        </div>
      `);
    });
  });
}

// ---------------------------------------------------------------------
// MOVEMENTS HISTORY TAB
// ---------------------------------------------------------------------
function renderMovementsTab(el) {
  el.innerHTML = `
    <div class="flex gap" style="margin-bottom:14px;flex-wrap:wrap">
      <select id="mv-type" style="padding:8px 12px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text)">
        <option value="">All Types</option>
        <option value="in">Stock In</option>
        <option value="out">Stock Out</option>
        <option value="sale">Sale</option>
        <option value="adjustment">Adjustment</option>
        <option value="transfer">Transfer</option>
        <option value="damaged">Damaged</option>
        <option value="return">Return</option>
      </select>
      <select id="mv-product" style="padding:8px 12px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text)">
        <option value="">All Products</option>
        ${STATE.products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}
      </select>
      <button class="btn btn-secondary" id="mv-export-btn">📥 Export</button>
    </div>
    <div class="card">
      <div class="table-wrap" style="max-height:500px;overflow-y:auto">
        <table>
          <thead><tr><th>Date</th><th>Product</th><th>Type</th><th>Quantity</th><th>Branch</th><th>Notes</th></tr></thead>
          <tbody id="mv-body"></tbody>
        </table>
      </div>
    </div>
  `;

  loadMovements();
  $("mv-type")?.addEventListener("change", loadMovements);
  $("mv-product")?.addEventListener("change", loadMovements);
  $("mv-export-btn")?.addEventListener("click", exportMovements);
}

async function loadMovements() {
  const tbody = $("mv-body");
  if (!tbody) return;

  let query = supabase
    .from("stock_movements")
    .select("*, product:products(name, sku), branch:branches(name)")
    .eq("business_id", STATE.business.id)
    .order("created_at", { ascending: false })
    .limit(200);

  const typeFilter = $("mv-type")?.value;
  const productFilter = $("mv-product")?.value;
  if (typeFilter) query = query.eq("type", typeFilter);
  if (productFilter) query = query.eq("product_id", productFilter);

  const { data: movements } = await query;

  if (!movements?.length) {
    tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state">No movements found</div></td></tr>`;
    return;
  }

  const typeColors = {
    in: "badge-green",
    out: "badge-red",
    sale: "badge-blue",
    adjustment: "badge-yellow",
    transfer: "badge-blue",
    damaged: "badge-red",
    return: "badge-green",
  };

  tbody.innerHTML = movements
    .map(
      (m) => `
    <tr>
      <td>${fmtDate(m.created_at)}</td>
      <td>${escapeHtml(m.product?.name || "—")} <span class="text-muted" style="font-size:11px">(${escapeHtml(m.product?.sku || "")})</span></td>
      <td><span class="badge ${typeColors[m.type] || "badge-gray"}">${m.type}</span></td>
      <td>${m.quantity > 0 ? "+" : ""}${m.quantity}</td>
      <td>${escapeHtml(m.branch?.name || "—")}</td>
      <td>${escapeHtml(m.notes || "—")}</td>
    </tr>
  `,
    )
    .join("");
}

async function exportMovements() {
  let query = supabase
    .from("stock_movements")
    .select("*, product:products(name, sku), branch:branches(name)")
    .eq("business_id", STATE.business.id)
    .order("created_at", { ascending: false })
    .limit(1000);

  const typeFilter = $("mv-type")?.value;
  const productFilter = $("mv-product")?.value;
  if (typeFilter) query = query.eq("type", typeFilter);
  if (productFilter) query = query.eq("product_id", productFilter);

  const { data: movements } = await query;
  const rows = [
    ["Date", "Product", "SKU", "Type", "Quantity", "Branch", "Notes"],
  ];
  (movements || []).forEach((m) => {
    rows.push([
      new Date(m.created_at).toISOString(),
      m.product?.name || "",
      m.product?.sku || "",
      m.type,
      m.quantity,
      m.branch?.name || "",
      m.notes || "",
    ]);
  });
  const csv = rows.map((r) => r.map((v) => `"${v}"`).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `stock-movements-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

// ---------------------------------------------------------------------
// PURCHASE ORDERS TAB
// ---------------------------------------------------------------------
function renderPurchaseTab(el) {
  el.innerHTML = `
    <div class="flex gap" style="margin-bottom:14px">
      <button class="btn btn-primary" id="new-po-btn">+ New Purchase Order</button>
    </div>
    <div id="po-list"></div>
  `;
  $("new-po-btn")?.addEventListener("click", () => openPOModal());
  loadPOList();
}

async function loadPOList() {
  const listEl = $("po-list");
  if (!listEl) return;

  const { data: pos } = await supabase
    .from("purchase_orders")
    .select(
      "*, supplier:suppliers(name), items:purchase_order_items(*, product:products(name))",
    )
    .eq("business_id", STATE.business.id)
    .order("created_at", { ascending: false });

  if (!pos?.length) {
    listEl.innerHTML = `<div class="card"><div class="empty-state">No purchase orders yet.</div></div>`;
    return;
  }

  const statusColors = {
    draft: "badge-gray",
    ordered: "badge-blue",
    received: "badge-green",
    cancelled: "badge-red",
  };

  listEl.innerHTML = pos
    .map(
      (po) => `
    <div class="card" style="margin-bottom:12px">
      <div class="flex between" style="margin-bottom:8px">
        <div>
          <b>${escapeHtml(po.po_number)}</b>
          <span class="badge ${statusColors[po.status] || "badge-gray"}" style="margin-left:8px">${po.status}</span>
        </div>
        <span class="text-muted" style="font-size:12px">${fmtDate(po.created_at)}</span>
      </div>
      <div style="font-size:13px;margin-bottom:6px">Supplier: <b>${escapeHtml(po.supplier?.name || "—")}</b></div>
      <table style="font-size:12px">
        <thead><tr><th>Product</th><th>Qty</th><th>Unit Cost</th><th>Total</th></tr></thead>
        <tbody>
          ${(po.items || [])
            .map(
              (it) => `
            <tr>
              <td>${escapeHtml(it.product?.name || "—")}</td>
              <td>${it.quantity}</td>
              <td>${fmtMoney(it.unit_cost)}</td>
              <td>${fmtMoney(it.unit_cost * it.quantity)}</td>
            </tr>
          `,
            )
            .join("")}
        </tbody>
      </table>
      <div class="flex gap" style="margin-top:8px;justify-content:flex-end">
        ${po.status === "draft" ? `<button class="btn btn-sm btn-secondary" data-receive-po="${po.id}">Mark Received</button>` : ""}
        ${po.status === "ordered" ? `<button class="btn btn-sm btn-primary" data-receive-po="${po.id}">Mark Received</button>` : ""}
      </div>
    </div>
  `,
    )
    .join("");

  qsa("[data-receive-po]", listEl).forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Mark this purchase order as received? Stock will be added to the branch.")) return;
      const { error } = await supabase.rpc("receive_purchase_order", { p_po_id: btn.dataset.receivePo });
      if (error) {
        toast("Failed: " + error.message, "error");
        return;
      }
      toast("Purchase order received — stock added", "success");
      await refreshProducts();
      loadPOList();
    });
  });
}

function openPOModal() {
  openModal(
    `
    <div class="modal-title-row"><h3>New Purchase Order</h3></div>
    <div class="field"><label>Supplier</label>
      <select id="po-supplier"><option value="">Select supplier…</option>${STATE.suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select>
    </div>
    <div class="field"><label>Expected Delivery Date</label><input type="date" id="po-date" /></div>
    <div id="po-items" style="margin-bottom:12px"></div>
    <button class="btn btn-sm btn-secondary" id="po-add-item">+ Add Item</button>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="po-save">Create PO</button>
    </div>
  `,
    {
      large: true,
      onMount: () => {
        let items = [];
        const renderItems = () => {
          $("po-items").innerHTML = items
            .map(
              (it, idx) => `
            <div class="field-row" style="margin-bottom:8px">
              <div class="field"><select data-po-product="${idx}" style="width:100%;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text)">
                <option value="">Product…</option>
                ${STATE.products.map((p) => `<option value="${p.id}" ${it.productId === p.id ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}
              </select></div>
              <div class="field"><input type="number" step="${moneyStep()}" data-po-qty="${idx}" placeholder="Qty" value="${it.qty || ""}" style="width:80px;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text)" /></div>
              <div class="field"><input type="number" step="${moneyStep()}" data-po-cost="${idx}" placeholder="Unit cost" value="${it.cost || ""}" style="width:100px;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text)" /></div>
              <button class="btn btn-sm btn-danger" data-po-remove="${idx}">&times;</button>
            </div>
          `,
            )
            .join("");
          qsa("[data-po-product]", $("po-items")).forEach((sel, i) => {
            sel.addEventListener("change", () => {
              items[i].productId = sel.value;
            });
          });
          qsa("[data-po-qty]", $("po-items")).forEach((inp, i) => {
            inp.addEventListener("input", () => {
              items[i].qty = parseFloat(inp.value) || 0;
            });
          });
          qsa("[data-po-cost]", $("po-items")).forEach((inp, i) => {
            inp.addEventListener("input", () => {
              items[i].cost = parseFloat(inp.value) || 0;
            });
          });
          qsa("[data-po-remove]", $("po-items")).forEach((btn, i) => {
            btn.addEventListener("click", () => {
              items.splice(i, 1);
              renderItems();
            });
          });
        };

        $("po-add-item").addEventListener("click", () => {
          items.push({ productId: "", qty: 1, cost: 0 });
          renderItems();
        });

        $("po-save").addEventListener("click", async () => {
          const supplierId = $("po-supplier").value;
          if (!supplierId) {
            toast("Select a supplier", "error");
            return;
          }
          if (!items.length || !items.some((it) => it.productId)) {
            toast("Add at least one item", "error");
            return;
          }

          const poNumber = `PO-${Date.now().toString(36).toUpperCase()}`;
          const { data: po, error: poErr } = await supabase
            .from("purchase_orders")
            .insert({
              business_id: STATE.business.id,
              branch_id: STATE.branch?.id || STATE.branches[0]?.id || null,
              supplier_id: supplierId,
              po_number: poNumber,
              status: "draft",
              expected_date: $("po-date").value || null,
              created_by: STATE.appUser.id,
            })
            .select()
            .single();

          if (poErr) {
            toast("Failed: " + poErr.message, "error");
            return;
          }

          for (const it of items) {
            if (!it.productId) continue;
            await supabase.from("purchase_order_items").insert({
              po_id: po.id,
              product_id: it.productId,
              quantity: it.qty,
              unit_cost: it.cost,
            });
          }

          toast("Purchase order created", "success");
          closeModal();
          loadPOList();
        });
      },
    },
  );
}

// ---------------------------------------------------------------------
// CATEGORIES
// ---------------------------------------------------------------------
function openCategoriesModal() {
  openModal(
    `
    <div class="modal-title-row"><h3>Categories</h3></div>
    <div id="cat-list" style="max-height:260px; overflow-y:auto; margin-bottom:14px;">
      ${STATE.categories.map((c) => `<div class="summary-row"><span>${escapeHtml(c.icon || "🏷️")} ${escapeHtml(c.name)}</span></div>`).join("") || '<p class="text-muted">No categories yet.</p>'}
    </div>
    <div class="field-row">
      <div class="field"><label>Icon (emoji)</label><input id="cat-icon" placeholder="🏷️" maxlength="4" /></div>
      <div class="field"><label>Category Name</label><input id="cat-name" placeholder="e.g. Beverages" /></div>
    </div>
    <div class="flex gap">
      <button class="btn btn-secondary btn-block" data-close-modal>Close</button>
      <button class="btn btn-primary btn-block" id="add-cat-btn">Add Category</button>
    </div>
  `,
    {
      onMount: () => {
        $("add-cat-btn").addEventListener("click", async () => {
          const name = $("cat-name").value.trim();
          if (!name) {
            toast("Enter a category name", "error");
            return;
          }
          const { error } = await supabase.from("categories").insert({
            business_id: STATE.business.id,
            name,
            icon: $("cat-icon").value.trim() || "🏷️",
          });
          if (error) {
            toast("Failed: " + error.message, "error");
            return;
          }
          const { data } = await supabase
            .from("categories")
            .select("*")
            .eq("business_id", STATE.business.id);
          STATE.categories = data || [];
          toast("Category added", "success");
          closeModal();
        });
      },
    },
  );
}

// ---------------------------------------------------------------------
// BARCODE LABELS
// ---------------------------------------------------------------------
function openBulkLabelsModal() {
  openModal(
    `
    <div class="modal-title-row"><h3>🏷️ Print Barcode Labels</h3></div>
    <p class="help-text">Select products and set the number of labels to print. Products without a barcode use their SKU.</p>

    <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;">
      <div class="field" style="margin-bottom:0;flex:1;min-width:120px;">
        <label>Label Size</label>
        <select id="lbl-size">
          <option value="small">Small (50×30mm) — Jewelry, small items</option>
          <option value="medium" selected>Medium (50×40mm) — Standard</option>
          <option value="large">Large (70×50mm) — Large products</option>
          <option value="xl">Extra Large (100×60mm) — Shelf labels</option>
        </select>
      </div>
      <div class="field" style="margin-bottom:0;flex:0.5;min-width:80px;">
        <label>Quick Set</label>
        <select id="lbl-quick">
          <option value="0">All: 0</option>
          <option value="1">All: 1</option>
          <option value="5">All: 5</option>
          <option value="10">All: 10</option>
        </select>
      </div>
    </div>

    <div class="field" style="margin-bottom:8px;">
      <input id="lbl-search" placeholder="🔍 Search products by name, SKU, barcode…" />
    </div>

    <div style="max-height:380px; overflow-y:auto; border:1px solid var(--border); border-radius:var(--radius-sm);">
      <table style="width:100%;">
        <thead style="position:sticky;top:0;background:var(--surface);z-index:1;">
          <tr>
            <th style="width:36px;"><input type="checkbox" id="lbl-select-all" /></th>
            <th>Product</th>
            <th style="width:100px;">Barcode</th>
            <th style="width:80px;">Price</th>
            <th style="width:80px;">Copies</th>
          </tr>
        </thead>
        <tbody id="lbl-tbody"></tbody>
      </table>
    </div>

    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;">
      <span id="lbl-count-info" style="font-size:12px;color:var(--text-muted);"></span>
      <button class="btn btn-primary" id="lbl-print-btn">🖨️ Print Labels</button>
    </div>
  `,
    {
      large: true,
      onMount: (modalRoot) => {
        let labelCounts = {};

        function renderRows(search) {
          let list = STATE.products.filter((p) => p.is_active !== false);
          if (search) {
            list = list.filter(
              (p) =>
                p.name.toLowerCase().includes(search) ||
                (p.sku || "").toLowerCase().includes(search) ||
                (p.barcode || "").includes(search),
            );
          }
          const tbody = $("lbl-tbody");
          tbody.innerHTML = list
            .map(
              (p) => `
          <tr>
            <td><input type="checkbox" class="lbl-check" data-pid="${p.id}" /></td>
            <td style="font-size:13px;font-weight:600;">${escapeHtml(p.name)}<br><span style="font-size:11px;color:var(--text-muted);">SKU: ${escapeHtml(p.sku || "—")}</span></td>
            <td style="font-size:12px;font-family:monospace;">${escapeHtml(p.barcode || p.sku || "—")}</td>
            <td style="font-size:12px;">${fmtMoney(p.selling_price)}</td>
            <td><input type="number" min="0" value="${labelCounts[p.id] || 0}" data-lbl-count="${p.id}" style="width:60px;padding:6px;font-size:13px;" /></td>
          </tr>`,
            )
            .join("");

          tbody.querySelectorAll("[data-lbl-count]").forEach((inp) => {
            inp.addEventListener("change", () => {
              labelCounts[inp.dataset.lblCount] = parseInt(inp.value) || 0;
              updateInfo();
            });
          });
          tbody.querySelectorAll(".lbl-check").forEach((cb) => {
            cb.addEventListener("change", updateInfo);
          });
        }

        function updateInfo() {
          const checked = qsa(".lbl-check:checked", modalRoot).length;
          let totalLabels = 0;
          qsa(".lbl-check:checked", modalRoot).forEach((cb) => {
            totalLabels += labelCounts[cb.dataset.pid] || 0;
          });
          const info = $("lbl-count-info");
          if (info) info.textContent = `${checked} selected · ${totalLabels} labels total`;
        }

        renderRows("");
        updateInfo();

        $("lbl-search")?.addEventListener("input", (e) =>
          renderRows(e.target.value.toLowerCase()),
        );

        $("lbl-select-all")?.addEventListener("change", (e) => {
          qsa(".lbl-check", modalRoot).forEach((cb) => {
            cb.checked = e.target.checked;
          });
          updateInfo();
        });

        $("lbl-quick")?.addEventListener("change", (e) => {
          const val = parseInt(e.target.value) || 0;
          qsa("[data-lbl-count]", modalRoot).forEach((inp) => {
            inp.value = val;
            labelCounts[inp.dataset.lblCount] = val;
          });
          updateInfo();
        });

        $("lbl-print-btn")?.addEventListener("click", () => {
          const items = [];
          qsa(".lbl-check:checked", modalRoot).forEach((cb) => {
            const p = STATE.products.find((x) => x.id === cb.dataset.pid);
            const count = labelCounts[cb.dataset.pid] || 0;
            if (p && count > 0)
              items.push({
                productId: p.id,
                name: p.name,
                barcode: p.barcode || p.sku || "",
                price: p.selling_price,
                copies: count,
              });
          });
          if (!items.length) {
            toast("Select products and set copy counts", "error");
            return;
          }
          const size = $("lbl-size")?.value || "medium";
          closeModal();
          printBarcodeLabels(items, size);
        });
      },
    },
  );
}

function printBarcodeLabels(items, size = "medium") {
  const normalized = items
    .map((it) => (typeof it === "string" ? { productId: it, copies: 1 } : it))
    .filter((it) => (it.copies || it.count || 0) > 0);
  if (!normalized.length) {
    toast("Nothing to print", "error");
    return;
  }

  const labels = [];
  normalized.forEach((it) => {
    const p = STATE.products.find((x) => x.id === (it.productId || it.id));
    if (!p) return;
    const code = String(p.barcode || p.sku || p.id)
      .replace(/[^A-Za-z0-9\-]/g, "")
      .slice(0, 40) || p.id;
    const copies = it.copies || it.count || 1;
    for (let i = 0; i < copies; i++)
      labels.push({ id: `bc-${labels.length}`, product: p, code });
  });
  if (!labels.length) {
    toast("Could not find those products", "error");
    return;
  }

  const sizes = {
    small: { width: "50mm", height: "30mm", barcodeH: 30, fontSize: 9, nameSize: 8, bizSize: 7 },
    medium: { width: "50mm", height: "40mm", barcodeH: 40, fontSize: 10, nameSize: 10, bizSize: 8 },
    large: { width: "70mm", height: "50mm", barcodeH: 50, fontSize: 12, nameSize: 12, bizSize: 9 },
    xl: { width: "100mm", height: "60mm", barcodeH: 55, fontSize: 14, nameSize: 14, bizSize: 10 },
  };
  const s = sizes[size] || sizes.medium;

  const win = window.open("", "_blank", "width=820,height=640");
  if (!win) {
    toast("Allow pop-ups for this site to print labels", "error");
    return;
  }

  win.document.write(`<html><head><title>Barcode Labels — ${STATE.business?.name || ""}</title>
    <style>
      * { box-sizing: border-box; }
      body { font-family: Arial, Helvetica, sans-serif; margin: 0; padding: 12px; background: #fff; }
      .header { text-align: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid #ddd; }
      .header h2 { margin: 0; font-size: 14px; color: #333; }
      .header p { margin: 4px 0 0; font-size: 11px; color: #888; }
      .sheet { display: flex; flex-wrap: wrap; gap: 4px; justify-content: flex-start; }
      .label {
        width: ${s.width}; height: ${s.height}; border: 1px dashed #ccc; border-radius: 4px;
        padding: 3mm; text-align: center; display: inline-flex; flex-direction: column;
        justify-content: center; align-items: center; page-break-inside: avoid;
        background: #fff;
      }
      .label .biz { font-size: ${s.bizSize}pt; color: #666; margin-bottom: 1mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
      .label .name { font-size: ${s.nameSize}pt; font-weight: 700; margin: 1mm 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
      .label svg { width: 90%; height: auto; margin: 1mm 0; }
      .label .sku { font-size: 7pt; color: #999; }
      @media print {
        body { padding: 0; }
        .header { display: none; }
        .label { border: 1px solid #000; }
        .sheet { gap: 2mm; }
      }
    </style>
  </head><body>
    <div class="header">
      <h2>${escapeHtml(STATE.business?.name || "Barcode Labels")}</h2>
      <p>${labels.length} labels · ${size} size · ${new Date().toLocaleDateString()}</p>
    </div>
    <div class="sheet">
      ${labels
        .map(
          (l) => `
        <div class="label">
          <div class="biz">${escapeHtml(STATE.business?.name || "")}</div>
          <div class="name">${escapeHtml(l.product.name)}</div>
          <svg id="${l.id}"></svg>
          <div class="sku">${escapeHtml(l.code)}</div>
        </div>
      `,
        )
        .join("")}
    </div>
  </body></html>`);
  win.document.close();

  const script = win.document.createElement("script");
  script.src = JSBARCODE_CDN;
  script.onload = () => {
    labels.forEach((l) => {
      try {
        win.JsBarcode(win.document.getElementById(l.id), l.code, {
          format: "CODE128",
          height: s.barcodeH,
          fontSize: s.fontSize,
          margin: 2,
          displayValue: true,
          background: "#fff",
          lineColor: "#000",
        });
      } catch (e) {
        console.warn("Barcode render failed for", l.code, e);
        // Fallback: show code as text
        const svg = win.document.getElementById(l.id);
        if (svg) svg.outerHTML = `<div style="font-size:${s.fontSize}pt;font-family:monospace;">${escapeHtml(l.code)}</div>`;
      }
    });
    // Auto-print after a short delay
    setTimeout(() => {
      win.focus();
      win.print();
    }, 600);
  };
  script.onerror = () => {
    toast("Could not load the barcode library", "error");
    win.close();
  };
  win.document.body.appendChild(script);
}

// ---------------------------------------------------------------------
// PRODUCTION TAB (BOM / Assemble / Disassemble)
// ---------------------------------------------------------------------
async function renderProductionTab(el) {
  const { data: boms } = await supabase
    .from("bom")
    .select(
      "*, finished:products!bom_finished_product_id_fkey(name, id), items:bom_items(*, component:products(name, id))",
    )
    .eq("business_id", STATE.business.id)
    .eq("is_active", true);

  el.innerHTML = `
    <div class="flex gap" style="margin-bottom:14px">
      <button class="btn btn-primary" id="new-bom-btn">+ New Recipe (BOM)</button>
    </div>
    ${(boms || []).length ? "" : `<div class="card"><div class="empty-state">No production recipes yet. Create a BOM to define how finished products are assembled from components.</div></div>`}
    <div id="bom-list">${(boms || [])
      .map(
        (bom) => `
      <div class="card" style="margin-bottom:12px">
        <div class="flex between" style="margin-bottom:8px">
          <div>
            <b>${escapeHtml(bom.name || bom.finished?.name || "Unnamed")}</b>
            <span class="text-muted" style="margin-left:8px;font-size:12px">→ ${escapeHtml(bom.finished?.name || "—")} (yield: ${bom.yield_qty})</span>
          </div>
          <div class="flex gap">
            <button class="btn btn-sm btn-primary" data-assemble="${bom.id}">⚙️ Assemble</button>
            <button class="btn btn-sm btn-secondary" data-disassemble="${bom.id}">↩️ Disassemble</button>
            <button class="btn btn-sm btn-danger" data-del-bom="${bom.id}">&times;</button>
          </div>
        </div>
        <table style="font-size:12px">
          <thead><tr><th>Component</th><th>Qty per unit</th><th>Available Stock</th></tr></thead>
          <tbody>
            ${(bom.items || [])
              .map((it) => {
                const avail = stockFor(it.component_product_id);
                return `<tr>
                <td>${escapeHtml(it.component?.name || "—")}</td>
                <td>${it.quantity}</td>
                <td><span class="badge ${avail < it.quantity ? "badge-red" : "badge-green"}">${avail}</span></td>
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `,
      )
      .join("")}</div>
  `;

  $("new-bom-btn")?.addEventListener("click", () => openBOMModal());

  qsa("[data-assemble]", el).forEach((btn) =>
    btn.addEventListener("click", () => assembleProduct(btn.dataset.assemble)),
  );
  qsa("[data-disassemble]", el).forEach((btn) =>
    btn.addEventListener("click", () =>
      disassembleProduct(btn.dataset.disassemble),
    ),
  );
  qsa("[data-del-bom]", el).forEach((btn) =>
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this recipe?")) return;
      await supabase.from("bom").delete().eq("id", btn.dataset.delBom);
      toast("Recipe deleted", "success");
      renderProductionTab(el);
    }),
  );
}

function openBOMModal() {
  openModal(
    `
    <div class="modal-title-row"><h3>New Production Recipe (BOM)</h3></div>
    <div class="field"><label>Recipe Name</label><input id="bom-name" placeholder="e.g. Gift Basket" /></div>
    <div class="field"><label>Finished Product *</label>
      <select id="bom-finished"><option value="">Select product…</option>${STATE.products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select>
    </div>
    <div class="field"><label>Yield Quantity</label><input type="number" step="${moneyStep()}" id="bom-yield" value="1" min="0.01" /><p class="help-text">How many units of the finished product one build produces</p></div>
    <div style="margin:14px 0;font-weight:700">Components (ingredients)</div>
    <div id="bom-components"></div>
    <button class="btn btn-sm btn-secondary" id="bom-add-comp">+ Add Component</button>
    <div class="flex gap" style="margin-top:14px;">
      <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
      <button class="btn btn-primary btn-block" id="bom-save">Save Recipe</button>
    </div>
  `,
    {
      large: true,
      onMount: () => {
        let components = [];
        const renderComps = () => {
          $("bom-components").innerHTML = components
            .map(
              (c, i) => `
          <div class="field-row" style="margin-bottom:8px">
            <div class="field"><select data-comp-prod="${i}" style="width:100%;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text)">
              <option value="">Component…</option>
              ${STATE.products.map((p) => `<option value="${p.id}" ${c.productId === p.id ? "selected" : ""}>${escapeHtml(p.name)} (stock: ${stockFor(p.id)})</option>`).join("")}
            </select></div>
            <div class="field"><input type="number" step="${moneyStep()}" data-comp-qty="${i}" placeholder="Qty needed" value="${c.qty || 1}" style="width:100px;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text)" /></div>
            <button class="btn btn-sm btn-danger" data-comp-remove="${i}">&times;</button>
          </div>
        `,
            )
            .join("");
          qsa("[data-comp-prod]", $("bom-components")).forEach((sel, i) =>
            sel.addEventListener("change", () => {
              components[i].productId = sel.value;
            }),
          );
          qsa("[data-comp-qty]", $("bom-components")).forEach((inp, i) =>
            inp.addEventListener("input", () => {
              components[i].qty = parseFloat(inp.value) || 0;
            }),
          );
          qsa("[data-comp-remove]", $("bom-components")).forEach((btn, i) =>
            btn.addEventListener("click", () => {
              components.splice(i, 1);
              renderComps();
            }),
          );
        };

        $("bom-add-comp").addEventListener("click", () => {
          components.push({ productId: "", qty: 1 });
          renderComps();
        });

        $("bom-save").addEventListener("click", async () => {
          const finishedId = $("bom-finished").value;
          if (!finishedId) {
            toast("Select a finished product", "error");
            return;
          }
          if (!components.length || !components.some((c) => c.productId)) {
            toast("Add at least one component", "error");
            return;
          }

          const { data: bom, error } = await supabase
            .from("bom")
            .insert({
              business_id: STATE.business.id,
              finished_product_id: finishedId,
              name: $("bom-name").value.trim() || null,
              yield_qty: parseFloat($("bom-yield").value) || 1,
            })
            .select()
            .single();

          if (error) {
            toast("Failed: " + error.message, "error");
            return;
          }

          for (const c of components) {
            if (!c.productId) continue;
            await supabase.from("bom_items").insert({
              bom_id: bom.id,
              component_product_id: c.productId,
              quantity: c.qty,
            });
          }

          toast("Recipe saved", "success");
          closeModal();
          renderProductionTab($("inv-tab-content"));
        });
      },
    },
  );
}

async function assembleProduct(bomId) {
  const qty = prompt("How many units to assemble?", "1");
  if (!qty || isNaN(parseFloat(qty)) || parseFloat(qty) <= 0) return;
  const assembleQty = parseFloat(qty);

  const { data: bom } = await supabase
    .from("bom")
    .select("*, items:bom_items(*, component:products(name))")
    .eq("id", bomId)
    .single();

  if (!bom) {
    toast("Recipe not found", "error");
    return;
  }

  // Check component stock
  for (const item of bom.items) {
    const needed = item.quantity * assembleQty;
    const avail = stockFor(item.component_product_id);
    if (avail < needed) {
      toast(
        `Insufficient ${item.component?.name || "component"}: need ${needed}, have ${avail}`,
        "error",
      );
      return;
    }
  }

  // Deduct components
  for (const item of bom.items) {
    const needed = item.quantity * assembleQty;
    const current = stockFor(item.component_product_id);
    await supabase.rpc("upsert_product_stock", { p_product_id: item.component_product_id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_quantity: current - needed });
    await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_product_id: item.component_product_id, p_type: "out", p_quantity: needed, p_notes: `Production: assembled ${assembleQty}x ${bom.name || bom.finished_product_id}`, p_created_by: STATE.appUser.id });
  }

  // Add finished product
  const finishedQty = assembleQty * (bom.yield_qty || 1);
  const finCurrent = stockFor(bom.finished_product_id);
  await supabase.rpc("upsert_product_stock", { p_product_id: bom.finished_product_id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_quantity: finCurrent + finishedQty });
  await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_product_id: bom.finished_product_id, p_type: "in", p_quantity: finishedQty, p_notes: `Production: assembled ${assembleQty}x from ${bom.name || "recipe"}`, p_created_by: STATE.appUser.id });

  await supabase.from("production_logs").insert({
    business_id: STATE.business.id,
    branch_id: STATE.branch?.id || STATE.branches[0]?.id,
    bom_id: bom.id,
    finished_product_id: bom.finished_product_id,
    action: "assemble",
    quantity: assembleQty,
    notes: `Assembled ${assembleQty} units`,
    created_by: STATE.appUser.id,
  });

  toast(`Assembled ${finishedQty} units`, "success");
  await refreshProducts();
  renderProductionTab($("inv-tab-content"));
}

async function disassembleProduct(bomId) {
  const qty = prompt("How many units to disassemble?", "1");
  if (!qty || isNaN(parseFloat(qty)) || parseFloat(qty) <= 0) return;
  const disassembleQty = parseFloat(qty);

  const { data: bom } = await supabase
    .from("bom")
    .select("*, items:bom_items(*, component:products(name))")
    .eq("id", bomId)
    .single();

  if (!bom) {
    toast("Recipe not found", "error");
    return;
  }

  // Check finished product stock
  const finishedStock = stockFor(bom.finished_product_id);
  if (finishedStock < disassembleQty) {
    toast(
      `Insufficient finished product: need ${disassembleQty}, have ${finishedStock}`,
      "error",
    );
    return;
  }

  // Deduct finished product
  await supabase.rpc("upsert_product_stock", { p_product_id: bom.finished_product_id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_quantity: finishedStock - disassembleQty });
  await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_product_id: bom.finished_product_id, p_type: "out", p_quantity: disassembleQty, p_notes: `Disassembled ${disassembleQty}x ${bom.name || "recipe"}`, p_created_by: STATE.appUser.id });

  // Return components
  for (const item of bom.items) {
    const returned = item.quantity * disassembleQty;
    const current = stockFor(item.component_product_id);
    await supabase.rpc("upsert_product_stock", { p_product_id: item.component_product_id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_quantity: current + returned });
    await supabase.rpc("insert_stock_movement", { p_business_id: STATE.business.id, p_branch_id: STATE.branch?.id || STATE.branches[0]?.id, p_product_id: item.component_product_id, p_type: "in", p_quantity: returned, p_notes: `Disassembled ${disassembleQty}x ${bom.name || "recipe"}`, p_created_by: STATE.appUser.id });
  }

  await supabase.from("production_logs").insert({
    business_id: STATE.business.id,
    branch_id: STATE.branch?.id || STATE.branches[0]?.id,
    bom_id: bom.id,
    finished_product_id: bom.finished_product_id,
    action: "disassemble",
    quantity: disassembleQty,
    notes: `Disassembled ${disassembleQty} units`,
    created_by: STATE.appUser.id,
  });

  toast(
    `Disassembled ${disassembleQty} units — components returned`,
    "success",
  );
  await refreshProducts();
  renderProductionTab($("inv-tab-content"));
}

// ---------------------------------------------------------------------
// VALUATION TAB
// ---------------------------------------------------------------------
async function renderValuationTab(el) {
  // Calculate current inventory value
  let totalCostValue = 0;
  let totalRetailValue = 0;
  let totalItems = 0;

  const productValues = STATE.products
    .map((p) => {
      const qty = stockFor(p.id);
      const costVal = qty * Number(p.cost_price || 0);
      const retailVal = qty * Number(p.selling_price || 0);
      totalCostValue += costVal;
      totalRetailValue += retailVal;
      totalItems += qty;
      return { ...p, qty, costVal, retailVal };
    })
    .filter((p) => p.qty > 0)
    .sort((a, b) => b.costVal - a.costVal);

  // Category breakdown
  const catBreakdown = {};
  productValues.forEach((p) => {
    const catName =
      STATE.categories.find((c) => c.id === p.category_id)?.name ||
      "Uncategorized";
    if (!catBreakdown[catName])
      catBreakdown[catName] = { items: 0, costVal: 0, retailVal: 0 };
    catBreakdown[catName].items += p.qty;
    catBreakdown[catName].costVal += p.costVal;
    catBreakdown[catName].retailVal += p.retailVal;
  });

  const marginPct =
    totalRetailValue > 0
      ? (
          ((totalRetailValue - totalCostValue) / totalRetailValue) *
          100
        ).toFixed(1)
      : 0;

  el.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card"><div class="label">Total Items in Stock</div><div class="value">${totalItems.toLocaleString("en-UG")}</div></div>
      <div class="kpi-card"><div class="label">Cost Value (at cost price)</div><div class="value">${fmtMoney(totalCostValue)}</div></div>
      <div class="kpi-card"><div class="label">Retail Value (at selling price)</div><div class="value">${fmtMoney(totalRetailValue)}</div></div>
      <div class="kpi-card"><div class="label">Potential Margin</div><div class="value">${marginPct}%</div></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">Value by Category</div>
        <div class="table-wrap" style="max-height:340px;overflow-y:auto">
          <table>
            <thead><tr><th>Category</th><th>Items</th><th>Cost Value</th><th>Retail Value</th></tr></thead>
            <tbody>
              ${
                Object.entries(catBreakdown)
                  .sort((a, b) => b[1].costVal - a[1].costVal)
                  .map(
                    ([cat, v]) => `
                <tr>
                  <td><b>${escapeHtml(cat)}</b></td>
                  <td>${v.items.toLocaleString("en-UG")}</td>
                  <td>${fmtMoney(v.costVal)}</td>
                  <td>${fmtMoney(v.retailVal)}</td>
                </tr>
              `,
                  )
                  .join("") ||
                '<tr><td colspan="4"><div class="empty-state">No stock</div></td></tr>'
              }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Top 20 Products by Cost Value</div>
        <div class="table-wrap" style="max-height:340px;overflow-y:auto">
          <table>
            <thead><tr><th>Product</th><th>Stock</th><th>Cost</th><th>Value</th></tr></thead>
            <tbody>
              ${
                productValues
                  .slice(0, 20)
                  .map(
                    (p) => `
                <tr>
                  <td><b>${escapeHtml(p.name)}</b><br/><span class="text-muted" style="font-size:11px">${escapeHtml(p.sku || "")}</span></td>
                  <td>${p.qty}</td>
                  <td>${fmtMoney(p.cost_price)}</td>
                  <td><b>${fmtMoney(p.costVal)}</b></td>
                </tr>
              `,
                  )
                  .join("") ||
                '<tr><td colspan="4"><div class="empty-state">No stock</div></td></tr>'
              }
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-title">
        <span>Full Inventory Valuation</span>
        <button class="btn btn-sm btn-secondary" id="val-export-btn">📥 Export CSV</button>
      </div>
      <div class="table-wrap" style="max-height:400px;overflow-y:auto">
        <table>
          <thead><tr><th>Product</th><th>SKU</th><th>Category</th><th>Stock</th><th>Cost Price</th><th>Selling Price</th><th>Cost Value</th><th>Retail Value</th><th>Margin</th></tr></thead>
          <tbody>
            ${
              productValues
                .map((p) => {
                  const margin =
                    p.retailVal > 0
                      ? (
                          ((p.retailVal - p.costVal) / p.retailVal) *
                          100
                        ).toFixed(1)
                      : 0;
                  const catName =
                    STATE.categories.find((c) => c.id === p.category_id)
                      ?.name || "—";
                  return `
                <tr>
                  <td>${escapeHtml(p.name)}</td>
                  <td>${escapeHtml(p.sku || "—")}</td>
                  <td>${escapeHtml(catName)}</td>
                  <td>${p.qty}</td>
                  <td>${fmtMoney(p.cost_price)}</td>
                  <td>${fmtMoney(p.selling_price)}</td>
                  <td>${fmtMoney(p.costVal)}</td>
                  <td>${fmtMoney(p.retailVal)}</td>
                  <td><span class="badge badge-green">${margin}%</span></td>
                </tr>`;
                })
                .join("") ||
              '<tr><td colspan="9"><div class="empty-state">No stock</div></td></tr>'
            }
          </tbody>
          <tfoot>
            <tr style="font-weight:700;border-top:2px solid var(--text)">
              <td colspan="3">Total</td>
              <td>${totalItems.toLocaleString("en-UG")}</td>
              <td></td><td></td>
              <td>${fmtMoney(totalCostValue)}</td>
              <td>${fmtMoney(totalRetailValue)}</td>
              <td><span class="badge badge-green">${marginPct}%</span></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  `;

  $("val-export-btn")?.addEventListener("click", () => {
    const rows = [
      [
        "Product",
        "SKU",
        "Category",
        "Stock",
        "Cost Price",
        "Selling Price",
        "Cost Value",
        "Retail Value",
        "Margin %",
      ],
    ];
    productValues.forEach((p) => {
      const margin =
        p.retailVal > 0
          ? (((p.retailVal - p.costVal) / p.retailVal) * 100).toFixed(1)
          : 0;
      const catName =
        STATE.categories.find((c) => c.id === p.category_id)?.name || "";
      rows.push([
        p.name,
        p.sku || "",
        catName,
        p.qty,
        p.cost_price,
        p.selling_price,
        p.costVal.toFixed(2),
        p.retailVal.toFixed(2),
        margin,
      ]);
    });
    const csv = rows.map((r) => r.map((v) => `"${v}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `inventory-valuation-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
  });
}
