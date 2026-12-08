// Authority letters (EduSoft "Authority Letter"): AKB authorises a named driver to lift bags directly from a
// company plant, a customer warehouse (amanat) or a stockholder, against a company order or an OG.
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { bags, d, dt, tons } from '../lib/format';
import { useSession } from '../lib/session';
import { Confirm, Dialog, Empty, ErrorBox, Field, FormError, Loading, PageHead, Panel, Seg, useApi, useSubmitKey, useToast } from '../components/ui';
import { KIND_LABEL } from '../components/masters';

const STATUS: Record<string, [string, string]> = { issued: ['Issued', 'chip-amber'], used: ['Used', 'chip-green'], cancelled: ['Cancelled', 'chip-red'] };
const LIFT_FROM = ['company_site', 'amanat', 'dealer'];

export function AuthorityLetters() {
  const { can } = useSession();
  const nav = useNavigate();
  const [status, setStatus] = useState<'issued' | 'used' | 'cancelled' | 'all'>('issued');
  const list = useApi(() => api.get(`/api/authority-letters${qs({ status: status === 'all' ? undefined : status })}`), [status]);
  const [add, setAdd] = useState(false);
  return (
    <>
      <PageHead kicker="Distribution" title="Authority letters" sub="A letter lets a named driver lift bags directly from a company plant, a customer warehouse or a stockholder.">
        {can('authority.create') && <button className="btn btn-primary" onClick={() => setAdd(true)}>New authority letter</button>}
      </PageHead>
      <div className="row" style={{ marginBottom: 12 }}>
        <Seg value={status} options={[['issued', 'Issued'], ['used', 'Used'], ['cancelled', 'Cancelled'], ['all', 'All']]} onChange={setStatus} />
      </div>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No letters here.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Letter</th><th>Date</th><th>Lift from</th><th>For</th><th>Product</th><th className="num">Bags</th><th>Driver · truck</th><th>Valid until</th><th>Status</th></tr></thead>
              <tbody>
                {list.data.map((l: any) => {
                  const [label, cls] = STATUS[l.status] ?? [l.status, 'chip'];
                  return (
                    <tr key={l.id} className="click" onClick={() => nav(`/authority-letters/${l.id}`)}>
                      <td><Link to={`/authority-letters/${l.id}`}>{l.letter_no}</Link></td>
                      <td>{d(l.issue_date)}</td>
                      <td>{l.location_name}<div className="small muted">{l.supplier_name ?? KIND_LABEL[l.location_kind] ?? l.location_kind}</div></td>
                      <td>{l.customer_name ?? '—'}<div className="small muted">{l.og_no ?? l.order_no ?? ''}</div></td>
                      <td>{l.product_name}</td>
                      <td className="num">{bags(l.bags)}</td>
                      <td>{l.driver_name}<div className="small muted">{l.truck_no}</div></td>
                      <td>{d(l.valid_until)}</td>
                      <td><span className={`chip ${cls}`}>{label}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {add && <LetterForm onClose={() => setAdd(false)} onSaved={(id) => nav(`/authority-letters/${id}`)} />}
    </>
  );
}

function LetterForm({ onClose, onSaved }: { onClose: () => void; onSaved: (id: string) => void }) {
  const { me, can } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const [against, setAgainst] = useState<'order' | 'og' | 'none'>('order');
  const orders = useApi(() => (can('purchase.read') ? api.get('/api/purchases/orders?status=open') : Promise.resolve([])), []);
  const ogs = useApi(() => (can('og.read') ? api.get('/api/ogs?view=all') : Promise.resolve([])), []);
  const branches = useApi(() => api.get('/api/branches'), []);
  const products = useApi(() => api.get('/api/products'), []);
  const [f, setF] = useState({
    companyOrderId: '', ogId: '', locationId: '', productId: '', bags: '', driverName: '', driverCnic: '', driverPhone: '', truckNo: '',
    validUntil: '', note: ''
  });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const order = (orders.data ?? []).find((o: any) => String(o.id) === f.companyOrderId);
  const approvedOgs = useMemo(() => (ogs.data ?? []).filter((o: any) => o.status === 'approved' && o.fulfilment !== 'Dispatched'), [ogs.data]);
  const places = (branches.data ?? []).filter((b: any) => b.active && LIFT_FROM.includes(b.kind));
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  return (
    <Dialog title="New authority letter" onClose={onClose} wide>
      <Seg value={against} options={[['order', 'Against a company order'], ['og', 'Against an OG'], ['none', 'Neither']]} onChange={setAgainst} />
      <div className="form-grid" style={{ marginTop: 12 }}>
        {against === 'order' && (
          <Field label="Company order">
            <select className="input" value={f.companyOrderId} onChange={(e) => set('companyOrderId', e.target.value)}>
              <option value="">Choose…</option>
              {(orders.data ?? []).map((o: any) => <option key={o.id} value={o.id}>{o.order_no}{o.company_order_no ? ` · CO ${o.company_order_no}` : ''} · {o.supplier_name} · {o.product_name} · {o.location_code}</option>)}
            </select>
          </Field>
        )}
        {against === 'og' && (
          <Field label="OG">
            <select className="input" value={f.ogId} onChange={(e) => set('ogId', e.target.value)}>
              <option value="">Choose…</option>
              {approvedOgs.map((o: any) => <option key={o.id} value={o.id}>{o.og_no} · {o.customer_name} · {o.products} · {o.branch_code}</option>)}
            </select>
          </Field>
        )}
        <Field label="Lift from" hint={against === 'order' && order ? `Order is held at ${order.location_code}` : 'A company plant, customer warehouse or stockholder'}>
          <select className="input" value={f.locationId} onChange={(e) => set('locationId', e.target.value)}>
            <option value="">{against === 'none' ? 'Choose…' : 'Where the order or OG is held'}</option>
            {places.map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name_en} ({KIND_LABEL[b.kind] ?? b.kind})</option>)}
          </select>
        </Field>
        {against !== 'order' && (
          <Field label="Product" hint={against === 'og' ? 'Needed only if the OG has more than one product' : undefined}>
            <select className="input" value={f.productId} onChange={(e) => set('productId', e.target.value)}>
              <option value="">{against === 'og' ? 'The OG’s product' : 'Choose…'}</option>
              {(products.data ?? []).filter((p: any) => p.active).map((p: any) => <option key={p.id} value={p.id}>{p.name_en}</option>)}
            </select>
          </Field>
        )}
        <Field label="Bags"><input className="input num" value={f.bags} onChange={(e) => set('bags', e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Driver's name"><input className="input" value={f.driverName} onChange={(e) => set('driverName', e.target.value)} /></Field>
        <Field label="Driver's CNIC" hint="13 digits, e.g. 35202-1234567-1"><input className="input" value={f.driverCnic} onChange={(e) => set('driverCnic', e.target.value.replace(/[^\d-]/g, ''))} /></Field>
        <Field label="Driver's phone"><input className="input" value={f.driverPhone} onChange={(e) => set('driverPhone', e.target.value)} /></Field>
        <Field label="Truck number"><input className="input" value={f.truckNo} onChange={(e) => set('truckNo', e.target.value.toUpperCase())} /></Field>
        <Field label="Valid until (optional)"><input type="date" className="input" min={me!.businessDate} value={f.validUntil} onChange={(e) => set('validUntil', e.target.value)} /></Field>
        <Field label="Note (optional)"><input className="input" value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !(Number(f.bags) > 0) || !f.driverName.trim() || !f.truckNo.trim() || f.driverCnic.replace(/\D/g, '').length !== 13} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/authority-letters', {
              companyOrderId: against === 'order' && f.companyOrderId ? Number(f.companyOrderId) : null,
              ogId: against === 'og' && f.ogId ? Number(f.ogId) : null,
              locationId: f.locationId ? Number(f.locationId) : null,
              productId: against !== 'order' && f.productId ? Number(f.productId) : null,
              bags: Number(f.bags), driverName: f.driverName.trim(), driverCnic: f.driverCnic.trim(), driverPhone: f.driverPhone.trim() || null,
              truckNo: f.truckNo.trim(), validUntil: f.validUntil || null, note: f.note.trim() || null
            }, key.key());
            key.renew();
            toast(`${r.letterNo} issued`);
            onSaved(r.id);
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Issue letter</button>
      </div>
    </Dialog>
  );
}

export function AuthorityLetter() {
  const { id } = useParams();
  const { can } = useSession();
  const toast = useToast();
  const l = useApi(() => api.get(`/api/authority-letters/${id}`), [id]);
  const [ask, setAsk] = useState<'used' | 'cancelled' | null>(null);
  if (l.loading && !l.data) return <Loading />;
  if (l.error) return <ErrorBox error={l.error} onRetry={l.reload} />;
  const x = l.data;
  const [label, cls] = STATUS[x.status] ?? [x.status, 'chip'];
  return (
    <div style={{ maxWidth: 760 }}>
      <div className="row no-print" style={{ marginBottom: 12 }}>
        <Link to="/authority-letters">All authority letters</Link>
        <span className="spacer" />
        <span className={`chip ${cls}`}>{label}</span>
        {x.status === 'issued' && can('authority.create') && <>
          <button className="btn" onClick={() => setAsk('cancelled')}>Cancel letter</button>
          <button className="btn" onClick={() => setAsk('used')}>Mark as used</button>
        </>}
        <button className="btn btn-primary" onClick={() => window.print()}>Print</button>
      </div>
      {x.status === 'cancelled' && <div className="note note-red no-print" style={{ marginBottom: 12 }}>Cancelled: {x.status_note}</div>}
      <div className="panel" style={{ padding: 28 }}>
        <div className="row">
          <div>
            <h2 style={{ margin: 0 }}>{x.firm_legal_name ?? x.firm_name ?? 'AKB Group'}</h2>
            <div className="small muted">{[x.firm_address, x.firm_phone, x.firm_ntn ? `NTN ${x.firm_ntn}` : null].filter(Boolean).join(' · ')}</div>
          </div>
          <span className="spacer" />
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontFamily: 'var(--font-heading)', fontSize: 22, fontWeight: 600 }}>{x.letter_no}</div>
            <div className="small muted">{d(x.issue_date)}</div>
          </div>
        </div>
        <hr style={{ border: 0, borderTop: '1px solid var(--divider)', margin: '16px 0' }} />
        <h3 style={{ textAlign: 'center', letterSpacing: 2 }}>AUTHORITY LETTER</h3>
        <p>To: <strong>{x.supplier_name ? `${x.supplier_name}, ` : ''}{x.location_name}</strong>{x.location_city ? `, ${x.location_city}` : ''}</p>
        <p>
          We authorise the driver named below to lift <strong>{bags(x.bags)} bags ({tons(x.bags, Number(x.bag_kg))}) of {x.product_name}</strong>
          {x.company_order_no ? <> against company order <strong>CO {x.company_order_no}</strong> ({x.order_no})</> : x.order_no ? <> against our order {x.order_no}</> : null}
          {x.customer_name ? <> for delivery to <strong>{x.customer_name}</strong>{x.customer_city ? `, ${x.customer_city}` : ''}</> : null}
          {x.og_no ? <> (OG {x.og_no})</> : null}.
        </p>
        <table className="t keep kv" style={{ margin: '12px 0' }}>
          <tbody>
            <tr><td className="muted">Driver</td><td><strong>{x.driver_name}</strong></td></tr>
            <tr><td className="muted">CNIC</td><td>{x.driver_cnic}</td></tr>
            {x.driver_phone && <tr><td className="muted">Phone</td><td>{x.driver_phone}</td></tr>}
            <tr><td className="muted">Truck</td><td>{x.truck_no}</td></tr>
            <tr><td className="muted">Valid until</td><td>{x.valid_until ? d(x.valid_until) : 'Until used'}</td></tr>
            {x.note && <tr><td className="muted">Note</td><td>{x.note}</td></tr>}
          </tbody>
        </table>
        <p className="small">Please verify the driver's CNIC before loading. This letter is valid for one lifting only.</p>
        <div className="row" style={{ marginTop: 56, justifyContent: 'space-between' }}>
          {['Authorised signatory', 'Driver', 'Received by (company / stockholder)'].map((s) => <div key={s} style={{ borderTop: '1px solid var(--text)', paddingTop: 4, width: 190, textAlign: 'center' }} className="small">{s}</div>)}
        </div>
        <div className="small muted" style={{ marginTop: 18 }}>Issued by {x.created_by_name} at {dt(x.created_at)}</div>
      </div>
      {ask && (
        <Confirm title={ask === 'used' ? `Mark ${x.letter_no} as used?` : `Cancel ${x.letter_no}?`} danger={ask === 'cancelled'}
          confirmLabel={ask === 'used' ? 'Mark as used' : 'Cancel letter'}
          needComment={ask === 'cancelled' ? 'Reason (required)' : undefined}
          body={ask === 'used' ? 'The bags were lifted on this letter. It cannot be used again.' : 'The letter can no longer be used. Issue a new one if needed.'}
          onClose={() => setAsk(null)}
          onConfirm={async (note) => { await api.post(`/api/authority-letters/${x.id}/status`, { status: ask, note: note || null }); toast(`${x.letter_no} ${ask === 'used' ? 'marked as used' : 'cancelled'}`); await l.reload(); }} />
      )}
    </div>
  );
}
