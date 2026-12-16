-- =====================================================================
-- QWICKPOS — v25: Shareable receipt links
--
-- receipt_tokens backs public receipt URLs (/receipt.html?t=...):
-- anyone holding the unguessable token can view that one receipt
-- (sale + items + payments + business header + EFRIS fiscal data),
-- nothing else. Tokens are created by logged-in staff from the POS /
-- Sales receipt actions (RLS: own-business select/insert); the public
-- lookup goes through the SECURITY DEFINER rpc below, which returns
-- only whitelisted receipt fields (no internal ids, credentials or
-- cost prices leak — note businesses.whatsapp_api_key / smtp_password
-- columns exist and are deliberately NOT selected).
-- =====================================================================

create table if not exists receipt_tokens (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references sales(id) on delete cascade,
  business_id uuid not null references businesses(id) on delete cascade,
  token text not null unique,
  created_at timestamptz default now()
);

create index if not exists idx_receipt_tokens_sale on receipt_tokens(sale_id);

alter table receipt_tokens enable row level security;

drop policy if exists receipt_tokens_select on receipt_tokens;
create policy receipt_tokens_select on receipt_tokens for select
  using (business_id = auth_business_id() or is_superadmin());
drop policy if exists receipt_tokens_insert on receipt_tokens;
create policy receipt_tokens_insert on receipt_tokens for insert
  with check (business_id = auth_business_id() or is_superadmin());
drop policy if exists receipt_tokens_update on receipt_tokens;
create policy receipt_tokens_update on receipt_tokens for update
  using (business_id = auth_business_id() or is_superadmin())
  with check (business_id = auth_business_id() or is_superadmin());
drop policy if exists receipt_tokens_delete on receipt_tokens;
create policy receipt_tokens_delete on receipt_tokens for delete
  using (business_id = auth_business_id() or is_superadmin());

create or replace function get_receipt_by_token(p_token text)
returns jsonb
language plpgsql security definer stable
set search_path = public
as $$
declare
  v_sale_id uuid;
begin
  if p_token is null or length(p_token) < 16 then return null; end if;

  select sale_id into v_sale_id from receipt_tokens where token = p_token;
  if v_sale_id is null then return null; end if;

  return jsonb_build_object(
    'sale', (
      select jsonb_build_object(
        'sale_number', s.sale_number, 'created_at', s.created_at,
        'currency_code', s.currency_code, 'subtotal', s.subtotal,
        'discount_total', s.discount_total, 'vat_total', s.vat_total,
        'grand_total', s.grand_total, 'grand_total_base', s.grand_total_base,
        'payment_status', s.payment_status, 'status', s.status
      ) from sales s where s.id = v_sale_id
    ),
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'product_name', si.product_name, 'quantity', si.quantity,
        'unit_price', si.unit_price, 'discount', si.discount,
        'vat_amount', si.vat_amount, 'line_total', si.line_total,
        'tax_category_code', si.tax_category_code
      ) order by si.id), '[]'::jsonb)
      from sale_items si where si.sale_id = v_sale_id
    ),
    'payments', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'method', p.method, 'amount', p.amount,
        'amount_base', p.amount_base, 'currency_code', p.currency_code,
        'created_at', p.created_at
      ) order by p.id), '[]'::jsonb)
      from payments p where p.sale_id = v_sale_id
    ),
    'business', (
      select jsonb_build_object(
        'name', b.name, 'address', b.address, 'phone', b.phone,
        'email', b.email, 'tin', b.tin, 'logo_url', b.logo_url,
        'base_currency', b.base_currency
      ) from businesses b
      where b.id = (select business_id from sales where id = v_sale_id)
    ),
    'efris', (
      select jsonb_build_object(
        'fiscal_invoice_number', e.fiscal_invoice_number,
        'invoice_type', e.invoice_type, 'status', e.status,
        'antifake_code', e.antifake_code, 'qr_code', e.qr_code,
        'gross_amount', e.gross_amount, 'vat_amount', e.vat_amount,
        'currency_code', e.currency_code
      ) from efris_invoices e
      where e.sale_id = v_sale_id
      order by e.created_at desc limit 1
    )
  );
end;
$$;

grant execute on function get_receipt_by_token(text) to anon, authenticated;
