-- =====================================================================
-- QWICKPOS — v28: Atomic fund transfers & deposits (balances + GL)
--
-- Previously the Accounting UI inserted the transfer/deposit row and
-- then updated account_balances from a stale client snapshot in
-- separate unchecked calls: no transaction, no insufficient-funds
-- check, no role restriction, no GL posting, and silent strategy on
-- any mid-sequence failure. This migration wires them properly:
--
-- 1. make_fund_transfer / record_deposit / reverse_fund_transfer /
--    reverse_deposit RPCs: single transaction (row + both balances),
--    tenant + role guards (transfers & reversals: admin/manager;
--    deposits: admin/manager/cashier; superadmin/service_role
--    bypass), insufficient-funds checks, and transfer-fee journals
--    (Dr 5-2070 Bank Charges / Cr 1-1000 — the GL has one Cash & Bank
--    control account, so principal moves are internal and need no
--    GL entry; deposits likewise are internal cash→bank moves whose
--    cash leg was already debited to GL 1-1000 by post_payment_to_gl).
--
-- 2. Operational balance sync triggers: sales payments credit,
--    expenses and supplier payments debit the mapped operational
--    account (cash / bank_main / mobile_money_mtn|airtel), so
--    account_balances reflect real flow instead of only manual
--    transfers/deposits. Loyalty-points tenders and credit sales
--    never touch cash accounts. post_payment_to_gl also learnt to
--    skip loyalty_points tenders (they are not cash receipts — this
--    was a latent GL bug from v27).
--
-- 3. Period lock extended: assert_period_open now also covers
--    fund_transfers (created_at) and deposits (deposit_date), closing
--    the backdated-deposit bypass of locked months.
--
-- 4. OPTIONAL one-time alignment block at the bottom (commented out):
--    recomputes operational balances from payment history. Review
--    the numbers, then uncomment and run ONCE before relying on the
--    Account Balances tab. Do not re-run after new postings exist.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------
create or replace function operational_account_for(p_method text, p_provider text default null)
returns text
language sql immutable as $$
  select case
    when lower(coalesce(p_method, '')) = 'cash' then 'cash'
    when lower(coalesce(p_method, '')) = 'mobile_money' then
      case when lower(coalesce(p_provider, '')) like '%airtel%' then 'mobile_money_airtel' else 'mobile_money_mtn' end
    when lower(coalesce(p_method, '')) in ('bank', 'card', 'bank_transfer') then 'bank_main'
    else null
  end;
$$;

create or replace function apply_operational_balance(p_business uuid, p_account text, p_delta numeric)
returns void
language plpgsql set search_path = public as $$
declare
  v_type text;
  v_ccy text;
begin
  if p_business is null or p_account is null or coalesce(p_delta, 0) = 0 then return; end if;
  select base_currency into v_ccy from businesses where id = p_business;
  v_type := case
    when p_account = 'cash' then 'cash'
    when p_account like 'bank%' then 'bank'
    when p_account like 'mobile_money%' then 'mobile_money'
    else 'other' end;
  insert into account_balances (business_id, account_name, account_type, balance, currency_code, last_updated)
  values (p_business, p_account, v_type, p_delta, coalesce(v_ccy, 'UGX'), now())
  on conflict (business_id, account_name) do update
    set balance = account_balances.balance + excluded.balance, last_updated = now();
end;
$$;

-- Resolve a GL control account preferring the business's own copy.
create or replace function gl_account_for(p_business uuid, p_code text)
returns uuid
language sql stable set search_path = public as $$
  select id from chart_of_accounts
  where account_code = p_code and (business_id = p_business or business_id is null)
  order by (business_id is not null) desc
  limit 1;
$$;

