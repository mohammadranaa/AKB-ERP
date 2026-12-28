import { useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, HashRouter, MemoryRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { useSession } from './lib/session';
import { api } from './lib/api';
import { d, initials } from './lib/format';
import { Icon } from './components/icons';
import { DEMO } from './lib/demo';

// The demo copy is a single file opened from anywhere, so it keeps its place in the URL hash.
// A hosted demo page (published link) cannot use the address bar, so it keeps its place in memory.
const Router = DEMO ? (DEMO.router === 'memory' ? MemoryRouter : HashRouter) : BrowserRouter;
import { Login, AccountSetup } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Approvals } from './pages/Approvals';
import { OgList, OgDetail } from './pages/Ogs';
import { NewOg } from './pages/NewOg';
import { DispatchQueue, GatePass } from './pages/Dispatch';
import { Stock, GoodsReceipts, Transfers } from './pages/Stock';
import { Receipts, NewReceipt } from './pages/Receipts';
import { Customers, CustomerDetail } from './pages/Customers';
import { Journals, JournalDetail, NewJournal, TrialBalance, AccountLedger } from './pages/Ledger';
import { DayClose } from './pages/DayClose';
import { Users, AuditLog, Masters } from './pages/Admin';
import { BankCharges, BgSlabs, Facilities, FacilityDetail, FinanceAlerts, FinanceOverview, Securities, SecurityDetail } from './pages/Finance';
import { CompanyOrders, CompanyOrderDetail, DealerCodes, Companies, CompanyLedger, InvoicesToCheck } from './pages/Purchases';
import { AuthorityLetters, AuthorityLetter } from './pages/Authority';
import { ChequeBooks, ChequeBookDetail, FundTransfers, TaxRates, VoucherRemarks, YearClose } from './pages/Money';
import { Report, ReportsHome } from './pages/Reports';
import { SaleInvoice, SaleInvoices } from './pages/SaleInvoices';
import { ProductPrices, Products } from './pages/Products';
import { Vouchers, NewVoucherPage, VoucherDetail, OpeningVoucher } from './pages/Vouchers';
import { ChartOfAccounts } from './pages/ChartOfAccounts';
import { BooksHealth, Cards, CashDeposits, Cheques, Expenses, PurchaseReturns } from './pages/Parity';
import { FbrInvoicing } from './pages/Fbr';
import { SalesTeam, RepPerformance, EmployeeActivity, EmployeeActivityDetail } from './pages/Team';

interface NavItem { to: string; label: string; perms: string[]; badge?: number }

