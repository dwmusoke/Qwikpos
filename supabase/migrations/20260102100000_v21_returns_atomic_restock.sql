-- =====================================================================
-- QWICKPOS — v21: Fix return-creation blockers + atomic return restock
--
-- 1. sales_returns.efris_credit_note never existed in any migration,
--    but the client inserts/reads it — return creation failed with a
--    schema-cache error against any database built from these files.
--
-- 2. efris_invoices.invoice_type check conflict: the base schema allows
--    ('normal','copy','proforma','credit_note','training'), while the
--    app (and v8k's intent) uses URA numeric codes '1'/'2'/'3'. Every
--    credit/debit-note insert ('2') violated the check and failed.
--    Widen the constraint to the union of both conventions.
--
-- 3. complete_sale_return(): restocking was done client-side with a
--    read-modify-write upsert into the APPROVER's current branch
--    (lost-update races; wrong-branch restores). This RPC locks the
--    return row, restores atomically into the ORIGINAL sale's branch,
--    writes the stock movement, and completes the return — in one
--    transaction. Re-completing raises (status no longer pending).
--    Note: variant_stock rows are not restocked (same limitation as
--    the previous client-side code; sale_return_items.variant_id is
--    recorded but variant-level stock was never adjusted on returns).
-- =====================================================================

alter table sales_returns add column if not exists efris_credit_note boolean default false;

alter table efris_invoices drop constraint if exists efris_invoices_invoice_type_check;
alter table efris_invoices add constraint efris_invoices_invoice_type_check
  check (invoice_type in ('normal','copy','proforma','credit_note','training','1','2','3','4'));

create or replace function complete_sale_return(p_return_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_ret record;
  v_branch uuid;
  v_item record;
  v_restored numeric := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and not exists (select 1 from sales_returns where id = p_return_id and business_id = auth_business_id()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  select * into v_ret from sales_returns where id = p_return_id for update;
  if not found then raise exception 'Return not found'; end if;
  if v_ret.status <> 'pending' then
    raise exception 'Return already % — cannot complete again', v_ret.status;
  end if;

  -- Restock into the ORIGINAL sale's branch; fall back to the return's
  -- branch only if the sale row is gone or branchless.
  select branch_id into v_branch from sales where id = v_ret.sale_id;
  v_branch := coalesce(v_branch, v_ret.branch_id);

  for v_item in select * from sale_return_items where return_id = p_return_id loop
    if v_item.product_id is not null and v_branch is not null then
      insert into product_stock (product_id, branch_id, quantity)
        values (v_item.product_id, v_branch, v_item.quantity)
        on conflict (product_id, branch_id) do update
          set quantity = product_stock.quantity + excluded.quantity, updated_at = now();
      insert into stock_movements (business_id, branch_id, product_id, type, quantity, reference, created_by)
        values (v_ret.business_id, v_branch, v_item.product_id, 'return', v_item.quantity,
                'Return ' || coalesce(v_ret.return_number, ''), auth.uid());
      v_restored := v_restored + coalesce(v_item.quantity, 0);
    end if;
  end loop;

  update sales_returns set status = 'completed' where id = p_return_id;

  return jsonb_build_object('status', 'completed', 'branch_id', v_branch, 'restored_quantity', v_restored);
end;
$$;

grant execute on function complete_sale_return(uuid) to authenticated;
