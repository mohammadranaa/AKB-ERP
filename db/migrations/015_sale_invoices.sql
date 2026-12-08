-- 015_sale_invoices: a sale invoice for every dispatch (one truck), numbered SI-2627-00001 as in EduSoft.
-- The invoice is the customer's document for the sale already posted by the dispatch (SV); its figures come
-- from the dispatch (goods, freight, taxes), which can never change, so only the number is stored here.

create table sale_invoices (
  id           bigserial primary key,
  invoice_no   text not null unique,
  dispatch_id  bigint not null unique references dispatches(id),
  invoice_date date not null,
  created_at   timestamptz not null default now()
);
create trigger sale_invoices_no_change before update or delete on sale_invoices
  for each row execute function forbid_change();

-- Every dispatch gets its invoice in the same transaction, whichever way it is recorded.
create or replace function dispatches_invoice() returns trigger language plpgsql as $$
begin
  insert into sale_invoices(invoice_no, dispatch_id, invoice_date)
    values (next_doc_no('SI', new.business_date), new.id, new.business_date);
  return new;
end $$;
create trigger dispatches_invoice after insert on dispatches
  for each row execute function dispatches_invoice();

-- Dispatches recorded before this migration get their invoices now, in the order they happened.
do $$
declare r record;
begin
  for r in select id, business_date from dispatches d
            where not exists (select 1 from sale_invoices s where s.dispatch_id = d.id)
            order by business_date, id loop
    insert into sale_invoices(invoice_no, dispatch_id, invoice_date)
      values (next_doc_no('SI', r.business_date), r.id, r.business_date);
  end loop;
end $$;

grant select, insert on sale_invoices to akb_app;
grant usage, select on sequence sale_invoices_id_seq to akb_app;
