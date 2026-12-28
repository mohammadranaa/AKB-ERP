-- 019_zaraipos_parity_fbr (29 Dec 2026). What ZaraiPOS (Mirqon) does that the ERP did not, checked against the code
-- on 29 Dec 2026, plus FBR digital invoicing (PRAL DI API v1.12):
--   1. customer cheques kept "in hand" until they clear (balance goes down on clearing, decision of 1 Dec 2026),
--      and customers' security (post-dated) cheques held against credit OGs
--   2. cash sent to the bank waits as "cash in transit" until the bank confirms it
--   3. expense categories and sub-categories on payment vouchers
--   4. credit cards as a bank facility, with monthly statements
--   5. short bags recovered from the transporter
--   6. returns of goods to the company (purchase returns)
--   7. security cheques given to companies: rolled over, presented, bounced
--   8. withholding tax deducted on payments to companies, and the companies' ATL status
--   9. FBR digital invoicing: seller/buyer/product tax fields and the submission log

-- ---------------------------------------------------------------------------
-- Ledger accounts.
insert into accounts(code, name, type, parent_id, postable)
  select v.code, v.name, v.type, p.id, true
    from (values ('1150','Cash in transit to bank','asset','1000'),
                 ('2350','Withholding tax deducted (payable to FBR)','liability','2000'),
                 ('4250','Short-bag recoveries from transporters','income','4000')) v(code, name, type, parent)
    join accounts p on p.code = v.parent
   where not exists (select 1 from accounts a where a.code = v.code);

-- ---------------------------------------------------------------------------
-- 1. Customer cheques. A cheque received (for payment) sits "in hand" with no posting; it is deposited with a slip
-- and only when it clears is the receipt (RV) posted and matched to the OGs planned at receipt. A bounced cheque
-- never touched the customer's balance. Security cheques (kind 'security') are held against a credit OG and are
-- returned to the customer, or presented (then they become a payment cheque).
create table customer_cheques (
  id                  bigserial primary key,
  cheque_ref          text not null unique,                 -- CHQ-2627-00001
  kind                text not null check (kind in ('payment','security')),
  party_id            int  not null references parties(id),
  og_id               bigint references ogs(id),
  instrument_no       text not null,
  drawer_bank         text not null,
  cheque_date         date not null,
  amount              numeric(18,2) not null check (amount > 0),
  received_date       date not null,
  status              text not null default 'in_hand'
                        check (status in ('in_hand','deposited','cleared','bounced','returned')),
  deposit_account_id  int references accounts(id),
  deposit_slip_no     text,
  deposited_date      date,
  closed_date         date,                                 -- cleared, bounced or returned
  receipt_id          bigint unique references receipts(id),
  planned_allocations jsonb not null default '[]'::jsonb,   -- [{ogId, amount}] applied when it clears
  note                text,
  rep_user_id         int references users(id),
  created_by          int not null references users(id),
  created_at          timestamptz not null default now(),
  check (kind = 'payment' or receipt_id is null),
  check (status not in ('deposited','cleared') or deposit_account_id is not null)
);
create index customer_cheques_party_idx on customer_cheques(party_id);
create index customer_cheques_status_idx on customer_cheques(status);

create or replace function customer_cheques_guard() returns trigger language plpgsql as $$
begin
  if new.party_id <> old.party_id or new.instrument_no <> old.instrument_no or new.amount <> old.amount
     or new.drawer_bank <> old.drawer_bank or new.cheque_ref <> old.cheque_ref then
    raise exception 'A cheque''s customer, number, bank and amount cannot be changed' using errcode = 'P0001';
  end if;
  if old.status in ('cleared','bounced','returned') then
    raise exception 'This cheque is already %', old.status using errcode = 'P0001';
  end if;
  if new.kind <> old.kind and not (old.kind = 'security' and new.kind = 'payment') then
    raise exception 'A payment cheque cannot become a security cheque' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger customer_cheques_guard before update on customer_cheques
  for each row execute function customer_cheques_guard();
create trigger customer_cheques_no_delete before delete on customer_cheques
  for each row execute function forbid_change();

