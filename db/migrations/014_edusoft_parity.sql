-- 014_edusoft_parity: what EduSoft does that AKB ERP did not (EduSoft review, 8 Dec 2026).
--  * Voucher numbers: BPV/BRV for bank payments and receipts, TV for transfers, CLV for year-end closing.
--  * Taxes: rates kept in a table (filled in by accounts, all 0 until the team confirms them), charged on OGs
--    when they are submitted and posted on each dispatch; tax amounts recorded on company invoices.
--  * Company invoice detail (truck, bilty, gate pass, gross, discount, GST, AIT, freight) and a second-person check.
--  * Authority letters for lifting directly from a company plant or stockholder.
--  * BG clearance: the company's late-payment charges per invoice, with bank charges and FED, and a total cost per BG;
--    bank BG commission slabs.
--  * Cheque books, transfers between cash/bank accounts (also between agencies), year-end closing, voucher remarks.

-- ---------------------------------------------------------------------------
-- Voucher numbering. An entry may carry its own prefix (BPV/BRV); otherwise it comes from the source type.
alter table journal_entries add column doc_prefix text check (doc_prefix is null or doc_prefix ~ '^[A-Z]{2,4}$');

create or replace function voucher_prefix(p_source text) returns text language sql immutable as $$
  select case p_source
           when 'dispatch'        then 'SV'
           when 'receipt'         then 'CRV'
           when 'receipt_voucher' then 'CRV'
           when 'payment_voucher' then 'CPV'
           when 'company_invoice' then 'PV'
           when 'opening'         then 'OPV'
           when 'transfer'        then 'TV'
           when 'closing'         then 'CLV'
           else 'JV' end
$$;

create or replace function je_before_insert() returns trigger language plpgsql as $$
begin
  if new.reversed_by is not null then
    raise exception 'A new entry cannot already be reversed' using errcode = 'P0001';
  end if;
  if new.status = 'posted' then
    perform assert_day_open(new.business_date);
    new.posted_at := now();
    new.posted_txid := txid_current();
    new.entry_no := next_doc_no(coalesce(new.doc_prefix, voucher_prefix(new.source_type)), new.business_date);
  else
    new.entry_no := null;
    new.posted_at := null;
    new.posted_txid := null;
  end if;
  return new;
end $$;

create or replace function je_before_update() returns trigger language plpgsql as $$
begin
  if old.status = 'posted' then
    if old.reversed_by is null and new.reversed_by is not null
       and (to_jsonb(new) - 'reversed_by') = (to_jsonb(old) - 'reversed_by') then
      return new;
    end if;
    raise exception 'Posted journal entry % cannot be changed; reverse it instead', old.entry_no
      using errcode = 'P0001';
  end if;
  if new.status = 'posted' then
    if old.status = 'pending_approval' and new.approved_by is not distinct from old.created_by then
      raise exception 'The person who created an entry cannot approve it' using errcode = 'P0001';
    end if;
    perform assert_day_open(new.business_date);
    new.posted_at := now();
    new.posted_txid := txid_current();
    new.entry_no := next_doc_no(coalesce(new.doc_prefix, voucher_prefix(new.source_type)), new.business_date);
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Ledger accounts used by the new postings.
insert into accounts(code, name, type, parent_id, postable)
  select v.code, v.name, v.type, p.id, true
    from (values ('1450','Sales tax paid on purchases (input)','asset','1000'),
                 ('1460','Advance income tax paid (AIT)','asset','1000'),
                 ('1900','Inter-agency current account','asset','1000'),
                 ('2310','Sales tax payable (GST on sales)','liability','2000'),
                 ('2320','Further tax payable','liability','2000'),
                 ('2330','Advance tax collected from customers','liability','2000'),
                 ('2340','Extra sales tax payable','liability','2000'),
                 ('3400','Retained earnings','equity','3000'),
                 ('5340','Company late-payment charges','expense','5000')) v(code, name, type, parent)
    join accounts p on p.code = v.parent
   where not exists (select 1 from accounts a where a.code = v.code);

