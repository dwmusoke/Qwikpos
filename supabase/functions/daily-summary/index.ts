// =====================================================================
// SUPABASE EDGE FUNCTION — daily-summary
//
// Sends yesterday's sales summary via SMS (Africa's Talking) to every
// business that has turned this on in Settings → Notifications. Meant to
// run once a day on a schedule (pg_cron), not to be called by end users.
//
// DEPLOY:
//   supabase functions deploy daily-summary --no-verify-jwt
//   supabase secrets set AT_USERNAME=your_africastalking_username AT_API_KEY=your_africastalking_api_key CRON_SECRET=some-long-random-string
//
// Get AT_USERNAME / AT_API_KEY from https://account.africastalking.com
// (use "sandbox" as the username while testing with their simulator).
//
// SCHEDULE — run once in the Supabase SQL editor (needs the pg_cron and
// pg_net extensions, enabled under Database → Extensions):
//
//   select cron.schedule(
//     'uganda-pos-daily-summary',
//     '0 5 * * *',  -- 05:00 UTC = 08:00 Kampala time (EAT, UTC+3)
//     $$
//     select net.http_post(
//       url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/daily-summary',
//       headers := jsonb_build_object(
//         'Content-Type', 'application/json',
//         'x-cron-secret', 'SAME-VALUE-AS-THE-CRON_SECRET-SECRET-ABOVE'
//       ),
//       body := '{}'::jsonb
//     );
//     $$
//   );
//
// This function is deployed with --no-verify-jwt because pg_cron calls it
// server-to-server with no user session — the x-cron-secret header is what
// stops randoms from triggering it if they find the URL.
//
// CHUNKING: each invocation processes 100 opted-in businesses (ordered by
// id, ?offset= in the JSON body; pg_cron posts {} = offset 0) and, if a
// full page was fetched, self-chains the next page with a fresh invocation
// — so the run completes over successive invocations at any tenant count
// instead of one invocation timing out.
//
// WHATSAPP: businesses with daily_summary_channel = 'whatsapp' are sent
// via sendWhatsapp() below. Configure either per-business (Settings ->
// WhatsApp Business API, provider africastalking, enabled, key + sender
// number on the business row) or platform-wide via secrets:
//   WHATSAPP_PROVIDER=africastalking AT_WHATSAPP_NUMBER=+256...
//   WHATSAPP_PROVIDER=twilio TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=...
//     TWILIO_WHATSAPP_FROM=+1415... (or whatsapp:+1415...)
//   WHATSAPP_PROVIDER=meta META_WHATSAPP_TOKEN=... META_PHONE_NUMBER_ID=...
// Unconfigured WhatsApp fails soft per business ({success:false,note});
// buildMessage() is channel-agnostic either way.
// =====================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Cron-only endpoint (no browser caller; x-cron-secret is the gate),
// but still scope ACAO to the
// configured app origins instead of "*".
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS")
    return new Response("ok", { headers: corsHeaders });

  // CRON_SECRET is mandatory — fail closed if not set to prevent unauthorized triggering
  if (!CRON_SECRET) {
    console.error(
      "CRON_SECRET is not configured — daily-summary cannot run safely",
    );
    return json(
      { success: false, error: "Server misconfiguration: CRON_SECRET not set" },
      500,
    );
  }
  if (req.headers.get("x-cron-secret") !== CRON_SECRET) {
    return json({ success: false, error: "Unauthorized" }, 401);
  }

  try {
    // Chunked processing: one invocation handles BATCH_SIZE businesses
    // (ordered by id, ?offset= in the JSON body) and self-chains the
    // next page, so tens of thousands of opted-in tenants finish over
    // successive invocations instead of one invocation timing out.
    // The pg_cron schedule in the header still just posts {} (offset 0).
    const cronBody: any = await req.json().catch(() => ({}));
    const BATCH_SIZE = 100;
    const offset = Number(cronBody?.offset) || 0;

    const { data: businesses, error: bizErr } = await admin
      .from("businesses")
      .select("*")
      .eq("daily_summary_enabled", true)
      .order("id", { ascending: true })
      .range(offset, offset + BATCH_SIZE - 1);
    if (bizErr) throw bizErr;
    const results: unknown[] = [];

    for (const business of businesses || []) {
      if (!business.daily_summary_phone) continue;

      const summary = await buildSummary(
        business.id,
        business.base_currency || "UGX",
      );
      const message = buildMessage(business.name, summary);

      const sendResult =
        business.daily_summary_channel === "whatsapp"
          ? await sendWhatsapp(business.daily_summary_phone, message, business)
          : await sendSms(business.daily_summary_phone, message);

      results.push({
        business: business.name,
        phone: business.daily_summary_phone,
        channel: business.daily_summary_channel,
        ...sendResult,
      });
    }

    const fetched = (businesses || []).length;
    let nextOffset: number | null = null;
    if (fetched === BATCH_SIZE) {
      nextOffset = offset + BATCH_SIZE;
      try {
        await fetch(`${SUPABASE_URL}/functions/v1/daily-summary`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            "x-cron-secret": CRON_SECRET,
          },
          body: JSON.stringify({ offset: nextOffset }),
        });
      } catch (chainErr) {
        console.error("daily-summary self-chain failed:", chainErr);
        nextOffset = null;
      }
    }

    return json({ success: true, processed: results.length, offset, nextOffset, results });
  } catch (err) {
    console.error(err);
    return json({ success: false, error: String(err) }, 500);
  }
});

