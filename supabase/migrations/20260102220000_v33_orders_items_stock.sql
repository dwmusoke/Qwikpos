-- =====================================================================
-- QWICKPOS — v33: Real customer orders with line items + inventory
--
-- Orders used to be a header-only stub (items_count/total typed by hand)
-- with no line items and no inventory link, so editing or deleting an
-- order changed nothing in stock. Now:
--
-- 1. order_items holds the actual lines (product, qty, unit price).
-- 2. orders gains branch_id / notes / stock_applied.
-- 3. save_order() is atomic: it restores stock first when the previous
--    state had stock applied, replaces the lines, and re-deducts stock
--    when the new status is 'completed' (fulfilled). Editing a
--    completed order, or moving it back to pending, therefore adjusts
--    inventory correctly. set_order_status() reuses it.
-- 4. delete_order() restores stock for a fulfilled order before
--    deleting it (order_items cascade).
-- All three are tenant- and role-guarded (admin/manager/cashier;
-- superadmin/service_role bypass) and write stock_movements rows so the
-- inventory history explains every change.
-- =====================================================================

create table if not exists order_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  order_id uuid not null references orders(id) on delete cascade,
  product_id uuid references products(id) on delete set null,
  product_name text not null,
  quantity numeric(18,2) not null default 1,
  unit_price numeric(18,2) not null default 0,
  line_total numeric(18,2) not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists idx_order_items_order on order_items(order_id);

alter table order_items enable row level security;
drop policy if exists business_isolation_order_items on order_items;
create policy business_isolation_order_items on order_items for all
  using (business_id = auth_business_id() or is_superadmin())
  with check (business_id = auth_business_id() or is_superadmin());

alter table orders add column if not exists branch_id uuid references branches(id);
alter table orders add column if not exists notes text;
alter table orders add column if not exists stock_applied boolean not null default false;
alter table orders add column if not exists updated_at timestamptz;