-- ---------------------------------------------------------------------------
-- Tax rates (percent). Kept here so accounts can change them without a new release.
-- Seeded at 0: the real rates (filer / non-filer) are still to be confirmed by the team.
create table tax_rates (
  code            text primary key,
  name            text not null,
  applies_to      text not null check (applies_to in ('sale','purchase')),
  rate_filer      numeric(7,4) not null default 0 check (rate_filer >= 0 and rate_filer <= 100),
  rate_non_filer  numeric(7,4) not null default 0 check (rate_non_filer >= 0 and rate_non_filer <= 100),
  account_code    text not null,
  active          boolean not null default true,
  note            text,
  updated_by      int references users(id),
  updated_at      timestamptz not null default now()
);
insert into tax_rates(code, name, applies_to, account_code, note) values
  ('sales_gst',     'Sales tax (GST) on sales',            'sale',     '2310', 'Charged on top of the goods value'),
  ('sales_further', 'Further tax (unregistered buyers)',   'sale',     '2320', 'Usually only for customers without a sales tax number'),
  ('sales_ait',     'Advance income tax collected (AIT)',  'sale',     '2330', 'Advance tax collected from dealers and retailers'),
  ('sales_extra',   'Extra sales tax',                     'sale',     '2340', null),
  ('purchase_gst',  'Sales tax (GST) on purchases',        'purchase', '1450', 'Entered from the company invoice'),
  ('purchase_ait',  'Advance income tax (AIT) on purchases','purchase','1460', 'Entered from the company invoice');

-- ---------------------------------------------------------------------------
-- Company invoices: the detail on the company's invoice. Gross - discount + GST + AIT + freight = amount.
-- Older invoices have no breakdown (gross is null).
alter table company_invoices
  add column truck_no      text,
  add column bilty_no      text,
  add column gate_pass_no  text,
  add column gross         numeric(18,2) check (gross is null or gross >= 0),
  add column discount      numeric(18,2) not null default 0 check (discount >= 0),
  add column gst           numeric(18,2) not null default 0 check (gst >= 0),
  add column ait           numeric(18,2) not null default 0 check (ait >= 0),
  add column freight       numeric(18,2) not null default 0 check (freight >= 0),
  add constraint company_invoices_breakdown check (gross is null or gross - discount + gst + ait + freight = amount);

-- The view was made with i.*, which keeps the columns it had then; add the new ones.
create or replace view live_company_invoices as
  select i.* from company_invoices i join journal_entries e on e.id = i.journal_entry_id
   where e.reversed_by is null;

-- A second person checks each company invoice against the order (EduSoft "purchase invoice verification").
-- A wrong invoice is corrected by reversing its PV and entering it again.
create table company_invoice_checks (
  id           bigserial primary key,
  invoice_id   bigint not null unique references company_invoices(id),
  result       text not null check (result in ('ok','differs')),
  rate_found   numeric(18,2) check (rate_found is null or rate_found > 0),
  note         text,
  checked_by   int not null references users(id),
  checked_at   timestamptz not null default now(),
  check (result = 'ok' or note is not null)
);
create trigger company_invoice_checks_no_change before update or delete on company_invoice_checks
  for each row execute function forbid_change();

create or replace function company_invoice_checks_check() returns trigger language plpgsql as $$
begin
  if exists (select 1 from company_invoices where id = new.invoice_id and created_by = new.checked_by) then
    raise exception 'The person who entered an invoice cannot check it' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger company_invoice_checks_check before insert on company_invoice_checks
  for each row execute function company_invoice_checks_check();

-- ---------------------------------------------------------------------------
-- OGs: the customer's own invoice number (EduSoft "manual invoice no") and the taxes charged.
alter table ogs add column manual_invoice_no text;

-- The manual invoice number is often written after the OG is approved, so it stays editable.
create or replace function ogs_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'Only draft OGs can be deleted; cancel it instead' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if old.status <> 'draft' and not only_columns_change(to_jsonb(old), to_jsonb(new),
       array['status','decided_by','decided_at','decision_comment','due_date','manual_invoice_no']) then
    raise exception 'OG % can no longer be edited', old.og_no using errcode = 'P0001';
  end if;
  if old.status in ('rejected','cancelled') and new.status <> old.status then
    raise exception 'OG % is closed', old.og_no using errcode = 'P0001';
  end if;
  return new;
end $$;