async function buildSummary(businessId: string, baseCurrency: string) {
  const now = new Date();
  const yStart = new Date(now);
  yStart.setDate(yStart.getDate() - 1);
  yStart.setHours(0, 0, 0, 0);
  const yEnd = new Date(now);
  yEnd.setDate(yEnd.getDate() - 1);
  yEnd.setHours(23, 59, 59, 999);

  const { data: sales } = await admin
    .from("sales")
    .select("*, sale_items(*)")
    .eq("business_id", businessId)
    .neq("sale_type", "quotation")
    .neq("status", "voided")
    .gte("created_at", yStart.toISOString())
    .lte("created_at", yEnd.toISOString());

  const rows = sales || [];
  const totalSales = rows.reduce(
    (a, s) => a + Number(s.grand_total_base || 0),
    0,
  );
  const txnCount = rows.length;

  const productTally: Record<string, number> = {};
  rows.forEach((s) =>
    (s.sale_items || []).forEach((it: any) => {
      productTally[it.product_name] =
        (productTally[it.product_name] || 0) + Number(it.quantity || 0);
    }),
  );
  const topProduct = Object.entries(productTally).sort(
    (a, b) => b[1] - a[1],
  )[0];

  const { data: products } = await admin
    .from("products")
    .select("id, reorder_level")
    .eq("business_id", businessId)
    .eq("is_active", true);
  const productIds = (products || []).map((p: any) => p.id);
  const { data: stock } = productIds.length
    ? await admin
        .from("product_stock")
        .select("product_id, quantity")
        .in("product_id", productIds)
    : { data: [] };
  const stockByProduct: Record<string, number> = {};
  (stock || []).forEach((s: any) => {
    stockByProduct[s.product_id] =
      (stockByProduct[s.product_id] || 0) + Number(s.quantity || 0);
  });
  const lowStockCount = (products || []).filter(
    (p: any) => (stockByProduct[p.id] || 0) <= Number(p.reorder_level || 0),
  ).length;

  return {
    totalSales,
    txnCount,
    topProduct,
    lowStockCount,
    baseCurrency,
    date: yStart.toISOString().slice(0, 10),
  };
}

function buildMessage(
  businessName: string,
  s: {
    totalSales: number;
    txnCount: number;
    topProduct?: [string, number];
    lowStockCount: number;
    baseCurrency: string;
    date: string;
  },
) {
  const money = (n: number) =>
    `${s.baseCurrency} ${Math.round(n).toLocaleString("en-UG")}`;
  const lines = [
    `${businessName} — ${s.date} summary`,
    `Sales: ${money(s.totalSales)} (${s.txnCount} txns)`,
  ];
  if (s.topProduct)
    lines.push(`Top seller: ${s.topProduct[0]} (${s.topProduct[1]})`);
  if (s.lowStockCount > 0)
    lines.push(`⚠ ${s.lowStockCount} product(s) low on stock`);
  lines.push("— Qwickpos");
  return lines.join("\n");
}

