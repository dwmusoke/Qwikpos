// =====================================================================
// QWICKPOS — SETTINGS VIEW
// =====================================================================
import { supabase, STATE, $, qsa, escapeHtml, toast, hasRole, applyTheme, openModal, closeModal, bizFlags, applyBusinessModelNav, refreshRolePermissions, moneyStep,
} from './uganda-pos-core.js';
import { BUSINESS_TYPES, seedDefaultsForType } from './uganda-pos-view-onboarding.js';

export async function renderSettings(root) {
  // Fetch users with emails from auth.users via edge function
  let users = [];
  const { data: userData, error: userErr } = await supabase.functions.invoke('manage-user', { body: { action: 'list' } });
  if (!userErr && userData?.success) {
    users = userData.users || [];
  } else {
    // Fallback to direct query (no emails)
    const { data: fallbackUsers } = await supabase.from('app_users').select('*').eq('business_id', STATE.business.id);
    users = fallbackUsers || [];
  }
  // Team presence (who is online): derived from active sessions'
  // last_seen_at (heartbeat every 2 min). A browser closed without logout
  // leaves is_active=true, so recency decides: Online <= 5 min, Idle
  // beyond that, Offline with no active session.
  let activeSessions = [];
  try {
    const { data: sessData } = await supabase.rpc('get_active_sessions');
    activeSessions = sessData || [];
  } catch { /* sessions migration may not be applied */ }
  const lastSeenByUser = {};
  for (const s of activeSessions) {
    if (!s.app_user_id || !s.last_seen_at) continue;
    if (!lastSeenByUser[s.app_user_id] || new Date(s.last_seen_at) > new Date(lastSeenByUser[s.app_user_id])) {
      lastSeenByUser[s.app_user_id] = s.last_seen_at;
    }
  }
  const ONLINE_MS = 5 * 60 * 1000;
  const isOnline = (userId) => {
    const seen = lastSeenByUser[userId];
    return !!seen && Date.now() - new Date(seen).getTime() <= ONLINE_MS;
  };
  const onlineCount = (users || []).filter((u) => isOnline(u.id)).length;
  const presenceBadge = (userId) => {
    const seen = lastSeenByUser[userId];
    if (!seen) return '<span class="badge badge-gray" title="No active session">⚪ Offline</span>';
    if (isOnline(userId)) return '<span class="badge badge-green">🟢 Online</span>';
    return `<span class="badge badge-yellow" title="Last seen ${escapeHtml(new Date(seen).toLocaleString("en-UG"))}">🟡 Idle</span>`;
  };

  const { data: rates } = await supabase.from('exchange_rates').select('*').order('effective_at', { ascending: false });
  const latestRates = {};
  (rates || []).forEach((r) => { if (!(r.currency_code in latestRates)) latestRates[r.currency_code] = r; });

  root.innerHTML = `
    <div class="page-header"><div class="page-header-info"><h1>Settings</h1><p>Business profile, currencies, EFRIS &amp; team</p></div></div>

    <div class="card">
      <div class="card-title">Business Profile</div>
      <div class="field-row">
        <div class="field"><label>Business Name</label><input id="st-name" value="${escapeHtml(STATE.business.name)}" /></div>
        <div class="field"><label>TIN</label><input id="st-tin" value="${escapeHtml(STATE.business.tin || '')}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Phone</label><input id="st-phone" value="${escapeHtml(STATE.business.phone || '')}" /></div>
        <div class="field"><label>Base Currency</label>
          <select id="st-base-currency">
            ${STATE.currencies.filter(c => c.code !== 'ALL').map(c =>
              `<option value="${c.code}" ${c.code === STATE.business.base_currency ? "selected" : ""}>${escapeHtml(c.code)} — ${escapeHtml(c.name || '')}</option>`
            ).join("")}
          </select>
        </div>
      </div>
      <div class="field"><label>Address</label><input id="st-address" value="${escapeHtml(STATE.business.address || '')}" /></div>
      <button class="btn btn-primary" id="save-profile-btn">Save Profile</button>
    </div>

    <div class="card">
      <div class="card-title">Business Model</div>
      <p class="help-text" style="margin-bottom:12px;">Your setup adapts to how you operate — a pharmacy gets batches
        &amp; expiry, a manufacturer gets production, a service firm hides stock modules. Changing the type re-seeds
        default categories (existing data is untouched).</p>
      <div class="field-row">
        <div class="field"><label>Business Type</label>
          <select id="st-biz-type">
            ${BUSINESS_TYPES.map((t) =>
              `<option value="${t.id}" ${bizFlags().type === t.id ? "selected" : ""}>${t.icon} ${escapeHtml(t.label)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field"><label>Capability overrides</label>
          <div style="display:grid;gap:6px;margin-top:4px">
            <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="st-f-batches" ${bizFlags().batches ? "checked" : ""} /> Track batches</label>
            <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="st-f-expiry" ${bizFlags().expiry ? "checked" : ""} /> Track expiry dates</label>
            <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="st-f-production" ${bizFlags().production ? "checked" : ""} /> Production / BOM</label>
            <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="st-f-wholesale" ${bizFlags().wholesale ? "checked" : ""} /> Wholesale pricing</label>
            <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="st-f-service" ${bizFlags().service ? "checked" : ""} /> Service business (no stock)</label>
          </div>
        </div>
      </div>
      <button class="btn btn-primary" id="save-biz-model-btn">Save Business Model</button>
    </div>

    <div class="card">
      <div class="card-title">EFRIS (URA) Configuration</div>
      <div class="field-row">
        <div class="field"><label>EFRIS Device Number</label><input id="st-device" value="${escapeHtml(STATE.business.efris_device_no || '')}" placeholder="Issued by URA / your EFRIS provider" /></div>
        <div class="field"><label>Mode</label>
          <select id="st-efris-mode">
            <option value="sandbox" ${STATE.business.efris_mode === 'sandbox' ? 'selected' : ''}>Sandbox (simulate)</option>
            <option value="live" ${STATE.business.efris_mode === 'live' ? 'selected' : ''}>Live (real URA submissions)</option>
          </select>
        </div>
      </div>
      <button class="btn btn-primary" id="save-efris-btn">Save EFRIS Settings</button>

      <div class="card-title" style="margin-top:20px;">Live EFRIS Provider</div>
      <p class="help-text">Connect a real EFRIS middleware account (e.g. <a href="https://efrissimplified.com" target="_blank" rel="noopener">EFRIS Simplified</a>)
        so invoices actually reach URA instead of being simulated. Your API key is written once and never shown again —
        this matches how a password field works, and keeps it out of the browser entirely (only your edge functions can read it).</p>
      <div class="field-row">
        <div class="field"><label>Provider</label>
          <select id="efris-provider">
            <option value="efris_simplified" ${STATE.business.efris_provider === 'efris_simplified' || (!STATE.business.efris_provider || STATE.business.efris_provider === 'weaf') ? 'selected' : ''}>EFRIS Simplified</option>
            <option value="weaf" ${STATE.business.efris_provider === 'weaf' ? 'selected' : ''}>WEAF</option>
            <option value="direct_s2s" ${STATE.business.efris_provider === 'direct_s2s' ? 'selected' : ''}>Direct URA S2S (no middleware)</option>
          </select>
        </div>
        <div class="field" id="efris-api-key-field"><label>API Key</label><input id="efris-api-key" type="password" placeholder="Paste your provider API key" /></div>
      </div>
      <div class="flex gap" style="align-items:center; margin-bottom:14px;">
        <label style="display:flex; align-items:center; gap:8px; font-size:13.5px;">
          <input type="checkbox" id="efris-live-enabled" ${STATE.business.efris_live_enabled ? 'checked' : ''} />
          Enable live EFRIS submission (invoices go to URA for real)
        </label>
      </div>
      <button class="btn btn-secondary" id="save-efris-key-btn">Save Provider Settings</button>
      <p class="help-text" style="margin-top:8px;">Each product also needs an <b>EFRIS Commodity Category ID</b> before it can be
        fiscalised — set that per product in Inventory. Unregistered products are registered with EFRIS automatically the first
        time they appear on a submitted invoice.</p>
      <p class="help-text" style="margin-top:6px;"><b>Direct URA S2S:</b> Generate RSA keys in Settings → Direct URA S2S Integration below,
        register your device with URA, then enable live mode here. No third-party subscription needed.</p>
    </div>

    <div class="card" id="efris-s2s-card">
      <div class="card-title">Direct URA S2S Integration</div>
      <p class="help-text" style="margin-bottom:14px;">Connect directly to URA's EFRIS System-to-System API — no third-party middleware needed.
        Your RSA keys are generated server-side and never exposed. After setup, register your device number with URA and you're live.</p>
      <div id="efris-s2s-content"><div class="empty-state">Loading credentials…</div></div>
    </div>

    <div class="card">
      <div class="card-title">Notifications</div>
      <p class="help-text">Get yesterday's sales, top seller and low-stock count as an SMS every morning, sent via
        Africa's Talking (needs the daily-summary edge function deployed and scheduled — see the README).</p>
      <div class="flex gap" style="align-items:center; margin-bottom:14px;">
        <label style="display:flex; align-items:center; gap:8px; font-size:13.5px;">
          <input type="checkbox" id="summary-enabled" ${STATE.business.daily_summary_enabled ? 'checked' : ''} />
          Send me a daily sales summary
        </label>
      </div>
      <div class="field-row">
        <div class="field"><label>Phone Number (E.164 format)</label><input id="summary-phone" value="${escapeHtml(STATE.business.daily_summary_phone || '')}" placeholder="e.g. +256772123456" /></div>
        <div class="field"><label>Channel</label>
          <select id="summary-channel">
            <option value="sms" ${STATE.business.daily_summary_channel !== 'whatsapp' ? 'selected' : ''}>SMS</option>
            <option value="whatsapp" ${STATE.business.daily_summary_channel === 'whatsapp' ? 'selected' : ''}>WhatsApp</option>
          </select>
        </div>
      </div>
      <button class="btn btn-primary" id="save-summary-btn">Save Notification Settings</button>
    </div>


    <div class="card">
      <div class="card-title">End-of-Day Digest &amp; Payment Reminders</div>
      <p class="help-text" style="margin-bottom:12px;">Automated messages from the <b>payment-reminders</b> edge function (deploy + schedule it — see the function header). The digest goes to the summary phone above; reminders go to customers with an outstanding balance.</p>
      <div class="flex gap" style="align-items:center; margin-bottom:10px; flex-wrap:wrap;">
        <label style="display:flex; align-items:center; gap:8px; font-size:13.5px;">
          <input type="checkbox" id="eod-enabled" ${STATE.business.eod_digest_enabled ? 'checked' : ''} />
          Send an end-of-day digest (sales + pending payments) before closing
        </label>
      </div>
      <div class="flex gap" style="align-items:center; margin-bottom:14px;">
        <label style="display:flex; align-items:center; gap:8px; font-size:13.5px;">
          <input type="checkbox" id="rem-enabled" ${STATE.business.payment_reminders_enabled ? 'checked' : ''} />
          Send payment reminders to customers with outstanding balances
        </label>
      </div>
      <div class="field-row">
        <div class="field"><label>Reminder Channel</label>
          <select id="rem-channel">
            <option value="sms" ${STATE.business.payment_reminders_channel !== 'whatsapp' ? 'selected' : ''}>SMS</option>
            <option value="whatsapp" ${STATE.business.payment_reminders_channel === 'whatsapp' ? 'selected' : ''}>WhatsApp</option>
          </select>
        </div>
        <div class="field"><label>Minimum Balance</label><input id="rem-min" type="number" min="0" step="${moneyStep()}" value="${STATE.business.payment_reminders_min_balance ?? 1000}" /></div>
        <div class="field"><label>Days Overdue Before Reminding</label><input id="rem-days" type="number" min="0" step="1" value="${STATE.business.payment_reminders_days_overdue ?? 0}" /></div>
        <div class="field"><label>Cooldown (days)</label><input id="rem-cooldown" type="number" min="0" step="1" value="${STATE.business.payment_reminders_cooldown_days ?? 7}" /></div>
      </div>
      <div class="field"><label>Reminder Message Template</label>
        <textarea id="rem-template" rows="3" placeholder="Hello {{name}}, your outstanding balance at {{business_name}} is {{amount}}. Please settle it when convenient. Thank you!">${escapeHtml(STATE.business.payment_reminder_template || "")}</textarea>
      </div>
      <p class="help-text">Placeholders: {{name}}, {{amount}}, {{business_name}}. Leave empty for the default message. Customers can opt out per record (Customers → Edit).</p>
      <div class="flex gap" style="align-items:center;">
        <button class="btn btn-primary" id="save-reminders-btn">Save Reminder Settings</button>
        <button class="btn btn-secondary" id="test-digest-btn">📤 Send Test Digest Now</button>
        <span class="help-text" id="rem-preview" style="align-self:center;"></span>
      </div>
    </div>

    <div class="card">
      <div class="card-title">Currencies &amp; Exchange Rates</div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Code</th><th>Name</th><th>Symbol</th><th>Rate to ${escapeHtml(STATE.business.base_currency)}</th><th></th></tr></thead>
          <tbody id="currency-table-body">
            ${STATE.currencies.map((c) => `
              <tr>
                <td><b>${escapeHtml(c.code)}</b>${c.is_base ? ' <span class="badge badge-blue">base</span>' : ''}</td>
                <td>${escapeHtml(c.name)}</td>
                <td>${escapeHtml(c.symbol)}</td>
                <td>
                  ${c.is_base ? '1.00 (base)' : `<input type="number" step="0.0001" style="width:120px;" data-rate-input="${c.code}" value="${latestRates[c.code]?.rate_to_base ?? STATE.rates[c.code] ?? 1}" />`}
                </td>
                <td>${c.is_base ? '' : `<button class="btn btn-secondary btn-sm" data-save-rate="${c.code}">Update Rate</button>`}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>

      <div class="card-title" style="margin-top:18px;">Add a Currency</div>
      <div class="field-row">
        <div class="field"><label>Code (ISO 4217)</label><input id="nc-code" maxlength="3" placeholder="e.g. GBP" style="text-transform:uppercase;" /></div>
        <div class="field"><label>Name</label><input id="nc-name" placeholder="British Pound" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Symbol</label><input id="nc-symbol" placeholder="£" /></div>
        <div class="field"><label>Rate to ${escapeHtml(STATE.business.base_currency)}</label><input type="number" step="0.0001" id="nc-rate" placeholder="e.g. 4800" /></div>
      </div>
      <button class="btn btn-secondary" id="add-currency-btn">+ Add Currency</button>
    </div>

    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">
        <span>👥 Team Members (${(users || []).length}) · <span style="color:var(--success);">🟢 ${onlineCount} online</span></span>
        <button class="btn btn-primary btn-sm" id="tm-add-user">+ Add User</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>User</th><th>Phone</th><th>Role</th><th>Presence</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            ${(users || []).map((u) => `
              <tr>
                <td>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <div style="width:32px;height:32px;border-radius:50%;background:var(--brand-light);display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;color:var(--brand);">${escapeHtml((u.full_name || "?")[0])}</div>
                    <div><b style="font-size:13px;">${escapeHtml(u.full_name)}</b>${u.id === STATE.appUser.id ? ' <span class="badge badge-blue" style="font-size:10px;">you</span>' : ''}<br><span style="font-size:11px;color:var(--text-muted);">${escapeHtml(u.email || "no email")}</span></div>
                  </div>
                </td>
                <td style="font-size:12px;">${escapeHtml(u.phone || "—")}</td>
                <td>
                  <select data-role-user="${u.id}" ${u.id === STATE.appUser.id ? 'disabled' : ''} style="padding:4px 8px;font-size:12px;">
                    ${['admin', 'manager', 'cashier', 'inventory_clerk', 'accountant'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r.replace('_', ' ')}</option>`).join('')}
                  </select>
                </td>
                <td>${presenceBadge(u.id)}</td>
                <td>${u.is_active ? '<span class="badge badge-green">active</span>' : '<span class="badge badge-gray">inactive</span>'}</td>
                <td>
                  <div style="display:flex;gap:4px;">
                    <button class="btn btn-secondary btn-sm" data-edit-user="${u.id}" title="Edit">✏️</button>
                    ${u.id !== STATE.appUser.id ? `
                      <button class="btn btn-secondary btn-sm" data-toggle-user="${u.id}" title="${u.is_active ? 'Deactivate' : 'Activate'}">${u.is_active ? '🔒' : '🔓'}</button>
                      <button class="btn btn-secondary btn-sm" data-share-user="${u.id}" title="Copy user info">📋</button>
                    ` : ''}
                  </div>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <p class="help-text" style="margin-top:10px;">
        Click <b>+ Add User</b> to create a new team member with their login credentials.
        They'll receive full access based on the role you assign.
      </p>
    </div>

    <!-- Active Sessions (tenant-scoped via RLS) -->
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">
        <span>🖥️ Active Sessions</span>
        <button class="btn btn-secondary btn-sm" id="st-sessions-refresh">↻ Refresh</button>
      </div>
      <div class="table-wrap" style="max-height:400px;overflow-y:auto">
        <table style="min-width:700px">
          <thead><tr>
            <th>User</th><th>Role</th><th>Device</th><th>IP Address</th><th>Logged In</th><th>Last Seen</th><th>Status</th><th></th>
          </tr></thead>
          <tbody id="st-sessions-body">
            <tr><td colspan="8"><div class="empty-state">Loading sessions…</div></td></tr>
          </tbody>
        </table>
      </div>
      <p class="help-text" style="margin-top:8px;font-size:11px">
        Idle = no heartbeat for over 5 minutes. Only sessions for <b>${escapeHtml(STATE.business?.name || 'this business')}</b> are shown. Use 🚪 to force-logout a session.
      </p>
    </div>

    <div class="card">
      <div class="card-title">Business Logo</div>
      <div class="field"><label>Current Logo</label>
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
          <img id="logo-preview" src="${STATE.business.logo_url || './uganda-pos-icon.svg'}" style="width:64px;height:64px;border-radius:12px;object-fit:cover;border:1px solid var(--border);" alt="logo" />
          <button class="btn btn-secondary" id="logo-remove-btn" style="${STATE.business.logo_url ? '' : 'display:none;'}">Remove</button>
        </div>
      </div>
      <div class="field"><label>Upload New Logo</label><input type="file" id="logo-file-input" accept="image/png,image/jpeg,image/webp,image/svg+xml" /></div>
      <p class="help-text">Recommended: 256x256px PNG or SVG. Max 2MB.</p>
      <button class="btn btn-primary" id="logo-save-btn">Upload Logo</button>
      <div id="logo-progress" style="display:none;margin-top:8px;font-size:12px;color:var(--text-muted);">Uploading…</div>
    </div>

    <div class="card">
      <div class="card-title">Appearance &amp; Theme</div>
      <p class="help-text">Customize the look and feel of your Qwickpos dashboard. Changes apply immediately.</p>
      <div class="field"><label>Preset Color Theme</label>
        <div class="theme-color-grid" id="theme-presets">
          ${["#0f6b4a","#7c3aed","#4f46e5","#0d9488","#e11d48","#ea580c","#2563eb","#0891b2"].map((c, i) => {
            const names = ["Green","Purple","Indigo","Teal","Rose","Orange","Blue","Cyan"];
            const active = (STATE.business.theme_color || "#0f6b4a") === c ? "active" : "";
            return `<div class="theme-color-swatch ${active}" style="background:${c};" data-color="${c}" title="${names[i]}">${active ? "✓" : ""}</div>`;
          }).join("")}
        </div>
      </div>
      <div class="field-row">
        <div class="field"><label>Custom Brand Color</label><input type="color" id="th-custom-color" value="${STATE.business.theme_color || "#0f6b4a"}" style="height:44px;padding:4px;cursor:pointer;" /></div>
        <div class="field"><label>Font Size</label>
          <select id="th-font-size">
            <option value="14px" ${(STATE.business.theme_font_size || "15px") === "14px" ? "selected" : ""}>Small (14px)</option>
            <option value="15px" ${(STATE.business.theme_font_size || "15px") === "15px" ? "selected" : ""}>Normal (15px)</option>
            <option value="16px" ${(STATE.business.theme_font_size || "15px") === "16px" ? "selected" : ""}>Large (16px)</option>
          </select>
        </div>
      </div>
      <button class="btn btn-primary" id="save-theme-btn">Save Theme</button>
    </div>

    <!-- Roles & Permissions -->
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">
        <span>🔐 Roles & Permissions</span>
        <button class="btn btn-primary btn-sm" id="add-role-btn">+ Add Role</button>
      </div>
      <p class="help-text">Configure what each role can access in the system.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Role</th><th>Label</th><th>Permissions</th><th>Users</th><th></th></tr></thead>
          <tbody id="roles-tbody">
            ${[
              { key: 'admin', label: 'Administrator', perms: 'Full access to all features', count: (users || []).filter(u => u.role === 'admin').length },
              { key: 'manager', label: 'Manager', perms: 'Sales, inventory, reports, customers', count: (users || []).filter(u => u.role === 'manager').length },
              { key: 'cashier', label: 'Cashier', perms: 'POS, sales, customers (read)', count: (users || []).filter(u => u.role === 'cashier').length },
              { key: 'inventory_clerk', label: 'Inventory Clerk', perms: 'Products, stock, suppliers', count: (users || []).filter(u => u.role === 'inventory_clerk').length },
              { key: 'accountant', label: 'Accountant', perms: 'Reports, payments, journal entries', count: (users || []).filter(u => u.role === 'accountant').length },
            ].map(r => `
              <tr>
                <td><span class="badge badge-blue">${r.key}</span></td>
                <td style="font-size:13px;font-weight:600;">${r.label}</td>
                <td style="font-size:12px;color:var(--text-muted);">${r.perms}</td>
                <td style="font-size:12px;">${r.count} user${r.count !== 1 ? 's' : ''}</td>
                <td><button class="btn btn-secondary btn-sm" data-edit-role="${r.key}">Edit</button></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <!-- Email & Messaging -->
    <div class="card">
      <div class="card-title">📧 Email & WhatsApp Messaging</div>
      <p class="help-text">Configure email and WhatsApp for sending receipts, invoices, and notifications to customers.</p>
      <div class="field-row">
        <div class="field"><label>From Name</label><input id="msg-from-name" value="${escapeHtml(STATE.business.email_from_name || STATE.business.name || '')}" placeholder="Your Business Name" /></div>
        <div class="field"><label>From Email</label><input id="msg-from-email" type="email" value="${escapeHtml(STATE.business.email_from || '')}" placeholder="noreply@yourbusiness.com" /></div>
      </div>
      <div class="field"><label>Email Signature</label><textarea id="msg-email-sig" rows="3" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;">${escapeHtml(STATE.business.email_signature || '')}</textarea></div>
      <div style="margin:16px 0;border-top:1px dashed var(--border);padding-top:16px;">
        <div class="card-title">WhatsApp Business API</div>
        <div class="field-row">
          <div class="field"><label>WhatsApp Number</label><input id="msg-whatsapp" value="${escapeHtml(STATE.business.whatsapp_number || '')}" placeholder="+2567xxxxxxxx" /></div>
          <div class="field"><label>API Provider</label>
            <select id="msg-whatsapp-provider">
              <option value="">Select provider</option>
              <option value="twilio" ${STATE.business.whatsapp_provider === 'twilio' ? 'selected' : ''}>Twilio</option>
              <option value="meta" ${STATE.business.whatsapp_provider === 'meta' ? 'selected' : ''}>Meta Cloud API</option>
              <option value="africastalking" ${STATE.business.whatsapp_provider === 'africastalking' ? 'selected' : ''}>Africa's Talking</option>
              <option value="infobip" ${STATE.business.whatsapp_provider === 'infobip' ? 'selected' : ''}>Infobip</option>
            </select>
          </div>
        </div>
        <div class="field"><label>API Key / Token</label><input id="msg-whatsapp-key" type="password" placeholder="Provider API key" value="${STATE.business.whatsapp_api_key ? '••••••••' : ''}" /></div>
        <div style="display:flex;gap:8px;margin-top:12px;">
          <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
            <input type="checkbox" id="msg-whatsapp-enabled" ${STATE.business.whatsapp_enabled ? 'checked' : ''} /> Enable WhatsApp receipts
          </label>
        </div>
      </div>
      <div style="margin:16px 0;border-top:1px dashed var(--border);padding-top:16px;">
        <div class="card-title">SMTP (Email Delivery)</div>
        <div class="field-row">
          <div class="field"><label>SMTP Host</label><input id="msg-smtp-host" value="${escapeHtml(STATE.business.smtp_host || '')}" placeholder="smtp.gmail.com" /></div>
          <div class="field"><label>Port</label><input id="msg-smtp-port" value="${escapeHtml(STATE.business.smtp_port || '587')}" placeholder="587" /></div>
        </div>
        <div class="field-row">
          <div class="field"><label>Username</label><input id="msg-smtp-user" value="${escapeHtml(STATE.business.smtp_username || '')}" /></div>
          <div class="field"><label>Password</label><input id="msg-smtp-pass" type="password" value="${STATE.business.smtp_password ? '••••••••' : ''}" /></div>
        </div>
        <div style="display:flex;gap:8px;margin-top:12px;">
          <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
            <input type="checkbox" id="msg-email-enabled" ${STATE.business.email_enabled ? 'checked' : ''} /> Enable email delivery
          </label>
        </div>
      </div>
      <button class="btn btn-primary" id="save-messaging-btn">Save Messaging Settings</button>
    </div>

    <!-- Document Templates -->
    <div class="card">
      <div class="card-title">📄 Document Templates</div>
      <p class="help-text">Customize the look of printed/emailed documents. Each template type can have its own colors and layout.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
        <button class="chip active" data-tpl-tab="receipt">🧾 Receipt</button>
        <button class="chip" data-tpl-tab="quotation">📄 Quotation</button>
        <button class="chip" data-tpl-tab="invoice">📋 Invoice</button>
        <button class="chip" data-tpl-tab="statement">📊 Statement</button>
        <button class="chip" data-tpl-tab="order">🛒 Order</button>
        <button class="chip" data-tpl-tab="delivery">🚚 Delivery Note</button>
      </div>
      <div id="tpl-body">
        <div class="field-row">
          <div class="field"><label>Primary Color <span class="text-muted" style="font-size:11px;cursor:pointer" id="tpl-use-brand">(use brand ↻)</span></label><input type="color" id="tpl-primary" value="${STATE.business.tpl_primary_color || STATE.business.theme_color || STATE.business.receipt_color || '#0f6b4a'}" style="height:44px;" /></div>
          <div class="field"><label>Font Size</label>
            <select id="tpl-fontsize">
              <option value="11" ${(STATE.business.tpl_font_size || '13') === '11' ? 'selected' : ''}>Small (11px)</option>
              <option value="13" ${(STATE.business.tpl_font_size || '13') === '13' ? 'selected' : ''}>Normal (13px)</option>
              <option value="15" ${(STATE.business.tpl_font_size || '13') === '15' ? 'selected' : ''}>Large (15px)</option>
            </select>
          </div>
        </div>
        <div class="field-row">
          <div class="field"><label>Invoice Title</label><input id="tpl-title" value="${escapeHtml(STATE.business.tpl_invoice_title || 'TAX INVOICE')}" /></div>
          <div class="field"><label>Footer Text</label><input id="tpl-footer" value="${escapeHtml(STATE.business.tpl_footer_text || 'Thank you for your business!')}" /></div>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin:12px 0;">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-logo" ${STATE.business.tpl_show_logo !== false ? 'checked' : ''} /> Show Logo</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-name" ${STATE.business.tpl_show_name !== false ? 'checked' : ''} /> Business Name</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-tin" ${STATE.business.tpl_show_tin !== false ? 'checked' : ''} /> TIN</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-addr" ${STATE.business.tpl_show_addr !== false ? 'checked' : ''} /> Address</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-phone" ${STATE.business.tpl_show_phone !== false ? 'checked' : ''} /> Phone</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-email" ${STATE.business.tpl_show_email ? 'checked' : ''} /> Email</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-date" ${STATE.business.tpl_show_date !== false ? 'checked' : ''} /> Date</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-inv" ${STATE.business.tpl_show_inv !== false ? 'checked' : ''} /> Invoice #</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-server" ${STATE.business.tpl_show_server !== false ? 'checked' : ''} /> Served by</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-tax" ${STATE.business.tpl_show_tax !== false ? 'checked' : ''} /> Tax Breakdown</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-disc" ${STATE.business.tpl_show_disc !== false ? 'checked' : ''} /> Discount</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="tpl-show-footer" ${STATE.business.tpl_show_footer !== false ? 'checked' : ''} /> Footer</label>
        </div>
        <button class="btn btn-primary" id="save-tpl-btn">Save Template</button>
      </div>
    </div>

    <!-- Warehouses / Stores -->
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">
        <span>🏪 Warehouses & Stores</span>
        <button class="btn btn-primary btn-sm" id="add-branch-btn">+ Add Store</button>
      </div>
      <p class="help-text">Manage your stores, warehouses, and branch locations.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Branch</th><th>Address</th><th>Contact</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody id="branches-tbody">
            ${(STATE.branches || []).map(b => `
              <tr>
                <td>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <div style="width:32px;height:32px;border-radius:8px;background:var(--brand-light);display:flex;align-items:center;justify-content:center;font-size:16px;">${b.is_main ? '🏠' : '🏪'}</div>
                    <div><b style="font-size:13px;">${escapeHtml(b.name)}</b>${b.is_main ? ' <span class="badge badge-blue" style="font-size:10px;">Main</span>' : ''}<br><span style="font-size:11px;color:var(--text-muted);">ID: ${escapeHtml(b.id?.slice(0,8) || '—')}</span></div>
                  </div>
                </td>
                <td style="font-size:12px;">${escapeHtml(b.address || '—')}</td>
                <td style="font-size:12px;">${escapeHtml(b.phone || b.contact || '—')}</td>
                <td>${b.is_active !== false ? '<span class="badge badge-green">active</span>' : '<span class="badge badge-gray">inactive</span>'}</td>
                <td>
                  <div style="display:flex;gap:4px;">
                    <button class="btn btn-secondary btn-sm" data-edit-branch="${b.id}" title="Edit">✏️</button>
                    ${!b.is_main ? `<button class="btn btn-secondary btn-sm" data-delete-branch="${b.id}" title="Delete" style="color:var(--danger);">🗑️</button>` : ''}
                  </div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  $('save-profile-btn').addEventListener('click', async () => {
    const newCurrency = $('st-base-currency')?.value || STATE.business.base_currency;
    const { error } = await supabase.from('businesses').update({
      name: $('st-name').value.trim(), tin: $('st-tin').value.trim() || null,
      phone: $('st-phone').value.trim() || null, address: $('st-address').value.trim() || null,
      base_currency: newCurrency,
    }).eq('id', STATE.business.id);
    if (error) { toast('Save failed: ' + error.message, 'error'); return; }
    Object.assign(STATE.business, {
      name: $('st-name').value.trim(), tin: $('st-tin').value.trim(),
      phone: $('st-phone').value.trim(), address: $('st-address').value.trim(),
      base_currency: newCurrency,
    });
    STATE.displayCurrency = newCurrency;
    $('topbar-business-name').textContent = STATE.business.name;
    toast('Profile saved', 'success');
  });

  $('save-biz-model-btn').addEventListener('click', async () => {
    const typeChanged = $('st-biz-type').value !== bizFlags().type;
    const updates = {
      business_type: $('st-biz-type').value,
      enable_batch_tracking: $('st-f-batches').checked,
      enable_expiry_tracking: $('st-f-expiry').checked,
      enable_production: $('st-f-production').checked,
      enable_wholesale_pricing: $('st-f-wholesale').checked,
      is_service_business: $('st-f-service').checked,
    };
    const { error } = await supabase.from('businesses').update(updates).eq('id', STATE.business.id);
    if (error) { toast('Save failed: ' + error.message, 'error'); return; }
    Object.assign(STATE.business, updates);
    applyBusinessModelNav();
    if (typeChanged) {
      await seedDefaultsForType(STATE.business.id, updates.business_type, STATE.branch?.id || null);
      toast('Business model saved — sidebar and defaults updated', 'success');
    } else {
      toast('Business model saved', 'success');
    }
  });

  $('save-efris-btn').addEventListener('click', async () => {
    const { error } = await supabase.from('businesses').update({
      efris_device_no: $('st-device').value.trim() || null, efris_mode: $('st-efris-mode').value,
    }).eq('id', STATE.business.id);
    if (error) { toast('Save failed: ' + error.message, 'error'); return; }
    STATE.business.efris_device_no = $('st-device').value.trim();
    STATE.business.efris_mode = $('st-efris-mode').value;
    toast('EFRIS settings saved', 'success');
  });

  $('save-efris-key-btn').addEventListener('click', async () => {
    if (!hasRole('admin')) { toast('Only admins can change EFRIS provider settings', 'error'); return; }
    const provider = $('efris-provider').value;
    const apiKey = $('efris-api-key').value.trim();
    const liveEnabled = $('efris-live-enabled').checked;

    if (liveEnabled && provider !== 'direct_s2s' && !apiKey) { toast('Paste your EFRIS provider API key before enabling live mode', 'error'); return; }
    if (liveEnabled && provider === 'direct_s2s') {
      const { data: hasCreds } = await supabase.from('efris_credentials').select('id').eq('business_id', STATE.business.id).eq('status', 'active').limit(1);
      if (!hasCreds?.length) { toast('Generate RSA keys in the Direct URA S2S section below first', 'error'); return; }
    }

    if (apiKey && provider !== 'direct_s2s') {
      const { error: credErr } = await supabase.from('efris_provider_credentials')
        .upsert({ business_id: STATE.business.id, provider, api_key: apiKey, is_active: true, updated_at: new Date().toISOString() }, { onConflict: 'business_id' });
      if (credErr) { toast('Failed to save API key: ' + credErr.message, 'error'); return; }
    }

    const { error } = await supabase.from('businesses').update({ efris_provider: provider, efris_live_enabled: liveEnabled }).eq('id', STATE.business.id);
    if (error) { toast('Failed: ' + error.message, 'error'); return; }

    STATE.business.efris_provider = provider;
    STATE.business.efris_live_enabled = liveEnabled;
    $('efris-api-key').value = '';
    toast('EFRIS provider settings saved', 'success');
  });

  // Show/hide API key field based on provider selection
  $('efris-provider')?.addEventListener('change', () => {
    const keyField = $('efris-api-key-field');
    if (keyField) keyField.style.display = $('efris-provider').value === 'direct_s2s' ? 'none' : '';
  });
  // Hide on initial load if already direct_s2s
  if ($('efris-provider')?.value === 'direct_s2s' && $('efris-api-key-field')) {
    $('efris-api-key-field').style.display = 'none';
  }


  // ── End-of-day digest & payment reminders (v31) ──
  const REM_DEFAULT_TPL = "Hello {{name}}, your outstanding balance at {{business_name}} is {{amount}}. Please settle it when convenient. Thank you!";
  const updateReminderPreview = () => {
    const min = parseFloat($("rem-min")?.value) || 0;
    const count = (STATE.customers || []).filter(
      (c) => Number(c.balance || 0) >= min && !c.reminder_opt_out && String(c.phone || "").trim(),
    ).length;
    const el = $("rem-preview");
    if (el) el.textContent = `${count} customer(s) currently match the reminder rules.`;
  };
  ["rem-min", "rem-days", "rem-cooldown"].forEach((id) =>
    $(id)?.addEventListener("input", updateReminderPreview),
  );
  updateReminderPreview();

  $("save-reminders-btn")?.addEventListener("click", async () => {
    const updates = {
      eod_digest_enabled: $("eod-enabled")?.checked || false,
      payment_reminders_enabled: $("rem-enabled")?.checked || false,
      payment_reminders_channel: $("rem-channel")?.value || "sms",
      payment_reminders_min_balance: parseFloat($("rem-min")?.value) || 0,
      payment_reminders_days_overdue: parseInt($("rem-days")?.value || 0) || 0,
      payment_reminders_cooldown_days: parseInt($("rem-cooldown")?.value || 0) || 0,
      payment_reminder_template: $("rem-template")?.value.trim() || null,
    };
    if ((updates.eod_digest_enabled || updates.payment_reminders_enabled) && !STATE.business.daily_summary_phone) {
      toast("Set the summary phone number above first — the digest is sent there", "error");
      return;
    }
    const { error } = await supabase.from("businesses").update(updates).eq("id", STATE.business.id);
    if (error) { toast("Save failed: " + error.message, "error"); return; }
    Object.assign(STATE.business, updates);
    toast("Reminder settings saved", "success");
  });

  $("test-digest-btn")?.addEventListener("click", async () => {
    const btn = $("test-digest-btn");
    btn.disabled = true;
    btn.textContent = "Sending…";
    try {
      const { data, error } = await supabase.functions.invoke("payment-reminders", { body: { mode: "test" } });
      if (error) throw new Error(error.message || String(error));
      const send = data?.send || {};
      if (send.success) {
        toast(`Test digest sent (${send.provider || send.providerStatus || "ok"}). ${data?.reminderPreview?.count ?? 0} customer reminder(s) would go out.`, "success", 6000);
      } else {
        toast("Digest built, but sending failed: " + (send.note || "no provider configured"), "error", 7000);
      }
    } catch (e) {
      toast("Test failed: " + (e.message || e) + " (is the payment-reminders function deployed?)", "error", 7000);
    } finally {
      btn.disabled = false;
      btn.textContent = "📤 Send Test Digest Now";
    }
  });

  $('save-summary-btn').addEventListener('click', async () => {
    const enabled = $('summary-enabled').checked;
    const phone = $('summary-phone').value.trim();
    const channel = $('summary-channel').value;
    if (enabled && !phone) { toast('Enter a phone number to enable the daily summary', 'error'); return; }

    const { error } = await supabase.from('businesses').update({
      daily_summary_enabled: enabled, daily_summary_phone: phone || null, daily_summary_channel: channel,
    }).eq('id', STATE.business.id);
    if (error) { toast('Save failed: ' + error.message, 'error'); return; }

    Object.assign(STATE.business, { daily_summary_enabled: enabled, daily_summary_phone: phone, daily_summary_channel: channel });
    toast('Notification settings saved', 'success');
  });

  // ── EFRIS Direct S2S Credentials ──
  loadEfrisS2sCredentials($('efris-s2s-content'));

  qsa('[data-save-rate]').forEach((btn) => btn.addEventListener('click', async () => {
    const code = btn.dataset.saveRate;
    const input = qsa(`[data-rate-input="${code}"]`)[0];
    const rate = parseFloat(input.value);
    if (!rate || rate <= 0) { toast('Enter a valid rate', 'error'); return; }
    const { error } = await supabase.from('exchange_rates').insert({ currency_code: code, rate_to_base: rate, source: 'manual', created_by: STATE.appUser.id });
    if (error) { toast('Failed: ' + error.message, 'error'); return; }
    STATE.rates[code] = rate;
    toast(`${code} rate updated`, 'success');
  }));

  $('add-currency-btn').addEventListener('click', async () => {
    const code = $('nc-code').value.trim().toUpperCase();
    const name = $('nc-name').value.trim();
    const symbol = $('nc-symbol').value.trim();
    const rate = parseFloat($('nc-rate').value);
    if (!code || code.length !== 3 || !name || !symbol || !rate) { toast('Fill in all currency fields correctly', 'error'); return; }

    const { error: curErr } = await supabase.from('currencies').insert({ code, name, symbol, is_active: true, is_base: false });
    if (curErr) { toast('Failed: ' + curErr.message, 'error'); return; }
    await supabase.from('exchange_rates').insert({ currency_code: code, rate_to_base: rate, source: 'manual', created_by: STATE.appUser.id });

    const { data: currencies } = await supabase.from('currencies').select('*').eq('is_active', true);
    STATE.currencies = currencies || [];
    STATE.rates[code] = rate;
    toast('Currency added', 'success');
    renderSettings(root);
  });

  qsa('[data-role-user]').forEach((sel) => sel.addEventListener('change', async () => {
    if (!hasRole('admin')) { toast('Only admins can change roles', 'error'); return; }
    const { error } = await supabase.functions.invoke('manage-user', {
      body: { action: 'update_user', user_id: sel.dataset.roleUser, role: sel.value },
    });
    if (error) { toast('Failed: ' + error.message, 'error'); return; }
    toast('Role updated', 'success');
  }));

  qsa('[data-toggle-user]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!hasRole('admin')) { toast('Only admins can activate/deactivate users', 'error'); return; }
    if (btn.dataset.toggleUser === STATE.appUser.id) { toast("You cannot deactivate your own account", "error"); return; }
    const row = (users || []).find((u) => u.id === btn.dataset.toggleUser);
    const { error } = await supabase.functions.invoke('manage-user', {
      body: { action: 'update_user', user_id: row.id, is_active: !row.is_active },
    });
    if (error) { toast('Failed: ' + error.message, 'error'); return; }
    toast('Updated', 'success');
    renderSettings(root);
  }));

  qsa('[data-edit-user]').forEach((btn) => btn.addEventListener('click', () => {
    const u = (users || []).find((x) => x.id === btn.dataset.editUser);
    if (!u) return;
    openEditUserModal(u, root);
  }));

  qsa('[data-share-user]').forEach((btn) => btn.addEventListener('click', () => {
    const u = (users || []).find((x) => x.id === btn.dataset.shareUser);
    if (!u) return;
    const info = `Name: ${u.full_name}\nPhone: ${u.phone || "—"}\nEmail: ${u.email || "—"}\nRole: ${u.role}\nStatus: ${u.is_active ? "Active" : "Inactive"}`;
    navigator.clipboard?.writeText(info).then(() => toast("User info copied to clipboard", "success"));
  }));

  $('tm-add-user')?.addEventListener('click', () => {
    openModal(`
      <div class="modal-title-row"><h3>➕ Add Team Member</h3></div>
      <p class="help-text">This creates an auth account and links them to your business.</p>
      <div class="field"><label>Full Name *</label><input id="tm-name" placeholder="John Doe" /></div>
      <div class="field-row">
        <div class="field"><label>Email *</label><input id="tm-email" type="email" placeholder="john@example.com" /></div>
        <div class="field"><label>Phone</label><input id="tm-phone" type="tel" placeholder="+2567xxxxxxxx" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Role</label>
          <select id="tm-role">${['admin', 'manager', 'cashier', 'inventory_clerk', 'accountant'].map((r) => `<option value="${r}">${r.replace('_', ' ')}</option>`).join('')}</select>
        </div>
        <div class="field"><label>Password *</label><input id="tm-pw" type="password" minlength="8" placeholder="Min 8 characters" /></div>
      </div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" id="tm-save">Create User</button>
      </div>
    `, { onMount: () => {
      $('tm-save').addEventListener('click', async () => {
        const name = $('tm-name').value.trim();
        const email = $('tm-email').value.trim();
        const phone = $('tm-phone').value.trim();
        const role = $('tm-role').value;
        const pw = $('tm-pw').value;
        if (!name || !email || pw.length < 8) { toast("Name, email, and password (8+ chars) required", "error"); return; }
        toast("Creating user…", "default");
        const { data, error } = await supabase.functions.invoke('manage-user', {
          body: { action: 'create_user', email, password: pw, full_name: name, phone: phone || null, role },
        });
        if (error || !data?.success) { toast("Error: " + (data?.error || error?.message), "error"); return; }
        toast("User created", "success");
        closeModal();
        renderSettings(root);
      });
    }});
  });

  // Theme: preset swatches
  qsa(".theme-color-swatch").forEach((sw) => {
    sw.addEventListener("click", () => {
      qsa(".theme-color-swatch").forEach((s) => { s.classList.remove("active"); s.textContent = ""; });
      sw.classList.add("active");
      sw.textContent = "\u2713";
      $("th-custom-color").value = sw.dataset.color;
      applyPreview(sw.dataset.color);
    });
  });

  // Theme: custom color picker
  $("th-custom-color").addEventListener("input", () => {
    const col = $("th-custom-color").value;
    qsa(".theme-color-swatch").forEach((s) => { s.classList.remove("active"); s.textContent = ""; });
    applyPreview(col);
  });

  // Theme: font size
  $("th-font-size").addEventListener("change", () => {
    document.documentElement.style.fontSize = $("th-font-size").value;
  });

  // Logo upload
  const logoFileInput = $("logo-file-input");
  const logoSaveBtn = $("logo-save-btn");
  const logoProgress = $("logo-progress");
  const logoPreview = $("logo-preview");
  const logoRemoveBtn = $("logo-remove-btn");

  logoFileInput?.addEventListener("change", () => {
    const file = logoFileInput.files[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (e) => { logoPreview.src = e.target.result; };
      reader.readAsDataURL(file);
    }
  });

  logoSaveBtn?.addEventListener("click", async () => {
    const file = logoFileInput.files[0];
    if (!file) { toast("Select an image file first", "error"); return; }
    if (file.size > 2 * 1024 * 1024) { toast("File too large. Max 2MB", "error"); return; }
    logoProgress.style.display = "block";
    logoProgress.textContent = "Uploading…";
    const ext = file.name.split(".").pop().toLowerCase();
    const fileName = `logo-${STATE.business.id}.${ext}`;

    async function tryUpload() {
      const { error: uploadErr } = await supabase.storage
        .from("logos")
        .upload(fileName, file, { upsert: true, contentType: file.type });
      if (uploadErr) throw uploadErr;
      const { data: urlData } = supabase.storage.from("logos").getPublicUrl(fileName);
      const logoUrl = urlData.publicUrl;
      const { error: updateErr } = await supabase.from("businesses").update({ logo_url: logoUrl }).eq("id", STATE.business.id);
      if (updateErr) throw updateErr;
      return logoUrl;
    }

    try {
      const logoUrl = await tryUpload();
      STATE.business.logo_url = logoUrl;
      logoProgress.textContent = "Logo uploaded!";
      setTimeout(() => { logoProgress.style.display = "none"; }, 2000);
      logoRemoveBtn.style.display = "";
      toast("Logo updated successfully", "success");
      document.querySelector(".brand-row img")?.setAttribute("src", logoUrl);
    } catch (e) {
      logoProgress.style.display = "none";
      const msg = e.message || String(e);
      if (msg.includes("Bucket not found") || msg.includes("bucket")) {
        toast("Run 20260101110000_v8c.sql in Supabase SQL Editor to create storage buckets, then try again.", "error", 6000);
      } else {
        toast("Upload failed: " + msg, "error", 5000);
      }
    }
  });

  logoRemoveBtn?.addEventListener("click", async () => {
    if (!confirm("Remove business logo?")) return;
    const { error } = await supabase.from("businesses").update({ logo_url: null }).eq("id", STATE.business.id);
    if (error) { toast("Failed: " + error.message, "error"); return; }
    STATE.business.logo_url = null;
    logoPreview.src = "./uganda-pos-icon.svg";
    logoRemoveBtn.style.display = "none";
    logoFileInput.value = "";
    document.querySelector(".brand-row img")?.setAttribute("src", "./uganda-pos-icon.svg");
    toast("Logo removed", "success");
  });

  // Theme: save
  $("save-theme-btn").addEventListener("click", async () => {
    const color = $("th-custom-color").value;
    const fontSize = $("th-font-size").value;
    const { error } = await supabase.from("businesses").update({ theme_color: color, theme_font_size: fontSize }).eq("id", STATE.business.id);
    if (error) {
      // Columns may not exist yet — fallback to localStorage
      localStorage.setItem("ugpos_theme_color", color);
      localStorage.setItem("ugpos_theme_font_size", fontSize);
      STATE.business.theme_color = color;
      STATE.business.theme_font_size = fontSize;
      applyTheme();
      toast("Theme saved locally. Run v8.sql to add DB columns.", "success", 4000);
      return;
    }
    STATE.business.theme_color = color;
    STATE.business.theme_font_size = fontSize;
    applyTheme();
    toast("Theme saved", "success");
  });

  // Roles & Permissions
  qsa("[data-edit-role]").forEach(btn => btn.addEventListener("click", () => {
    const role = btn.dataset.editRole;
    const roleLabels = { admin: 'Administrator', manager: 'Manager', cashier: 'Cashier', inventory_clerk: 'Inventory Clerk', accountant: 'Accountant' };
    const allPerms = ['pos', 'sales', 'products', 'inventory', 'customers', 'suppliers', 'purchases', 'reports', 'accounting', 'efris', 'quotations', 'orders', 'hrm', 'settings', 'admin'];
    openModal(`
      <div class="modal-title-row"><h3>🔐 Edit Role — ${roleLabels[role] || role}</h3></div>
      <div class="field"><label>Role Name</label><input id="er-label" value="${roleLabels[role] || role}" /></div>
      <div style="margin:12px 0;"><b style="font-size:13px;">Permissions</b></div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;">
        ${allPerms.map(p => `
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;padding:8px;background:var(--surface-2);border-radius:var(--radius-xs);cursor:pointer;">
            <input type="checkbox" class="perm-check" value="${p}" ${role === 'admin' || (STATE.rolePermissions?.[role] || []).includes(p) ? 'checked' : ''} ${role === 'admin' ? 'disabled' : ''} />
            ${p}
          </label>
        `).join('')}
      </div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" id="er-save">Save Role</button>
      </div>
    `, { onMount: () => {
      $('er-save').addEventListener('click', async () => {
        if (role === 'admin') { closeModal(); return; }
        const perms = qsa('.perm-check').filter((c) => c.checked).map((c) => c.value);
        if (!STATE.business?.id) { toast("No business context — permissions cannot be saved", "error"); return; }
        const { error } = await supabase.from('role_permissions').upsert({
          business_id: STATE.business.id,
          role,
          permissions: JSON.stringify(perms),
        }, { onConflict: 'business_id,role' });
        if (error) { toast("Save failed: " + error.message, "error"); return; }
        await refreshRolePermissions();
        toast("Role permissions saved — they apply from the next refresh", "success");
        closeModal();
        renderSettings(root);
      });
    }});
  }));

  // Add Role
  $('add-role-btn')?.addEventListener('click', () => {
    openModal(`
      <div class="modal-title-row"><h3>➕ Add Custom Role</h3></div>
      <div class="field"><label>Role Key (no spaces)</label><input id="ar-key" placeholder="e.g. supervisor" /></div>
      <div class="field"><label>Display Label</label><input id="ar-label" placeholder="e.g. Supervisor" /></div>
      <div class="field"><label>Description</label><input id="ar-desc" placeholder="What this role can do" /></div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" id="ar-save">Create Role</button>
      </div>
    `, { onMount: () => {
      $('ar-save').addEventListener('click', async () => {
        const key = $('ar-key').value.trim().toLowerCase().replace(/\s+/g, '_');
        const label = $('ar-label').value.trim();
        if (!key || !label) { toast("Key and label are required", "error"); return; }
        await supabase.from('platform_settings').upsert({ key: `role_${key}`, value: JSON.stringify({ label, description: $('ar-desc').value.trim() }) }, { onConflict: 'key' });
        toast("Role created", "success");
        closeModal();
        renderSettings(root);
      });
    }});
  });

  // Messaging: save
  $('save-messaging-btn')?.addEventListener('click', async () => {
    const updates = {
      email_from_name: $('msg-from-name').value.trim() || null,
      email_from: $('msg-from-email').value.trim() || null,
      email_signature: $('msg-email-sig').value.trim() || null,
      whatsapp_number: $('msg-whatsapp').value.trim() || null,
      whatsapp_provider: $('msg-whatsapp-provider').value || null,
      whatsapp_enabled: $('msg-whatsapp-enabled').checked,
      email_enabled: $('msg-email-enabled').checked,
      smtp_host: $('msg-smtp-host').value.trim() || null,
      smtp_port: $('msg-smtp-port').value.trim() || null,
      smtp_username: $('msg-smtp-user').value.trim() || null,
    };
    // Don't overwrite password with placeholder
    const smtpPass = $('msg-smtp-pass').value;
    if (smtpPass && !smtpPass.includes('••••')) updates.smtp_password = smtpPass;
    const whatsappKey = $('msg-whatsapp-key').value;
    if (whatsappKey && !whatsappKey.includes('••••')) updates.whatsapp_api_key = whatsappKey;

    const { error } = await supabase.from('businesses').update(updates).eq('id', STATE.business.id);
    if (error) { toast('Save failed: ' + error.message, 'error'); return; }
    Object.assign(STATE.business, updates);
    toast('Messaging settings saved', 'success');
  });

  // Templates: tab switching
  qsa('[data-tpl-tab]').forEach(chip => chip.addEventListener('click', () => {
    qsa('[data-tpl-tab]').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    toast(`Editing ${chip.textContent.trim()} template`, 'default', 2000);
  }));

  // "Use Brand Color" link
  $('tpl-use-brand')?.addEventListener('click', () => {
    const brandColor = STATE.business.theme_color || '#0f6b4a';
    $('tpl-primary').value = brandColor;
    $('tpl-primary').dispatchEvent(new Event('input', { bubbles: true }));
    toast('Brand color applied', 'success');
  });

  // Templates: save (persist to businesses table + localStorage for print)
  $('save-tpl-btn')?.addEventListener('click', async () => {
    const primaryColor = $('tpl-primary').value;
    const fontSize = $('tpl-fontsize').value;
    const invoiceTitle = $('tpl-title').value.trim() || 'TAX INVOICE';
    const footerText = $('tpl-footer').value.trim() || 'Thank you for your business!';
    const updates = {
      tpl_primary_color: primaryColor,
      tpl_font_size: fontSize,
      tpl_invoice_title: invoiceTitle,
      tpl_footer_text: footerText,
      tpl_show_logo: $('tpl-show-logo').checked,
      tpl_show_name: $('tpl-show-name').checked,
      tpl_show_tin: $('tpl-show-tin').checked,
      tpl_show_addr: $('tpl-show-addr').checked,
      tpl_show_phone: $('tpl-show-phone').checked,
      tpl_show_email: $('tpl-show-email').checked,
      tpl_show_date: $('tpl-show-date').checked,
      tpl_show_inv: $('tpl-show-inv').checked,
      tpl_show_server: $('tpl-show-server').checked,
      tpl_show_tax: $('tpl-show-tax').checked,
      tpl_show_disc: $('tpl-show-disc').checked,
      tpl_show_footer: $('tpl-show-footer').checked,
      receipt_color: primaryColor,
    };

    // Always write to the print system's localStorage key first
    const docTemplate = {
      primaryColor,
      secondaryColor: '#333333',
      fontSize,
      invoiceTitle,
      footerText,
      showLogo: updates.tpl_show_logo,
      showBusinessName: updates.tpl_show_name,
      showAddress: updates.tpl_show_addr,
      showTin: updates.tpl_show_tin,
      showPhone: updates.tpl_show_phone,
      showEmail: updates.tpl_show_email,
      showDate: updates.tpl_show_date,
      showInvoiceNumber: updates.tpl_show_inv,
      showServerName: updates.tpl_show_server,
      showTaxBreakdown: updates.tpl_show_tax,
      showDiscount: updates.tpl_show_disc,
      showFooter: updates.tpl_show_footer,
      headerText: '',
      paperWidth: '80',
      logoUrl: STATE.business.logo_url || '',
    };
    localStorage.setItem('ugpos_doc_template', JSON.stringify(docTemplate));

    const { error } = await supabase.from('businesses').update(updates).eq('id', STATE.business.id);
    if (error) {
      localStorage.setItem('ugpos_receipt_template', JSON.stringify(updates));
      toast('Template saved to local storage (DB not available)', 'success', 3000);
    } else {
      Object.assign(STATE.business, updates);
      toast('Template saved', 'success');
    }
  });

  // Warehouses: add
  $('add-branch-btn')?.addEventListener('click', () => {
    openModal(`
      <div class="modal-title-row"><h3>🏪 Add Store / Warehouse</h3></div>
      <div class="field"><label>Branch Name *</label><input id="br-name" placeholder="e.g. Main Store, Warehouse 2" /></div>
      <div class="field-row">
        <div class="field"><label>Phone</label><input id="br-phone" placeholder="+2567xxxxxxxx" /></div>
        <div class="field"><label>Email</label><input id="br-email" type="email" placeholder="store@email.com" /></div>
      </div>
      <div class="field"><label>Address</label><input id="br-address" placeholder="Street, area, city" /></div>
      <div class="field-row">
        <div class="field"><label>Location / Landmark</label><input id="br-location" placeholder="Nearby landmark" /></div>
        <div class="field"><label>Contact Person</label><input id="br-contact" placeholder="Manager name" /></div>
      </div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" id="br-save">Create Branch</button>
      </div>
    `, { onMount: () => {
      $('br-save').addEventListener('click', async () => {
        const name = $('br-name').value.trim();
        if (!name) { toast("Branch name is required", "error"); return; }
        const { data, error } = await supabase.rpc('create_branch', {
          p_business_id: STATE.business.id,
          p_name: name,
          p_phone: $('br-phone').value.trim() || null,
          p_email: $('br-email').value.trim() || null,
          p_address: $('br-address').value.trim() || null,
          p_location: $('br-location').value.trim() || null,
          p_contact_person: $('br-contact').value.trim() || null,
        });
        if (error) { toast('Failed: ' + error.message, 'error'); return; }
        toast('Branch created', 'success');
        closeModal();
        // Reload branches
        const { data: branches } = await supabase.from('branches').select('*').eq('business_id', STATE.business.id);
        STATE.branches = branches || [];
        renderSettings(root);
      });
    }});
  });

  // Warehouses: edit
  qsa('[data-edit-branch]').forEach(btn => btn.addEventListener("click", () => {
    const b = STATE.branches.find(x => x.id === btn.dataset.editBranch);
    if (!b) return;
    openModal(`
      <div class="modal-title-row"><h3>✏️ Edit Branch — ${escapeHtml(b.name)}</h3></div>
      <div class="field"><label>Branch Name</label><input id="eb-name" value="${escapeHtml(b.name)}" /></div>
      <div class="field-row">
        <div class="field"><label>Phone</label><input id="eb-phone" value="${escapeHtml(b.phone || '')}" /></div>
        <div class="field"><label>Email</label><input id="eb-email" value="${escapeHtml(b.email || '')}" /></div>
      </div>
      <div class="field"><label>Address</label><input id="eb-address" value="${escapeHtml(b.address || '')}" /></div>
      <div class="field-row">
        <div class="field"><label>Location</label><input id="eb-location" value="${escapeHtml(b.location || '')}" /></div>
        <div class="field"><label>Contact Person</label><input id="eb-contact" value="${escapeHtml(b.contact_person || '')}" /></div>
      </div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" id="eb-save">Save Changes</button>
      </div>
    `, { onMount: () => {
      $('eb-save').addEventListener('click', async () => {
        const name = $('eb-name').value.trim();
        if (!name) { toast("Name is required", "error"); return; }
        const { data, error } = await supabase.rpc('update_branch', {
          p_branch_id: b.id,
          p_name: name,
          p_phone: $('eb-phone').value.trim() || null,
          p_email: $('eb-email').value.trim() || null,
          p_address: $('eb-address').value.trim() || null,
          p_location: $('eb-location').value.trim() || null,
          p_contact_person: $('eb-contact').value.trim() || null,
        });
        if (error) { toast('Failed: ' + error.message, 'error'); return; }
        toast('Branch updated', 'success');
        closeModal();
        const { data: branches } = await supabase.from('branches').select('*').eq('business_id', STATE.business.id);
        STATE.branches = branches || [];
        renderSettings(root);
      });
    }});
  }));

  // Warehouses: delete
  qsa('[data-delete-branch]').forEach(btn => btn.addEventListener("click", async () => {
    if (!confirm("Delete this branch? This cannot be undone.")) return;
    const { error } = await supabase.rpc('delete_branch', { p_branch_id: btn.dataset.deleteBranch });
    if (error) { toast('Delete failed: ' + error.message, 'error'); return; }
    toast('Branch deleted', 'success');
    const { data: branches } = await supabase.from('branches').select('*').eq('business_id', STATE.business.id);
    STATE.branches = branches || [];
    renderSettings(root);
  }));

  // ── EFRIS Direct S2S credential loader ──
  async function loadEfrisS2sCredentials(el) {
    if (!el) return;
    try {
      const { data, error } = await supabase.functions.invoke('efris-setup', {
        body: { action: 'list' },
      });
      if (error) { el.innerHTML = `<div class="empty-state" style="padding:20px;">Error loading credentials: ${escapeHtml(error.message)}</div>`; return; }
      const creds = data?.credentials || [];

      el.innerHTML = `
        <div style="margin-bottom:14px;display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-primary btn-sm" id="s2s-create-btn">+ Generate RSA Keys & Create Credential</button>
          <button class="btn btn-secondary btn-sm" id="s2s-import-btn">📥 Import Key Pair (KeyStore Explorer)</button>
        </div>
        ${creds.length ? `
        <div class="table-wrap">
          <table>
            <thead><tr><th>TIN</th><th>Device No.</th><th>Mode</th><th>Status</th><th>Last Used</th><th></th></tr></thead>
            <tbody>
              ${creds.map(c => `
              <tr>
                <td><code>${escapeHtml(c.tin)}</code></td>
                <td>${escapeHtml(c.device_number || '—')}</td>
                <td><span class="badge ${c.efris_mode === 'live' ? 'badge-green' : 'badge-yellow'}">${c.efris_mode}</span></td>
                <td><span class="badge ${c.status === 'active' ? 'badge-green' : c.status === 'pending' ? 'badge-yellow' : 'badge-red'}">${c.status}</span></td>
                <td style="font-size:12px;">${c.last_used_at ? new Date(c.last_used_at).toLocaleDateString() : 'Never'}</td>
                <td>
                  <button class="btn ${c.status === 'active' ? 'btn-ghost' : 'btn-primary'} btn-sm" data-s2s-validate="${c.id}">${c.status === 'active' ? 'Test Connection' : 'Validate & Activate'}</button>
                  <button class="btn btn-secondary btn-sm" data-s2s-edit="${c.id}" data-tin="${c.tin || ''}" data-device="${c.device_number || ''}" data-brn="${c.brn || ''}" data-mode="${c.efris_mode || 'sandbox'}">Edit</button>
                  <button class="btn btn-ghost btn-sm" data-s2s-delete="${c.id}">Delete</button>
                </td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <p class="help-text" style="margin-top:8px;">RSA 2048-bit keys are generated server-side. The private key never leaves the edge function.</p>
        <p style="margin-top:6px;">
          <button class="btn btn-ghost btn-sm" id="s2s-reencrypt-btn">Re-encrypt stored keys (AES-256-GCM at rest)</button>
          <button class="btn btn-ghost btn-sm" id="s2s-connector-key-btn">Connector API key</button>
        </p>
        ` : '<div class="empty-state" style="padding:16px;">No direct URA credentials yet. Click the button above to get started.</div>'}
      `;

      // Create credential
      el.querySelector('#s2s-create-btn')?.addEventListener('click', async () => {
        const tin = STATE.business.tin || prompt('Enter your URA TIN (10 digits):');
        if (!tin?.trim()) { toast('TIN is required', 'error'); return; }
        toast('Generating RSA key pair…', 'default');
        const { data: result, error } = await supabase.functions.invoke('efris-setup', {
          body: { action: 'create', tin: tin.trim(), efris_mode: 'sandbox' },
        });
        if (error) { toast('Error: ' + error.message, 'error'); return; }
        toast('Credential created! Register your device with URA next.', 'success', 5000);
        loadEfrisS2sCredentials(el);
      });

      // Import key pair generated in KeyStore Explorer (per URA guide Appendix 5)
      el.querySelector('#s2s-import-btn')?.addEventListener('click', () => {
        openModal(`
          <div class="modal-title-row"><h3>📥 Import RSA Key Pair</h3></div>
          <p class="help-text" style="margin-bottom:12px;">
            Generated these in <b>KeyStore Explorer</b> (URA guide, Appendix 5)? Paste them here.
            The private key is stored server-side and never leaves the edge function.
          </p>
          <div class="field-row">
            <div class="field">
              <label>TIN</label>
              <input id="imp-tin" value="${escapeHtml(STATE.business.tin || '')}" placeholder="10-digit URA TIN" />
            </div>
            <div class="field">
              <label>Device No. <span style="font-weight:400;">(optional)</span></label>
              <input id="imp-device" placeholder="Assigned by URA after registration" />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label>Mode</label>
              <select id="imp-mode">
                <option value="sandbox">Sandbox (test)</option>
                <option value="live">Live (real URA)</option>
              </select>
            </div>
            <div class="field"></div>
          </div>
          <div class="field">
            <label>Private Key PEM (KSE: Export → Key Pair → PKCS #8)</label>
            <textarea id="imp-priv" rows="6" spellcheck="false" placeholder="-----BEGIN PRIVATE KEY-----&#10;...&#10;-----END PRIVATE KEY-----"></textarea>
          </div>
          <div class="field">
            <label>Private Key Password <span style="font-weight:400;">(only if you set one in KeyStore Explorer)</span></label>
            <input id="imp-priv-pass" type="password" placeholder="Leave empty if no password was used" />
          </div>
          <div class="field">
            <label>Public Key PEM <span style="font-weight:400;">(KSE: Export → Public Key)</span> <b>or</b> Certificate PEM</label>
            <textarea id="imp-pub" rows="5" spellcheck="false" placeholder="-----BEGIN PUBLIC KEY----- / -----BEGIN CERTIFICATE-----&#10;...&#10;-----END ...-----"></textarea>
          </div>
          <div class="flex gap" style="margin-top:14px;">
            <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
            <button class="btn btn-primary btn-block" id="imp-save">Import & Create Credential</button>
          </div>
          <p id="imp-error" class="help-text" style="color:var(--danger);display:none;margin-top:10px"></p>
        `, { onMount: () => {
          const saveBtn = $('imp-save');
          const errEl = $('imp-error');
          saveBtn.addEventListener('click', async () => {
            errEl.style.display = 'none';
            const tin = $('imp-tin').value.trim();
            const priv = $('imp-priv').value.trim();
            const pub = $('imp-pub').value.trim();
            if (!tin) { errEl.textContent = 'TIN is required'; errEl.style.display = 'block'; return; }
            if (!priv) { errEl.textContent = 'Private key PEM is required'; errEl.style.display = 'block'; return; }
            if (!pub) { errEl.textContent = 'Public key or certificate PEM is required'; errEl.style.display = 'block'; return; }

            saveBtn.disabled = true;
            saveBtn.textContent = 'Importing…';
            const { data, error } = await supabase.functions.invoke('efris-setup', {
              body: {
                action: 'import',
                tin,
                device_number: $('imp-device').value.trim() || null,
                efris_mode: $('imp-mode').value,
                private_key_pem: priv,
                private_key_password: $('imp-priv-pass').value || undefined,
                public_key_pem: pub,
              },
            });
            saveBtn.disabled = false;
            saveBtn.textContent = 'Import & Create Credential';
            if (error) {
              let msg = error.message || "Unknown error";
              try {
                // supabase-js v2 puts the raw Response in error.context; read its body.
                if (error.context && typeof error.context.text === "function") {
                  const text = await error.context.text();
                  if (text && text.trim()) {
                    try {
                      const parsed = JSON.parse(text);
                      msg = parsed?.error || parsed?.message || text;
                    } catch { msg = text; }
                  }
                } else if (typeof error.context === "string" && error.context.trim()) {
                  try {
                    const parsed = JSON.parse(error.context);
                    msg = parsed?.error || parsed?.message || error.context;
                  } catch { msg = error.context; }
                } else if (error.context?.error) {
                  msg = error.context.error;
                }
              } catch { /* fall back to generic message */ }
              errEl.textContent = msg;
              errEl.style.display = 'block';
              return;
            }
            closeModal();
            toast(data?.message || 'Key pair imported', 'success', 5000);
            loadEfrisS2sCredentials(el);
          });
        }});
      });

      // Validate & Activate (runs T104 get AES key; on success marks credential active)
      el.querySelectorAll('[data-s2s-validate]').forEach(btn => btn.addEventListener('click', async () => {
        const id = btn.dataset.s2sValidate;
        btn.disabled = true;
        btn.textContent = 'Testing connection…';
        try {
          const { data, error } = await supabase.functions.invoke('efris-s2s', {
            body: { action: 'get_aes_key', credential_id: id },
          });
          if (error || !data?.aes_key_fetched) {
            let msg = error?.message || (data?.error) || 'T104 validation failed';
            try {
              if (error?.context && typeof error.context.text === "function") {
                const text = await error.context.text();
                if (text && text.trim()) {
                  try { msg = JSON.parse(text)?.error || msg; } catch { msg = text; }
                }
              } else if (typeof error?.context === "string" && error.context.trim()) {
                try { msg = JSON.parse(error.context)?.error || msg; } catch { msg = error.context; }
              }
            } catch { /* keep default msg */ }
            toast('Validation failed: ' + msg, 'error', 6000);
            return;
          }
          // Connection works — activate the credential
          const { error: actErr } = await supabase.functions.invoke('efris-setup', {
            body: { action: 'update', credential_id: id, status: 'active' },
          });
          if (actErr) { toast('Connected but could not activate: ' + actErr.message, 'error', 6000); return; }
          toast(`Connected to URA (${data.key_length}). Credential activated!`, 'success', 5000);
        } catch (e) {
          toast('Validation failed: ' + (e?.message || e), 'error', 6000);
        } finally {
          btn.disabled = false;
          btn.textContent = 'Test Connection';
          loadEfrisS2sCredentials(el);
        }
      }));

      // Edit credential (TIN, device number, BRN, mode)
      el.querySelectorAll('[data-s2s-edit]').forEach(btn => btn.addEventListener('click', () => {
        const id = btn.dataset.s2sEdit;
        const curTin = btn.dataset.tin || '';
        const curDevice = btn.dataset.device || '';
        const curBrn = btn.dataset.brn || '';
        const curMode = btn.dataset.mode || 'sandbox';
        openModal(`
          <div class="modal-title-row"><h3>✏️ Edit URA Credential</h3></div>
          <p class="help-text" style="margin-bottom:12px;">
            Use the <b>test TIN / device number</b> URA assigned you for the sandbox. Your real production
            TIN is only valid in <b>live</b> mode.
          </p>
          <div class="field-row">
            <div class="field">
              <label>TIN</label>
              <input id="ed-tin" value="${escapeHtml(curTin)}" placeholder="10-digit URA TIN" />
            </div>
            <div class="field">
              <label>Device No.</label>
              <input id="ed-device" value="${escapeHtml(curDevice)}" placeholder="Assigned by URA" />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label>BRN <span style="font-weight:400;">(optional)</span></label>
              <input id="ed-brn" value="${escapeHtml(curBrn)}" placeholder="Business Registration Number" />
            </div>
            <div class="field">
              <label>Mode</label>
              <select id="ed-mode">
                <option value="sandbox" ${curMode === 'sandbox' ? 'selected' : ''}>Sandbox (test)</option>
                <option value="live" ${curMode === 'live' ? 'selected' : ''}>Live (real URA)</option>
              </select>
            </div>
          </div>
          <div class="flex gap" style="margin-top:14px;">
            <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
            <button class="btn btn-primary btn-block" id="ed-save">Save</button>
          </div>
        `, { onMount: () => {
          $('ed-save').addEventListener('click', async () => {
            const { error } = await supabase.functions.invoke('efris-setup', {
              body: {
                action: 'update', credential_id: id,
                tin: $('ed-tin').value.trim() || null,
                device_number: $('ed-device').value.trim() || null,
                brn: $('ed-brn').value.trim() || null,
                efris_mode: $('ed-mode').value,
              },
            });
            if (error) { toast('Error: ' + error.message, 'error'); return; }
            closeModal();
            toast('Credential updated. Re-run Validate & Activate.', 'success', 5000);
            loadEfrisS2sCredentials(el);
          });
        }});
      }));

      // Delete
      el.querySelectorAll('[data-s2s-delete]').forEach(btn => btn.addEventListener('click', async () => {
        if (!confirm('Delete this credential and all cached keys?')) return;
        const { error } = await supabase.functions.invoke('efris-setup', {
          body: { action: 'delete', credential_id: btn.dataset.s2sDelete },
        });
        if (error) { toast('Error: ' + error.message, 'error'); return; }
        toast('Credential deleted', 'success');
        loadEfrisS2sCredentials(el);
      }));

      // Manage the long-lived connector API key (for the SunSystems/ERP bridge)
      el.querySelector('#s2s-connector-key-btn')?.addEventListener('click', async () => {
        const { data, error } = await supabase.functions.invoke('efris-setup', { body: { action: 'list_client_keys' } });
        if (error) { toast('Error: ' + error.message, 'error'); return; }
        const rows = (data?.keys || []).map(k => `
          <tr>
            <td><code>${escapeHtml(k.label || 'EFRIS connector')}</code></td>
            <td><span class="badge ${k.active ? 'badge-green' : 'badge-red'}">${k.active ? 'Active' : 'Revoked'}</span></td>
            <td style="font-size:12px;">${k.last_used_at ? new Date(k.last_used_at).toLocaleString() : 'Never'}</td>
            <td>${k.active ? `<button class="btn btn-ghost btn-sm" data-revoke-key="${k.id}">Revoke</button>` : ''}</td>
          </tr>`).join('');
        openModal(`
          <div class="modal-title-row"><h3>🔑 Connector API Key</h3></div>
          <p class="help-text" style="margin-bottom:12px;">
            Use this key as <code>EFRIS_SANDBOX_KEY</code> in the SunSystems connector and point it at
            <code>.../functions/v1/efris-s2s</code> for live invoicing. Keys are stored hashed and shown only once.
          </p>
          <div style="margin-bottom:12px;">
            <button class="btn btn-primary btn-sm" id="ck-generate">Generate new key</button>
            <span id="ck-newkey" style="margin-left:8px;"></span>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Label</th><th>Status</th><th>Last used</th><th></th></tr></thead>
              <tbody>${rows || '<tr><td colspan="4">No connector keys yet.</td></tr>'}</tbody>
            </table>
          </div>
        `, { onMount: () => {
          $('ck-generate').addEventListener('click', async () => {
            const { data, error } = await supabase.functions.invoke('efris-setup', { body: { action: 'create_client_key', label: 'SunSystems connector' } });
            if (error) { toast('Error: ' + error.message, 'error'); return; }
            const box = $('ck-newkey');
            box.innerHTML = `<code style="user-select:all;">${escapeHtml(data.api_key)}</code> <button class="btn btn-secondary btn-sm" id="ck-copy">Copy</button>`;
            $('ck-copy').addEventListener('click', async () => {
              try { await navigator.clipboard.writeText(data.api_key); toast('Key copied', 'success'); }
              catch { toast('Copy failed — select the key manually', 'error'); }
            });
            toast('Key generated — copy it now, it is shown only once.', 'success', 6000);
          });
          document.querySelectorAll('[data-revoke-key]').forEach(b => b.addEventListener('click', async () => {
            if (!confirm('Revoke this connector key?')) return;
            const { error } = await supabase.functions.invoke('efris-setup', { body: { action: 'revoke_client_key', key_id: b.dataset.revokeKey } });
            if (error) { toast('Error: ' + error.message, 'error'); return; }
            toast('Key revoked', 'success');
            closeModal();
          }));
        }});
      });

      // Re-encrypt legacy plaintext private keys at rest (AES-256-GCM)
      el.querySelector('#s2s-reencrypt-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        const old = btn.textContent;
        btn.textContent = 'Re-encrypting…';
        try {
          const { data, error } = await supabase.functions.invoke('efris-setup', {
            body: { action: 'reencrypt_keys' },
          });
          if (error) {
            let msg = error.message || 'Re-encryption failed';
            try {
              if (error.context && typeof error.context.text === "function") {
                const text = await error.context.text();
                if (text && text.trim()) { try { msg = JSON.parse(text)?.error || msg; } catch { msg = text; } }
              }
            } catch { /* keep default msg */ }
            toast('Re-encryption failed: ' + msg, 'error', 6000);
            return;
          }
          toast(`Re-encrypted ${data?.reencrypted ?? 0} key(s); ${data?.alreadyEncrypted ?? 0} already encrypted.`, 'success', 5000);
        } catch (e) {
          toast('Re-encryption failed: ' + (e?.message || e), 'error', 6000);
        } finally {
          btn.disabled = false;
          btn.textContent = old;
        }
      });
    } catch (e) {
      el.innerHTML = `<div class="empty-state" style="padding:20px;">S2S integration requires the edge functions to be deployed. See README.</div>`;
    }
  }

  function applyPreview(color) {
    const root = document.documentElement;
    root.style.setProperty("--brand", color);
    root.style.setProperty("--brand-dark", shadeLocal(color, -20));
    root.style.setProperty("--brand-darker", shadeLocal(color, -35));
    root.style.setProperty("--brand-light", color + "18");
    root.style.setProperty("--brand-lighter", color + "0a");
    root.style.setProperty("--brand-glow", color + "1e");
  }
  function shadeLocal(col, pct) {
    const hex = col.replace("#", "");
    const num = parseInt(hex, 16);
    const r = Math.max(0, Math.min(255, ((num >> 16) & 0xff) + pct));
    const g = Math.max(0, Math.min(255, ((num >> 8) & 0xff) + pct));
    const b = Math.max(0, Math.min(255, (num & 0xff) + pct));
    return "#" + ((r << 16) | (g << 8) | b).toString(16).padStart(6, "0");
  }

  function openEditUserModal(u, root) {
    openModal(`
      <div class="modal-title-row"><h3>✏️ Edit User — ${escapeHtml(u.full_name)}</h3></div>
      <div class="field"><label>Full Name</label><input id="eu-name" value="${escapeHtml(u.full_name)}" /></div>
      <div class="field-row">
        <div class="field"><label>Phone</label><input id="eu-phone" value="${escapeHtml(u.phone || "")}" /></div>
        <div class="field"><label>Email</label><input id="eu-email" type="email" value="${escapeHtml(u.email || "")}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Role</label>
          <select id="eu-role">${['admin', 'manager', 'cashier', 'inventory_clerk', 'accountant'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r.replace('_', ' ')}</option>`).join('')}</select>
        </div>
        <div class="field"><label>Status</label>
          <select id="eu-active"><option value="true" ${u.is_active ? 'selected' : ''}>Active</option><option value="false" ${!u.is_active ? 'selected' : ''}>Inactive</option></select>
        </div>
      </div>
      <div style="margin-top:16px;border-top:1px dashed var(--border);padding-top:14px;">
        <div style="font-weight:600;font-size:13px;margin-bottom:8px;">🔑 Reset Password</div>
        <p class="help-text" style="margin-bottom:8px;">Leave blank to keep current password.</p>
        <div class="field"><label>New Password</label><input id="eu-pw" type="password" minlength="8" placeholder="Min 8 characters" /></div>
      </div>
      <div class="flex gap" style="margin-top:14px;">
        <button class="btn btn-secondary btn-block" data-close-modal>Cancel</button>
        <button class="btn btn-primary btn-block" id="eu-save">Save Changes</button>
      </div>
    `, { onMount: () => {
      $('eu-save').addEventListener('click', async () => {
        const name = $('eu-name').value.trim();
        const phone = $('eu-phone').value.trim();
        const newEmail = $('eu-email').value.trim();
        const role = $('eu-role').value;
        const isActive = $('eu-active').value === 'true';
        const newPw = $('eu-pw').value;
        if (!name) { toast("Name is required", "error"); return; }
        if (newPw && newPw.length < 8) { toast("Password must be at least 8 characters", "error"); return; }

        // Update via edge function (bypasses RLS)
        toast("Saving…", "default");
        const { error } = await supabase.functions.invoke('manage-user', {
          body: { action: 'update_user', user_id: u.id, full_name: name, phone: phone || null, role, is_active: isActive },
        });
        if (error) { toast("Failed: " + error.message, "error"); return; }

        // Update email via edge function (requires service role)
        if (newEmail && newEmail !== (u.email || "")) {
          const { error: emailErr } = await supabase.functions.invoke('manage-user', {
            body: { action: 'update_email', user_id: u.id, email: newEmail },
          });
          if (emailErr) { toast("Email update failed: " + emailErr.message, "error"); return; }
        }

        // Reset password via edge function (requires service role)
        if (newPw) {
          toast("Resetting password…", "default");
          const { error: pwErr } = await supabase.functions.invoke('manage-user', {
            body: { action: 'reset_password', user_id: u.id, password: newPw },
          });
          if (pwErr) { toast("Password reset failed: " + pwErr.message, "error"); return; }
        }

        toast("User updated", "success");
        closeModal();
        renderSettings(root);
      });
    }});
  }

  // ── Active Sessions loader (tenant-scoped via RLS on get_active_sessions) ──
  async function loadActiveSessions() {
    const body = $('st-sessions-body');
    if (!body) return;
    body.innerHTML = `<tr><td colspan="8"><div class="empty-state">Loading sessions…</div></td></tr>`;
    try {
      const { data, error } = await supabase.rpc('get_active_sessions');
      if (error) throw error;
      const sessions = data || [];
      const now = new Date();
      const rows = sessions.map((s) => {
        const loggedIn = s.logged_in_at ? new Date(s.logged_in_at).toLocaleString() : '—';
        const lastSeen = s.last_seen_at ? new Date(s.last_seen_at).toLocaleString() : '—';
        const minsIdle = s.last_seen_at ? Math.round((now - new Date(s.last_seen_at)) / 60000) : 0;
        const isIdle = minsIdle > 5;
        const devLabel = s.device_type === 'mobile' ? '📱 Mobile' : s.device_type === 'tablet' ? '📲 Tablet' : '🖥️ Desktop';
        return `
          <tr>
            <td><b>${escapeHtml(s.user_name || 'Unknown')}</b></td>
            <td style="font-size:11px"><span class="badge badge-blue">${escapeHtml(s.user_role || '—')}</span></td>
            <td style="font-size:11px">${devLabel}</td>
            <td style="font-size:11px;font-family:monospace">${escapeHtml(s.ip_address || '—')}</td>
            <td style="font-size:11px;white-space:nowrap">${loggedIn}</td>
            <td style="font-size:11px;white-space:nowrap">${lastSeen}</td>
            <td><span class="badge ${isIdle ? 'badge-yellow' : 'badge-green'}" style="font-size:10px">${isIdle ? 'Idle ' + minsIdle + 'm' : 'Active'}</span></td>
            <td style="display:flex;gap:4px"><button class="btn btn-sm btn-danger" data-kill-session="${s.session_id}" title="Force logout">🚪</button></td>
          </tr>
        `;
      }).join('') || '<tr><td colspan="8"><div class="empty-state">No active sessions</div></td></tr>';
      body.innerHTML = rows;

      qsa('[data-kill-session]', body).forEach((btn) => {
        btn.addEventListener('click', async () => {
          const sessionId = btn.dataset.killSession;
          if (!confirm('Force logout this session? The user will be signed out on their device.')) return;
          try {
            const { error } = await supabase.rpc('end_user_session', { p_session_id: sessionId });
            if (error) throw error;
            toast('Session ended', 'success');
            loadActiveSessions();
          } catch (e) {
            toast('Failed: ' + e.message, 'error');
          }
        });
      });
    } catch (e) {
      console.error('Active sessions error:', e);
      body.innerHTML = `<tr><td colspan="8"><div class="empty-state">Unable to load sessions — run 20260102000000_v11_sessions.sql in Supabase.</div></td></tr>`;
    }
  }

  $('st-sessions-refresh')?.addEventListener('click', () => loadActiveSessions());
  loadActiveSessions();
}
