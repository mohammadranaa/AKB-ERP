import { useState } from 'react';
import { api, qs } from '../lib/api';
import { bags, d, dt, rs, tons } from '../lib/format';
import { amountInput, fromP, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Dialog, Empty, ErrorBox, Field, FormError, Loading, PageHead, Panel, Seg, useApi, useSubmitKey, useToast } from '../components/ui';
import { KIND_LABEL, NewLocationDialog } from '../components/masters';

const GROUPS: [string, string][] = [['godown', 'AKB stores'], ['company_site', 'At company warehouse / plant (maal)'], ['amanat', 'At customer warehouses (amanat)']];
/** Stock locations that hold a count: AKB stores, company warehouses/plants and customer warehouses. */
export const STOCK_KINDS = ['godown', 'company_site', 'amanat'];

type Measure = 'available' | 'on_hand' | 'committed' | 'unpurchased';

export function Stock() {
  const { data, error, loading, reload } = useApi(() => api.get('/api/stock/matrix'), []);
  const [m, setM] = useState<Measure>('available');
  const [cell, setCell] = useState<{ product: any; branch: any } | null>(null);
  const [add, setAdd] = useState<null | 'company_site' | 'amanat'>(null);
  const { can } = useSession();
  const toast = useToast();
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const groups = GROUPS.map(([k, label]) => ({ k, label, branches: data.branches.filter((b: any) => (k === 'godown' ? !['company_site', 'amanat'].includes(b.kind) : b.kind === k)) })).filter((g) => g.branches.length);
  const cols = groups.flatMap((g) => g.branches);
  const get = (p: number, b: number) => data.cells.find((c: any) => c.product_id === p && c.branch_id === b);
  const sum = (k: Measure) => data.cells.reduce((s: number, c: any) => s + Number(c[k]), 0);
  return (
    <>
      <PageHead kicker="Distribution" title="Branch stock" sub="AKB stores, stock held at company warehouses and plants, and stock kept at customer warehouses (amanat). Every figure is calculated from receipts, dispatches, transfers and approved adjustments. Click a figure to see its history.">
        {can('locations.manage', 'masters.write') && (
          <>
            <button className="btn" onClick={() => setAdd('company_site')}>Add company warehouse</button>
            <button className="btn" onClick={() => setAdd('amanat')}>Add amanat warehouse</button>
          </>
        )}
      </PageHead>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <div className="kpi"><div className="label">On hand</div><div className="value">{bags(sum('on_hand'))} bags</div><div className="sub">{tons(sum('on_hand'))}</div></div>
        <div className="kpi"><div className="label">Committed to OGs</div><div className="value">{bags(sum('committed'))} bags</div><div className="sub">approved, not yet dispatched</div></div>
        <div className="kpi"><div className="label">Available</div><div className="value">{bags(sum('available'))} bags</div><div className="sub">on hand minus committed</div></div>
        <div className="kpi"><div className="label">Unpurchased</div><div className="value" style={sum('unpurchased') ? { color: 'var(--amber-tx)' } : undefined}>{bags(sum('unpurchased'))} bags</div><div className="sub">sold ahead of stock</div></div>
      </div>
      <div style={{ marginBottom: 10 }}>
        <Seg value={m} options={[['available', 'Available'], ['on_hand', 'On hand'], ['committed', 'Committed'], ['unpurchased', 'Unpurchased']]} onChange={setM} />
      </div>
      <Panel pad={false}>
        <div className="table-wrap">
          <table className="t keep">
            <thead>
              <tr><th />{groups.map((g) => <th key={g.k} colSpan={g.branches.length} className="num" style={{ borderLeft: '1px solid var(--divider)' }}>{g.label}</th>)}<th /></tr>
              <tr><th>Product</th>{cols.map((b: any) => <th key={b.id} className="num" title={`${b.name_en}${b.party_name ? ` · ${b.party_name}` : ''}`}>{b.code}</th>)}<th className="num">Total</th></tr>
            </thead>
            <tbody>
              {data.products.map((p: any) => {
                const total = cols.reduce((s: number, b: any) => s + Number(get(p.id, b.id)?.[m] ?? 0), 0);
                return (
                  <tr key={p.id}>
                    <td>{p.name_en} <span className="muted small">· {p.manufacturer}</span></td>
                    {cols.map((b: any) => {
                      const c = get(p.id, b.id);
                      const v = Number(c?.[m] ?? 0);
                      const short = Number(c?.available ?? 0) < 0;
                      return (
                        <td key={b.id} className={`num${short && m === 'available' ? ' short' : ''}`}>
                          <button className="cell-btn" onClick={() => setCell({ product: p, branch: b })} title={`On hand ${bags(c?.on_hand)} · committed ${bags(c?.committed)}`}>
                            {v === 0 ? <span className="muted">—</span> : bags(v)}
                          </button>
                        </td>
                      );
                    })}
                    <td className="num"><strong>{bags(total)}</strong></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      {groups.length > 1 && (
        <div className="small muted" style={{ marginTop: 8 }}>
          {cols.filter((b: any) => b.kind !== 'godown').map((b: any) => `${b.code}: ${b.name_en}`).join(' · ')}
        </div>
      )}
      {add && (
        <NewLocationDialog kind={add} onClose={() => setAdd(null)} onCreated={(l) => { setAdd(null); toast(`${l.code} · ${l.name} added`); void reload(); }} />
      )}
      {cell && <Movements product={cell.product} branch={cell.branch} onClose={() => { setCell(null); void reload(); }} />}
    </>
  );
}

function Movements({ product, branch, onClose }: { product: any; branch: any; onClose: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const { data, error, loading } = useApi(() => api.get(`/api/stock/movements${qs({ productId: product.id, branchId: branch.id })}`), []);
  const [adj, setAdj] = useState(false);
  const [bagsAdj, setBagsAdj] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<unknown>(null);
  return (
    <Dialog title={`${product.name_en} · ${branch.code}`} onClose={onClose} wide>
      {loading ? <Loading /> : error ? <ErrorBox error={error} /> : !data.length ? <Empty>No movements yet.</Empty> : (
        <div className="table-wrap" style={{ maxHeight: 420 }}>
          <table className="t">
            <thead><tr><th>Date</th><th>Type</th><th>Reference</th><th className="num">In</th><th className="num">Out</th><th className="num">Balance</th><th>By</th></tr></thead>
            <tbody>
              {data.map((x: any) => (
                <tr key={x.id}>
                  <td>{d(x.business_date)}<div className="small muted">{dt(x.created_at)}</div></td>
                  <td>{x.kind.replace('_', ' ')}</td>
                  <td>{x.ref_id}{x.note && <div className="small muted">{x.note}</div>}</td>
                  <td className="num">{x.bags > 0 ? bags(x.bags) : ''}</td>
                  <td className="num">{x.bags < 0 ? bags(-x.bags) : ''}</td>
                  <td className="num"><strong>{bags(x.running)}</strong></td>
                  <td className="small">{x.created_by_name}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {can('stock.adjust.request') && (adj ? (
        <div className="stack">
          <div className="form-grid">
            <Field label="Bags (+ to add, − to remove)"><input className="input num" value={bagsAdj} onChange={(e) => setBagsAdj(e.target.value.replace(/[^\d-]/g, ''))} /></Field>
            <Field label="Reason"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. 5 torn bags found at count" /></Field>
          </div>
          <FormError error={err} />
          <div className="dialog-actions">
            <button className="btn" onClick={() => setAdj(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={!Number(bagsAdj) || reason.trim().length < 5} onClick={async () => {
              try {
                const r = await api.post('/api/stock/adjustments', { branchId: branch.id, productId: product.id, bags: Number(bagsAdj), reason });
                toast(`${r.adjNo} sent for approval`);
                setAdj(false);
              } catch (e) { setErr(e); }
            }}>Request adjustment</button>
          </div>
        </div>
      ) : (
        <div className="dialog-actions"><button className="btn" onClick={() => setAdj(true)}>Request a stock adjustment</button><button className="btn btn-primary" onClick={onClose}>Close</button></div>
      ))}
    </Dialog>
  );
}

// ---------------- Goods receipts ----------------
export function GoodsReceipts() {
  const { can } = useSession();
  const list = useApi(() => api.get('/api/stock/goods-receipts'), []);
  const [open, setOpen] = useState(false);
  const [recover, setRecover] = useState<any>(null);
  return (
    <>
      <PageHead kicker="Distribution" title="Goods receipts" sub="Bags received from a company order into an AKB store, or recorded as held at the company warehouse / plant or at a customer warehouse (amanat).">
        {can('stock.receive') && <button className="btn btn-primary" onClick={() => setOpen(true)}>Receive goods</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data.length ? <Empty>No goods received yet.</Empty> : (
          <table className="t">
            <thead><tr><th>GR</th><th>Date</th><th>Branch</th><th>Supplier</th><th>Company order</th><th>Truck</th><th className="num">Bags</th><th className="num">Short</th><th>By</th><th /></tr></thead>
            <tbody>{list.data.map((g: any) => {
              const short = Number(g.bags_short ?? 0);
              const recovered = Number(g.bags_recovered ?? 0);
              return (
                <tr key={g.id}><td>{g.gr_no}</td><td>{d(g.business_date)}</td><td>{g.branch_code}</td><td>{g.supplier_name ?? '—'}</td><td>{g.company_order_ref ?? '—'}</td><td>{g.truck_no ?? '—'}</td><td className="num">{bags(g.bags)}</td>
                  <td className="num">{short ? <>{short}{recovered ? <div className="small muted">{recovered} recovered · {rs(g.amount_recovered)}</div> : null}</> : '—'}</td>
                  <td className="small">{g.created_by_name}</td>
                  <td>{short > recovered && can('voucher.create') && <button className="btn btn-sm" onClick={() => setRecover(g)}>Recover from transporter</button>}</td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
      </Panel>
      {open && <ReceiveForm onClose={() => setOpen(false)} onDone={list.reload} />}
      {recover && <ShortRecoveryForm gr={recover} onClose={() => setRecover(null)} onDone={list.reload} />}
    </>
  );
}

function ShortRecoveryForm({ gr, onClose, onDone }: { gr: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const left = Number(gr.bags_short) - Number(gr.bags_recovered);
  const money = useApi(() => api.get('/api/money-accounts'), []);
  const transporters = useApi(() => api.get('/api/parties?kind=transporter'), []);
  const [f, setF] = useState({ bags: String(left), amount: '', moneyAccountId: '', transporterId: '', transporterName: '', note: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`Short bags on ${gr.gr_no}`} onClose={onClose}>
      <div className="small muted" style={{ marginBottom: 8 }}>{left} short bag{left === 1 ? '' : 's'} not yet recovered. The money received is booked as a short-bag recovery.</div>
      <div className="form-grid">
        <Field label="Bags recovered"><input className="input num" value={f.bags} onChange={(e) => setF({ ...f, bags: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Amount received (Rs)"><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>
        <Field label="Received into">
          <select className="input" value={f.moneyAccountId} onChange={(e) => setF({ ...f, moneyAccountId: e.target.value })}>
            <option value="">Choose…</option>
            {(money.data ?? []).map((a: any) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
          </select>
        </Field>
        <Field label="Transporter">
          <select className="input" value={f.transporterId} onChange={(e) => setF({ ...f, transporterId: e.target.value })}>
            <option value="">Not in the list (type below)</option>
            {(transporters.data ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.name_en}</option>)}
          </select>
        </Field>
        {!f.transporterId && <Field label="Transporter name"><input className="input" value={f.transporterName} onChange={(e) => setF({ ...f, transporterName: e.target.value })} /></Field>}
        <Field label="Note (optional)"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !Number(f.bags) || toP(f.amount) <= 0n || !f.moneyAccountId || (!f.transporterId && !f.transporterName.trim())} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post(`/api/stock/goods-receipts/${gr.id}/short-recoveries`, {
              bags: Number(f.bags), amount: fromP(toP(f.amount)), moneyAccountId: Number(f.moneyAccountId),
              transporterId: f.transporterId ? Number(f.transporterId) : null, transporterName: f.transporterId ? null : f.transporterName.trim(), note: f.note.trim() || null
            }, key.key());
            toast(`${r.recoveryNo} posted (${r.entryNo})`);
            onDone();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Record recovery</button>
      </div>
    </Dialog>
  );
}

function ReceiveForm({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const branches = useApi(() => api.get('/api/branches'), []);
  const products = useApi(() => api.get('/api/products'), []);
  const suppliers = useApi(() => api.get('/api/parties?kind=supplier'), []);
  const { can } = useSession();
  const orders = useApi(() => (can('stock.receive') ? api.get('/api/purchases/open-for-receipt') : Promise.resolve([])), []);
  const [orderId, setOrderId] = useState('');
  const order = (orders.data ?? []).find((o: any) => String(o.id) === orderId);
  const [branchId, setBranch] = useState<number | ''>('');
  const [supplierId, setSupplier] = useState<number | ''>('');
  const [co, setCo] = useState('');
  const [truck, setTruck] = useState('');
  const [lines, setLines] = useState([{ productId: '' as number | '', bagsReceived: '', bagsShort: '0', bagsDamaged: '0' }]);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="Receive goods" onClose={onClose} wide>
      <Field label="Against company order" hint="Choose the order the bags came on; the company and product are then taken from it">
        <select className="input" value={orderId} onChange={(e) => {
          const o = (orders.data ?? []).find((x: any) => String(x.id) === e.target.value);
          setOrderId(e.target.value);
          if (o) {
            setSupplier(o.supplier_id);
            setBranch(o.location_id);
            setLines([{ productId: o.product_id, bagsReceived: String(o.bags_left), bagsShort: '0', bagsDamaged: '0' }]);
          }
        }}>
          <option value="">No order / not listed</option>
          {(orders.data ?? []).map((o: any) => (
            <option key={o.id} value={o.id}>{o.order_no}{o.company_order_no ? ` · CO ${o.company_order_no}` : ''} · {o.supplier_name} · {o.product_name} · {bags(o.bags_left)} bags to come</option>
          ))}
        </select>
      </Field>
      <div className="form-grid">
        <Field label="Received at"><select className="input" value={branchId} onChange={(e) => setBranch(e.target.value ? Number(e.target.value) : '')}><option value="">Choose…</option>{(branches.data ?? []).filter((b: any) => b.active && STOCK_KINDS.includes(b.kind)).map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name_en} ({KIND_LABEL[b.kind]})</option>)}</select></Field>
        <Field label="Supplier"><select className="input" value={supplierId} disabled={!!order} onChange={(e) => setSupplier(e.target.value ? Number(e.target.value) : '')}><option value="">—</option>{(suppliers.data ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.name_en}</option>)}</select></Field>
        {!order && <Field label="Company order (CO) number"><input className="input" value={co} onChange={(e) => setCo(e.target.value)} /></Field>}
        <Field label="Truck"><input className="input" value={truck} onChange={(e) => setTruck(e.target.value.toUpperCase())} /></Field>
      </div>
      <table className="t">
        <thead><tr><th>Product</th><th className="num">Bags received</th><th className="num">Short</th><th className="num">Damaged</th><th /></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td><select className="input" value={l.productId} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, productId: e.target.value ? Number(e.target.value) : '' } : x))}><option value="">Choose…</option>{(products.data ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.name_en}</option>)}</select></td>
              {(['bagsReceived', 'bagsShort', 'bagsDamaged'] as const).map((k) => (
                <td key={k}><input className="input num" style={{ width: 100 }} value={l[k]} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, [k]: e.target.value.replace(/\D/g, '') } : x))} /></td>
              ))}
              <td>{lines.length > 1 && <button className="btn btn-ghost btn-sm" onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div><button className="btn btn-sm" onClick={() => setLines([...lines, { productId: '', bagsReceived: '', bagsShort: '0', bagsDamaged: '0' }])}>Add product</button></div>
      <div className="small muted">Damaged bags are received and then sent for approval as a stock adjustment.</div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !branchId || lines.some((l) => !l.productId || !Number(l.bagsReceived))} onClick={async () => {
          setBusy(true);
          try {
            const r = await api.post('/api/stock/goods-receipts', {
              branchId, supplierId: supplierId || null, companyOrderId: order ? Number(order.id) : null, companyOrderRef: order ? null : co || null, truckNo: truck || null,
              lines: lines.map((l) => ({ productId: Number(l.productId), bagsReceived: Number(l.bagsReceived), bagsShort: Number(l.bagsShort) || 0, bagsDamaged: Number(l.bagsDamaged) || 0 }))
            }, key.key());
            key.renew();
            toast(`${r.grNo} recorded`);
            onDone();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Record receipt</button>
      </div>
    </Dialog>
  );
}

// ---------------- Transfers ----------------
export function Transfers() {
  const { can, me } = useSession();
  const toast = useToast();
  const list = useApi(() => api.get('/api/stock/transfers'), []);
  const [open, setOpen] = useState(false);
  return (
    <>
      <PageHead kicker="Distribution" title="Stock transfers" sub="Stock leaves the sending location when dispatched and arrives when the receiving location confirms it. Use this to lift maal from a plant or amanat into an AKB store.">
        {can('stock.transfer') && <button className="btn btn-primary" onClick={() => setOpen(true)}>Send stock</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : !list.data?.length ? <Empty>No transfers yet.</Empty> : (
          <table className="t">
            <thead><tr><th>Transfer</th><th>Date</th><th>From</th><th>To</th><th>Truck</th><th className="num">Bags</th><th>Status</th><th /></tr></thead>
            <tbody>{list.data.map((t: any) => (
              <tr key={t.id}>
                <td>{t.transfer_no}</td><td>{d(t.business_date)}</td><td>{t.from_code}</td><td>{t.to_code}</td><td>{t.truck_no ?? '—'}</td><td className="num">{bags(t.bags)}</td>
                <td>{t.status === 'in_transit' ? <span className="chip chip-amber">In transit</span> : <span className="chip chip-green">Received {d(t.received_date)}</span>}</td>
                <td>{t.status === 'in_transit' && can('stock.transfer') && (!me!.branchIds || me!.branchIds.includes(t.to_branch_id)) && (
                  <button className="btn btn-sm" onClick={async () => { await api.post(`/api/stock/transfers/${t.id}/receive`, {}); toast(`${t.transfer_no} received`); list.reload(); }}>Mark received</button>
                )}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </Panel>
      {open && <TransferForm onClose={() => setOpen(false)} onDone={list.reload} />}
    </>
  );
}

function TransferForm({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const branches = useApi(() => api.get('/api/branches'), []);
  const products = useApi(() => api.get('/api/products'), []);
  const [from, setFrom] = useState<number | ''>('');
  const [to, setTo] = useState<number | ''>('');
  const [truck, setTruck] = useState('');
  const [productId, setProduct] = useState<number | ''>('');
  const [n, setN] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const godowns = (branches.data ?? []).filter((b: any) => b.active && STOCK_KINDS.includes(b.kind));
  return (
    <Dialog title="Move stock between locations" onClose={onClose}>
      <div className="form-grid">
        <Field label="From"><select className="input" value={from} onChange={(e) => setFrom(e.target.value ? Number(e.target.value) : '')}><option value="">Choose…</option>{godowns.map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name_en}</option>)}</select></Field>
        <Field label="To"><select className="input" value={to} onChange={(e) => setTo(e.target.value ? Number(e.target.value) : '')}><option value="">Choose…</option>{godowns.filter((b: any) => b.id !== from).map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name_en}</option>)}</select></Field>
        <Field label="Product"><select className="input" value={productId} onChange={(e) => setProduct(e.target.value ? Number(e.target.value) : '')}><option value="">Choose…</option>{(products.data ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.name_en}</option>)}</select></Field>
        <Field label="Bags"><input className="input num" value={n} onChange={(e) => setN(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Truck"><input className="input" value={truck} onChange={(e) => setTruck(e.target.value.toUpperCase())} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!from || !to || !productId || !Number(n)} onClick={async () => {
          try {
            const r = await api.post('/api/stock/transfers', { fromBranchId: from, toBranchId: to, truckNo: truck || null, lines: [{ productId, bags: Number(n) }] }, key.key());
            key.renew();
            toast(`${r.transferNo} sent`);
            onDone();
            onClose();
          } catch (e) { setErr(e); }
        }}>Send</button>
      </div>
    </Dialog>
  );
}