-- The rates charged, fixed when the OG is submitted (from the customer's filer status).
create table og_taxes (
  og_id     bigint not null references ogs(id),
  tax_code  text not null references tax_rates(code),
  rate      numeric(7,4) not null check (rate > 0 and rate <= 100),
  primary key (og_id, tax_code)
);
create trigger og_taxes_no_change before update or delete on og_taxes
  for each row execute function forbid_change();

-- Tax posted on each dispatch.
alter table dispatches add column tax_value numeric(18,2) not null default 0;
create table dispatch_taxes (
  id           bigserial primary key,
  dispatch_id  bigint not null references dispatches(id),
  tax_code     text not null references tax_rates(code),
  rate         numeric(7,4) not null,
  base         numeric(18,2) not null,
  amount       numeric(18,2) not null check (amount >= 0),
  unique (dispatch_id, tax_code)
);
create trigger dispatch_taxes_no_change before update or delete on dispatch_taxes
  for each row execute function forbid_change();

-- Tax taken back on a sales return.
create table og_adjustment_taxes (
  id             bigserial primary key,
  adjustment_id  bigint not null references og_adjustments(id),
  tax_code       text not null references tax_rates(code),
  amount         numeric(18,2) not null check (amount >= 0),
  unique (adjustment_id, tax_code)
);
create trigger og_adjustment_taxes_no_change before update or delete on og_adjustment_taxes
  for each row execute function forbid_change();

-- OG totals now include tax: what was posted on dispatches, less returns, plus the tax still to come on what is undispatched.
create or replace view og_totals as
  select o.id as og_id,
         (coalesce(l.bags, 0) - coalesce(r.bags, 0))::bigint as bags,
         coalesce(l.goods, 0) - coalesce(r.value, 0) as goods_value,
         coalesce(d.freight, 0) as freight_value,
         coalesce(l.goods, 0) - coalesce(r.value, 0) + coalesce(d.freight, 0) - o.discount - coalesce(a.discounts, 0)
           + coalesce(d.tax, 0) - coalesce(rt.tax, 0) + coalesce(ut.tax, 0) as total_value,
         coalesce(r.bags, 0)::bigint as returned_bags,
         coalesce(r.value, 0) as returned_value,
         coalesce(a.discounts, 0) as discounts,
         (coalesce(d.tax, 0) - coalesce(rt.tax, 0) + coalesce(ut.tax, 0))::numeric(18,2) as tax_value
    from ogs o
    left join (select og_id, sum(bags) as bags, sum(bags * rate) as goods from og_lines group by og_id) l on l.og_id = o.id
    left join (select og_id, sum(freight_value) as freight, sum(tax_value) as tax from dispatches group by og_id) d on d.og_id = o.id
    left join (select ol.og_id, sum(al.bags) as bags, sum(al.bags * al.rate) as value
                 from og_adjustment_lines al join og_lines ol on ol.id = al.og_line_id group by ol.og_id) r on r.og_id = o.id
    left join (select og_id, sum(amount) as discounts from og_adjustments where kind = 'discount' group by og_id) a on a.og_id = o.id
    left join (select ad.og_id, sum(t.amount) as tax from og_adjustment_taxes t join og_adjustments ad on ad.id = t.adjustment_id
                group by ad.og_id) rt on rt.og_id = o.id
    -- Tax still to come on what is not yet dispatched, each tax rounded on its own as on a dispatch.
    left join (select u.og_id, sum(round(u.goods * t.rate / 100, 2)) as tax
                 from (select ol.og_id, sum((ol.bags - ld.dispatched) * ol.rate) as goods
                         from og_lines ol join og_line_dispatched ld on ld.og_line_id = ol.id group by ol.og_id) u
                 join og_taxes t on t.og_id = u.og_id group by u.og_id) ut on ut.og_id = o.id;

-- ---------------------------------------------------------------------------
-- Authority letters: AKB authorises a driver to lift bags directly from a company plant or a stockholder.
create table authority_letters (
  id                bigserial primary key,
  letter_no         text not null unique,            -- AL-2627-00001
  issue_date        date not null,
  valid_until       date,
  og_id             bigint references ogs(id),
  company_order_id  bigint references company_orders(id),
  supplier_id       int  references parties(id),     -- the company the bags are lifted from
  location_id       int  not null references branches(id),  -- plant, warehouse or stockholder
  customer_id       int  references parties(id),     -- who the bags go to
  product_id        int  not null references products(id),
  bags              int  not null check (bags > 0),
  driver_name       text not null,
  driver_cnic       text not null check (driver_cnic ~ '^[0-9]{5}-?[0-9]{7}-?[0-9]$'),
  driver_phone      text,
  truck_no          text not null,
  note              text,
  status            text not null default 'issued' check (status in ('issued','used','cancelled')),
  status_note       text,
  created_by        int  not null references users(id),
  created_at        timestamptz not null default now(),
  check (valid_until is null or valid_until >= issue_date)
);
create index authority_letters_date_idx on authority_letters(issue_date);

create or replace function authority_letters_check() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if old.status <> 'issued' then
      raise exception 'Authority letter % is already %', old.letter_no, old.status using errcode = 'P0001';
    end if;
    if (to_jsonb(new) - 'status' - 'status_note') <> (to_jsonb(old) - 'status' - 'status_note') then
      raise exception 'An issued authority letter cannot be changed; cancel it and issue a new one' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
create trigger authority_letters_check before update on authority_letters
  for each row execute function authority_letters_check();

-- ---------------------------------------------------------------------------
-- Bank BG commission slabs (EduSoft "Bank BG Charges"): by BG amount, a rate for the first quarter
-- and one for each later quarter. A slab with no bank applies to every bank.
create table bg_charge_slabs (
  id              serial primary key,
  bank_id         int references banks(id),
  amount_from     numeric(18,2) not null check (amount_from >= 0),
  amount_to       numeric(18,2) check (amount_to is null or amount_to > amount_from),
  first_quarter_pct numeric(7,4) not null check (first_quarter_pct >= 0),
  next_quarter_pct  numeric(7,4) not null check (next_quarter_pct >= 0),
  active          boolean not null default true,
  created_by      int references users(id),
  created_at      timestamptz not null default now()
);

-- BG clearance: when a BG's term is settled, the company's late-payment charges on each invoice
-- (days past the allowed days x over-rate per bag per day), plus the bank's charges and FED on the BG.
create table bg_clearances (
  id                bigserial primary key,
  clearance_no      text not null unique,      -- BGC-2627-00001
  security_id       int  not null references securities(id),
  clearance_date    date not null,
  days_limit        int  not null check (days_limit >= 0),
  over_rate         numeric(18,4) not null check (over_rate >= 0),   -- Rs per bag per day
  supplier_charges  numeric(18,2) not null check (supplier_charges >= 0),
  bank_charges      numeric(18,2) not null default 0 check (bank_charges >= 0),
  fed_charges       numeric(18,2) not null default 0 check (fed_charges >= 0),
  journal_entry_id  bigint unique references journal_entries(id),   -- the company's charges, when there are any
  note              text,
  created_by        int  not null references users(id),
  created_at        timestamptz not null default now()
);
create trigger bg_clearances_no_change before update or delete on bg_clearances
  for each row execute function forbid_change();

create table bg_clearance_lines (
  id                bigserial primary key,
  clearance_id      bigint not null references bg_clearances(id),
  company_invoice_id bigint not null references company_invoices(id),
  invoice_date      date not null,
  bags              int  not null,
  days              int  not null check (days >= 0),
  chargeable_days   int  not null check (chargeable_days >= 0),
  amount            numeric(18,2) not null check (amount >= 0),
  unique (clearance_id, company_invoice_id)
);
create trigger bg_clearance_lines_no_change before update or delete on bg_clearance_lines
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- Cheque books issued by the bank, and what happened to each leaf.
create table cheque_books (
  id               serial primary key,
  bank_account_id  int  not null references accounts(id),
  prefix           text,
  first_leaf       bigint not null check (first_leaf > 0),
  last_leaf        bigint not null,
  received_date    date not null,
  note             text,
  created_by       int  not null references users(id),
  created_at       timestamptz not null default now(),
  check (last_leaf >= first_leaf and last_leaf - first_leaf < 1000)
);
create trigger cheque_books_no_change before update or delete on cheque_books
  for each row execute function forbid_change();

create or replace function cheque_books_check() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from accounts where id = new.bank_account_id and control = 'bank') then
    raise exception 'A cheque book belongs to a bank account' using errcode = 'P0001';
  end if;
  if exists (select 1 from cheque_books b where b.bank_account_id = new.bank_account_id
               and coalesce(b.prefix,'') = coalesce(new.prefix,'')
               and b.first_leaf <= new.last_leaf and new.first_leaf <= b.last_leaf) then
    raise exception 'These leaves overlap a cheque book already entered' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger cheque_books_check before insert on cheque_books
  for each row execute function cheque_books_check();

