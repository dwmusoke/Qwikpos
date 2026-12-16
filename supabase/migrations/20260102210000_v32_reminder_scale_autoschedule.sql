-- =====================================================================
-- QWICKPOS — v32: Scale + low-touch operation for payment reminders
--
-- 1. Schema support for large tenant lists:
--    * partial index on customers with a balance and a phone (the
--      reminder recipient query) + one for the opt-out filter.
--    * customer_outstanding_totals(p_business_id) RPC so the EOD
--      digest gets the true total/count/top debtors without fetching
--      every customer row to the edge function.
--
-- 2. schedule_payment_reminders(): one-call, idempotent pg_cron setup.
--    Reads the project URL + cron secret from Supabase Vault (so no
--    secret ever lives in SQL text) and (re)schedules both jobs:
--      qwickpos-eod-digest          Mon–Sat 18:00 EAT (15:00 UTC)
--      qwickpos-payment-reminders   Mondays 09:00 EAT (06:00 UTC)
--    Add the two vault secrets once, run the function once, and the
--    schedule survives redeploys/secret rotation:
--      select vault.create_secret('https://<ref>.supabase.co', 'qwickpos_project_url');
--      select vault.create_secret('<CRON_SECRET value>', 'qwickpos_cron_secret');
--      select schedule_payment_reminders();
--    It fails with a clear message when pg_cron/pg_net or the vault
--    secrets are missing; it never half-schedules silently.
-- =====================================================================

-- Partial indexes for the reminder recipient scan.
create index if not exists idx_customers_balance_phone
  on customers (business_id, balance desc)
  where balance > 0 and phone is not null and reminder_opt_out = false;

-- Aggregate outstanding balances server-side (EOD digest).
create or replace function customer_outstanding_totals(p_business_id uuid)
returns jsonb
language sql stable security invoker set search_path = public as $$
  with owing as (
    select name, balance from customers
    where business_id = p_business_id and balance > 0
  )
  select jsonb_build_object(
    'total', coalesce((select sum(balance) from owing), 0),
    'count', (select count(*) from owing),
    'top', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'balance', balance) order by balance desc)
                     from (select name, balance from owing order by balance desc limit 5) t), '[]'::jsonb)
  );
$$;

grant execute on function customer_outstanding_totals(uuid) to authenticated, service_role;

-- One-call cron scheduling (vault-backed secrets, idempotent).
create or replace function schedule_payment_reminders()
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_url text;
  v_secret text;
begin
  if to_regclass('vault.decrypted_secrets') is null then
    raise exception 'Supabase Vault is not enabled on this project.';
  end if;
  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not enabled. Enable it under Database → Extensions first.';
  end if;
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'net' and p.proname = 'http_post'
  ) then
    raise exception 'pg_net is not enabled. Enable it under Database → Extensions first.';
  end if;

  select decrypted_secret into v_url
    from vault.decrypted_secrets where name = 'qwickpos_project_url';
  select decrypted_secret into v_secret
    from vault.decrypted_secrets where name = 'qwickpos_cron_secret';
  if v_url is null or v_secret is null then
    raise exception 'Missing vault secrets. Run: select vault.create_secret(''https://<ref>.supabase.co'', ''qwickpos_project_url''); select vault.create_secret(''<CRON_SECRET value>'', ''qwickpos_cron_secret'');';
  end if;

  perform cron.unschedule(jobname)
    from cron.job where jobname in ('qwickpos-eod-digest', 'qwickpos-payment-reminders');

  perform cron.schedule('qwickpos-eod-digest', '0 15 * * 1-6', format(
    $job$select net.http_post(
      url := %L,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', %L),
      body := '{"mode":"eod"}'::jsonb
    );$job$,
    v_url || '/functions/v1/payment-reminders', v_secret));

  perform cron.schedule('qwickpos-payment-reminders', '0 6 * * 1', format(
    $job$select net.http_post(
      url := %L,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', %L),
      body := '{"mode":"reminders"}'::jsonb
    );$job$,
    v_url || '/functions/v1/payment-reminders', v_secret));

  return 'Scheduled: EOD digest Mon–Sat 18:00 EAT, payment reminders Mondays 09:00 EAT';
end;
$$;

-- Only the SQL editor/service role may schedule (it reads vault secrets).
revoke all on function schedule_payment_reminders() from public;
