// =====================================================================
// QWICKPOS — APP BOOTSTRAP (auth, router, shell wiring)
// =====================================================================
import {
  supabase,
  STATE,
  $,
  qsa,
  escapeHtml,
  toast,
  openModal,
  closeModal,
  fmtDate,
  fmtMoney,
  hasFeature,
  hasRole,
  roleCanAccessModule,
  lowStockProducts,
  loadNotifications,
  subscribeToNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  submitSaleToSupabase,
  offlineQueueCount,
  flushOfflineQueue,
  offlineEfrisQueueCount,
  flushOfflineEfrisQueue,
  loadBootstrapData,
  isSubscriptionActive,
  applyTheme,
  trackSession,
  heartbeatSession,
  endSession,
  detectDeviceType,
  registerPushSubscription,
  bizFlags,
  bizAllowsRoute,
  applyBusinessModelNav,
  installInputUX,
} from "./uganda-pos-core.js";
// View modules are lazy-loaded per route (see ROUTES below) — importing
// all 30+ views up-front made every device (incl. low-end Android)
// parse ~1.3MB of JS before first paint. Eager keepers: core (shell),
// i18n (topbar), signup (pre-auth), onboarding (create-business flow).
// POS also loads eagerly via core's re-exports (offline flush needs it).
import { BUSINESS_TYPES, seedDefaultsForType } from "./uganda-pos-view-onboarding.js";
import {
  getLang,
  setLang,
  getAvailableLanguages,
  translatePage,
  t,
} from "./uganda-pos-i18n.js";
import {
  initSignupScreen,
  finishPendingSignupIfAny,
} from "./uganda-pos-view-signup.js";

// ---------------------------------------------------------------------
// Service worker (offline app shell caching)
// ---------------------------------------------------------------------
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./uganda-pos-sw.js").catch(() => {});
  });
}

// Turns raw fetch/network errors (e.g. "Failed to fetch") into a message
// that tells the user what to do, instead of a cryptic browser string.
function friendlyAuthError(error) {
  const msg = (error && (error.message || String(error))) || "";
  const networky =
    /failed to fetch|fetch failed|networkerror|network request failed|load failed|network/i.test(msg) ||
    /err_internet|err_connection|timed? ?out|socket/i.test(msg) ||
    (!navigator.onLine && msg);
  if (networky) {
    return navigator.onLine
      ? "Cannot reach the server. This can be a weak connection, a VPN, firewall, or ad-blocker blocking qwikpos.org — check your network and try again."
      : "You appear to be offline. Reconnect to the internet and try again.";
  }
  return msg;
}

// ---------------------------------------------------------------------
// Routes — `feature` gates on the current plan (see uganda-pos-core.js
// hasFeature); routes with no `feature` just need an active subscription.
// ---------------------------------------------------------------------
// Lazy route loaders: each view module downloads/parses only on first
// visit (then the SW runtime cache keeps it for offline use). This keeps
// low-end devices from parsing ~1.3MB of rarely-used views at boot.
const lazyRoute = (path, fnName) => async (root) => {
  const mod = await import(path);
  return mod[fnName](root);
};

// Accountant role: back-office read/report access only (no selling,
// stock ops, HRM admin or platform screens). Enforced in nav wiring
// AND navigateTo; database RLS remains the real security boundary.
const ACCOUNTANT_ROUTES = new Set([
  "dashboard", "reports", "accounting", "bi", "customers", "suppliers",
  "sales", "efris", "quotations", "orders", "audit", "invoices",
  "notifications", "notifications_center", "profile", "billing",
]);

// Route -> permission-module key (Settings role_permissions, v29).
// Routes not listed here are always reachable (dashboard, profile...).
const ROUTE_MODULE = {
  pos: "pos", sales: "sales", invoices: "sales", products: "products",
  inventory: "inventory", customers: "customers", suppliers: "suppliers",
  purchases: "purchases", reports: "reports", bi: "reports",
  accounting: "accounting", efris: "efris", quotations: "quotations",
  orders: "orders", deliveries: "orders", hrm: "hrm", settings: "settings",
  admin: "admin", "sandbox-admin": "admin",
};

