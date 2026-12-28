// Reports, matching the ones EduSoft ships for fertilizer distribution: aging (with markup, EduSoft's "Kibor"
// report), profit and loss, balance sheet, cash and bank statement, BG usage, pending company orders,
// purchase / sales / tax registers, stock valuation and gross profit. Each can be printed or saved as CSV.
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { bags, d, rs } from '../lib/format';
import { fromP, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Empty, ErrorBox, Field, Kpi, Loading, PageHead, Panel, Seg, useApi } from '../components/ui';
import { FirmPicker } from './Finance';

interface Col { key: string; label: string; num?: boolean; money?: boolean; date?: boolean; render?: (r: any) => ReactNode }

function cellText(c: Col, r: any): string {
  const v = r[c.key];
  if (v === null || v === undefined) return '';
  return String(v);
}

// The Excel button reuses each report's CSV call: while it runs, saveCsv sends the same rows to the server for a real .xlsx.
let exportAs: { title: string; sub: string } | null = null;

/** Save the rows shown as a CSV file (opens in Excel), or as an Excel file when asked by the Excel button. */
function saveCsv(name: string, cols: Col[], rows: any[]) {
  if (exportAs) {
    const { title, sub } = exportAs;
    exportAs = null;
    void api.postDownload('/api/reports/xlsx', {
      title, sub, columns: cols.map((c) => ({ key: c.key, label: c.label, money: !!c.money, num: !!c.num })),
      rows: rows.map((r) => Object.fromEntries(cols.map((c) => [c.key, r[c.key] ?? null])))
    }, `${name}.xlsx`).catch((e) => alert(e instanceof Error ? e.message : String(e)));
    return;
  }
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = [cols.map((c) => esc(c.label)).join(','), ...rows.map((r) => cols.map((c) => esc(cellText(c, r))).join(','))];
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function Table({ cols, rows, foot, empty = 'Nothing for these dates.' }: { cols: Col[]; rows: any[]; foot?: Record<string, ReactNode>; empty?: string }) {
  if (!rows.length) return <Empty>{empty}</Empty>;
  const show = (c: Col, r: any) => (c.render ? c.render(r) : c.money ? (r[c.key] != null && toP(r[c.key]) === 0n ? '—' : rs(r[c.key])) : c.date ? d(r[c.key]) : r[c.key] ?? '—');
  return (
    <div className="table-wrap">
      <table className="t">
        <thead><tr>{cols.map((c) => <th key={c.key} className={c.num || c.money ? 'num' : ''}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => <tr key={i}>{cols.map((c) => <td key={c.key} className={c.num || c.money ? 'num' : ''}>{show(c, r)}</td>)}</tr>)}
        </tbody>
        {foot && (
          <tfoot><tr>{cols.map((c, i) => <td key={c.key} className={c.num || c.money ? 'num' : ''}>{i === 0 && foot[c.key] === undefined ? 'Total' : foot[c.key] ?? ''}</td>)}</tr></tfoot>
        )}
      </table>
    </div>
  );
}

function monthStart(date: string) {
  return `${date.slice(0, 8)}01`;
}
function fyStart(date: string) {
  const y = Number(date.slice(0, 4));
  return Number(date.slice(5, 7)) >= 7 ? `${y}-07-01` : `${y - 1}-07-01`;
}

function DateRange({ from, to, setFrom, setTo }: { from: string; to: string; setFrom: (v: string) => void; setTo: (v: string) => void }) {
  const { me } = useSession();
  const today = me!.businessDate;
  return (
    <>
      <input type="date" className="input" style={{ width: 'auto' }} value={from} max={to} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
      <span className="muted">to</span>
      <input type="date" className="input" style={{ width: 'auto' }} value={to} min={from} onChange={(e) => setTo(e.target.value)} aria-label="To" />
      <button className="btn btn-sm" onClick={() => { setFrom(monthStart(today)); setTo(today); }}>This month</button>
      <button className="btn btn-sm" onClick={() => { setFrom(fyStart(today)); setTo(today); }}>This year</button>
    </>
  );
}

function useRange(start: 'month' | 'year' = 'month') {
  const { me } = useSession();
  const today = me!.businessDate;
  const [from, setFrom] = useState(start === 'month' ? monthStart(today) : fyStart(today));
  const [to, setTo] = useState(today);
  return { from, to, setFrom, setTo };
}

function Frame({ title, sub, filters, csv, children }: { title: string; sub: string; filters?: ReactNode; csv?: () => void; children: ReactNode }) {
  return (
    <>
      <PageHead kicker="Reports" title={title} sub={sub}>
        <Link to="/reports" className="btn">All reports</Link>
        {csv && <button className="btn" onClick={() => { exportAs = { title, sub }; csv(); }}>Save as Excel</button>}
        {csv && <button className="btn" onClick={csv}>Save as CSV</button>}
        <button className="btn" onClick={() => window.print()}>Print</button>
      </PageHead>
      {filters && <div className="row no-print" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>{filters}</div>}
      {children}
    </>
  );
}

// ---------------------------------------------------------------------------
const REPORTS: { key: string; title: string; what: string; group: string; perms: string[] }[] = [
  { key: 'aging', title: 'Aging and markup', what: 'What customers owe (or AKB owes companies) by age, with markup at a KIBOR-based rate', group: 'Accounts', perms: ['reports.read'] },
  { key: 'profit-loss', title: 'Profit and loss', what: 'Income and expenses for a period, per agency', group: 'Accounts', perms: ['reports.read'] },
  { key: 'balance-sheet', title: 'Balance sheet', what: 'Assets, liabilities and equity on a date', group: 'Accounts', perms: ['reports.read'] },
  { key: 'cash-bank', title: 'Cash and bank statement', what: 'Opening, money in, money out and closing for each cash and bank account', group: 'Accounts', perms: ['reports.read'] },
  { key: 'tax-sale', title: 'Sales tax register', what: 'GST, further tax and AIT charged on dispatches, less returns', group: 'Tax', perms: ['reports.read'] },
  { key: 'tax-purchase', title: 'Purchase tax register', what: 'GST and AIT on company invoices', group: 'Tax', perms: ['reports.read'] },
  { key: 'sales-register', title: 'Sales register', what: 'Every dispatch by customer, product and sales rep', group: 'Sales and purchases', perms: ['reports.read'] },
  { key: 'purchase-register', title: 'Purchase register', what: 'Company invoices with truck, bilty and the tax breakdown', group: 'Sales and purchases', perms: ['reports.read', 'purchase.read'] },
  { key: 'pending-orders', title: 'Pending company orders', what: 'Open orders still to be lifted, oldest first; orders with no CO number', group: 'Sales and purchases', perms: ['reports.read', 'purchase.read'] },
  { key: 'bg-usage', title: 'BG usage', what: 'Each BG and security: used, committed, available, and the orders it backs', group: 'Finance', perms: ['reports.read', 'finance.read'] },
  { key: 'stock-valuation', title: 'Stock valuation', what: 'Bags on hand at the weighted average purchase cost', group: 'Stock and profit', perms: ['reports.read'] },
  { key: 'gross-profit', title: 'Gross profit by product', what: 'Sales less the average purchase cost of the bags sold', group: 'Stock and profit', perms: ['reports.read'] }
];

export function ReportsHome() {
  const { can } = useSession();
  const list = REPORTS.filter((r) => can(...r.perms));
  const groups = [...new Set(list.map((r) => r.group))];
  return (
    <>
      <PageHead kicker="Reports" title="Reports" sub="Each report can be printed or saved as a CSV file for Excel." />
      <div className="stack">
        {groups.map((g) => (
          <Panel key={g} title={g} pad={false}>
            <table className="t">
              <tbody>
                {list.filter((r) => r.group === g).map((r) => (
                  <tr key={r.key}><td style={{ width: 260 }}><Link to={`/reports/${r.key}`}><strong>{r.title}</strong></Link></td><td className="muted">{r.what}</td></tr>
                ))}
              </tbody>
            </table>
          </Panel>
        ))}
      </div>
    </>
  );
}

export function Report() {
  const { key } = useParams();
  switch (key) {
    case 'aging': return <Aging />;
    case 'profit-loss': return <ProfitLoss />;
    case 'balance-sheet': return <BalanceSheet />;
    case 'cash-bank': return <CashBank />;
    case 'tax-sale': return <TaxRegister side="sale" />;
    case 'tax-purchase': return <TaxRegister side="purchase" />;
    case 'sales-register': return <SalesRegister />;
    case 'purchase-register': return <PurchaseRegister />;
    case 'pending-orders': return <PendingOrders />;
    case 'bg-usage': return <BgUsage />;
    case 'stock-valuation': return <StockValuation />;
    case 'gross-profit': return <GrossProfit />;
    default: return <div className="note">Report not found.</div>;
  }
}

function Aging() {
  const { me } = useSession();
  const [side, setSide] = useState<'receivable' | 'payable'>('receivable');
  const [asOf, setAsOf] = useState(me!.businessDate);
  const [firm, setFirm] = useState('');
  const [rate, setRate] = useState('');
  const [grace, setGrace] = useState('0');
  const r = useApi(() => api.get(`/api/reports/aging${qs({ side, asOf, firmId: firm, markupRate: rate || undefined, graceDays: grace || '0' })}`), [side, asOf, firm, rate, grace]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'name', label: side === 'receivable' ? 'Customer' : 'Company / party', render: (row) => <>{row.name}<div className="small muted">{row.code}{row.city ? ` · ${row.city}` : ''}</div></> },
    ...(x?.buckets ?? []).map((b: any) => ({ key: b.key, label: b.label, money: true })),
    { key: 'total', label: 'Outstanding', money: true },
    { key: 'oldest_days', label: 'Oldest (days)', num: true },
    ...(x?.markupRate ? [{ key: 'markup', label: `Markup ${x.markupRate}%`, money: true }] : []),
    { key: 'advance', label: 'Paid ahead', money: true }
  ];
  return (
    <Frame title="Aging and markup" sub="Payments are applied to the oldest charges first. Markup = outstanding × rate × days past the grace days ÷ 365."
      csv={x ? () => saveCsv(`aging-${side}-${asOf}`, cols, x.rows) : undefined}
      filters={<>
        <Seg value={side} options={[['receivable', 'Customers'], ['payable', 'Companies']]} onChange={setSide} />
        <input type="date" className="input" style={{ width: 'auto' }} value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As on" />
        <FirmPicker value={firm} onChange={setFirm} />
        <Field label="Markup % a year"><input className="input num" style={{ width: 90 }} value={rate} placeholder="e.g. 22" onChange={(e) => setRate(e.target.value.replace(/[^\d.]/g, ''))} /></Field>
        <Field label="Grace days"><input className="input num" style={{ width: 70 }} value={grace} onChange={(e) => setGrace(e.target.value.replace(/\D/g, ''))} /></Field>
      </>}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <>
          <div className="grid4" style={{ marginBottom: 12 }}>
            <Kpi label="Outstanding" value={rs(x.totals.total)} sub={`${x.rows.filter((y: any) => toP(y.total) > 0n).length} parties`} />
            <Kpi label="Over 90 days" value={rs(fromP(toP(x.totals.d91_180) + toP(x.totals.d180_plus)))} warn={toP(x.totals.d91_180) + toP(x.totals.d180_plus) > 0n} />
            {x.markupRate && <Kpi label="Markup" value={rs(x.totals.markup)} sub={`at ${x.markupRate}% after ${x.graceDays} days`} />}
            <Kpi label="Paid ahead" value={rs(x.totals.advance)} />
          </div>
          <Panel pad={false}>
            <Table cols={cols} rows={x.rows} empty="Nothing outstanding." foot={Object.fromEntries(Object.entries(x.totals).map(([k, v]) => [k, v === null ? '' : rs(v as string)]))} />
          </Panel>
        </>
      )}
    </Frame>
  );
}

