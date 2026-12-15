-- =====================================================================
-- QWICKPOS — v19: Tenant isolation for stock_movements + SECURITY
-- DEFINER RPC caller checks + FK indexes
--
-- 1. RLS REGRESSION FIX: v8c recreated business_isolation_stock_movements
--    as `business_id in (select id from businesses)` — ANY authenticated
--    user could read/write ANY tenant's stock movements. v2 had the
--    correct auth_business_id() policy; v8c silently regressed it.
--    Restored here. (Permissive policies OR together, so the bad policy
--    must be dropped, not just supplemented.)
--
-- 2. DEFINER GUARDS: insert_stock_movement / upsert_product_stock /
--    upsert_supplier / adjust_product_stock / transfer_stock /
--    receive_purchase_order / upsert_product / create_branch /
--    update_branch / delete_branch / create_delivery_from_sale /
--    insert_notification / delete_supplier are SECURITY DEFINER and
--    granted to authenticated, but trusted client-supplied ids
--    (business_id / product_id / branch_id / row ids) with no caller
--    check — any tenant user could write into another tenant's data.
--    Each function body below is its latest definition verbatim with
--    ONE guard inserted at the top of the body: service_role (edge
--    functions) and superadmins pass; everyone else must own the
--    business/rows they touch (auth_business_id()). upsert_supplier /
--    upsert_product additionally verify the row being updated
--    (p_id) belongs to p_business_id.
--
-- 3. INDEXES on FK/join columns that had none (sale_items, payments,
--    stock_movements, efris_invoices, customers, orders) — every
--    report/BI query joins or filters on these.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. stock_movements RLS fix
-- ---------------------------------------------------------------------
alter table stock_movements enable row level security;
drop policy if exists business_isolation_stock_movements on stock_movements;
create policy business_isolation_stock_movements on stock_movements
  for all
  using (business_id = auth_business_id() or is_superadmin())
  with check (business_id = auth_business_id() or is_superadmin());

-- ---------------------------------------------------------------------
-- 2. SECURITY DEFINER caller guards (bodies verbatim + guard)
-- ---------------------------------------------------------------------


