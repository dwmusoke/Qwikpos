-- =====================================================================
-- QWICKPOS — v16: Row Level Security for platform_settings
-- Run AFTER uganda-pos-schema-v8.sql (which creates the table).
--
-- platform_settings was created in v8 without RLS, so any authenticated
-- user could read/write every platform key (system_name,
-- maintenance_mode, support_email, ...) through PostgREST.
--
-- Policy design:
--   * SELECT / DELETE: superadmin only. The Platform Admin screen reads
--     via the SECURITY DEFINER rpc admin_get_platform_settings()
--     (v8 §7), which is unaffected by table RLS.
--   * INSERT / UPDATE: superadmin, plus business admins for `role_%`
--     keys only — Settings -> Team -> Add Role writes custom role labels
--     as `role_<key>` rows (uganda-pos-view-settings.js). NOTE: those
--     keys are global, so tenants still share one namespace; moving
--     custom roles to a per-business table is future work — this policy
--     just stops tenants editing actual platform settings.
-- =====================================================================

alter table platform_settings enable row level security;

drop policy if exists platform_settings_select on platform_settings;
create policy platform_settings_select on platform_settings
  for select to authenticated
  using (is_superadmin());

drop policy if exists platform_settings_insert on platform_settings;
create policy platform_settings_insert on platform_settings
  for insert to authenticated
  with check (
    is_superadmin()
    or (
      key like 'role_%'
      and exists (
        select 1 from app_users
        where id = auth.uid() and role = 'admin' and is_active = true
      )
    )
  );

drop policy if exists platform_settings_update on platform_settings;
create policy platform_settings_update on platform_settings
  for update to authenticated
  using (
    is_superadmin()
    or (
      key like 'role_%'
      and exists (
        select 1 from app_users
        where id = auth.uid() and role = 'admin' and is_active = true
      )
    )
  )
  with check (
    is_superadmin()
    or (
      key like 'role_%'
      and exists (
        select 1 from app_users
        where id = auth.uid() and role = 'admin' and is_active = true
      )
    )
  );

drop policy if exists platform_settings_delete on platform_settings;
create policy platform_settings_delete on platform_settings
  for delete to authenticated
  using (is_superadmin());