function ProfitLoss() {
  const rg = useRange('year');
  const [firm, setFirm] = useState('');
  const r = useApi(() => api.get(`/api/reports/profit-loss${qs({ from: rg.from, to: rg.to, firmId: firm })}`), [rg.from, rg.to, firm]);
  const x = r.data;
  const cols: Col[] = [{ key: 'code', label: 'Account' }, { key: 'name', label: 'Name' }, { key: 'amount', label: 'Amount', money: true }];
  return (
    <Frame title="Profit and loss" sub="Year-end closing entries are left out, so a closed year still shows its figures."
      csv={x ? () => saveCsv(`profit-loss-${rg.from}-${rg.to}`, cols, [...x.income, ...x.expenses]) : undefined}
      filters={<><DateRange {...rg} /><FirmPicker value={firm} onChange={setFirm} /></>}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <div className="stack">
          <div className="grid4">
            <Kpi label="Income" value={rs(x.totalIncome)} />
            <Kpi label="Expenses" value={rs(x.totalExpenses)} />
            <Kpi label={toP(x.profit) < 0n ? 'Loss' : 'Profit'} value={rs(x.profit)} warn={toP(x.profit) < 0n} />
          </div>
          <Panel title="Income" pad={false}><Table cols={cols} rows={x.income} foot={{ code: 'Total income', amount: rs(x.totalIncome) }} /></Panel>
          <Panel title="Expenses" pad={false}><Table cols={cols} rows={x.expenses} foot={{ code: 'Total expenses', amount: rs(x.totalExpenses) }} /></Panel>
          <div className="note small">Purchases are expensed when the company invoices them (account 5050), so profit here is before the value of stock still on hand. The stock valuation report gives that value.</div>
        </div>
      )}
    </Frame>
  );
}