const ROUTES = {
  dashboard: { title: "Dashboard", render: lazyRoute("./uganda-pos-view-dashboard.js", "renderDashboard") },
  pos: { title: "Sell (POS)", render: lazyRoute("./uganda-pos-view-pos.js", "renderPOS") },
  quotations: { title: "Quotations", render: lazyRoute("./uganda-pos-view-quotations.js", "renderQuotations") },
  products: { title: "Products", render: lazyRoute("./uganda-pos-view-products.js", "renderProductsModule") },
  inventory: { title: "Inventory", render: lazyRoute("./uganda-pos-view-inventory.js", "renderInventory") },
  sales: { title: "Sales", render: lazyRoute("./uganda-pos-view-sales.js", "renderSalesModule") },
  invoices: { title: "Invoices", render: lazyRoute("./uganda-pos-view-invoices.js", "renderInvoices") },
  purchases: { title: "Purchases", render: lazyRoute("./uganda-pos-view-purchases.js", "renderPurchasesModule") },
  customers: { title: "Customers", render: lazyRoute("./uganda-pos-view-customers.js", "renderCustomers") },
  suppliers: { title: "Suppliers", render: lazyRoute("./uganda-pos-view-suppliers.js", "renderSuppliers") },
  efris: { title: "EFRIS", render: lazyRoute("./uganda-pos-view-efris.js", "renderEfris"), feature: "efris" },
  reports: {
    title: "Reports",
    render: lazyRoute("./uganda-pos-view-reports.js", "renderReports"),
    feature: "reports_export",
  },
  accounting: {
    title: "Accounting",
    render: lazyRoute("./uganda-pos-view-accounting.js", "renderAccounting"),
    feature: "accounting",
  },
  bi: { title: "Business Intelligence", render: lazyRoute("./uganda-pos-view-bi.js", "renderBI") },
  settings: { title: "Settings", render: lazyRoute("./uganda-pos-view-settings.js", "renderSettings") },
  chat: { title: "Team Chat", render: lazyRoute("./uganda-pos-view-chat.js", "renderChat") },
  notifications: { title: "Notifications", render: lazyRoute("./uganda-pos-view-notifications.js", "renderNotifications") },
  audit: { title: "Audit Logs", render: lazyRoute("./uganda-pos-view-audit.js", "renderAuditLogs") },
  notifications_center: {
    title: "Notifications Center",
    render: lazyRoute("./uganda-pos-view-notifications-center.js", "renderNotificationsCenter"),
  },
  leads: { title: "Lead Management", render: lazyRoute("./uganda-pos-view-leads.js", "renderLeads") },
  deliveries: { title: "Deliveries", render: lazyRoute("./uganda-pos-view-deliveries.js", "renderDeliveries") },
  hrm: { title: "HRM", render: lazyRoute("./uganda-pos-view-hrm.js", "renderHRM") },
  templates: { title: "Document Templates", render: lazyRoute("./uganda-pos-view-templates.js", "renderTemplateSettings") },
  backup: { title: "Backup & Restore", render: lazyRoute("./uganda-pos-view-backup.js", "renderBackupRestore") },
  coupons: { title: "Coupons & Gift Cards", render: lazyRoute("./uganda-pos-view-coupons.js", "renderCoupons") },
  orders: { title: "Orders", render: lazyRoute("./uganda-pos-view-orders.js", "renderOrders") },
  profile: { title: "My Profile", render: lazyRoute("./uganda-pos-view-profile.js", "renderProfile") },
  billing: {
    title: "Billing",
    render: async (root) => (await import("./uganda-pos-view-billing.js")).renderBilling(root, { paywall: false }),
  },
  "sandbox-docs": { title: "Sandbox API Docs", render: lazyRoute("./uganda-pos-view-sandbox-docs.js", "renderSandboxDocs") },
  "sandbox-admin": { title: "Sandbox API Admin", render: lazyRoute("./uganda-pos-view-sandbox-admin.js", "renderSandboxAdmin"), superadminOnly: true },
  admin: { title: "Platform Admin", render: lazyRoute("./uganda-pos-view-admin.js", "renderAdmin"), superadminOnly: true },
};

