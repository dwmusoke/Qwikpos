-- =====================================================================
-- QWICKPOS — v17: Enforce plan limits (max_branches / max_users)
--
-- Plans carry max_branches / max_users in plans.features (seeded in the
-- billing migration; 999 = unlimited sentinel used by the UI). Until now
-- those limits were only displayed on pricing cards — nothing stopped a
-- tenant creating unlimited branches/users. These BEFORE INSERT triggers
-- enforce them server-side for every client (browser, edge functions
-- using the anon key, direct PostgREST).
--
-- Behaviour:
--   * Active/trialing subscription found  -> limit enforced.
--   * No subscription found               -> allowed (fail-open: a
--     business with no subscription row is already paywalled by the app;
--     blocking inserts here would break signup/admin-create flows that
--     create the business before its subscription in the same txn).
--   * Feature key missing or >= 999       -> unlimited.
--   * business_id NULL (superadmins)      -> allowed.
-- Existing over-limit rows are untouched; only new inserts are blocked.
-- =====================================================================

create or replace function plan_feature_limit(p_business_id uuid, p_key text)
returns int
language plpgsql security definer stable
set search_path = public
as $$
declare
  v_features jsonb;
  v_value text;
begin
  select p.features into v_features
  from subscriptions s
  join plans p on p.id = s.plan_id
  where s.business_id = p_business_id
    and s.status in ('trialing', 'active')
  order by s.created_at desc
  limit 1;

  if not found then return null; end if;

  v_value := v_features ->> p_key;
  if v_value is null then return null; end if;

  -- 999 (and anything above) is the "unlimited" sentinel from plan seeds/UI.
  if v_value::int >= 999 then return null; end if;

  return v_value::int;
end;
$$;

create or replace function enforce_branch_plan_limit()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_limit int;
  v_count int;
begin
  if new.business_id is null then return new; end if;

  v_limit := plan_feature_limit(new.business_id, 'max_branches');
  if v_limit is null then return new; end if;

  select count(*) into v_count from branches where business_id = new.business_id;
  if v_count >= v_limit then
    raise exception 'Plan limit reached: your plan allows % branch(es). Upgrade to add more.', v_limit
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_branches_plan_limit on branches;
create trigger trg_branches_plan_limit
  before insert on branches
  for each row execute function enforce_branch_plan_limit();

create or replace function enforce_user_plan_limit()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_limit int;
  v_count int;
begin
  if new.business_id is null then return new; end if;

  v_limit := plan_feature_limit(new.business_id, 'max_users');
  if v_limit is null then return new; end if;

  select count(*) into v_count
  from app_users
  where business_id = new.business_id and is_active = true;

  if v_count >= v_limit then
    raise exception 'Plan limit reached: your plan allows % user(s). Upgrade to add more.', v_limit
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_app_users_plan_limit on app_users;
create trigger trg_app_users_plan_limit
  before insert on app_users
  for each row execute function enforce_user_plan_limit();