function BalanceSheet() {
  const { me } = useSession();
  const [asOf, setAsOf] = useState(me!.businessDate);
  const [firm, setFirm] = useState('');
  const r = useApi(() => api.get(`/api/reports/balance-sheet${qs({ asOf, firmId: firm })}`), [asOf, firm]);
  const x = r.data;
  const cols: Col[] = [{ key: 'code', label: 'Account' }, { key: 'name', label: 'Name' }, { key: 'group_name', label: 'Group' }, { key: 'balance', label: 'Balance', money: true }];
  return (
    <Frame title="Balance sheet" sub="Profit not yet closed to retained earnings is shown under equity."
      csv={x ? () => saveCsv(`balance-sheet-${asOf}`, cols, [...x.assets, ...x.liabilities, ...x.equity]) : undefined}
      filters={<><input type="date" className="input" style={{ width: 'auto' }} value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As on" /><FirmPicker value={firm} onChange={setFirm} /></>}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <div className="stack">
          {toP(x.difference) !== 0n && <div className="note note-red">The balance sheet is out by {rs(x.difference)}. Check the trial balance.</div>}
          <div className="grid2">
            <Panel title="Assets" pad={false}><Table cols={cols} rows={x.assets} foot={{ code: 'Total assets', balance: rs(x.totalAssets) }} /></Panel>
            <div className="stack">
              <Panel title="Liabilities" pad={false}><Table cols={cols} rows={x.liabilities} foot={{ code: 'Total liabilities', balance: rs(x.totalLiabilities) }} /></Panel>
              <Panel title="Equity" pad={false}>
                <Table cols={cols} rows={[...x.equity, { code: '', name: 'Profit not yet closed', group_name: '', balance: x.unclosedProfit }]} foot={{ code: 'Total equity', balance: rs(x.totalEquity) }} />
              </Panel>
            </div>
          </div>
        </div>
      )}
    </Frame>
  );
}