async function navigateTo(route) {
  if (!ROUTES[route])
    route = STATE.isSuperadmin && !STATE.business ? "admin" : "dashboard";

  // Superadmin without business: let them navigate freely (sections show empty states)

  // Everyone else needs an active trial/subscription for anything but Billing.
  if (!STATE.isSuperadmin && route !== "billing" && !isSubscriptionActive()) {
    route = "billing";
  }
  if (STATE.appUser?.role === "accountant" && !ACCOUNTANT_ROUTES.has(route)) {
    route = "dashboard";
  }
  const moduleKey = ROUTE_MODULE[route];
  if (moduleKey && !roleCanAccessModule(moduleKey)) {
    toast(`Your role does not have access to ${ROUTES[route].title}.`, "default", 3500);
    route = "dashboard";
  }

  // Business-model gates: services don't sell stock, etc.
  if (STATE.business && !bizAllowsRoute(route)) {
    toast(`${ROUTES[route].title} is not used for a ${bizFlags().type} business.`, "default", 3500);
    route = "dashboard";
  }

  // Feature-gated routes redirect to Billing with an upsell nudge.
  const def = ROUTES[route];
  if (def?.feature && !hasFeature(def.feature)) {
    toast(`Upgrade your plan to unlock ${def.title}.`, "default", 4000);
    route = "billing";
  }

  STATE.route = route;
  $("page-title").textContent = ROUTES[route].title;

  // Update nav link active states
  qsa(".nav-link").forEach((l) =>
    l.classList.toggle("active", l.dataset.route === route),
  );
  // Open parent module when a child route is active
  qsa(".nav-module").forEach((m) => {
    const hasActive = m.querySelector(".nav-link.active");
    m.classList.toggle("open", !!hasActive);
  });

  closeSidebarOnMobile();
  const root = $("view-root");
  root.innerHTML = `<div class="empty-state">Loading…</div>`;
  try {
    if (!STATE.business && route !== "admin" && route !== "billing" && route !== "profile") {
      const sectionName = ROUTES[route]?.title || route;
      root.innerHTML = `<div class="empty-state" style="padding:40px 24px;">
        <span class="big-icon" style="font-size:48px;display:block;margin-bottom:12px;">🏢</span>
        <h3 style="margin:0 0 6px;font-size:19px;font-weight:700;">${escapeHtml(sectionName)}</h3>
        <p style="color:var(--text-muted);max-width:400px;margin:0 auto 8px;line-height:1.5;">No business account linked yet.</p>
        <p style="color:var(--text-muted);max-width:400px;margin:0 auto 20px;line-height:1.5;font-size:13px;">Impersonate a tenant from the <b>Platform Admin</b>, or ensure your account is linked to a business.</p>
        <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;">
          <button class="btn btn-primary" onclick="document.querySelector('[data-route=&quot;admin&quot;]')?.click()">Platform Admin</button>
          <button class="btn btn-secondary" onclick="document.querySelector('[data-route=&quot;billing&quot;]')?.click()">Billing</button>
        </div>
        <div style="margin-top:28px;display:flex;flex-direction:column;gap:8px;max-width:500px;margin-left:auto;margin-right:auto;">
          <div class="skeleton" style="height:32px;width:100%;"></div>
          <div class="skeleton" style="height:80px;width:100%;"></div>
          <div class="skeleton" style="height:120px;width:100%;"></div>
        </div>
      </div>`;
      return;
    }
    if (route === "billing" && !STATE.isSuperadmin && !isSubscriptionActive()) {
      await (await import("./uganda-pos-view-billing.js")).renderBilling(root, { paywall: true });
    } else {
      await ROUTES[route].render(root);
    }
  } catch (e) {
    console.error("Render failed for", route, e);
    root.innerHTML = `<div class="empty-state" style="padding:60px 24px;">
      <span class="big-icon" style="font-size:48px;display:block;margin-bottom:12px;">⚠️</span>
      <h3 style="margin:0 0 8px;font-size:17px;font-weight:700;">Page Error</h3>
      <p style="color:var(--text-muted);max-width:380px;margin:0 auto;line-height:1.5;font-size:13px;">${escapeHtml(e.message || "Something went wrong")}. <b>Impersonate a tenant</b> from Platform Admin to access this section.</p>
      <button class="btn btn-primary" style="margin-top:16px;" onclick="document.querySelector('[data-route=&quot;admin&quot;]')?.click()">Go to Platform Admin</button>
    </div>`;
  }
  try {
    translatePage();
  } catch (e) {
    console.error("translatePage after render failed:", e);
  }
}

function closeSidebarOnMobile() {
  $("sidebar").classList.remove("open");
  $("sidebar-backdrop").classList.remove("show");
}

