-- 013_finance_agencies: answers from the AKB master document (Dec 2026).
--  * Each agency (AKB, AA, KS Traders, Saad Traders, GFS ...) is tracked on its own: tax numbers,
--    bank accounts, dealer codes, bank facilities and guarantees, with a combined view for finance.
--  * Bank facilities (BG line, RF, CF, DCF, pledge, hypothecation) with limits that change every quarter.
--  * Securities given to companies (BG, security cheque, DCF, pledge) with their own ledger of events.
--    A BG revolves: paying a company invoice makes that amount available again (answer 7).
--  * Bank charges: BG commission per quarter, FED on it, markup, handling; counted per July–June year.
--  * Company orders can be backed by a security, chosen by the finance head (answer 18).
--  * Sales returns and rate-difference discounts are entries against the OG, which recalculate it (answer 38).

-- ---------------------------------------------------------------------------
-- Agencies (firms)
alter table firms add column ntn text, add column strn text, add column address text, add column phone text,
                  add column active boolean not null default true;
grant update on firms to akb_app;
grant usage, select on sequence firms_id_seq to akb_app;

-- Which agency a cash, bank or facility account belongs to.
alter table accounts add column firm_id int references firms(id);

-- ---------------------------------------------------------------------------
-- Banks
create table banks (
  id      serial primary key,
  code    text not null unique,
  name    text not null unique,
  active  boolean not null default true
);
insert into banks(code, name) values
  ('HBL','Habib Bank Limited'), ('MCB','MCB Bank Limited'), ('UBL','United Bank Limited'), ('ABL','Allied Bank Limited'),
  ('NBP','National Bank of Pakistan'), ('BAHL','Bank Al Habib Limited'), ('BAFL','Bank Alfalah Limited'),
  ('MEBL','Meezan Bank Limited'), ('AKBL','Askari Bank Limited'), ('FABL','Faysal Bank Limited'), ('BOP','The Bank of Punjab'),
  ('JSBL','JS Bank Limited'), ('SNBL','Soneri Bank Limited'), ('BIPL','BankIslami Pakistan Limited'),
  ('DIB','Dubai Islamic Bank Pakistan'), ('SCB','Standard Chartered Bank (Pakistan)'), ('HMB','Habib Metropolitan Bank'),
  ('BOK','The Bank of Khyber'), ('SAMBA','Samba Bank Limited'), ('ALBARAKA','Al Baraka Bank (Pakistan)'),
  ('SILK','Silkbank Limited'), ('ZTBL','Zarai Taraqiati Bank Limited');

-- ---------------------------------------------------------------------------
-- Bank facilities: what each bank has sanctioned to each agency (the BANK sheet).
-- Funded facilities (RF, CF, DCF, pledge) get their own ledger account under Bank borrowings (2200),
-- so drawdowns and repayments go through ordinary vouchers.
create table bank_facilities (
  id                 serial primary key,
  firm_id            int  not null references firms(id),
  bank_id            int  not null references banks(id),
  kind               text not null check (kind in ('bg_line','rf','cf','dcf','pledge','hypo','other')),
  title              text not null,
  offer_letter_ref   text,                               -- facility offer letter (FOL / BFL)
  sanctioned_limit   numeric(18,2) not null check (sanctioned_limit >= 0),
  account_id         int unique references accounts(id), -- funded facilities only
  start_date         date,
  expiry_date        date,
  tenor_days         int check (tenor_days is null or tenor_days between 1 and 720),   -- DCF: days before AKB repays the bank
  kibor_pct          numeric(7,4) check (kibor_pct is null or kibor_pct >= 0),        -- 3-month KIBOR used for markup
  spread_pct         numeric(7,4) check (spread_pct is null or spread_pct >= 0),      -- bank spread over KIBOR
  bg_commission_pct  numeric(7,4) check (bg_commission_pct is null or bg_commission_pct >= 0), -- per quarter
  terms              text,                                -- custom terms of the deal (answer 15)
  active             boolean not null default true,
  created_by         int not null references users(id),
  created_at         timestamptz not null default now()
);