create table customer_cheque_events (
  id          bigserial primary key,
  cheque_id   bigint not null references customer_cheques(id),
  kind        text not null check (kind in ('received','deposited','cleared','bounced','returned','presented')),
  event_date  date not null,
  note        text,
  created_by  int not null references users(id),
  created_at  timestamptz not null default now()
);
create index customer_cheque_events_cheque_idx on customer_cheque_events(cheque_id);
create trigger customer_cheque_events_no_change before update or delete on customer_cheque_events
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- 2. Cash sent to the bank: cash → cash in transit when it leaves, → bank when the bank confirms the deposit.
create table cash_deposits (
  id                bigserial primary key,
  deposit_no        text not null unique,                   -- CD-2627-00001
  sent_date         date not null,
  cash_account_id   int  not null references accounts(id),
  bank_account_id   int  not null references accounts(id),
  amount            numeric(18,2) not null check (amount > 0),
  carried_by        text not null,
  slip_no           text,
  status            text not null default 'in_transit' check (status in ('in_transit','confirmed','cancelled')),
  sent_entry_id     bigint not null unique references journal_entries(id),
  closed_entry_id   bigint unique references journal_entries(id),
  closed_date       date,
  closed_by         int references users(id),
  note              text,
  created_by        int not null references users(id),
  created_at        timestamptz not null default now(),
  check (status = 'in_transit' or closed_entry_id is not null)
);
create or replace function cash_deposits_guard() returns trigger language plpgsql as $$
begin
  if old.status <> 'in_transit' then
    raise exception 'This deposit is already %', old.status using errcode = 'P0001';
  end if;
  if new.amount <> old.amount or new.cash_account_id <> old.cash_account_id or new.bank_account_id <> old.bank_account_id
     or new.sent_entry_id <> old.sent_entry_id or new.deposit_no <> old.deposit_no then
    raise exception 'A deposit''s accounts and amount cannot be changed' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger cash_deposits_guard before update on cash_deposits for each row execute function cash_deposits_guard();
create trigger cash_deposits_no_delete before delete on cash_deposits for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- 3. Expense categories (with sub-categories), each booked to an expense account.
create table expense_categories (
  id          serial primary key,
  name        text not null,
  parent_id   int references expense_categories(id),
  account_id  int not null references accounts(id),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
create unique index expense_categories_name_uq on expense_categories (coalesce(parent_id, 0), lower(name));
create or replace function expense_categories_check() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from accounts where id = new.account_id and type = 'expense' and postable) then
    raise exception 'An expense category must book to an expense account' using errcode = 'P0001';
  end if;
  if new.parent_id is not null and exists (select 1 from expense_categories where id = new.parent_id and parent_id is not null) then
    raise exception 'Sub-categories go one level deep' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger expense_categories_check before insert or update on expense_categories
  for each row execute function expense_categories_check();

insert into expense_categories(name, account_id)
  select v.name, a.id from (values
    ('Salaries and wages','5400'), ('Office and utilities','5500'), ('Freight and loading','5200'),
    ('Bank charges','5300'), ('Fuel and travel','5900'), ('Repairs and maintenance','5900'),
    ('Entertainment and guests','5900'), ('Other expenses','5900')) v(name, code)
  join accounts a on a.code = v.code;
insert into expense_categories(name, parent_id, account_id)
  select v.sub, p.id, p.account_id from (values
    ('Office and utilities','Electricity'), ('Office and utilities','Gas'), ('Office and utilities','Phone and internet'),
    ('Office and utilities','Rent'), ('Office and utilities','Stationery'), ('Freight and loading','Loading labour'),
    ('Freight and loading','Unloading labour'), ('Fuel and travel','Vehicle fuel'), ('Fuel and travel','Travel')) v(parent, sub)
  join expense_categories p on p.name = v.parent and p.parent_id is null;

alter table cash_vouchers
  add column expense_category_id int references expense_categories(id),
  add column withholding numeric(18,2) not null default 0 check (withholding >= 0);