function CashBank() {
  const rg = useRange('month');
  const [firm, setFirm] = useState('');
  const [account, setAccount] = useState('');
  const r = useApi(() => api.get(`/api/reports/cash-bank${qs({ from: rg.from, to: rg.to, firmId: firm, accountId: account })}`), [rg.from, rg.to, firm, account]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'name', label: 'Account', render: (a) => <button className="linklike" onClick={() => setAccount(String(a.id))}>{a.code} · {a.name}</button> },
    { key: 'firm_code', label: 'Agency' },
    { key: 'opening', label: 'Opening', money: true }, { key: 'received', label: 'Money in', money: true }, { key: 'paid', label: 'Money out', money: true }, { key: 'closing', label: 'Closing', money: true }
  ];
  const lineCols: Col[] = [
    { key: 'business_date', label: 'Date', date: true },
    { key: 'entry_no', label: 'Voucher', render: (l) => <Link to={`/ledger/journals/${l.entry_id}`}>{l.entry_no}</Link> },
    { key: 'narration', label: 'Narration', render: (l) => <>{l.narration}{l.memo && <div className="small muted">{l.memo}</div>}</> },
    { key: 'debit', label: 'In', money: true }, { key: 'credit', label: 'Out', money: true }, { key: 'balance', label: 'Balance', money: true }
  ];
  const acct = x?.accounts.find((a: any) => String(a.id) === account);
  return (
    <Frame title="Cash and bank statement" sub="Choose an account to see every entry."
      csv={x ? () => (account ? saveCsv(`statement-${acct?.code}-${rg.from}-${rg.to}`, lineCols, x.lines) : saveCsv(`cash-bank-${rg.from}-${rg.to}`, cols, x.accounts)) : undefined}
      filters={<><DateRange {...rg} /><FirmPicker value={firm} onChange={setFirm} />
        <select className="input" style={{ width: 'auto' }} value={account} onChange={(e) => setAccount(e.target.value)} aria-label="Account">
          <option value="">All cash and bank accounts</option>
          {(x?.accounts ?? []).map((a: any) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
        </select></>}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <div className="stack">
          <Panel pad={false}><Table cols={cols} rows={x.accounts} foot={{ name: 'Total', opening: rs(x.totals.opening), received: rs(x.totals.received), paid: rs(x.totals.paid), closing: rs(x.totals.closing) }} /></Panel>
          {acct && (
            <Panel title={`${acct.code} · ${acct.name}: opening ${rs(acct.opening, { keepZero: true })}`} pad={false}>
              <Table cols={lineCols} rows={x.lines} empty="No entries in these dates." />
            </Panel>
          )}
        </div>
      )}
    </Frame>
  );
}

