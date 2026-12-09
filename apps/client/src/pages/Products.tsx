// Products tab (anyone): the list of products with stock on hand, and adding a new one.
// Product prices tab (owner): the base price of each product: the starting rate on a new OG; below it an OG
// needs the owner's approval.
import { useMemo, useState } from 'react';
import { api } from '../lib/api';
import { bags, dt, rs } from '../lib/format';
import { amountInput, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Dialog, Empty, ErrorBox, Field, FormError, Loading, PageHead, Panel, useApi, useSubmitKey, useToast } from '../components/ui';

export function Products() {
  const { can } = useSession();
  const list = useApi(() => api.get('/api/products/list'), []);
  const [add, setAdd] = useState(false);
  const [q, setQ] = useState('');
  const [company, setCompany] = useState('');
  const rows = list.data ?? [];
  const companies = useMemo(() => [...new Set(rows.map((p: any) => p.manufacturer))].sort() as string[], [rows]);
  const shown = rows.filter((p: any) =>
    (!company || p.manufacturer === company) &&
    (!q || `${p.code} ${p.name_en} ${p.name_ur ?? ''} ${p.nutrient ?? ''}`.toLowerCase().includes(q.toLowerCase())));
  const money = rows.some((p: any) => p.floor_price !== undefined);
  return (
    <>
      <PageHead kicker="Products" title="Products" sub="Every product AKB deals in, with the bags in stock. Anyone can add a new product; the owner sets its base price.">
        {can('products.add') && <button className="btn btn-primary" onClick={() => setAdd(true)}>Add product</button>}
      </PageHead>
      <div className="row" style={{ marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 260 }} placeholder="Search name, code or nutrient" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
        <select className="input" style={{ width: 'auto' }} value={company} onChange={(e) => setCompany(e.target.value)} aria-label="Company">
          <option value="">All companies</option>
          {companies.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <span className="small muted">{shown.length} of {rows.length} products</span>
      </div>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !shown.length ? <Empty>No products match.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr>
                <th>Product</th><th>Code</th><th>Company</th><th>Nutrient</th><th className="num">Bag</th>
                <th className="num">In stock</th>{money && <th className="num">Base price</th>}<th>Status</th>
              </tr></thead>
              <tbody>
                {shown.map((p: any) => (
                  <tr key={p.id} className={p.active ? '' : 'muted'}>
                    <td><strong>{p.name_en}</strong>{p.name_ur && <span className="urdu" style={{ marginLeft: 8 }}>{p.name_ur}</span>}
                      {p.added_by && <div className="small muted">Added by {p.added_by}</div>}</td>
                    <td>{p.code}</td><td>{p.manufacturer}</td><td>{p.nutrient ?? '—'}</td>
                    <td className="num">{Number(p.bag_kg)} kg</td>
                    <td className="num">{bags(p.bags_on_hand)}<div className="small muted">{Number(p.tons_on_hand).toLocaleString('en-IN')} t</div></td>
                    {money && <td className="num">{p.floor_price ? rs(p.floor_price) : <span className="chip chip-amber">Not set</span>}</td>}
                    <td>{p.active ? 'Active' : 'Inactive'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {add && <AddProduct companies={companies} onClose={() => setAdd(false)} onSaved={() => void list.reload()} />}
    </>
  );
}

function AddProduct({ companies, onClose, onSaved }: { companies: string[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const [f, setF] = useState({ nameEn: '', nameUr: '', manufacturer: '', nutrient: '', bagKg: '50', code: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Dialog title="Add product" onClose={onClose}>
      <div className="form-grid">
        <Field label="Product name"><input className="input" autoFocus value={f.nameEn} placeholder="e.g. Sona DAP" onChange={set('nameEn')} /></Field>
        <Field label="Name in Urdu (optional)"><input className="input urdu" dir="rtl" value={f.nameUr} onChange={set('nameUr')} /></Field>
        <Field label="Company" hint="Who makes it, e.g. FFC, Engro, Fatima">
          <input className="input" list="product-companies" value={f.manufacturer} onChange={set('manufacturer')} />
          <datalist id="product-companies">{companies.map((c) => <option key={c} value={c} />)}</datalist>
        </Field>
        <Field label="Nutrient (optional)" hint="e.g. N, DAP, NP, K"><input className="input" value={f.nutrient} onChange={set('nutrient')} /></Field>
        <Field label="Bag size (kg)"><input className="input num" value={f.bagKg} onChange={(e) => setF({ ...f, bagKg: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
        <Field label="Code (optional)" hint="Made from the name if left empty"><input className="input" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} /></Field>
      </div>
      <div className="note small">The owner sets the base price on the Product prices tab. Until then there is no floor for this product.</div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || f.nameEn.trim().length < 2 || f.manufacturer.trim().length < 2 || !(Number(f.bagKg) > 0)} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/products/add', {
              nameEn: f.nameEn.trim(), nameUr: f.nameUr.trim() || null, manufacturer: f.manufacturer.trim(), nutrient: f.nutrient.trim() || null,
              bagKg: Number(f.bagKg), code: f.code.trim() || null
            }, key.key());
            key.renew();
            toast(`${f.nameEn} added as ${r.code}`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Add product</button>
      </div>
    </Dialog>
  );
}

export function ProductPrices() {
  const toast = useToast();
  const list = useApi(() => api.get('/api/products/prices'), []);
  const [edits, setEdits] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const rows = list.data ?? [];
  const changed = rows.filter((p: any) => edits[p.id] !== undefined && (edits[p.id] === '' ? p.floor_price !== null : toP(edits[p.id]!) !== toP(p.floor_price ?? '0') || p.floor_price === null));
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      for (const p of changed) await api.put(`/api/products/${p.id}/base-price`, { basePrice: edits[p.id] === '' ? null : edits[p.id] });
      toast(`${changed.length} base price${changed.length === 1 ? '' : 's'} saved`);
      setEdits({});
      await list.reload();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <>
      <PageHead kicker="Products" title="Product prices" sub="The base price is the rate a new OG starts at. An OG booked below it waits for your approval. Changes apply to OGs booked from now on.">
        <button className="btn btn-primary" disabled={busy || !changed.length} onClick={save}>{changed.length ? `Save ${changed.length} change${changed.length === 1 ? '' : 's'}` : 'No changes'}</button>
      </PageHead>
      {rows.some((p: any) => p.active && !p.floor_price) && (
        <div className="note note-amber" style={{ marginBottom: 12 }}>{rows.filter((p: any) => p.active && !p.floor_price).length} active products have no base price yet; they are listed first.</div>
      )}
      <FormError error={err} />
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr>
                <th>Product</th><th>Company</th><th className="num">Last bought at</th><th className="num">Average cost</th>
                <th className="num">Sold at (30 days)</th><th className="num" style={{ width: 170 }}>Base price per bag</th><th>Last changed</th>
              </tr></thead>
              <tbody>
                {rows.map((p: any) => {
                  const v = edits[p.id] ?? (p.floor_price ? String(Number(p.floor_price)) : '');
                  const isChanged = changed.includes(p);
                  const cost = p.avg_purchase_cost ?? p.last_purchase_rate;
                  const below = cost && v && toP(v) < toP(cost);
                  return (
                    <tr key={p.id} className={p.active ? '' : 'muted'}>
                      <td><strong>{p.name_en}</strong><div className="small muted">{p.code} · {Number(p.bag_kg)} kg</div></td>
                      <td>{p.manufacturer}</td>
                      <td className="num">{p.last_purchase_rate ? rs(p.last_purchase_rate) : '—'}</td>
                      <td className="num">{p.avg_purchase_cost ? rs(p.avg_purchase_cost) : '—'}</td>
                      <td className="num">{p.avg_sale_rate_30d ? rs(p.avg_sale_rate_30d) : '—'}</td>
                      <td className="num">
                        <input className={`input num${isChanged ? ' changed' : ''}`} style={{ width: 140, borderColor: isChanged ? 'var(--a500, #c58a1a)' : undefined }}
                          value={v} placeholder="Not set" aria-label={`Base price for ${p.name_en}`}
                          onChange={(e) => setEdits({ ...edits, [p.id]: amountInput(e.target.value) })} />
                        {below && <div className="small" style={{ color: 'var(--red-tx)' }}>Below the purchase cost</div>}
                      </td>
                      <td className="small">{p.price_changed_at ? <>{p.price_changed_by}<div className="muted">{dt(p.price_changed_at)}</div></> : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="small muted">Last bought at: the rate plus BG charges on the latest company order. Average cost: company invoices less GST and AIT.</p>
    </>
  );
}
