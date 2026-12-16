-- =====================================================================
-- QWICKPOS — v29: Customer/price groups, cash shifts, sales agents &
-- commissions, expense categories, held-draft & import correctness,
-- warranties, role permissions, and report RPCs.
--
-- 1. Customer groups (segment customers, optionally linked to a price
--    group) + price groups (named % adjustment to selling price, with
--    optional per-product price overrides). POS reprices the cart when
--    a customer is attached: override > group adjustment > list price.
-- 2. Cash shifts (open/close per cashier with expected-cash & variance)
--    — the register cash-up that underpins the Register Report. Sales
--    carry shift_id; close_cash_shift computes expected cash from the
--    shift's cash payments.
-- 3. Sales agents + commissions: sales.agent_id accrues a commission
--    row (trigger, idempotent per sale) at the agent's rate on the
--    grand total base; payouts are marked paid from the UI.
-- 4. Expense categories table (was a hardcoded dropdown) + expenses
--    .category_id (text category kept for compatibility).
-- 5. Held drafts made real: apply_sale_stock now skips held sales (and
--    imported opening sales) so parking a cart never deducts stock.
--    Imported sales (source='imported') are also excluded from GL
--    posting, payment-to-GL, and operational balance sync — they are
--    opening history, not new transactions.
-- 6. Warranties: products.warranty_months + warranty_registrations
--    auto-created from POS sales of warrantied products.
-- 7. Role permissions persisted per role (business_id, role,
--    permissions jsonb array of module keys) — Settings checkboxes
--    previously saved nowhere; the shell hides modules not granted
--    (admin/superadmin always full access, no row = no restriction).
-- 8. Deliveries gain carrier_name / tracking_number (shipments).
-- 9. Report RPCs: purchases_by_product, sales_by_agent,
--    sales_by_customer_group, trending_products.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Price groups, customer groups, per-product overrides
-- ---------------------------------------------------------------------
create table if not exists price_groups (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  name text not null,
  adjustment_pct numeric(18,2) not null default 0,
  is_default boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, name)
);

create unique index if not exists uq_price_groups_default
  on price_groups (business_id) where is_default;

create table if not exists customer_groups (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  name text not null,
  description text,
  discount_pct numeric(18,2) not null default 0,
  price_group_id uuid references price_groups(id) on delete set null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, name)
);

create table if not exists product_price_group_prices (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade,
  price_group_id uuid not null references price_groups(id) on delete cascade,
  price numeric(18,2) not null,
  created_at timestamptz not null default now(),
  unique (product_id, price_group_id)
);

alter table customers add column if not exists group_id uuid references customer_groups(id) on delete set null;
alter table customers add column if not exists price_group_id uuid references price_groups(id) on delete set null;

-- ---------------------------------------------------------------------
-- 2. Cash shifts
-- ---------------------------------------------------------------------
create table if not exists cash_shifts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  branch_id uuid references branches(id),
  cashier_id uuid references app_users(id),
  opening_float numeric(18,2) not null default 0,
  expected_cash numeric(18,2),
  counted_cash numeric(18,2),
  variance numeric(18,2),
  status text not null default 'open' check (status in ('open', 'closed')),
  notes text,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists uq_cash_shifts_one_open
  on cash_shifts (cashier_id) where status = 'open' and cashier_id is not null;

create index if not exists idx_cash_shifts_business on cash_shifts(business_id, opened_at desc);

alter table sales add column if not exists shift_id uuid references cash_shifts(id) on delete set null;

-- ---------------------------------------------------------------------
-- 3. Sales agents & commissions
-- ---------------------------------------------------------------------
create table if not exists sales_agents (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  name text not null,
  phone text,
  email text,
  code text,
  commission_pct numeric(18,2) not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists commissions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  sale_id uuid not null unique references sales(id) on delete cascade,
  agent_id uuid not null references sales_agents(id) on delete cascade,
  amount numeric(18,2) not null default 0,
  rate_pct numeric(18,2) not null default 0,
  status text not null default 'pending' check (status in ('pending', 'paid', 'cancelled')),
  paid_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_commissions_biz_status on commissions(business_id, status, created_at desc);

alter table sales add column if not exists agent_id uuid references sales_agents(id) on delete set null;
create index if not exists idx_sales_agent on sales(business_id, agent_id, created_at desc);

-- ---------------------------------------------------------------------
-- 4. Expense categories
-- ---------------------------------------------------------------------
create table if not exists expense_categories (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, name)
);