function TaxRegister({ side }: { side: 'sale' | 'purchase' }) {
  const rg = useRange('month');
  const r = useApi(() => api.get(`/api/reports/tax-register${qs({ side, from: rg.from, to: rg.to })}`), [side, rg.from, rg.to]);
  const x = r.data;
  const cols: Col[] = side === 'sale'
    ? [
      { key: 'business_date', label: 'Date', date: true }, { key: 'doc_no', label: 'Document' }, { key: 'og_no', label: 'OG' },
      { key: 'manual_invoice_no', label: 'Manual inv.' }, { key: 'customer_name', label: 'Customer' }, { key: 'customer_ntn', label: 'NTN / CNIC' },
      { key: 'filer', label: 'Filer', render: (t) => (t.filer ? 'Yes' : 'No') }, { key: 'tax_name', label: 'Tax' },
      { key: 'rate', label: 'Rate %', num: true }, { key: 'base', label: 'Value', money: true }, { key: 'amount', label: 'Tax', money: true }
    ]
    : [
      { key: 'invoice_date', label: 'Date', date: true }, { key: 'invoice_no', label: 'Invoice' }, { key: 'supplier_name', label: 'Company' },
      { key: 'supplier_ntn', label: 'NTN' }, { key: 'product_name', label: 'Product' }, { key: 'bags', label: 'Bags', num: true },
      { key: 'value', label: 'Value', money: true }, { key: 'gst', label: 'GST', money: true }, { key: 'ait', label: 'AIT', money: true }, { key: 'amount', label: 'Invoice total', money: true }
    ];
  return (
    <Frame title={side === 'sale' ? 'Sales tax register' : 'Purchase tax register'}
      sub={side === 'sale' ? 'Taxes charged on each dispatch at the rates fixed on its OG; returns are shown as negatives.' : 'GST and AIT entered from the company invoices.'}
      csv={x ? () => saveCsv(`tax-${side}-${rg.from}-${rg.to}`, cols, x.rows) : undefined}
      filters={<DateRange {...rg} />}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <div className="stack">
          <div className="grid4">
            {Object.entries(x.totals).map(([k, v]) => <Kpi key={k} label={k.replace('sales_', '').replace('_', ' ').toUpperCase()} value={rs(v as string)} />)}
          </div>
          {side === 'sale' && !x.rows.length && <div className="note small">No sales taxes are charged until accounts sets the rates under Accounts › Tax rates.</div>}
          <Panel pad={false}><Table cols={cols} rows={x.rows} /></Panel>
        </div>
      )}
    </Frame>
  );
}