create or replace function bank_facilities_check() returns trigger language plpgsql as $$
begin
  if new.kind in ('rf','cf','dcf','pledge') and new.account_id is null then
    raise exception 'A funded facility needs its own ledger account' using errcode = 'P0001';
  end if;
  if new.account_id is not null and not exists (
      select 1 from accounts a join accounts p on p.id = a.parent_id
       where a.id = new.account_id and a.type = 'liability' and a.postable and p.code = '2200') then
    raise exception 'A facility account must be a borrowing account under 2200' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and (new.kind <> old.kind or new.firm_id <> old.firm_id or new.account_id is distinct from old.account_id) then
    raise exception 'The agency, type and account of a facility cannot be changed' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger bank_facilities_check before insert or update on bank_facilities
  for each row execute function bank_facilities_check();

-- Limits change every quarter: every revision is kept.
create table facility_limit_changes (
  id            bigserial primary key,
  facility_id   int  not null references bank_facilities(id),
  effective_date date not null,
  new_limit     numeric(18,2) not null check (new_limit >= 0),
  note          text,
  created_by    int not null references users(id),
  created_at    timestamptz not null default now()
);
create trigger facility_limit_changes_no_change before update or delete on facility_limit_changes
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- Securities given to companies: bank guarantees, security cheques, DCF, pledges.
create table securities (
  id                 serial primary key,
  firm_id            int  not null references firms(id),
  kind               text not null check (kind in ('bg','security_cheque','dcf','pledge')),
  supplier_id        int  not null references parties(id),
  dealer_code_id     int  references dealer_codes(id),     -- the dealer code the funds sit on ("FUNDS TRF @ 113164")
  facility_id        int  references bank_facilities(id),
  bank_id            int  references banks(id),
  bank_ref_no        text,             -- BG number issued by the bank, or the cheque number
  company_ref_no     text,             -- the company's system BG number (e.g. 24832)
  cheque_pool_no     text,             -- the company's cheque pool number (e.g. 9711)
  drawn_on_account_id int references accounts(id),          -- security cheque: AKB's bank account it is drawn on
  amount             numeric(18,2) not null check (amount >= 0),
  margin_pct         numeric(6,2) check (margin_pct is null or (margin_pct >= 0 and margin_pct <= 100)),  -- 10, 15, 25, 100
  issue_date         date not null,
  expiry_date        date,
  credit_days        int check (credit_days is null or credit_days in (0,30,45,60,90,180)),
  revolving          boolean not null default true,
  commission_pct     numeric(7,4) check (commission_pct is null or commission_pct >= 0),  -- per quarter
  bg_charge_per_bag  numeric(18,2) check (bg_charge_per_bag is null or bg_charge_per_bag >= 0),
  terms              text,
  status             text not null default 'active' check (status in ('active','returned','expired','encashed','cancelled')),
  note               text,
  created_by         int not null references users(id),
  created_at         timestamptz not null default now()
);
create index securities_supplier_idx on securities(supplier_id);
create index securities_dealer_code_idx on securities(dealer_code_id);

create or replace function securities_check() returns trigger language plpgsql as $$
declare dc record; f record;
begin
  perform assert_party_kind(new.supplier_id, 'supplier', 'The company');
  if new.dealer_code_id is not null then
    select supplier_id, firm_id into dc from dealer_codes where id = new.dealer_code_id;
    if dc.supplier_id <> new.supplier_id then
      raise exception 'The dealer code belongs to a different company' using errcode = 'P0001';
    end if;
    if dc.firm_id <> new.firm_id then
      raise exception 'The dealer code belongs to a different agency' using errcode = 'P0001';
    end if;
  end if;
  if new.facility_id is not null then
    select firm_id, bank_id into f from bank_facilities where id = new.facility_id;
    if f.firm_id <> new.firm_id then
      raise exception 'The facility belongs to a different agency' using errcode = 'P0001';
    end if;
    new.bank_id := f.bank_id;
  end if;
  if new.expiry_date is not null and new.expiry_date < new.issue_date then
    raise exception 'The expiry date is before the issue date' using errcode = 'P0001';
  end if;
  if new.kind = 'security_cheque' and new.bank_ref_no is null then
    raise exception 'Enter the cheque number' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and (new.kind <> old.kind or new.firm_id <> old.firm_id or new.supplier_id <> old.supplier_id) then
    raise exception 'The type, agency and company of a security cannot be changed' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger securities_check before insert or update on securities
  for each row execute function securities_check();