-- insert_stock_movement (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function insert_stock_movement(
  p_business_id uuid, p_branch_id uuid, p_product_id uuid,
  p_type text, p_quantity numeric, p_notes text, p_created_by uuid
) returns void
language plpgsql security definer as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and p_business_id is distinct from auth_business_id() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  insert into stock_movements (business_id, branch_id, product_id, type, quantity, notes, created_by)
  values (p_business_id, p_branch_id, p_product_id, p_type, p_quantity, p_notes, p_created_by);
end;
$$;
grant execute on function insert_stock_movement(uuid, uuid, uuid, text, numeric, text, uuid) to authenticated;

-- upsert_product_stock (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function upsert_product_stock(p_product_id uuid, p_branch_id uuid, p_quantity numeric)
returns void
language plpgsql security definer as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if not exists (select 1 from products where id = p_product_id and business_id = auth_business_id())
       or not exists (select 1 from branches where id = p_branch_id and business_id = auth_business_id()) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
  end if;
  insert into product_stock (product_id, branch_id, quantity)
  values (p_product_id, p_branch_id, p_quantity)
  on conflict (product_id, branch_id) do update set quantity = p_quantity;
end;
$$;
grant execute on function upsert_product_stock(uuid, uuid, numeric) to authenticated;

-- adjust_product_stock (latest definition: 20260102040000_v15_inventory_atomic.sql; guard added)
create or replace function adjust_product_stock(
  p_product_id uuid,
  p_branch_id uuid,
  p_delta numeric
) returns numeric
language plpgsql security definer as $$
declare
  v_new numeric;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if not exists (select 1 from products where id = p_product_id and business_id = auth_business_id())
       or not exists (select 1 from branches where id = p_branch_id and business_id = auth_business_id()) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
  end if;
  insert into product_stock (product_id, branch_id, quantity)
    values (p_product_id, p_branch_id, p_delta)
    on conflict (product_id, branch_id) do update
      set quantity = product_stock.quantity + p_delta, updated_at = now()
    returning quantity into v_new;
  return v_new;
end;
$$;
grant execute on function adjust_product_stock(uuid, uuid, numeric) to authenticated;

-- transfer_stock (latest definition: 20260102040000_v15_inventory_atomic.sql; guard added)
create or replace function transfer_stock(
  p_business_id uuid,
  p_product_id uuid,
  p_from_branch uuid,
  p_to_branch uuid,
  p_quantity numeric,
  p_notes text default null,
  p_user_id uuid default null
) returns uuid
language plpgsql security definer as $$
declare
  v_from_stock numeric;
  v_transfer_id uuid := gen_random_uuid();
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if p_business_id is distinct from auth_business_id()
       or not exists (select 1 from products where id = p_product_id and business_id = p_business_id)
       or not exists (select 1 from branches where id = p_from_branch and business_id = p_business_id)
       or not exists (select 1 from branches where id = p_to_branch and business_id = p_business_id) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
  end if;
  if p_from_branch = p_to_branch then
    raise exception 'Source and destination must be different';
  end if;
  if p_quantity <= 0 then
    raise exception 'Quantity must be positive';
  end if;

  -- Lock the source row
  select quantity into v_from_stock from product_stock
    where product_id = p_product_id and branch_id = p_from_branch for update;
  if coalesce(v_from_stock, 0) < p_quantity then
    raise exception 'Insufficient stock at source (available: %)', coalesce(v_from_stock, 0);
  end if;

  -- Deduct source (atomic delta)
  insert into product_stock (product_id, branch_id, quantity)
    values (p_product_id, p_from_branch, -p_quantity)
    on conflict (product_id, branch_id) do update
      set quantity = product_stock.quantity - p_quantity, updated_at = now();

  -- Add destination (atomic delta)
  insert into product_stock (product_id, branch_id, quantity)
    values (p_product_id, p_to_branch, p_quantity)
    on conflict (product_id, branch_id) do update
      set quantity = product_stock.quantity + p_quantity, updated_at = now();

  -- Movements
  insert into stock_movements (business_id, branch_id, product_id, type, quantity, reference, created_by)
    values (p_business_id, p_from_branch, p_product_id, 'transfer', -p_quantity,
            'Transfer out' || coalesce(': ' || p_notes, ''), p_user_id);
  insert into stock_movements (business_id, branch_id, product_id, type, quantity, reference, created_by)
    values (p_business_id, p_to_branch, p_product_id, 'transfer', p_quantity,
            'Transfer in' || coalesce(': ' || p_notes, ''), p_user_id);

  return v_transfer_id;
end;
$$;
grant execute on function transfer_stock(uuid, uuid, uuid, uuid, numeric, text, uuid) to authenticated;

-- receive_purchase_order (latest definition: 20260102040000_v15_inventory_atomic.sql; guard added)
create or replace function receive_purchase_order(p_po_id uuid) returns void
language plpgsql security definer as $$
declare
  r record;
  v_branch uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and not exists (select 1 from purchase_orders where id = p_po_id and business_id = auth_business_id()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  select branch_id into v_branch from purchase_orders where id = p_po_id;
  if v_branch is null then raise exception 'PO has no branch'; end if;

  for r in select product_id, quantity from purchase_order_items where po_id = p_po_id loop
    insert into product_stock (product_id, branch_id, quantity)
      values (r.product_id, v_branch, r.quantity)
      on conflict (product_id, branch_id) do update
        set quantity = product_stock.quantity + r.quantity, updated_at = now();
    insert into stock_movements (business_id, branch_id, product_id, type, quantity, reference, created_by)
      select business_id, v_branch, r.product_id, 'in', r.quantity, 'PO received: ' || po_number, null
      from purchase_orders where id = p_po_id;
  end loop;

  update purchase_orders set status = 'received', received_at = now() where id = p_po_id;
end;
$$;
grant execute on function receive_purchase_order(uuid) to authenticated;

-- upsert_supplier (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function upsert_supplier(
  p_business_id uuid,
  p_name text,
  p_contact_person text default null,
  p_phone text default null,
  p_email text default null,
  p_tin text default null,
  p_address text default null,
  p_id uuid default null
) returns jsonb
language plpgsql security definer as $$
declare
  v_supplier jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if p_business_id is distinct from auth_business_id()
       or (p_id is not null and not exists (select 1 from suppliers where id = p_id and business_id = p_business_id)) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
  end if;
  if p_id is null then
    insert into suppliers (business_id, name, contact_person, phone, email, tin, address)
    values (p_business_id, p_name, p_contact_person, p_phone, p_email, p_tin, p_address)
    returning to_jsonb(suppliers.*) into v_supplier;
  else
    update suppliers set
      name = p_name, contact_person = p_contact_person, phone = p_phone,
      email = p_email, tin = p_tin, address = p_address
    where id = p_id
    returning to_jsonb(suppliers.*) into v_supplier;
  end if;
  return v_supplier;
end;
$$;
grant execute on function upsert_supplier(uuid, text, text, text, text, text, text, uuid) to authenticated;

-- delete_supplier (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function delete_supplier(p_id uuid) returns void
language plpgsql security definer as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and not exists (select 1 from suppliers where id = p_id and business_id = auth_business_id()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  delete from suppliers where id = p_id;
end;
$$;
grant execute on function delete_supplier(uuid) to authenticated;

-- upsert_product (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function upsert_product(
  p_business_id uuid,
  p_name text,
  p_sku text default null,
  p_barcode text default null,
  p_description text default null,
  p_category_id uuid default null,
  p_supplier_id uuid default null,
  p_unit text default null,
  p_cost_price numeric default 0,
  p_selling_price numeric default 0,
  p_wholesale_price numeric default 0,
  p_tax_category_code text default null,
  p_reorder_level numeric default 0,
  p_image_url text default null,
  p_is_active boolean default true,
  p_brand_id uuid default null,
  p_id uuid default null,
  p_efris_commodity_category_id text default null,
  p_efris_measure_unit text default null,
  p_reset_efris_registration boolean default false,
  p_expiry_date date default null,
  p_has_batches boolean default false
) returns jsonb
language plpgsql security definer as $$
declare
  v_product jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin() then
    if p_business_id is distinct from auth_business_id()
       or (p_id is not null and not exists (select 1 from products where id = p_id and business_id = p_business_id)) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
  end if;
  if p_id is null then
    insert into products (business_id, name, sku, barcode, description, category_id, supplier_id, unit,
      cost_price, selling_price, wholesale_price, tax_category_code, reorder_level, image_url, is_active, brand_id,
      efris_commodity_category_id, efris_measure_unit, expiry_date, has_batches)
    values (p_business_id, p_name, p_sku, p_barcode, p_description, p_category_id, p_supplier_id, p_unit,
      p_cost_price, p_selling_price, p_wholesale_price, p_tax_category_code, p_reorder_level, p_image_url, p_is_active, p_brand_id,
      p_efris_commodity_category_id, p_efris_measure_unit, p_expiry_date, p_has_batches)
    returning to_jsonb(products.*) into v_product;
  else
    update products set
      name = p_name, sku = p_sku, barcode = p_barcode, description = p_description,
      category_id = p_category_id, supplier_id = p_supplier_id, unit = p_unit,
      cost_price = p_cost_price, selling_price = p_selling_price, wholesale_price = p_wholesale_price,
      tax_category_code = p_tax_category_code, reorder_level = p_reorder_level,
      image_url = p_image_url, is_active = p_is_active, brand_id = p_brand_id,
      efris_commodity_category_id = p_efris_commodity_category_id,
      efris_measure_unit = p_efris_measure_unit,
      efris_registered_at = case when p_reset_efris_registration then null else efris_registered_at end,
      expiry_date = p_expiry_date,
      has_batches = p_has_batches
    where id = p_id
    returning to_jsonb(products.*) into v_product;
  end if;
  return v_product;
end;
$$;
grant execute on function upsert_product(uuid, text, text, text, text, uuid, uuid, text, numeric, numeric, numeric, text, numeric, text, boolean, uuid, uuid, text, text, boolean, date, boolean) to authenticated;

-- create_branch (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function create_branch(
  p_business_id uuid,
  p_name text,
  p_phone text default null,
  p_email text default null,
  p_address text default null,
  p_location text default null,
  p_contact_person text default null
) returns jsonb
language plpgsql security definer as $$
declare
  v_branch jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and p_business_id is distinct from auth_business_id() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  insert into branches (business_id, name, is_main, is_active, phone, email, address, location, contact_person)
  values (p_business_id, p_name, false, true, p_phone, p_email, p_address, p_location, p_contact_person)
  returning to_jsonb(branches.*) into v_branch;
  return v_branch;
end;
$$;
grant execute on function create_branch(uuid, text, text, text, text, text, text) to authenticated;

-- update_branch (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function update_branch(
  p_branch_id uuid,
  p_name text,
  p_phone text default null,
  p_email text default null,
  p_address text default null,
  p_location text default null,
  p_contact_person text default null
) returns jsonb
language plpgsql security definer as $$
declare
  v_branch jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and not exists (select 1 from branches where id = p_branch_id and business_id = auth_business_id()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  update branches set
    name = p_name,
    phone = p_phone,
    email = p_email,
    address = p_address,
    location = p_location,
    contact_person = p_contact_person
  where id = p_branch_id
  returning to_jsonb(branches.*) into v_branch;
  return v_branch;
end;
$$;
grant execute on function update_branch(uuid, text, text, text, text, text, text) to authenticated;

-- delete_branch (latest definition: 20260101110000_v8c.sql; guard added)
create or replace function delete_branch(
  p_branch_id uuid
) returns void
language plpgsql security definer as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and not exists (select 1 from branches where id = p_branch_id and business_id = auth_business_id()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  delete from branches where id = p_branch_id;
end;
$$;
grant execute on function delete_branch(uuid) to authenticated;

-- create_delivery_from_sale (latest definition: 20260101170000_v8i.sql; guard added)
CREATE OR REPLACE FUNCTION create_delivery_from_sale(
  p_sale_id UUID,
  p_assigned_to_id UUID DEFAULT NULL,
  p_priority TEXT DEFAULT 'normal',
  p_estimated_delivery TIMESTAMPTZ DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_sale RECORD;
  v_delivery_id UUID;
  v_delivery_number TEXT;
  v_delivery jsonb;
  v_item RECORD;
BEGIN
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and not exists (select 1 from sales where id = p_sale_id and business_id = auth_business_id()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  -- Fetch sale
  SELECT * INTO v_sale FROM sales WHERE id = p_sale_id;
  IF v_sale IS NULL THEN
    RAISE EXCEPTION 'Sale not found';
  END IF;

  -- Check delivery not already created
  IF EXISTS (SELECT 1 FROM deliveries WHERE sale_id = p_sale_id) THEN
    RAISE EXCEPTION 'Delivery already exists for this sale';
  END IF;

  -- Generate delivery number
  v_delivery_number := next_delivery_number(v_sale.business_id);

  -- Create delivery
  INSERT INTO deliveries (
    business_id, branch_id, delivery_number, sale_id, customer_id,
    status, priority, delivery_address, delivery_notes,
    assigned_to_id, estimated_delivery
  ) VALUES (
    v_sale.business_id, v_sale.branch_id, v_delivery_number, p_sale_id, v_sale.customer_id,
    CASE WHEN p_assigned_to_id IS NOT NULL THEN 'assigned' ELSE 'pending' END,
    p_priority,
    v_sale.delivery_address,
    v_sale.notes,
    p_assigned_to_id,
    p_estimated_delivery
  ) RETURNING id INTO v_delivery_id;

  -- Copy sale items into delivery_items
  INSERT INTO delivery_items (delivery_id, product_id, product_name, quantity, unit_price)
  SELECT v_delivery_id, si.product_id, si.product_name, si.quantity, si.unit_price
  FROM sale_items si WHERE si.sale_id = p_sale_id;

  -- Log initial status
  INSERT INTO delivery_status_log (delivery_id, status, notes, changed_by)
  VALUES (v_delivery_id, 'pending', 'Auto-created from sale', 'system');

  -- Build response
  SELECT to_jsonb(d.*) INTO v_delivery FROM deliveries d WHERE d.id = v_delivery_id;
  RETURN v_delivery;
END;
$$;
grant execute on function create_delivery_from_sale(UUID, UUID, TEXT, TIMESTAMPTZ) to authenticated;

-- insert_notification (latest definition: 20260102010000_v12_ai_notifications.sql; guard added)
create or replace function insert_notification(
  p_business_id uuid,
  p_user_id uuid,
  p_title text,
  p_body text,
  p_type text default 'info',
  p_route text default null,
  p_ai_priority text default 'low'
) returns uuid
language plpgsql security definer as $$
declare
  v_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not is_superadmin()
     and p_business_id is distinct from auth_business_id() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  insert into notifications (business_id, user_id, title, body, type, route, ai_priority)
  values (p_business_id, p_user_id, p_title, p_body, p_type, p_route, p_ai_priority)
  returning id into v_id;
  return v_id;
end;
$$;
grant execute on function insert_notification(uuid, uuid, text, text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------
-- 3. Indexes
-- ---------------------------------------------------------------------
create index if not exists idx_sale_items_sale on sale_items(sale_id);
create index if not exists idx_sale_items_product on sale_items(product_id);
create index if not exists idx_payments_sale on payments(sale_id);
create index if not exists idx_stock_movements_business_created on stock_movements(business_id, created_at desc);
create index if not exists idx_stock_movements_product on stock_movements(product_id);
create index if not exists idx_efris_invoices_business_status on efris_invoices(business_id, status);
create index if not exists idx_efris_invoices_sale on efris_invoices(sale_id);
create index if not exists idx_customers_business on customers(business_id);
create index if not exists idx_orders_business_created on orders(business_id, created_at desc);