// ---------------------------------------------------------------------
// Shell wiring (sidebar, topbar, theme, logout)
// ---------------------------------------------------------------------
function wireShell() {
  // ── Nav children (data-route links) ──
  qsa(".nav-link[data-route]").forEach((link) => {
    const route = link.dataset.route;
    const roles = link.dataset.role;
    const isSuperadminLink = link.dataset.superadmin === "true";

    if (isSuperadminLink && !STATE.isSuperadmin) {
      link.style.display = "none";
      return;
    }
    if (roles && !hasRole(...roles.split(","))) {
      link.style.display = "none";
      return;
    }
    if (STATE.appUser?.role === "accountant" && route && !ACCOUNTANT_ROUTES.has(route)) {
      link.style.display = "none";
      return;
    }
    if (route && ROUTE_MODULE[route] && !roleCanAccessModule(ROUTE_MODULE[route])) {
      link.style.display = "none";
      return;
    }

    const def = ROUTES[route];
    if (def?.feature && !hasFeature(def.feature)) {
      link.classList.add("nav-link-locked");
      link.title = "Upgrade your plan to unlock this";
    }

    link.addEventListener("click", () => navigateTo(route));
  });

  // ── Business model: hide modules that don't apply ──
  applyBusinessModelNav();

  // ── Nav parent module toggles ──
  qsa(".nav-parent").forEach((parent) => {
    parent.addEventListener("click", () => {
      const module = parent.dataset.module;
      const modEl = parent.closest(".nav-module");
      if (modEl) modEl.classList.toggle("open");

      // Navigate to the module's primary route (same name as module)
      if (module && ROUTES[module]) navigateTo(module);
    });
  });

  $("menu-btn").addEventListener("click", () => {
    $("sidebar").classList.add("open");
    $("sidebar-backdrop").classList.add("show");
  });
  $("sidebar-backdrop").addEventListener("click", closeSidebarOnMobile);

  // Sidebar expand/collapse toggle (desktop) — defaults to expanded
  const savedExpanded = localStorage.getItem("ugpos_sidebar_expanded") !== "false";
  if (savedExpanded) document.body.classList.add("sidebar-expanded");

  $("sidebar-collapse-btn").addEventListener("click", () => {
    document.body.classList.toggle("sidebar-expanded");
    const isExpanded = document.body.classList.contains("sidebar-expanded");
    localStorage.setItem("ugpos_sidebar_expanded", isExpanded);
    $("sidebar-collapse-btn").textContent = isExpanded ? "◀" : "▶";
  });
  $("sidebar-collapse-btn").textContent = document.body.classList.contains("sidebar-expanded") ? "◀" : "▶";

  $("theme-toggle").addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.dataset.theme === "dark" ? "light" : "dark";
    html.dataset.theme = next;
    STATE.theme = next;
    localStorage.setItem("ugpos_theme", next);
    $("theme-toggle").textContent = next === "dark" ? "☀️" : "🌙";
    applyTheme();
  });
  document.documentElement.dataset.theme = STATE.theme;
  $("theme-toggle").textContent = STATE.theme === "dark" ? "☀️" : "🌙";

  $("logout-btn").addEventListener("click", async () => {
    await endSession();
    try {
      const { logAuditAction } = await import("./uganda-pos-view-audit.js");
      await logAuditAction({
        action: "logout",
        entityType: "session",
        entityName: STATE.appUser?.full_name || "User",
      });
    } catch (e) { console.error("logout audit:", e); }
    await supabase.auth.signOut();
    window.location.reload();
  });

  if (!STATE.business) return; // superadmin with no vendor business — nothing currency/business-scoped to wire

  const picker = $("currency-picker");
  const currencyOptions = hasFeature("multi_currency")
    ? STATE.currencies
    : STATE.currencies.filter((c) => c.code === STATE.business.base_currency);
  picker.classList.remove("hidden");
  picker.innerHTML = currencyOptions
    .map(
      (c) =>
        `<option value="${c.code}" ${c.code === STATE.displayCurrency ? "selected" : ""}>${c.code}</option>`,
    )
    .join("");
  picker.disabled = !hasFeature("multi_currency");
  picker.title = hasFeature("multi_currency")
    ? ""
    : "Upgrade to Growth or Pro for multi-currency";
  picker.addEventListener("change", (e) => {
    STATE.displayCurrency = e.target.value;
    navigateTo(STATE.route);
  });

  // Language picker
  const langPicker = $("lang-picker");
  if (langPicker) {
    langPicker.value = getLang();
    langPicker.addEventListener("change", (e) => {
      setLang(e.target.value);
      translatePage();
      toast("Language updated", "default", 2000);
    });
  }
}

function updateLogo() {
  const logoEl = $("topbar-logo");
  if (logoEl) {
    logoEl.src = STATE.business?.logo_url || "./uganda-pos-icon.svg";
  }
}

