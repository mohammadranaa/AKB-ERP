// Screens for what ZaraiPOS does that the ERP did not (29 Dec 2026): customer cheques in hand, cash sent to the bank,
// expenses by category, credit cards, goods returned to the company and the books health check.
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { d, dt, rs, rsShort } from '../lib/format';
import { amountInput, fromP, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Confirm, Dialog, Empty, ErrorBox, Field, FormError, Kpi, Loading, PageHead, Panel, Seg, useApi, useSubmitKey, useToast } from '../components/ui';
import { PartyPicker } from './Vouchers';

const CHEQUE_STATUS: Record<string, [string, string]> = {
  in_hand: ['In hand', 'chip-amber'], deposited: ['Deposited', 'chip-amber'], cleared: ['Cleared', 'chip-green'],
  bounced: ['Bounced', 'chip-red'], returned: ['Given back', '']
};

function useBanks() {
  return useApi(() => api.get('/api/money-accounts'), []);
}

// ---------------- Customer cheques ----------------
export function Cheques() {
  const { can, me } = useSession();
  const toast = useToast();
  const [tab, setTab] = useState<'open' | 'security' | 'all'>('open');
  const list = useApi(() => api.get(`/api/customer-cheques${qs(tab === 'open' ? { status: 'in_hand,deposited', kind: 'payment' } : tab === 'security' ? { kind: 'security' } : {})}`), [tab]);
  const banks = useBanks();
  const [add, setAdd] = useState<'payment' | 'security' | null>(null);
  const [deposit, setDeposit] = useState<any>(null);
  const [act, setAct] = useState<{ row: any; what: 'clear' | 'bounce' | 'return' } | null>(null);
  const totals = (list.data?.totals ?? []) as any[];
  const sum = (kind: string, status: string) => totals.find((t) => t.kind === kind && t.status === status) ?? { count: 0, amount: '0' };
  return (
    <>
      <PageHead kicker="Accounts" title="Cheques" sub="A customer's cheque stays in hand until the bank clears it; only then is the receipt posted and their balance goes down. Security cheques are held against credit OGs.">
        <Seg value={tab} options={[['open', 'In hand and deposited'], ['security', 'Security cheques'], ['all', 'All']]} onChange={setTab} />
        {can('receipt.create') && <button className="btn" onClick={() => setAdd('security')}>Security cheque</button>}
        {can('receipt.create') && <Link className="btn btn-primary" to="/receipts/new">Receive a cheque</Link>}
      </PageHead>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label="In hand" value={rsShort(sum('payment', 'in_hand').amount)} sub={`${sum('payment', 'in_hand').count} cheques to deposit`} />
        <Kpi label="Deposited, not cleared" value={rsShort(sum('payment', 'deposited').amount)} sub={`${sum('payment', 'deposited').count} cheques`} />
        <Kpi label="Security cheques held" value={rsShort(sum('security', 'in_hand').amount)} sub={`${sum('security', 'in_hand').count} cheques`} />
      </div>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.cheques.length ? <Empty>No cheques here.</Empty> : (
          <table className="t">
            <thead><tr><th>Cheque</th><th>Customer</th><th>Dated</th><th className="num">Amount</th><th>Status</th><th>Bank / slip</th><th /></tr></thead>
            <tbody>
              {list.data.cheques.map((q: any) => {
                const [label, cls] = CHEQUE_STATUS[q.status] ?? [q.status, ''];
                const due = q.status === 'in_hand' && q.days_to_date <= 0;
                return (
                  <tr key={q.id}>
                    <td>{q.instrument_no} <span className="muted small">{q.drawer_bank}</span><div className="small muted">{q.cheque_ref}{q.kind === 'security' ? ' · security' : ''}{q.og_no ? ` · ${q.og_no}` : ''}</div></td>
                    <td>{q.party_name}</td>
                    <td>{d(q.cheque_date)}{due && q.kind === 'payment' && <div className="small" style={{ color: 'var(--amber-tx)' }}>ready to deposit</div>}</td>
                    <td className="num">{rs(q.amount)}</td>
                    <td><span className={`chip ${cls}`}>{label}</span>{q.receipt_no && <div className="small muted">{q.receipt_no}</div>}</td>
                    <td className="small">{q.deposit_account_name ? `${q.deposit_account_name}${q.deposit_slip_no ? ` · slip ${q.deposit_slip_no}` : ''} · ${d(q.deposited_date)}` : '—'}</td>
                    <td>
                      {can('receipt.create') && (
                        <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                          {q.status === 'in_hand' && <button className="btn btn-sm" onClick={() => setDeposit(q)}>{q.kind === 'security' ? 'Present' : 'Deposit'}</button>}
                          {q.status === 'deposited' && <button className="btn btn-sm btn-primary" onClick={() => setAct({ row: q, what: 'clear' })}>Cleared</button>}
                          {(q.status === 'deposited' || (q.status === 'in_hand' && q.kind === 'payment')) && can('cheque.return') && <button className="btn btn-sm btn-ghost" onClick={() => setAct({ row: q, what: 'bounce' })}>Bounced</button>}
                          {q.status === 'in_hand' && <button className="btn btn-sm btn-ghost" onClick={() => setAct({ row: q, what: 'return' })}>Give back</button>}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>
      {add && <SecurityChequeForm onClose={() => setAdd(null)} onSaved={list.reload} />}
      {deposit && (
        <DepositDialog cheque={deposit} banks={(banks.data ?? []).filter((a: any) => a.control === 'bank')} today={me!.businessDate}
          onClose={() => setDeposit(null)} onSaved={list.reload} />
      )}
      {act?.what === 'clear' && (
        <Confirm title={`Cheque ${act.row.instrument_no} cleared?`} confirmLabel="Post the receipt"
          body={<>The receipt for {rs(act.row.amount)} is posted to {act.row.deposit_account_name} and matched to the OGs chosen when it was received. {act.row.party_name}'s balance goes down now.</>}
          onClose={() => setAct(null)}
          onConfirm={async () => { const r = await api.post(`/api/customer-cheques/${act.row.id}/clear`, {}); toast(`${r.receiptNo} posted`); await list.reload(); }} />
      )}
      {act?.what === 'bounce' && <BounceDialog cheque={act.row} onClose={() => setAct(null)} onSaved={list.reload} />}
      {act?.what === 'return' && (
        <Confirm title={`Give cheque ${act.row.instrument_no} back?`} confirmLabel="Given back" needComment="Reason"
          body="The cheque is handed back to the customer. Nothing is posted."
          onClose={() => setAct(null)}
          onConfirm={async (reason) => { await api.post(`/api/customer-cheques/${act.row.id}/return`, { reason }); toast('Cheque given back'); await list.reload(); }} />
      )}
    </>
  );
}

function DepositDialog({ cheque, banks, today, onClose, onSaved }: { cheque: any; banks: any[]; today: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [bankId, setBankId] = useState(banks.length === 1 ? String(banks[0].id) : '');
  const [slip, setSlip] = useState('');
  const [date, setDate] = useState(today);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`${cheque.kind === 'security' ? 'Present' : 'Deposit'} cheque ${cheque.instrument_no}`} onClose={onClose}>
      {cheque.kind === 'security' && <div className="note note-amber">Presenting a security cheque turns it into a payment: when it clears, it is posted as a receipt from {cheque.party_name}.</div>}
      <div className="form-grid">
        <Field label="Deposited in">
          <select className="input" value={bankId} onChange={(e) => setBankId(e.target.value)}>
            <option value="">Choose…</option>
            {banks.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
          </select>
        </Field>
        <Field label="Deposit slip number"><input className="input" value={slip} onChange={(e) => setSlip(e.target.value)} /></Field>
        <Field label="Date"><input type="date" className="input" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !bankId} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await api.post(`/api/customer-cheques/${cheque.id}/deposit`, { bankAccountId: Number(bankId), slipNo: slip.trim() || null, date });
            toast('Deposited');
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Deposited</button>
      </div>
    </Dialog>
  );
}

function BounceDialog({ cheque, onClose, onSaved }: { cheque: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [charges, setCharges] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`Cheque ${cheque.instrument_no} bounced`} onClose={onClose}>
      <div className="small muted">Nothing was posted for this cheque, so {cheque.party_name}'s balance does not change. Bank charges, if any, are charged to them.</div>
      <div className="form-grid">
        <Field label="Reason"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Insufficient funds" /></Field>
        {cheque.status === 'deposited' && <Field label="Bank charges (optional)"><input className="input num" value={charges} onChange={(e) => setCharges(amountInput(e.target.value))} /></Field>}
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-danger" disabled={busy || reason.trim().length < 3} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await api.post(`/api/customer-cheques/${cheque.id}/bounce`, { reason: reason.trim(), bankCharges: toP(charges) > 0n ? fromP(toP(charges)) : null });
            toast('Marked bounced');
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Bounced</button>
      </div>
    </Dialog>
  );
}

function SecurityChequeForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const [party, setParty] = useState<any>(null);
  const ogs = useApi(() => (party ? api.get(`/api/receipts/open-ogs?partyId=${party.id}`) : Promise.resolve(null)), [party?.id]);
  const [f, setF] = useState({ ogId: '', instrumentNo: '', drawerBank: '', chequeDate: '', amount: '', note: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="Security cheque from a customer" onClose={onClose} wide>
      <div className="small muted">Held against a credit OG. It is not deposited unless the customer fails to pay; then it is presented.</div>
      <Field label="Customer"><PartyPicker value={party} onChange={setParty} kinds={['customer']} /></Field>
      <div className="form-grid">
        <Field label="Against OG (optional)">
          <select className="input" value={f.ogId} onChange={(e) => setF({ ...f, ogId: e.target.value })}>
            <option value="">—</option>
            {(ogs.data?.ogs ?? []).map((o: any) => <option key={o.id} value={o.id}>{o.og_no} · {rs(o.outstanding)} outstanding</option>)}
          </select>
        </Field>
        <Field label="Cheque number"><input className="input" value={f.instrumentNo} onChange={(e) => setF({ ...f, instrumentNo: e.target.value })} /></Field>
        <Field label="Drawn on bank"><input className="input" value={f.drawerBank} onChange={(e) => setF({ ...f, drawerBank: e.target.value })} /></Field>
        <Field label="Cheque date"><input type="date" className="input" value={f.chequeDate} onChange={(e) => setF({ ...f, chequeDate: e.target.value })} /></Field>
        <Field label="Amount (Rs)"><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>
        <Field label="Note"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !party || !f.instrumentNo.trim() || !f.drawerBank.trim() || !f.chequeDate || toP(f.amount) <= 0n} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/customer-cheques', {
              kind: 'security', partyId: party.id, ogId: f.ogId ? Number(f.ogId) : null, instrumentNo: f.instrumentNo.trim(), drawerBank: f.drawerBank.trim(),
              chequeDate: f.chequeDate, amount: fromP(toP(f.amount)), note: f.note.trim() || null
            }, key.key());
            toast(`${r.chequeRef} held`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Record security cheque</button>
      </div>
    </Dialog>
  );
}

// ---------------- Cash sent to the bank ----------------
export function CashDeposits() {
  const { can, me } = useSession();
  const toast = useToast();
  const list = useApi(() => api.get('/api/cash-deposits'), []);
  const [add, setAdd] = useState(false);
  const [act, setAct] = useState<{ row: any; what: 'confirm' | 'cancel' } | null>(null);
  const open = (list.data ?? []).filter((x: any) => x.status === 'in_transit');
  const openSum = open.reduce((s: bigint, x: any) => s + toP(x.amount), 0n);
  return (
    <>
      <PageHead kicker="Accounts" title="Cash to bank" sub="Cash leaving the till waits as cash in transit until the bank confirms the deposit, so nothing goes missing between the office and the bank.">
        {can('voucher.create') && <button className="btn btn-primary" onClick={() => setAdd(true)}>Send cash to bank</button>}
      </PageHead>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label="In transit" value={rsShort(fromP(openSum))} warn={open.some((x: any) => x.days > 1)} sub={`${open.length} deposit${open.length === 1 ? '' : 's'} not yet confirmed`} />
      </div>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No cash sent to the bank yet.</Empty> : (
          <table className="t">
            <thead><tr><th>Deposit</th><th>Sent</th><th>From → to</th><th>Carried by</th><th className="num">Amount</th><th>Status</th><th /></tr></thead>
            <tbody>
              {list.data.map((x: any) => (
                <tr key={x.id}>
                  <td>{x.deposit_no}<div className="small muted">{x.sent_entry_no}{x.closed_entry_no ? ` · ${x.closed_entry_no}` : ''}</div></td>
                  <td>{d(x.sent_date)}</td>
                  <td className="small">{x.cash_name} → {x.bank_name}</td>
                  <td>{x.carried_by}{x.slip_no && <div className="small muted">slip {x.slip_no}</div>}</td>
                  <td className="num">{rs(x.amount)}</td>
                  <td>{x.status === 'in_transit' ? <span className={`chip ${x.days > 1 ? 'chip-red' : 'chip-amber'}`}>In transit{x.days > 0 ? ` · ${x.days} day${x.days === 1 ? '' : 's'}` : ''}</span> : x.status === 'confirmed' ? <span className="chip chip-green">At the bank · {d(x.closed_date)}</span> : <span className="chip">Came back</span>}</td>
                  <td>{x.status === 'in_transit' && can('voucher.create') && (
                    <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                      <button className="btn btn-sm btn-primary" onClick={() => setAct({ row: x, what: 'confirm' })}>Bank confirmed</button>
                      <button className="btn btn-sm btn-ghost" onClick={() => setAct({ row: x, what: 'cancel' })}>Came back</button>
                    </div>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {add && <SendCashForm today={me!.businessDate} onClose={() => setAdd(false)} onSaved={list.reload} />}
      {act?.what === 'confirm' && (
        <Confirm title={`${act.row.deposit_no}: bank confirmed?`} confirmLabel="Confirmed" body={<>{rs(act.row.amount)} moves from cash in transit into {act.row.bank_name}.</>}
          onClose={() => setAct(null)} onConfirm={async () => { await api.post(`/api/cash-deposits/${act.row.id}/confirm`, {}); toast('Deposit confirmed'); await list.reload(); }} />
      )}
      {act?.what === 'cancel' && (
        <Confirm title={`${act.row.deposit_no}: cash came back?`} confirmLabel="Back in cash" needComment="Why did it come back?" body={<>{rs(act.row.amount)} returns to {act.row.cash_name}.</>}
          onClose={() => setAct(null)} onConfirm={async (reason) => { await api.post(`/api/cash-deposits/${act.row.id}/cancel`, { reason }); toast('Back in cash'); await list.reload(); }} />
      )}
    </>
  );
}

function SendCashForm({ today, onClose, onSaved }: { today: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const accts = useBanks();
  const cash = (accts.data ?? []).filter((a: any) => a.control === 'cash');
  const banks = (accts.data ?? []).filter((a: any) => a.control === 'bank');
  const [f, setF] = useState({ cashAccountId: '', bankAccountId: '', amount: '', carriedBy: '', slipNo: '', date: today, note: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="Send cash to the bank" onClose={onClose}>
      <div className="form-grid">
        <Field label="From cash"><select className="input" value={f.cashAccountId} onChange={(e) => setF({ ...f, cashAccountId: e.target.value })}><option value="">Choose…</option>{cash.map((a: any) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></Field>
        <Field label="Into bank"><select className="input" value={f.bankAccountId} onChange={(e) => setF({ ...f, bankAccountId: e.target.value })}><option value="">Choose…</option>{banks.map((a: any) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></Field>
        <Field label="Amount (Rs)"><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>
        <Field label="Carried by"><input className="input" value={f.carriedBy} onChange={(e) => setF({ ...f, carriedBy: e.target.value })} placeholder="Name of the person taking it" /></Field>
        <Field label="Deposit slip number (optional)"><input className="input" value={f.slipNo} onChange={(e) => setF({ ...f, slipNo: e.target.value })} /></Field>
        <Field label="Date"><input type="date" className="input" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !f.cashAccountId || !f.bankAccountId || toP(f.amount) <= 0n || f.carriedBy.trim().length < 2} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/cash-deposits', {
              cashAccountId: Number(f.cashAccountId), bankAccountId: Number(f.bankAccountId), amount: fromP(toP(f.amount)), carriedBy: f.carriedBy.trim(),
              slipNo: f.slipNo.trim() || null, date: f.date, note: f.note.trim() || null
            }, key.key());
            toast(`${r.depositNo} in transit`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Send</button>
      </div>
    </Dialog>
  );
}

// ---------------- Expenses ----------------
export function Expenses() {
  const { can, me } = useSession();
  const today = me!.businessDate;
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  const [cat, setCat] = useState('');
  const cats = useApi(() => api.get('/api/expense-categories'), []);
  const list = useApi(() => api.get(`/api/expenses${qs({ from, to, categoryId: cat })}`), [from, to, cat]);
  const [add, setAdd] = useState(false);
  const [manage, setManage] = useState(false);
  const total = (list.data?.byCategory ?? []).reduce((s: bigint, c: any) => s + toP(c.amount), 0n);
  const mains = (cats.data ?? []).filter((c: any) => !c.parent_id && c.active);
  return (
    <>
      <PageHead kicker="Accounts" title="Expenses" sub="Spending by category and sub-category. Each expense is a payment voucher; a wrong one is reversed from the voucher.">
        <input type="date" className="input" style={{ width: 'auto' }} value={from} max={to} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
        <input type="date" className="input" style={{ width: 'auto' }} value={to} min={from} onChange={(e) => setTo(e.target.value)} aria-label="To" />
        <select className="input" style={{ width: 'auto' }} value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category">
          <option value="">All categories</option>
          {mains.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        {can('accounts.manage') && <button className="btn" onClick={() => setManage(true)}>Categories</button>}
        {can('voucher.create') && <button className="btn btn-primary" onClick={() => setAdd(true)}>New expense</button>}
      </PageHead>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : (
        <div className="stack">
          <Panel title={`By category · ${rs(fromP(total), { keepZero: true })}`} pad={false}>
            {!list.data.byCategory.length ? <Empty>No expenses for these dates.</Empty> : (
              <table className="t">
                <thead><tr><th>Category</th><th className="num">Vouchers</th><th className="num">Amount</th><th className="num">Share</th></tr></thead>
                <tbody>{list.data.byCategory.map((c: any) => (
                  <tr key={c.category}><td>{c.category}</td><td className="num">{c.vouchers}</td><td className="num">{rs(c.amount)}</td>
                    <td className="num">{total ? `${Math.round(Number((toP(c.amount) * 1000n) / total) / 10)}%` : '—'}</td></tr>
                ))}</tbody>
              </table>
            )}
          </Panel>
          <Panel title="Expenses" pad={false}>
            {!list.data.rows.length ? <Empty>None.</Empty> : (
              <table className="t">
                <thead><tr><th>Date</th><th>Category</th><th>Narration</th><th>Paid from</th><th className="num">Amount</th><th>Voucher</th></tr></thead>
                <tbody>{list.data.rows.map((v: any) => (
                  <tr key={v.id} className={v.reversed ? 'muted' : ''}><td>{d(v.business_date)}</td><td>{v.category}{v.sub_category && <div className="small muted">{v.sub_category}</div>}</td>
                    <td>{v.narration}</td><td className="small">{v.paid_from}</td><td className="num">{rs(v.amount)}</td>
                    <td><Link to={`/vouchers/${v.id}`}>{v.entry_no}</Link>{v.reversed && <span className="chip"> reversed</span>}</td></tr>
                ))}</tbody>
              </table>
            )}
          </Panel>
        </div>
      )}
      {add && <ExpenseForm cats={cats.data ?? []} today={today} onClose={() => setAdd(false)} onSaved={list.reload} />}
      {manage && <CategoriesDialog cats={cats.data ?? []} onClose={() => setManage(false)} onSaved={cats.reload} />}
    </>
  );
}

function ExpenseForm({ cats, today, onClose, onSaved }: { cats: any[]; today: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const accts = useBanks();
  const [f, setF] = useState({ main: '', sub: '', moneyAccountId: '', amount: '', narration: '', date: today, ref: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const mains = cats.filter((c) => !c.parent_id && c.active);
  const subs = cats.filter((c) => String(c.parent_id) === f.main && c.active);
  const chosen = cats.find((c) => String(c.id) === (f.sub || f.main));
  const money = (accts.data ?? []).find((a: any) => String(a.id) === f.moneyAccountId);
  return (
    <Dialog title="New expense" onClose={onClose}>
      <div className="form-grid">
        <Field label="Category"><select className="input" value={f.main} onChange={(e) => setF({ ...f, main: e.target.value, sub: '' })}><option value="">Choose…</option>{mains.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        {subs.length > 0 && <Field label="Sub-category (optional)"><select className="input" value={f.sub} onChange={(e) => setF({ ...f, sub: e.target.value })}><option value="">—</option>{subs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>}
        <Field label="Paid from"><select className="input" value={f.moneyAccountId} onChange={(e) => setF({ ...f, moneyAccountId: e.target.value })}><option value="">Choose…</option>{(accts.data ?? []).map((a: any) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></Field>
        {money?.control === 'bank' && <Field label="Cheque / transaction number"><input className="input" value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })} /></Field>}
        <Field label="Amount (Rs)"><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>
        <Field label="Date"><input type="date" className="input" value={f.date} max={today} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
      </div>
      <Field label="Narration"><input className="input" value={f.narration} onChange={(e) => setF({ ...f, narration: e.target.value })} placeholder="e.g. WAPDA bill, December" /></Field>
      {chosen && <div className="small muted">Booked to {chosen.account_code} {chosen.account_name}.</div>}
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !chosen || !money || toP(f.amount) <= 0n || f.narration.trim().length < 3 || (money.control === 'bank' && !f.ref.trim())} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/vouchers', {
              kind: 'payment', businessDate: f.date, moneyAccountId: money.id, mode: money.control === 'cash' ? 'cash' : 'online', referenceNo: money.control === 'cash' ? null : f.ref.trim(),
              narration: f.narration.trim(), lines: [{ accountId: chosen.account_id, amount: fromP(toP(f.amount)) }], expenseCategoryId: chosen.id
            }, key.key());
            toast(`${r.entryNo} posted`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Post expense</button>
      </div>
    </Dialog>
  );
}

function CategoriesDialog({ cats, onClose, onSaved }: { cats: any[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const accounts = useApi(() => api.get('/api/accounts').then((a: any[]) => a.filter((x) => x.type === 'expense' && x.postable && x.active)), []);
  const [f, setF] = useState({ name: '', parentId: '', accountId: '' });
  const [err, setErr] = useState<unknown>(null);
  return (
    <Dialog title="Expense categories" onClose={onClose} wide>
      <table className="t">
        <thead><tr><th>Category</th><th>Booked to</th><th /></tr></thead>
        <tbody>{cats.map((c) => (
          <tr key={c.id} className={c.active ? '' : 'muted'}><td>{c.parent_id ? <span className="muted">{c.parent_name} › </span> : null}{c.name}</td><td className="small">{c.account_code} {c.account_name}</td>
            <td><button className="btn btn-sm btn-ghost" onClick={async () => { await api.put(`/api/expense-categories/${c.id}`, { name: c.name, accountId: c.account_id, active: !c.active }); onSaved(); }}>{c.active ? 'Hide' : 'Show'}</button></td></tr>
        ))}</tbody>
      </table>
      <div className="form-grid" style={{ marginTop: 12 }}>
        <Field label="New category name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Under (for a sub-category)"><select className="input" value={f.parentId} onChange={(e) => setF({ ...f, parentId: e.target.value })}><option value="">— main category —</option>{cats.filter((c) => !c.parent_id).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Expense account" hint={f.parentId ? 'Leave empty to use the main category’s' : undefined}><select className="input" value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}><option value="">Choose…</option>{(accounts.data ?? []).map((a: any) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn btn-primary" disabled={f.name.trim().length < 2 || (!f.parentId && !f.accountId)} onClick={async () => {
          setErr(null);
          try {
            await api.post('/api/expense-categories', { name: f.name.trim(), parentId: f.parentId ? Number(f.parentId) : null, accountId: f.accountId ? Number(f.accountId) : null });
            toast('Category added');
            setF({ name: '', parentId: '', accountId: '' });
            onSaved();
          } catch (e) { setErr(e); }
        }}>Add category</button>
      </div>
    </Dialog>
  );
}

// ---------------- Credit cards ----------------
export function Cards() {
  const { can, me } = useSession();
  const list = useApi(() => api.get('/api/finance/cards'), []);
  const [stmt, setStmt] = useState<any>(null);
  return (
    <>
      <PageHead kicker="Finance" title="Credit cards" sub="Card spending is posted to the card's own account; record each month's statement to get a reminder before it is due. Add a card on Bank facilities (type: Credit card).">
        {can('finance.manage') && <Link className="btn" to="/finance/facilities">Add a card</Link>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No credit cards yet.</Empty> : (
          <table className="t">
            <thead><tr><th>Card</th><th className="num">Limit</th><th className="num">Owed now</th><th className="num">Available</th><th>Last statement</th><th className="num">Still to pay</th><th>Due</th><th /></tr></thead>
            <tbody>{list.data.map((c: any) => {
              const left = c.statement_amount ? toP(c.statement_amount) - toP(c.paid_since) : 0n;
              return (
                <tr key={c.id} className={c.active ? '' : 'muted'}>
                  <td><Link to={`/finance/facilities/${c.id}`}>{c.title}</Link><div className="small muted">{c.bank_code}{c.card_last4 ? ` · •••• ${c.card_last4}` : ''} · {c.firm_code}</div></td>
                  <td className="num">{rs(c.sanctioned_limit)}</td>
                  <td className="num">{rs(c.owed, { keepZero: true })}</td>
                  <td className="num" style={toP(c.available) < 0n ? { color: 'var(--red-tx)' } : undefined}>{rs(c.available, { keepZero: true })}</td>
                  <td>{c.statement_date ? <>{d(c.statement_date)} · {rs(c.statement_amount)}</> : '—'}</td>
                  <td className="num">{c.statement_date ? (left > 0n ? rs(fromP(left)) : <span className="chip chip-green">Paid</span>) : '—'}</td>
                  <td>{c.due_date ? <span className={left > 0n && c.days_to_due <= 3 ? 'chip chip-red' : ''}>{d(c.due_date)}</span> : '—'}</td>
                  <td>{can('finance.manage') && c.active && <button className="btn btn-sm" onClick={() => setStmt(c)}>Record statement</button>}</td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
      </Panel>
      {stmt && <StatementForm card={stmt} today={me!.businessDate} onClose={() => setStmt(null)} onSaved={list.reload} />}
    </>
  );
}

function StatementForm({ card, today, onClose, onSaved }: { card: any; today: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ statementDate: today, amount: '', minimumDue: '', dueDate: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`Statement · ${card.title}`} onClose={onClose}>
      <div className="form-grid">
        <Field label="Statement date"><input type="date" className="input" value={f.statementDate} onChange={(e) => setF({ ...f, statementDate: e.target.value })} /></Field>
        <Field label="Statement amount (Rs)"><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>
        <Field label="Minimum due (Rs)"><input className="input num" value={f.minimumDue} onChange={(e) => setF({ ...f, minimumDue: amountInput(e.target.value) })} /></Field>
        <Field label="Pay by"><input type="date" className="input" value={f.dueDate} min={f.statementDate} onChange={(e) => setF({ ...f, dueDate: e.target.value })} /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !f.dueDate || f.amount === ''} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await api.post(`/api/finance/facilities/${card.id}/statements`, { statementDate: f.statementDate, amount: fromP(toP(f.amount || '0')), minimumDue: fromP(toP(f.minimumDue || '0')), dueDate: f.dueDate });
            toast('Statement recorded');
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

// ---------------- Goods returned to the company ----------------
export function PurchaseReturns() {
  const { can, me } = useSession();
  const [params] = useSearchParams();
  const list = useApi(() => api.get('/api/purchases/returns'), []);
  const [add, setAdd] = useState(!!params.get('supplier'));
  return (
    <>
      <PageHead kicker="Purchases" title="Returns to companies" sub="Bags sent back to the company: they leave the store and the company's account is debited at the purchase rate.">
        {can('purchase.create') && <button className="btn btn-primary" onClick={() => setAdd(true)}>Return goods</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No returns yet.</Empty> : (
          <table className="t">
            <thead><tr><th>Return</th><th>Date</th><th>Company</th><th>Product</th><th>From</th><th className="num">Bags</th><th className="num">Rate</th><th className="num">Amount</th><th>Reason</th></tr></thead>
            <tbody>{list.data.map((r: any) => (
              <tr key={r.id}><td>{r.return_no}<div className="small muted">{r.entry_no}{r.order_no ? ` · ${r.order_no}` : ''}</div></td><td>{d(r.business_date)}</td>
                <td><Link to={`/purchases/companies/${r.supplier_id}`}>{r.supplier_name}</Link></td><td>{r.product_name}</td><td>{r.branch_code}</td>
                <td className="num">{r.bags}</td><td className="num">{rs(r.rate)}</td><td className="num">{rs(r.amount)}</td><td className="small">{r.reason}</td></tr>
            ))}</tbody>
          </table>
        )}
      </Panel>
      {add && <ReturnForm supplierId={params.get('supplier')} today={me!.businessDate} onClose={() => setAdd(false)} onSaved={list.reload} />}
    </>
  );
}

function ReturnForm({ supplierId, today, onClose, onSaved }: { supplierId: string | null; today: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const suppliers = useApi(() => api.get('/api/parties?kind=supplier'), []);
  const products = useApi(() => api.get('/api/products'), []);
  const branches = useApi(() => api.get('/api/branches'), []);
  const [f, setF] = useState({ supplierId: supplierId ?? '', companyOrderId: '', productId: '', branchId: '', bags: '', rate: '', reason: '', date: today });
  const orders = useApi(() => (f.supplierId ? api.get(`/api/purchases/orders${qs({ supplierId: f.supplierId })}`) : Promise.resolve([])), [f.supplierId]);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const amount = toP(f.rate || '0') * BigInt(Number(f.bags) || 0);
  return (
    <Dialog title="Return goods to the company" onClose={onClose} wide>
      <div className="form-grid">
        <Field label="Company"><select className="input" value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value, companyOrderId: '' })}><option value="">Choose…</option>{(suppliers.data ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.name_en}</option>)}</select></Field>
        <Field label="Against order (optional)">
          <select className="input" value={f.companyOrderId} onChange={(e) => {
            const o = (orders.data ?? []).find((x: any) => String(x.id) === e.target.value);
            setF({ ...f, companyOrderId: e.target.value, productId: o ? String(o.product_id) : f.productId, rate: o ? o.rate : f.rate });
          }}>
            <option value="">—</option>
            {(orders.data ?? []).map((o: any) => <option key={o.id} value={o.id}>{o.order_no}{o.company_order_no ? ` · CO ${o.company_order_no}` : ''} · {o.product_name}</option>)}
          </select>
        </Field>
        <Field label="Product"><select className="input" value={f.productId} disabled={!!f.companyOrderId} onChange={(e) => setF({ ...f, productId: e.target.value })}><option value="">Choose…</option>{(products.data ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.name_en}</option>)}</select></Field>
        <Field label="From store"><select className="input" value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}><option value="">Choose…</option>{(branches.data ?? []).filter((b: any) => b.active && b.kind !== 'dealer').map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name_en}</option>)}</select></Field>
        <Field label="Bags"><input className="input num" value={f.bags} onChange={(e) => setF({ ...f, bags: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Rate per bag (Rs)" hint={amount > 0n ? `Company debited ${rs(fromP(amount))}` : undefined}><input className="input num" value={f.rate} onChange={(e) => setF({ ...f, rate: amountInput(e.target.value) })} /></Field>
        <Field label="Date"><input type="date" className="input" value={f.date} max={today} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
      </div>
      <Field label="Reason"><input className="input" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder="e.g. Torn bags, wrong product sent" /></Field>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !f.supplierId || !f.productId || !f.branchId || !Number(f.bags) || toP(f.rate || '0') <= 0n || f.reason.trim().length < 3} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/purchases/returns', {
              supplierId: Number(f.supplierId), companyOrderId: f.companyOrderId ? Number(f.companyOrderId) : null, productId: Number(f.productId), branchId: Number(f.branchId),
              bags: Number(f.bags), rate: fromP(toP(f.rate)), businessDate: f.date, reason: f.reason.trim()
            }, key.key());
            toast(`${r.returnNo} posted`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Post return</button>
      </div>
    </Dialog>
  );
}

// ---------------- Books health ----------------
export function BooksHealth() {
  const h = useApi(() => api.get('/api/reports/books-health'), []);
  return (
    <>
      <PageHead kicker="Reports" title="Books health" sub="Each sub-ledger checked against the general ledger, and anything half-done or stuck. Run it before closing a day or a month.">
        <button className="btn" onClick={h.reload}>Check again</button>
      </PageHead>
      {h.loading && !h.data ? <Loading /> : h.error ? <ErrorBox error={h.error} onRetry={h.reload} /> : (
        <Panel pad={false}>
          <div className={`note ${h.data.healthy ? 'note-green' : 'note-amber'}`} style={{ margin: 12 }}>
            {h.data.healthy ? 'Everything agrees.' : `${h.data.checks.filter((c: any) => !c.ok).length} check(s) need attention.`} Checked {dt(new Date().toISOString())}.
          </div>
          <table className="t">
            <thead><tr><th>Check</th><th>Result</th><th>Detail</th></tr></thead>
            <tbody>{h.data.checks.map((c: any) => (
              <tr key={c.key}>
                <td>{c.link ? <Link to={c.link}>{c.title}</Link> : c.title}</td>
                <td>{c.ok ? <span className="chip chip-green">OK</span> : <span className="chip chip-red">Check</span>}</td>
                <td className="small">{c.detail}</td>
              </tr>
            ))}</tbody>
          </table>
        </Panel>
      )}
    </>
  );
}