-- ---------------------------------------------------------------------------
-- 4. Credit cards are a funded bank facility (their own account under 2200) with monthly statements.
alter table bank_facilities drop constraint bank_facilities_kind_check;
alter table bank_facilities add constraint bank_facilities_kind_check
  check (kind in ('bg_line','rf','cf','dcf','pledge','hypo','card','other'));
alter table bank_facilities add column card_last4 text check (card_last4 is null or card_last4 ~ '^\d{4}$');

create or replace function bank_facilities_check() returns trigger language plpgsql as $$
begin
  if new.kind in ('rf','cf','dcf','pledge','card') and new.account_id is null then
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

create table card_statements (
  id              bigserial primary key,
  facility_id     int  not null references bank_facilities(id),
  statement_date  date not null,
  amount          numeric(18,2) not null check (amount >= 0),
  minimum_due     numeric(18,2) not null default 0 check (minimum_due >= 0),
  due_date        date not null,
  note            text,
  created_by      int not null references users(id),
  created_at      timestamptz not null default now(),
  unique (facility_id, statement_date),
  check (due_date >= statement_date)
);
create or replace function card_statements_check() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from bank_facilities where id = new.facility_id and kind = 'card') then
    raise exception 'Statements are recorded on credit cards only' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger card_statements_check before insert on card_statements for each row execute function card_statements_check();
create trigger card_statements_no_change before update or delete on card_statements
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- 5. Short bags on a goods receipt recovered from the transporter, into cash or a bank account.
create table short_bag_recoveries (
  id                bigserial primary key,
  recovery_no       text not null unique,                   -- SB-2627-00001
  gr_id             bigint not null references goods_receipts(id),
  transporter_id    int references parties(id),
  transporter_name  text,
  bags              int not null check (bags > 0),
  amount            numeric(18,2) not null check (amount > 0),
  money_account_id  int not null references accounts(id),
  business_date     date not null,
  journal_entry_id  bigint not null unique references journal_entries(id),
  note              text,
  created_by        int not null references users(id),
  created_at        timestamptz not null default now(),
  check (transporter_id is not null or transporter_name is not null)
);
create or replace function short_bag_recoveries_check() returns trigger language plpgsql as $$
declare short int; done int;
begin
  select coalesce(sum(bags_short), 0) into short from goods_receipt_lines where gr_id = new.gr_id;
  select coalesce(sum(bags), 0) into done from short_bag_recoveries where gr_id = new.gr_id;
  if done + new.bags > short then
    raise exception 'Only % short bags on this receipt, % already recovered', short, done using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger short_bag_recoveries_check before insert on short_bag_recoveries
  for each row execute function short_bag_recoveries_check();
create trigger short_bag_recoveries_no_change before update or delete on short_bag_recoveries
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- 6. Goods returned to the company: bags leave the store and the company's account is debited at the purchase rate.
create table purchase_returns (
  id                bigserial primary key,
  return_no         text not null unique,                   -- PRN-2627-00001
  supplier_id       int  not null references parties(id),
  company_order_id  bigint references company_orders(id),
  branch_id         int  not null references branches(id),
  product_id        int  not null references products(id),
  bags              int  not null check (bags > 0),
  rate              numeric(18,2) not null check (rate > 0),
  amount            numeric(18,2) not null check (amount > 0),
  business_date     date not null,
  reason            text not null,
  journal_entry_id  bigint not null unique references journal_entries(id),
  created_by        int not null references users(id),
  created_at        timestamptz not null default now()
);
create trigger purchase_returns_no_change before update or delete on purchase_returns
  for each row execute function forbid_change();

alter table stock_movements drop constraint stock_movements_kind_check;
alter table stock_movements drop constraint stock_movements_check;
alter table stock_movements add constraint stock_movements_kind_check
  check (kind in ('opening','receipt','dispatch','transfer_out','transfer_in','adjustment','sales_return','purchase_return'));
alter table stock_movements add constraint stock_movements_check check (
  (kind in ('opening','receipt','transfer_in','sales_return') and bags > 0) or
  (kind in ('dispatch','transfer_out','purchase_return') and bags < 0) or
  (kind = 'adjustment'));

