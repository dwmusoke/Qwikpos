-- =====================================================================
-- QWICKPOS — v23: Server-side sales aggregation RPCs (Phase 2 scale)
--
-- Dashboard / BI / Reports previously fetched up to 90 days of full
-- sales rows (with items + payments embedded) and aggregated in the
-- browser. At supermarket volumes that is 100k+ rows in client memory
-- and freezes low-end devices. These functions compute the same
-- aggregates in Postgres and return summaries/series only.
--
-- Conventions (consistent across all functions):
--   * Tenant filter: business_id = p_business_id (RLS also applies —
--     SECURITY INVOKER, so a caller only ever sees own-tenant rows).
--   * Sales filter: status <> 'voided' AND sale_type <> 'quotation'.
--   * Money in base currency: sale-currency amounts are converted with
--     the sale's stored exchange_rate; amount_base columns used as-is.
--   * Cost: sale_items.cost_price snapshot (v18) when present, else the
--     product's current cost_price — same fallback the clients used.
--   * gross_profit here = Σ(line_total×fx) − COGS (line-level margin),
--     whereas clients previously mixed currencies in places; SQL is
--     consistently base-currency now.
-- =====================================================================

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
    where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
    where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
  where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
  where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
  where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
  where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
  where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
    where s.business_id = p_business_id and s.status <> 'voided' and s.sale_type <> 'quotation'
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