-- Everything that happens to a security, in order: its ledger.
create table security_events (
  id               bigserial primary key,
  security_id      int  not null references securities(id),
  kind             text not null check (kind in ('issued','increase','decrease','transfer','renewed','margin_in','margin_out',
                                                  'returned','encashed','expired','cancelled','note')),
  event_date       date not null,
  amount           numeric(18,2) check (amount is null or amount >= 0),
  from_dealer_code_id int references dealer_codes(id),
  to_dealer_code_id   int references dealer_codes(id),
  new_expiry_date  date,
  money_account_id int references accounts(id),
  journal_entry_id bigint unique references journal_entries(id),
  note             text,
  created_by       int not null references users(id),
  created_at       timestamptz not null default now()
);
create index security_events_security_idx on security_events(security_id);
create trigger security_events_no_change before update or delete on security_events
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- Bank charges: BG commission, FED on it, markup, handling. Each one posts an expense.
create table bank_charges (
  id               bigserial primary key,
  firm_id          int  not null references firms(id),
  kind             text not null check (kind in ('bg_commission','fed','markup','handling','other')),
  facility_id      int  references bank_facilities(id),
  security_id      int  references securities(id),
  charge_date      date not null,
  period_from      date,
  period_to        date,
  fiscal_year      text not null,          -- July–June, e.g. 2026-27
  amount           numeric(18,2) not null check (amount > 0),
  money_account_id int  not null references accounts(id),
  bank_reference   text,
  journal_entry_id bigint not null unique references journal_entries(id),
  note             text,
  created_by       int not null references users(id),
  created_at       timestamptz not null default now()
);
create trigger bank_charges_no_change before update or delete on bank_charges
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- Company orders: backed by a security (chosen by the finance head); 45 credit days allowed (answer 8).
alter table company_orders drop constraint company_orders_credit_days_check;
alter table company_orders add constraint company_orders_credit_days_check check (credit_days in (0,30,45,60,90,180));
alter table company_orders add column security_id int references securities(id);

create or replace function company_orders_security_check() returns trigger language plpgsql as $$
declare s record;
begin
  if new.security_id is null then return new; end if;
  select supplier_id, firm_id, status into s from securities where id = new.security_id;
  if s.supplier_id <> new.supplier_id then
    raise exception 'The security was given to a different company' using errcode = 'P0001';
  end if;
  if s.firm_id <> new.firm_id then
    raise exception 'The security belongs to a different agency' using errcode = 'P0001';
  end if;
  if s.status <> 'active' and (tg_op = 'INSERT' or new.security_id is distinct from old.security_id) then
    raise exception 'That security is %', s.status using errcode = 'P0001';
  end if;
  return new;
end $$;
-- Runs after company_orders_check has set the agency from the dealer code.
create trigger company_orders_security_check before insert or update on company_orders
  for each row execute function company_orders_security_check();