-- ---------------------------------------------------------------------------
-- 7. Security cheques given to the companies: rolled over (new date and amount), presented, bounced.
alter table securities add column cheque_date date;
alter table securities drop constraint securities_status_check;
alter table securities add constraint securities_status_check
  check (status in ('active','returned','expired','encashed','cancelled','bounced'));
alter table security_events drop constraint security_events_kind_check;
alter table security_events add constraint security_events_kind_check
  check (kind in ('issued','increase','decrease','transfer','renewed','margin_in','margin_out',
                  'returned','encashed','expired','cancelled','note','rolled_over','presented','bounced'));
alter table security_events add column new_amount numeric(18,2) check (new_amount is null or new_amount >= 0),
                            add column new_cheque_no text,
                            add column new_cheque_date date;

-- ---------------------------------------------------------------------------
-- 8. Withholding tax on payments to companies; the company's status on FBR's Active Taxpayers List.
alter table parties add column atl_status text check (atl_status is null or atl_status in ('active','inactive')),
                    add column atl_checked_on date;
insert into tax_rates(code, name, applies_to, account_code, note) values
  ('payment_wht', 'Withholding tax deducted on payments to companies', 'purchase', '2350',
   'Deducted from the payment and deposited with FBR; the rate depends on the company''s ATL status');

-- ---------------------------------------------------------------------------
-- 9. FBR digital invoicing.
alter table firms add column province text, add column st_registered boolean not null default true;
alter table parties add column address text,
                    add column province text,
                    add column st_registered boolean not null default false;
alter table products add column hs_code text check (hs_code is null or hs_code ~ '^\d{4}\.\d{4}$'),
                     add column fbr_uom text,
                     add column fbr_sale_type text,
                     add column fbr_rate text,
                     add column sro_schedule_no text,
                     add column sro_item_serial_no text;

create table fbr_submissions (
  id               bigserial primary key,
  sale_invoice_id  bigint not null unique references sale_invoices(id),
  mode             text not null check (mode in ('practice','sandbox','production')),
  status           text not null default 'pending' check (status in ('pending','valid','invalid','error')),
  attempts         int  not null default 0,
  payload          jsonb,
  response         jsonb,
  fbr_invoice_no   text unique,
  fbr_dated        text,
  error            text,
  last_attempt_at  timestamptz,
  submitted_by     int references users(id),
  created_at       timestamptz not null default now()
);
create or replace function fbr_submissions_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'FBR submissions are kept' using errcode = 'P0001';
  end if;
  if old.status = 'valid' then
    raise exception 'This invoice is already reported to FBR as %', old.fbr_invoice_no using errcode = 'P0001';
  end if;
  if new.sale_invoice_id <> old.sale_invoice_id then
    raise exception 'A submission cannot move to another invoice' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger fbr_submissions_guard before update or delete on fbr_submissions
  for each row execute function fbr_submissions_guard();

-- ---------------------------------------------------------------------------
-- Permissions and grants.
insert into permissions(code, description) values
  ('fbr.submit', 'Send sale invoices to FBR (digital invoicing) and fix their tax details'),
  ('fbr.read',   'See which sale invoices have been reported to FBR');
insert into role_permissions(role_code, permission_code) values
  ('owner','fbr.submit'), ('owner','fbr.read'),
  ('accounts','fbr.submit'), ('accounts','fbr.read'),
  ('admin','fbr.read'), ('auditor','fbr.read'), ('finance','fbr.read')
on conflict do nothing;

grant select, insert, update on customer_cheques, cash_deposits, expense_categories, fbr_submissions to akb_app;
grant select, insert on customer_cheque_events, card_statements, short_bag_recoveries, purchase_returns to akb_app;
grant usage, select on sequence customer_cheques_id_seq, customer_cheque_events_id_seq, cash_deposits_id_seq,
  expense_categories_id_seq, card_statements_id_seq, short_bag_recoveries_id_seq, purchase_returns_id_seq,
  fbr_submissions_id_seq to akb_app;
