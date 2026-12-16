// =====================================================================
// SUPABASE EDGE FUNCTION — payment-reminders
//
// Two scheduled automations, driven by pg_cron (or invoked in test mode
// by a logged-in user from Settings):
//
//   mode "eod"        End-of-day digest to the team, sent to the
//                     business's daily_summary_phone over
//                     daily_summary_channel (SMS or WhatsApp):
//                     today's sales, payment split, pending payments,
//                     top debtors, held drafts.
//   mode "reminders"  Payment reminders to customers with an outstanding
//                     balance (payment_reminders_channel, SMS/WhatsApp),
//                     throttled by payment_reminders_cooldown_days and
//                     logged in payment_reminders. Honours
//                     customers.reminder_opt_out, min balance and
//                     optional days-overdue threshold.
//
// DEPLOY:
//   supabase functions deploy payment-reminders --no-verify-jwt
//   supabase secrets set CRON_SECRET=some-long-random-string
//   (plus AT_USERNAME/AT_API_KEY for SMS and the WHATSAPP_* secrets,
//    same as daily-summary)
//
// SCHEDULE (one-time, after enabling pg_cron + pg_net under Database →
// Extensions and applying v32): store the URL + cron secret in Vault and
// call the scheduling function once:
//   select vault.create_secret('https://<ref>.supabase.co', 'qwickpos_project_url');
//   select vault.create_secret('<CRON_SECRET value>', 'qwickpos_cron_secret');
//   select schedule_payment_reminders();
// It (re)schedules both jobs idempotently:
//   qwickpos-eod-digest        Mon–Sat 18:00 EAT (15:00 UTC)
//   qwickpos-payment-reminders Mondays 09:00 EAT (06:00 UTC)
// No secret ever lives in SQL text, and re-running it after rotating the
// secret updates the jobs.
//
// CHUNKING: each invocation handles 100 businesses (?offset= in the body)
// and self-chains the next page, like daily-summary. Within a business,
// reminders go to up to 100 customers per run, ordered fairly (never
// reminded first, then longest ago), so a large debtor book is worked
// through over successive runs instead of the same top balances.
//
// WHATSAPP: same provider resolution as daily-summary (per-business
// Africa's Talking from Settings, else WHATSAPP_PROVIDER env =
// africastalking | twilio | meta). Business-initiated WhatsApp messages
// may require an approved template with Meta.
// =====================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const ALLOWED_ORIGINS = [
  Deno.env.get("APP_ORIGIN") || "",
  Deno.env.get("APP_ORIGIN_2") || "",
].filter(Boolean);

const corsHeaders = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGINS[0] || "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const AT_USERNAME = Deno.env.get("AT_USERNAME") ?? "";
const AT_API_KEY = Deno.env.get("AT_API_KEY") ?? "";
const WHATSAPP_PROVIDER = (Deno.env.get("WHATSAPP_PROVIDER") ?? "").toLowerCase();
const AT_WHATSAPP_NUMBER = Deno.env.get("AT_WHATSAPP_NUMBER") ?? "";
const TWILIO_ACCOUNT_SID = Deno.env.get("TWILIO_ACCOUNT_SID") ?? "";
const TWILIO_AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN") ?? "";
const TWILIO_WHATSAPP_FROM = Deno.env.get("TWILIO_WHATSAPP_FROM") ?? "";
const META_WHATSAPP_TOKEN = Deno.env.get("META_WHATSAPP_TOKEN") ?? "";
const META_PHONE_NUMBER_ID = Deno.env.get("META_PHONE_NUMBER_ID") ?? "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const BATCH_SIZE = 100;
const REMINDERS_PER_BUSINESS = 100;

