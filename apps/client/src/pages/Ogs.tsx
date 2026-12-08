import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { bags, d, dt, rs, tons } from '../lib/format';
import { useSession } from '../lib/session';
import { Confirm, Dialog, Empty, ErrorBox, Field, FormError, FulfilmentPill, Loading, PageHead, Panel, PaymentPill, Seg, useApi, useSubmitKey, useToast } from '../components/ui';
import { amountInput, fromP, toP } from '../lib/money';
import { DELIVERY_LABEL, DispatchForm, DispatchPhotos, SETTLEMENT_LABEL } from './Dispatch';
import { KIND_LABEL } from '../components/masters';

const VIEWS: [string, string][] = [
  ['all', 'All'],
  ['awaiting', 'Awaiting approval'],
  ['unpaid', 'Unpaid & overdue'],
  ['unpurchased', 'Unpurchased'],
  ['held', 'Held · CBD']
];

export function OgList() {
  const { can } = useSession();
  const [sp, setSp] = useSearchParams();
  const view = sp.get('view') ?? 'all';
  const nav = useNavigate();
  const money = can('money.read');
  const { data, error, loading, reload } = useApi(() => api.get(`/api/ogs${qs({ view })}`), [view]);
  return (
    <>
      <PageHead kicker="Sales" title={can('og.read') ? 'Orders generated (OGs)' : 'My OGs'}>
        {can('og.create') && <Link className="btn btn-primary" to="/ogs/new">New OG</Link>}
      </PageHead>
      <div style={{ marginBottom: 12 }}>
        <Seg value={view} options={VIEWS} onChange={(v) => setSp(v === 'all' ? {} : { view: v })} />
      </div>
      <Panel pad={false}>
        {error ? <ErrorBox error={error} onRetry={reload} /> : loading && !data ? <Loading /> : !data.length ? <Empty>No OGs in this view.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>OG</th><th>Customer</th><th>From · delivery</th><th>Products</th><th className="num">Bags</th>
                  {money && <th className="num">Value</th>}
                  <th className="num">Dispatched</th>{money && <th className="num">Paid</th>}<th>Due</th><th>Status</th><th>Flags</th>
                </tr>
              </thead>
              <tbody>
                {data.map((o: any) => (
                  <tr key={o.id} className="click" onClick={() => nav(`/ogs/${o.id}`)}>
                    <td><strong>{o.og_no ?? 'Draft'}</strong><div className="small muted">{d(o.business_date)}</div></td>
                    <td>{o.customer_name}<div className="small muted">{o.customer_city}</div></td>
                    <td>{o.branch_code}<div className="small muted">{o.delivery === 'pohnch' ? 'Pohnch' : 'X'}</div></td>
                    <td className="small">{o.products}</td>
                    <td className="num">{bags(o.bags)}<div className="small muted">{tons(o.bags)}</div></td>
                    {money && <td className="num">{rs(o.total_value)}</td>}
                    <td className="num">{bags(o.dispatched_bags)}</td>
                    {money && <td className="num">{Number(o.paid) ? rs(o.paid) : '—'}</td>}
                    <td style={o.payment === 'Overdue' ? { color: 'var(--red-tx)', fontWeight: 600 } : undefined}>{o.terms === 'cbd' ? 'Before dispatch' : d(o.due_date)}</td>
                    <td><div className="row" style={{ gap: 4 }}><FulfilmentPill s={o.fulfilment} /><PaymentPill s={o.payment} /></div></td>
                    <td>
                      <div className="row" style={{ gap: 4 }}>
                        {o.status === 'submitted' && <span className="chip">Awaiting approval</span>}
                        {o.unpurchased_bags > 0 && o.fulfilment !== 'Dispatched' && <span className="chip chip-amber">Unpurchased {bags(o.unpurchased_bags)}</span>}
                        {o.terms === 'cbd' && o.payment !== 'Paid' && o.status === 'approved' && <span className="chip chip-amber">Held · cash unpaid</span>}
                        {o.has_returned_cheque && <span className="chip chip-red">Cheque returned</span>}
                      </div>
                    </td>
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

export function OgDetail() {
  const { id } = useParams();
  const { can, me } = useSession();
  const toast = useToast();
  const nav = useNavigate();
  const money = can('money.read');
  const { data: o, error, loading, reload } = useApi(() => api.get(`/api/ogs/${id}`), [id]);
  const [tab, setTab] = useState<'overview' | 'activity'>('overview');
  const [dialog, setDialog] = useState<null | 'approve' | 'reject' | 'cancel' | 'dispatch' | 'return' | 'discount' | 'manual'>(null);
  const [photosOf, setPhotosOf] = useState<any>(null);
  if (loading && !o) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;

  const paidPct = money && Number(o.total_value) ? Math.min(100, Math.round((Number(o.paid) / Number(o.total_value)) * 100)) : 0;
  const dispPct = Number(o.bags) ? Math.round((Number(o.dispatched_bags) / Number(o.bags)) * 100) : 0;
  const pre = ['Draft', 'Submitted'].includes(o.fulfilment);
  const steps: { t: string; ref: string; who: string; st: string }[] = [
    { t: 'OG', ref: o.og_no ?? 'Draft', who: `${o.created_by_name} · ${dt(o.created_at)}`, st: o.status === 'draft' ? 'cur' : 'done' },
    { t: 'Approval', ref: o.status === 'submitted' ? 'Waiting' : o.status === 'rejected' ? 'Rejected' : o.status === 'draft' ? 'Not submitted' : 'Approved', who: o.decided_by_name ? `${o.decided_by_name} · ${dt(o.decided_at)}` : o.status === 'approved' ? 'Automatic (within limits)' : '', st: o.status === 'submitted' ? 'cur' : o.status === 'rejected' ? 'bad' : pre ? '' : 'done' },
    { t: 'Stock', ref: o.source_kind === 'dealer' ? 'Trading' : o.unpurchased_bags > 0 ? `${bags(o.unpurchased_bags)} bags unpurchased` : 'In stock', who: `${o.branch_code} · ${o.location_name}`, st: o.unpurchased_bags > 0 && o.fulfilment !== 'Dispatched' ? 'warn' : pre ? '' : 'done' },
    { t: 'Dispatch', ref: `${bags(o.dispatched_bags)} / ${bags(o.bags)} bags`, who: o.dispatches.length ? `${o.dispatches.length} truck${o.dispatches.length > 1 ? 's' : ''}` : o.terms === 'cbd' && o.payment !== 'Paid' && !pre ? 'Held until paid (cash)' : '', st: o.fulfilment === 'Dispatched' ? 'done' : o.fulfilment === 'Partly dispatched' ? 'cur' : o.terms === 'cbd' && !pre && o.payment !== 'Paid' ? 'warn' : '' },
    { t: 'Payment', ref: money ? `${rs(o.paid)} of ${rs(o.total_value)}` : o.payment, who: o.terms === 'cbd' ? 'Cash' : `Due ${d(o.due_date)}`, st: o.payment === 'Paid' ? 'done' : o.payment === 'Overdue' ? 'bad' : o.payment === 'Partly paid' ? 'cur' : '' },
    { t: 'Closed', ref: o.payment === 'Paid' && o.fulfilment === 'Dispatched' ? 'Complete' : 'Open', who: '', st: o.payment === 'Paid' && o.fulfilment === 'Dispatched' ? 'done' : '' }
  ];

  return (
    <>
      <PageHead
        kicker={`OG · ${o.branch_code}`}
        title={o.og_no ?? 'Draft OG'}
        sub={<>{o.customer_name} · {o.customer_city} {o.customer_name_ur && <span className="urdu" style={{ marginLeft: 8 }}>{o.customer_name_ur}</span>}</>}
      >
        <FulfilmentPill s={o.fulfilment} /> <PaymentPill s={o.payment} />
        {o.status === 'submitted' && can('og.approve') && o.created_by !== me!.id && (
          <>
            <button className="btn" onClick={() => setDialog('reject')}>Reject</button>
            <button className="btn btn-primary" onClick={() => setDialog('approve')}>Approve</button>
          </>
        )}
        {o.status === 'approved' && o.fulfilment !== 'Dispatched' && can('dispatch.create') && (
          <button className="btn btn-primary" onClick={() => setDialog('dispatch')}>Dispatch</button>
        )}
        {o.status === 'approved' && o.payment !== 'Paid' && can('receipt.create') && (
          <button className="btn" onClick={() => nav(`/receipts/new?party=${o.customer_id}`)}>Record receipt</button>
        )}
        {['draft', 'submitted', 'approved'].includes(o.status) && Number(o.dispatched_bags) === 0 && can('og.cancel') && (
          <button className="btn" onClick={() => setDialog('cancel')}>Cancel OG</button>
        )}
        {o.status === 'approved' && can('og.adjust') && Number(o.dispatched_bags) > 0 && (
          <button className="btn" onClick={() => setDialog('return')}>Sales return</button>
        )}
        {o.status === 'approved' && can('og.adjust') && (
          <button className="btn" onClick={() => setDialog('discount')}>Rate difference</button>
        )}
        <button className="btn" onClick={() => window.print()}>Print</button>
      </PageHead>

      {o.status === 'submitted' && o.approval_reasons?.length > 0 && (
        <div className="note note-amber" style={{ marginBottom: 14 }}><strong>Needs approval:</strong> {o.approval_reasons.join(' · ')}</div>
      )}
      {o.unpurchased_bags > 0 && o.fulfilment !== 'Dispatched' && (
        <div className="note note-amber" style={{ marginBottom: 14 }}>{bags(o.unpurchased_bags)} bags were not in stock at {o.branch_code} when this OG was raised (sold ahead of purchase).</div>
      )}
      {o.allocations?.some((a: any) => a.reversed_at) && (
        <div className="note note-red" style={{ marginBottom: 14 }}>A cheque allocated to this OG was returned; that amount is unpaid again.</div>
      )}

      <Panel>
        <div className="timeline">
          {steps.map((s, i) => (
            <div key={s.t} className={`step ${s.st}`}>
              <div className="marker">{s.st === 'done' ? '✓' : i + 1}</div>
              <div className="t">{s.t}</div>
              <div>{s.ref}</div>
              <div className="muted">{s.who}</div>
            </div>
          ))}
        </div>
      </Panel>

      <div className="row" style={{ margin: '16px 0 10px' }}>
        <Seg value={tab} options={[['overview', 'Overview'], ['activity', `Activity (${o.activity.length})`]]} onChange={setTab} />
      </div>

      {tab === 'overview' ? (
        <div className="stack">
          <div className="grid2">
            <Panel title="Order">
              <table className="t keep kv">
                <tbody>
                  <tr><td className="muted">Payment</td><td>{o.terms === 'cbd' ? 'Cash' : `${o.terms === 'loan' ? 'Loan' : 'Credit'} · ${o.credit_days} days`}{Number(o.advance_pct) > 0 && ` · ${o.advance_pct}% advance`}</td></tr>
                  <tr><td className="muted">Due</td><td>{o.terms === 'cbd' ? 'Before dispatch' : d(o.due_date)}</td></tr>
                  <tr><td className="muted">Collect from</td><td>{o.location_name} <span className="muted small">· {o.branch_code} · {KIND_LABEL[o.source_kind] ?? o.source_kind}</span></td></tr>
                  <tr><td className="muted">Delivery</td><td>{DELIVERY_LABEL[o.delivery] ?? '—'}</td></tr>
                  <tr><td className="muted">Created</td><td>{o.created_by_name} · {dt(o.created_at)}</td></tr>
                  <tr><td className="muted">Decision</td><td>{o.decided_by_name ? `${o.decided_by_name} · ${dt(o.decided_at)}` : '—'}{o.decision_comment && <div className="small muted">“{o.decision_comment}”</div>}</td></tr>
                  {o.rep_name && <tr><td className="muted">Sales rep</td><td>{o.rep_name}</td></tr>}
                  <tr><td className="muted">Manual invoice no.</td><td>{o.manual_invoice_no ?? '—'}
                    {o.og_no && o.status !== 'cancelled' && (can('og.create') || can('dispatch.create')) && <button className="btn btn-sm" style={{ marginLeft: 8 }} onClick={() => setDialog('manual')}>{o.manual_invoice_no ? 'Change' : 'Add'}</button>}
                  </td></tr>
                  {(o.taxes ?? []).length > 0 && <tr><td className="muted">Taxes charged</td><td>{o.taxes.map((t: any) => `${t.name} ${Number(t.rate)}%`).join(' · ')}</td></tr>}
                </tbody>
              </table>
            </Panel>
            <Panel title="Progress">
              <div className="small muted">Dispatched {bags(o.dispatched_bags)} of {bags(o.bags)} bags</div>
              <div className="bar" style={{ margin: '4px 0 12px' }}><div style={{ width: `${dispPct}%` }} /></div>
              {money && (
                <>
                  <div className="small muted">Paid {rs(o.paid)} of {rs(o.total_value)} · outstanding {rs(o.outstanding)}</div>
                  <div className="bar" style={{ marginTop: 4 }}><div style={{ width: `${paidPct}%`, background: o.payment === 'Paid' ? 'var(--green)' : o.payment === 'Overdue' ? 'var(--red)' : 'var(--amber)' }} /></div>
                </>
              )}
            </Panel>
          </div>
          <Panel title="Products" pad={false}>
            <table className="t">
              <thead><tr><th>Product</th><th className="num">Bags</th><th className="num">Dispatched</th>{money && <><th className="num">Rate</th><th className="num">Amount</th></>}</tr></thead>
              <tbody>
                {o.lines.map((l: any) => (
                  <tr key={l.id}>
                    <td>{l.name_en} <span className="muted small">· {l.manufacturer}</span>{l.name_ur && <div className="urdu">{l.name_ur}</div>}</td>
                    <td className="num">{bags(l.bags)}<div className="small muted">{tons(l.bags)}</div></td>
                    <td className="num">{bags(l.dispatched)}{l.returned > 0 && <div className="small" style={{ color: 'var(--amber-tx)' }}>{bags(l.returned)} returned</div>}</td>
                    {money && <><td className="num">{rs(l.rate)}</td><td className="num">{rs(l.amount)}</td></>}
                  </tr>
                ))}
              </tbody>
              {money && (
                <tfoot>
                  {o.dispatches.filter((x: any) => Number(x.freight_value) !== 0).map((x: any) => (
                    <tr key={`f${x.id}`}><td colSpan={4}>{Number(x.freight_value) > 0 ? 'Freight added to the customer' : 'Freight paid by the customer'} ({x.dispatch_no})</td><td className="num">{Number(x.freight_value) > 0 ? '' : '−'}{rs(Math.abs(Number(x.freight_value)))}</td></tr>
                  ))}
                  {Number(o.discount) > 0 && <tr><td colSpan={4}>Discount</td><td className="num">−{rs(o.discount)}</td></tr>}
                  {(o.taxes ?? []).length > 0 && (
                    <tr><td colSpan={4}>{o.taxes.map((t: any) => `${t.name} ${Number(t.rate)}%`).join(' + ')} <span className="muted small">(net of returns; charged on each dispatch)</span></td><td className="num">{rs(o.tax_value)}</td></tr>
                  )}
                  {(o.adjustments ?? []).map((a: any) => (
                    <tr key={`a${a.id}`}><td colSpan={4}>{a.kind === 'return' ? `Sales return ${a.adj_no} · ${bags(a.bags)} bags to ${a.branch_code}` : `Rate difference ${a.adj_no}`} <span className="muted small">({a.reason})</span></td><td className="num">−{rs(a.amount)}</td></tr>
                  ))}
                  <tr><td colSpan={4}>Total</td><td className="num">{rs(o.total_value)}</td></tr>
                </tfoot>
              )}
            </table>
          </Panel>
          <Panel title={`Dispatches (${o.dispatches.length})`} pad={false}>
            {o.dispatches.length === 0 ? <Empty>Nothing dispatched yet.</Empty> : (
              <table className="t">
                <thead><tr><th>Dispatch</th><th>Date</th><th>Vehicle</th><th>Driver</th><th>Freight</th><th>Gate pass</th><th className="num">Bags</th>{money && <th className="num">Amount</th>}<th /></tr></thead>
                <tbody>
                  {o.dispatches.map((x: any) => (
                    <tr key={x.id}>
                      <td>{x.dispatch_no}<div className="small muted">{x.created_by_name}</div></td><td>{d(x.business_date)}</td>
                      <td>{x.truck_no}{x.vehicle_details && <div className="small muted">{x.vehicle_details}</div>}</td>
                      <td>{x.driver_name ?? '—'}{x.driver_phone && <div className="small muted">{x.driver_phone}</div>}</td>
                      <td className="small">{SETTLEMENT_LABEL[x.freight_settlement] ?? '—'}{x.transporter_name && <div className="muted">{x.transporter_name}{x.bilty_no ? ` · bilty ${x.bilty_no}` : ''}</div>}</td>
                      <td>{x.gate_pass_no}</td>
                      <td className="num">{bags(x.bags)}</td>{money && <td className="num">{rs(x.amount)}</td>}
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <Link to={`/dispatch/${x.id}/gate-pass`}>Gate pass</Link>
                        {money && x.invoice_id && <> · <Link to={`/sale-invoices/${x.invoice_id}`}>Invoice {x.invoice_no}</Link></>}
                        {x.photos > 0 && <> · <button className="btn btn-ghost btn-sm" onClick={() => setPhotosOf(x)}>Photos ({x.photos})</button></>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
          {money && (
            <Panel title={`Payments allocated (${o.allocations.length})`} pad={false}>
              {o.allocations.length === 0 ? <Empty>No receipts allocated yet.</Empty> : (
                <table className="t">
                  <thead><tr><th>Receipt</th><th>Date</th><th>Mode</th><th>Into</th><th>By</th><th className="num">Amount</th></tr></thead>
                  <tbody>
                    {o.allocations.map((a: any) => (
                      <tr key={a.id} style={a.reversed_at ? { background: 'var(--red-bg)' } : undefined}>
                        <td>{a.receipt_no}{a.reversed_at && <div className="small" style={{ color: 'var(--red-tx)' }}>Reversed by {a.return_no}: {a.return_reason}</div>}</td>
                        <td>{d(a.business_date)}</td><td>{a.mode.replace('_', ' ')} {a.instrument_no ?? ''}</td><td>{a.account_name}</td><td>{a.created_by_name}</td>
                        <td className="num" style={a.reversed_at ? { textDecoration: 'line-through' } : undefined}>{rs(a.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>
          )}
        </div>
      ) : (
        <Panel pad={false}>
          <table className="t">
            <thead><tr><th>When</th><th>Who</th><th>What</th><th>Detail</th></tr></thead>
            <tbody>
              {o.activity.map((a: any, i: number) => (
                <tr key={i}>
                  <td className="small">{dt(a.at)}</td><td>{a.user_name ?? 'System'}</td><td>{a.action.replace(/_/g, ' ')}</td>
                  <td className="small muted" style={{ maxWidth: 520, overflowWrap: 'anywhere' }}>{a.detail ? summarise(a.detail) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {(dialog === 'approve' || dialog === 'reject') && (
        <Confirm
          title={`${dialog === 'approve' ? 'Approve' : 'Reject'} ${o.og_no}?`}
          body={dialog === 'approve' ? 'The OG moves to Approved and joins the dispatch queue.' : `It goes back to ${o.created_by_name} with your comment.`}
          list={o.approval_reasons}
          confirmLabel={dialog === 'approve' ? 'Approve' : 'Reject'}
          danger={dialog === 'reject'}
          needComment
          onClose={() => setDialog(null)}
          onConfirm={async (comment) => {
            await api.post(`/api/ogs/${o.id}/decide`, { approve: dialog === 'approve', comment });
            toast(`${o.og_no} ${dialog === 'approve' ? 'approved' : 'rejected'}`);
            await reload();
          }}
        />
      )}
      {dialog === 'cancel' && (
        <Confirm
          title={`Cancel ${o.og_no ?? 'this draft'}?`}
          body="Committed stock is released. The OG stays on record, marked Cancelled."
          confirmLabel="Cancel OG"
          danger
          needComment="Reason (required)"
          onClose={() => setDialog(null)}
          onConfirm={async (reason) => {
            await api.post(`/api/ogs/${o.id}/cancel`, { reason });
            toast('OG cancelled');
            await reload();
          }}
        />
      )}
      {dialog === 'dispatch' && <DispatchForm og={o} onClose={() => setDialog(null)} onDone={reload} />}
      {dialog === 'return' && <ReturnForm og={o} onClose={() => setDialog(null)} onDone={reload} />}
      {dialog === 'discount' && <DiscountForm og={o} onClose={() => setDialog(null)} onDone={reload} />}
      {dialog === 'manual' && (
        <Confirm title="Manual invoice number" confirmLabel="Save" needComment="Invoice number on the customer's paper copy"
          body="This number is printed on the OG and shown in the sales and tax registers."
          onClose={() => setDialog(null)}
          onConfirm={async (no) => { await api.put(`/api/ogs/${o.id}/manual-invoice-no`, { manualInvoiceNo: no || null }); reload(); }} />
      )}
      {photosOf && <DispatchPhotos dispatchId={photosOf.id} title={`Loading photos · ${photosOf.dispatch_no}`} onClose={() => setPhotosOf(null)} />}
    </>
  );
}

// Sales return (answer 38): bags come back into a store and the OG is recalculated.
function ReturnForm({ og, onClose, onDone }: { og: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const branches = useApi(() => api.get('/api/branches'), []);
  const [branchId, setBranchId] = useState(String(og.branch_id));
  const [reason, setReason] = useState('');
  const [qty, setQty] = useState<Record<string, string>>({});
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const lines = og.lines.filter((l: any) => Number(l.dispatched) - Number(l.returned ?? 0) > 0);
  const total = lines.reduce((s: bigint, l: any) => s + toP(l.rate) * BigInt(Number(qty[l.id] || 0)), 0n);
  const places = (branches.data ?? []).filter((b: any) => b.active && ['godown', 'office', 'sale_point', 'amanat'].includes(b.kind));
  const bad = lines.some((l: any) => Number(qty[l.id] || 0) > Number(l.dispatched) - Number(l.returned ?? 0));
  const count = lines.reduce((s: number, l: any) => s + Number(qty[l.id] || 0), 0);
  return (
    <Dialog title={`Sales return on ${og.og_no}`} onClose={onClose}>
      <table className="t">
        <thead><tr><th>Product</th><th className="num">Can return</th><th className="num">Returning</th></tr></thead>
        <tbody>
          {lines.map((l: any) => (
            <tr key={l.id}>
              <td>{l.name_en}<div className="small muted">{rs(l.rate)} a bag</div></td>
              <td className="num">{bags(Number(l.dispatched) - Number(l.returned ?? 0))}</td>
              <td className="num"><input className="input num" style={{ width: 90 }} value={qty[l.id] ?? ''} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value.replace(/\D/g, '') })} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="form-grid">
        <Field label="Bags go back to">
          <select className="input" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            {places.map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name_en}</option>)}
          </select>
        </Field>
        <Field label="Reason"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Wet bags returned by the dealer" /></Field>
      </div>
      <div className="totals"><div><span>Credit to {og.customer_name}</span><strong>{rs(fromP(total), { keepZero: true })}</strong></div></div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || bad || count === 0 || reason.trim().length < 3} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post(`/api/ogs/${og.id}/returns`, {
              branchId: Number(branchId), reason: reason.trim(),
              lines: lines.filter((l: any) => Number(qty[l.id] || 0) > 0).map((l: any) => ({ ogLineId: Number(l.id), bags: Number(qty[l.id]) }))
            }, key.key());
            key.renew();
            toast(`${r.adjNo} recorded · ${bags(count)} bags back in stock`);
            onDone();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Record return</button>
      </div>
    </Dialog>
  );
}

function DiscountForm({ og, onClose, onDone }: { og: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`Rate difference on ${og.og_no}`} onClose={onClose}>
      <div className="form-grid">
        <Field label="Amount (Rs)" hint={`OG value ${rs(og.total_value)}`}><input className="input num" autoFocus value={amount} onChange={(e) => setAmount(amountInput(e.target.value))} /></Field>
        <Field label="Reason"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Rate reduced by Rs 20 a bag" /></Field>
      </div>
      <div className="small muted">Lowers what {og.customer_name} owes on this OG. Booked to Discounts allowed.</div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || toP(amount) <= 0n || reason.trim().length < 3} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post(`/api/ogs/${og.id}/discounts`, { amount: fromP(toP(amount)), reason: reason.trim() }, key.key());
            key.renew();
            toast(`${r.adjNo} recorded`);
            onDone();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Record</button>
      </div>
    </Dialog>
  );
}

function summarise(detail: Record<string, unknown>): string {
  return Object.entries(detail)
    .filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ');
}