-- ---------------------------------------------------------------------
-- 1. Atomic transfer/deposit RPCs
-- ---------------------------------------------------------------------
create or replace function make_fund_transfer(
  p_from text, p_to text, p_amount numeric,
  p_fee numeric default 0, p_reference text default null, p_notes text default null
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_biz uuid;
  v_from_id uuid;
  v_to_id uuid;
  v_from_bal numeric;
  v_fee numeric := coalesce(p_fee, 0);
  v_new_id uuid;
  v_je uuid;
  v_bank_charges uuid;
  v_cash_acct uuid;
begin
  if coalesce(auth.role(), '') = 'service_role' or is_superadmin() then
    v_biz := auth_business_id();
  elsif exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager') and is_active = true) then
    v_biz := auth_business_id();
  else
    raise exception 'Not authorized: fund transfers require admin or manager role' using errcode = '42501';
  end if;
  if v_biz is null then raise exception 'Business context required'; end if;

  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be positive'; end if;
  if v_fee < 0 then raise exception 'Fee cannot be negative'; end if;
  if p_from = p_to then raise exception 'Cannot transfer to the same account'; end if;

  select id, balance into v_from_id, v_from_bal from account_balances
  where business_id = v_biz and account_name = p_from for update;
  if not found then raise exception 'Source account not found: %', p_from; end if;
  if coalesce(v_from_bal, 0) < p_amount + v_fee then
    raise exception 'Insufficient funds in % (balance %)', p_from, coalesce(v_from_bal, 0);
  end if;

  select id into v_to_id from account_balances
  where business_id = v_biz and account_name = p_to for update;
  if not found then raise exception 'Destination account not found: %', p_to; end if;

  insert into fund_transfers (business_id, branch_id, from_account, to_account, amount, fee, exchange_rate, reference, notes, status, initiated_by)
  values (v_biz, (select branch_id from app_users where id = auth.uid()), p_from, p_to, p_amount, v_fee, 1, p_reference, p_notes, 'completed', auth.uid())
  returning id into v_new_id;

  update account_balances set balance = balance - (p_amount + v_fee), last_updated = now() where id = v_from_id;
  update account_balances set balance = balance + p_amount, last_updated = now() where id = v_to_id;

  -- Fee hits the GL (principal is an internal move within 1-1000).
  if v_fee > 0 then
    v_bank_charges := gl_account_for(v_biz, '5-2070');
    v_cash_acct := gl_account_for(v_biz, '1-1000');
    if v_bank_charges is not null and v_cash_acct is not null then
      insert into journal_entries (business_id, journal_number, entry_date, description, reference_type, reference_id, reference_number, created_by)
      values (v_biz, fn_next_journal_number(v_biz), current_date, 'Transfer fee ' || p_from || ' to ' || p_to,
        'transfer', v_new_id, p_reference, auth.uid())
      returning id into v_je;
      insert into journal_entry_lines (journal_entry_id, account_id, debit, credit, description) values
        (v_je, v_bank_charges, v_fee, 0, 'Fund transfer fee'),
        (v_je, v_cash_acct, 0, v_fee, 'Fund transfer fee');
    end if;
  end if;

  return v_new_id;
end;
$$;

grant execute on function make_fund_transfer(text, text, numeric, numeric, text, text) to authenticated;

create or replace function record_deposit(
  p_account text, p_amount numeric,
  p_method text default 'cash', p_deposit_date date default current_date,
  p_reference text default null, p_notes text default null
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_biz uuid;
  v_acct_id uuid;
  v_acct_type text;
  v_new_id uuid;
begin
  if coalesce(auth.role(), '') = 'service_role' or is_superadmin() then
    v_biz := auth_business_id();
  elsif exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager', 'cashier') and is_active = true) then
    v_biz := auth_business_id();
  else
    raise exception 'Not authorized: recording deposits requires admin, manager or cashier role' using errcode = '42501';
  end if;
  if v_biz is null then raise exception 'Business context required'; end if;

  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be positive'; end if;

  select id, account_type into v_acct_id, v_acct_type from account_balances
  where business_id = v_biz and account_name = p_account for update;
  if not found then raise exception 'Account not found: %', p_account; end if;
  if v_acct_type = 'cash' then
    raise exception 'Deposits go to bank/mobile-money accounts, not the cash account (use a transfer for that)';
  end if;

  insert into deposits (business_id, branch_id, account, amount, deposit_method, reference, deposit_date, notes, status, recorded_by)
  values (v_biz, (select branch_id from app_users where id = auth.uid()), p_account, p_amount,
    coalesce(p_method, 'cash'), p_reference, coalesce(p_deposit_date, current_date), p_notes, 'confirmed', auth.uid())
  returning id into v_new_id;

  update account_balances set balance = balance + p_amount, last_updated = now() where id = v_acct_id;

  -- No GL journal for the principal: banking takings are an internal
  -- move within the single 1-1000 Cash & Bank control account, and
  -- the cash leg was already debited there by post_payment_to_gl.
  return v_new_id;
end;
$$;

grant execute on function record_deposit(text, numeric, text, date, text, text) to authenticated;

create or replace function reverse_fund_transfer(p_transfer_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_t record;
  v_from_id uuid;
  v_to_id uuid;
  v_to_bal numeric;
  v_je uuid;
  v_bank_charges uuid;
  v_cash_acct uuid;
begin
  select * into v_t from fund_transfers where id = p_transfer_id for update;
  if not found then raise exception 'Transfer not found'; end if;
  if v_t.status <> 'completed' then raise exception 'Only completed transfers can be reversed (current: %)', v_t.status; end if;
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if v_t.business_id is distinct from auth_business_id()
       or not exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager') and is_active = true) then
      raise exception 'Not authorized: reversing transfers requires admin or manager role' using errcode = '42501';
    end if;
  end if;

  select id, balance into v_to_id, v_to_bal from account_balances
  where business_id = v_t.business_id and account_name = v_t.to_account for update;
  if not found then raise exception 'Destination account not found: %', v_t.to_account; end if;
  if coalesce(v_to_bal, 0) < v_t.amount then
    raise exception 'Insufficient funds in % to reverse this transfer (balance %)', v_t.to_account, coalesce(v_to_bal, 0);
  end if;
  select id into v_from_id from account_balances
  where business_id = v_t.business_id and account_name = v_t.from_account for update;
  if not found then raise exception 'Source account not found: %', v_t.from_account; end if;

  update account_balances set balance = balance - v_t.amount, last_updated = now() where id = v_to_id;
  update account_balances set balance = balance + v_t.amount + coalesce(v_t.fee, 0), last_updated = now() where id = v_from_id;

  if coalesce(v_t.fee, 0) > 0 then
    v_bank_charges := gl_account_for(v_t.business_id, '5-2070');
    v_cash_acct := gl_account_for(v_t.business_id, '1-1000');
    if v_bank_charges is not null and v_cash_acct is not null then
      insert into journal_entries (business_id, journal_number, entry_date, description, reference_type, reference_id, reference_number, created_by)
      values (v_t.business_id, fn_next_journal_number(v_t.business_id), current_date,
        'Reversal of transfer fee ' || v_t.id::text, 'transfer', v_t.id, v_t.reference, auth.uid())
      returning id into v_je;
      insert into journal_entry_lines (journal_entry_id, account_id, debit, credit, description) values
        (v_je, v_cash_acct, v_t.fee, 0, 'Transfer fee reversal'),
        (v_je, v_bank_charges, 0, v_t.fee, 'Transfer fee reversal');
    end if;
  end if;

  update fund_transfers set status = 'cancelled' where id = p_transfer_id;
end;
$$;

grant execute on function reverse_fund_transfer(uuid) to authenticated;

create or replace function reverse_deposit(p_deposit_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_d record;
  v_acct_id uuid;
  v_bal numeric;
begin
  select * into v_d from deposits where id = p_deposit_id for update;
  if not found then raise exception 'Deposit not found'; end if;
  if v_d.status <> 'confirmed' then raise exception 'Only confirmed deposits can be reversed (current: %)', v_d.status; end if;
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if v_d.business_id is distinct from auth_business_id()
       or not exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager', 'cashier') and is_active = true) then
      raise exception 'Not authorized: reversing deposits requires admin, manager or cashier role' using errcode = '42501';
    end if;
  end if;

  select id, balance into v_acct_id, v_bal from account_balances
  where business_id = v_d.business_id and account_name = v_d.account for update;
  if not found then raise exception 'Account not found: %', v_d.account; end if;
  if coalesce(v_bal, 0) < v_d.amount then
    raise exception 'Insufficient funds in % to reverse this deposit (balance %)', v_d.account, coalesce(v_bal, 0);
  end if;

  update account_balances set balance = balance - v_d.amount, last_updated = now() where id = v_acct_id;
  update deposits set status = 'reversed' where id = p_deposit_id;
end;
$$;

grant execute on function reverse_deposit(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 2. Operational balance sync from sales payments / expenses /
--    supplier payments (mapped by method) + loyalty GL guard
-- ---------------------------------------------------------------------
create or replace function sync_payment_balance()
returns trigger
language plpgsql set search_path = public as $$
begin
  if NEW.method in ('loyalty_points', 'credit') then return NEW; end if;
  perform apply_operational_balance(
    (select business_id from sales where id = NEW.sale_id),
    operational_account_for(NEW.method, NEW.provider),
    NEW.amount_base);
  return NEW;
end;
$$;

drop trigger if exists trg_sync_payment_balance on payments;
create trigger trg_sync_payment_balance
  after insert on payments
  for each row execute function sync_payment_balance();

create or replace function sync_expense_balance()
returns trigger
language plpgsql set search_path = public as $$
begin
  perform apply_operational_balance(
    NEW.business_id,
    operational_account_for(NEW.payment_method),
    -coalesce(NEW.amount_base, NEW.amount));
  return NEW;
end;
$$;

drop trigger if exists trg_sync_expense_balance on expenses;
create trigger trg_sync_expense_balance
  after insert on expenses
  for each row execute function sync_expense_balance();

create or replace function sync_supplier_payment_balance()
returns trigger
language plpgsql set search_path = public as $$
begin
  perform apply_operational_balance(
    (select business_id from suppliers where id = NEW.supplier_id),
    operational_account_for(NEW.method),
    -NEW.amount);
  return NEW;
end;
$$;

drop trigger if exists trg_sync_supplier_payment_balance on supplier_payments;
create trigger trg_sync_supplier_payment_balance
  after insert on supplier_payments
  for each row execute function sync_supplier_payment_balance();

-- post_payment_to_gl must not debit GL cash for loyalty-points tenders
-- (points are not a cash receipt). Body otherwise verbatim from v11.
create or replace function post_payment_to_gl()
returns trigger as $$
declare
  v_journal_id uuid;
  v_journal_num text;
  v_cash_account uuid;
  v_ar_account uuid;
  v_sale_number text;
begin
  if NEW.method = 'loyalty_points' then
    return NEW;
  end if;

  select sale_number into v_sale_number from sales where id = NEW.sale_id;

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

-- ---------------------------------------------------------------------
-- 3. Period lock: extend assert_period_open to transfers & deposits
-- ---------------------------------------------------------------------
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
    elsif TG_TABLE_NAME = 'fund_transfers' then v_business := OLD.business_id; v_date := OLD.created_at::date;
    elsif TG_TABLE_NAME = 'deposits' then v_business := OLD.business_id; v_date := OLD.deposit_date;
    end if;
  else
    if TG_TABLE_NAME = 'sales' then v_business := NEW.business_id; v_date := coalesce(NEW.created_at, now())::date;
    elsif TG_TABLE_NAME = 'expenses' then v_business := NEW.business_id; v_date := NEW.expense_date;
    elsif TG_TABLE_NAME = 'journal_entries' then v_business := NEW.business_id; v_date := NEW.entry_date;
    elsif TG_TABLE_NAME = 'fund_transfers' then v_business := NEW.business_id; v_date := coalesce(NEW.created_at, now())::date;
    elsif TG_TABLE_NAME = 'deposits' then v_business := NEW.business_id; v_date := NEW.deposit_date;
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

drop trigger if exists trg_fund_transfers_period_open on fund_transfers;
create trigger trg_fund_transfers_period_open
  before insert or update or delete on fund_transfers
  for each row execute function assert_period_open();

drop trigger if exists trg_deposits_period_open on deposits;
create trigger trg_deposits_period_open
  before insert or update or delete on deposits
  for each row execute function assert_period_open();

-- ---------------------------------------------------------------------
-- 4. OPTIONAL one-time operational-balance alignment (commented out)
--    Recomputes account_balances from payment history using the same
--    method mapping as the sync triggers. REVIEW the output before
--    uncommenting; run ONCE after v28, before recording new
--    transfers/deposits. Historical manual balance edits will be
--    overwritten by history-derived values.
-- ---------------------------------------------------------------------
-- begin;
-- with mapped as (
--   select s.business_id, operational_account_for(p.method, p.provider) as acct,
--          sum(p.amount_base) as delta
--   from payments p join sales s on s.id = p.sale_id
--   where p.method not in ('loyalty_points', 'credit')
--     and operational_account_for(p.method, p.provider) is not null
--   group by 1, 2
--   union all
--   select e.business_id, operational_account_for(e.payment_method),
--          -sum(coalesce(e.amount_base, e.amount))
--   from expenses e
--   where operational_account_for(e.payment_method) is not null
--   group by 1, 2
--   union all
--   select sup.business_id, operational_account_for(sp.method), -sum(sp.amount)
--   from supplier_payments sp join suppliers sup on sup.id = sp.supplier_id
--   where operational_account_for(sp.method) is not null
--   group by 1, 2
-- ), totals as (
--   select business_id, acct, sum(delta) as bal from mapped group by 1, 2
-- )
-- update account_balances ab
--    set balance = coalesce(t.bal, 0), last_updated = now()
--   from totals t
--  where ab.business_id = t.business_id and ab.account_name = t.acct;
-- commit;
