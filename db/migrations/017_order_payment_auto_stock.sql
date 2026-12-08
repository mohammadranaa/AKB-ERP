-- 017_order_payment_auto_stock (owners' requests, 8 Dec 2026)
--  * How each company order is paid for: cash, cheque, a bank facility (RF/CF/DCF) or a bank guarantee / security.
--    The BG or facility is chosen when the order is booked, by whoever books it.
--  * Orders held at a company's plant or warehouse go into stock as soon as they are booked (an automatic goods
--    receipt), since no goods receipt is recorded there.
--  * Every bag dispatched is traced to the company order it came from (oldest order first at that location),
--    so sale invoices can be followed company-order-wise as in EduSoft.

-- ---------------------------------------------------------------------------
alter table company_orders
  add column payment_mode text,
  add column facility_id  int references bank_facilities(id),
  add column payment_ref  text;            -- cheque or instrument number, when known

update company_orders set payment_mode = case when security_id is not null then 'bg' else 'cash' end;

alter table company_orders
  alter column payment_mode set not null,
  alter column payment_mode set default 'cash',
  add constraint company_orders_payment_mode check (payment_mode in ('cash','cheque','facility','bg')),
  add constraint company_orders_payment_backing check (
    (payment_mode = 'bg') = (security_id is not null) and (payment_mode = 'facility') = (facility_id is not null));

create or replace function company_orders_facility_check() returns trigger language plpgsql as $$
declare f record;
begin
  if new.facility_id is null then return new; end if;
  select firm_id, kind, active, title into f from bank_facilities where id = new.facility_id;
  if f.firm_id <> new.firm_id then
    raise exception 'Facility % belongs to a different agency', f.title using errcode = 'P0001';
  end if;
  if f.kind not in ('rf','cf','dcf','other') then
    raise exception 'Facility % does not pay companies; choose a running, cash or DCF facility', f.title using errcode = 'P0001';
  end if;
  if not f.active and (tg_op = 'INSERT' or new.facility_id is distinct from old.facility_id) then
    raise exception 'Facility % is no longer active', f.title using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger company_orders_facility_check before insert or update on company_orders
  for each row execute function company_orders_facility_check();

-- ---------------------------------------------------------------------------
-- Goods receipts made by the system for orders held at a company plant or warehouse.
alter table goods_receipts add column automatic boolean not null default false;

-- ---------------------------------------------------------------------------
-- Which company order each dispatched bag came from.
create table dispatch_line_orders (
  id                bigserial primary key,
  dispatch_line_id  bigint not null references dispatch_lines(id),
  company_order_id  bigint not null references company_orders(id),
  bags              int not null check (bags > 0),
  unique (dispatch_line_id, company_order_id)
);
create index dispatch_line_orders_order_idx on dispatch_line_orders(company_order_id);
create trigger dispatch_line_orders_no_change before update or delete on dispatch_line_orders
  for each row execute function forbid_change();

-- Bags of each company order received at each location and not yet traced to a dispatch.
create or replace view company_order_unsold as
  select g.company_order_id, g.branch_id, l.product_id,
         sum(l.bags_received)::int - coalesce((
           select sum(x.bags) from dispatch_line_orders x
             join dispatch_lines dl on dl.id = x.dispatch_line_id join dispatches d on d.id = dl.dispatch_id
            where x.company_order_id = g.company_order_id and d.branch_id = g.branch_id and dl.product_id = l.product_id), 0)::int as bags
    from goods_receipts g join goods_receipt_lines l on l.gr_id = g.id
   where g.company_order_id is not null
   group by g.company_order_id, g.branch_id, l.product_id;

-- Each dispatched line takes bags from the oldest company orders received at that location (first in, first out).
-- Bags beyond what came on company orders (opening stock, transfers in) are left untraced.
create or replace function trace_dispatch_line(p_line bigint) returns void language plpgsql as $$
declare
  l record;
  left_ int;
  r record;
  take int;
begin
  select dl.id, dl.product_id, dl.bags, d.branch_id into l
    from dispatch_lines dl join dispatches d on d.id = dl.dispatch_id where dl.id = p_line;
  left_ := l.bags;
  for r in
    select u.company_order_id, u.bags
      from company_order_unsold u join company_orders o on o.id = u.company_order_id
     where u.branch_id = l.branch_id and u.product_id = l.product_id and u.bags > 0
     order by o.order_date, o.id
  loop
    exit when left_ <= 0;
    take := least(left_, r.bags);
    insert into dispatch_line_orders(dispatch_line_id, company_order_id, bags) values (l.id, r.company_order_id, take);
    left_ := left_ - take;
  end loop;
end $$;

create or replace function dispatch_lines_trace_orders() returns trigger language plpgsql as $$
begin
  perform trace_dispatch_line(new.id);
  return new;
end $$;
create trigger dispatch_lines_trace_orders after insert on dispatch_lines
  for each row execute function dispatch_lines_trace_orders();

-- Dispatches already recorded are traced now, in the order they happened.
do $$
declare d record;
begin
  for d in select dl.id from dispatch_lines dl join dispatches x on x.id = dl.dispatch_id
            order by x.business_date, x.id, dl.id loop
    perform trace_dispatch_line(d.id);
  end loop;
end $$;

-- What has been sold from each company order: bags dispatched against it and their sale value.
create or replace view company_order_sales as
  select x.company_order_id, sum(x.bags)::int as bags_sold,
         sum(x.bags * ol.rate)::numeric(18,2) as sale_value,
         count(distinct dl.dispatch_id)::int as invoices
    from dispatch_line_orders x join dispatch_lines dl on dl.id = x.dispatch_line_id join og_lines ol on ol.id = dl.og_line_id
   group by x.company_order_id;

grant select, insert on dispatch_line_orders to akb_app;
grant usage, select on sequence dispatch_line_orders_id_seq to akb_app;
grant select on company_order_unsold, company_order_sales to akb_app;