alter table expenses add column if not exists category_id uuid references expense_categories(id) on delete set null;

insert into expense_categories (business_id, name)
select b.id, cat.name
from businesses b
cross join (values ('Rent'), ('Utilities'), ('Salaries'), ('Transport'), ('Airtime/Data'), ('Supplies'), ('Repairs & Maintenance'), ('Marketing'), ('Other')) as cat(name)
on conflict (business_id, name) do nothing;

-- ---------------------------------------------------------------------
-- 6. Warranties
-- ---------------------------------------------------------------------
alter table products add column if not exists warranty_months int not null default 0;

create table if not exists warranty_registrations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  customer_id uuid references customers(id) on delete set null,
  sale_id uuid references sales(id) on delete set null,
  product_id uuid references products(id) on delete cascade,
  serial_number text,
  start_date date not null default current_date,
  expires_at date not null,
  status text not null default 'active' check (status in ('active', 'claimed', 'expired')),
  notes text,
  created_at timestamptz not null default now()
);

create index if not exists idx_warranties_biz_expiry on warranty_registrations(business_id, expires_at);

-- ---------------------------------------------------------------------
-- 7. Role permissions
-- ---------------------------------------------------------------------
create table if not exists role_permissions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  role text not null,
  permissions jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, role)
);

-- ---------------------------------------------------------------------
-- 8. Shipment tracking on deliveries
-- ---------------------------------------------------------------------
alter table deliveries add column if not exists carrier_name text;
alter table deliveries add column if not exists tracking_number text;

-- ---------------------------------------------------------------------
-- RLS for all new tables (tenant isolation; superadmin bypass)
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['price_groups','customer_groups','product_price_group_prices','cash_shifts','sales_agents','commissions','expense_categories','warranty_registrations','role_permissions']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists business_isolation_%I on %I', t, t);
    execute format('create policy business_isolation_%I on %I for all using (business_id = auth_business_id() or is_superadmin()) with check (business_id = auth_business_id() or is_superadmin())', t, t);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 5a. Stock trigger: skip held drafts & imported opening sales
-- ---------------------------------------------------------------------
create or replace function apply_sale_stock() returns trigger as $$
declare
  v_branch uuid;
  v_business uuid;
  v_sale_type text;
  v_status text;
  v_source text;
begin
  select branch_id, business_id, sale_type, status, source
    into v_branch, v_business, v_sale_type, v_status, v_source
    from sales where id = new.sale_id;

  if v_sale_type = 'quotation' or v_status = 'held' or coalesce(v_source, 'pos') = 'imported' then
    return new;
  end if;

  insert into product_stock (product_id, branch_id, quantity)
  values (new.product_id, v_branch, -new.quantity)
  on conflict (product_id, branch_id)
  do update set quantity = product_stock.quantity - new.quantity;

  insert into stock_movements (business_id, branch_id, product_id, type, quantity, reference, created_at)
  values (v_business, v_branch, new.product_id, 'sale', new.quantity, new.sale_id::text, now());

  return new;
end;
$$ language plpgsql security definer;

-- ---------------------------------------------------------------------
-- 5b. GL / balance-sync exclusion for imported opening sales
-- ---------------------------------------------------------------------
drop trigger if exists trg_post_sale_to_gl on sales;
create trigger trg_post_sale_to_gl
  after insert on sales
  for each row
  when (new.status = 'completed' and new.sale_type <> 'quotation' and coalesce(new.source, 'pos') <> 'imported')
  execute function post_sale_to_gl();

