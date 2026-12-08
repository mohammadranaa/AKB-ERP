-- 016_accounts_admin_visibility: the accounts and admin roles see everything (owners' instruction, 8 Dec 2026).
-- Every "see" permission is given to both roles; what each can change is unchanged.
-- When a new read permission is added, give it to owner, accounts and admin as well.
insert into role_permissions(role_code, permission_code)
  select r.code, p.code
    from roles r cross join permissions p
   where r.code in ('accounts', 'admin')
     and (p.code like '%.read' or p.code in ('dashboard.read', 'finance.alerts', 'audit.read'))
     and p.code <> 'og.read.own'
on conflict do nothing;

-- The day book download is a read too; accounts already has it.
insert into role_permissions(role_code, permission_code) values ('admin', 'daybook.export') on conflict do nothing;