function populateUserChip() {
  const initials = (STATE.appUser.full_name || "U")
    .split(" ")
    .map((s) => s[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  $("user-avatar").textContent = initials;
  $("user-name").textContent = STATE.appUser.full_name;
  $("user-role").textContent = STATE.appUser.role.replace("_", " ");

  if (!STATE.business) {
    $("topbar-business-name").textContent = "Platform Admin";
    $("topbar-branch-name").textContent = "";
    return;
  }
  $("topbar-business-name").textContent = STATE.business.name;
  $("topbar-branch-name").textContent = STATE.branch?.name || "";

  const trialPill = $("trial-pill");
  trialPill.classList.remove("show", "offline-pill-danger");
  if (STATE.subscription?.status === "trialing" && isSubscriptionActive()) {
    trialPill.textContent = `🎁 Trial — ${trialDaysLeftSafe()} day(s) left`;
    trialPill.classList.add("show");
  } else if (STATE.subscription?.status === "active" && isSubscriptionActive()) {
    // Paid plan nearing period end: warn early with a path to Billing
    // (previously only trialing/inactive states showed the pill).
    const daysLeft = STATE.subscription.current_period_end
      ? Math.max(0, Math.ceil((new Date(STATE.subscription.current_period_end) - new Date()) / 864e5))
      : Infinity;
    if (daysLeft <= 3) {
      trialPill.textContent = `🔄 Subscription expires in ${daysLeft} day(s) — tap to renew`;
      trialPill.classList.add("show");
    }
  } else if (!isSubscriptionActive()) {
    trialPill.textContent = "⚠️ Subscription inactive";
    trialPill.classList.add("show", "offline-pill-danger");
  }
  trialPill.style.cursor = "pointer";
  trialPill.title = "Subscription & billing";
  trialPill.onclick = () => document.querySelector('[data-route="billing"]')?.click();
}

function trialDaysLeftSafe() {
  if (!STATE.subscription?.trial_ends_at) return 0;
  const diffMs = new Date(STATE.subscription.trial_ends_at) - new Date();
  return Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
}

function updateBadges() {
  if (!STATE.business) return;
  const low = lowStockProducts().length;
  const lowBadge = $("low-stock-badge");
  lowBadge.textContent = low;
  lowBadge.classList.toggle("hidden", low === 0);

  // Notification sidebar badge
  const notifBadge = $("notif-sidebar-badge");
  if (notifBadge) {
    notifBadge.textContent = STATE.unreadCount || 0;
    notifBadge.classList.toggle("hidden", !STATE.unreadCount);
  }

  supabase
    .from("efris_invoices")
    .select("id", { count: "exact", head: true })
    .eq("business_id", STATE.business.id)
    .in("status", ["pending", "queued"])
    .then(({ count }) => {
      const badge = $("efris-badge");
      badge.textContent = count || 0;
      badge.classList.toggle("hidden", !count);
    });
}

// ---------------------------------------------------------------------
// Online / offline handling
// ---------------------------------------------------------------------
function wireConnectivity() {
  const pill = $("offline-pill");
  const update = () => {
    const online = navigator.onLine;
    const hasOffline = offlineQueueCount() > 0 || offlineEfrisQueueCount() > 0;
    pill.classList.toggle("show", !online || hasOffline);
    if (online && hasOffline) {
      flushOfflineQueue(submitSaleToSupabase).then(() => {
        flushOfflineEfrisQueue().then(() => {
          pill.classList.toggle("show", offlineQueueCount() > 0 || offlineEfrisQueueCount() > 0);
        });
      });
    }
  };
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  update();
}

// ---------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------
async function wireNotifications() {
  if (!STATE.business) return;
  await loadNotifications();
  renderNotifBadge();

  const bell = $("notif-bell");
  const dropdown = $("notif-dropdown");
  const markAllBtn = $("notif-mark-all");

  bell.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.toggle("hidden");
    if (!dropdown.classList.contains("hidden")) renderNotifList();
  });

  document.addEventListener("click", (e) => {
    if (!$("notif-wrapper")?.contains(e.target)) {
      dropdown.classList.add("hidden");
    }
  });

  markAllBtn.addEventListener("click", async () => {
    await markAllNotificationsRead();
    renderNotifBadge();
    renderNotifList();
  });

  subscribeToNotifications((n) => {
    renderNotifBadge();
    renderSidebarNotifBadge();
    if (!$("notif-dropdown")?.classList.contains("hidden")) renderNotifList();
    toast(
      `${n.title}: ${n.body || ""}`,
      n.type === "error" ? "error" : "default",
      4000,
    );
  });
}

function renderNotifBadge() {
  const badge = $("notif-badge");
  if (!badge) return;
  badge.textContent = STATE.unreadCount;
  badge.classList.toggle("hidden", STATE.unreadCount === 0);
}

function renderSidebarNotifBadge() {
  const badge = $("notif-sidebar-badge");
  if (!badge) return;
  badge.textContent = STATE.unreadCount || 0;
  badge.classList.toggle("hidden", !STATE.unreadCount);
}

function renderNotifList() {
  const list = $("notif-list");
  if (!list) return;
  if (!STATE.notifications.length) {
    list.innerHTML = `<div class="empty-state" style="padding:24px">No notifications yet</div>`;
    return;
  }
  const iconMap = {
    sale: "🧾",
    stock: "📦",
    subscription: "💳",
    chat: "💬",
    error: "❌",
    warning: "⚠️",
    success: "✅",
    info: "ℹ️",
  };
  list.innerHTML = STATE.notifications
    .slice(0, 30)
    .map(
      (n) => `
    <div class="notif-item ${n.is_read ? "" : "unread"}" data-notif-id="${n.id}" data-route="${n.route || ""}">
      <div class="notif-icon">${iconMap[n.type] || "ℹ️"}</div>
      <div class="notif-body">
        <div class="notif-title">${escapeHtml(n.title)}</div>
        ${n.body ? `<div class="notif-text">${escapeHtml(n.body)}</div>` : ""}
        <div class="notif-time">${fmtDate(n.created_at)}</div>
      </div>
    </div>
  `,
    )
    .join("");

  list.querySelectorAll(".notif-item").forEach((el) => {
    el.addEventListener("click", async () => {
      const id = el.dataset.notifId;
      const route = el.dataset.route;
      await markNotificationRead(id);
      renderNotifBadge();
      el.classList.remove("unread");
      if (route) {
        $("notif-dropdown").classList.add("hidden");
        navigateTo(route);
      }
    });
  });
}