const DEFAULT_TEMPLATE =
  "Hello {{name}}, your outstanding balance at {{business_name}} is {{amount}}. Please settle it when convenient. Thank you!";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const body: any = await req.json().catch(() => ({}));
  const isCron = !!CRON_SECRET && req.headers.get("x-cron-secret") === CRON_SECRET;

  try {
    if (isCron) {
      const mode = body.mode === "eod" || body.mode === "reminders" ? body.mode : "all";
      const offset = Number(body.offset) || 0;
      const results: any[] = [];
      let fetchedFullPage = false;

      if (mode === "eod" || mode === "all") {
        const r = await runEodPage(offset);
        results.push(...r.results);
        fetchedFullPage = fetchedFullPage || r.fetched === BATCH_SIZE;
      }
      if (mode === "reminders" || mode === "all") {
        const r = await runRemindersPage(offset);
        results.push(...r.results);
        fetchedFullPage = fetchedFullPage || r.fetched === BATCH_SIZE;
      }

      let nextOffset: number | null = null;
      if (fetchedFullPage) {
        nextOffset = offset + BATCH_SIZE;
        try {
          await fetch(`${SUPABASE_URL}/functions/v1/payment-reminders`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
              "x-cron-secret": CRON_SECRET,
            },
            body: JSON.stringify({ mode, offset: nextOffset }),
          });
        } catch (chainErr) {
          console.error("payment-reminders self-chain failed:", chainErr);
          nextOffset = null;
        }
      }

      return json({ success: true, mode, offset, nextOffset, results });
    }

    // ── Authenticated test mode (Settings → "Send Test Digest Now") ──
    const authHeader = req.headers.get("Authorization") || "";
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const {
      data: { user },
      error: authErr,
    } = await userClient.auth.getUser();
    if (authErr || !user) return json({ error: "Not authenticated" }, 401);

    const { data: caller } = await admin
      .from("app_users")
      .select("business_id, role, is_active")
      .eq("id", user.id)
      .single();
    if (!caller?.business_id) return json({ error: "No business linked to this account" }, 400);
    if (caller.is_active === false) return json({ error: "Account is inactive" }, 403);

    const { data: business } = await admin
      .from("businesses")
      .select("*")
      .eq("id", caller.business_id)
      .single();
    if (!business) return json({ error: "Business not found" }, 404);

    if (body.mode !== "test") return json({ error: "Unknown action" }, 400);

    const digest = await buildEodDigest(business);
    const message = digestMessage(business, digest);
    const channel = business.daily_summary_channel === "whatsapp" ? "whatsapp" : "sms";
    const send = business.daily_summary_phone
      ? channel === "whatsapp"
        ? await sendWhatsapp(business.daily_summary_phone, message, business)
        : await sendSms(business.daily_summary_phone, message)
      : { success: false, note: "No summary phone set in Settings → Notifications." };

    const recipients = await reminderRecipients(business);
    return json({
      success: true,
      digest,
      message,
      send,
      reminderPreview: {
        count: recipients.length,
        sample: recipients.slice(0, 5).map((c: any) => ({
          name: c.name,
          phone: c.phone,
          amount: Number(c.balance || 0),
          message: reminderMessage(business, c),
        })),
      },
    });
  } catch (err) {
    console.error(err);
    return json({ success: false, error: String(err) }, 500);
  }
});

/* ------------------------------------------------------------------ */
/* End-of-day digest                                                  */
/* ------------------------------------------------------------------ */

async function runEodPage(offset: number) {
  const { data: businesses, error } = await admin
    .from("businesses")
    .select("*")
    .eq("eod_digest_enabled", true)
    .order("id", { ascending: true })
    .range(offset, offset + BATCH_SIZE - 1);
  if (error) throw error;

  const results: any[] = [];
  for (const business of businesses || []) {
    if (!business.daily_summary_phone) continue;
    try {
      const digest = await buildEodDigest(business);
      const message = digestMessage(business, digest);
      const send =
        business.daily_summary_channel === "whatsapp"
          ? await sendWhatsapp(business.daily_summary_phone, message, business)
          : await sendSms(business.daily_summary_phone, message);
      results.push({ type: "eod", business: business.name, ...send });
    } catch (e: any) {
      results.push({ type: "eod", business: business.name, success: false, note: String(e?.message || e) });
    }
  }
  return { fetched: (businesses || []).length, results };
}

