-- 018_products_tab (owners' request, 9 Dec 2026): anyone (sales, accounts, distribution…) can add a new product
-- from the Products tab; only the owner sets its base price (the floor price) on the Product prices tab.
insert into permissions(code, description) values
  ('products.add', 'Add a new product (its base price is set by the owner)');

insert into role_permissions(role_code, permission_code)
  select code, 'products.add' from roles where code <> 'auditor'
on conflict do nothing;
