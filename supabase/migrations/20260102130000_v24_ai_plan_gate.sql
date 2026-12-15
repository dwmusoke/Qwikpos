-- =====================================================================
-- QWICKPOS — v24: Seed ai_assistant plan feature (Pro only by default)
--
-- The ai-notifications edge function now enforces an `ai_assistant`
-- plan feature server-side (the platform pays the AI provider per
-- call, so entitlement cannot rely on hiding buttons in the UI).
-- Seed the flag on the built-in plans; superadmins can toggle it per
-- plan in Platform Admin (-> Plans) afterwards.
--
-- Order-independent: the function treats a missing flag as off, so
-- deploying it before this migration simply gates everyone until the
-- flag is seeded (and vice versa).
-- =====================================================================

update public.plans
set features = features || '{"ai_assistant": true}'::jsonb
where code = 'pro';

update public.plans
set features = features || '{"ai_assistant": false}'::jsonb
where code in ('starter', 'growth');