async function buildEodDigest(business: any) {
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const ccy = business.base_currency || "UGX";

  // Headline totals aggregate in Postgres (v23 RPC) so a busy day never
  // ships thousands of sale rows to this function.
  let total = 0;
  let txnCount = 0;
  const { data: summary, error: sumErr } = await admin.rpc("sales_summary", {
    p_business_id: business.id,
    p_from: start.toISOString(),
    p_to: now.toISOString(),
  });
  if (!sumErr && summary) {
    total = Number(summary.total_sales || 0);
    txnCount = Number(summary.txn_count || 0);
  } else {
    // Pre-v23 projects: fall back to fetching the day's rows.
    const { data: sales } = await admin
      .from("sales")
      .select("grand_total_base")
      .eq("business_id", business.id)
      .neq("sale_type", "quotation")
      .neq("status", "voided")
      .neq("status", "held")
      .gte("created_at", start.toISOString());
    const rows = sales || [];
    total = rows.reduce((a: number, s: any) => a + Number(s.grand_total_base || 0), 0);
    txnCount = rows.length;
  }

  // Payment split by method via an embedded filter (no id-list limits).
  const methodSplit: Record<string, number> = {};
  const { data: pays, error: payErr } = await admin
    .from("payments")
    .select("method, amount_base, sales!inner(business_id, created_at)")
    .eq("sales.business_id", business.id)
    .gte("sales.created_at", start.toISOString());
  if (!payErr) {
    for (const p of pays || []) {
      const m = String(p.method || "other");
      methodSplit[m] = (methodSplit[m] || 0) + Number(p.amount_base || 0);
    }
  }

  // Pending payments: aggregated server-side (v32 RPC); fallback for
  // projects without it.
  let outstanding = 0;
  let debtorCount = 0;
  let topDebtors: any[] = [];
  const { data: totals, error: totErr } = await admin.rpc("customer_outstanding_totals", {
    p_business_id: business.id,
  });
  if (!totErr && totals) {
    outstanding = Number(totals.total || 0);
    debtorCount = Number(totals.count || 0);
    topDebtors = Array.isArray(totals.top) ? totals.top : [];
  } else {
    const { data: debtors } = await admin
      .from("customers")
      .select("name, balance")
      .eq("business_id", business.id)
      .gt("balance", 0)
      .order("balance", { ascending: false })
      .limit(200);
    outstanding = (debtors || []).reduce((a: number, c: any) => a + Number(c.balance || 0), 0);
    debtorCount = (debtors || []).length;
    topDebtors = (debtors || []).slice(0, 5);
  }

  const { count: heldCount } = await admin
    .from("sales")
    .select("id", { count: "exact", head: true })
    .eq("business_id", business.id)
    .eq("status", "held");

  return {
    ccy,
    date: now.toISOString().slice(0, 10),
    total,
    txnCount,
    methodSplit,
    outstanding,
    debtorCount,
    topDebtors,
    heldCount: heldCount || 0,
  };
}