function useNav(): { group: string; items: NavItem[] }[] {
  const { can } = useSession();
  const [pending, setPending] = useState(0);
  const canApprove = can('og.approve', 'journal.approve', 'reversal.approve', 'stock.adjust.approve', 'audit.read');
  const loc = useLocation();
  useEffect(() => {
    if (!canApprove) return;
    api
      .get('/api/approvals')
      .then((a) => setPending(a.ogs.length + a.journals.length + a.reversals.length + a.adjustments.length))
      .catch(() => undefined);
  }, [canApprove, loc.pathname]);
  const groups: { group: string; items: NavItem[] }[] = [
    { group: 'Overview', items: [
      { to: '/dashboard', label: 'Dashboard', perms: ['dashboard.read'] },
      { to: '/approvals', label: 'Approvals', perms: ['og.approve', 'journal.approve', 'reversal.approve', 'stock.adjust.approve', 'audit.read'], badge: pending }
    ] },
    { group: 'Sales', items: [
      { to: '/ogs', label: can('og.read') ? 'OGs' : 'My OGs', perms: ['og.read', 'og.read.own'] },
      { to: '/ogs/new', label: 'New OG', perms: ['og.create'] },
      ...(can('money.read') ? [{ to: '/sale-invoices', label: 'Sale invoices', perms: ['og.read', 'og.read.own'] }] : []),
      { to: '/customers', label: can('og.read') ? 'Customers' : 'My customers', perms: ['money.read'] }
    ] },
    { group: 'Products', items: [
      { to: '/products', label: 'Products', perms: ['masters.read', 'products.add'] },
      { to: '/products/prices', label: 'Product prices', perms: ['price.floor'] }
    ] },
    { group: 'Team', items: [
      { to: '/team', label: can('team.read') ? 'Sales team' : 'My performance', perms: ['team.read', 'og.read.own'] },
      { to: '/team/activity', label: 'Employee activity', perms: ['team.read'] }
    ] },
    { group: 'Distribution', items: [
      { to: '/dispatch', label: 'Dispatch queue', perms: ['dispatch.create', 'og.read'] },
      { to: '/stock', label: 'Branch stock', perms: ['stock.read'] },
      { to: '/stock/receipts', label: 'Goods receipts', perms: ['stock.receive', 'stock.read'] },
      { to: '/stock/transfers', label: 'Transfers', perms: ['stock.transfer', 'stock.read'] },
      { to: '/authority-letters', label: 'Authority letters', perms: ['authority.create', 'og.read'] }
    ] },
    { group: 'Purchases', items: [
      { to: '/purchases', label: 'Company orders', perms: ['purchase.read'] },
      { to: '/purchases/companies', label: 'Company ledgers', perms: ['purchase.read'] },
      { to: '/purchases/dealer-codes', label: 'Dealer codes', perms: ['purchase.read'] },
      { to: '/purchases/invoice-checks', label: 'Invoice checking', perms: ['purchase.verify', 'purchase.read'] },
      { to: '/purchases/returns', label: 'Returns to companies', perms: ['purchase.read'] }
    ] },
    { group: 'Accounts', items: [
      { to: '/receipts', label: 'Customer receipts', perms: ['receipt.read'] },
      { to: '/receipts/new', label: 'New receipt', perms: ['receipt.create'] },
      { to: '/cheques', label: 'Cheques in hand', perms: ['receipt.read'] },
      { to: '/cash-deposits', label: 'Cash to bank', perms: ['voucher.create', 'ledger.read'] },
      { to: '/expenses', label: 'Expenses', perms: ['voucher.create', 'ledger.read'] },
      { to: '/fbr', label: 'FBR invoicing', perms: ['fbr.read'] },
      { to: '/vouchers', label: 'Payment & receipt vouchers', perms: ['voucher.create', 'ledger.read'] },
      { to: '/vouchers/new', label: 'New payment', perms: ['voucher.create'] },
      { to: '/transfers', label: 'Transfers (TV)', perms: ['voucher.create', 'ledger.read'] },
      { to: '/cheque-books', label: 'Cheque books', perms: ['voucher.create', 'ledger.read'] },
      { to: '/voucher-remarks', label: 'Ready-made narrations', perms: ['voucher.create', 'ledger.read'] },
      { to: '/tax-rates', label: 'Tax rates', perms: ['tax.manage', 'ledger.read'] },
      { to: '/days', label: 'Day close', perms: ['day.close', 'ledger.read'] },
      { to: '/year-close', label: 'Year-end closing', perms: ['year.close', 'ledger.read'] }
    ] },
    { group: 'Reports', items: [
      { to: '/reports', label: 'All reports', perms: ['reports.read', 'purchase.read', 'finance.read'] },
      { to: '/reports/aging', label: 'Aging and markup', perms: ['reports.read'] },
      { to: '/reports/profit-loss', label: 'Profit and loss', perms: ['reports.read'] },
      { to: '/reports/balance-sheet', label: 'Balance sheet', perms: ['reports.read'] },
      { to: '/reports/books-health', label: 'Books health', perms: ['reports.read', 'ledger.read'] }
    ] },
    { group: 'Ledger', items: [
      { to: '/ledger/journals', label: 'Journals', perms: ['ledger.read'] },
      { to: '/ledger/trial-balance', label: 'Trial balance', perms: ['ledger.read'] },
      { to: '/ledger/accounts', label: 'Chart of accounts', perms: ['ledger.read', 'accounts.manage'] },
      { to: '/ledger/journals/new', label: 'New journal', perms: ['journal.create'] }
    ] },
    { group: 'Finance', items: [
      { to: '/finance', label: 'Banks & exposure', perms: ['finance.read'] },
      { to: '/finance/alerts', label: 'Reminders', perms: ['finance.alerts', 'finance.read'] },
      { to: '/finance/facilities', label: 'Bank facilities', perms: ['finance.read'] },
      { to: '/finance/securities', label: 'BGs & securities', perms: ['finance.read'] },
      { to: '/finance/charges', label: 'Bank charges', perms: ['finance.read'] },
      { to: '/finance/bg-slabs', label: 'BG commission slabs', perms: ['finance.read'] },
      { to: '/finance/cards', label: 'Credit cards', perms: ['finance.read'] }
    ] },
    { group: 'Administration', items: [
      { to: '/admin/users', label: 'Users', perms: ['users.manage'] },
      { to: '/admin/masters', label: 'Products, locations & parties', perms: ['masters.write'] },
      { to: '/admin/audit', label: 'Audit log', perms: ['audit.read'] }
    ] }
  ];
  return groups.map((g) => ({ ...g, items: g.items.filter((i) => can(...i.perms)) })).filter((g) => g.items.length);
}