function SalesRegister() {
  const rg = useRange('month');
  const r = useApi(() => api.get(`/api/reports/sales-register${qs({ from: rg.from, to: rg.to })}`), [rg.from, rg.to]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'business_date', label: 'Date', date: true }, { key: 'dispatch_no', label: 'Dispatch' },
    { key: 'og_no', label: 'OG', render: (s) => <>{s.og_no}{s.manual_invoice_no && <div className="small muted">MI {s.manual_invoice_no}</div>}</> },
    { key: 'customer_name', label: 'Customer' }, { key: 'product_name', label: 'Product' }, { key: 'bags', label: 'Bags', num: true },
    { key: 'tons', label: 'Tons', num: true }, { key: 'rate', label: 'Rate', money: true }, { key: 'value', label: 'Value', money: true },
    { key: 'rep_name', label: 'Sales rep' }, { key: 'source_code', label: 'From' }, { key: 'truck_no', label: 'Truck' }
  ];
  const pcols: Col[] = [{ key: 'product_name', label: 'Product' }, { key: 'bags', label: 'Bags', num: true }, { key: 'tons', label: 'Tons', num: true }, { key: 'value', label: 'Value', money: true }];
  return (
    <Frame title="Sales register" sub="Goods value of each dispatch (before tax and freight)." csv={x ? () => saveCsv(`sales-${rg.from}-${rg.to}`, cols, x.rows) : undefined} filters={<DateRange {...rg} />}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <div className="stack">
          <Panel title="By product" pad={false}><Table cols={pcols} rows={x.byProduct} foot={{ product_name: 'Total', bags: bags(x.totals.bags), value: rs(x.totals.value) }} /></Panel>
          <Panel title="Dispatches" pad={false}><Table cols={cols} rows={x.rows} /></Panel>
        </div>
      )}
    </Frame>
  );
}

function PurchaseRegister() {
  const rg = useRange('month');
  const r = useApi(() => api.get(`/api/reports/purchase-register${qs({ from: rg.from, to: rg.to })}`), [rg.from, rg.to]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'invoice_date', label: 'Date', date: true }, { key: 'invoice_no', label: 'Invoice' },
    { key: 'order_no', label: 'Order', render: (i) => <>{i.order_no}{i.company_order_no && <div className="small muted">CO {i.company_order_no}</div>}</> },
    { key: 'supplier_name', label: 'Company' }, { key: 'dealer_code', label: 'Dealer code' }, { key: 'product_name', label: 'Product' },
    { key: 'bags', label: 'Bags', num: true }, { key: 'truck_no', label: 'Truck' }, { key: 'bilty_no', label: 'Bilty' },
    { key: 'gross', label: 'Gross', money: true }, { key: 'discount', label: 'Discount', money: true }, { key: 'gst', label: 'GST', money: true },
    { key: 'ait', label: 'AIT', money: true }, { key: 'freight', label: 'Freight', money: true }, { key: 'amount', label: 'Net', money: true },
    { key: 'check_result', label: 'Checked', render: (i) => (i.check_result === 'ok' ? '✓' : i.check_result === 'differs' ? 'Differs' : '—') }
  ];
  return (
    <Frame title="Purchase register" sub="Company invoices (PV), with the figures printed on them." csv={x ? () => saveCsv(`purchases-${rg.from}-${rg.to}`, cols, x.rows) : undefined} filters={<DateRange {...rg} />}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <Panel pad={false}>
          <Table cols={cols} rows={x.rows} foot={{ invoice_date: 'Total', bags: bags(x.totals.bags), gross: rs(x.totals.gross), discount: rs(x.totals.discount), gst: rs(x.totals.gst), ait: rs(x.totals.ait), freight: rs(x.totals.freight), amount: rs(x.totals.amount) }} />
        </Panel>
      )}
    </Frame>
  );
}

