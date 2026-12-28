// FBR digital invoicing (PRAL DI API): which sale invoices are reported, what FBR still needs, and the
// seller / product / customer tax details. The FBR number and QR code are printed on the sale invoice.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { api, qs } from '../lib/api';
import { d, dt, rs } from '../lib/format';
import { useSession } from '../lib/session';
import { Dialog, Empty, ErrorBox, Field, FormError, Kpi, Loading, PageHead, Panel, Seg, useApi, useToast } from '../components/ui';

const MODE_LABEL: Record<string, string> = {
  off: 'Switched off', practice: 'Practice (made-up FBR numbers, nothing is sent)', sandbox: 'PRAL sandbox (test)', production: 'Live: invoices go to FBR'
};
const STATUS: Record<string, [string, string]> = {
  unsent: ['Not sent', ''], pending: ['Sending', 'chip-amber'], valid: ['Reported', 'chip-green'], invalid: ['Refused by FBR', 'chip-red'], error: ['Not sent', 'chip-red']
};
export const SALE_TYPES = [
  'Goods at Standard Rate (default)', 'Goods at Reduced Rate', 'Exempt goods', 'Goods at zero-rate', '3rd Schedule Goods', 'Goods (FED in ST Mode)'
];

export function FbrInvoicing() {
  const { can, me } = useSession();
  const [tab, setTab] = useState<'invoices' | 'setup' | 'customers'>('invoices');
  const st = useApi(() => api.get('/api/fbr/status'), []);
  if (st.loading && !st.data) return <Loading />;
  if (st.error) return <ErrorBox error={st.error} onRetry={st.reload} />;
  const s = st.data;
  const count = (k: string) => (s.counts as any[]).find((c) => c.status === k)?.count ?? 0;
  return (
    <>
      <PageHead kicker="Accounts" title="FBR digital invoicing" sub="Every sale invoice is reported to FBR when the truck is dispatched; FBR's invoice number and QR code are printed on it. Invoices that could not go wait here.">
        <Seg value={tab} options={[['invoices', 'Invoices'], ['setup', 'Seller and products'], ['customers', 'Customers']]} onChange={setTab} />
      </PageHead>
      <div className={`note ${s.mode === 'production' ? 'note-green' : s.mode === 'off' ? 'note-red' : 'note-amber'}`} style={{ marginBottom: 12 }}>
        <strong>{MODE_LABEL[s.mode]}</strong>
        {s.mode === 'sandbox' && ` · scenario ${s.scenarioId}`}
        {s.mode === 'off' && ' · the owners switch it on once the PRAL token is in place.'}
        {s.problems.length > 0 && <div className="small" style={{ marginTop: 4 }}>Still needed before invoices can go: {s.problems.join(' · ')}.</div>}
      </div>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label="Reported" value={String(count('valid'))} />
        <Kpi label="Waiting (not sent)" value={String(count('error') + count('pending'))} warn={count('error') > 0} />
        <Kpi label="Refused by FBR" value={String(count('invalid'))} warn={count('invalid') > 0} />
        <Kpi label="Never tried" value={String(s.unsent)} sub="older invoices, before FBR invoicing" />
      </div>
      {tab === 'invoices' && <InvoiceList mode={s.mode} today={me!.businessDate} canSend={can('fbr.submit') && s.mode !== 'off'} onChange={st.reload} />}
      {tab === 'setup' && <Setup s={s} canEdit={can('fbr.submit')} onSaved={st.reload} />}
      {tab === 'customers' && <Customers provinces={s.provinces} canEdit={can('fbr.submit')} />}
    </>
  );
}

