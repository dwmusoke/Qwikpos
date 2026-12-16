-- =====================================================================
-- QWICKPOS — v27: Loyalty program + accounting period lock
--
-- Loyalty:
--   * businesses.loyalty_enabled / loyalty_earn_per_unit (base-ccy
--     amount paid per point earned) / loyalty_redeem_value (base-ccy
--     value of 1 point). Disabled by default; configured in
--     Customers -> Loyalty settings.
--   * customers.loyalty_points balance (existed since base schema).
--   * sales.loyalty_earned / loyalty_redeemed snapshots + 
--     loyalty_credited flag for idempotent earn crediting.
--   * payments.method check widened with 'loyalty_points' tender.
--   * redeem_loyalty_points(): atomic debit, tenant-guarded,
--     idempotent per checkout attempt via loyalty_redemptions ledger
--     (client_sale_id unique).
--   * credit_sale_loyalty(p_sale_id): idempotent earn credit based on
--     paid amount excluding points tenders; marks the sale credited.
--
-- Period lock:
--   * accounting_periods(business_id, period_month) — one row per
--     locked month. BEFORE INSERT/UPDATE/DELETE triggers on sales,
--     expenses and journal_entries reject changes dated inside a
--     locked month ('Accounting period Mon YYYY is locked'). This is
--     deliberately strict: even payment recording on an old sale in a
--     locked month is blocked until unlock (audited in the UI).
--
-- get_receipt_by_token (v25) recreated with loyalty fields + the
-- customer's current points balance.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Loyalty config + snapshots
-- ---------------------------------------------------------------------
alter table businesses add column if not exists loyalty_enabled boolean not null default false;
alter table businesses add column if not exists loyalty_earn_per_unit numeric(18,2) not null default 1000;
alter table businesses add column if not exists loyalty_redeem_value numeric(18,2) not null default 10;

alter table sales add column if not exists loyalty_earned numeric(18,2) not null default 0;
alter table sales add column if not exists loyalty_redeemed numeric(18,2) not null default 0;
alter table sales add column if not exists loyalty_credited boolean not null default false;

alter table payments drop constraint if exists payments_method_check;
alter table payments add constraint payments_method_check
  check (method in ('cash','mobile_money','bank','card','credit','loyalty_points'));

create table if not exists loyalty_redemptions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  customer_id uuid references customers(id) on delete cascade,
  sale_id uuid references sales(id) on delete set null,
  client_sale_id uuid unique,
  points numeric(18,2) not null,
  created_at timestamptz default now()
);

alter table loyalty_redemptions enable row level security;
drop policy if exists loyalty_redemptions_select on loyalty_redemptions;
create policy loyalty_redemptions_select on loyalty_redemptions for select
  using (business_id = auth_business_id() or is_superadmin());

-- Redeem points: atomic debit with balance + tenant checks.
-- Returns the new balance. Idempotent per client_sale_id: a retry of
-- the same checkout attempt returns the current balance unchanged.
create or replace function redeem_loyalty_points(p_customer_id uuid, p_points numeric, p_client_sale_id uuid default null)
returns numeric
language plpgsql security definer set search_path = public as $$
declare
  v_business uuid;
  v_balance numeric;
  v_enabled boolean;
begin
  if p_points is null or p_points <= 0 then
    raise exception 'Points must be positive';
  end if;

  if p_client_sale_id is not null and exists (select 1 from loyalty_redemptions where client_sale_id = p_client_sale_id) then
    select loyalty_points into v_balance from customers where id = p_customer_id;
    return coalesce(v_balance, 0);
  end if;

  select business_id, loyalty_points into v_business, v_balance
  from customers where id = p_customer_id for update;
  if not found then raise exception 'Customer not found'; end if;

  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and v_business is distinct from auth_business_id() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  select loyalty_enabled into v_enabled from businesses where id = v_business;
  if not coalesce(v_enabled, false) then
    raise exception 'Loyalty program is not enabled for this business';
  end if;

  if coalesce(v_balance, 0) < p_points then
    raise exception 'Insufficient loyalty points (balance %)', coalesce(v_balance, 0);
  end if;

  update customers
     set loyalty_points = coalesce(loyalty_points, 0) - p_points
   where id = p_customer_id
   returning loyalty_points into v_balance;

  insert into loyalty_redemptions (business_id, customer_id, client_sale_id, points)
  values (v_business, p_customer_id, p_client_sale_id, p_points);

  return v_balance;
end;
$$;

grant execute on function redeem_loyalty_points(uuid, numeric, uuid) to authenticated;