function home(can: (...p: string[]) => boolean): string {
  if (can('dashboard.read')) return '/dashboard';
  if (can('og.create')) return '/ogs';
  if (can('dispatch.create')) return '/dispatch';
  if (can('receipt.create')) return '/receipts/new';
  if (can('users.manage')) return '/admin/users';
  if (can('stock.read')) return '/stock';
  return '/ogs';
}

const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner / Director', finance: 'Finance', procurement: 'Procurement', sales: 'Sales rep',
  distribution: 'Distribution', accounts: 'Accounts', auditor: 'Auditor · read-only', admin: 'Admin'
};

/** Phone tab bar: the first four screens this person can use, in order of everyday use. */
const TAB_PRIORITY: { to: string; label: string; icon: string }[] = [
  { to: '/dashboard', label: 'Home', icon: 'home' },
  { to: '/dispatch', label: 'Dispatch', icon: 'truck' },
  { to: '/ogs', label: 'OGs', icon: 'list' },
  { to: '/ogs/new', label: 'New OG', icon: 'plus' },
  { to: '/receipts/new', label: 'Receive', icon: 'cash' },
  { to: '/approvals', label: 'Approve', icon: 'check' },
  { to: '/stock', label: 'Stock', icon: 'box' },
  { to: '/customers', label: 'Customers', icon: 'people' },
  { to: '/days', label: 'Day close', icon: 'lock' },
  { to: '/ledger/journals', label: 'Ledger', icon: 'book' },
  { to: '/admin/users', label: 'Users', icon: 'user' },
  { to: '/admin/audit', label: 'Audit', icon: 'shield' }
];

/**
 * On phones, tables are shown as cards. Each cell needs its column heading as a label;
 * this copies the heading text onto every cell whenever a table renders or changes.
 */
function useCardLabels() {
  useEffect(() => {
    const label = (root: ParentNode) => {
      root.querySelectorAll<HTMLTableElement>('table.t').forEach((t) => {
        const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent?.trim() ?? '');
        if (!heads.length) return;
        t.querySelectorAll('tbody tr, tfoot tr').forEach((tr) => {
          let col = 0;
          for (const td of [...tr.children] as HTMLTableCellElement[]) {
            const want = heads[col] ?? '';
            if (td.colSpan > 1) td.removeAttribute('data-label');
            else if (td.getAttribute('data-label') !== want) td.setAttribute('data-label', want);
            col += td.colSpan || 1;
          }
        });
      });
    };
    label(document);
    let queued = false;
    const obs = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; label(document); });
    });
    obs.observe(document.body, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, []);
}

