// Company orders (EduSoft "purchase orders"): booked with the company under one of AKB's dealer codes,
// then the company's invoices (posted as PV), the goods received, and the payments made against them.
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { bags, d, rs, rsShort } from '../lib/format';
import { amountInput, fromP, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Confirm, Dialog, Empty, ErrorBox, Field, FormError, Kpi, Loading, PageHead, Panel, Seg, useApi, useSubmitKey, useToast } from '../components/ui';
import { KIND_LABEL } from '../components/masters';

const STATUS: Record<string, [string, string]> = { open: ['Open', 'chip-green'], closed: ['Closed', 'chip'], cancelled: ['Cancelled', 'chip-red'] };
const ORDER_LOCATIONS = ['godown', 'office', 'sale_point', 'company_site', 'amanat'];
const CREDIT_DAYS: [string, string][] = [['0', 'None'], ['30', '30'], ['45', '45'], ['60', '60'], ['90', '90'], ['180', '180']];

/** Invoice date + credit days - 1, as finance works it out (same day when there is no credit). */
function dueDate(date: string, days: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const x = new Date(`${date}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + Math.max(days - 1, 0));
  return x.toISOString().slice(0, 10);
}

export function CompanyOrders() {
  const { can } = useSession();
  const nav = useNavigate();
  const [status, setStatus] = useState<'open' | 'closed' | 'cancelled' | 'all'>('open');
  const [supplierId, setSupplier] = useState('');
  const [emptyCo, setEmptyCo] = useState(false);
  const list = useApi(() => api.get(`/api/purchases/orders${qs({ status: status === 'all' ? undefined : status, supplierId, emptyCo: emptyCo ? 'true' : undefined })}`), [status, supplierId, emptyCo]);
  const pay = useApi(() => api.get('/api/purchases/payables'), []);
  const suppliers = useApi(() => api.get('/api/parties?kind=supplier'), []);
  const [add, setAdd] = useState(false);
  return (
    <>
      <PageHead kicker="Purchases" title="Company orders" sub="Orders booked with the companies, their invoices, the bags received and what AKB still owes on each.">
        {can('purchase.create') && <button className="btn btn-primary" onClick={() => setAdd(true)}>New company order</button>}
      </PageHead>
      {pay.data && (
        <div className="grid4" style={{ marginBottom: 16 }}>
          <Kpi label="Owed to companies" value={rsShort(pay.data.totals.balance)} sub={`${pay.data.rows.filter((r: any) => toP(r.balance) > 0n).length} companies`} />
          <Kpi label="Overdue" value={rsShort(pay.data.totals.overdue)} sub="invoices past their due date" warn={toP(pay.data.totals.overdue) > 0n} />
          <Kpi label="Due in the next 7 days" value={rsShort(pay.data.totals.due7d)} sub={`to ${d(addDays(pay.data.asOf, 7))}`} />
        </div>
      )}
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
        <Seg value={status} options={[['open', 'Open'], ['closed', 'Closed'], ['cancelled', 'Cancelled'], ['all', 'All']]} onChange={setStatus} />
        <select className="input" style={{ width: 'auto' }} value={supplierId} onChange={(e) => setSupplier(e.target.value)} aria-label="Company">
          <option value="">All companies</option>
          {(suppliers.data ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.name_en}</option>)}
        </select>
        <label className="row small"><input type="checkbox" checked={emptyCo} onChange={(e) => setEmptyCo(e.target.checked)} /> No CO number yet</label>
        <span className="spacer" />
        {can('purchase.verify') && <Link to="/purchases/invoice-checks" className="small">Invoice checking</Link>}
        <Link to="/authority-letters" className="small">Authority letters</Link>
        <Link to="/purchases/companies" className="small">Company ledgers</Link>
        <Link to="/purchases/dealer-codes" className="small">Dealer codes</Link>
      </div>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No company orders here.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Order</th><th>Date</th><th>Company · dealer code</th><th>Product</th><th>Held at</th><th className="num">Bags</th><th className="num">Invoiced</th><th className="num">Received</th><th className="num">Payable</th><th>Due</th><th>Status</th></tr></thead>
              <tbody>
                {list.data.map((o: any) => {
                  const [label, cls] = STATUS[o.status] ?? [o.status, 'chip'];
                  const overdue = o.due_date && toP(o.payable) > 0n && o.due_date < (pay.data?.asOf ?? '');
                  return (
                    <tr key={o.id} className="click" onClick={() => nav(`/purchases/orders/${o.id}`)} style={{ cursor: 'pointer' }}>
                      <td><Link to={`/purchases/orders/${o.id}`} onClick={(e) => e.stopPropagation()}>{o.order_no}</Link>{o.company_order_no && <div className="small muted">CO {o.company_order_no}</div>}</td>
                      <td>{d(o.order_date)}</td>
                      <td>{o.supplier_name}<div className="small muted">{o.firm_code} · {o.dealer_title} · {PAY_MODE[o.payment_mode] ?? o.payment_mode}{o.security_ref ? ` ${o.security_bank ?? ''} ${o.security_ref}` : ''}{o.facility_title ? ` ${o.facility_bank} ${String(o.facility_kind).toUpperCase()}` : ''}</div></td>
                      <td>{o.product_name}</td>
                      <td className="small">{o.location_code}</td>
                      <td className="num">{bags(o.bags)}</td>
                      <td className="num">{bags(o.invoiced_bags)}</td>
                      <td className="num">{bags(o.received_bags)}</td>
                      <td className="num">{toP(o.payable) < 0n ? <span className="muted">advance {rs(fromP(-toP(o.payable)))}</span> : toP(o.payable) > 0n ? rs(o.payable) : '—'}</td>
                      <td style={overdue ? { color: 'var(--red-tx)' } : undefined}>{o.due_date ? d(o.due_date) : '—'}</td>
                      <td><span className={`chip ${cls}`}>{label}</span>{o.status === 'open' && <div className="small muted">{Number(o.invoiced_bags) > 0 ? 'Invoiced' : 'Pending'}</div>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {pay.data && pay.data.rows.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <Panel title="What AKB owes each company" pad={false}>
            <table className="t">
              <thead><tr><th>Company</th><th className="num">Balance</th><th className="num">Overdue</th><th className="num">Due in 7 days</th></tr></thead>
              <tbody>
                {pay.data.rows.map((r: any) => (
                  <tr key={r.supplier_id}>
                    <td>{r.name_en} <span className="small muted">{r.code}</span></td>
                    <td className="num">{toP(r.balance) < 0n ? <span className="muted">advance {rs(fromP(-toP(r.balance)))}</span> : rs(r.balance, { keepZero: true })}</td>
                    <td className="num" style={toP(r.overdue) > 0n ? { color: 'var(--red-tx)' } : undefined}>{toP(r.overdue) > 0n ? rs(r.overdue) : '—'}</td>
                    <td className="num">{toP(r.due_7d) > 0n ? rs(r.due_7d) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </div>
      )}
      {add && <OrderForm onClose={() => setAdd(false)} onSaved={(id) => nav(`/purchases/orders/${id}`)} />}
    </>
  );
}

function addDays(date: string, n: number) {
  const x = new Date(`${date}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}

type Mode = 'cash' | 'cheque' | 'facility' | 'bg';
export const PAY_MODE: Record<string, string> = { cash: 'Cash', cheque: 'Cheque', facility: 'Bank facility', bg: 'Bank guarantee' };
const SEC_KIND: Record<string, string> = { bg: 'BG', security_cheque: 'Security cheque', dcf: 'DCF', pledge: 'Pledge' };

function OrderForm({ order, onClose, onSaved }: { order?: any; onClose: () => void; onSaved: (id: number) => void }) {
  const { me } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const codes = useApi(() => api.get('/api/purchases/dealer-codes'), []);
  const products = useApi(() => api.get('/api/products'), []);
  const branches = useApi(() => api.get('/api/branches'), []);
  const invoiced = !!order && Number(order.invoiced_bags) > 0;
  const [f, setF] = useState({
    orderDate: me!.businessDate,
    companyOrderNo: order?.company_order_no ?? '',
    dealerCodeId: order?.dealer_code_id ? String(order.dealer_code_id) : '',
    productId: order?.product_id ? String(order.product_id) : '',
    locationId: order?.location_id ? String(order.location_id) : '',
    bags: order ? String(order.bags) : '',
    rate: order?.rate ?? '',
    bgChargePerBag: order && toP(order.bg_charge_per_bag) ? order.bg_charge_per_bag : '',
    freightBy: (order?.freight_by ?? 'company') as 'company' | 'akb',
    freightPerBag: order && toP(order.freight_per_bag) ? order.freight_per_bag : '',
    creditDays: String(order?.credit_days ?? 30),
    securityId: order?.security_id ? String(order.security_id) : '',
    paymentMode: (order?.payment_mode ?? 'bg') as Mode,
    facilityId: order?.facility_id ? String(order.facility_id) : '',
    paymentRef: order?.payment_ref ?? '',
    note: order?.note ?? ''
  });
  const [allowOver, setAllowOver] = useState(false);
  const { can } = useSession();
  const dealer = (codes.data ?? []).find((c: any) => String(c.id) === (f.dealerCodeId || String(order?.dealer_code_id ?? '')));
  // The company's BGs and securities, and the agency's bank facilities, with what is still free on each.
  const backing = useApi(
    () => (dealer ? api.get(`/api/purchases/backing${qs({ dealerCodeId: dealer.id, orderId: order?.id })}`) : Promise.resolve({ securities: [], facilities: [] })),
    [dealer?.id]
  );
  const secs = { data: backing.data?.securities ?? [] };
  const chosenSec = secs.data.find((x: any) => String(x.id) === f.securityId);
  const chosenFac = (backing.data?.facilities ?? []).find((x: any) => String(x.id) === f.facilityId);
  void can;
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const s = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const value = BigInt(Number(f.bags) || 0) * (toP(f.rate) + toP(f.bgChargePerBag));
  const activeCodes = (codes.data ?? []).filter((c: any) => c.active || String(c.id) === f.dealerCodeId);
  // Products are matched to the company by the manufacturer's name (EduSoft's product-supplier association).
  const company: string = ((codes.data ?? []).find((c: any) => String(c.id) === f.dealerCodeId)?.supplier_name ?? '').toLowerCase();
  const madeBy = (p: any) => !!company && company.includes(String(p.manufacturer ?? '').toLowerCase().replace(/[^a-z ]/g, ' ').trim().split(/\s+/)[0] || '\u0000');
  const activeProducts = (products.data ?? []).filter((p: any) => p.active || String(p.id) === f.productId);
  const ours = activeProducts.filter(madeBy);
  const others = activeProducts.filter((p: any) => !madeBy(p));
  const chosen = activeProducts.find((p: any) => String(p.id) === f.productId);
  const mismatch = !!company && !!chosen && !madeBy(chosen);
  const ok = f.dealerCodeId && f.productId && f.locationId && Number(f.bags) > 0 && toP(f.rate) > 0n
    && (f.paymentMode !== 'bg' || f.securityId) && (f.paymentMode !== 'facility' || f.facilityId);
  const atPlant = (branches.data ?? []).find((b: any) => String(b.id) === f.locationId)?.kind === 'company_site';
  return (
    <Dialog title={order ? `Edit ${order.order_no}` : 'New company order'} onClose={onClose} wide>
      <div className="form-grid">
        {!order && <Field label="Order date"><input type="date" className="input" value={f.orderDate} max={me!.businessDate} onChange={s('orderDate')} /></Field>}
        <Field label="Company's CO number" hint="Can be added later when the company confirms"><input className="input" value={f.companyOrderNo} onChange={s('companyOrderNo')} /></Field>
        <Field label="Dealer code (company · district)">
          <select className="input" value={f.dealerCodeId} onChange={s('dealerCodeId')} disabled={!!order}>
            <option value="">Choose…</option>
            {activeCodes.map((c: any) => <option key={c.id} value={c.id}>{c.firm_code} · {c.supplier_name} · {c.title}</option>)}
          </select>
        </Field>
        <Field label="Product">
          <select className="input" value={f.productId} onChange={s('productId')} disabled={!!order}>
            <option value="">Choose…</option>
            {company && ours.length > 0 ? (
              <>
                <optgroup label="This company's products">{ours.map((p: any) => <option key={p.id} value={p.id}>{p.name_en} · {p.manufacturer}</option>)}</optgroup>
                <optgroup label="Other products">{others.map((p: any) => <option key={p.id} value={p.id}>{p.name_en} · {p.manufacturer}</option>)}</optgroup>
              </>
            ) : activeProducts.map((p: any) => <option key={p.id} value={p.id}>{p.name_en} · {p.manufacturer}</option>)}
          </select>
        </Field>
        <Field label="Bags will be held at" hint="An AKB store, the company's plant or warehouse, or a customer warehouse">
          <select className="input" value={f.locationId} onChange={s('locationId')}>
            <option value="">Choose…</option>
            {(branches.data ?? []).filter((b: any) => b.active && ORDER_LOCATIONS.includes(b.kind)).map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name_en} ({KIND_LABEL[b.kind] ?? b.kind})</option>)}
          </select>
        </Field>
        <Field label="Bags"><input className="input num" inputMode="numeric" value={f.bags} onChange={(e) => setF({ ...f, bags: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Rate per bag (Rs, incl. taxes)" hint={invoiced ? 'Fixed: the company has invoiced this order' : undefined}>
          <input className="input num" inputMode="decimal" value={f.rate} disabled={invoiced} onChange={(e) => setF({ ...f, rate: amountInput(e.target.value) })} />
        </Field>
        <Field label="BG charges per bag (Rs)" hint="When the order is on a bank guarantee">
          <input className="input num" inputMode="decimal" value={f.bgChargePerBag} disabled={invoiced} onChange={(e) => setF({ ...f, bgChargePerBag: amountInput(e.target.value) })} placeholder="0" />
        </Field>
        <div className="field" style={{ alignItems: 'flex-start' }}>
          <span>Credit days</span>
          <Seg value={f.creditDays} options={CREDIT_DAYS} onChange={(v) => setF({ ...f, creditDays: v })} />
        </div>
        <div className="field" style={{ alignItems: 'flex-start' }}>
          <span>Freight paid by</span>
          <Seg value={f.freightBy} options={[['company', 'Company'], ['akb', 'AKB']]} onChange={(v) => setF({ ...f, freightBy: v })} />
        </div>
        {f.freightBy === 'akb' && <Field label="Freight per bag (Rs)"><input className="input num" value={f.freightPerBag} onChange={(e) => setF({ ...f, freightPerBag: amountInput(e.target.value) })} /></Field>}
        <Field label="Note"><input className="input" value={f.note} onChange={s('note')} /></Field>
      </div>
      {dealer && (
        <div className="panel" style={{ padding: 12, margin: '10px 0' }}>
          <div className="field" style={{ alignItems: 'flex-start' }}>
            <span>How the order is paid for</span>
            <Seg value={f.paymentMode} options={[['cash', 'Cash'], ['cheque', 'Cheque'], ['facility', 'Bank facility'], ['bg', 'Bank guarantee']]}
              onChange={(v) => { setF({ ...f, paymentMode: v }); setAllowOver(false); }} />
          </div>
          <div className="form-grid" style={{ marginTop: 8 }}>
            {f.paymentMode === 'bg' && (
              <Field label="Booked against (BG or security)" hint="What is free = amount, less what it already carries, less other open orders on it">
                <select className="input" value={f.securityId} onChange={(e) => {
                  const sec = secs.data.find((x: any) => String(x.id) === e.target.value);
                  setAllowOver(false);
                  setF({ ...f, securityId: e.target.value, creditDays: sec?.credit_days != null ? String(sec.credit_days) : f.creditDays,
                    bgChargePerBag: sec?.bg_charge_per_bag && !invoiced ? sec.bg_charge_per_bag : f.bgChargePerBag });
                }}>
                  <option value="">Choose…</option>
                  {secs.data.map((x: any) => (
                    <option key={x.id} value={x.id}>{SEC_KIND[x.kind] ?? x.kind} {x.bank_ref_no ?? `#${x.id}`}{x.bank_code ? ` · ${x.bank_code}` : ''}{x.dealer_code ? ` · ${x.dealer_code}` : ''} · free {rs(x.free, { keepZero: true })}</option>
                  ))}
                </select>
              </Field>
            )}
            {f.paymentMode === 'bg' && !backing.loading && secs.data.length === 0 && <div className="note note-amber small">This company has no active BG or security for this agency. Finance adds them under Finance › BGs & securities.</div>}
            {f.paymentMode === 'facility' && (
              <Field label="Bank facility" hint="A running, cash or DCF facility that pays the company">
                <select className="input" value={f.facilityId} onChange={(e) => { setAllowOver(false); setF({ ...f, facilityId: e.target.value }); }}>
                  <option value="">Choose…</option>
                  {(backing.data?.facilities ?? []).map((x: any) => (
                    <option key={x.id} value={x.id}>{x.kind.toUpperCase()} · {x.bank_code} · {x.title} · free {rs(x.free, { keepZero: true })}</option>
                  ))}
                </select>
              </Field>
            )}
            {(f.paymentMode === 'cheque' || f.paymentMode === 'cash') && (
              <Field label={f.paymentMode === 'cheque' ? 'Cheque number (if known)' : 'Receipt or reference (optional)'}>
                <input className="input" value={f.paymentRef} onChange={s('paymentRef')} />
              </Field>
            )}
          </div>
          {(() => {
            const pick = f.paymentMode === 'bg' ? chosenSec : f.paymentMode === 'facility' ? chosenFac : null;
            if (!pick) return null;
            const free = toP(pick.free);
            const after = free - value;
            return (
              <>
                <div className="totals" style={{ marginTop: 8 }}>
                  <div><span>{f.paymentMode === 'bg' ? 'Amount' : 'Sanctioned limit'}</span><strong>{rs(pick.amount ?? pick.sanctioned_limit, { keepZero: true })}</strong></div>
                  <div><span>Already used</span><strong>{rs(pick.used, { keepZero: true })}</strong></div>
                  <div><span>Booked on other open orders</span><strong>{rs(pick.committed, { keepZero: true })}</strong></div>
                  <div><span>Free before this order</span><strong>{rs(pick.free, { keepZero: true })}</strong></div>
                  <div><span>Free after this order</span><strong style={after < 0n ? { color: 'var(--red-tx)' } : undefined}>{rs(fromP(after), { keepZero: true })}</strong></div>
                  {pick.expiry_date && <div><span>Expires</span><strong>{d(pick.expiry_date)}</strong></div>}
                </div>
                {after < 0n && (
                  <label className="note note-amber small row" style={{ gap: 8 }}>
                    <input type="checkbox" checked={allowOver} onChange={(e) => setAllowOver(e.target.checked)} />
                    This order is {rs(fromP(-after))} more than is free. Book it anyway (finance's reminders will flag the dealer code).
                  </label>
                )}
              </>
            );
          })()}
        </div>
      )}
      {mismatch && <div className="note note-amber small">{chosen.name_en} is made by {chosen.manufacturer}, not by the company of this dealer code. Check the product.</div>}
      {atPlant && <div className="note small">Held at the company's plant or warehouse: the bags go into stock there as soon as the order is booked. No goods receipt is needed.</div>}
      <div className="totals">
        <div><span>Order value (bags × (rate + BG charges))</span><strong>{rs(fromP(value), { keepZero: true })}</strong></div>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!ok || busy} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const body = {
              companyOrderNo: f.companyOrderNo.trim() || null, productId: Number(f.productId), locationId: Number(f.locationId), bags: Number(f.bags),
              rate: fromP(toP(f.rate)), bgChargePerBag: fromP(toP(f.bgChargePerBag)), freightBy: f.freightBy,
              freightPerBag: f.freightBy === 'akb' ? fromP(toP(f.freightPerBag)) : '0.00', creditDays: Number(f.creditDays), note: f.note.trim() || null,
              paymentMode: f.paymentMode,
              securityId: f.paymentMode === 'bg' && f.securityId ? Number(f.securityId) : null,
              facilityId: f.paymentMode === 'facility' && f.facilityId ? Number(f.facilityId) : null,
              paymentRef: f.paymentRef.trim() || null,
              allowOver
            };
            if (order) {
              await api.put(`/api/purchases/orders/${order.id}`, body, key.key());
              toast(`${order.order_no} saved`);
              onSaved(Number(order.id));
            } else {
              const r = await api.post('/api/purchases/orders', { ...body, orderDate: f.orderDate, dealerCodeId: Number(f.dealerCodeId) }, key.key());
              toast(r.receivedBags ? `${r.orderNo} booked · ${bags(r.receivedBags)} bags are now in stock at the plant` : `${r.orderNo} booked`);
              onSaved(Number(r.id));
            }
            key.renew();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>{order ? 'Save' : 'Book order'}</button>
      </div>
    </Dialog>
  );
}

export function CompanyOrderDetail() {
  const { id } = useParams();
  const { can, me } = useSession();
  const [checking, setChecking] = useState<any>(null);
  const nav = useNavigate();
  const toast = useToast();
  const o = useApi(() => api.get(`/api/purchases/orders/${id}`), [id]);
  const [ask, setAsk] = useState<'edit' | 'invoice' | 'close' | 'cancel' | null>(null);
  if (o.loading && !o.data) return <Loading />;
  if (o.error) return <ErrorBox error={o.error} onRetry={o.reload} />;
  const x = o.data;
  const [label, cls] = STATUS[x.status] ?? [x.status, 'chip'];
  const open = x.status === 'open';
  const left = x.bags - x.invoiced_bags;
  return (
    <>
      <PageHead
        kicker="Company order"
        title={`${x.order_no}${x.company_order_no ? ` · CO ${x.company_order_no}` : ''}`}
        sub={<>{d(x.order_date)} · {x.firm_code} · <Link to={`/purchases/companies/${x.supplier_id}`}>{x.supplier_name}</Link> · {x.dealer_title} · <span className={`chip ${cls}`}>{label}</span>{x.status === 'open' && <> · {Number(x.invoiced_bags) > 0 ? 'Invoiced' : 'Pending (nothing to pay yet)'}</>}</>}
      >
        {open && can('purchase.create') && <button className="btn" onClick={() => setAsk('edit')}>Edit</button>}
        {open && can('voucher.create') && <button className="btn" onClick={() => nav(`/vouchers/new?kind=payment&party=${x.supplier_id}&order=${x.id}`)}>Record payment</button>}
        {open && can('purchase.create') && left > 0 && <button className="btn btn-primary" onClick={() => setAsk('invoice')}>Record company invoice</button>}
      </PageHead>
      {x.status === 'cancelled' && <div className="note note-red" style={{ marginBottom: 12 }}>Cancelled: {x.cancel_reason}</div>}
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label="Ordered" value={`${bags(x.bags)} bags`} sub={`${x.product_name} · held at ${x.location_code}`} />
        <Kpi label="Invoiced" value={`${bags(x.invoiced_bags)} bags`} sub={rs(x.invoiced_amount, { keepZero: true })} />
        <Kpi label="Received" value={`${bags(x.received_bags)} bags`} sub={`${bags(x.bags - x.received_bags)} still to come`} />
        <Kpi label={toP(x.payable) < 0n ? 'Advance paid' : 'Payable'} value={rs(fromP(toP(x.payable) < 0n ? -toP(x.payable) : toP(x.payable)), { keepZero: true })} sub={`paid ${rs(x.paid, { keepZero: true })}${x.due_date ? ` · due ${d(x.due_date)}` : ''}`} warn={toP(x.payable) > 0n} />
      </div>
      <div className="stack">
        <Panel title="Terms">
          <div className="form-grid small">
            <div><div className="muted">Rate per bag</div>{rs(x.rate, { keepZero: true })}</div>
            <div><div className="muted">BG charges per bag</div>{toP(x.bg_charge_per_bag) ? rs(x.bg_charge_per_bag) : '—'}</div>
            <div><div className="muted">Order value</div>{rs(x.order_value, { keepZero: true })}</div>
            <div><div className="muted">Credit days</div>{x.credit_days || 'None'}</div>
            <div><div className="muted">Freight</div>{x.freight_by === 'akb' ? `AKB pays ${rs(x.freight_per_bag)} per bag` : 'Company pays'}</div>
            <div><div className="muted">Booked by</div>{x.created_by_name}</div>
            <div><div className="muted">Paid by</div>{PAY_MODE[x.payment_mode] ?? x.payment_mode}
              {x.security_id && <> · <Link to={`/finance/securities/${x.security_id}`}>{SEC_KIND[x.security_kind] ?? x.security_kind} {x.security_ref ?? ''} {x.security_bank ?? ''}</Link></>}
              {x.facility_id && <> · <Link to={`/finance/facilities/${x.facility_id}`}>{x.facility_bank} {String(x.facility_kind).toUpperCase()} · {x.facility_title}</Link></>}
              {x.payment_ref && <> · {x.payment_ref}</>}</div>
            <div><div className="muted">Sold from this order</div>{bags(x.bags_sold)} bags on {x.sale_invoices} sale invoice{x.sale_invoices === 1 ? '' : 's'}</div>
            {x.note && <div><div className="muted">Note</div>{x.note}</div>}
          </div>
        </Panel>
        <Panel title="Company invoices (PV)" pad={false}>
          {!x.invoices.length ? <Empty>No invoices yet.</Empty> : (
            <table className="t">
              <thead><tr><th>Invoice</th><th>Date</th><th>Truck · bilty</th><th className="num">Bags</th><th className="num">GST</th><th className="num">AIT</th><th className="num">Amount</th><th>Due</th><th>Voucher</th><th>Checked</th></tr></thead>
              <tbody>
                {x.invoices.map((i: any) => (
                  <tr key={i.id} className={i.reversed ? 'muted' : ''}>
                    <td>{i.invoice_no}{i.gate_pass_no && <div className="small muted">GP {i.gate_pass_no}</div>}</td><td>{d(i.invoice_date)}</td>
                    <td>{[i.truck_no, i.bilty_no].filter(Boolean).join(' · ') || '—'}</td>
                    <td className="num">{bags(i.bags)}</td>
                    <td className="num">{toP(i.gst ?? '0') ? rs(i.gst) : '—'}</td><td className="num">{toP(i.ait ?? '0') ? rs(i.ait) : '—'}</td>
                    <td className="num">{rs(i.amount)}{i.gross && <div className="small muted">gross {rs(i.gross)}{toP(i.discount) ? ` − ${rs(i.discount, { bare: true })}` : ''}{toP(i.freight) ? ` + freight ${rs(i.freight, { bare: true })}` : ''}</div>}</td>
                    <td>{d(i.due_date)}</td>
                    <td><Link to={`/ledger/journals/${i.journal_entry_id}`}>{i.entry_no}</Link>{i.reversed && <span className="chip chip-red" style={{ marginLeft: 6 }}>Reversed</span>}</td>
                    <td>
                      {i.check_result === 'ok' ? <span className="chip chip-green" title={`${i.checked_by_name}`}>✓ {i.checked_by_name}</span>
                        : i.check_result === 'differs' ? <span className="chip chip-red" title={i.check_note}>Differs</span>
                        : !i.reversed && can('purchase.verify') && i.created_by_name !== me?.fullName ? <button className="btn btn-sm" onClick={() => setChecking({ ...i, rate: x.rate, bg_charge_per_bag: x.bg_charge_per_bag, expected: fromP(BigInt(i.bags) * (toP(x.rate) + toP(x.bg_charge_per_bag))) })}>Check</button>
                        : <span className="small muted">Not yet</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Goods received" pad={false}>
          {x.auto_received && <div className="note small" style={{ margin: 10 }}>Held at the company's plant or warehouse: the bags went into stock automatically when the order was booked.</div>}
          {!x.receipts.length ? <Empty>Nothing received yet. Distribution records it under Goods receipts, choosing this order.</Empty> : (
            <table className="t">
              <thead><tr><th>GR</th><th>Date</th><th>At</th><th>Truck</th><th className="num">Bags</th><th className="num">Short</th><th className="num">Damaged</th></tr></thead>
              <tbody>
                {x.receipts.map((g: any) => (
                  <tr key={g.id}><td>{g.gr_no}</td><td>{d(g.business_date)}</td><td>{g.branch_code}</td><td>{g.truck_no ?? '—'}</td><td className="num">{bags(g.bags)}</td><td className="num">{g.short || '—'}</td><td className="num">{g.damaged || '—'}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Sale invoices from this order" pad={false}>
          {!x.sales?.length ? <Empty>No bags from this order have been dispatched yet. Bags are taken from the oldest order at each location first.</Empty> : (
            <table className="t">
              <thead><tr><th>Invoice</th><th>Date</th><th>Party</th><th>OG</th><th>From</th><th className="num">Bags</th><th className="num">Value</th></tr></thead>
              <tbody>
                {x.sales.map((v: any) => (
                  <tr key={`${v.invoice_id}-${v.dispatch_no}`}>
                    <td>{v.invoice_id ? <Link to={`/sale-invoices/${v.invoice_id}`}>{v.invoice_no}</Link> : v.dispatch_no}</td><td>{d(v.invoice_date)}</td>
                    <td>{v.customer_name}</td><td>{v.og_no}</td><td>{v.branch_code}</td><td className="num">{bags(v.bags)}</td><td className="num">{rs(v.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Payments" pad={false}>
          {!x.payments.length ? <Empty>No payments allocated to this order.</Empty> : (
            <table className="t">
              <thead><tr><th>Voucher</th><th>Date</th><th>Mode</th><th className="num">Amount</th></tr></thead>
              <tbody>
                {x.payments.map((p: any) => (
                  <tr key={p.id} className={p.reversed ? 'muted' : ''}>
                    <td><Link to={`/vouchers/${p.voucher_id}`}>{p.entry_no}</Link>{p.reversed && <span className="chip chip-red" style={{ marginLeft: 6 }}>Reversed</span>}</td>
                    <td>{d(p.business_date)}</td><td>{MODE_LABEL[p.mode] ?? p.mode}{p.reference_no ? ` · ${p.reference_no}` : ''}</td><td className="num">{rs(p.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        {open && can('purchase.create') && (
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={() => setAsk('close')}>Close order</button>
            {x.invoiced_bags === 0 && x.received_bags === 0 && toP(x.paid) === 0n && <button className="btn btn-danger" onClick={() => setAsk('cancel')}>Cancel order</button>}
          </div>
        )}
      </div>
      {ask === 'edit' && <OrderForm order={x} onClose={() => setAsk(null)} onSaved={() => void o.reload()} />}
      {ask === 'invoice' && <InvoiceForm order={x} onClose={() => setAsk(null)} onSaved={() => void o.reload()} />}
      {checking && <CheckInvoiceDialog inv={checking} onClose={() => setChecking(null)} onSaved={() => void o.reload()} />}
      {ask === 'close' && (
        <Confirm title={`Close ${x.order_no}?`} confirmLabel="Close order"
          body={left > 0 ? `${bags(left)} bags were never invoiced. No more invoices can be recorded once it is closed; goods and payments already recorded stay.` : 'No more invoices can be recorded once it is closed.'}
          onClose={() => setAsk(null)}
          onConfirm={async () => { await api.post(`/api/purchases/orders/${x.id}/close`, {}); toast(`${x.order_no} closed`); await o.reload(); }} />
      )}
      {ask === 'cancel' && (
        <Confirm title={`Cancel ${x.order_no}?`} danger confirmLabel="Cancel order" needComment="Reason (required)"
          body="The order stays on record as cancelled."
          onClose={() => setAsk(null)}
          onConfirm={async (reason) => { await api.post(`/api/purchases/orders/${x.id}/cancel`, { reason }); toast(`${x.order_no} cancelled`); await o.reload(); }} />
      )}
    </>
  );
}

export const MODE_LABEL: Record<string, string> = {
  cash: 'Cash', cheque: 'Cheque', online: 'Online / IBFT', bg_adj: 'BG adjustment', dd: 'Demand draft', cds: 'CDS', cpr: 'CPR', dcf: 'DCF', dcf_adj: 'DCF adjustment'
};

function InvoiceForm({ order, onClose, onSaved }: { order: any; onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const left = order.bags - order.invoiced_bags;
  const [f, setF] = useState({ invoiceNo: '', invoiceDate: me!.businessDate, bags: String(left), amount: '', truckNo: '', biltyNo: '', gatePassNo: '' });
  const [detail, setDetail] = useState(false);
  const [bd, setBd] = useState({ gross: '', discount: '', gst: '', ait: '', freight: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const computed = useMemo(() => BigInt(Number(f.bags) || 0) * (toP(order.rate) + toP(order.bg_charge_per_bag)), [f.bags, order]);
  const net = toP(bd.gross || '0') - toP(bd.discount || '0') + toP(bd.gst || '0') + toP(bd.ait || '0') + toP(bd.freight || '0');
  const amount = detail ? net : f.amount ? toP(f.amount) : computed;
  const due = dueDate(f.invoiceDate, order.credit_days);
  const num = (k: keyof typeof bd, label: string, hint?: string) => (
    <Field label={label} hint={hint}><input className="input num" value={bd[k]} onChange={(e) => setBd({ ...bd, [k]: amountInput(e.target.value) })} /></Field>
  );
  return (
    <Dialog title={`Company invoice on ${order.order_no}`} onClose={onClose} wide>
      <div className="form-grid">
        <Field label="Company's invoice number"><input className="input" autoFocus value={f.invoiceNo} onChange={(e) => setF({ ...f, invoiceNo: e.target.value })} /></Field>
        <Field label="Invoice date"><input type="date" className="input" value={f.invoiceDate} max={me!.businessDate} onChange={(e) => setF({ ...f, invoiceDate: e.target.value })} /></Field>
        <Field label="Bags" hint={`${bags(left)} left to invoice`}><input className="input num" value={f.bags} onChange={(e) => setF({ ...f, bags: e.target.value.replace(/\D/g, '') })} /></Field>
        {!detail && <Field label="Amount (Rs)" hint="Leave empty to use bags × (rate + BG charges)"><input className="input num" value={f.amount} placeholder={fromP(computed)} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>}
        <Field label="Truck number"><input className="input" value={f.truckNo} onChange={(e) => setF({ ...f, truckNo: e.target.value.toUpperCase() })} /></Field>
        <Field label="Bilty number"><input className="input" value={f.biltyNo} onChange={(e) => setF({ ...f, biltyNo: e.target.value })} /></Field>
        <Field label="Company gate pass"><input className="input" value={f.gatePassNo} onChange={(e) => setF({ ...f, gatePassNo: e.target.value })} /></Field>
      </div>
      <label className="row small" style={{ margin: '10px 0' }}>
        <input type="checkbox" checked={detail} onChange={(e) => setDetail(e.target.checked)} />
        Enter the figures printed on the invoice (gross, discount, GST, AIT, freight)
      </label>
      {detail && (
        <div className="form-grid">
          {num('gross', 'Gross amount (Rs)')}
          {num('discount', 'Discount (Rs)')}
          {num('gst', 'Sales tax / GST (Rs)', 'Booked to 1450, sales tax paid on purchases')}
          {num('ait', 'Advance income tax (Rs)', 'Booked to 1460, AIT paid')}
          {num('freight', 'Company freight (Rs)')}
        </div>
      )}
      <div className="totals">
        <div><span>Posts as PV</span><strong>Dr Purchases{detail && (toP(bd.gst || '0') > 0n || toP(bd.ait || '0') > 0n) ? ', GST, AIT' : ''} · Cr {order.supplier_name}</strong></div>
        <div><span>Invoice total</span><strong>{rs(fromP(amount), { keepZero: true })}</strong></div>
        <div><span>Due date ({order.credit_days || 'no'} credit days)</span><strong>{d(due)}</strong></div>
      </div>
      {amount > 0n && amount !== computed && <div className="note note-amber small">Differs from the order terms ({rs(fromP(computed))}) by {rs(fromP(amount - computed))}.</div>}
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !f.invoiceNo.trim() || !(Number(f.bags) > 0) || Number(f.bags) > left || amount <= 0n || (detail && !bd.gross)} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post(`/api/purchases/orders/${order.id}/invoices`, {
              invoiceNo: f.invoiceNo.trim(), invoiceDate: f.invoiceDate, bags: Number(f.bags),
              amount: !detail && f.amount ? fromP(amount) : undefined,
              truckNo: f.truckNo || null, biltyNo: f.biltyNo || null, gatePassNo: f.gatePassNo || null,
              breakdown: detail ? { gross: bd.gross, discount: bd.discount || '0', gst: bd.gst || '0', ait: bd.ait || '0', freight: bd.freight || '0' } : null
            }, key.key());
            key.renew();
            toast(`${r.entryNo} posted · due ${d(r.dueDate)}`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Post invoice</button>
      </div>
    </Dialog>
  );
}

/** A second person checks a company invoice against the order (EduSoft "purchase invoice verification"). */
export function CheckInvoiceDialog({ inv, onClose, onSaved }: { inv: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const [result, setResult] = useState<'ok' | 'differs'>('ok');
  const [rateFound, setRate] = useState('');
  const [note, setNote] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`Check invoice ${inv.invoice_no}`} onClose={onClose}>
      <p className="small muted">Compare the company's invoice with the order: bags, rate, BG charges, taxes and freight. If it is wrong, mark it and say what differs; accounts then reverses the PV and enters it again.</p>
      <div className="totals">
        <div><span>Bags</span><strong>{bags(inv.bags)}</strong></div>
        {inv.rate && <div><span>Order rate + BG charges</span><strong>{rs(fromP(toP(inv.rate) + toP(inv.bg_charge_per_bag ?? '0')), { keepZero: true })} per bag</strong></div>}
        {inv.expected && <div><span>Expected from the order</span><strong>{rs(inv.expected, { keepZero: true })}</strong></div>}
        <div><span>Invoice total</span><strong>{rs(inv.amount, { keepZero: true })}</strong></div>
      </div>
      <Seg value={result} options={[['ok', 'Matches the order'], ['differs', 'Differs']]} onChange={setResult} />
      {result === 'differs' && (
        <div className="form-grid" style={{ marginTop: 10 }}>
          <Field label="Rate on the invoice (per bag)"><input className="input num" value={rateFound} onChange={(e) => setRate(amountInput(e.target.value))} /></Field>
          <Field label="What differs"><input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        </div>
      )}
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || (result === 'differs' && note.trim().length < 3)} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await api.post(`/api/purchases/invoices/${inv.id}/check`, { result, rateFound: rateFound || null, note: note || null }, key.key());
            key.renew();
            toast(result === 'ok' ? `${inv.invoice_no} checked` : `${inv.invoice_no} marked as differing`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Save check</button>
      </div>
    </Dialog>
  );
}

/** Company invoices waiting for the second-person check. */
export function InvoicesToCheck() {
  const { me, can } = useSession();
  const list = useApi(() => api.get('/api/purchases/invoices/to-check'), []);
  const [checking, setChecking] = useState<any>(null);
  return (
    <>
      <PageHead kicker="Purchases" title="Invoice checking" sub="Each company invoice is checked against its order by someone other than the person who entered it." />
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>Every invoice has been checked.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Invoice</th><th>Date</th><th>Company</th><th>Order</th><th>Product</th><th className="num">Bags</th><th className="num">Expected</th><th className="num">Invoice</th><th>Entered by</th><th></th></tr></thead>
              <tbody>
                {list.data.map((i: any) => {
                  const diff = toP(i.amount) - toP(i.expected);
                  return (
                    <tr key={i.id}>
                      <td>{i.invoice_no}<div className="small muted">{i.entry_no}</div></td>
                      <td>{d(i.invoice_date)}</td><td>{i.supplier_name}</td>
                      <td><Link to={`/purchases/orders/${i.company_order_id}`}>{i.order_no}</Link>{i.company_order_no && <div className="small muted">CO {i.company_order_no}</div>}</td>
                      <td>{i.product_name}</td><td className="num">{bags(i.bags)}</td>
                      <td className="num">{rs(i.expected)}</td>
                      <td className="num">{rs(i.amount)}{diff !== 0n && <div className={`small ${diff > 0n ? 'red' : ''}`}>{diff > 0n ? '+' : ''}{rs(fromP(diff))}</div>}</td>
                      <td>{i.created_by_name}</td>
                      <td>
                        {i.check_result === 'differs' ? <span className="chip chip-red" title={i.check_note}>Differs: {i.check_note}</span>
                          : can('purchase.verify') && i.created_by !== me!.id ? <button className="btn btn-sm" onClick={() => setChecking(i)}>Check</button>
                          : <span className="small muted">Waiting</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {checking && <CheckInvoiceDialog inv={checking} onClose={() => setChecking(null)} onSaved={() => void list.reload()} />}
    </>
  );
}

// ---------------- Dealer codes ----------------
export function DealerCodes() {
  const { can } = useSession();
  const list = useApi(() => api.get('/api/purchases/dealer-codes'), []);
  const [edit, setEdit] = useState<any>(null);
  return (
    <>
      <PageHead kicker="Purchases" title="Dealer codes" sub="AKB's account code with each company for a district (EduSoft “agencies”). Every company order is booked under one.">
        {can('purchase.create', 'masters.write') && <button className="btn btn-primary" onClick={() => setEdit({})}>Add dealer code</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data.length ? <Empty>No dealer codes yet.</Empty> : (
          <table className="t">
            <thead><tr><th>Company</th><th>Agency</th><th>Code</th><th>Title</th><th>District</th><th className="num">Orders</th><th>Status</th><th /></tr></thead>
            <tbody>
              {list.data.map((c: any) => (
                <tr key={c.id} className={c.active ? '' : 'muted'}>
                  <td>{c.supplier_name}</td><td>{c.firm_code}</td><td>{c.code}</td><td>{c.title}</td><td>{c.district ?? '—'}</td><td className="num">{c.orders}</td>
                  <td>{c.active ? 'Active' : 'Inactive'}</td>
                  <td>{can('purchase.create', 'masters.write') && <button className="btn btn-sm" onClick={() => setEdit(c)}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {edit && <DealerCodeForm c={edit} onClose={() => setEdit(null)} onSaved={list.reload} />}
    </>
  );
}

function DealerCodeForm({ c, onClose, onSaved }: { c: any; onClose: () => void; onSaved: () => void }) {
  const key = useSubmitKey();
  const suppliers = useApi(() => api.get('/api/parties?kind=supplier&active=true'), []);
  const firms = useApi(() => api.get('/api/firms'), []);
  const [f, setF] = useState({ firmId: c.firm_id ? String(c.firm_id) : '', supplierId: c.supplier_id ? String(c.supplier_id) : '', code: c.code ?? '', title: c.title ?? '', district: c.district ?? '', active: c.active ?? true });
  const [err, setErr] = useState<unknown>(null);
  const used = Number(c.orders) > 0;
  const supplierName = (suppliers.data ?? []).find((s: any) => String(s.id) === f.supplierId)?.name_en ?? '';
  return (
    <Dialog title={c.id ? `Edit ${c.title}` : 'Add dealer code'} onClose={onClose}>
      <div className="form-grid">
        <Field label="Agency holding the code">
          <select className="input" value={f.firmId} disabled={used} onChange={(e) => setF({ ...f, firmId: e.target.value })}>
            <option value="">Choose…</option>
            {(firms.data ?? []).filter((x: any) => x.active || String(x.id) === f.firmId).map((x: any) => <option key={x.id} value={x.id}>{x.code} · {x.name}</option>)}
          </select>
        </Field>
        <Field label="Company">
          <select className="input" value={f.supplierId} disabled={used} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>
            <option value="">Choose…</option>
            {(suppliers.data ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.name_en}</option>)}
          </select>
        </Field>
        <Field label="Code given by the company" hint={used ? 'Has orders, so it cannot change' : undefined}><input className="input" value={f.code} disabled={used} onChange={(e) => setF({ ...f, code: e.target.value })} /></Field>
        <Field label="District"><input className="input" value={f.district} onChange={(e) => setF({ ...f, district: e.target.value })} /></Field>
        <Field label="Title" hint="As the team calls it, e.g. FFC SWL CC# 2130004749">
          <input className="input" value={f.title} placeholder={supplierName && f.code ? `${supplierName.split(' ')[0]} ${f.district ? f.district.slice(0, 3).toUpperCase() + ' ' : ''}${f.code}` : ''} onChange={(e) => setF({ ...f, title: e.target.value })} />
        </Field>
        <Field label="Status"><select className="input" value={f.active ? 'y' : 'n'} onChange={(e) => setF({ ...f, active: e.target.value === 'y' })}><option value="y">Active</option><option value="n">Inactive</option></select></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!f.firmId || !f.supplierId || !f.code.trim()} onClick={async () => {
          try {
            const title = f.title.trim() || `${supplierName.split(' ')[0]} ${f.district ? f.district.slice(0, 3).toUpperCase() + ' ' : ''}${f.code.trim()}`;
            const body = { firmId: f.firmId ? Number(f.firmId) : null, supplierId: Number(f.supplierId), code: f.code.trim(), title, district: f.district.trim() || null, active: f.active };
            if (c.id) await api.put(`/api/purchases/dealer-codes/${c.id}`, body); else await api.post('/api/purchases/dealer-codes', body, key.key());
            key.renew();
            onSaved();
            onClose();
          } catch (e) { setErr(e); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

// ---------------- Company ledgers ----------------
// What AKB has with each company: dealer codes per agency, securities, open orders, what is owed and when.
export function Companies() {
  const nav = useNavigate();
  const [firm, setFirm] = useState('');
  const firms = useApi(() => api.get('/api/firms'), []);
  const list = useApi(() => api.get(`/api/purchases/companies${qs({ firmId: firm })}`), [firm]);
  const rows: any[] = list.data ?? [];
  const sum = (k: string) => fromP(rows.reduce((s, r) => s + toP(String(r[k] ?? '0')), 0n));
  return (
    <>
      <PageHead kicker="Purchases" title="Company ledgers" sub="Everything AKB has with each company, per agency: dealer codes, securities, open orders, what is owed and when it is due.">
        <select className="input" style={{ width: 'auto' }} value={firm} onChange={(e) => setFirm(e.target.value)} aria-label="Agency">
          <option value="">All agencies</option>
          {(firms.data ?? []).map((f: any) => <option key={f.id} value={f.id}>{f.code} · {f.name}</option>)}
        </select>
      </PageHead>
      {list.data && (
        <div className="grid4" style={{ marginBottom: 16 }}>
          <Kpi label="Owed to companies" value={rsShort(sum('balance'))} />
          <Kpi label="Overdue" value={rsShort(sum('overdue'))} warn={toP(sum('overdue')) > 0n} />
          <Kpi label="Pending orders (not invoiced)" value={rsShort(sum('pending'))} sub="nothing to pay yet" />
          <Kpi label="Securities given" value={rsShort(sum('securities'))} sub={`available ${rsShort(sum('available'))}`} />
        </div>
      )}
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !rows.length ? <Empty>No companies yet.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Company</th><th>Agencies</th><th className="num">Owed</th><th className="num">Overdue</th><th>Next due</th><th className="num">Pending orders</th><th className="num">Securities</th><th className="num">Available</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.supplier_id} style={{ cursor: 'pointer' }} onClick={() => nav(`/purchases/companies/${r.supplier_id}${firm ? `?firm=${firm}` : ''}`)}>
                    <td><Link to={`/purchases/companies/${r.supplier_id}`} onClick={(e) => e.stopPropagation()}>{r.name_en}</Link> <span className="small muted">{r.code}</span>
                      {r.codes_over_security > 0 && <div className="small" style={{ color: 'var(--red-tx)' }}>{r.codes_over_security} dealer code{r.codes_over_security > 1 ? 's' : ''} over security</div>}</td>
                    <td className="small">{r.firms ?? '—'}<div className="muted">{r.dealer_codes} codes</div></td>
                    <td className="num">{toP(r.balance) < 0n ? <span className="muted">advance {rs(fromP(-toP(r.balance)))}</span> : rs(r.balance, { keepZero: true })}</td>
                    <td className="num" style={toP(r.overdue) > 0n ? { color: 'var(--red-tx)', fontWeight: 600 } : undefined}>{toP(r.overdue) > 0n ? rs(r.overdue) : '—'}</td>
                    <td>{r.next_due ? d(r.next_due) : '—'}</td>
                    <td className="num">{toP(r.pending) > 0n ? rs(r.pending) : '—'}<div className="small muted">{r.open_orders} open</div></td>
                    <td className="num">{toP(r.securities) > 0n ? rs(r.securities) : '—'}<div className="small muted">{r.security_count || ''}</div></td>
                    <td className="num">{toP(r.securities) > 0n ? rs(r.available, { keepZero: true }) : '—'}</td>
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

export function CompanyLedger() {
  const { id } = useParams();
  const { can } = useSession();
  const firms = useApi(() => api.get('/api/firms'), []);
  const [firm, setFirm] = useState(() => new URLSearchParams(window.location.search).get('firm') ?? '');
  const [tab, setTab] = useState<'overview' | 'ledger'>('overview');
  const c = useApi(() => api.get(`/api/purchases/companies/${id}${qs({ firmId: firm })}`), [id, firm]);
  if (c.loading && !c.data) return <Loading />;
  if (c.error) return <ErrorBox error={c.error} onRetry={c.reload} />;
  const x = c.data;
  const owed = toP(x.balance);
  const overdue = x.orders.filter((o: any) => toP(o.payable) > 0n && o.due_date && o.due_date < x.asOf).reduce((s: bigint, o: any) => s + toP(o.payable), 0n);
  const sec = x.securities.reduce((s: bigint, r: any) => s + toP(r.amount), 0n);
  const avail = x.securities.reduce((s: bigint, r: any) => s + toP(r.available), 0n);
  return (
    <>
      <PageHead kicker="Company ledger" title={x.company.name_en} sub={<>{x.company.code}{x.company.city ? ` · ${x.company.city}` : ''}{x.company.tax_no ? ` · NTN ${x.company.tax_no}` : ''} · <Link to="/purchases/companies">All companies</Link></>}>
        <select className="input" style={{ width: 'auto' }} value={firm} onChange={(e) => setFirm(e.target.value)} aria-label="Agency">
          <option value="">All agencies</option>
          {(firms.data ?? []).map((f: any) => <option key={f.id} value={f.id}>{f.code} · {f.name}</option>)}
        </select>
        <Seg value={tab} options={[['overview', 'Overview'], ['ledger', 'Ledger']]} onChange={setTab} />
        {can('voucher.create') && <Link className="btn" to={`/vouchers/new?kind=payment&party=${x.company.id}`}>Record payment</Link>}
        {can('purchase.create') && <Link className="btn" to={`/purchases/returns?supplier=${x.company.id}`}>Return goods</Link>}
      </PageHead>
      <AtlBar company={x.company} onSaved={c.reload} />
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label={owed < 0n ? 'Advance with the company' : 'Owed to the company'} value={rsShort(fromP(owed < 0n ? -owed : owed))} />
        <Kpi label="Overdue" value={rsShort(fromP(overdue))} warn={overdue > 0n} sub="late payment brings markup and fines" />
        <Kpi label="Securities given" value={rsShort(fromP(sec))} sub={`${x.securities.length} active`} />
        <Kpi label="Available on securities" value={rsShort(fromP(avail))} warn={avail < 0n} />
      </div>
      {tab === 'overview' ? (
        <div className="stack">
          <Panel title="Dealer codes" pad={false}>
            {!x.dealerCodes.length ? <Empty>No dealer codes.</Empty> : (
              <table className="t">
                <thead><tr><th>Dealer code</th><th>Agency</th><th className="num">Securities</th><th className="num">Owed (claims)</th><th className="num">Pending orders</th><th className="num">Cushion</th></tr></thead>
                <tbody>
                  {x.dealerCodes.map((dc: any) => {
                    const bad = toP(dc.cushion) < 0n && toP(dc.payable) > 0n;
                    return (
                      <tr key={dc.dealer_code_id} className={dc.active ? '' : 'muted'}>
                        <td>{dc.dealer_code}<div className="small muted">{dc.dealer_title}{dc.district ? ` · ${dc.district}` : ''}</div></td>
                        <td>{dc.firm_code}</td>
                        <td className="num">{toP(dc.securities) ? rs(dc.securities) : '—'}{toP(dc.free_securities) > 0n && <div className="small muted">free {rs(dc.free_securities)}</div>}</td>
                        <td className="num">{toP(dc.payable) > 0n ? rs(dc.payable) : '—'}</td>
                        <td className="num">{toP(dc.pending) > 0n ? rs(dc.pending) : '—'}</td>
                        <td className="num" style={bad ? { color: 'var(--red-tx)', fontWeight: 600 } : undefined}>{rs(dc.cushion, { keepZero: true })}{bad && <div className="small">over its security</div>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Panel>
          {x.returns?.length > 0 && (
            <Panel title="Goods returned to the company" pad={false}>
              <table className="t">
                <thead><tr><th>Return</th><th>Date</th><th>Product</th><th>From</th><th className="num">Bags</th><th className="num">Amount</th><th>Reason</th></tr></thead>
                <tbody>{x.returns.map((r: any) => (
                  <tr key={r.id}><td>{r.return_no}<div className="small muted">{r.entry_no}{r.order_no ? ` · ${r.order_no}` : ''}</div></td><td>{d(r.business_date)}</td><td>{r.product_name}</td><td>{r.branch_code}</td>
                    <td className="num">{r.bags}</td><td className="num">{rs(r.amount)}</td><td className="small">{r.reason}</td></tr>
                ))}</tbody>
              </table>
            </Panel>
          )}
          <Panel title="Securities with this company" pad={false}>
            {!x.securities.length ? <Empty>No active securities.</Empty> : (
              <table className="t">
                <thead><tr><th>Security</th><th>Agency</th><th>Dealer code</th><th className="num">Amount</th><th className="num">Used</th><th className="num">Available</th><th>Expiry</th></tr></thead>
                <tbody>
                  {x.securities.map((s: any) => (
                    <tr key={s.id}>
                      <td>{can('finance.read') ? <Link to={`/finance/securities/${s.id}`}>{s.kind === 'bg' ? 'BG' : s.kind === 'security_cheque' ? 'Cheque' : s.kind.toUpperCase()} {s.bank_ref_no ?? `#${s.id}`}</Link> : `${s.kind === 'bg' ? 'BG' : s.kind} ${s.bank_ref_no ?? ''}`}
                        <div className="small muted">{[s.bank_code, s.company_ref_no && `sys ${s.company_ref_no}`, s.credit_days && `${s.credit_days} days`].filter(Boolean).join(' · ')}</div></td>
                      <td>{s.firm_code}</td><td>{s.dealer_code ?? '—'}</td>
                      <td className="num">{rs(s.amount)}</td><td className="num">{toP(s.used) ? rs(s.used) : '—'}</td>
                      <td className="num" style={toP(s.available) < 0n ? { color: 'var(--red-tx)' } : undefined}>{rs(s.available, { keepZero: true })}</td>
                      <td>{s.expiry_date ? <span style={s.days_to_expiry <= 30 ? { color: 'var(--red-tx)', fontWeight: 600 } : s.days_to_expiry <= 60 ? { color: 'var(--amber-tx)' } : undefined}>{d(s.expiry_date)}<div className="small">{s.days_to_expiry} days</div></span> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
          <Panel title="Open orders and unpaid invoices" pad={false}>
            {!x.orders.length ? <Empty>Nothing open.</Empty> : (
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Order</th><th>Agency · code</th><th>Product</th><th>Status</th><th className="num">Value</th><th className="num">Payable</th><th>Due</th></tr></thead>
                  <tbody>
                    {x.orders.map((o: any) => {
                      const late = toP(o.payable) > 0n && o.due_date && o.due_date < x.asOf;
                      return (
                        <tr key={o.id}>
                          <td><Link to={`/purchases/orders/${o.id}`}>{o.order_no}</Link>{o.company_order_no && <div className="small muted">CO {o.company_order_no}</div>}</td>
                          <td className="small">{o.firm_code} · {o.dealer_code}</td>
                          <td>{o.product_name}<div className="small muted">{bags(o.bags)} bags</div></td>
                          <td>{Number(o.invoiced_bags) > 0 ? 'Invoiced' : 'Pending'}{o.status !== 'open' && <span className="muted small"> · {o.status}</span>}</td>
                          <td className="num">{rs(o.order_value)}</td>
                          <td className="num">{toP(o.payable) > 0n ? rs(o.payable) : toP(o.payable) < 0n ? <span className="muted">advance {rs(fromP(-toP(o.payable)))}</span> : '—'}</td>
                          <td style={late ? { color: 'var(--red-tx)', fontWeight: 600 } : undefined}>{o.due_date ? d(o.due_date) : '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
          <Panel title="Recent payments" pad={false}>
            {!x.payments.length ? <Empty>No payments.</Empty> : (
              <table className="t">
                <thead><tr><th>Voucher</th><th>Date</th><th>Agency</th><th>Mode</th><th>From</th><th className="num">Amount</th><th className="num">Allocated to orders</th></tr></thead>
                <tbody>
                  {x.payments.map((p: any) => (
                    <tr key={p.id} className={p.reversed ? 'muted' : ''}>
                      <td><Link to={`/vouchers/${p.id}`}>{p.entry_no}</Link></td><td>{d(p.business_date)}</td><td>{p.firm_code}</td>
                      <td>{MODE_LABEL[p.mode] ?? p.mode}{p.reference_no ? ` · ${p.reference_no}` : ''}</td><td className="small">{p.money_account_name}</td>
                      <td className="num">{rs(p.amount)}</td><td className="num">{toP(p.allocated) ? rs(p.allocated) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </div>
      ) : (
        <Panel title="Ledger" pad={false}>
          {!x.ledger.length ? <Empty>No entries.</Empty> : (
            <div className="table-wrap">
              <table className="t">
                <thead><tr><th>Date</th><th>Entry</th><th>Agency</th><th>Narration</th><th className="num">Paid / debit</th><th className="num">Billed / credit</th><th className="num">Owed</th></tr></thead>
                <tbody>
                  {x.ledger.map((l: any, i: number) => (
                    <tr key={i}>
                      <td>{d(l.business_date)}</td><td><Link to={`/ledger/journals/${l.entry_id}`}>{l.entry_no}</Link></td><td>{l.firm_code}</td>
                      <td className="small">{l.narration}{l.memo && <div className="muted">{l.memo}</div>}</td>
                      <td className="num">{toP(l.debit) ? rs(l.debit) : ''}</td><td className="num">{toP(l.credit) ? rs(l.credit) : ''}</td>
                      <td className="num">{rs(l.balance, { keepZero: true })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}
    </>
  );
}

/** The company's status on FBR's Active Taxpayers List: decides the withholding tax rate on payments to it. */
function AtlBar({ company, onSaved }: { company: any; onSaved: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const status = company.atl_status as string | null;
  const set = async (v: 'active' | 'inactive') => {
    setBusy(true);
    try { await api.put(`/api/purchases/companies/${company.id}/atl`, { status: v }); toast('ATL status saved'); onSaved(); } finally { setBusy(false); }
  };
  return (
    <div className={`note ${status === 'active' ? 'note-green' : status === 'inactive' ? 'note-red' : 'note-amber'}`} style={{ marginBottom: 12, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
      <span>
        FBR Active Taxpayers List: <strong>{status === 'active' ? 'on the list (filer)' : status === 'inactive' ? 'not on the list (non-filer rate)' : 'not checked'}</strong>
        {company.atl_checked_on ? ` · checked ${d(company.atl_checked_on)}` : ''}
      </span>
      {(can('purchase.create') || can('finance.manage')) && (
        <span className="row" style={{ gap: 6 }}>
          <button className="btn btn-sm" disabled={busy} onClick={() => set('active')}>On the list</button>
          <button className="btn btn-sm" disabled={busy} onClick={() => set('inactive')}>Not on the list</button>
        </span>
      )}
    </div>
  );
}
