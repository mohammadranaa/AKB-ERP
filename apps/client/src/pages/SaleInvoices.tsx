// Sale invoices (EduSoft "Sale Invoice"): one per dispatch (truck), numbered SI, printed for the party.
// Amounts come from the dispatch: goods at the OG rates, freight charged or credited, and taxes.
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { bags, d, dt, rs } from '../lib/format';
import { fromP, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Empty, ErrorBox, Kpi, Loading, PageHead, Panel, useApi } from '../components/ui';

function monthStart(date: string) {
  return `${date.slice(0, 8)}01`;
}

export function SaleInvoices() {
  const { me } = useSession();
  const nav = useNavigate();
  const [from, setFrom] = useState(monthStart(me!.businessDate));
  const [to, setTo] = useState(me!.businessDate);
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const list = useApi(() => api.get(`/api/sale-invoices${qs({ from, to, q: search })}`), [from, to, search]);
  const x = list.data;
  return (
    <>
      <PageHead kicker="Sales" title="Sale invoices" sub="One invoice for every truck dispatched, numbered SI. Open one to print it for the party." />
      <div className="row no-print" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <input type="date" className="input" style={{ width: 'auto' }} value={from} max={to} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
        <span className="muted">to</span>
        <input type="date" className="input" style={{ width: 'auto' }} value={to} min={from} onChange={(e) => setTo(e.target.value)} aria-label="To" />
        <form className="row" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
          <input className="input" style={{ width: 280 }} value={q} onChange={(e) => setQ(e.target.value)}
            placeholder="Invoice, OG, manual no., gate pass, bilty, truck or party" aria-label="Search" />
          <button className="btn">Search</button>
          {search && <button type="button" className="btn btn-sm" onClick={() => { setQ(''); setSearch(''); }}>Clear</button>}
        </form>
      </div>
      {x && (
        <div className="grid4" style={{ marginBottom: 12 }}>
          <Kpi label="Invoices" value={String(x.rows.length)} sub={`${bags(x.totals.bags)} bags`} />
          <Kpi label="Goods" value={rs(x.totals.goods)} />
          <Kpi label="Taxes and freight" value={rs(fromP(toP(x.totals.tax) + toP(x.totals.freight)), { keepZero: true })} sub={`tax ${rs(x.totals.tax, { keepZero: true })} · freight ${rs(x.totals.freight, { keepZero: true })}`} />
          <Kpi label="Net invoiced" value={rs(x.totals.net)} />
        </div>
      )}
      <Panel pad={false}>
        {list.loading && !x ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !x.rows.length ? <Empty>No invoices for these dates.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr>
                <th>Invoice</th><th>Date</th><th>Manual no.</th><th>Party</th><th>OG</th><th>Product</th><th className="num">Bags</th>
                <th>Gate pass · bilty</th><th className="num">Gross</th><th className="num">Tax</th><th className="num">Freight</th><th className="num">Net</th>
              </tr></thead>
              <tbody>
                {x.rows.map((r: any) => (
                  <tr key={r.id} className="click" onClick={() => nav(`/sale-invoices/${r.id}`)}>
                    <td><Link to={`/sale-invoices/${r.id}`}>{r.invoice_no}</Link>{r.reversed && <span className="chip chip-red" style={{ marginLeft: 6 }}>Reversed</span>}</td>
                    <td>{d(r.invoice_date)}</td>
                    <td>{r.manual_invoice_no ?? '—'}</td>
                    <td>{r.customer_name}<div className="small muted">{r.customer_city}</div></td>
                    <td>{r.og_no}<div className="small muted">{r.branch_code}</div></td>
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