function digestMessage(business: any, d: any) {
  const money = (n: number) => `${d.ccy} ${Math.round(Number(n) || 0).toLocaleString("en-UG")}`;
  const lines = [
    `${business.name} — end of day ${d.date}`,
    `Today's sales: ${money(d.total)} (${d.txnCount} txns)`,
  ];
  const split = Object.entries(d.methodSplit)
    .filter(([, v]) => Number(v) > 0)
    .map(([m, v]) => `${m.replace(/_/g, " ")}: ${money(Number(v))}`);
  if (split.length) lines.push(`Received: ${split.join(" | ")}`);
  if (d.outstanding > 0) {
    lines.push(`Pending payments: ${money(d.outstanding)} from ${d.debtorCount} customer(s)`);
    if (d.topDebtors.length) {
      lines.push(
        "Top debtors: " +
          d.topDebtors.map((c: any) => `${c.name} (${money(Number(c.balance || 0))})`).join(", "),
      );
    }
  } else {
    lines.push("Pending payments: none");
  }
  if (d.heldCount > 0) lines.push(`Held drafts: ${d.heldCount}`);
  lines.push("Close the cash shift in the POS to reconcile the drawer.", "— Qwickpos");
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Customer payment reminders                                         */
/* ------------------------------------------------------------------ */

async function runRemindersPage(offset: number) {
  const { data: businesses, error } = await admin
    .from("businesses")
    .select("*")
    .eq("payment_reminders_enabled", true)
    .order("id", { ascending: true })
    .range(offset, offset + BATCH_SIZE - 1);
  if (error) throw error;

  const results: any[] = [];
  for (const business of businesses || []) {
    try {
      const recipients = (await reminderRecipients(business)).slice(0, REMINDERS_PER_BUSINESS);
      let sent = 0;
      let failed = 0;
      for (const c of recipients) {
        const message = reminderMessage(business, c);
        const channel = business.payment_reminders_channel === "whatsapp" ? "whatsapp" : "sms";
        const send =
          channel === "whatsapp"
            ? await sendWhatsapp(c.phone, message, business)
            : await sendSms(c.phone, message);
        await admin.from("payment_reminders").insert({
          business_id: business.id,
          customer_id: c.id,
          channel,
          phone: c.phone,
          amount: Number(c.balance || 0),
          status: send.success ? "sent" : "failed",
          message,
          error: send.success ? null : String((send as any).note || "send failed").slice(0, 500),
        });
        if (send.success) sent++;
        else failed++;
      }
      results.push({ type: "reminders", business: business.name, candidates: recipients.length, sent, failed });
    } catch (e: any) {
      results.push({ type: "reminders", business: business.name, success: false, note: String(e?.message || e) });
    }
  }
  return { fetched: (businesses || []).length, results };
}

async function reminderRecipients(business: any) {
  const min = Number(business.payment_reminders_min_balance || 0);
  const days = Number(business.payment_reminders_days_overdue || 0);
  const cooldown = Number(business.payment_reminders_cooldown_days || 0);
  const cooldownCutoff = new Date(Date.now() - cooldown * 864e5).toISOString();

  const { data: customers } = await admin
    .from("customers")
    .select("id, name, phone, balance, reminder_opt_out")
    .eq("business_id", business.id)
    .gt("balance", min)
    .eq("reminder_opt_out", false)
    .not("phone", "is", null)
    .order("balance", { ascending: false })
    .limit(500);
  let list = (customers || []).filter((c: any) => String(c.phone || "").trim());
  if (!list.length) return [];

  // Last *successful* reminder per customer drives both the cooldown and
  // a fair rotation (never reminded first, then longest ago), so a large
  // debtor book is worked through instead of the same top balances.
  // Failed sends are absent here, so they retry on the next run.
  const lastSent: Record<string, string> = {};
  // Chunked .in() lists: PostgREST caps URL length, so hundreds of UUIDs
  // cannot go in one filter.
  for (const part of chunk(list.map((c: any) => c.id), 100)) {
    const { data: history } = await admin
      .from("payment_reminders")
      .select("customer_id, created_at, status")
      .eq("business_id", business.id)
      .eq("status", "sent")
      .in("customer_id", part)
      .order("created_at", { ascending: false })
      .limit(2000);
    for (const h of history || []) {
      if (!lastSent[h.customer_id]) lastSent[h.customer_id] = h.created_at;
    }
  }
  if (cooldown > 0) {
    list = list.filter((c: any) => !lastSent[c.id] || lastSent[c.id] < cooldownCutoff);
  }
  list.sort((a: any, b: any) => (lastSent[a.id] || "").localeCompare(lastSent[b.id] || ""));

  // Optional days-overdue threshold: the customer's oldest unpaid sale
  // must be at least N days old.
  if (days > 0 && list.length) {
    const oldest: Record<string, string> = {};
    for (const part of chunk(list.map((c: any) => c.id), 100)) {
      const { data: unpaid } = await admin
        .from("sales")
        .select("customer_id, created_at")
        .eq("business_id", business.id)
        .in("payment_status", ["credit", "partial", "unpaid"])
        .neq("status", "voided")
        .in("customer_id", part)
        .order("created_at", { ascending: true });
      for (const s of unpaid || []) {
        if (!oldest[s.customer_id]) oldest[s.customer_id] = s.created_at;
      }
    }
    const cutoff = Date.now() - days * 864e5;
    list = list.filter((c: any) => {
      const first = oldest[c.id];
      return first && new Date(first).getTime() <= cutoff;
    });
  }

  return list;
}

function reminderMessage(business: any, customer: any) {
  const tpl = business.payment_reminder_template || DEFAULT_TEMPLATE;
  const amount = `${business.base_currency || "UGX"} ${Math.round(Number(customer.balance || 0)).toLocaleString("en-UG")}`;
  return String(tpl)
    .replace(/\{\{\s*name\s*\}\}/g, customer.name || "customer")
    .replace(/\{\{\s*amount\s*\}\}/g, amount)
    .replace(/\{\{\s*balance\s*\}\}/g, amount)
    .replace(/\{\{\s*business(_name)?\s*\}\}/g, business.name || "us");
}

/* ------------------------------------------------------------------ */
/* Senders (same providers/conventions as daily-summary)              */
/* ------------------------------------------------------------------ */

async function sendSms(phone: string, message: string) {
  if (!AT_USERNAME || !AT_API_KEY) {
    return { success: false, note: "Africa's Talking credentials not configured (AT_USERNAME / AT_API_KEY secrets)." };
  }
  const res = await fetch("https://api.africastalking.com/version1/messaging", {
    method: "POST",
    headers: {
      apiKey: AT_API_KEY,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({ username: AT_USERNAME, to: phone, message }).toString(),
  });
  const data = await res.json().catch(() => null);
  const recipient = data?.SMSMessageData?.Recipients?.[0];
  const ok = recipient?.status === "Success";
  return { success: ok, providerStatus: recipient?.status || "Unknown", cost: recipient?.cost };
}

function normalizePhoneDigits(phone: string): string {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.startsWith("0") && d.length === 10) d = "256" + d.slice(1);
  return d;
}

async function sendWhatsappAfricastalk(
  phone: string,
  message: string,
  opts: { username: string; apiKey: string; waNumber: string },
) {
  const digits = normalizePhoneDigits(phone);
  if (digits.length < 9) return { success: false, provider: "africastalking", note: "Phone number missing country code." };
  try {
    const res = await fetch("https://chat.africastalking.com/whatsapp/message/send", {
      method: "POST",
      headers: { apikey: opts.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        username: opts.username,
        waNumber: opts.waNumber,
        phoneNumber: `+${digits}`,
        body: { message },
      }),
    });
    const data = await res.json().catch(() => null);
    const status = String(data?.status || "").toUpperCase();
    return {
      success: res.ok && (status === "SENT" || status === "DELIVERED"),
      provider: "africastalking",
      providerStatus: data?.status || `HTTP ${res.status}`,
      messageId: data?.messageId,
    };
  } catch (e: any) {
    return { success: false, provider: "africastalking", note: String(e?.message || e) };
  }
}