function PendingOrders() {
  const [older, setOlder] = useState('0');
  const [emptyCo, setEmptyCo] = useState(false);
  const r = useApi(() => api.get(`/api/reports/pending-orders${qs({ olderThan: older, emptyCo: emptyCo ? 'true' : undefined })}`), [older, emptyCo]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'order_no', label: 'Order', render: (o) => <Link to={`/purchases/orders/${o.id}`}>{o.order_no}</Link> },
    { key: 'company_order_no', label: 'CO no.', render: (o) => o.company_order_no ?? <span className="chip chip-amber">None yet</span> },
    { key: 'order_date', label: 'Booked', date: true }, { key: 'age_days', label: 'Age (days)', num: true },
    { key: 'supplier_name', label: 'Company' }, { key: 'dealer_code', label: 'Dealer code' }, { key: 'product_name', label: 'Product' },
    { key: 'bags', label: 'Ordered', num: true }, { key: 'received_bags', label: 'Received', num: true }, { key: 'bags_to_lift', label: 'To lift', num: true },
    { key: 'tons_to_lift', label: 'Tons to lift', num: true }, { key: 'payable', label: 'Payable', money: true }
  ];
  const tonsLeft = (x?.rows ?? []).reduce((s: number, o: any) => s + Number(o.tons_to_lift), 0);
  return (
    <Frame title="Pending company orders" sub="Open orders still to be lifted. EduSoft's dashboard shows those over 30 days old." csv={x ? () => saveCsv('pending-orders', cols, x.rows) : undefined}
      filters={<>
        <Seg value={older} options={[['0', 'All open'], ['30', 'Over 30 days'], ['60', 'Over 60 days']]} onChange={setOlder} />
        <label className="row small"><input type="checkbox" checked={emptyCo} onChange={(e) => setEmptyCo(e.target.checked)} /> Only orders with no CO number</label>
      </>}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <>
          <div className="grid4" style={{ marginBottom: 12 }}><Kpi label="Orders" value={String(x.rows.length)} /><Kpi label="Still to lift" value={`${tonsLeft.toLocaleString('en-IN', { maximumFractionDigits: 1 })} t`} /></div>
          <Panel pad={false}><Table cols={cols} rows={x.rows} empty="No open orders here." /></Panel>
        </>
      )}
    </Frame>
  );
}