function InvoiceList({ mode, today, canSend, onChange }: { mode: string; today: string; canSend: boolean; onChange: () => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<'' | 'unsent' | 'error' | 'invalid' | 'valid'>('');
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const list = useApi(() => api.get(`/api/fbr/invoices${qs({ status, from })}`), [status, from]);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<any>(null);
  const send = async (id: string) => {
    const r = await api.post(`/api/fbr/invoices/${id}/submit`, {});
    toast(r.status === 'valid' ? `Reported · ${r.fbrInvoiceNo}` : r.error ?? 'Not sent');
    await list.reload();
    onChange();
  };
  return (
    <Panel pad={false} title={
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Seg value={status} options={[['', 'All'], ['error', 'Waiting'], ['invalid', 'Refused'], ['valid', 'Reported'], ['unsent', 'Never tried']]} onChange={setStatus} />
        <span className="small muted">from</span>
        <input type="date" className="input" style={{ width: 'auto' }} value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
      </div>
    } actions={canSend ? (
      <button className="btn btn-primary" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const r = await api.post('/api/fbr/submit-pending', { from });
          toast(`${r.valid} of ${r.sent} reported`);
          await list.reload();
          onChange();
        } finally { setBusy(false); }
      }}>{busy ? 'Sending…' : `Send all waiting from ${d(from)}`}</button>
    ) : undefined}>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No invoices here.</Empty> : (
        <table className="t">
          <thead><tr><th>Invoice</th><th>Date</th><th>Customer</th><th className="num">Amount</th><th>FBR</th><th /></tr></thead>
          <tbody>{list.data.map((x: any) => {
            const [label, cls] = STATUS[x.status] ?? [x.status, ''];
            return (
              <tr key={x.id}>
                <td><Link to={`/sale-invoices/${x.id}`}>{x.invoice_no}</Link><div className="small muted">{x.og_no}</div></td>
                <td>{d(x.invoice_date)}</td>
                <td>{x.party_name}<div className="small muted">{x.st_registered ? 'Registered' : 'Unregistered'}</div></td>
                <td className="num">{rs(x.total)}</td>
                <td><span className={`chip ${cls}`}>{label}</span>{x.fbr_invoice_no && <div className="small">{x.fbr_invoice_no}</div>}
                  {x.error && <div className="small" style={{ color: 'var(--red-tx)', maxWidth: 380 }}>{x.error}</div>}
                  {x.last_attempt_at && <div className="small muted">{x.attempts} attempt{x.attempts === 1 ? '' : 's'} · {dt(x.last_attempt_at)}{x.mode && x.mode !== mode ? ` · ${x.mode}` : ''}</div>}</td>
                <td><div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                  <button className="btn btn-sm btn-ghost" onClick={() => setView(x)}>What is sent</button>
                  {canSend && x.status !== 'valid' && <button className="btn btn-sm" onClick={() => void send(x.id)}>Send</button>}
                </div></td>
              </tr>
            );
          })}</tbody>
        </table>
      )}
      {view && <PayloadDialog invoice={view} onClose={() => setView(null)} />}
    </Panel>
  );
}

function PayloadDialog({ invoice, onClose }: { invoice: any; onClose: () => void }) {
  const p = useApi(() => api.get(`/api/fbr/invoices/${invoice.id}/payload`), [invoice.id]);
  return (
    <Dialog title={`${invoice.invoice_no} · what FBR receives`} onClose={onClose} wide>
      {p.loading && !p.data ? <Loading /> : p.error ? <ErrorBox error={p.error} /> : (
        <div className="stack">
          {p.data.problems.length > 0 && <div className="note note-red">Missing: {p.data.problems.join(' · ')}</div>}
          <pre className="small" style={{ maxHeight: 420, overflow: 'auto', background: 'var(--surface-2, #f4f6f9)', padding: 12, borderRadius: 6 }}>{JSON.stringify(p.data.payload, null, 2)}</pre>
          {p.data.submission?.response && (
            <details><summary className="small">FBR's answer</summary><pre className="small">{JSON.stringify(p.data.submission.response, null, 2)}</pre></details>
          )}
        </div>
      )}
      <div className="dialog-actions"><button className="btn" onClick={onClose}>Close</button></div>
    </Dialog>
  );
}