create or replace function post_payment_to_gl()
returns trigger as $$
declare
  v_journal_id uuid;
  v_journal_num text;
  v_cash_account uuid;
  v_ar_account uuid;
  v_sale_number text;
  v_source text;
begin
  if NEW.method = 'loyalty_points' then
    return NEW;
  end if;

  select sale_number, source into v_sale_number, v_source from sales where id = NEW.sale_id;
  if coalesce(v_source, 'pos') = 'imported' then
    return NEW;
  end if;

  v_journal_num := 'JE-PMT-' || to_char(NEW.created_at, 'YYYYMMDD') || '-' || v_sale_number;

  select id into v_cash_account from chart_of_accounts where account_code = '1-1000' limit 1;
  select id into v_ar_account from chart_of_accounts where account_code = '1-1020' limit 1;

  insert into journal_entries (business_id, journal_number, entry_date, description,
    reference_type, reference_id, reference_number, created_by)
  values ((select business_id from sales where id = NEW.sale_id), v_journal_num,
    NEW.created_at::date, 'Payment received for ' || v_sale_number,
    'payment', NEW.id, v_sale_number, NEW.received_by)
  returning id into v_journal_id;

  insert into journal_entry_lines (journal_entry_id, account_id, debit, credit, description) values
    (v_journal_id, v_cash_account, NEW.amount_base, 0, 'Payment received ' || v_sale_number),
    (v_journal_id, v_ar_account, 0, NEW.amount_base, 'Receipt for ' || v_sale_number);

  return NEW;
end;
$$ language plpgsql;

create or replace function sync_payment_balance()
returns trigger
language plpgsql set search_path = public as $$
declare
  v_source text;
begin
  if NEW.method in ('loyalty_points', 'credit') then return NEW; end if;
  select source into v_source from sales where id = NEW.sale_id;
  if coalesce(v_source, 'pos') = 'imported' then return NEW; end if;
  perform apply_operational_balance(
    (select business_id from sales where id = NEW.sale_id),
    operational_account_for(NEW.method, NEW.provider),
    NEW.amount_base);
  return NEW;
end;
$$;

-- ---------------------------------------------------------------------
-- 3b. Commission accrual trigger (insert + held->completed conversion)
-- ---------------------------------------------------------------------
create or replace function credit_sale_commission()
returns trigger
language plpgsql set search_path = public as $$
declare
  v_rate numeric;
begin
  if NEW.agent_id is null
     or NEW.status <> 'completed'
     or NEW.sale_type = 'quotation'
     or coalesce(NEW.source, 'pos') = 'imported' then
    return NEW;
  end if;
  select commission_pct into v_rate from sales_agents where id = NEW.agent_id;
  if v_rate is null or v_rate <= 0 then return NEW; end if;
  insert into commissions (business_id, sale_id, agent_id, amount, rate_pct, status)
  values (NEW.business_id, NEW.id, NEW.agent_id,
    round(coalesce(NEW.grand_total_base, 0) * v_rate / 100, 2), v_rate, 'pending')
  on conflict (sale_id) do nothing;
  return NEW;
end;
$$;

drop trigger if exists trg_credit_sale_commission on sales;
create trigger trg_credit_sale_commission
  after insert or update of status, agent_id on sales
  for each row execute function credit_sale_commission();

