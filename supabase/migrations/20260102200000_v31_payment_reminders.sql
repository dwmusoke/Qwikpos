-- =====================================================================
-- QWICKPOS — v31: End-of-day digest + customer payment reminders
--
-- Backs the payment-reminders edge function:
--
-- 1. End-of-day digest (to the team): a pre-close message with today's
--    sales, payment split, pending payments and top debtors, sent to
--    the business's daily_summary_phone/channel (Settings → Notifications).
--
-- 2. Customer payment reminders: WhatsApp/SMS to customers with an
--    outstanding balance, throttled by a cooldown and logged in
--    payment_reminders so nobody is reminded twice in the window.
--    Customers can opt out per record (reminder_opt_out).
--
-- All sending is done server-side by the function; these columns only
-- hold configuration and the reminder log.
-- =====================================================================

alter table businesses add column if not exists eod_digest_enabled boolean not null default false;
alter table businesses add column if not exists payment_reminders_enabled boolean not null default false;
alter table businesses add column if not exists payment_reminders_channel text not null default 'sms';
alter table businesses add column if not exists payment_reminders_min_balance numeric(18,2) not null default 1000;
alter table businesses add column if not exists payment_reminders_days_overdue int not null default 0;
alter table businesses add column if not exists payment_reminders_cooldown_days int not null default 7;
alter table businesses add column if not exists payment_reminder_template text;

alter table customers add column if not exists reminder_opt_out boolean not null default false;

create table if not exists payment_reminders (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  customer_id uuid references customers(id) on delete set null,
  channel text not null default 'sms',
  phone text,
  amount numeric(18,2),
  status text not null default 'sent' check (status in ('sent', 'failed', 'skipped')),
  message text,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists idx_payment_reminders_customer
  on payment_reminders (business_id, customer_id, created_at desc);
create index if not exists idx_payment_reminders_business
  on payment_reminders (business_id, created_at desc);

alter table payment_reminders enable row level security;
drop policy if exists business_isolation_payment_reminders on payment_reminders;
create policy business_isolation_payment_reminders on payment_reminders for all
  using (business_id = auth_business_id() or is_superadmin())
  with check (business_id = auth_business_id() or is_superadmin());