function Setup({ s, canEdit, onSaved }: { s: any; canEdit: boolean; onSaved: () => void }) {
  const toast = useToast();
  const [firm, setFirm] = useState({ legalName: s.firm?.legal_name ?? '', ntn: s.firm?.ntn ?? '', strn: s.firm?.strn ?? '', address: s.firm?.address ?? '', province: s.firm?.province ?? '' });
  const [err, setErr] = useState<unknown>(null);
  const [edit, setEdit] = useState<any>(null);
  return (
    <div className="stack">
      <Panel title="Seller (the agency)">
        <div className="form-grid">
          <Field label="Business name as registered with FBR"><input className="input" disabled={!canEdit} value={firm.legalName} onChange={(e) => setFirm({ ...firm, legalName: e.target.value })} /></Field>
          <Field label="NTN (7 digits) or CNIC (13)"><input className="input" disabled={!canEdit} value={firm.ntn} onChange={(e) => setFirm({ ...firm, ntn: e.target.value })} /></Field>
          <Field label="Sales tax registration (STRN)"><input className="input" disabled={!canEdit} value={firm.strn} onChange={(e) => setFirm({ ...firm, strn: e.target.value })} /></Field>
          <Field label="Province">
            <select className="input" disabled={!canEdit} value={firm.province} onChange={(e) => setFirm({ ...firm, province: e.target.value })}>
              <option value="">Choose…</option>
              {s.provinces.map((p: string) => <option key={p} value={p}>{p}</option>)}
            </select>
          </Field>
        </div>
        <Field label="Address"><input className="input" disabled={!canEdit} value={firm.address} onChange={(e) => setFirm({ ...firm, address: e.target.value })} /></Field>
        <FormError error={err} />
        {canEdit && (
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn btn-primary" onClick={async () => {
              setErr(null);
              try {
                await api.put('/api/fbr/firm', { legalName: firm.legalName.trim() || null, ntn: firm.ntn.trim() || null, strn: firm.strn.trim() || null, address: firm.address.trim() || null, province: firm.province || null });
                toast('Seller details saved');
                onSaved();
              } catch (e) { setErr(e); }
            }}>Save seller details</button>
          </div>
        )}
      </Panel>
      <Panel title="Products" pad={false}>
        <table className="t">
          <thead><tr><th>Product</th><th>HS code</th><th>Unit</th><th>Sale type</th><th>Rate</th><th>SRO</th><th /></tr></thead>
          <tbody>{s.products.map((p: any) => (
            <tr key={p.id}>
              <td>{p.name_en}<div className="small muted">{p.code} · {Number(p.bag_kg)} kg bag</div></td>
              <td>{p.hs_code ?? <span className="chip chip-red">Missing</span>}</td>
              <td>{p.fbr_uom ?? <span className="chip chip-red">Missing</span>}</td>
              <td className="small">{p.fbr_sale_type ?? 'Goods at Standard Rate (default)'}</td>
              <td>{p.fbr_rate ?? <span className="muted small">from GST on the OG</span>}</td>
              <td className="small">{[p.sro_schedule_no, p.sro_item_serial_no].filter(Boolean).join(' · ') || '—'}</td>
              <td>{canEdit && <button className="btn btn-sm" onClick={() => setEdit(p)}>Edit</button>}</td>
            </tr>
          ))}</tbody>
        </table>
        <div className="small muted" style={{ padding: 12 }}>Take the HS code, unit, rate and SRO from FBR's lists (IRIS › Digital Invoicing, or your tax adviser). FBR refuses an invoice whose HS code or unit it does not recognise.</div>
      </Panel>
      {edit && <ProductFbrForm product={edit} onClose={() => setEdit(null)} onSaved={onSaved} />}
    </div>
  );
}