-- ---------------------------------------------------------------------
-- 2b. Cash shift RPCs
-- ---------------------------------------------------------------------
create or replace function open_cash_shift(p_opening_float numeric default 0, p_branch_id uuid default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_biz uuid;
  v_branch uuid;
  v_id uuid;
begin
  if coalesce(auth.role(), '') = 'service_role' or is_superadmin() then
    v_biz := auth_business_id();
  elsif exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager', 'cashier') and is_active = true) then
    v_biz := auth_business_id();
  else
    raise exception 'Not authorized: opening a shift requires admin, manager or cashier role' using errcode = '42501';
  end if;
  if v_biz is null then raise exception 'Business context required'; end if;
  if exists (select 1 from cash_shifts where cashier_id = auth.uid() and status = 'open') then
    raise exception 'You already have an open shift';
  end if;
  v_branch := coalesce(p_branch_id, (select branch_id from app_users where id = auth.uid()));
  insert into cash_shifts (business_id, branch_id, cashier_id, opening_float, status)
  values (v_biz, v_branch, auth.uid(), coalesce(p_opening_float, 0), 'open')
  returning id into v_id;
  return v_id;
end;
$$;

grant execute on function open_cash_shift(numeric, uuid) to authenticated;

create or replace function close_cash_shift(p_shift_id uuid, p_counted_cash numeric, p_notes text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_shift record;
  v_expected numeric;
  v_variance numeric;
begin
  select * into v_shift from cash_shifts where id = p_shift_id for update;
  if not found then raise exception 'Shift not found'; end if;
  if v_shift.status <> 'open' then raise exception 'Shift is already closed'; end if;
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if v_shift.business_id is distinct from auth_business_id()
       or not exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager', 'cashier') and is_active = true) then
      raise exception 'Not authorized: closing shifts requires admin, manager or cashier role' using errcode = '42501';
    end if;
  end if;

  select coalesce(sum(p.amount_base), 0) into v_expected
  from payments p
  join sales s on s.id = p.sale_id
  where s.shift_id = p_shift_id and s.status = 'completed' and p.method = 'cash';

  v_expected := coalesce(v_shift.opening_float, 0) + coalesce(v_expected, 0);
  v_variance := coalesce(p_counted_cash, 0) - v_expected;

  update cash_shifts
  set status = 'closed', counted_cash = p_counted_cash, expected_cash = v_expected,
      variance = v_variance, closed_at = now(), notes = coalesce(p_notes, notes)
  where id = p_shift_id;

  return jsonb_build_object(
    'opening_float', coalesce(v_shift.opening_float, 0),
    'expected_cash', v_expected,
    'counted_cash', coalesce(p_counted_cash, 0),
    'variance', v_variance
  );
end;
$$;

grant execute on function close_cash_shift(uuid, numeric, text) to authenticated;

-- ---------------------------------------------------------------------
-- 9. Report RPCs
-- ---------------------------------------------------------------------
create or replace function purchases_by_product(p_business_id uuid, p_from timestamptz, p_to timestamptz, p_limit int default null)
returns table(product_id uuid, product_name text, qty numeric, total_cost numeric, orders bigint)
language sql stable security invoker set search_path = public as $$
  select poi.product_id, p.name as product_name,
    sum(poi.quantity) as qty,
    sum(poi.quantity * poi.unit_cost) as total_cost,
    count(distinct poi.po_id) as orders
  from purchase_order_items poi
  join purchase_orders po on po.id = poi.po_id
  left join products p on p.id = poi.product_id
  where po.business_id = p_business_id and po.status <> 'cancelled'
    and po.created_at >= p_from and po.created_at <= p_to
  group by poi.product_id, p.name
  order by total_cost desc
  limit p_limit;
$$;

create or replace function sales_by_agent(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(agent_id uuid, agent_name text, commission_pct numeric, sales_count bigint, revenue numeric, commission_amount numeric, paid_amount numeric)
language sql stable security invoker set search_path = public as $$
  select c.agent_id, a.name as agent_name, a.commission_pct,
    count(distinct c.sale_id) as sales_count,
    coalesce(sum(s.grand_total_base), 0) as revenue,
    coalesce(sum(c.amount), 0) as commission_amount,
    coalesce(sum(c.amount) filter (where c.status = 'paid'), 0) as paid_amount
  from commissions c
  join sales_agents a on a.id = c.agent_id
  left join sales s on s.id = c.sale_id
  where c.business_id = p_business_id
    and c.created_at >= p_from and c.created_at <= p_to
  group by c.agent_id, a.name, a.commission_pct
  order by commission_amount desc;
$$;

create or replace function sales_by_customer_group(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(group_id uuid, group_name text, customers bigint, txn_count bigint, revenue numeric)
language sql stable security invoker set search_path = public as $$
  select cg.id as group_id, coalesce(cg.name, 'Ungrouped') as group_name,
    count(distinct s.customer_id) as customers,
    count(*)::bigint as txn_count,
    coalesce(sum(s.grand_total_base), 0) as revenue
  from sales s
  left join customers cu on cu.id = s.customer_id
  left join customer_groups cg on cg.id = cu.group_id
  where s.business_id = p_business_id and s.status not in ('voided', 'held')
    and s.sale_type <> 'quotation'
    and s.created_at >= p_from and s.created_at <= p_to
  group by cg.id, cg.name
  order by revenue desc;
$$;

create or replace function trending_products(p_business_id uuid, p_from timestamptz, p_to timestamptz, p_limit int default 50)
returns table(product_id uuid, product_name text, qty_current numeric, revenue_current numeric, qty_prev numeric, revenue_prev numeric, growth_pct numeric)
language sql stable security invoker set search_path = public as $$
  with classified as (
    select si.product_id, si.product_name,
      coalesce(sum(si.quantity) filter (where s.created_at >= p_from), 0) as qty_cur,
      coalesce(sum(si.line_total * coalesce(s.exchange_rate, 1)) filter (where s.created_at >= p_from), 0) as rev_cur,
      coalesce(sum(si.quantity) filter (where s.created_at < p_from), 0) as qty_prev,
      coalesce(sum(si.line_total * coalesce(s.exchange_rate, 1)) filter (where s.created_at < p_from), 0) as rev_prev
    from sale_items si
    join sales s on s.id = si.sale_id
    where s.business_id = p_business_id and s.status not in ('voided', 'held')
      and s.sale_type <> 'quotation'
      and s.created_at >= p_from - (p_to - p_from)
      and s.created_at <= p_to
    group by si.product_id, si.product_name
  )
  select product_id, product_name, qty_cur, rev_cur, qty_prev, rev_prev,
    case when qty_prev > 0 then (qty_cur - qty_prev) / qty_prev * 100 else null end as growth_pct
  from classified
  order by rev_cur desc
  limit p_limit;
$$;

grant execute on function purchases_by_product(uuid, timestamptz, timestamptz, int) to authenticated;
grant execute on function sales_by_agent(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function sales_by_customer_group(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function trending_products(uuid, timestamptz, timestamptz, int) to authenticated;

-- Aggregate exclusion: held drafts are not sales yet.
-- Body-identical copies of the v23 functions with the status filter
-- widened to exclude held (derived from the v23 definitions above).
-- Daily series (zero-filled calendar days) for charts/trends.
create or replace function sales_daily_series(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(day date, revenue numeric, orders bigint, discount numeric, vat numeric, items numeric, paid_amount numeric, returns_amount numeric, returns_count bigint)
language sql stable security invoker set search_path = public as $$
  with days as (
    select generate_series(date_trunc('day', p_from)::date, date_trunc('day', p_to)::date, interval '1 day')::date as day
  ), sales_agg as (
    select date_trunc('day', s.created_at)::date as day,
      sum(s.grand_total_base) as revenue,
      count(*) as orders,
      sum(s.discount_total * coalesce(s.exchange_rate, 1)) as discount,
      sum(s.vat_total * coalesce(s.exchange_rate, 1)) as vat,
      coalesce(sum(items.qty), 0) as items,
      coalesce(sum(pays.amt), 0) as paid_amount
    from sales s
    left join (select si.sale_id, sum(si.quantity) as qty from sale_items si group by si.sale_id) items
      on items.sale_id = s.id
    left join (select p.sale_id, sum(p.amount_base) as amt from payments p group by p.sale_id) pays
      on pays.sale_id = s.id
    where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
      and s.created_at >= p_from and s.created_at <= p_to
    group by 1
  ), returns_agg as (
    -- Completed/approved returns only: pending/rejected returns are not
    -- yet refunds (the old client-side returnsMap counted every status;
    -- the dashboard's returns-count KPI already filtered to these).
    select date_trunc('day', created_at)::date as day, sum(refund_amount) as amt, count(*) as cnt
    from sales_returns
    where business_id = p_business_id and status in ('completed', 'approved')
      and created_at >= p_from and created_at <= p_to
    group by 1
  )
  select d.day,
    coalesce(s.revenue, 0), coalesce(s.orders, 0), coalesce(s.discount, 0), coalesce(s.vat, 0),
    coalesce(s.items, 0), coalesce(s.paid_amount, 0), coalesce(r.amt, 0), coalesce(r.cnt, 0)
  from days d
  left join sales_agg s on s.day = d.day
  left join returns_agg r on r.day = d.day
  order by d.day;
$$;

-- Headline totals for a window (jsonb for easy client consumption).
create or replace function sales_summary(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language sql stable security invoker set search_path = public as $$
  with base as (
    select s.* from sales s
    where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
      and s.created_at >= p_from and s.created_at <= p_to
  ), item_agg as (
    select
      coalesce(sum(si.quantity), 0) as items_sold,
      coalesce(sum(si.quantity * coalesce(si.cost_price, p.cost_price, 0)), 0) as cogs,
      coalesce(sum(si.line_total * coalesce(b.exchange_rate, 1)), 0) as line_revenue_base,
      coalesce(sum(greatest(si.quantity * si.unit_price - si.line_total, 0) * coalesce(b.exchange_rate, 1)), 0) as line_discount
    from sale_items si
    join base b on b.id = si.sale_id
    left join products p on p.id = si.product_id
  ), pay_agg as (
    select coalesce(sum(pay.amount_base), 0) as paid_amount
    from payments pay join base b on b.id = pay.sale_id
  )
  select jsonb_build_object(
    'total_sales', coalesce((select sum(grand_total_base) from base), 0),
    'total_vat', coalesce((select sum(vat_total * coalesce(exchange_rate, 1)) from base), 0),
    'total_discount', coalesce((select sum(discount_total * coalesce(exchange_rate, 1)) from base), 0),
    'txn_count', (select count(*) from base),
    'items_sold', (select items_sold from item_agg),
    'line_discount', (select line_discount from item_agg),
    'cogs', (select cogs from item_agg),
    'gross_profit', coalesce((select line_revenue_base from item_agg), 0) - coalesce((select cogs from item_agg), 0),
    'unique_customers', (select count(distinct customer_id) from base where customer_id is not null),
    'with_customer_count', (select count(*) from base where customer_id is not null),
    'paid_amount', (select paid_amount from pay_agg),
    'paid_count', (select count(*) from base where payment_status = 'paid'),
    'credit_count', (select count(*) from base where payment_status = 'credit')
  );
$$;

-- Per-product qty/revenue/cost (p_sort: 'qty' | 'revenue'; p_limit null = all).
create or replace function sales_by_product(p_business_id uuid, p_from timestamptz, p_to timestamptz, p_limit int default null, p_sort text default 'revenue')
returns table(product_id uuid, product_name text, qty numeric, revenue numeric, cost numeric)
language sql stable security invoker set search_path = public as $$
  select si.product_id, si.product_name,
    sum(si.quantity) as qty,
    sum(si.line_total * coalesce(s.exchange_rate, 1)) as revenue,
    sum(si.quantity * coalesce(si.cost_price, p.cost_price, 0)) as cost
  from sale_items si
  join sales s on s.id = si.sale_id
  left join products p on p.id = si.product_id
  where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
    and s.created_at >= p_from and s.created_at <= p_to
  group by si.product_id, si.product_name
  order by
    case when p_sort = 'qty' then sum(si.quantity) end desc nulls last,
    sum(si.line_total * coalesce(s.exchange_rate, 1)) desc
  limit p_limit;
$$;

create or replace function sales_by_payment_method(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(method text, amount numeric, payment_count bigint)
language sql stable security invoker set search_path = public as $$
  select pay.method, sum(pay.amount_base) as amount, count(*) as payment_count
  from payments pay
  join sales s on s.id = pay.sale_id
  where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
    and s.created_at >= p_from and s.created_at <= p_to
  group by pay.method
  order by amount desc;
$$;

create or replace function sales_by_cashier(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(cashier_id uuid, cashier_name text, txns bigint, revenue numeric, items numeric)
language sql stable security invoker set search_path = public as $$
  select s.cashier_id, coalesce(au.full_name, 'Unknown') as cashier_name,
    count(*) as txns, sum(s.grand_total_base) as revenue,
    coalesce(sum(items.qty), 0) as items
  from sales s
  left join app_users au on au.id = s.cashier_id
  left join (select si.sale_id, sum(si.quantity) as qty from sale_items si group by si.sale_id) items
    on items.sale_id = s.id
  where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
    and s.created_at >= p_from and s.created_at <= p_to
  group by s.cashier_id, au.full_name
  order by revenue desc;
$$;

create or replace function sales_by_branch(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(branch_id uuid, branch_name text, txns bigint, revenue numeric, vat numeric, paid_count bigint, credit_count bigint)
language sql stable security invoker set search_path = public as $$
  select s.branch_id, coalesce(b.name, 'Main Branch') as branch_name,
    count(*) as txns,
    sum(s.grand_total_base) as revenue,
    sum(s.vat_total * coalesce(s.exchange_rate, 1)) as vat,
    count(*) filter (where s.payment_status = 'paid') as paid_count,
    count(*) filter (where s.payment_status = 'credit') as credit_count
  from sales s
  left join branches b on b.id = s.branch_id
  where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
    and s.created_at >= p_from and s.created_at <= p_to
  group by s.branch_id, b.name
  order by revenue desc;
$$;

create or replace function sales_by_customer(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(customer_id uuid, txn_count bigint, total numeric, first_at timestamptz, last_at timestamptz)
language sql stable security invoker set search_path = public as $$
  select s.customer_id, count(*) as txn_count, sum(s.grand_total_base) as total,
    min(s.created_at) as first_at, max(s.created_at) as last_at
  from sales s
  where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
    and s.created_at >= p_from and s.created_at <= p_to
  group by s.customer_id
  order by total desc;
$$;

-- VAT by tax category from stored per-line vat_amount snapshots
-- (rate-derived fallback for legacy rows without a snapshot).
create or replace function tax_by_category(p_business_id uuid, p_from timestamptz, p_to timestamptz)
returns table(code text, items bigint, qty numeric, net numeric, vat numeric, gross numeric)
language sql stable security invoker set search_path = public as $$
  with lines as (
    select coalesce(si.tax_category_code, 'VAT') as code,
      si.quantity,
      si.line_total * coalesce(s.exchange_rate, 1) as gross_base,
      coalesce(si.vat_amount * coalesce(s.exchange_rate, 1),
        case when coalesce(tc.rate, 0) > 0
          then si.line_total * coalesce(s.exchange_rate, 1) * tc.rate / (100 + tc.rate)
          else 0 end) as vat_base
    from sale_items si
    join sales s on s.id = si.sale_id
    left join tax_categories tc on tc.code = coalesce(si.tax_category_code, 'VAT')
    where s.business_id = p_business_id and s.status not in ('voided', 'held') and s.sale_type <> 'quotation'
      and s.created_at >= p_from and s.created_at <= p_to
  )
  select code, count(*)::bigint as items, sum(quantity) as qty,
    sum(gross_base) - sum(vat_base) as net,
    sum(vat_base) as vat,
    sum(gross_base) as gross
  from lines
  group by code
  order by vat desc;
$$;

grant execute on function sales_daily_series(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function sales_summary(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function sales_by_product(uuid, timestamptz, timestamptz, int, text) to authenticated;
grant execute on function sales_by_payment_method(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function sales_by_cashier(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function sales_by_branch(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function sales_by_customer(uuid, timestamptz, timestamptz) to authenticated;
grant execute on function tax_by_category(uuid, timestamptz, timestamptz) to authenticated;