-- What each security is carrying. A revolving security is used by what is invoiced and not yet paid;
-- a one-time security by everything invoiced. Open orders not yet invoiced are "committed".
create view security_status as
  select s.id as security_id,
         s.amount,
         x.used::numeric(18,2) as used,
         coalesce(o.pending, 0)::numeric(18,2) as committed,
         (case when s.status = 'active' then s.amount - x.used else 0 end)::numeric(18,2) as available,
         coalesce(o.invoiced, 0)::numeric(18,2) as invoiced,
         coalesce(o.paid, 0)::numeric(18,2) as paid,
         o.next_due,
         coalesce(o.orders, 0) as orders,
         coalesce(m.margin, 0)::numeric(18,2) as margin_held,
         case when s.margin_pct is not null then round(s.amount * s.margin_pct / 100, 2) end as margin_expected,
         s.expiry_date - current_date as days_to_expiry
    from securities s
    left join (
      select co.security_id, count(*)::int as orders,
             sum(st.invoiced_amount) as invoiced, sum(st.paid) as paid,
             sum(case when co.status = 'open' then greatest(st.order_value - st.invoiced_amount, 0) else 0 end) as pending,
             min(st.due_date) as next_due
        from company_orders co join company_order_status st on st.company_order_id = co.id
       where co.security_id is not null and co.status <> 'cancelled'
       group by co.security_id) o on o.security_id = s.id
    left join (
      select security_id,
             sum(case when kind = 'margin_in' then amount when kind = 'margin_out' then -amount else 0 end) as margin
        from security_events group by security_id) m on m.security_id = s.id
    cross join lateral (
      select greatest(case when s.revolving then coalesce(o.invoiced, 0) - coalesce(o.paid, 0) else coalesce(o.invoiced, 0) end, 0) as used) x;

-- Facility usage: funded facilities by their ledger balance, a BG line by the guarantees issued under it.
create view facility_status as
  select f.id as facility_id,
         f.sanctioned_limit,
         (case
           when f.account_id is not null then coalesce((select sum(p.credit - p.debit) from posted_lines p where p.account_id = f.account_id), 0)
           when f.kind = 'bg_line' then coalesce((select sum(s.amount) from securities s where s.facility_id = f.id and s.status = 'active'), 0)
           else 0
         end)::numeric(18,2) as used,
         f.expiry_date - current_date as days_to_expiry
    from bank_facilities f;

-- ---------------------------------------------------------------------------
-- Sales returns and rate-difference discounts against an OG (answer 38).
create table og_adjustments (
  id               bigserial primary key,
  adj_no           text not null unique,             -- SR-2627-00001 / DN-2627-00001
  og_id            bigint not null references ogs(id),
  kind             text not null check (kind in ('return','discount')),
  business_date    date not null,
  branch_id        int  references branches(id),     -- where returned bags go
  amount           numeric(18,2) not null check (amount > 0),
  reason           text not null,
  journal_entry_id bigint not null unique references journal_entries(id),
  created_by       int not null references users(id),
  created_at       timestamptz not null default now(),
  check ((kind = 'return') = (branch_id is not null))
);
create index og_adjustments_og_idx on og_adjustments(og_id);
create trigger og_adjustments_no_change before update or delete on og_adjustments
  for each row execute function forbid_change();

create table og_adjustment_lines (
  id             bigserial primary key,
  adjustment_id  bigint not null references og_adjustments(id),
  og_line_id     bigint not null references og_lines(id),
  product_id     int    not null references products(id),
  bags           int    not null check (bags > 0),
  rate           numeric(18,2) not null check (rate >= 0)
);
create trigger og_adjustment_lines_no_change before update or delete on og_adjustment_lines
  for each row execute function forbid_change();

-- A return cannot exceed what was dispatched on that line and not already returned.
create or replace function og_adjustment_lines_check() returns trigger language plpgsql as $$
declare sent int; back int;
begin
  select coalesce(sum(bags), 0) into sent from dispatch_lines where og_line_id = new.og_line_id;
  select coalesce(sum(bags), 0) into back from og_adjustment_lines where og_line_id = new.og_line_id;
  if back + new.bags > sent then
    raise exception 'Only % bags on this line can still be returned', sent - back using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger og_adjustment_lines_check before insert on og_adjustment_lines
  for each row execute function og_adjustment_lines_check();

-- Returned bags come back into stock.
alter table stock_movements drop constraint stock_movements_kind_check;
alter table stock_movements drop constraint stock_movements_check;
alter table stock_movements add constraint stock_movements_kind_check
  check (kind in ('opening','receipt','dispatch','transfer_out','transfer_in','adjustment','sales_return'));
alter table stock_movements add constraint stock_movements_check check (
  (kind in ('opening','receipt','transfer_in','sales_return') and bags > 0) or
  (kind in ('dispatch','transfer_out') and bags < 0) or
  (kind = 'adjustment'));

