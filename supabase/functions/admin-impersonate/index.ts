// =====================================================================
// SUPABASE EDGE FUNCTION — admin-impersonate
//
// Allows a superadmin to generate a temporary login link for any vendor.
// Uses Supabase Admin API to create a magic link that logs in as the
// target user. The superadmin can then see the vendor's exact view.
//
// DEPLOY:
//   supabase functions deploy admin-impersonate
//
// CALL:
//   POST /functions/v1/admin-impersonate
//   Authorization: Bearer <supabase anon key>
//   x-supabase-auth: <superadmin's access token>
//   Body: { target_user_id: "uuid" }
//
// Returns: { url: "https://...?impersonate_token=..." }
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
      "authorization, x-client-info, apikey, content-type, x-supabase-auth",
  };
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  const jsonForReq = (body: unknown, status = 200) => json(body, status, corsHeaders);
  if (req.method === "OPTIONS")
    return new Response("ok", { headers: corsHeaders });

  try {
    // Verify the caller is a superadmin
    const authHeader = req.headers.get("x-supabase-auth");
    if (!authHeader) return jsonForReq({ error: "Missing auth" }, 401);

    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${authHeader}` } },
    });
    const {
      data: { user },
    } = await userClient.auth.getUser();
    if (!user) return jsonForReq({ error: "Invalid token" }, 401);

    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: caller } = await admin
      .from("app_users")
      .select("role")
      .eq("id", user.id)
      .single();

    if (!caller || caller.role !== "superadmin") {
      return jsonForReq({ error: "Not a superadmin" }, 403);
    }

    const { target_user_id } = await req.json();
    if (!target_user_id) return jsonForReq({ error: "target_user_id required" }, 400);

    // Verify target user exists
    const { data: target } = await admin
      .from("app_users")
      .select("id, full_name, business_id, email")
      .eq("id", target_user_id)
      .single();

    if (!target) return jsonForReq({ error: "Target user not found" }, 404);

    // Generate a magic link for the target user
    const { data: linkData, error: linkErr } =
      await admin.auth.admin.generateLink({
        type: "magiclink",
        email: target.email!,
        options: { redirectTo: `${new URL(req.url).origin}/?impersonate=1` },
      });

    if (linkErr) {
      // Fallback: generate OTP
      const { data: otpData, error: otpErr } =
        await admin.auth.admin.generateOtp({
          email: target.email!,
        });

      if (otpErr) return jsonForReq({ error: otpErr.message }, 500);

      return jsonForReq({
        success: true,
        method: "otp",
        target_email: target.email!,
        target_name: target.full_name,
        note: "OTP sent to target user's email.",
      });
    }

    return jsonForReq({
      success: true,
      method: "magic_link",
      target_name: target.full_name,
      action_url: linkData?.properties?.action_link || null,
    });
  } catch (err) {
    console.error(err);
    return jsonForReq({ error: String(err) }, 500);
  }
});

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