// ---------------------------------------------------------------------
// Impersonation
// ---------------------------------------------------------------------
function wireImpersonation() {
  const banner = $("impersonate-banner");
  const nameEl = $("impersonate-name");
  const stopBtn = $("impersonate-stop");

  if (window._impersonating && STATE._impersonate) {
    banner.classList.remove("hidden");
    nameEl.textContent = STATE._impersonate.targetUserId
      ? `${STATE.appUser.full_name} (${STATE.business?.name || ""})`
      : "";
  }

  stopBtn?.addEventListener("click", async () => {
    const imp = STATE._impersonate;
    if (!imp) return;

    // Restore original state
    STATE.appUser = imp.originalUser;
    STATE.business = imp.originalBusiness;
    STATE.branch = imp.originalBranch;
    STATE._impersonate = null;
    window._impersonating = false;

    // Reload full bootstrap data
    await loadBootstrapData();
    banner.classList.add("hidden");
    toast("Returned to Platform Admin", "success");
    navigateTo("admin");
  });
}

// ---------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------
function showLoginScreen() {
  $("login-screen").classList.remove("hidden");
  $("signup-screen").classList.add("hidden");
  $("reset-screen").classList.add("hidden");
  $("create-business-screen").classList.add("hidden");
  $("app-shell").classList.add("hidden");
}

function setLoginError(message) {
  const errEl = $("login-error");
  if (!errEl) return;
  errEl.textContent = message;
  errEl.style.display = "block";
}

function showSignupScreen() {
  $("signup-screen").classList.remove("hidden");
  $("login-screen").classList.add("hidden");
  $("reset-screen").classList.add("hidden");
  $("create-business-screen").classList.add("hidden");
  $("app-shell").classList.add("hidden");
}

function handleLandingHash() {
  const hash = window.location.hash;
  if (hash === "#signup") {
    showSignupScreen();
    window.history.replaceState(null, "", window.location.pathname);
  } else if (hash === "#login") {
    showLoginScreen();
    window.history.replaceState(null, "", window.location.pathname);
  }
}

function showCreateBusinessScreen() {
  $("login-screen").classList.add("hidden");
  $("signup-screen").classList.add("hidden");
  $("reset-screen").classList.add("hidden");
  $("create-business-screen").classList.remove("hidden");
  $("app-shell").classList.add("hidden");
}

// ---------------------------------------------------------------------
// Create Business (for users with auth but no app_users row)
// ---------------------------------------------------------------------
async function initCreateBusinessScreen() {
  const form = $("create-business-form");
  const btn = $("cb-submit");
  const errEl = $("cb-error");
  if (!form) return;

  // Populate business type selector
  const typeSelect = $("cb-type");
  const typeDesc = $("cb-type-desc");
  if (typeSelect) {
    typeSelect.innerHTML = BUSINESS_TYPES.map(t =>
      `<option value="${t.id}">${t.icon} ${t.label}</option>`
    ).join("");
    typeDesc.textContent = BUSINESS_TYPES[0].desc;
    typeSelect.addEventListener("change", () => {
      const t = BUSINESS_TYPES.find(t => t.id === typeSelect.value);
      if (t) typeDesc.textContent = t.desc;
    });
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errEl.style.display = "none";
    btn.disabled = true;
    btn.textContent = "Creating…";

    const businessName = $("cb-business-name").value.trim();
    const fullName = $("cb-full-name").value.trim();
    const phone = $("cb-phone").value.trim();
    const currency = $("cb-currency").value;
    const businessType = $("cb-type")?.value || "retail";

    if (!businessName || !fullName) {
      errEl.textContent = "Business name and your name are required.";
      errEl.style.display = "block";
      btn.disabled = false;
      btn.textContent = "Create Business & Start Trial";
      return;
    }

    try {
      const { data: plan } = await supabase
        .from("plans")
        .select("*")
        .eq("code", "starter")
        .eq("is_active", true)
        .single();

      if (!plan) throw new Error("Starter plan not found");

      // Create business
      const { data: business, error: bizErr } = await supabase
        .from("businesses")
        .insert({
          name: businessName,
          base_currency: currency,
          primary_phone: phone || null,
          business_type: businessType,
        })
        .select()
        .single();

      if (bizErr) throw bizErr;

      // Create default branch
      const { data: branch, error: branchErr } = await supabase
        .from("branches")
        .insert({ business_id: business.id, name: "Main Branch" })
        .select()
        .single();

      if (branchErr) throw branchErr;

      // Link current auth user to the business as admin
      const { error: userErr } = await supabase.from("app_users").insert({
        id: STATE.session.user.id,
        business_id: business.id,
        branch_id: branch.id,
        full_name: fullName,
        phone: phone || null,
        role: "admin",
        is_active: true,
      });

      if (userErr) throw userErr;

      // Create subscription (14-day trial)
      const trialEnds = new Date();
      trialEnds.setDate(trialEnds.getDate() + 14);
      const { error: subErr } = await supabase.from("subscriptions").insert({
        business_id: business.id,
        plan_id: plan.id,
        status: "trialing",
        trial_ends_at: trialEnds.toISOString(),
        current_period_end: trialEnds.toISOString(),
      });

      if (subErr) throw subErr;

      // Seed defaults for the chosen business type
      await seedDefaultsForType(business.id, businessType, branch.id);

      toast("Business created! Starting your 14-day trial…", "success", 4000);
      await boot();
    } catch (err) {
      console.error("Create business failed:", err);
      errEl.textContent = err.message || "Failed to create business";
      errEl.style.display = "block";
      btn.disabled = false;
      btn.textContent = "Create Business & Start Trial";
    }
  });
}

