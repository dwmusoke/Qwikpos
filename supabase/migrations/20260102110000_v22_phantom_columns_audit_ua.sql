-- =====================================================================
-- QWICKPOS — v22: Phantom columns/params the client already uses
--
-- Found by the render audit (client writes vs schema):
--
-- 1. businesses.primary_phone — inserted by the manual create-business
--    flows (uganda-pos-app.js, uganda-pos-view-signup.js fallback) and
--    by admin_create_business (v8f), but no migration ever created the
--    column (businesses has `phone`). Those inserts fail against a
--    database built from these migrations. Add the column and backfill
--    from phone. (If a live DB was hand-altered to add it already,
--    IF NOT EXISTS makes this a no-op.)
--
-- 2. businesses.receipt_color — written by Settings -> Templates save
--    (uganda-pos-view-settings.js) and read via STATE.business; column
--    never existed, failing the whole businesses update on save.
--
-- 3. insert_audit_log p_user_agent — logAuditAction() (46 call sites
--    across views) passes p_user_agent, which the function never
--    accepted, so every audit insert failed at PostgREST signature
--    resolution. The audit_logs.user_agent column exists (v6) — the
--    function just never wired it. The function is DROPPED and
--    recreated with the parameter (CREATE OR REPLACE cannot change a
--    function's argument list; an earlier version of this migration
--    tried REPLACE and errored). Body otherwise verbatim from v6,
--    plus user_agent in the INSERT.
--
-- Safe to re-run: alters are IF NOT EXISTS, backfill is guarded,
-- drops are IF EXISTS.
-- =====================================================================

alter table businesses add column if not exists primary_phone text;

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'businesses' and column_name = 'phone'
  ) then
    update businesses set primary_phone = phone
     where primary_phone is null and phone is not null;
  end if;
end $$;

alter table businesses add column if not exists receipt_color text;

-- Old 13-arg signature (v6), then this migration's 14-arg signature
-- (so re-running after a partial/earlier attempt is also clean):
drop function if exists insert_audit_log(uuid, uuid, uuid, text, text, text, text, uuid, text, jsonb, jsonb, text, jsonb);
drop function if exists insert_audit_log(uuid, uuid, uuid, text, text, text, text, uuid, text, jsonb, jsonb, text, text, jsonb);

create function insert_audit_log(
  p_business_id UUID,
  p_branch_id UUID,
  p_user_id UUID,
  p_user_name TEXT,
  p_user_role TEXT,
  p_action TEXT,
  p_entity_type TEXT,
  p_entity_id UUID,
  p_entity_name TEXT,
  p_old_value JSONB DEFAULT NULL,
  p_new_value JSONB DEFAULT NULL,
  p_ip_address TEXT DEFAULT NULL,
  p_user_agent TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT NULL
)
returns UUID as $$
declare
  v_id uuid;
begin
  insert into audit_logs (
    business_id, branch_id, user_id, user_name, user_role,
    action, entity_type, entity_id, entity_name,
    old_value, new_value, ip_address, user_agent, metadata
  ) values (
    p_business_id, p_branch_id, p_user_id, p_user_name, p_user_role,
    p_action, p_entity_type, p_entity_id, p_entity_name,
    p_old_value, p_new_value, p_ip_address, p_user_agent, p_metadata
  ) returning id into v_id;
  return v_id;
end;
$$ language plpgsql security definer;
