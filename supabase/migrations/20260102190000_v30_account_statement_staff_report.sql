-- =====================================================================
-- QWICKPOS — v30: Payment Account Report + Service Staff Report
--
-- 1. payment_account_statement(p_business_id, p_account, p_from, p_to)
--    Per-account statement from every source that moves an
--    operational balance: sales payments, expenses, supplier
--    payments, deposits and fund transfers. Postings mirror exactly
--    what the v28 balance-maintaining triggers/RPCs count (all
--    mapped payments/expenses/supplier payments; confirmed deposits;
--    completed transfers), so opening + flows = closing reconciles
--    with account_balances.balance:
--      opening = current balance − net of postings from p_from to now
--      closing = opening + net of postings in range
--    SECURITY INVOKER with explicit tenant filters (supplier_payments
--    has no business_id, so it is filtered through its supplier).
--
-- 2. service_staff_report(p_business_id, p_from, p_to)
--    Per staff member (active app_users): POS sales handled, revenue,
--    items, cash shifts worked, shift hours, cash variance, plus HRM
--    attendance days/hours for employees linked to a login
--    (employees.app_user_id = app_users.id).
-- =====================================================================

create or replace function payment_account_statement(
  p_business_id uuid,
  p_account text,
  p_from timestamptz,
  p_to timestamptz
)
returns jsonb
language plpgsql stable security invoker set search_path = public as $$
declare
  v_current numeric := 0;
  v_net_since_from numeric := 0;
  v_net_in_range numeric := 0;
  v_rows jsonb;
begin
  select coalesce(balance, 0) into v_current
  from account_balances
  where business_id = p_business_id and account_name = p_account;
  v_current := coalesce(v_current, 0);

  with postings as (
    -- Sales payments (mirrors sync_payment_balance: skip loyalty/credit)
    select p.created_at as entry_date, 'payment' as kind,
      'Sale payment ' || coalesce(s.sale_number, '') as description,
      p.amount_base as inflow, 0::numeric as outflow
    from payments p
    join sales s on s.id = p.sale_id
    where s.business_id = p_business_id
      and p.method not in ('loyalty_points', 'credit')
      and operational_account_for(p.method, p.provider) = p_account
    union all
    -- Expenses
    select e.created_at, 'expense',
      coalesce(e.category, 'Expense') || coalesce(' — ' || e.description, ''),
      0, coalesce(e.amount_base, e.amount)
    from expenses e
    where e.business_id = p_business_id
      and operational_account_for(e.payment_method) = p_account
    union all
    -- Supplier payments (no business_id column — via supplier)
    select sp.created_at, 'supplier_payment',
      'Payment to ' || coalesce(sup.name, 'supplier'),
      0, sp.amount
    from supplier_payments sp
    join suppliers sup on sup.id = sp.supplier_id
    where sup.business_id = p_business_id
      and operational_account_for(sp.method) = p_account
    union all
    -- Deposits (confirmed only: reversed ones were netted back)
    select d.created_at, 'deposit',
      'Deposit ' || coalesce(d.reference, ''),
      d.amount, 0
    from deposits d
    where d.business_id = p_business_id and d.account = p_account and d.status = 'confirmed'
    union all
    -- Fund transfers out (completed only: reversals set cancelled)
    select t.created_at, 'transfer_out',
      'Transfer to ' || t.to_account || coalesce(' (' || t.reference || ')', ''),
      0, t.amount + coalesce(t.fee, 0)
    from fund_transfers t
    where t.business_id = p_business_id and t.from_account = p_account and t.status = 'completed'
    union all
    -- Fund transfers in
    select t.created_at, 'transfer_in',
      'Transfer from ' || t.from_account || coalesce(' (' || t.reference || ')', ''),
      t.amount, 0
    from fund_transfers t
    where t.business_id = p_business_id and t.to_account = p_account and t.status = 'completed'
  )
  select
    coalesce(sum(inflow - outflow) filter (where entry_date >= p_from), 0),
    coalesce(sum(inflow - outflow) filter (where entry_date >= p_from and entry_date <= p_to), 0),
    coalesce(jsonb_agg(jsonb_build_object(
      'entry_date', entry_date, 'kind', kind, 'description', description,
      'inflow', inflow, 'outflow', outflow
    ) order by entry_date) filter (where entry_date >= p_from and entry_date <= p_to), '[]'::jsonb)
  into v_net_since_from, v_net_in_range, v_rows
  from postings;

  return jsonb_build_object(
    'account', p_account,
    'current_balance', v_current,
    'opening', v_current - v_net_since_from,
    'inflow', coalesce((select sum((r->>'inflow')::numeric) from jsonb_array_elements(v_rows) r), 0),
    'outflow', coalesce((select sum((r->>'outflow')::numeric) from jsonb_array_elements(v_rows) r), 0),
    'closing', (v_current - v_net_since_from) + v_net_in_range,
    'rows', v_rows
  );
end;
$$;

grant execute on function payment_account_statement(uuid, text, timestamptz, timestamptz) to authenticated;

create or replace function service_staff_report(
  p_business_id uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns table(
  staff_id uuid, staff_name text, role text,
  sales_count bigint, revenue numeric, items numeric,
  shifts bigint, shift_hours numeric, cash_variance numeric,
  attendance_days bigint, attendance_hours numeric
)
language sql stable security invoker set search_path = public as $$
  select au.id as staff_id, coalesce(au.full_name, au.email, 'Staff') as staff_name, au.role,
    coalesce(s.sales_count, 0), coalesce(s.revenue, 0), coalesce(s.items, 0),
    coalesce(sh.shifts, 0), coalesce(sh.shift_hours, 0), coalesce(sh.cash_variance, 0),
    coalesce(att.days, 0), coalesce(att.hours, 0)
  from app_users au
  left join (
    select sa.cashier_id,
      count(*) as sales_count,
      sum(sa.grand_total_base) as revenue,
      coalesce(sum(items.qty), 0) as items
    from sales sa
    left join (select si.sale_id, sum(si.quantity) as qty from sale_items si group by si.sale_id) items
      on items.sale_id = sa.id
    where sa.business_id = p_business_id and sa.status not in ('voided', 'held')
      and sa.sale_type <> 'quotation'
      and sa.created_at >= p_from and sa.created_at <= p_to
    group by sa.cashier_id
  ) s on s.cashier_id = au.id
  left join (
    select cs.cashier_id,
      count(*) as shifts,
      sum(extract(epoch from (coalesce(cs.closed_at, now()) - cs.opened_at)) / 3600) as shift_hours,
      sum(coalesce(cs.variance, 0)) as cash_variance
    from cash_shifts cs
    where cs.business_id = p_business_id
      and cs.opened_at >= p_from and cs.opened_at <= p_to
    group by cs.cashier_id
  ) sh on sh.cashier_id = au.id
  left join (
    select e.app_user_id,
      count(*) as days,
      sum(coalesce(a.hours_worked, 0)) as hours
    from attendance a
    join employees e on e.id = a.employee_id
    where a.business_id = p_business_id and e.app_user_id is not null
      and a.date >= p_from::date and a.date <= p_to::date
    group by e.app_user_id
  ) att on att.app_user_id = au.id
  where au.business_id = p_business_id and au.is_active = true
  order by coalesce(s.revenue, 0) desc, staff_name;
$$;

grant execute on function service_staff_report(uuid, timestamptz, timestamptz) to authenticated;