async function boot() {
  let ok = await loadBootstrapData();

  // Session exists but no app_users row yet — most likely this device just
  // confirmed its email after signing up. Finish creating the business now.
  if (!ok && STATE.session) {
    const result = await finishPendingSignupIfAny();
    if (result.ok && !result.skipped) {
      ok = await loadBootstrapData();
    } else if (result.skipped) {
      // No pending signup data (e.g., password reset user) — show create business screen
      showCreateBusinessScreen();
      return;
    }
  }

  if (!ok) {
    console.warn(
      "boot(): loadBootstrapData returned false — showing login screen. Session exists:",
      !!STATE.session,
    );
    showLoginScreen();
    handleLandingHash();
    return;
  }

  $("login-screen").classList.add("hidden");
  $("signup-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");
  try { applyTheme(); } catch (e) { console.error("applyTheme:", e); }
  try {
    installInputUX();
    wireShell();
  } catch (e) {
    console.error("wireShell failed:", e);
  }
  try {
    await registerPushSubscription();
  } catch (e) {
    console.warn("registerPushSubscription:", e.message);
  }
  try {
    translatePage();
  } catch (e) {
    console.error("translatePage failed:", e);
  }
  try {
    populateUserChip();
  } catch (e) {
    console.error("populateUserChip failed:", e);
  }
  try { updateLogo(); } catch (e) { console.error("updateLogo:", e); }
  try {
    updateBadges();
  } catch (e) {
    console.error("updateBadges failed:", e);
  }
  try {
    wireConnectivity();
  } catch (e) {
    console.error("wireConnectivity failed:", e);
  }
  try {
    await wireNotifications();
  } catch (e) {
    console.error("wireNotifications failed:", e);
  }
  try {
    wireImpersonation();
  } catch (e) {
    console.error("wireImpersonation failed:", e);
  }

  // Record this device/session as active for admin visibility
  try { await trackSession(); } catch (e) { console.error("trackSession:", e); }

  // Audit log the login
  try {
    const { logAuditAction } = await import("./uganda-pos-view-audit.js");
    await logAuditAction({
      action: "login",
      entityType: "session",
      entityName: STATE.appUser.full_name,
      metadata: { device: detectDeviceType?.() || "unknown" },
    });
  } catch (e) { console.error("login audit:", e); }

  // Heartbeat the session every 2 minutes while the tab is open
  let _hbTimer = null;
  const startHeartbeat = () => {
    if (_hbTimer) clearInterval(_hbTimer);
    _hbTimer = setInterval(() => {
      heartbeatSession().catch(() => {});
    }, 120000);
  };
  startHeartbeat();
  window.addEventListener("beforeunload", () => {
    if (_hbTimer) clearInterval(_hbTimer);
    endSession().catch(() => {});
  });

  if (STATE.isSuperadmin && !STATE.business) {
    navigateTo("admin");
  } else {
    navigateTo(isSubscriptionActive() ? "dashboard" : "billing");
  }
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("login-email").value.trim();
  const password = $("login-password").value;
  const btn = $("login-submit");
  const errEl = $("login-error");
  errEl.style.display = "none";
  btn.disabled = true;
  btn.textContent = "Signing in…";

  const { error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    btn.disabled = false;
    btn.textContent = "Sign In";
    errEl.textContent = friendlyAuthError(error);
    errEl.style.display = "block";
    return;
  }

  try {
    await boot();
  } catch (err) {
    console.error("Boot failed:", err);
    btn.disabled = false;
    btn.textContent = "Sign In";
    errEl.textContent =
      "Failed to load the application: " + (err.message || "Unknown error");
    errEl.style.display = "block";
  }

  // If boot() returned but we're still on the login screen, something
  // failed silently (e.g. no app_users row). Show a visible message.
  if (!$("login-screen").classList.contains("hidden")) {
    btn.disabled = false;
    btn.textContent = "Sign In";
    if (!errEl.textContent || errEl.textContent === "") {
      errEl.innerHTML =
        "Login succeeded but could not load your account.<br><br>" +
        "Possible fix: <b>Run schema SQL files</b> (v1–v8) in the Supabase SQL Editor to ensure all tables and RLS policies exist.<br><br>" +
        "If this is a new account, make sure <b>email confirmation is disabled</b> in Supabase Auth settings.";
      errEl.style.display = "block";
    }
  }
});

$("show-signup-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  $("login-screen").classList.add("hidden");
  $("signup-screen").classList.remove("hidden");
});
$("show-login-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  $("signup-screen").classList.add("hidden");
  $("login-screen").classList.remove("hidden");
});