-- ---------------------------------------------------------------------
-- Stock helper: move product_stock for a branch and log the movement.
-- ---------------------------------------------------------------------
create or replace function adjust_order_stock(
  p_business uuid, p_branch uuid, p_product uuid, p_delta numeric,
  p_type text, p_reference text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_product is null or coalesce(p_delta, 0) = 0 then return; end if;
  if p_branch is null then raise exception 'No branch context to update stock'; end if;
  insert into product_stock (product_id, branch_id, quantity)
  values (p_product, p_branch, p_delta)
  on conflict (product_id, branch_id)
  do update set quantity = product_stock.quantity + p_delta;
  insert into stock_movements (business_id, branch_id, product_id, type, quantity, reference, notes)
  values (p_business, p_branch, p_product,
    case when p_delta < 0 then 'out' else 'in' end,
    abs(p_delta), p_reference, p_type);
end;
$$;

revoke all on function adjust_order_stock(uuid, uuid, uuid, numeric, text, text) from public;

-- ---------------------------------------------------------------------
-- save_order: create or update an order (lines + stock) atomically.
-- ---------------------------------------------------------------------
create or replace function save_order(
  p_order_id uuid,
  p_customer_id uuid,
  p_status text,
  p_items jsonb,
  p_notes text default null,
  p_branch_id uuid default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_biz uuid;
  v_order record;
  v_item record;
  v_id uuid;
  v_num text;
  v_branch uuid;
  v_total numeric := 0;
  v_count numeric := 0;
  v_apply boolean;
begin
  if coalesce(auth.role(), '') = 'service_role' or is_superadmin() then
    v_biz := auth_business_id();
  elsif exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager', 'cashier') and is_active = true) then
    v_biz := auth_business_id();
  else
    raise exception 'Not authorized: orders require admin, manager or cashier role' using errcode = '42501';
  end if;
  if v_biz is null then raise exception 'Business context required'; end if;
  if p_status not in ('pending', 'processing', 'completed', 'cancelled') then
    raise exception 'Invalid order status: %', p_status;
  end if;

  if p_order_id is not null then
    select * into v_order from orders where id = p_order_id for update;
    if not found or v_order.business_id <> v_biz then raise exception 'Order not found'; end if;
    -- Undo the previous stock effect before replacing the lines.
    if v_order.stock_applied then
      for v_item in select product_id, quantity from order_items where order_id = p_order_id loop
        perform adjust_order_stock(v_biz, v_order.branch_id, v_item.product_id, v_item.quantity,
          'order_edit_restore', 'Order ' || coalesce(v_order.order_number, '') || ' edited');
      end loop;
    end if;
  end if;

  v_apply := p_status = 'completed';

  for v_item in
    select * from jsonb_to_recordset(coalesce(p_items, '[]'::jsonb))
      as x(product_id uuid, quantity numeric, unit_price numeric)
  loop
    v_total := v_total + coalesce(v_item.quantity, 0) * coalesce(v_item.unit_price, 0);
    v_count := v_count + coalesce(v_item.quantity, 0);
  end loop;

  if p_order_id is null then
    v_num := 'ORD-' || to_char(now(), 'YYMMDD') || '-' || substr(gen_random_uuid()::text, 1, 4);
    insert into orders (business_id, branch_id, customer_id, order_number, status,
      total_base, items_count, notes, created_by, stock_applied)
    values (v_biz, p_branch_id, p_customer_id, v_num, p_status,
      v_total, v_count, p_notes, auth.uid(), false)
    returning id into v_id;
  else
    v_id := p_order_id;
    select order_number into v_num from orders where id = v_id;
    update orders set
      customer_id = p_customer_id,
      status = p_status,
      total_base = v_total,
      items_count = v_count,
      notes = coalesce(p_notes, notes),
      branch_id = coalesce(p_branch_id, branch_id),
      stock_applied = false,
      updated_at = now()
    where id = v_id;
    delete from order_items where order_id = v_id;
  end if;

  insert into order_items (business_id, order_id, product_id, product_name, quantity, unit_price, line_total)
  select v_biz, v_id, pr.id, pr.name, coalesce(x.quantity, 0), coalesce(x.unit_price, 0),
    coalesce(x.quantity, 0) * coalesce(x.unit_price, 0)
  from jsonb_to_recordset(coalesce(p_items, '[]'::jsonb))
    as x(product_id uuid, quantity numeric, unit_price numeric)
  join products pr on pr.id = x.product_id;

  if v_apply then
    select coalesce(branch_id, p_branch_id, (select branch_id from app_users where id = auth.uid()),
      (select id from branches where business_id = v_biz order by is_main desc nulls last limit 1))
    into v_branch from orders where id = v_id;
    for v_item in select product_id, quantity from order_items where order_id = v_id loop
      perform adjust_order_stock(v_biz, v_branch, v_item.product_id, -v_item.quantity,
        'order_fulfilled', 'Order ' || v_num);
    end loop;
    update orders set stock_applied = true where id = v_id;
  end if;

  return v_id;
end;
$$;

grant execute on function save_order(uuid, uuid, text, jsonb, text, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- set_order_status: thin wrapper over save_order (keeps lines).
-- ---------------------------------------------------------------------
create or replace function set_order_status(p_order_id uuid, p_status text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_order record;
  v_items jsonb;
begin
  select * into v_order from orders where id = p_order_id;
  if not found then raise exception 'Order not found'; end if;
  select jsonb_agg(jsonb_build_object('product_id', product_id, 'quantity', quantity, 'unit_price', unit_price))
    into v_items from order_items where order_id = p_order_id;
  return save_order(p_order_id, v_order.customer_id, p_status, coalesce(v_items, '[]'::jsonb), v_order.notes, v_order.branch_id);
end;
$$;

grant execute on function set_order_status(uuid, text) to authenticated;

-- ---------------------------------------------------------------------
-- delete_order: restore stock (if fulfilled) then delete.
-- ---------------------------------------------------------------------
create or replace function delete_order(p_order_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_biz uuid;
  v_order record;
  v_item record;
begin
  if coalesce(auth.role(), '') = 'service_role' or is_superadmin() then
    v_biz := auth_business_id();
  elsif exists (select 1 from app_users where id = auth.uid() and role in ('admin', 'manager', 'cashier') and is_active = true) then
    v_biz := auth_business_id();
  else
    raise exception 'Not authorized: deleting orders requires admin, manager or cashier role' using errcode = '42501';
  end if;

  select * into v_order from orders where id = p_order_id for update;
  if not found or v_order.business_id <> v_biz then raise exception 'Order not found'; end if;

  if v_order.stock_applied then
    for v_item in select product_id, quantity from order_items where order_id = p_order_id loop
      perform adjust_order_stock(v_biz, v_order.branch_id, v_item.product_id, v_item.quantity,
        'order_delete_restore', 'Order ' || coalesce(v_order.order_number, '') || ' deleted');
    end loop;
  end if;

  delete from orders where id = p_order_id;
end;
$$;

grant execute on function delete_order(uuid) to authenticated;