function BgUsage() {
  const [status, setStatus] = useState<'active' | 'all'>('active');
  const r = useApi(() => api.get(`/api/reports/bg-usage${qs({ status })}`), [status]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'bank_ref_no', label: 'Security', render: (s) => <Link to={`/finance/securities/${s.id}`}>{s.kind === 'bg' ? 'BG' : s.kind.replace('_', ' ')} {s.bank_ref_no ?? ''} {s.bank_code ?? ''}</Link> },
    { key: 'supplier_name', label: 'Company' }, { key: 'firm_code', label: 'Agency' }, { key: 'dealer_code', label: 'Dealer code' },
    { key: 'expiry_date', label: 'Expiry', date: true }, { key: 'amount', label: 'Amount', money: true }, { key: 'used', label: 'Used', money: true },
    { key: 'committed', label: 'Committed', money: true }, { key: 'available', label: 'Available', money: true }, { key: 'orders', label: 'Orders', num: true }
  ];
  const ocols: Col[] = [
    { key: 'order_no', label: 'Order', render: (o) => <Link to={`/purchases/orders/${o.id}`}>{o.order_no}</Link> }, { key: 'company_order_no', label: 'CO no.' },
    { key: 'order_date', label: 'Date', date: true }, { key: 'product_name', label: 'Product' }, { key: 'bags', label: 'Bags', num: true },
    { key: 'invoiced_amount', label: 'Invoiced', money: true }, { key: 'paid', label: 'Paid', money: true }, { key: 'payable', label: 'Payable', money: true }, { key: 'due_date', label: 'Due', date: true }
  ];
  return (
    <Frame title="BG usage and orders by BG" sub="What each guarantee or security is carrying, and the company orders placed on it." csv={x ? () => saveCsv('bg-usage', cols, x.securities) : undefined}
      filters={<Seg value={status} options={[['active', 'Active'], ['all', 'All']]} onChange={setStatus} />}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <div className="stack">
          <Panel pad={false}><Table cols={cols} rows={x.securities} empty="No securities." /></Panel>
          {x.securities.map((s: any) => {
            const rows = x.orders.filter((o: any) => o.security_id === s.id);
            return rows.length ? (
              <Panel key={s.id} title={`${s.kind === 'bg' ? 'BG' : s.kind} ${s.bank_ref_no ?? ''} · ${s.supplier_name}`} pad={false}><Table cols={ocols} rows={rows} /></Panel>
            ) : null;
          })}
        </div>
      )}
    </Frame>
  );
}

function StockValuation() {
  const { me } = useSession();
  const [asOf, setAsOf] = useState(me!.businessDate);
  const r = useApi(() => api.get(`/api/reports/stock-valuation${qs({ asOf })}`), [asOf]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'name_en', label: 'Product' }, { key: 'bags', label: 'Bags', num: true }, { key: 'tons', label: 'Tons', num: true },
    { key: 'avg_cost', label: 'Average cost per bag', money: true }, { key: 'value', label: 'Value', money: true }
  ];
  return (
    <Frame title="Stock valuation" sub="Bags on hand in AKB's stores, company plants and amanat, at the weighted average cost of company invoices (less GST and AIT)."
      csv={x ? () => saveCsv(`stock-valuation-${asOf}`, cols, x.rows) : undefined}
      filters={<input type="date" className="input" style={{ width: 'auto' }} value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As on" />}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <Panel pad={false}><Table cols={cols} rows={x.rows} foot={{ name_en: 'Total', value: rs(x.total) }} empty="No stock." /></Panel>
      )}
    </Frame>
  );
}

function GrossProfit() {
  const rg = useRange('month');
  const r = useApi(() => api.get(`/api/reports/gross-profit${qs({ from: rg.from, to: rg.to })}`), [rg.from, rg.to]);
  const x = r.data;
  const cols: Col[] = [
    { key: 'name_en', label: 'Product' }, { key: 'bags', label: 'Bags sold', num: true }, { key: 'sales', label: 'Sales', money: true },
    { key: 'avg_cost', label: 'Average cost', money: true }, { key: 'cost', label: 'Cost of bags sold', money: true },
    { key: 'gross_profit', label: 'Gross profit', money: true }, { key: 'margin_pct', label: 'Margin %', num: true }
  ];
  return (
    <Frame title="Gross profit by product" sub="Sales (less returns) against the weighted average purchase cost. An estimate until stock is carried at cost in the ledger."
      csv={x ? () => saveCsv(`gross-profit-${rg.from}-${rg.to}`, cols, x.rows) : undefined} filters={<DateRange {...rg} />}>
      {r.loading && !x ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <Panel pad={false}><Table cols={cols} rows={x.rows} foot={{ name_en: 'Total', sales: rs(x.totals.sales), cost: rs(x.totals.cost), gross_profit: rs(x.totals.grossProfit) }} /></Panel>
      )}
    </Frame>
  );
}