// ---------------------------------------------------------------------
// Forgot / Reset Password
// ---------------------------------------------------------------------
$("show-forgot-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  $("login-screen").classList.add("hidden");
  $("reset-screen").classList.remove("hidden");
});

$("show-login-from-reset")?.addEventListener("click", (e) => {
  e.preventDefault();
  $("reset-screen").classList.add("hidden");
  $("login-screen").classList.remove("hidden");
});

$("reset-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("reset-email").value.trim();
  const btn = $("reset-submit");
  const errEl = $("reset-error");
  const successEl = $("reset-success");
  errEl.style.display = "none";
  successEl.style.display = "none";

  if (!email) {
    errEl.textContent = "Please enter your email address.";
    errEl.style.display = "block";
    return;
  }

  btn.disabled = true;
  btn.textContent = "Sending…";

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin + "/app.html",
  });

  btn.disabled = false;
  btn.textContent = "Send Reset Link";

  if (error) {
    errEl.textContent = friendlyAuthError(error);
    errEl.style.display = "block";
  } else {
    successEl.textContent = "Password reset link sent! Check your email inbox.";
    successEl.style.display = "block";
    $("reset-email").value = "";
  }
});

// ---------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------
// Handle Supabase password recovery redirect (hash contains access_token & type=recovery)
const hash = window.location.hash;
if (hash && hash.includes("error=")) {
  // Expired / invalid email link (e.g. otp_expired) — show a friendly message
  // on the login screen instead of silently dropping the hash.
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const errCode = params.get("error_code") || "";
  const errMsg = /otp_expired|expired/i.test(errCode)
    ? "This reset link has expired. Please start the password reset again to get a fresh link."
    : params.get("error_description") || "Email link is invalid or has expired. Please try again.";
  showLoginScreen();
  setLoginError(errMsg);
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
} else if (hash && hash.includes("type=recovery")) {
  // Supabase client processes the hash automatically.
  // Show a simple prompt for the new password.
  $("login-screen").classList.add("hidden");
  $("app-shell").classList.add("hidden");

  const resetCard = document.createElement("div");
  resetCard.className = "login-wrap";
  resetCard.innerHTML = `
    <div class="login-card">
      <div class="flag-strip"></div>
      <div class="login-logo">
        <img src="./uganda-pos-icon.svg" alt="Qwickpos" />
        <h1>Set New Password</h1>
        <p>Enter your new password below.</p>
      </div>
      <form id="recovery-form">
        <div class="field">
          <label for="recovery-password">New Password</label>
          <input id="recovery-password" type="password" required placeholder="At least 6 characters" minlength="6" />
        </div>
        <div class="field">
          <label for="recovery-password2">Confirm Password</label>
          <input id="recovery-password2" type="password" required placeholder="Repeat password" minlength="6" />
        </div>
        <button class="btn btn-primary btn-block" type="submit" id="recovery-submit">Set Password</button>
        <p id="recovery-error" class="help-text" style="color:var(--danger);display:none;margin-top:10px"></p>
        <p id="recovery-success" class="help-text" style="color:var(--success);display:none;margin-top:10px"></p>
      </form>
    </div>
  `;
  document.body.appendChild(resetCard);

  $("recovery-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pw = $("recovery-password").value;
    const pw2 = $("recovery-password2").value;
    const errEl = $("recovery-error");
    const successEl = $("recovery-success");
    errEl.style.display = "none";
    successEl.style.display = "none";

    if (pw.length < 6) {
      errEl.textContent = "Password must be at least 6 characters.";
      errEl.style.display = "block";
      return;
    }
    if (pw !== pw2) {
      errEl.textContent = "Passwords do not match.";
      errEl.style.display = "block";
      return;
    }

    $("recovery-submit").disabled = true;
    $("recovery-submit").textContent = "Saving…";

    const { error } = await supabase.auth.updateUser({ password: pw });

    if (error) {
      $("recovery-submit").disabled = false;
      $("recovery-submit").textContent = "Set Password";
      errEl.textContent = friendlyAuthError(error);
      errEl.style.display = "block";
    } else {
      successEl.textContent = "Password updated! Redirecting to login…";
      successEl.style.display = "block";
      window.history.replaceState(null, "", window.location.pathname);
      setTimeout(() => {
        resetCard.remove();
        showLoginScreen();
      }, 2000);
    }
  });
} else {
  const h = window.location.hash;
  if (h !== "#signup" && h !== "#login") {
    window.history.replaceState(null, "", window.location.pathname);
  }
}

initSignupScreen().catch((e) => console.error("initSignupScreen:", e));
initCreateBusinessScreen();
boot().catch((err) => {
  console.error("Auto-boot failed:", err);
  showLoginScreen();
});
setTimeout(() => {
  const splash = document.getElementById("splash-screen");
  if (splash) { splash.classList.add("fade-out"); setTimeout(() => splash.remove(), 600); }
}, 1000);

window.__qwickposReady && window.__qwickposReady();
window.navigateTo = navigateTo;