-- Credit earn points for a sale exactly once (loyalty_credited flag).
-- Earn basis: amount paid excluding points tenders, in base currency.
create or replace function credit_sale_loyalty(p_sale_id uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_sale record;
  v_enabled boolean;
  v_per_unit numeric;
  v_paid_base numeric;
  v_earned numeric;
  v_balance numeric;
begin
  select * into v_sale from sales where id = p_sale_id for update;
  if not found then raise exception 'Sale not found'; end if;

  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and v_sale.business_id is distinct from auth_business_id() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  if v_sale.customer_id is null then
    return jsonb_build_object('earned', 0, 'balance', 0);
  end if;

  select loyalty_points into v_balance from customers where id = v_sale.customer_id;

  if v_sale.loyalty_credited then
    return jsonb_build_object('earned', 0, 'balance', coalesce(v_balance, 0), 'already_credited', true);
  end if;

  select loyalty_enabled, loyalty_earn_per_unit into v_enabled, v_per_unit
  from businesses where id = v_sale.business_id;

  if not coalesce(v_enabled, false) or coalesce(v_per_unit, 0) <= 0 then
    update sales set loyalty_credited = true where id = p_sale_id;
    return jsonb_build_object('earned', 0, 'balance', coalesce(v_balance, 0));
  end if;

  select coalesce(sum(amount_base), 0) into v_paid_base
  from payments where sale_id = p_sale_id and method <> 'loyalty_points';

  v_earned := floor(v_paid_base / v_per_unit);

  if v_earned > 0 then
    update customers
       set loyalty_points = coalesce(loyalty_points, 0) + v_earned
     where id = v_sale.customer_id
     returning loyalty_points into v_balance;
  end if;

  update sales set loyalty_earned = v_earned, loyalty_credited = true where id = p_sale_id;

  return jsonb_build_object('earned', v_earned, 'balance', coalesce(v_balance, 0));
end;
$$;

grant execute on function credit_sale_loyalty(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- Accounting period lock
-- ---------------------------------------------------------------------
create table if not exists accounting_periods (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  period_month date not null,               -- first day of the locked month
  locked_by uuid references app_users(id),
  locked_at timestamptz default now(),
  unique (business_id, period_month)
);

alter table accounting_periods enable row level security;

drop policy if exists accounting_periods_select on accounting_periods;
create policy accounting_periods_select on accounting_periods for select
  using (business_id = auth_business_id() or is_superadmin());
drop policy if exists accounting_periods_write on accounting_periods;
create policy accounting_periods_write on accounting_periods for all
  using (
    is_superadmin()
    or exists (
      select 1 from app_users
      where id = auth.uid() and business_id = accounting_periods.business_id
        and role in ('admin', 'accountant') and is_active = true
    )
  )
  with check (
    is_superadmin()
    or exists (
      select 1 from app_users
      where id = auth.uid() and business_id = accounting_periods.business_id
        and role in ('admin', 'accountant') and is_active = true
    )
  );

create or replace function assert_period_open()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_business uuid;
  v_date date;
  v_month date;
begin
  if TG_OP = 'DELETE' then
    if TG_TABLE_NAME = 'sales' then v_business := OLD.business_id; v_date := OLD.created_at::date;
    elsif TG_TABLE_NAME = 'expenses' then v_business := OLD.business_id; v_date := OLD.expense_date;
    elsif TG_TABLE_NAME = 'journal_entries' then v_business := OLD.business_id; v_date := OLD.entry_date;
    end if;
  else
    if TG_TABLE_NAME = 'sales' then v_business := NEW.business_id; v_date := coalesce(NEW.created_at, now())::date;
    elsif TG_TABLE_NAME = 'expenses' then v_business := NEW.business_id; v_date := NEW.expense_date;
    elsif TG_TABLE_NAME = 'journal_entries' then v_business := NEW.business_id; v_date := NEW.entry_date;
    end if;
  end if;

  if v_business is null or v_date is null then
    return coalesce(NEW, OLD);
  end if;

  v_month := date_trunc('month', v_date)::date;
  if exists (select 1 from accounting_periods where business_id = v_business and period_month = v_month) then
    raise exception 'Accounting period % is locked', to_char(v_month, 'Mon YYYY') using errcode = '42501';
  end if;

  return coalesce(NEW, OLD);
end;
$$;

drop trigger if exists trg_sales_period_open on sales;
create trigger trg_sales_period_open
  before insert or update or delete on sales
  for each row execute function assert_period_open();

drop trigger if exists trg_expenses_period_open on expenses;
create trigger trg_expenses_period_open
  before insert or update or delete on expenses
  for each row execute function assert_period_open();

drop trigger if exists trg_journal_period_open on journal_entries;
create trigger trg_journal_period_open
  before insert or update or delete on journal_entries
  for each row execute function assert_period_open();

-- ---------------------------------------------------------------------
-- Public receipt lookup: add loyalty fields + current customer balance
-- (replaces the v25 version; same whitelist discipline)
-- ---------------------------------------------------------------------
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
        'payment_status', s.payment_status, 'status', s.status,
        'loyalty_earned', s.loyalty_earned, 'loyalty_redeemed', s.loyalty_redeemed
      ) from sales s where s.id = v_sale_id
    ),
    'customer', (
      select jsonb_build_object('name', c.name, 'loyalty_points', c.loyalty_points)
      from customers c
      where c.id = (select customer_id from sales where id = v_sale_id)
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
