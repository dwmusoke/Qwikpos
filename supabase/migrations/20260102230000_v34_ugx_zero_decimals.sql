-- =====================================================================
-- QWICKPOS — v34: UGX has no minor unit
--
-- The Ugandan Shilling is used without cents in practice, and the app
-- now derives money-input steps from currencies.decimal_places
-- (moneyStep() in core: whole-shilling spinner increments for UGX).
-- Projects seeded before UGX was 0 may still carry the default 2,
-- which also rendered "USh 1,000.00" everywhere. Normalize it.
-- =====================================================================

update currencies set decimal_places = 0 where code = 'UGX' and decimal_places <> 0;