function ProductFbrForm({ product, onClose, onSaved }: { product: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    hsCode: product.hs_code ?? '', fbrUom: product.fbr_uom ?? '', fbrSaleType: product.fbr_sale_type ?? '', fbrRate: product.fbr_rate ?? '',
    sroScheduleNo: product.sro_schedule_no ?? '', sroItemSerialNo: product.sro_item_serial_no ?? ''
  });
  const [err, setErr] = useState<unknown>(null);
  return (
    <Dialog title={`FBR details · ${product.name_en}`} onClose={onClose}>
      <div className="form-grid">
        <Field label="HS code" hint="Like 3102.1000"><input className="input" value={f.hsCode} onChange={(e) => setF({ ...f, hsCode: e.target.value.trim() })} /></Field>
        <Field label="Unit of measure" hint="As in FBR's list, e.g. KG or Bag"><input className="input" value={f.fbrUom} onChange={(e) => setF({ ...f, fbrUom: e.target.value })} /></Field>
        <Field label="Sale type">
          <select className="input" value={f.fbrSaleType} onChange={(e) => setF({ ...f, fbrSaleType: e.target.value })}>
            <option value="">Goods at Standard Rate (default)</option>
            {SALE_TYPES.slice(1).map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="Sales tax rate" hint="e.g. 18%; empty = the GST rate charged on the OG"><input className="input" value={f.fbrRate} onChange={(e) => setF({ ...f, fbrRate: e.target.value.trim() })} /></Field>
        <Field label="SRO / schedule (if reduced or exempt)"><input className="input" value={f.sroScheduleNo} onChange={(e) => setF({ ...f, sroScheduleNo: e.target.value })} /></Field>
        <Field label="SRO item serial number"><input className="input" value={f.sroItemSerialNo} onChange={(e) => setF({ ...f, sroItemSerialNo: e.target.value })} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" onClick={async () => {
          setErr(null);
          try {
            await api.put(`/api/fbr/products/${product.id}`, Object.fromEntries(Object.entries(f).map(([k, v]) => [k, String(v).trim() || null])));
            toast('Saved');
            onSaved();
            onClose();
          } catch (e) { setErr(e); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

function Customers({ provinces, canEdit }: { provinces: string[]; canEdit: boolean }) {
  const [q, setQ] = useState('');
  const list = useApi(() => api.get(`/api/parties${qs({ kind: 'customer', active: 'true', q })}`), [q]);
  const [edit, setEdit] = useState<any>(null);
  return (
    <Panel pad={false} title={<input className="input" placeholder="Search customers" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 280 }} />}>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : (
        <table className="t">
          <thead><tr><th>Customer</th><th>NTN / CNIC</th><th>Registration</th><th>Province</th><th /></tr></thead>
          <tbody>{(list.data ?? []).slice(0, 200).map((p: any) => (
            <tr key={p.id}>
              <td>{p.name_en}<div className="small muted">{p.code}{p.city ? ` · ${p.city}` : ''}</div></td>
              <td>{p.tax_no ?? '—'}</td>
              <td>{p.st_registered ? 'Sales-tax registered' : 'Unregistered'}</td>
              <td>{p.province ?? <span className="chip chip-amber">Missing</span>}</td>
              <td>{canEdit && <button className="btn btn-sm" onClick={() => setEdit(p)}>Edit</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {edit && <CustomerFbrForm party={edit} provinces={provinces} onClose={() => setEdit(null)} onSaved={list.reload} />}
    </Panel>
  );
}

function CustomerFbrForm({ party, provinces, onClose, onSaved }: { party: any; provinces: string[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ taxNo: party.tax_no ?? '', address: party.address ?? '', province: party.province ?? '', stRegistered: !!party.st_registered });
  const [err, setErr] = useState<unknown>(null);
  return (
    <Dialog title={`FBR details · ${party.name_en}`} onClose={onClose}>
      <div className="form-grid">
        <Field label="NTN (7 digits) or CNIC (13)"><input className="input" value={f.taxNo} onChange={(e) => setF({ ...f, taxNo: e.target.value })} /></Field>
        <Field label="Province"><select className="input" value={f.province} onChange={(e) => setF({ ...f, province: e.target.value })}><option value="">Choose…</option>{provinces.map((p) => <option key={p} value={p}>{p}</option>)}</select></Field>
      </div>
      <Field label="Address"><input className="input" value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>
      <label className="row small" style={{ gap: 8 }}><input type="checkbox" checked={f.stRegistered} onChange={(e) => setF({ ...f, stRegistered: e.target.checked })} /> Registered for sales tax (has an STRN)</label>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" onClick={async () => {
          setErr(null);
          try {
            await api.put(`/api/fbr/parties/${party.id}`, { taxNo: f.taxNo.trim() || null, address: f.address.trim() || null, province: f.province || null, stRegistered: f.stRegistered });
            toast('Saved');
            onSaved();
            onClose();
          } catch (e) { setErr(e); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

/** FBR block printed on a sale invoice: the FBR invoice number, its QR code and the Digital Invoicing mark. */
export function FbrStamp({ fbr, mode }: { fbr: any; mode: string }) {
  const [qr, setQr] = useState<string | null>(null);
  useEffect(() => {
    if (!fbr?.fbr_invoice_no) return;
    // QR version 2 (25 × 25), printed at 1 × 1 inch, as PRAL's specification asks.
    QRCode.toDataURL(fbr.fbr_invoice_no, { version: 2, errorCorrectionLevel: 'L', margin: 1, width: 192 }).then(setQr).catch(() =>
      QRCode.toDataURL(fbr.fbr_invoice_no, { margin: 1, width: 192 }).then(setQr).catch(() => setQr(null)));
  }, [fbr?.fbr_invoice_no]);
  if (mode === 'off' && !fbr) return null;
  if (!fbr || fbr.status !== 'valid') {
    return <div className="note note-amber small no-print" style={{ marginTop: 12 }}>Not yet reported to FBR{fbr?.error ? `: ${fbr.error}` : ''}. <Link to="/fbr">FBR invoicing</Link></div>;
  }
  return (
    <div className="row" style={{ marginTop: 16, gap: 16, alignItems: 'center', border: '1px solid var(--divider)', padding: 10, borderRadius: 6 }}>
      <div style={{ width: '1in', height: '1in', flex: 'none' }}>{qr && <img src={qr} alt={`QR code of FBR invoice ${fbr.fbr_invoice_no}`} style={{ width: '1in', height: '1in' }} />}</div>
      <div>
        <div style={{ fontWeight: 700, letterSpacing: 0.3 }}>FBR Digital Invoicing System</div>
        <div className="small">FBR invoice number <strong>{fbr.fbr_invoice_no}</strong></div>
        {fbr.fbr_dated && <div className="small muted">Reported {fbr.fbr_dated}</div>}
        {fbr.mode === 'practice' && <div className="small" style={{ color: 'var(--red-tx)' }}>Practice system: not a real FBR number</div>}
      </div>
    </div>
  );
}