function Shell({ children }: { children: ReactNode }) {
  const { me, signOut } = useSession();
  const nav = useNav();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useCardLabels();
  useEffect(() => { setOpen(false); window.scrollTo(0, 0); }, [loc.pathname]);
  useEffect(() => {
    document.body.style.overflow = open ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [open]);
  const [theme, setTheme] = useState<string>(() => {
    try { return localStorage.getItem('akb.theme') ?? 'auto'; } catch { return 'auto'; }
  });
  useEffect(() => {
    if (theme === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('akb.theme', theme); } catch { /* ignore */ }
  }, [theme]);
  if (!me) return null;
  const allowed = nav.flatMap((g) => g.items);
  const badgeFor = (to: string) => allowed.find((i) => i.to === to)?.badge;
  const tabs = TAB_PRIORITY.filter((t) => allowed.some((i) => i.to === t.to)).slice(0, 4);
  const themeSelect = (cls: string) => (
    <select className={`input ${cls}`} style={{ width: 'auto', minHeight: 30 }} value={theme} onChange={(e) => setTheme(e.target.value)} aria-label="Theme">
      <option value="auto">Theme: system</option>
      <option value="light">Theme: light</option>
      <option value="dark">Theme: dark</option>
    </select>
  );
  return (
    <div className="shell">
      <div className={`drawer-backdrop${open ? ' open' : ''}`} onClick={() => setOpen(false)} />
      <aside className={`sidebar${open ? ' open' : ''}`} aria-label="Main menu">
        <div className="brand">
          <div className="brand-mark">A</div>
          <div>
            <div className="brand-name">AKB GROUP</div>
            <div className="brand-sub">Operations ERP</div>
          </div>
        </div>
        {nav.map((g) => (
          <div className="nav-group" key={g.group}>
            <div className="nav-group-title">{g.group}</div>
            {g.items.map((i) => (
              <NavLink key={i.to} to={i.to} end onClick={() => setOpen(false)} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
                {i.label}
                {!!i.badge && <span className="nav-badge">{i.badge}</span>}
              </NavLink>
            ))}
          </div>
        ))}
        <div className="sidebar-foot">
          Business date
          <strong>{d(me.businessDate).toUpperCase()}</strong>
        </div>
        <div className="drawer-foot">
          <div><strong>{me.fullName}</strong><div className="small" style={{ color: '#94bce3' }}>{ROLE_LABEL[me.role] ?? me.role}</div></div>
          {themeSelect('')}
          <button className="btn" onClick={signOut}>Sign out</button>
        </div>
      </aside>
      <div className="main">
        <header className="topbar no-print">
          <button className="menu-btn" onClick={() => setOpen(!open)} aria-label="Open menu" aria-expanded={open}><Icon name="menu" /></button>
          <span className="topbar-brand menu-only">AKB</span>
          <span className="day-pill"><span className="dot" style={{ background: 'var(--green)' }} />{d(me.businessDate)}</span>
          <div className="spacer" />
          {themeSelect('hide-sm')}
          <div className="user-chip">
            <div className="avatar" title={me.fullName}>{initials(me.fullName)}</div>
            <div className="hide-sm">
              <div style={{ fontWeight: 600 }}>{me.fullName}</div>
              <div className="small muted">{ROLE_LABEL[me.role] ?? me.role}</div>
            </div>
          </div>
          <button className="btn btn-sm hide-sm" onClick={signOut}>Sign out</button>
        </header>
        {DEMO && <div className="demo-band no-print">Demo copy · made-up data · nothing is saved</div>}
        <main className="content">{children}</main>
        <nav className="tabbar no-print" aria-label="Quick links">
          {tabs.map((t) => (
            <NavLink key={t.to} to={t.to} end className={({ isActive }) => (isActive ? 'active' : '')}>
              <Icon name={t.icon} />
              {t.label}
              {!!badgeFor(t.to) && <span className="tab-badge">{badgeFor(t.to)}</span>}
            </NavLink>
          ))}
          <button onClick={() => setOpen(true)}><Icon name="more" />More</button>
        </nav>
      </div>
    </div>
  );
}

function Guard({ perms, children }: { perms: string[]; children: ReactNode }) {
  const { can } = useSession();
  if (!can(...perms)) return <div className="note note-amber">You do not have access to this screen.</div>;
  return <>{children}</>;
}

export function App() {
  const { me, ready, can } = useSession();
  if (!ready) return <div className="login"><div className="muted">Loading…</div></div>;
  if (!me) return <Login />;
  if (me.scope !== 'full') return <AccountSetup />;
  return (
    <Router>
      <Shell>
        <Routes>
          <Route path="/" element={<Navigate to={home(can)} replace />} />
          <Route path="/dashboard" element={<Guard perms={['dashboard.read']}><Dashboard /></Guard>} />
          <Route path="/approvals" element={<Approvals />} />
          <Route path="/ogs" element={<Guard perms={['og.read', 'og.read.own']}><OgList /></Guard>} />
          <Route path="/ogs/new" element={<Guard perms={['og.create']}><NewOg /></Guard>} />
          <Route path="/ogs/:id" element={<Guard perms={['og.read', 'og.read.own']}><OgDetail /></Guard>} />
          <Route path="/dispatch" element={<Guard perms={['dispatch.create', 'og.read']}><DispatchQueue /></Guard>} />
          <Route path="/dispatch/:id/gate-pass" element={<GatePass />} />
          <Route path="/stock" element={<Guard perms={['stock.read']}><Stock /></Guard>} />
          <Route path="/stock/receipts" element={<Guard perms={['stock.read']}><GoodsReceipts /></Guard>} />
          <Route path="/stock/transfers" element={<Guard perms={['stock.read']}><Transfers /></Guard>} />
          <Route path="/receipts" element={<Guard perms={['receipt.read']}><Receipts /></Guard>} />
          <Route path="/receipts/new" element={<Guard perms={['receipt.create']}><NewReceipt /></Guard>} />
          <Route path="/cheques" element={<Guard perms={['receipt.read']}><Cheques /></Guard>} />
          <Route path="/cash-deposits" element={<Guard perms={['voucher.create', 'ledger.read']}><CashDeposits /></Guard>} />
          <Route path="/expenses" element={<Guard perms={['voucher.create', 'ledger.read']}><Expenses /></Guard>} />
          <Route path="/fbr" element={<Guard perms={['fbr.read']}><FbrInvoicing /></Guard>} />
          <Route path="/customers" element={<Guard perms={['money.read']}><Customers /></Guard>} />
          <Route path="/customers/:id" element={<Guard perms={['money.read']}><CustomerDetail /></Guard>} />
          <Route path="/ledger/journals" element={<Guard perms={['ledger.read']}><Journals /></Guard>} />
          <Route path="/ledger/journals/new" element={<Guard perms={['journal.create']}><NewJournal /></Guard>} />
          <Route path="/ledger/journals/:id" element={<Guard perms={['ledger.read']}><JournalDetail /></Guard>} />
          <Route path="/ledger/trial-balance" element={<Guard perms={['ledger.read']}><TrialBalance /></Guard>} />
          <Route path="/ledger/accounts/:id" element={<Guard perms={['ledger.read']}><AccountLedger /></Guard>} />
          <Route path="/team" element={<Guard perms={['team.read', 'og.read.own']}><SalesTeam /></Guard>} />
          <Route path="/team/reps/:id" element={<Guard perms={['team.read', 'og.read.own']}><RepPerformance /></Guard>} />
          <Route path="/team/activity" element={<Guard perms={['team.read']}><EmployeeActivity /></Guard>} />
          <Route path="/team/activity/:id" element={<Guard perms={['team.read']}><EmployeeActivityDetail /></Guard>} />
          <Route path="/purchases" element={<Guard perms={['purchase.read']}><CompanyOrders /></Guard>} />
          <Route path="/purchases/orders/:id" element={<Guard perms={['purchase.read']}><CompanyOrderDetail /></Guard>} />
          <Route path="/purchases/dealer-codes" element={<Guard perms={['purchase.read', 'masters.read']}><DealerCodes /></Guard>} />
          <Route path="/vouchers" element={<Guard perms={['voucher.create', 'ledger.read']}><Vouchers /></Guard>} />
          <Route path="/vouchers/new" element={<Guard perms={['voucher.create']}><NewVoucherPage /></Guard>} />
          <Route path="/vouchers/opening" element={<Guard perms={['opening.create']}><OpeningVoucher /></Guard>} />
          <Route path="/vouchers/:id" element={<Guard perms={['voucher.create', 'ledger.read']}><VoucherDetail /></Guard>} />
          <Route path="/ledger/accounts" element={<Guard perms={['ledger.read', 'accounts.manage']}><ChartOfAccounts /></Guard>} />
          <Route path="/days" element={<Guard perms={['day.close', 'ledger.read']}><DayClose /></Guard>} />
          <Route path="/finance" element={<Guard perms={['finance.read']}><FinanceOverview /></Guard>} />
          <Route path="/finance/alerts" element={<Guard perms={['finance.alerts', 'finance.read']}><FinanceAlerts /></Guard>} />
          <Route path="/finance/facilities" element={<Guard perms={['finance.read']}><Facilities /></Guard>} />
          <Route path="/finance/facilities/:id" element={<Guard perms={['finance.read']}><FacilityDetail /></Guard>} />
          <Route path="/finance/securities" element={<Guard perms={['finance.read']}><Securities /></Guard>} />
          <Route path="/finance/securities/:id" element={<Guard perms={['finance.read']}><SecurityDetail /></Guard>} />
          <Route path="/finance/charges" element={<Guard perms={['finance.read']}><BankCharges /></Guard>} />
          <Route path="/purchases/companies" element={<Guard perms={['purchase.read']}><Companies /></Guard>} />
          <Route path="/purchases/companies/:id" element={<Guard perms={['purchase.read']}><CompanyLedger /></Guard>} />
          <Route path="/admin/users" element={<Guard perms={['users.manage']}><Users /></Guard>} />
          <Route path="/admin/masters" element={<Guard perms={['masters.write']}><Masters /></Guard>} />
          <Route path="/admin/audit" element={<Guard perms={['audit.read']}><AuditLog /></Guard>} />
          <Route path="/purchases/invoice-checks" element={<Guard perms={['purchase.verify', 'purchase.read']}><InvoicesToCheck /></Guard>} />
          <Route path="/purchases/returns" element={<Guard perms={['purchase.read']}><PurchaseReturns /></Guard>} />
          <Route path="/authority-letters" element={<Guard perms={['authority.create', 'og.read', 'purchase.read']}><AuthorityLetters /></Guard>} />
          <Route path="/authority-letters/:id" element={<Guard perms={['authority.create', 'og.read', 'purchase.read']}><AuthorityLetter /></Guard>} />
          <Route path="/transfers" element={<Guard perms={['voucher.create', 'ledger.read']}><FundTransfers /></Guard>} />
          <Route path="/cheque-books" element={<Guard perms={['voucher.create', 'ledger.read']}><ChequeBooks /></Guard>} />
          <Route path="/cheque-books/:id" element={<Guard perms={['voucher.create', 'ledger.read']}><ChequeBookDetail /></Guard>} />
          <Route path="/voucher-remarks" element={<Guard perms={['voucher.create', 'ledger.read']}><VoucherRemarks /></Guard>} />
          <Route path="/tax-rates" element={<Guard perms={['tax.manage', 'ledger.read', 'reports.read']}><TaxRates /></Guard>} />
          <Route path="/year-close" element={<Guard perms={['year.close', 'ledger.read']}><YearClose /></Guard>} />
          <Route path="/reports" element={<Guard perms={['reports.read', 'purchase.read', 'finance.read']}><ReportsHome /></Guard>} />
          <Route path="/reports/books-health" element={<Guard perms={['reports.read', 'ledger.read']}><BooksHealth /></Guard>} />
          <Route path="/reports/:key" element={<Guard perms={['reports.read', 'purchase.read', 'finance.read']}><Report /></Guard>} />
          <Route path="/sale-invoices" element={<Guard perms={['og.read', 'og.read.own']}><SaleInvoices /></Guard>} />
          <Route path="/sale-invoices/:id" element={<Guard perms={['og.read', 'og.read.own', 'dispatch.create']}><SaleInvoice /></Guard>} />
          <Route path="/finance/bg-slabs" element={<Guard perms={['finance.read']}><BgSlabs /></Guard>} />
          <Route path="/finance/cards" element={<Guard perms={['finance.read']}><Cards /></Guard>} />
          <Route path="/products" element={<Guard perms={['masters.read', 'products.add']}><Products /></Guard>} />
          <Route path="/products/prices" element={<Guard perms={['price.floor']}><ProductPrices /></Guard>} />
          <Route path="*" element={<div className="note">Page not found.</div>} />
        </Routes>
      </Shell>
    </Router>
  );
}