create table cheque_leaves (
  id               bigserial primary key,
  cheque_book_id   int  not null references cheque_books(id),
  leaf_no          bigint not null,
  status           text not null check (status in ('used','cancelled')),
  voucher_id       bigint references cash_vouchers(id),
  reason           text,
  created_by       int  not null references users(id),
  created_at       timestamptz not null default now(),
  unique (cheque_book_id, leaf_no),
  check (status = 'used' or reason is not null)
);
create trigger cheque_leaves_no_change before update or delete on cheque_leaves
  for each row execute function forbid_change();

create or replace function cheque_leaves_check() returns trigger language plpgsql as $$
declare b record;
begin
  select * into b from cheque_books where id = new.cheque_book_id;
  if new.leaf_no < b.first_leaf or new.leaf_no > b.last_leaf then
    raise exception 'Leaf % is not in this cheque book', new.leaf_no using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger cheque_leaves_check before insert on cheque_leaves
  for each row execute function cheque_leaves_check();

-- ---------------------------------------------------------------------------
-- Transfers between cash and bank accounts (deposit, withdrawal, bank to bank), also between agencies.
-- Between agencies each agency gets its own TV through the inter-agency current account (1900).
create table fund_transfers (
  id               bigserial primary key,
  business_date    date not null,
  from_account_id  int  not null references accounts(id),
  to_account_id    int  not null references accounts(id),
  amount           numeric(18,2) not null check (amount > 0),
  mode             text not null check (mode in ('cash','cheque','online','dd')),
  reference_no     text,
  narration        text not null,
  from_entry_id    bigint not null unique references journal_entries(id),
  to_entry_id      bigint unique references journal_entries(id),
  created_by       int  not null references users(id),
  created_at       timestamptz not null default now(),
  check (from_account_id <> to_account_id)
);
create trigger fund_transfers_no_change before update or delete on fund_transfers
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- Year-end closing (July–June): income and expenses closed to retained earnings, one CLV per agency.
create table year_closings (
  id               serial primary key,
  fiscal_year      text not null check (fiscal_year ~ '^[0-9]{4}-[0-9]{2}$'),
  firm_id          int  not null references firms(id),
  closing_date     date not null,
  profit           numeric(18,2) not null,
  journal_entry_id bigint not null unique references journal_entries(id),
  created_by       int  not null references users(id),
  created_at       timestamptz not null default now(),
  unique (fiscal_year, firm_id)
);
create trigger year_closings_no_change before update or delete on year_closings
  for each row execute function forbid_change();

