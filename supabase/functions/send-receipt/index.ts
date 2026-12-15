// =====================================================================
// SUPABASE EDGE FUNCTION — send-receipt
//
// Sends an SMS or WhatsApp receipt to a customer after a sale completes.
// Called by the POS client after a successful sale (optional — the sale
// is already saved regardless).
//
// DEPLOY:
//   supabase functions deploy send-receipt
//   supabase secrets set AT_USERNAME=your_africastalking_username AT_API_KEY=your_africastalking_api_key APP_ORIGIN=https://your-app-origin
//   WhatsApp (optional, channel="whatsapp"): set WHATSAPP_PROVIDER to
//   africastalking (+ AT_WHATSAPP_NUMBER sender), twilio
//   (+ TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM), or
//   meta (+ META_WHATSAPP_TOKEN / META_PHONE_NUMBER_ID). Alternatively a
//   business can enable Africa's Talking WhatsApp per-business in
//   Settings -> WhatsApp Business API (key + sender number on its row).
//
// The client calls this with:
//   POST /functions/v1/send-receipt
//   Authorization: Bearer <logged-in user's access token>
//   apikey: <supabase anon key>
//   Body: { sale_id, channel: "sms" | "whatsapp" }
//
// Auth: the caller's JWT is verified and the sale must belong to the
// caller's business (superadmins exempt) — otherwise anyone holding the
// public anon key could trigger SMS sends against arbitrary sales.
// =====================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const ALLOWED_ORIGINS = [
  Deno.env.get("APP_ORIGIN") || "",
  Deno.env.get("APP_ORIGIN_2") || "",
  "http://localhost:3000",
  "http://localhost:3001",
].filter(Boolean);

function getCorsHeaders(req?: Request): Record<string, string> {
  const origin = req?.headers?.get("origin") || "";
  const allowed = ALLOWED_ORIGINS.includes(origin)
    ? origin
    : ALLOWED_ORIGINS[0] || "*";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
  };
}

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

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS")
    return new Response("ok", { headers: corsHeaders });

  try {
    // 1. Verify the caller is a logged-in user (anon-key-only calls fail).
    const authHeader = req.headers.get("Authorization") || "";
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const {
      data: { user },
      error: authErr,
    } = await userClient.auth.getUser();
    if (authErr || !user)
      return json({ error: "Not authenticated" }, 401, corsHeaders);

    const { data: caller } = await admin
      .from("app_users")
      .select("business_id, role")
      .eq("id", user.id)
      .single();
    if (!caller)
      return json({ error: "Not authenticated" }, 401, corsHeaders);

    const { sale_id, channel = "sms" } = await req.json();
    if (!sale_id) return json({ error: "sale_id required" }, 400, corsHeaders);

    // Fetch sale with customer, items, business, and payments
    const { data: sale, error: saleErr } = await admin
      .from("sales")
      .select(
        "*, customer:customers(*), business:businesses(*), items:sale_items(*), payments(*)",
      )
      .eq("id", sale_id)
      .single();

    // 2. Tenant check — the service-role client bypasses RLS, so enforce
    // business ownership ourselves (404, not 403, to avoid confirming
    // that another tenant's sale exists).
    if (
      saleErr ||
      !sale ||
      (caller.role !== "superadmin" && sale.business_id !== caller.business_id)
    )
      return json({ error: "Sale not found" }, 404, corsHeaders);

    if (!sale.customer?.phone)
      return json(
        { error: "Customer has no phone number" },
        400,
        corsHeaders,
      );

    const message = buildReceiptMessage(sale);

    if (channel === "whatsapp") {
      const waResult = await sendWhatsapp(sale.customer.phone, message, sale.business);
      return json({ success: waResult.success, ...waResult }, 200, corsHeaders);
    }

    const sendResult = await sendSms(sale.customer.phone, message);
    return json({ success: sendResult.success, ...sendResult }, 200, corsHeaders);
  } catch (err) {
    console.error(err);
    return json({ error: String(err) }, 500, corsHeaders);
  }
});

function buildReceiptMessage(sale: any) {
  const biz = sale.business;
  const customer = sale.customer;
  const items = sale.items || [];
  const payments = sale.payments || [];

  const money = (n: number) =>
    `${sale.currency_code} ${Math.round(n).toLocaleString("en-UG")}`;

  const lines: string[] = [
    `${biz?.name || "Receipt"}`,
    `Date: ${new Date(sale.created_at).toLocaleString("en-UG")}`,
    `Invoice: ${sale.sale_number}`,
    `Customer: ${customer?.name || "Walk-in"}`,
    "",
    "--- Items ---",
  ];

  for (const it of items) {
    lines.push(`${it.product_name} x${it.quantity}  ${money(it.line_total)}`);
  }

  lines.push("");
  lines.push(`Total: ${money(sale.grand_total)}`);

  for (const p of payments) {
    lines.push(`Paid (${p.method}): ${money(p.amount)}`);
  }

  if (sale.payment_status === "credit") {
    const paid = payments.reduce(
      (a: number, p: any) => a + Number(p.amount || 0),
      0,
    );
    lines.push(`Balance due: ${money(sale.grand_total - paid)}`);
  }

  lines.push("");
  lines.push("Thank you for your business!");
  lines.push("— Qwickpos");

  return lines.join("\n");
}

async function sendSms(phone: string, message: string) {
  if (!AT_USERNAME || !AT_API_KEY) {
    return {
      success: false,
      note: "Africa's Talking credentials not configured.",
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
  return {
    success: recipient?.status === "Success",
    providerStatus: recipient?.status || "Unknown",
    cost: recipient?.cost,
  };
}

// ---------------------------------------------------------------------
// WhatsApp sending. Provider resolution (first configured wins):
//   1. Per-business Africa's Talking: business.whatsapp_enabled with
//      provider "africastalking", whatsapp_api_key + whatsapp_number
//      (sender) saved on the business row; username from env secrets.
//   2. Env WHATSAPP_PROVIDER = africastalking | twilio | meta with the
//      secrets documented in this function's header.
// Per-business Twilio/Meta settings can't be honoured: Twilio also
// needs the Account SID and Meta the phone_number_id, neither of which
// the Settings UI stores — those two are env-configured only.
// Unconfigured WhatsApp fails soft ({success:false, note}) so callers
// keep their fallback behaviour.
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
    message_preview: message,
  };
}

function json(
  body: unknown,
  status = 200,
  corsHeaders: Record<string, string> = getCorsHeaders(),
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
