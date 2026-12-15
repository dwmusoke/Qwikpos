-- =====================================================================
-- QWICKPOS — v18: Snapshot cost_price onto sale_items at sale time
--
-- sale_items historically didn't record the product's cost at the moment
-- of sale, so P&L/BI COGS had to be recomputed with TODAY's product cost
-- (wrong after any cost-price change; the BI view even read a
-- non-existent sale_items.cost_price and always got 0).
--
--   * cost_price column (base currency, mirrors products.cost_price).
--   * BEFORE INSERT trigger fills it from products.cost_price when the
--     client didn't supply one — covers POS checkout, offline-queue
--     flush, quotation conversion and any future client. The POS also
--     sends it explicitly (snapshot at cart time); trigger respects a
--     non-null client value.
--   * Existing rows keep NULL; readers fall back to current product
--     cost for those (see accounting fallback + BI view).
-- =====================================================================

alter table sale_items add column if not exists cost_price numeric(18,2);

create or replace function snapshot_sale_item_cost()
returns trigger
language plpgsql security definer
set search_path = public
as $$
begin
  if new.cost_price is null and new.product_id is not null then
    select cost_price into new.cost_price
    from products
    where id = new.product_id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sale_items_snapshot_cost on sale_items;
create trigger trg_sale_items_snapshot_cost
  before insert on sale_items
  for each row execute function snapshot_sale_item_cost();
