// Sale invoices (EduSoft "Sale Invoice"): one per dispatch (truck), numbered SI, printed for the party.
// Amounts come from the dispatch: goods at the OG rates, freight charged or credited, and taxes.
import { FbrStamp } from './Fbr';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { bags, d, dt, rs } from '../lib/format';
import { fromP, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Empty, ErrorBox, Kpi, Loading, PageHead, Panel, Seg, useApi } from '../components/ui';

function monthStart(date: string) {
  return `${date.slice(0, 8)}01`;
}

const GROUPS: [string, string][] = [['', 'Every invoice'], ['party', 'Party-wise'], ['product', 'Product-wise'], ['company_order', 'Company order-wise'], ['company', 'Company-wise'], ['rep', 'Sales officer-wise'], ['source', 'Source-wise']];
const GROUP_FILTER: Record<string, string> = { party: 'customerId', product: 'productId', company_order: 'companyOrderId', company: 'company', rep: 'repId', source: 'branchId' };

function saveCsv(name: string, head: string[], rows: (string | number | null | undefined)[][]) {
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const text = [head, ...rows].map((r) => r.map((v) => esc(v === null || v === undefined ? '' : String(v))).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' }));
  a.download = `${name}.csv`;
  a.click();
}

export function SaleInvoices() {
  const { me } = useSession();
  const nav = useNavigate();
  const [f, setF] = useState<Record<string, string>>({ from: monthStart(me!.businessDate), to: me!.businessDate });
  const [q, setQ] = useState('');
  const [groupBy, setGroupBy] = useState('');
  const set = (k: string, v: string) => setF((x) => ({ ...x, [k]: v }));
  const list = useApi(() => api.get(`/api/sale-invoices${qs({ ...f, groupBy: groupBy || undefined })}`), [JSON.stringify(f), groupBy]);
  const opts = useApi(() => api.get('/api/sale-invoices/filters'), []);
  const customers = useApi(() => api.get('/api/parties?kind=customer'), []);
  const products = useApi(() => api.get('/api/products'), []);
  const branches = useApi(() => api.get('/api/branches'), []);
  const x = list.data;
  const active = Object.entries(f).filter(([k, v]) => v && !['from', 'to'].includes(k)).length;
  const sel = (k: string, label: string, options: [string, string][]) => (
    <label className="field" style={{ minWidth: 170 }}>
      <span>{label}</span>
      <select className="input" value={f[k] ?? ''} onChange={(e) => set(k, e.target.value)}>
        <option value="">All</option>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
  return (
    <>
      <PageHead kicker="Sales" title="Sale invoices" sub="One invoice for every truck dispatched, numbered SI. Filter and group them party-wise, product-wise or company order-wise.">
        {x && <button className="btn" onClick={() => groupBy
          ? saveCsv(`sale-invoices-${groupBy}-${f.from}-${f.to}`, ['Group', 'Invoices', 'Bags', 'Tons', 'Goods', 'Tax', 'Freight', 'Net'],
            x.groups.map((g: any) => [g.label, g.invoices, g.bags, g.tons, g.goods, g.tax, g.freight, g.net]))
          : saveCsv(`sale-invoices-${f.from}-${f.to}`, ['Invoice', 'Date', 'Manual no.', 'Party', 'City', 'OG', 'Company order', 'Product', 'Company', 'Bags', 'Tons', 'Gate pass', 'Bilty', 'Truck', 'Source', 'Sales officer', 'Gross', 'Tax', 'Freight', 'Net'],
            x.rows.map((r: any) => [r.invoice_no, r.invoice_date, r.manual_invoice_no, r.customer_name, r.customer_city, r.og_no, r.company_order_nos, r.products, r.suppliers, r.bags, r.tons, r.gate_pass_no, r.bilty_no, r.truck_no, r.branch_code, r.rep_name, r.goods_value, r.tax_value, r.freight_value, r.net]))}>Save as CSV</button>}
        <button className="btn" onClick={() => window.print()}>Print</button>
      </PageHead>
      <div className="panel no-print" style={{ padding: 12, marginBottom: 12 }}>
        <div className="row" style={{ flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
          <label className="field"><span>From</span><input type="date" className="input" value={f.from} max={f.to} onChange={(e) => set('from', e.target.value)} /></label>
          <label className="field"><span>To</span><input type="date" className="input" value={f.to} min={f.from} onChange={(e) => set('to', e.target.value)} /></label>
          {sel('customerId', 'Party', (customers.data ?? []).map((c: any) => [String(c.id), `${c.name_en}${c.city ? ` · ${c.city}` : ''}`]))}
          {sel('productId', 'Product', (products.data ?? []).map((p: any) => [String(p.id), p.name_en]))}
          {sel('companyOrderId', 'Company order', (opts.data?.companyOrders ?? []).map((o: any) => [String(o.id), `${o.company_order_no ? `CO ${o.company_order_no}` : o.order_no} · ${o.supplier_name} · ${o.product_name}`]))}
          {sel('company', 'Company', (opts.data?.companies ?? []).map((c: string) => [c, c]))}
          {sel('repId', 'Sales officer', (opts.data?.reps ?? []).map((r: any) => [String(r.id), r.full_name]))}
          {sel('branchId', 'Supplied from', (branches.data ?? []).filter((b: any) => b.active).map((b: any) => [String(b.id), `${b.code} · ${b.name_en}`]))}
          {sel('terms', 'Payment', [['credit', 'Credit'], ['cbd', 'Cash before delivery']])}
          {sel('delivery', 'Delivery', [['pohnch', 'Pohnch (AKB delivers)'], ['x', 'X (party collects)']])}
          <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); set('q', q.trim()); }}>
            <label className="field"><span>Search</span><input className="input" style={{ width: 230 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Invoice, OG, manual no., gate pass, bilty, truck" /></label>
            <button className="btn">Search</button>
          </form>
          {(active > 0 || q) && <button className="btn btn-sm" onClick={() => { setQ(''); setF({ from: f.from, to: f.to }); }}>Clear filters</button>}
        </div>
        <div style={{ marginTop: 10 }}><Seg value={groupBy} options={GROUPS} onChange={setGroupBy} /></div>
      </div>
      {x && (
        <div className="grid4" style={{ marginBottom: 12 }}>
          <Kpi label="Invoices" value={String(x.totals.invoices)} sub={`${bags(x.totals.bags)} bags`} />
          <Kpi label="Goods" value={rs(x.totals.goods, { keepZero: true })} />
          <Kpi label="Taxes and freight" value={rs(fromP(toP(x.totals.tax) + toP(x.totals.freight)), { keepZero: true })} sub={`tax ${rs(x.totals.tax, { keepZero: true })} · freight ${rs(x.totals.freight, { keepZero: true })}`} />
          <Kpi label="Net invoiced" value={rs(x.totals.net, { keepZero: true })} />
        </div>
      )}
      <Panel pad={false}>
        {list.loading && !x ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : groupBy ? (
          !x.groups.length ? <Empty>No invoices for these filters.</Empty> : (
            <div className="table-wrap">
              <table className="t">
                <thead><tr><th>{GROUPS.find((g) => g[0] === groupBy)![1].replace('-wise', '')}</th><th className="num">Invoices</th><th className="num">Bags</th><th className="num">Tons</th><th className="num">Goods</th>
                  {!['product', 'company', 'company_order'].includes(groupBy) && <><th className="num">Tax</th><th className="num">Freight</th><th className="num">Net</th></>}</tr></thead>
                <tbody>
                  {x.groups.map((g: any) => (
                    <tr key={g.key} className={g.key !== '-' ? 'click' : ''} onClick={() => { if (g.key !== '-') { set(GROUP_FILTER[groupBy]!, g.key); setGroupBy(''); } }}>
                      <td>{g.label}</td><td className="num">{g.invoices}</td><td className="num">{bags(g.bags)}</td><td className="num">{Number(g.tons).toLocaleString('en-IN')}</td>
                      <td className="num">{rs(g.goods, { keepZero: true })}</td>
                      {!['product', 'company', 'company_order'].includes(groupBy) && <><td className="num">{toP(g.tax ?? '0') ? rs(g.tax) : '—'}</td><td className="num">{toP(g.freight ?? '0') ? rs(g.freight) : '—'}</td><td className="num"><strong>{rs(g.net, { keepZero: true })}</strong></td></>}
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="small muted" style={{ padding: 10 }}>Click a row to see its invoices. Product, company and company order are counted by bags on each invoice (one invoice can carry several products).</div>
            </div>
          )
        ) : !x.rows.length ? <Empty>No invoices for these filters.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr>
                <th>Invoice</th><th>Date</th><th>Manual no.</th><th>Party</th><th>OG</th><th>Company order</th><th>Product</th><th className="num">Bags</th>
                <th>Gate pass · bilty</th><th className="num">Gross</th><th className="num">Tax</th><th className="num">Freight</th><th className="num">Net</th>
              </tr></thead>
              <tbody>
                {x.rows.map((r: any) => (
                  <tr key={r.id} className="click" onClick={() => nav(`/sale-invoices/${r.id}`)}>
                    <td><Link to={`/sale-invoices/${r.id}`}>{r.invoice_no}</Link>{r.reversed && <span className="chip chip-red" style={{ marginLeft: 6 }}>Reversed</span>}</td>
                    <td>{d(r.invoice_date)}</td>
                    <td>{r.manual_invoice_no ?? '—'}</td>
                    <td>{r.customer_name}<div className="small muted">{r.customer_city}</div></td>
                    <td>{r.og_no}<div className="small muted">{r.branch_code}{r.rep_name ? ` · ${r.rep_name}` : ''}</div></td>
                    <td className="small">{r.company_order_nos ?? '—'}</td>
                    <td className="small">{r.products}<div className="muted">{r.suppliers}</div></td>
                    <td className="num">{bags(r.bags)}</td>
                    <td className="small">{r.gate_pass_no}{r.bilty_no && <div className="muted">bilty {r.bilty_no}</div>}<div className="muted">{r.truck_no}</div></td>
                    <td className="num">{rs(r.goods_value)}</td>
                    <td className="num">{toP(r.tax_value) ? rs(r.tax_value) : '—'}</td>
                    <td className="num">{toP(r.freight_value) ? rs(r.freight_value) : '—'}</td>
                    <td className="num"><strong>{rs(r.net)}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}

const DELIVERY: Record<string, string> = { pohnch: 'Pohnch: delivered by AKB', x: 'X: collected by the party' };

export function SaleInvoice() {
  const { id } = useParams();
  const r = useApi(() => api.get(`/api/sale-invoices/${id}`), [id]);
  if (r.loading && !r.data) return <Loading />;
  if (r.error) return <ErrorBox error={r.error} onRetry={r.reload} />;
  const x = r.data;
  const freight = toP(x.freight_value);
  return (
    <div style={{ maxWidth: 820 }}>
      <div className="row no-print" style={{ marginBottom: 12 }}>
        <Link to="/sale-invoices">All sale invoices</Link>
        <span className="spacer" />
        <Link className="btn" to={`/ogs/${x.og_id}`}>Open {x.og_no}</Link>
        <Link className="btn" to={`/dispatch/${x.dispatch_id}/gate-pass`}>Gate pass</Link>
        <button className="btn btn-primary" onClick={() => window.print()}>Print</button>
      </div>
      {x.reversed && <div className="note note-red no-print" style={{ marginBottom: 12 }}>The sale on this invoice has been reversed in the ledger.</div>}
      <div className="panel" style={{ padding: 28 }}>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div>
            <h2 style={{ margin: 0 }}>{x.firm_legal_name ?? x.firm_name ?? 'AKB Group'}</h2>
            <div className="small muted">{x.firm_address}{x.firm_phone ? ` · ${x.firm_phone}` : ''}</div>
            <div className="small muted">{[x.firm_ntn && `NTN ${x.firm_ntn}`, x.firm_strn && `STRN ${x.firm_strn}`].filter(Boolean).join(' · ')}</div>
          </div>
          <span className="spacer" />
          <div style={{ textAlign: 'right' }}>
            <div className="kicker">Sale invoice</div>
            <div style={{ fontFamily: 'var(--font-heading)', fontSize: 24, fontWeight: 600 }}>{x.invoice_no}</div>
            <div className="small">Date {d(x.invoice_date)}</div>
            {x.manual_invoice_no && <div className="small">Manual invoice {x.manual_invoice_no}</div>}
          </div>
        </div>
        <hr style={{ border: 0, borderTop: '1px solid var(--divider)', margin: '16px 0' }} />
        <div className="grid2" style={{ gap: 20 }}>
          <div>
            <div className="kicker">Bill to</div>
            <div><strong>{x.customer_name}</strong> <span className="muted small">({x.customer_code})</span></div>
            {x.customer_name_ur && <div className="urdu">{x.customer_name_ur}</div>}
            <div className="small">{x.customer_city}{x.customer_phone ? ` · ${x.customer_phone}` : ''}</div>
            <div className="small">{x.customer_ntn ? `NTN / CNIC ${x.customer_ntn}` : 'NTN not on file'}{x.customer_filer === true ? ' · filer' : x.customer_filer === false ? ' · non-filer' : ''}</div>
          </div>
          <table className="t keep kv small">
            <tbody>
              <tr><td className="muted">OG</td><td>{x.og_no} · {d(x.og_date)}</td></tr>
              {x.company_order_nos && <tr><td className="muted">Company order</td><td>{x.company_order_nos}</td></tr>}
              <tr><td className="muted">Supplied from</td><td>{x.branch_name} ({x.branch_code})</td></tr>
              <tr><td className="muted">Delivery</td><td>{DELIVERY[x.delivery] ?? '—'}</td></tr>
              <tr><td className="muted">Gate pass</td><td>{x.gate_pass_no}{x.bilty_no ? ` · bilty ${x.bilty_no}` : ''}</td></tr>
              <tr><td className="muted">Vehicle</td><td>{x.truck_no}{x.driver_name ? ` · ${x.driver_name}` : ''}{x.transporter_name ? ` · ${x.transporter_name}` : ''}</td></tr>
              <tr><td className="muted">Payment</td><td>{x.terms === 'cbd' ? 'Cash before delivery' : `Credit ${x.credit_days} days · due ${d(x.due_date)}`}</td></tr>
              {x.rep_name && <tr><td className="muted">Sales officer</td><td>{x.rep_name}</td></tr>}
            </tbody>
          </table>
        </div>
        <table className="t keep" style={{ marginTop: 18 }}>
          <thead><tr><th>Product</th><th>Supplier</th><th className="num">Bags</th><th className="num">Tons</th><th className="num">Rate per bag</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {x.lines.map((l: any, i: number) => (
              <tr key={i}>
                <td>{l.name_en}{l.name_ur && <span className="urdu" style={{ marginLeft: 8 }}>{l.name_ur}</span>}</td>
                <td>{l.manufacturer}</td>
                <td className="num">{bags(l.bags)}</td><td className="num">{Number(l.tons).toLocaleString('en-IN')}</td>
                <td className="num">{rs(l.rate, { keepZero: true })}</td><td className="num">{rs(l.amount, { keepZero: true })}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr><td colSpan={5}>Gross amount</td><td className="num">{rs(x.goods_value, { keepZero: true })}</td></tr>
            {toP(x.discount_value) > 0n && <tr><td colSpan={5}>Discount</td><td className="num">−{rs(x.discount_value)}</td></tr>}
            {x.taxes.map((t: any) => (
              <tr key={t.tax_code}><td colSpan={5}>{t.name} @ {Number(t.rate)}%</td><td className="num">{rs(t.amount, { keepZero: true })}</td></tr>
            ))}
            {freight !== 0n && (
              <tr><td colSpan={5}>{freight > 0n ? `Freight (Rs ${Number(x.freight_per_bag)} a bag)` : 'Freight paid by the party, less'}</td><td className="num">{freight < 0n ? '−' : ''}{rs(fromP(freight < 0n ? -freight : freight))}</td></tr>
            )}
            <tr><td colSpan={5}><strong>Net amount</strong></td><td className="num"><strong>{rs(x.net, { keepZero: true })}</strong></td></tr>
          </tfoot>
        </table>
        <div className="small" style={{ marginTop: 12 }}>
          OG {x.og_no}: value {rs(x.og.total_value)}, received {rs(x.og.paid, { keepZero: true })}, balance {rs(x.og.outstanding, { keepZero: true })}.
        </div>
        <FbrStamp fbr={x.fbr} mode={x.fbrMode} />
        <div className="row" style={{ marginTop: 56, justifyContent: 'space-between' }}>
          {['Prepared by', 'Checked by', 'Authorised signatory', "Party's signature"].map((s) => (
            <div key={s} style={{ borderTop: '1px solid var(--text)', paddingTop: 4, width: 150, textAlign: 'center' }} className="small">{s}</div>
          ))}
        </div>
        <div className="small muted" style={{ marginTop: 18 }}>
          Ledger {x.entry_no} · dispatch {x.dispatch_no} recorded by {x.created_by_name} at {dt(x.created_at)}. This is a computer-generated invoice.
        </div>
      </div>
    </div>
  );
}
