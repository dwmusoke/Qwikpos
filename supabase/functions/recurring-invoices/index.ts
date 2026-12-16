// =====================================================================
// SUPABASE EDGE FUNCTION — recurring-invoices
//
// Generates due recurring invoices: for each active schedule whose
// next_run_date is today or past, creates a source='recurring' sale
// (stock deducts via the sale_items trigger), stages its EFRIS fiscal
// invoice, auto-submits in live mode, and advances next_run_date by
// interval_months (day clamped to the target month's length).
//
// DEPLOY:
//   supabase functions deploy recurring-invoices --no-verify-jwt
//   supabase secrets set CRON_SECRET=some-long-random-string
//
// SCHEDULE (pg_cron, needs pg_cron + pg_net extensions):
//   select cron.schedule(
//     'qwickpos-recurring-invoices',
//     '0 4 * * *',  -- 04:00 UTC = 07:00 Kampala (EAT)
//     $$
//     select net.http_post(
//       url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/recurring-invoices',
//       headers := jsonb_build_object(
//         'Content-Type', 'application/json',
//         'x-cron-secret', 'SAME-VALUE-AS-THE-CRON_SECRET-SECRET-ABOVE'
//       ),
//       body := '{}'::jsonb
//     );
//     $$
//   );
//
// Deployed --no-verify-jwt because pg_cron calls server-to-server; the
// x-cron-secret header is the gate (fail-closed when unset, same as
// daily-summary). Processing is chunked: 100 schedules per invocation
// (ordered by next_run_date, id; ?offset= in the JSON body) and the
// function self-chains the next page, so large tenant counts finish
// over successive invocations instead of one timing out.
//
// Items come from recurring_invoices.items jsonb snapshots:
// [{product_id, product_name, quantity, unit_price, tax_category_code}]
// Lines whose product no longer exists (or belongs to another tenant)
// are skipped; a schedule with no valid lines advances without
// generating (logged in the response) so it cannot wedge the queue.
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
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// Mirrored from uganda-pos-core.js buildEfrisPayload() — keep in sync.
const EFRIS_TAX_CODE: Record<string, string> = { VAT: "01", STD: "01", ZERO: "02", EXEMPT: "03", DEEMED: "04" };
const EFRIS_TAX_RATE: Record<string, string> = { VAT: "0.18", STD: "0.18", ZERO: "0", EXEMPT: "-", DEEMED: "0.18" };
const PAYMENT_MODE_CODE: Record<string, string> = { credit: "101", cash: "102", mobile_money: "105", card: "106", bank: "107" };