async function sendSms(phone: string, message: string) {
  if (!AT_USERNAME || !AT_API_KEY) {
    return {
      success: false,
      note: "Africa's Talking credentials not configured (AT_USERNAME / AT_API_KEY secrets).",
    };
  }
  const body = new URLSearchParams({
    username: AT_USERNAME,
    to: phone,
    message,
  });
  const res = await fetch("https://api.africastalking.com/version1/messaging", {
    method: "POST",
    headers: {
      apiKey: AT_API_KEY,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });
  const data = await res.json().catch(() => null);
  const recipient = data?.SMSMessageData?.Recipients?.[0];
  const ok = recipient?.status === "Success";
  return {
    success: ok,
    providerStatus: recipient?.status || "Unknown",
    cost: recipient?.cost,
    raw: ok ? undefined : data,
  };
}

// ---------------------------------------------------------------------
// WhatsApp sending (see header comment). Provider resolution — first
// configured wins: (1) per-business Africa's Talking from
// Settings -> WhatsApp Business API (username still from env), then
// (2) env WHATSAPP_PROVIDER = africastalking | twilio | meta.
// Per-business Twilio/Meta settings can't be honoured: Twilio also
// needs the Account SID and Meta the phone_number_id, neither of which
// the Settings UI stores — those two are env-configured only.
// Unconfigured WhatsApp fails soft ({success:false, note}) per business.
// ---------------------------------------------------------------------
function normalizePhoneDigits(phone: string): string {
  let d = String(phone || "").replace(/\D/g, "");
  // Ugandan local format 0XXXXXXXXX -> 256XXXXXXXXX (app is UG-targeted;
  // international numbers already starting with a country code pass through).
  if (d.startsWith("0") && d.length === 10) d = "256" + d.slice(1);
  return d;
}

async function sendWhatsappAfricastalk(
  phone: string,
  message: string,
  opts: { username: string; apiKey: string; waNumber: string },
) {
  const digits = normalizePhoneDigits(phone);
  if (digits.length < 9)
    return { success: false, provider: "africastalking", note: "Phone number missing country code." };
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
  // 1. Per-business Africa's Talking (Settings -> WhatsApp Business API)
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

  // 2. Env-configured provider
  if (WHATSAPP_PROVIDER === "africastalking" && AT_USERNAME && AT_API_KEY && AT_WHATSAPP_NUMBER) {
    return sendWhatsappAfricastalk(phone, message, {
      username: AT_USERNAME,
      apiKey: AT_API_KEY,
      waNumber: AT_WHATSAPP_NUMBER,
    });
  }

  if (WHATSAPP_PROVIDER === "twilio" && TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_WHATSAPP_FROM) {
    const digits = normalizePhoneDigits(phone);
    if (digits.length < 9)
      return { success: false, provider: "twilio", note: "Phone number missing country code." };
    try {
      const basic = btoa(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`);
      const body = new URLSearchParams({
        From: TWILIO_WHATSAPP_FROM.startsWith("whatsapp:") ? TWILIO_WHATSAPP_FROM : `whatsapp:${TWILIO_WHATSAPP_FROM}`,
        To: `whatsapp:+${digits}`,
        Body: message,
      });
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
        {
          method: "POST",
          headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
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
    if (digits.length < 9)
      return { success: false, provider: "meta", note: "Phone number missing country code." };
    try {
      const res = await fetch(
        `https://graph.facebook.com/v21.0/${META_PHONE_NUMBER_ID}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${META_WHATSAPP_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: digits,
            type: "text",
            text: { preview_url: false, body: message },
          }),
        },
      );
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
    note: "WhatsApp not configured. Set WHATSAPP_PROVIDER (africastalking|twilio|meta) + provider secrets on this function, or enable Africa's Talking WhatsApp per business in Settings.",
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
