# Database migrations

All schema lives here as timestamped Supabase migrations, applied in
filename order. (These files were consolidated from the old
`uganda-pos-schema*.sql` files at the repo root; older comments inside
the files still refer to those names — the mapping is the table below.)

## Applying

**Fresh project**

```bash
supabase link --project-ref YOUR-PROJECT-REF
supabase db push        # applies every migration in order
```

`supabase/seed.sql` is the optional demo seed (skipped for real
multi-vendor deployments — vendors self-signup).

**Existing project** (schema was applied manually via the SQL Editor):
the database already matches these migrations, so do **not** re-run them.
Record them as applied instead:

```bash
supabase migration repair --status applied \
  20260101000000 20260101010000 ...   # every version in this folder
```

Most files are idempotent ("Safe to re-run" headers), but re-running the
whole set against a live database is not supported.

**No Supabase CLI handy?** Run the files in order in the SQL Editor —
same result, nothing tracks what has been applied.

## Going forward

- Add new migrations here only: `supabase migration new <name>` creates
  the correctly timestamped file. Don't edit a migration once it has
  been applied anywhere — add a new one.
- Never add loose `.sql` files at the repo root again.

## Old → new filename mapping

| Old (repo root) | New (this folder) |
|---|---|
| `uganda-pos-schema.sql` | `20260101000000_base_schema.sql` |
| `uganda-pos-schema-billing.sql` | `20260101010000_billing.sql` |
| `uganda-pos-schema-brands.sql` | `20260101020000_brands.sql` |
| `uganda-pos-schema-v2.sql` | `20260101030000_v2.sql` |
| `uganda-pos-schema-v3.sql` | `20260101040000_v3.sql` |
| `uganda-pos-schema-v4.sql` | `20260101050000_v4.sql` |
| `uganda-pos-schema-v5.sql` | `20260101060000_v5.sql` |
| `uganda-pos-schema-v6.sql` | `20260101070000_v6.sql` |
| `uganda-pos-schema-v7.sql` | `20260101080000_v7.sql` |
| `uganda-pos-schema-v8.sql` | `20260101090000_v8.sql` |
| `uganda-pos-schema-v8b.sql` | `20260101100000_v8b.sql` |
| `uganda-pos-schema-v8c.sql` | `20260101110000_v8c.sql` |
| `uganda-pos-schema-v8d.sql` | `20260101120000_v8d.sql` |
| `uganda-pos-schema-v8e.sql` | `20260101130000_v8e.sql` |
| `uganda-pos-schema-v8f.sql` | `20260101140000_v8f.sql` |
| `uganda-pos-schema-v8g.sql` | `20260101150000_v8g.sql` |
| `uganda-pos-schema-v8h.sql` | `20260101160000_v8h.sql` |
| `uganda-pos-schema-v8i.sql` | `20260101170000_v8i.sql` |
| `uganda-pos-schema-v8j.sql` | `20260101180000_v8j.sql` |
| `uganda-pos-schema-v8k.sql` | `20260101190000_v8k.sql` |
| `uganda-pos-schema-v9.sql` | `20260101200000_v9.sql` |
| `uganda-pos-schema-v9-fix.sql` | `20260101210000_v9_fix.sql` |
| `uganda-pos-schema-v10.sql` | `20260101220000_v10.sql` |
| `uganda-pos-schema-v11-accounting.sql` | `20260101230000_v11_accounting.sql` |
| `uganda-pos-schema-v11-sessions.sql` | `20260102000000_v11_sessions.sql` |
| `uganda-pos-schema-v12-ai-notifications.sql` | `20260102010000_v12_ai_notifications.sql` |
| `uganda-pos-schema-v13-premium-notifications.sql` | `20260102020000_v13_premium_notifications.sql` |
| `uganda-pos-schema-v14-business-model.sql` | `20260102030000_v14_business_model.sql` |
| `uganda-pos-schema-v15-inventory-atomic.sql` | `20260102040000_v15_inventory_atomic.sql` |
| `uganda-pos-schema-v16-platform-settings-rls.sql` | `20260102050000_v16_platform_settings_rls.sql` |
| *(new)* plan-limit enforcement | `20260102060000_v17_plan_limits.sql` |
| *(new)* sale-item cost snapshot | `20260102070000_v18_sale_item_cost_snapshot.sql` |
| *(new)* tenant isolation: stock_movements RLS + RPC guards + indexes | `20260102080000_v19_tenant_isolation_rpc_guards_indexes.sql` |
| *(new)* idempotent offline sales (`sales.client_sale_id`) | `20260102090000_v20_sale_client_id.sql` |
| *(new)* returns: phantom column + invoice_type check + atomic restock RPC | `20260102100000_v21_returns_atomic_restock.sql` |
| *(new)* phantom columns (primary_phone, receipt_color) + audit UA param | `20260102110000_v22_phantom_columns_audit_ua.sql` |
| *(new)* server-side sales/tax aggregation RPCs | `20260102120000_v23_server_aggregates.sql` |
| *(new)* seed `ai_assistant` plan feature (Pro) | `20260102130000_v24_ai_plan_gate.sql` |
| *(new)* receipt share tokens + public receipt RPC | `20260102140000_v25_receipt_share_links.sql` |
| *(new)* sales.source + recurring invoice schedules | `20260102150000_v26_invoices_recurring.sql` |
| *(new)* loyalty program + accounting period lock | `20260102160000_v27_loyalty_period_lock.sql` |
| *(new)* atomic transfers/deposits + balance sync + period-lock extension | `20260102170000_v28_transfers_deposits_atomic.sql` |
| *(new)* customer/price groups, cash shifts, agents &amp; commissions, expense categories, held drafts, sales import, warranties, role permissions, report RPCs | `20260102180000_v29_groups_shifts_agents_reports.sql` |
| *(new)* payment account statement + service staff report RPCs | `20260102190000_v30_account_statement_staff_report.sql` |
| *(new)* end-of-day digest + customer payment reminder settings/log | `20260102200000_v31_payment_reminders.sql` |
| *(new)* reminder scale indexes, outstanding-totals RPC, one-call cron scheduling | `20260102210000_v32_reminder_scale_autoschedule.sql` |
| *(new)* order line items + stock-aware save/edit/delete order RPCs | `20260102220000_v33_orders_items_stock.sql` |
| *(new)* normalize UGX to zero decimal places | `20260102230000_v34_ugx_zero_decimals.sql` |
| `uganda-pos-seed.sql` | `../seed.sql` |