function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}
function efrisNow(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function buildPayload(args: {
  sale: any;
  items: any[];
  business: any;
  customer: any;
  productMap: Map<string, any>;
}) {
  const { sale, items, business, customer, productMap } = args;
  const goodsDetails = items.map((it: any, idx: number) => {
    const product = productMap.get(it.product_id);
    const taxCode = EFRIS_TAX_CODE[it.tax_category_code] || "01";
    const taxRate = EFRIS_TAX_RATE[it.tax_category_code] ?? "0.18";
    const qty = Number(it.quantity) || 0;
    const effectiveUnitPrice = qty ? round2(Number(it.line_total) / qty) : Number(it.unit_price);
    return {
      item: it.product_name,
      itemCode: product?.sku || product?.barcode || it.product_id,
      qty: String(qty),
      unitOfMeasure: product?.efris_measure_unit || "101",
      unitPrice: String(effectiveUnitPrice),
      total: String(it.line_total),
      taxRate,
      tax: taxRate === "-" ? "0" : String(it.vat_amount),
      orderNumber: String(idx),
      discountFlag: "2",
      deemedFlag: "2",
      exciseFlag: "2",
      goodsCategoryId: product?.efris_commodity_category_id || "",
      _taxCode: taxCode,
    };
  });
  const taxGroups: Record<string, { taxRate: string; gross: number; tax: number }> = {};
  goodsDetails.forEach((g: any) => {
    const key = g._taxCode;
    if (!taxGroups[key]) taxGroups[key] = { taxRate: g.taxRate, gross: 0, tax: 0 };
    taxGroups[key].gross += Number(g.total);
    taxGroups[key].tax += g.taxRate === "-" ? 0 : Number(g.tax);
  });
  const taxDetails = Object.entries(taxGroups).map(([code, g]) => ({
    taxCategoryCode: code,
    netAmount: round2(g.gross - g.tax).toFixed(2),
    taxRate: g.taxRate,
    taxAmount: round2(g.tax).toFixed(2),
    grossAmount: round2(g.gross).toFixed(2),
  }));
  const netAmount = taxDetails.reduce((a: number, t: any) => a + Number(t.netAmount), 0);
  const taxAmount = taxDetails.reduce((a: number, t: any) => a + Number(t.taxAmount), 0);
  const grossAmount = taxDetails.reduce((a: number, t: any) => a + Number(t.grossAmount), 0);
  return {
    invoice: {
      sellerDetails: {
        tin: business?.tin || "",
        legalName: business?.name || "",
        businessName: business?.name || "",
        emailAddress: business?.email || "",
        referenceNo: sale.sale_number || "",
        isCheckReferenceNo: "0",
      },
      basicInformation: {
        invoiceNo: "",
        antifakeCode: "",
        deviceNo: business?.efris_device_no || (business?.tin ? `${business.tin}_01` : ""),
        issuedDate: efrisNow(),
        operator: "Recurring System",
        currency: sale.currency_code || "UGX",
        invoiceType: "1",
        invoiceKind: "1",
        dataSource: "103",
      },
      buyerDetails: customer?.tin
        ? { buyerType: "0", buyerLegalName: customer?.name || "Customer", buyerTin: customer.tin }
        : { buyerType: "1", buyerLegalName: customer?.name || "Walk-in Customer" },
      goodsDetails: goodsDetails.map(({ _taxCode, ...g }: any) => g),
      taxDetails,
      summary: {
        netAmount: netAmount.toFixed(2),
        taxAmount: taxAmount.toFixed(2),
        grossAmount: grossAmount.toFixed(2),
        itemCount: String(goodsDetails.length),
        modeCode: "1",
        remarks: "Thank you for your business",
      },
      payWay: [{ paymentMode: PAYMENT_MODE_CODE.credit || "101", paymentAmount: String(grossAmount), orderNumber: "a" }],
    },
  };
}

function addMonthsClamped(dateStr: string, months: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.toISOString().slice(0, 10);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  if (!CRON_SECRET) {
    console.error("CRON_SECRET is not configured — recurring-invoices cannot run safely");
    return json({ success: false, error: "Server misconfiguration: CRON_SECRET not set" }, 500);
  }
  if (req.headers.get("x-cron-secret") !== CRON_SECRET) {
    return json({ success: false, error: "Unauthorized" }, 401);
  }

  try {
    const cronBody: any = await req.json().catch(() => ({}));
    const BATCH_SIZE = 100;
    const offset = Number(cronBody?.offset) || 0;
    const today = new Date().toISOString().slice(0, 10);

    const { data: schedules, error: schedErr } = await admin
      .from("recurring_invoices")
      .select("*")
      .eq("is_active", true)
      .lte("next_run_date", today)
      .order("next_run_date", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + BATCH_SIZE - 1);
    if (schedErr) throw schedErr;

    const results: unknown[] = [];
    let generated = 0;
    let skipped = 0;

    for (const sched of schedules || []) {
      const advance = async (saleId: string | null) => {
        await admin
          .from("recurring_invoices")
          .update({
            next_run_date: addMonthsClamped(sched.next_run_date, Number(sched.interval_months || 1)),
            ...(saleId ? { last_generated_sale_id: saleId } : {}),
          })
          .eq("id", sched.id);
      };

      try {
        const { data: business } = await admin
          .from("businesses")
          .select("id, name, tin, email, base_currency, efris_live_enabled, efris_provider, efris_device_no")
          .eq("id", sched.business_id)
          .maybeSingle();
        if (!business) { skipped++; results.push({ schedule: sched.id, skipped: "business not found" }); await advance(null); continue; }

        const { data: customer } = sched.customer_id
          ? await admin.from("customers").select("id, name, tin").eq("id", sched.customer_id).eq("business_id", sched.business_id).maybeSingle()
          : { data: null };

        const rawItems: any[] = Array.isArray(sched.items) ? sched.items : [];
        const productIds = [...new Set(rawItems.map((i: any) => i.product_id).filter(Boolean))];
        const { data: productRows } = productIds.length
          ? await admin.from("products").select("id, name, sku, barcode, cost_price, tax_category_code, efris_measure_unit, efris_commodity_category_id").in("id", productIds).eq("business_id", sched.business_id)
          : { data: [] };
        const productMap = new Map((productRows || []).map((p: any) => [p.id, p]));

        const items: any[] = [];
        for (const raw of rawItems) {
          const product = productMap.get(raw.product_id);
          if (!product) continue; // deleted / other-tenant product — skip line
          const qty = Number(raw.quantity || 0);
          if (!(qty > 0)) continue;
          const unitPrice = Number(raw.unit_price || 0);
          const lineTotal = round2(qty * unitPrice);
          const taxCode = raw.tax_category_code || product.tax_category_code || "VAT";
          const rateStr = EFRIS_TAX_RATE[taxCode] ?? "0.18";
          const rate = rateStr === "-" ? 0 : Number(rateStr);
          items.push({
            product_id: product.id,
            product_name: product.name,
            quantity: qty,
            unit_price: unitPrice,
            discount: 0,
            tax_category_code: taxCode,
            vat_rate: rate ? rate * 100 : 0,
            vat_amount: rate > 0 ? round2((lineTotal * rate) / (1 + rate)) : 0,
            line_total: lineTotal,
            cost_price: Number(product.cost_price || 0),
          });
        }

        if (!items.length) {
          skipped++;
          results.push({ schedule: sched.id, skipped: "no valid item lines" });
          await advance(null);
          continue;
        }

        const { data: branch } = await admin
          .from("branches")
          .select("id")
          .eq("business_id", sched.business_id)
          .order("is_main", { ascending: false })
          .limit(1)
          .maybeSingle();

        const subtotal = round2(items.reduce((a: number, it: any) => a + it.line_total, 0));
        const vatTotal = round2(items.reduce((a: number, it: any) => a + it.vat_amount, 0));
        const currency = sched.currency_code || business.base_currency || "UGX";

        const { data: saleNumberData } = await admin.rpc("next_sale_number");
        const saleNumber = saleNumberData || `INV-${Date.now()}`;

        const { data: sale, error: saleErr } = await admin.from("sales").insert({
          business_id: sched.business_id,
          branch_id: branch?.id || null,
          sale_number: saleNumber,
          customer_id: sched.customer_id || null,
          cashier_id: null,
          currency_code: currency,
          exchange_rate: 1,
          subtotal,
          discount_total: 0,
          vat_total: vatTotal,
          grand_total: subtotal,
          grand_total_base: subtotal,
          payment_status: "credit",
          status: "completed",
          source: "recurring",
          notes: sched.description || null,
        }).select().single();
        if (saleErr) throw saleErr;

        const { error: itemsErr } = await admin.from("sale_items")
          .insert(items.map((it: any) => ({ ...it, sale_id: sale.id })));
        if (itemsErr) throw itemsErr;

        // Stage EFRIS fiscal invoice (mirrors POS staging).
        try {
          const { data: fiscalNoData } = await admin.rpc("next_fiscal_invoice_number");
          const fiscalNumber = fiscalNoData || `FDN-${Date.now()}`;
          const payload = buildPayload({ sale, items, business, customer, productMap });
          const { data: efrisInvoice } = await admin.from("efris_invoices").insert({
            business_id: sched.business_id,
            sale_id: sale.id,
            fiscal_invoice_number: fiscalNumber,
            invoice_type: "1",
            supplier_tin: business.tin || null,
            customer_tin: customer?.tin || null,
            customer_name: customer?.name || "Walk-in Customer",
            currency_code: currency,
            gross_amount: subtotal,
            vat_amount: vatTotal,
            status: "pending",
            payload_json: payload,
          }).select().single();
          if (efrisInvoice) {
            await admin.from("efris_queue").insert({ efris_invoice_id: efrisInvoice.id, status: "pending" });
            if (business.efris_live_enabled) {
              const fnName = business.efris_provider === "direct_s2s" ? "efris-s2s" : "efris-submit-invoice";
              const fnBody = fnName === "efris-s2s"
                ? { action: "fiscalise_invoice", payload: { efris_invoice_id: efrisInvoice.id } }
                : { efrisInvoiceId: efrisInvoice.id };
              await fetch(`${SUPABASE_URL}/functions/v1/${fnName}`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  apikey: SUPABASE_SERVICE_ROLE_KEY,
                  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                },
                body: JSON.stringify(fnBody),
              }).catch((e) => console.warn("recurring auto-submit failed (invoice stays queued):", e));
            }
          }
        } catch (e) {
          console.warn("recurring EFRIS staging failed (sale still recorded):", sched.id, e);
        }

        await advance(sale.id);
        generated++;
        results.push({ schedule: sched.id, sale_id: sale.id, sale_number: saleNumber });
      } catch (e) {
        console.error("recurring generation failed for schedule", sched.id, e);
        results.push({ schedule: sched.id, error: String((e as any)?.message || e) });
      }
    }

    const fetched = (schedules || []).length;
    let nextOffset: number | null = null;
    if (fetched === BATCH_SIZE) {
      nextOffset = offset + BATCH_SIZE;
      try {
        await fetch(`${SUPABASE_URL}/functions/v1/recurring-invoices`, {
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
        console.error("recurring-invoices self-chain failed:", chainErr);
        nextOffset = null;
      }
    }

    return json({ success: true, processed: fetched, generated, skipped, offset, nextOffset, results });
  } catch (err) {
    console.error(err);
    return json({ success: false, error: String((err as any)?.message || err) }, 500);
  }
});