async function sendWhatsapp(phone: string, message: string, business?: any) {
  if (
    business?.whatsapp_enabled &&
    business?.whatsapp_provider === "africastalking" &&
    business?.whatsapp_api_key &&
    business?.whatsapp_number &&
    AT_USERNAME
  ) {
    return sendWhatsappAfricastalk(phone, message, {
      username: AT_USERNAME,
      apiKey: business.whatsapp_api_key,
      waNumber: business.whatsapp_number,
    });
  }

  if (WHATSAPP_PROVIDER === "africastalking" && AT_USERNAME && AT_API_KEY && AT_WHATSAPP_NUMBER) {
    return sendWhatsappAfricastalk(phone, message, {
      username: AT_USERNAME,
      apiKey: AT_API_KEY,
      waNumber: AT_WHATSAPP_NUMBER,
    });
  }

  if (WHATSAPP_PROVIDER === "twilio" && TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_WHATSAPP_FROM) {
    const digits = normalizePhoneDigits(phone);
    if (digits.length < 9) return { success: false, provider: "twilio", note: "Phone number missing country code." };
    try {
      const basic = btoa(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`);
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
        {
          method: "POST",
          headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            From: TWILIO_WHATSAPP_FROM.startsWith("whatsapp:") ? TWILIO_WHATSAPP_FROM : `whatsapp:${TWILIO_WHATSAPP_FROM}`,
            To: `whatsapp:+${digits}`,
            Body: message,
          }).toString(),
        },
      );
      const data = await res.json().catch(() => null);
      return {
        success: res.ok && !!data?.sid && !data?.error_code,
        provider: "twilio",
        providerStatus: data?.status || `HTTP ${res.status}`,
        messageId: data?.sid,
        note: data?.error_message || undefined,
      };
    } catch (e: any) {
      return { success: false, provider: "twilio", note: String(e?.message || e) };
    }
  }

  if (WHATSAPP_PROVIDER === "meta" && META_WHATSAPP_TOKEN && META_PHONE_NUMBER_ID) {
    const digits = normalizePhoneDigits(phone);
    if (digits.length < 9) return { success: false, provider: "meta", note: "Phone number missing country code." };
    try {
      const res = await fetch(`https://graph.facebook.com/v21.0/${META_PHONE_NUMBER_ID}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${META_WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: digits,
          type: "text",
          text: { preview_url: false, body: message },
        }),
      });
      const data = await res.json().catch(() => null);
      return {
        success: res.ok && !!data?.messages?.[0]?.id,
        provider: "meta",
        providerStatus: data?.messages?.[0]?.status || (res.ok ? "sent" : `HTTP ${res.status}`),
        messageId: data?.messages?.[0]?.id,
        note: data?.error?.message || undefined,
      };
    } catch (e: any) {
      return { success: false, provider: "meta", note: String(e?.message || e) };
    }
  }

  return {
    success: false,
    note: "WhatsApp not configured. Set WHATSAPP_PROVIDER (africastalking|twilio|meta) + secrets on this function, or enable Africa's Talking WhatsApp per business in Settings.",
  };
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
