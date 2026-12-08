// Accounts tools from EduSoft: cheque books, transfers between cash and bank accounts (TV), ready-made
// narrations (voucher remarks), tax rates and year-end closing (CLV).
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { d, dt, rs } from '../lib/format';
import { amountInput, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Confirm, Dialog, Empty, ErrorBox, Field, FormError, Kpi, Loading, PageHead, Panel, Seg, useApi, useSubmitKey, useToast } from '../components/ui';

function useMoneyAccounts() {
  return useApi(() => api.get('/api/accounts').then((a: any[]) => a.filter((x) => x.postable && x.active && (x.control === 'cash' || x.control === 'bank'))), []);
}
const acctLabel = (a: any) => `${a.code} · ${a.name}${a.firm_code ? ` (${a.firm_code})` : ''}`;

// ---------------- Cheque books ----------------
export function ChequeBooks() {
  const { can } = useSession();
  const nav = useNavigate();
  const list = useApi(() => api.get('/api/cheque-books'), []);
  const [add, setAdd] = useState(false);
  return (
    <>
      <PageHead kicker="Accounts" title="Cheque books" sub="Each cheque written on a bank account uses up a leaf of its book; a spoilt leaf is cancelled with a reason.">
        {can('voucher.create') && <button className="btn btn-primary" onClick={() => setAdd(true)}>Add cheque book</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No cheque books yet.</Empty> : (
          <table className="t">
            <thead><tr><th>Bank account</th><th>Leaves</th><th className="num">Used</th><th className="num">Cancelled</th><th className="num">Left</th><th>Next leaf</th><th>Received</th></tr></thead>
            <tbody>
              {list.data.map((b: any) => (
                <tr key={b.id} className="click" onClick={() => nav(`/cheque-books/${b.id}`)}>
                  <td><Link to={`/cheque-books/${b.id}`}>{b.account_code} · {b.account_name}</Link></td>
                  <td>{b.prefix ?? ''}{b.first_leaf} – {b.prefix ?? ''}{b.last_leaf}</td>
                  <td className="num">{b.used}</td><td className="num">{b.cancelled}</td><td className="num">{b.leaves - b.used - b.cancelled}</td>
                  <td>{b.next_leaf ? `${b.prefix ?? ''}${b.next_leaf}` : <span className="chip chip-red">Finished</span>}</td>
                  <td>{d(b.received_date)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {add && <ChequeBookForm onClose={() => setAdd(false)} onSaved={() => void list.reload()} />}
    </>
  );
}

function ChequeBookForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const accts = useMoneyAccounts();
  const [f, setF] = useState({ bankAccountId: '', prefix: '', firstLeaf: '', lastLeaf: '', note: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const n = Number(f.lastLeaf) - Number(f.firstLeaf) + 1;
  return (
    <Dialog title="Add cheque book" onClose={onClose}>
      <div className="form-grid">
        <Field label="Bank account">
          <select className="input" value={f.bankAccountId} onChange={(e) => setF({ ...f, bankAccountId: e.target.value })}>
            <option value="">Choose…</option>
            {(accts.data ?? []).filter((a: any) => a.control === 'bank').map((a: any) => <option key={a.id} value={a.id}>{acctLabel(a)}</option>)}
          </select>
        </Field>
        <Field label="Letters before the number (optional)" hint="e.g. CA"><input className="input" value={f.prefix} onChange={(e) => setF({ ...f, prefix: e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase() })} /></Field>
        <Field label="First leaf"><input className="input num" value={f.firstLeaf} onChange={(e) => setF({ ...f, firstLeaf: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Last leaf" hint={n > 0 ? `${n} leaves` : undefined}><input className="input num" value={f.lastLeaf} onChange={(e) => setF({ ...f, lastLeaf: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Note (optional)"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !f.bankAccountId || !(n > 0)} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await api.post('/api/cheque-books', { bankAccountId: Number(f.bankAccountId), prefix: f.prefix || null, firstLeaf: Number(f.firstLeaf), lastLeaf: Number(f.lastLeaf), note: f.note || null }, key.key());
            key.renew();
            toast('Cheque book added');
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Add</button>
      </div>
    </Dialog>
  );
}

export function ChequeBookDetail() {
  const { id } = useParams();
  const { can } = useSession();
  const toast = useToast();
  const b = useApi(() => api.get(`/api/cheque-books/${id}`), [id]);
  const [cancel, setCancel] = useState<number | null>(null);
  if (b.loading && !b.data) return <Loading />;
  if (b.error) return <ErrorBox error={b.error} onRetry={b.reload} />;
  const x = b.data;
  return (
    <>
      <PageHead kicker="Cheque book" title={`${x.account_code} · ${x.account_name}`} sub={`Leaves ${x.prefix ?? ''}${x.first_leaf} to ${x.prefix ?? ''}${x.last_leaf} · received ${d(x.received_date)}`}>
        <Link to="/cheque-books" className="btn">All cheque books</Link>
      </PageHead>
      <Panel pad={false}>
        <table className="t">
          <thead><tr><th>Leaf</th><th>Status</th><th>Voucher</th><th>Paid to</th><th className="num">Amount</th><th>By</th><th></th></tr></thead>
          <tbody>
            {x.leaves.map((l: any) => (
              <tr key={l.leaf_no} className={l.status ? '' : 'muted'}>
                <td>{x.prefix ?? ''}{l.leaf_no}</td>
                <td>{l.status === 'used' ? <span className="chip chip-green">Used</span> : l.status === 'cancelled' ? <span className="chip chip-red" title={l.reason}>Cancelled: {l.reason}</span> : 'Unused'}</td>
                <td>{l.voucher_id ? <Link to={`/vouchers/${l.voucher_id}`}>{l.entry_no}</Link> : l.status === 'used' ? 'Transfer' : '—'}</td>
                <td>{l.party_name ?? '—'}</td>
                <td className="num">{l.amount ? rs(l.amount) : '—'}</td>
                <td className="small">{l.by_name ? `${l.by_name} · ${dt(l.created_at)}` : ''}</td>
                <td>{!l.status && can('voucher.create') && <button className="btn btn-sm" onClick={() => setCancel(Number(l.leaf_no))}>Cancel leaf</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      {cancel !== null && (
        <Confirm title={`Cancel leaf ${x.prefix ?? ''}${cancel}?`} danger confirmLabel="Cancel leaf" needComment="Reason (spoilt, lost, torn…)"
          body="The leaf is marked as cancelled and can no longer be used for a voucher."
          onClose={() => setCancel(null)}
          onConfirm={async (reason) => { await api.post(`/api/cheque-books/${x.id}/cancel-leaf`, { leafNo: cancel, reason }); toast('Leaf cancelled'); await b.reload(); }} />
      )}
    </>
  );
}

// ---------------- Transfers ----------------
export function FundTransfers() {
  const { can } = useSession();
  const list = useApi(() => api.get('/api/transfers'), []);
  const [add, setAdd] = useState(false);
  return (
    <>
      <PageHead kicker="Accounts" title="Transfers (TV)" sub="Cash deposited in a bank, cash drawn from a bank, or money moved between bank accounts. Between agencies, each agency's books get their own TV.">
        {can('voucher.create') && <button className="btn btn-primary" onClick={() => setAdd(true)}>New transfer</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No transfers yet.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Voucher</th><th>Date</th><th>From</th><th>To</th><th>Mode</th><th className="num">Amount</th><th>Narration</th></tr></thead>
              <tbody>
                {list.data.map((t: any) => (
                  <tr key={t.id} className={t.reversed ? 'muted' : ''}>
                    <td><Link to={`/ledger/journals/${t.from_entry_id}`}>{t.from_entry_no}</Link>{t.to_entry_no && <div className="small"><Link to={`/ledger/journals/${t.to_entry_id}`}>{t.to_entry_no}</Link></div>}{t.reversed && <span className="chip chip-red">Reversed</span>}</td>
                    <td>{d(t.business_date)}</td>
                    <td>{t.from_code} · {t.from_name}<div className="small muted">{t.from_firm}</div></td>
                    <td>{t.to_code} · {t.to_name}<div className="small muted">{t.to_firm}</div></td>
                    <td>{t.mode}{t.reference_no ? ` · ${t.reference_no}` : ''}</td>
                    <td className="num">{rs(t.amount)}</td>
                    <td>{t.narration}<div className="small muted">{t.created_by_name}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {add && <TransferForm onClose={() => setAdd(false)} onSaved={() => void list.reload()} />}
    </>
  );
}

function TransferForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const accts = useMoneyAccounts();
  const [f, setF] = useState({ businessDate: me!.businessDate, fromAccountId: '', toAccountId: '', amount: '', mode: 'online', referenceNo: '', narration: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const all = accts.data ?? [];
  const from = all.find((a: any) => String(a.id) === f.fromAccountId);
  const to = all.find((a: any) => String(a.id) === f.toAccountId);
  // Accounts with no agency belong to the main agency.
  const crossAgency = !!from && !!to && (from.firm_code ?? '') !== (to.firm_code ?? '');
  return (
    <Dialog title="New transfer" onClose={onClose}>
      <div className="form-grid">
        <Field label="Date"><input type="date" className="input" value={f.businessDate} max={me!.businessDate} onChange={(e) => setF({ ...f, businessDate: e.target.value })} /></Field>
        <Field label="From">
          <select className="input" value={f.fromAccountId} onChange={(e) => setF({ ...f, fromAccountId: e.target.value })}>
            <option value="">Choose…</option>
            {all.map((a: any) => <option key={a.id} value={a.id}>{acctLabel(a)}</option>)}
          </select>
        </Field>
        <Field label="To">
          <select className="input" value={f.toAccountId} onChange={(e) => setF({ ...f, toAccountId: e.target.value })}>
            <option value="">Choose…</option>
            {all.filter((a: any) => String(a.id) !== f.fromAccountId).map((a: any) => <option key={a.id} value={a.id}>{acctLabel(a)}</option>)}
          </select>
        </Field>
        <Field label="Amount (Rs)"><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>
        <Field label="Mode">
          <select className="input" value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>
            <option value="cash">Cash</option><option value="cheque">Cheque</option><option value="online">Online / IBFT</option><option value="dd">Demand draft</option>
          </select>
        </Field>
        {f.mode !== 'cash' && <Field label="Cheque or transaction number"><input className="input" value={f.referenceNo} onChange={(e) => setF({ ...f, referenceNo: e.target.value })} /></Field>}
        <Field label="Narration"><input className="input" value={f.narration} placeholder="e.g. Cash deposited" onChange={(e) => setF({ ...f, narration: e.target.value })} /></Field>
      </div>
      {crossAgency && <div className="note small">These accounts belong to different agencies: each agency gets its own TV through the inter-agency account (1900).</div>}
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !f.fromAccountId || !f.toAccountId || toP(f.amount) <= 0n || f.narration.trim().length < 3 || (f.mode !== 'cash' && !f.referenceNo.trim())} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/transfers', {
              businessDate: f.businessDate, fromAccountId: Number(f.fromAccountId), toAccountId: Number(f.toAccountId), amount: f.amount,
              mode: f.mode, referenceNo: f.referenceNo || null, narration: f.narration.trim()
            }, key.key());
            key.renew();
            toast(`${r.entryNo}${r.toEntryNo ? ` and ${r.toEntryNo}` : ''} posted`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Post transfer</button>
      </div>
    </Dialog>
  );
}

// ---------------- Voucher remarks ----------------
export function VoucherRemarks() {
  const { can } = useSession();
  const list = useApi(() => api.get('/api/voucher-remarks'), []);
  const [edit, setEdit] = useState<any>(null);
  return (
    <>
      <PageHead kicker="Accounts" title="Ready-made narrations" sub="Short words that fill in a voucher's narration (EduSoft 'voucher remarks').">
        {can('voucher.create') && <button className="btn btn-primary" onClick={() => setEdit({})}>Add narration</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>None yet.</Empty> : (
          <table className="t">
            <thead><tr><th>Short word</th><th>Narration</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {list.data.map((r: any) => (
                <tr key={r.id} className={r.active ? '' : 'muted'}>
                  <td><strong>{r.short_word}</strong></td><td>{r.description}</td><td>{r.active ? 'Active' : 'Inactive'}</td>
                  <td>{can('voucher.create') && <button className="btn btn-sm" onClick={() => setEdit(r)}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {edit && <RemarkForm r={edit} onClose={() => setEdit(null)} onSaved={() => void list.reload()} />}
    </>
  );
}

function RemarkForm({ r, onClose, onSaved }: { r: any; onClose: () => void; onSaved: () => void }) {
  const key = useSubmitKey();
  const [f, setF] = useState({ shortWord: r.short_word ?? '', description: r.description ?? '', active: r.active ?? true });
  const [err, setErr] = useState<unknown>(null);
  return (
    <Dialog title={r.id ? 'Edit narration' : 'Add narration'} onClose={onClose}>
      <div className="form-grid">
        <Field label="Short word"><input className="input" value={f.shortWord} onChange={(e) => setF({ ...f, shortWord: e.target.value.toUpperCase() })} /></Field>
        <Field label="Narration"><input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <label className="row small"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!f.shortWord.trim() || f.description.trim().length < 3} onClick={async () => {
          try {
            if (r.id) await api.put(`/api/voucher-remarks/${r.id}`, f, key.key());
            else await api.post('/api/voucher-remarks', f, key.key());
            key.renew();
            onSaved();
            onClose();
          } catch (e) { setErr(e); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

// ---------------- Tax rates ----------------
export function TaxRates() {
  const { can } = useSession();
  const list = useApi(() => api.get('/api/tax-rates'), []);
  const [edit, setEdit] = useState<any>(null);
  return (
    <>
      <PageHead kicker="Accounts" title="Tax rates" sub="Sales taxes are charged on each OG when it is submitted, by the customer's filer status, and posted on each dispatch. Purchase taxes are entered from the company's invoice." />
      {list.data?.some((t: any) => t.applies_to === 'sale' && Number(t.rate_filer) === 0 && Number(t.rate_non_filer) === 0) && (
        <div className="note note-amber" style={{ marginBottom: 12 }}>Rates of 0 are not charged. Set the rates once the team confirms them; OGs already submitted keep the rates they were given.</div>
      )}
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : (
          <table className="t">
            <thead><tr><th>Tax</th><th>On</th><th className="num">Filer %</th><th className="num">Non-filer %</th><th>Account</th><th>Status</th><th>Last changed</th><th></th></tr></thead>
            <tbody>
              {list.data.map((t: any) => (
                <tr key={t.code} className={t.active ? '' : 'muted'}>
                  <td>{t.name}{t.note && <div className="small muted">{t.note}</div>}</td>
                  <td>{t.applies_to === 'sale' ? 'Sales' : 'Purchases'}</td>
                  <td className="num">{t.applies_to === 'sale' ? Number(t.rate_filer) : '—'}</td>
                  <td className="num">{t.applies_to === 'sale' ? Number(t.rate_non_filer) : '—'}</td>
                  <td>{t.account_code} · {t.account_name}</td>
                  <td>{t.active ? 'Active' : 'Off'}</td>
                  <td className="small">{t.updated_by_name ? `${t.updated_by_name} · ${dt(t.updated_at)}` : '—'}</td>
                  <td>{can('tax.manage') && t.applies_to === 'sale' && <button className="btn btn-sm" onClick={() => setEdit(t)}>Change</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {edit && <TaxForm t={edit} onClose={() => setEdit(null)} onSaved={() => void list.reload()} />}
    </>
  );
}

function TaxForm({ t, onClose, onSaved }: { t: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const [f, setF] = useState({ rateFiler: String(Number(t.rate_filer)), rateNonFiler: String(Number(t.rate_non_filer)), active: t.active, note: t.note ?? '' });
  const [err, setErr] = useState<unknown>(null);
  const clean = (v: string) => v.replace(/[^\d.]/g, '');
  return (
    <Dialog title={t.name} onClose={onClose}>
      <div className="form-grid">
        <Field label="Rate for filers (%)"><input className="input num" value={f.rateFiler} onChange={(e) => setF({ ...f, rateFiler: clean(e.target.value) })} /></Field>
        <Field label="Rate for non-filers (%)"><input className="input num" value={f.rateNonFiler} onChange={(e) => setF({ ...f, rateNonFiler: clean(e.target.value) })} /></Field>
        <Field label="Note"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <label className="row small"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Charge this tax</label>
      </div>
      <div className="note small">New rates apply to OGs submitted from now on. A customer is a filer when marked so in their party details.</div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" onClick={async () => {
          try {
            await api.put(`/api/tax-rates/${t.code}`, { ...f, rateFiler: f.rateFiler || '0', rateNonFiler: f.rateNonFiler || '0', note: f.note || null }, key.key());
            key.renew();
            toast('Rates saved');
            onSaved();
            onClose();
          } catch (e) { setErr(e); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

// ---------------- Year-end closing ----------------
function fyOf(date: string) {
  const y = Number(date.slice(0, 4));
  const s = Number(date.slice(5, 7)) >= 7 ? y : y - 1;
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`;
}

export function YearClose() {
  const { me, can } = useSession();
  const toast = useToast();
  const lastFy = fyOf(`${Number(me!.businessDate.slice(0, 4)) - 1}${me!.businessDate.slice(4)}`);
  const [fy, setFy] = useState(lastFy);
  const r = useApi(() => api.get(`/api/year-close${qs({ fiscalYear: fy })}`), [fy]);
  const [ask, setAsk] = useState<any>(null);
  const years = [0, 1, 2, 3].map((n) => fyOf(`${Number(me!.businessDate.slice(0, 4)) - n}${me!.businessDate.slice(4)}`));
  return (
    <>
      <PageHead kicker="Accounts" title="Year-end closing" sub="Closes each agency's income and expenses for a July–June year into retained earnings (3400), with a CLV dated 30 June." />
      <div className="row" style={{ marginBottom: 12 }}>
        <Seg value={fy} options={years.map((y) => [y, y] as [string, string])} onChange={setFy} />
      </div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : (
        <div className="stack">
          {!r.data.ended && <div className="note note-amber">The year {fy} ends on {d(r.data.to)}; it can be closed after that.</div>}
          {r.data.firms.map((f: any) => (
            <Panel key={f.firm.id} title={`${f.firm.code} · ${f.firm.name}`}
              actions={f.closed ? <span className="chip chip-green">Closed · {f.closed.entry_no}</span>
                : can('year.close') && r.data.ended && f.accounts.length > 0 ? <button className="btn btn-primary btn-sm" onClick={() => setAsk(f)}>Close {fy}</button> : null}>
              <div className="grid4" style={{ marginBottom: 10 }}>
                <Kpi label={toP(f.profit) < 0n ? 'Loss' : 'Profit'} value={rs(f.profit, { keepZero: true })} warn={toP(f.profit) < 0n} />
                <Kpi label="Accounts to close" value={String(f.accounts.length)} />
              </div>
              {!f.closed && f.accounts.length > 0 && (
                <table className="t">
                  <thead><tr><th>Account</th><th>Type</th><th className="num">Balance</th></tr></thead>
                  <tbody>{f.accounts.map((a: any) => <tr key={a.code}><td>{a.code} · {a.name}</td><td>{a.type}</td><td className="num">{rs(a.balance)}</td></tr>)}</tbody>
                </table>
              )}
              {!f.closed && !f.accounts.length && <Empty>No income or expenses to close.</Empty>}
            </Panel>
          ))}
        </div>
      )}
      {ask && (
        <Confirm title={`Close ${fy} for ${ask.firm.code}?`} confirmLabel="Post closing entry"
          body={`A CLV dated ${d(r.data.to)} moves ${ask.accounts.length} income and expense balances to retained earnings (${toP(ask.profit) < 0n ? 'loss' : 'profit'} ${rs(ask.profit)}). 30 June must not be locked. It cannot be reversed; a mistake is corrected with a journal.`}
          onClose={() => setAsk(null)}
          onConfirm={async () => { const x = await api.post('/api/year-close', { fiscalYear: fy, firmId: ask.firm.id }); toast(`${x.entryNo} posted`); await r.reload(); }} />
      )}
    </>
  );
}