-- ---------------------------------------------------------------------------
-- Ready-made narrations (EduSoft "voucher remarks").
create table voucher_remarks (
  id          serial primary key,
  short_word  text not null unique,
  description text not null,
  active      boolean not null default true,
  created_by  int references users(id),
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Permissions
insert into permissions(code, description) values
  ('purchase.verify',   'Check company invoices against the order (a second person)'),
  ('authority.create',  'Issue and cancel authority letters for lifting from a company or stockholder'),
  ('tax.manage',        'Set the tax rates charged on sales'),
  ('year.close',        'Close the books at year end'),
  ('reports.read',      'See the reports: aging, profit and loss, balance sheet, registers');

insert into role_permissions(role_code, permission_code) values
  ('owner','purchase.verify'), ('owner','authority.create'), ('owner','tax.manage'), ('owner','year.close'), ('owner','reports.read'),
  ('accounts','purchase.verify'), ('accounts','tax.manage'), ('accounts','year.close'), ('accounts','reports.read'),
  ('finance','purchase.verify'), ('finance','reports.read'),
  ('procurement','authority.create'),
  ('distribution','authority.create'),
  ('auditor','reports.read');

grant select, insert on tax_rates, company_invoice_checks, og_taxes, dispatch_taxes, og_adjustment_taxes, authority_letters,
  bg_charge_slabs, bg_clearances, bg_clearance_lines, cheque_books, cheque_leaves, fund_transfers, year_closings, voucher_remarks to akb_app;
grant update on tax_rates, authority_letters, bg_charge_slabs, voucher_remarks to akb_app;
grant usage, select on sequence company_invoice_checks_id_seq, dispatch_taxes_id_seq, og_adjustment_taxes_id_seq, authority_letters_id_seq,
  bg_charge_slabs_id_seq, bg_clearances_id_seq, bg_clearance_lines_id_seq, cheque_books_id_seq, cheque_leaves_id_seq,
  fund_transfers_id_seq, year_closings_id_seq, voucher_remarks_id_seq to akb_app;