-- OG figures net of returns and discounts. Columns are added at the end so dependent views keep working.
create or replace view og_totals as
  select o.id as og_id,
         (coalesce(l.bags, 0) - coalesce(r.bags, 0))::bigint as bags,
         coalesce(l.goods, 0) - coalesce(r.value, 0) as goods_value,
         coalesce(d.freight, 0) as freight_value,
         coalesce(l.goods, 0) - coalesce(r.value, 0) + coalesce(d.freight, 0) - o.discount - coalesce(a.discounts, 0) as total_value,
         coalesce(r.bags, 0)::bigint as returned_bags,
         coalesce(r.value, 0) as returned_value,
         coalesce(a.discounts, 0) as discounts
    from ogs o
    left join (select og_id, sum(bags) as bags, sum(bags * rate) as goods from og_lines group by og_id) l on l.og_id = o.id
    left join (select og_id, sum(freight_value) as freight from dispatches group by og_id) d on d.og_id = o.id
    left join (select ol.og_id, sum(al.bags) as bags, sum(al.bags * al.rate) as value
                 from og_adjustment_lines al join og_lines ol on ol.id = al.og_line_id group by ol.og_id) r on r.og_id = o.id
    left join (select og_id, sum(amount) as discounts from og_adjustments where kind = 'discount' group by og_id) a on a.og_id = o.id;

create or replace view og_dispatched as
  select o.id as og_id,
         (coalesce((select sum(dl.bags) from og_lines ol join dispatch_lines dl on dl.og_line_id = ol.id where ol.og_id = o.id), 0)
          - coalesce((select sum(al.bags) from og_lines ol join og_adjustment_lines al on al.og_line_id = ol.id where ol.og_id = o.id), 0))::bigint as bags
    from ogs o;

-- ---------------------------------------------------------------------------
-- Ledger accounts
insert into accounts(code, name, type, parent_id, postable)
  select v.code, v.name, v.type, p.id, true
    from (values ('4150','Sales returns','income','4000'),
                 ('5310','Markup and finance cost','expense','5000'), ('5320','BG commission','expense','5000'),
                 ('5330','FED on bank charges','expense','5000')) v(code, name, type, parent)
    join accounts p on p.code = v.parent
   where not exists (select 1 from accounts a where a.code = v.code);

-- ---------------------------------------------------------------------------
-- Permissions
insert into permissions(code, description) values
  ('finance.read',   'See bank facilities, guarantees, securities, bank charges and finance alerts'),
  ('finance.manage', 'Add and change bank facilities and securities, record margin and bank charges'),
  ('finance.alerts', 'See the finance reminders (expiries, company dues, dealer codes over their security)'),
  ('firms.manage',   'Add and edit agencies (firms) and their tax numbers'),
  ('price.floor',    'Set or change the floor price of a product'),
  ('og.adjust',      'Record sales returns and rate-difference discounts against an OG');

insert into role_permissions(role_code, permission_code) values
  ('owner','finance.read'), ('owner','finance.manage'), ('owner','finance.alerts'), ('owner','firms.manage'),
  ('owner','price.floor'), ('owner','og.adjust'),
  ('finance','finance.read'), ('finance','finance.manage'), ('finance','finance.alerts'), ('finance','purchase.create'),
  ('accounts','finance.read'), ('accounts','finance.alerts'), ('accounts','og.adjust'),
  ('auditor','finance.read'),
  ('admin','finance.alerts'), ('admin','firms.manage')
on conflict do nothing;

grant select on banks to akb_app;
grant select, insert, update on bank_facilities, securities to akb_app;
grant select, insert on facility_limit_changes, security_events, bank_charges, og_adjustments, og_adjustment_lines to akb_app;
grant select on security_status, facility_status to akb_app;
grant usage, select on sequence bank_facilities_id_seq, securities_id_seq, facility_limit_changes_id_seq,
  security_events_id_seq, bank_charges_id_seq, og_adjustments_id_seq, og_adjustment_lines_id_seq to akb_app;
