-- =====================================================================
-- QWICKPOS — v20: Idempotent offline sale submission
--
-- Offline sales are queued in localStorage and replayed through
-- submitSaleToSupabase(), which inserts sales -> sale_items -> payments
-- sequentially. A failure mid-sequence (or a browser kill before the
-- queue is rewritten) made the retry insert a SECOND sale row, double-
-- deduct stock (stock trigger fires per sale_item) and stage a second
-- EFRIS invoice.
--
-- Fix: the client stamps each sale payload with a random UUID
-- (client_sale_id, generated at checkout and persisted in the offline
-- queue before the first attempt). This unique index makes that id a
-- safe lookup key: submitSaleToSupabase() finds and resumes an existing
-- sale (inserting only the parts that are missing) instead of
-- duplicating it, and a concurrent-retry unique violation (23505)
-- resolves to the same resume path.
--
-- DEPLOY ORDER: apply this migration BEFORE deploying the JS that sends
-- client_sale_id (PostgREST rejects unknown columns).
-- =====================================================================

alter table sales add column if not exists client_sale_id uuid;

create unique index if not exists ux_sales_client_sale_id
  on sales(client_sale_id);
