// Finance: bank facilities, securities given to companies (BG, security cheque, DCF, pledge), bank charges,
// reminders and the owner's net exposure, per agency. Rules from the AKB master document (Dec 2026).
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { d, dt, rs, rsShort } from '../lib/format';
import { amountInput, fromP, toP } from '../lib/money';
import { useSession } from '../lib/session';
import { Dialog, Empty, ErrorBox, Field, FormError, Kpi, Loading, PageHead, Panel, Seg, useApi, useSubmitKey, useToast } from '../components/ui';

export const FACILITY_LABEL: Record<string, string> = {
  bg_line: 'BG line', rf: 'Running finance (RF)', cf: 'Cash finance (CF)', dcf: 'DCF', pledge: 'Pledge', hypo: 'Hypothecation', card: 'Credit card', other: 'Other'
};
export const SECURITY_LABEL: Record<string, string> = { bg: 'BG', security_cheque: 'Security cheque', dcf: 'DCF', pledge: 'Pledge' };
const STATUS_CLS: Record<string, string> = { active: 'chip-green', returned: '', expired: 'chip-red', encashed: 'chip-red', cancelled: '', bounced: 'chip-red' };
const EVENT_LABEL: Record<string, string> = {
  issued: 'Issued', increase: 'Amount increased', decrease: 'Amount reduced', transfer: 'Funds moved to another dealer code', renewed: 'Renewed',
  margin_in: 'Margin placed', margin_out: 'Margin released', returned: 'Returned / taken back', encashed: 'Encashed by the company',
  expired: 'Expired', cancelled: 'Cancelled', note: 'Note', rolled_over: 'Rolled over (new cheque)', presented: 'Presented by the company', bounced: 'Bounced'
};
export const CHARGE_LABEL: Record<string, string> = {
  bg_commission: 'BG commission', fed: 'FED', markup: 'Markup', handling: 'Handling charges', other: 'Other bank charges'
};
const FUNDED = ['rf', 'cf', 'dcf', 'pledge', 'card'];
const CREDIT_DAYS: [string, string][] = [['', '—'], ['30', '30'], ['45', '45'], ['60', '60'], ['90', '90'], ['180', '180']];

function addDays(date: string, n: number) {
  const x = new Date(`${date}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
/** "0.2" → 2000n (percent × 10,000), so money is never multiplied by a floating-point rate. */
function pctMicro(p: string): bigint {
  const [i, f = ''] = String(p || '0').split('.');
  return BigInt(i || '0') * 10_000n + BigInt((f + '0000').slice(0, 4));
}
const pctInput = (v: string) => {
  const s = v.replace(/[^\d.]/g, '');
  const [i, ...r] = s.split('.');
  return r.length ? `${i}.${r.join('').slice(0, 4)}` : i!;
};

export function Expiry({ date, days }: { date: string | null; days: number | null }) {
  if (!date) return <span className="muted">—</span>;
  const n = days ?? 0;
  const style = n < 0 || n <= 30 ? { color: 'var(--red-tx)', fontWeight: 600 } : n <= 60 ? { color: 'var(--amber-tx)', fontWeight: 600 } : undefined;
  return <span style={style}>{d(date)}<div className="small">{n < 0 ? `expired ${-n} days ago` : n === 0 ? 'today' : `${n} days`}</div></span>;
}

export function useFirms() {
  return useApi(() => api.get('/api/firms'), []);
}

export function FirmPicker({ value, onChange, all = true }: { value: string; onChange: (v: string) => void; all?: boolean }) {
  const firms = useFirms();
  return (
    <select className="input" style={{ width: 'auto' }} value={value} onChange={(e) => onChange(e.target.value)} aria-label="Agency">
      {all && <option value="">All agencies</option>}
      {(firms.data ?? []).filter((f: any) => f.active || String(f.id) === value).map((f: any) => <option key={f.id} value={f.id}>{f.code} · {f.name}</option>)}
    </select>
  );
}

// ---------------------------------------------------------------------------
export function FinanceOverview() {
  const o = useApi(() => api.get('/api/finance/overview'), []);
  if (o.loading && !o.data) return <Loading />;
  if (o.error) return <ErrorBox error={o.error} onRetry={o.reload} />;
  const x = o.data;
  const rows: [string, string, boolean][] = [
    ['guarantees', 'Guarantees outstanding', false],
    ['securityCheques', 'Security cheques given', false],
    ['fundedUsed', 'RF, CF, DCF and pledge used', false],
    ['freeGuarantees', 'Less: free guarantees (nothing drawn)', true],
    ['margin', 'Less: margin money held', true],
    ['freeBalance', 'Less: cash and bank balances', true]
  ];
  return (
    <>
      <PageHead kicker="Finance" title="Banks, guarantees and exposure" sub={`As of ${d(x.asOf)}. Every figure is worked out from the facilities, securities and books.`}>
        <Link className="btn" to="/finance/facilities">Facilities</Link>
        <Link className="btn" to="/finance/securities">Securities</Link>
        <Link className="btn btn-primary" to="/finance/alerts">Reminders{x.alerts.today ? ` (${x.alerts.today})` : ''}</Link>
      </PageHead>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label="Net liabilities, all agencies" value={rsShort(x.total.netLiabilities)} sub="as the BANK sheet works it out" />
        <Kpi label="Guarantees outstanding" value={rsShort(x.total.guarantees)} sub={`free ${rsShort(x.total.freeGuarantees)}`} />
        <Kpi label="Margin money held" value={rsShort(x.total.margin)} sub="earns nothing" />
        <Kpi label="Reminders today" value={String(x.alerts.today)} sub={`${x.alerts.urgent} urgent · ${x.alerts.total} open`} warn={x.alerts.urgent > 0} to="/finance/alerts" />
      </div>
      <div className="stack">
        <Panel title="Net liabilities by agency" pad={false}>
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th />{x.firms.map((f: any) => <th key={f.firmId} className="num">{f.firmCode}</th>)}<th className="num">All</th></tr></thead>
              <tbody>
                {rows.map(([k, label, less]) => (
                  <tr key={k}>
                    <td>{label}</td>
                    {x.firms.map((f: any) => <td key={f.firmId} className="num">{toP(f[k]) ? `${less ? '−' : ''}${rs(f[k])}` : '—'}</td>)}
                    <td className="num">{toP(x.total[k]) ? `${less ? '−' : ''}${rs(x.total[k])}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td><strong>Net liabilities</strong></td>
                  {x.firms.map((f: any) => <td key={f.firmId} className="num"><strong>{rs(f.netLiabilities, { keepZero: true })}</strong></td>)}
                  <td className="num"><strong>{rs(x.total.netLiabilities, { keepZero: true })}</strong></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </Panel>
        <Panel title="By bank" pad={false}>
          {!x.banks.length ? <Empty>No facilities yet. Add them under Facilities.</Empty> : (
            <div className="table-wrap">
              <table className="t">
                <thead><tr><th>Bank</th><th>Agency</th><th className="num">Sanctioned limits</th><th className="num">RF / CF / DCF used</th><th className="num">Guarantees</th><th className="num">Margin held</th><th>Next facility expiry</th></tr></thead>
                <tbody>
                  {x.banks.map((b: any) => (
                    <tr key={`${b.bank_id}-${b.firm_id}`}>
                      <td>{b.bank_name} <span className="muted small">{b.bank_code}</span></td><td>{b.firm_code}</td>
                      <td className="num">{rs(b.limits, { keepZero: true })}</td><td className="num">{toP(b.funded_used) ? rs(b.funded_used) : '—'}</td>
                      <td className="num">{toP(b.guarantees) ? rs(b.guarantees) : '—'}</td><td className="num">{toP(b.margin_held) ? rs(b.margin_held) : '—'}</td>
                      <td>{b.next_expiry ? <Expiry date={b.next_expiry} days={daysBetween(x.asOf, b.next_expiry)} /> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        <Panel title="Sold ahead of purchase" pad={false}>
          {!x.soldAhead.length ? <Empty>Every bag sold is in stock or on order with a company.</Empty> : (
            <table className="t">
              <thead><tr><th>Product</th><th className="num">Sold, not sent</th><th className="num">In stock</th><th className="num">On company orders</th><th className="num">Still to buy</th><th className="num">Value at average OG rate</th></tr></thead>
              <tbody>
                {x.soldAhead.map((p: any) => (
                  <tr key={p.product_id}>
                    <td>{p.name_en}</td><td className="num">{p.sold_not_sent}</td><td className="num">{p.on_hand}</td><td className="num">{p.on_order}</td>
                    <td className="num" style={{ color: 'var(--amber-tx)', fontWeight: 600 }}>{p.ahead}</td>
                    <td className="num">{p.avg_rate ? rs(fromP(toP(p.avg_rate) * BigInt(p.ahead))) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
export function FinanceAlerts() {
  const a = useApi(() => api.get('/api/finance/alerts'), []);
  const [view, setView] = useState<'today' | 'all'>('today');
  const rows: any[] = (a.data ?? []).filter((x: any) => view === 'all' || x.remindToday);
  const LEVEL: Record<string, [string, string]> = { urgent: ['Urgent', 'chip-red'], warn: ['Soon', 'chip-amber'], info: ['Coming up', ''] };
  return (
    <>
      <PageHead kicker="Finance" title="Reminders"
        sub="Guarantee expiry: weekly from two months, daily in the last month. Facility renewal: at two months and one month, every other day, daily in the last two weeks. Company and bank payments: daily from 15 days before. Dealer codes over their security and facilities over limit: every day.">
        <Seg value={view} options={[['today', 'Due today'], ['all', 'All open']]} onChange={setView} />
      </PageHead>
      <Panel pad={false}>
        {a.loading && !a.data ? <Loading /> : a.error ? <ErrorBox error={a.error} onRetry={a.reload} /> : !rows.length ? <Empty>{view === 'today' ? 'Nothing to chase today.' : 'No open reminders.'}</Empty> : (
          <table className="t">
            <thead><tr><th /><th>Reminder</th><th>Agency</th><th>Date</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {rows.map((x) => {
                const [label, cls] = LEVEL[x.level] ?? [x.level, ''];
                return (
                  <tr key={x.key}>
                    <td><span className={`chip ${cls}`}>{label}</span></td>
                    <td><Link to={x.link}>{x.title}</Link><div className="small muted">{x.detail}</div></td>
                    <td>{x.firm ?? '—'}</td>
                    <td>{x.date ? d(x.date) : '—'}</td>
                    <td className="num">{x.amount ? rs(x.amount) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>
    </>
  );
}

// ---------------------------------------------------------------------------
export function Facilities() {
  const { can } = useSession();
  const nav = useNavigate();
  const [firm, setFirm] = useState('');
  const list = useApi(() => api.get(`/api/finance/facilities${qs({ firmId: firm })}`), [firm]);
  const [add, setAdd] = useState(false);
  return (
    <>
      <PageHead kicker="Finance" title="Bank facilities" sub="What each bank has sanctioned to each agency. Limits change every quarter; each revision is kept.">
        <FirmPicker value={firm} onChange={setFirm} />
        {can('finance.manage') && <button className="btn btn-primary" onClick={() => setAdd(true)}>Add facility</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data.length ? <Empty>No facilities yet.</Empty> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Facility</th><th>Agency</th><th>Type</th><th className="num">Limit</th><th className="num">Used</th><th className="num">Available</th><th>Expiry</th><th>Rate</th></tr></thead>
              <tbody>
                {list.data.map((f: any) => (
                  <tr key={f.id} className={f.active ? '' : 'muted'} style={{ cursor: 'pointer' }} onClick={() => nav(`/finance/facilities/${f.id}`)}>
                    <td><Link to={`/finance/facilities/${f.id}`} onClick={(e) => e.stopPropagation()}>{f.title}</Link><div className="small muted">{f.bank_name}{f.offer_letter_ref ? ` · ${f.offer_letter_ref}` : ''}</div></td>
                    <td>{f.firm_code}</td>
                    <td className="small">{FACILITY_LABEL[f.kind]}{f.tenor_days ? ` · ${f.tenor_days} days` : ''}</td>
                    <td className="num">{rs(f.sanctioned_limit, { keepZero: true })}</td>
                    <td className="num">{f.kind === 'hypo' ? '—' : rs(f.used, { keepZero: true })}</td>
                    <td className="num" style={toP(f.available) < 0n ? { color: 'var(--red-tx)', fontWeight: 600 } : undefined}>{f.kind === 'hypo' ? '—' : rs(f.available, { keepZero: true })}</td>
                    <td><Expiry date={f.expiry_date} days={f.days_to_expiry} /></td>
                    <td className="small">{f.kibor_pct || f.spread_pct ? `KIBOR ${f.kibor_pct ?? '—'} + ${f.spread_pct ?? '0'}%` : f.bg_commission_pct ? `${f.bg_commission_pct}% a quarter` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {add && <FacilityForm onClose={() => setAdd(false)} onSaved={(id) => nav(`/finance/facilities/${id}`)} />}
    </>
  );
}

function FacilityForm({ facility, onClose, onSaved }: { facility?: any; onClose: () => void; onSaved: (id: number) => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const banks = useApi(() => api.get('/api/finance/banks'), []);
  const [f, setF] = useState({
    firmId: facility ? String(facility.firm_id) : '', bankId: facility ? String(facility.bank_id) : '', kind: (facility?.kind ?? 'bg_line') as string,
    title: facility?.title ?? '', offerLetterRef: facility?.offer_letter_ref ?? '', sanctionedLimit: '', startDate: facility?.start_date ?? '',
    expiryDate: facility?.expiry_date ?? '', tenorDays: facility?.tenor_days ? String(facility.tenor_days) : '', kiborPct: facility?.kibor_pct ?? '',
    spreadPct: facility?.spread_pct ?? '', bgCommissionPct: facility?.bg_commission_pct ?? '', terms: facility?.terms ?? '', active: facility?.active ?? true
  });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const s = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const funded = FUNDED.includes(f.kind);
  return (
    <Dialog title={facility ? `Edit ${facility.title}` : 'Add bank facility'} onClose={onClose} wide>
      <div className="form-grid">
        {!facility && <Field label="Agency"><FirmPicker value={f.firmId} onChange={(v) => setF({ ...f, firmId: v })} all={false} /></Field>}
        <Field label="Bank">
          <select className="input" value={f.bankId} onChange={s('bankId')}>
            <option value="">Choose…</option>
            {(banks.data ?? []).map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </Field>
        {!facility && (
          <Field label="Type" hint={funded ? 'Funded: the bank puts money in. It gets its own account under Bank borrowings.' : f.kind === 'bg_line' ? 'Guarantees issued under it use the limit' : undefined}>
            <select className="input" value={f.kind} onChange={s('kind')}>
              {Object.entries(FACILITY_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </Field>
        )}
        <Field label="Name" hint="Leave empty for bank + type"><input className="input" value={f.title} onChange={s('title')} /></Field>
        <Field label="Facility offer letter (FOL / BFL)"><input className="input" value={f.offerLetterRef} onChange={s('offerLetterRef')} /></Field>
        {!facility && <Field label="Sanctioned limit (Rs)"><input className="input num" value={f.sanctionedLimit} onChange={(e) => setF({ ...f, sanctionedLimit: amountInput(e.target.value) })} /></Field>}
        <Field label="Start date"><input type="date" className="input" value={f.startDate} onChange={s('startDate')} /></Field>
        <Field label="Expiry date" hint="Renewal reminders start two months before"><input type="date" className="input" value={f.expiryDate} onChange={s('expiryDate')} /></Field>
        {f.kind === 'card' && !facility && <Field label="Card number, last 4 digits"><input className="input num" maxLength={4} value={(f as any).cardLast4 ?? ''} onChange={(e) => setF({ ...f, cardLast4: e.target.value.replace(/\D/g, '').slice(0, 4) } as any)} /></Field>}
        {(f.kind === 'dcf' || (funded && f.kind !== 'card')) && <Field label="Tenor (days)" hint="DCF: days until AKB repays the bank"><input className="input num" value={f.tenorDays} onChange={(e) => setF({ ...f, tenorDays: e.target.value.replace(/\D/g, '') })} /></Field>}
        {funded && f.kind !== 'card' && <Field label="3-month KIBOR (%)"><input className="input num" value={f.kiborPct} onChange={(e) => setF({ ...f, kiborPct: pctInput(e.target.value) })} /></Field>}
        {funded && f.kind !== 'card' && <Field label="Bank spread (%)"><input className="input num" value={f.spreadPct} onChange={(e) => setF({ ...f, spreadPct: pctInput(e.target.value) })} /></Field>}
        {f.kind === 'bg_line' && <Field label="BG commission (% a quarter)" hint="e.g. 0.2"><input className="input num" value={f.bgCommissionPct} onChange={(e) => setF({ ...f, bgCommissionPct: pctInput(e.target.value) })} /></Field>}
        {facility && <Field label="Status"><select className="input" value={f.active ? 'y' : 'n'} onChange={(e) => setF({ ...f, active: e.target.value === 'y' })}><option value="y">Active</option><option value="n">Closed</option></select></Field>}
      </div>
      <Field label="Terms of the deal" hint="Anything specific agreed with the bank: early repayment, late charges, cost of capital"><textarea className="input" rows={3} value={f.terms} onChange={s('terms')} /></Field>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !f.bankId || (!facility && (!f.firmId || f.sanctionedLimit === ''))} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const body: any = {
              bankId: Number(f.bankId), title: f.title.trim() || null, offerLetterRef: f.offerLetterRef.trim() || null,
              startDate: f.startDate || null, expiryDate: f.expiryDate || null, tenorDays: f.tenorDays ? Number(f.tenorDays) : null,
              kiborPct: f.kiborPct || null, spreadPct: f.spreadPct || null, bgCommissionPct: f.bgCommissionPct || null, terms: f.terms.trim() || null
            };
            if (facility) {
              await api.put(`/api/finance/facilities/${facility.id}`, { ...body, active: f.active }, key.key());
              toast('Facility saved');
              onSaved(facility.id);
            } else {
              const r = await api.post('/api/finance/facilities', { ...body, firmId: Number(f.firmId), kind: f.kind, sanctionedLimit: fromP(toP(f.sanctionedLimit)), cardLast4: f.kind === 'card' ? (f as any).cardLast4 || null : null }, key.key());
              toast('Facility added');
              onSaved(r.id);
            }
            key.renew();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

export function FacilityDetail() {
  const { id } = useParams();
  const { can, me } = useSession();
  const f = useApi(() => api.get(`/api/finance/facilities/${id}`), [id]);
  const [dialog, setDialog] = useState<null | 'edit' | 'limit' | 'charge'>(null);
  const [chargeInit, setChargeInit] = useState<any>(null);
  const [calc, setCalc] = useState({ from: `${me!.businessDate.slice(0, 7)}-01`, to: me!.businessDate, rate: '' });
  const [markup, setMarkup] = useState<any>(null);
  const [calcErr, setCalcErr] = useState<unknown>(null);
  if (f.loading && !f.data) return <Loading />;
  if (f.error) return <ErrorBox error={f.error} onRetry={f.reload} />;
  const x = f.data;
  const funded = !!x.account_id;
  return (
    <>
      <PageHead kicker={`${FACILITY_LABEL[x.kind]} · ${x.firm_code}`} title={x.title} sub={<>{x.bank_name}{x.offer_letter_ref ? ` · ${x.offer_letter_ref}` : ''}{x.account_code ? ` · ledger account ${x.account_code}` : ''}{!x.active && ' · closed'}</>}>
        {can('finance.manage') && <button className="btn" onClick={() => setDialog('edit')}>Edit</button>}
        {can('finance.manage') && <button className="btn" onClick={() => setDialog('limit')}>Revise limit</button>}
        {can('finance.manage') && <button className="btn btn-primary" onClick={() => { setChargeInit({ facilityId: x.id }); setDialog('charge'); }}>Record bank charge</button>}
      </PageHead>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label="Sanctioned limit" value={rsShort(x.sanctioned_limit)} sub={x.kind === 'bg_line' ? `${x.securities} guarantees under it` : FACILITY_LABEL[x.kind]} />
        <Kpi label="Used" value={x.kind === 'hypo' ? '—' : rsShort(x.used)} sub={funded ? 'owed to the bank' : x.kind === 'bg_line' ? 'guarantees issued' : ''} />
        <Kpi label="Available" value={x.kind === 'hypo' ? '—' : rsShort(x.available)} warn={toP(x.available) < 0n} sub={toP(x.available) < 0n ? 'over the limit' : ''} />
        <div className="kpi"><div className="label">Expiry</div><div className="value" style={{ fontSize: 20 }}><Expiry date={x.expiry_date} days={x.days_to_expiry} /></div></div>
      </div>
      <div className="stack">
        {(x.terms || x.ratePct || x.tenor_days || x.bg_commission_pct) && (
          <Panel title="Terms">
            <div className="form-grid small">
              {x.ratePct && <div><div className="muted">Markup rate</div>KIBOR {x.kibor_pct ?? '—'}% + spread {x.spread_pct ?? '0'}% = {x.ratePct}%</div>}
              {x.tenor_days && <div><div className="muted">Tenor</div>{x.tenor_days} days</div>}
              {x.bg_commission_pct && <div><div className="muted">BG commission</div>{x.bg_commission_pct}% a quarter</div>}
              {x.start_date && <div><div className="muted">Since</div>{d(x.start_date)}</div>}
            </div>
            {x.terms && <p className="small" style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>{x.terms}</p>}
          </Panel>
        )}
        {funded && (
          <Panel title="Markup calculator" actions={<span className="small muted">Each day's balance × (KIBOR + spread) ÷ 365</span>}>
            <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <Field label="From"><input type="date" className="input" value={calc.from} onChange={(e) => setCalc({ ...calc, from: e.target.value })} /></Field>
              <Field label="To"><input type="date" className="input" value={calc.to} onChange={(e) => setCalc({ ...calc, to: e.target.value })} /></Field>
              <Field label="Rate (%)"><input className="input num" style={{ width: 100 }} placeholder={x.ratePct ?? ''} value={calc.rate} onChange={(e) => setCalc({ ...calc, rate: pctInput(e.target.value) })} /></Field>
              <button className="btn" onClick={async () => {
                setCalcErr(null);
                try { setMarkup(await api.get(`/api/finance/facilities/${x.id}/markup${qs({ from: calc.from, to: calc.to, ratePct: calc.rate || undefined })}`)); } catch (e) { setCalcErr(e); setMarkup(null); }
              }}>Work out</button>
              {markup && (
                <div className="totals" style={{ margin: 0 }}>
                  <div><span>{markup.days} days · average {rs(markup.averageBalance)} at {markup.ratePct}%</span><strong>{rs(markup.markup, { keepZero: true })}</strong></div>
                </div>
              )}
              {markup && toP(markup.markup) > 0n && can('finance.manage') && (
                <button className="btn btn-primary" onClick={() => { setChargeInit({ facilityId: x.id, kind: 'markup', amount: markup.markup, periodFrom: markup.from, periodTo: markup.to }); setDialog('charge'); }}>Record as markup</button>
              )}
            </div>
            <FormError error={calcErr} />
          </Panel>
        )}
        {funded && x.tenor_days && (
          <Panel title="Drawdowns to repay" pad={false}>
            {!x.drawdowns.length ? <Empty>Nothing outstanding.</Empty> : (
              <table className="t">
                <thead><tr><th>Entry</th><th>Date</th><th>For</th><th className="num">Amount</th><th className="num">Outstanding</th><th>Due back</th></tr></thead>
                <tbody>
                  {x.drawdowns.map((dd: any) => (
                    <tr key={dd.entryId}>
                      <td><Link to={`/ledger/journals/${dd.entryId}`}>{dd.entryNo}</Link></td><td>{d(dd.date)}</td><td className="small">{dd.narration}</td>
                      <td className="num">{rs(dd.amount)}</td><td className="num">{rs(dd.outstanding)}</td><td><Expiry date={dd.dueDate} days={dd.daysLeft} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="small muted" style={{ padding: '8px 12px' }}>The bank paying a company is a payment voucher in DCF mode from this facility. Repaying the bank is a payment voucher whose line is this facility's account. Repayments clear the oldest drawdown first.</div>
          </Panel>
        )}
        {x.kind === 'bg_line' && <SecurityTable title="Guarantees under this line" rows={x.securities} />}
        {funded && (
          <Panel title="Ledger" pad={false}>
            {!x.ledger.length ? <Empty>No entries yet.</Empty> : (
              <div className="table-wrap" style={{ maxHeight: 420, overflow: 'auto' }}>
                <table className="t">
                  <thead><tr><th>Date</th><th>Entry</th><th>Narration</th><th className="num">Repaid</th><th className="num">Drawn</th><th className="num">Owed</th></tr></thead>
                  <tbody>
                    {x.ledger.map((l: any, i: number) => (
                      <tr key={i}><td>{d(l.business_date)}</td><td><Link to={`/ledger/journals/${l.entry_id}`}>{l.entry_no}</Link></td><td className="small">{l.narration}</td>
                        <td className="num">{toP(l.debit) ? rs(l.debit) : ''}</td><td className="num">{toP(l.credit) ? rs(l.credit) : ''}</td><td className="num">{rs(l.balance, { keepZero: true })}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        )}
        <div className="grid2">
          <Panel title="Limit history" pad={false}>
            <table className="t">
              <thead><tr><th>From</th><th className="num">Limit</th><th>Note</th></tr></thead>
              <tbody>{x.limits.map((l: any, i: number) => <tr key={i}><td>{d(l.effective_date)}</td><td className="num">{rs(l.new_limit, { keepZero: true })}</td><td className="small">{l.note ?? ''} <span className="muted">· {l.created_by_name}</span></td></tr>)}</tbody>
            </table>
          </Panel>
          <ChargesTable rows={x.charges} />
        </div>
      </div>
      {dialog === 'edit' && <FacilityForm facility={x} onClose={() => setDialog(null)} onSaved={() => void f.reload()} />}
      {dialog === 'limit' && <LimitForm facility={x} onClose={() => setDialog(null)} onSaved={() => void f.reload()} />}
      {dialog === 'charge' && <ChargeForm init={chargeInit} facility={x} onClose={() => setDialog(null)} onSaved={() => void f.reload()} />}
    </>
  );
}

function LimitForm({ facility, onClose, onSaved }: { facility: any; onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const key = useSubmitKey();
  const [f, setF] = useState({ effectiveDate: me!.businessDate, newLimit: '', note: '' });
  const [err, setErr] = useState<unknown>(null);
  return (
    <Dialog title={`Revise limit · ${facility.title}`} onClose={onClose}>
      <div className="form-grid">
        <Field label="Effective from"><input type="date" className="input" value={f.effectiveDate} onChange={(e) => setF({ ...f, effectiveDate: e.target.value })} /></Field>
        <Field label="New limit (Rs)" hint={`Now ${rs(facility.sanctioned_limit, { keepZero: true })}`}><input className="input num" autoFocus value={f.newLimit} onChange={(e) => setF({ ...f, newLimit: amountInput(e.target.value) })} /></Field>
        <Field label="Note"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="e.g. Quarterly review, FOL 12/2026" /></Field>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={f.newLimit === ''} onClick={async () => {
          try {
            await api.post(`/api/finance/facilities/${facility.id}/limit`, { effectiveDate: f.effectiveDate, newLimit: fromP(toP(f.newLimit)), note: f.note.trim() || null }, key.key());
            key.renew();
            onSaved();
            onClose();
          } catch (e) { setErr(e); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

function ChargesTable({ rows }: { rows: any[] }) {
  return (
    <Panel title="Bank charges" pad={false}>
      {!rows.length ? <Empty>No charges recorded.</Empty> : (
        <table className="t">
          <thead><tr><th>Date</th><th>Charge</th><th>Period</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id} className={c.reversed ? 'muted' : ''}>
                <td>{d(c.charge_date)}<div className="small muted">{c.entry_no}</div></td><td>{CHARGE_LABEL[c.kind]}{c.reversed && <span className="chip chip-red" style={{ marginLeft: 6 }}>Reversed</span>}</td>
                <td className="small">{c.period_from ? `${d(c.period_from)} – ${d(c.period_to)}` : '—'}</td><td className="num">{rs(c.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

/** Bank charges: BG commission = amount × rate a quarter × quarters, FED on it, markup, handling (answer 24). */
function ChargeForm({ init, facility, security, onClose, onSaved }: { init: any; facility?: any; security?: any; onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const accounts = useApi(() => api.get('/api/accounts'), []);
  const [f, setF] = useState({
    kind: (init?.kind ?? (security ? 'bg_commission' : facility?.kind === 'bg_line' ? 'bg_commission' : facility && FUNDED.includes(facility.kind) ? 'markup' : 'handling')) as string,
    chargeDate: me!.businessDate, periodFrom: init?.periodFrom ?? me!.businessDate, periodTo: init?.periodTo ?? addDays(me!.businessDate, 89),
    amount: init?.amount ?? '', moneyAccountId: '', bankReference: '', note: '', withFed: !init?.kind || init.kind === 'bg_commission',
    fedPct: '16', quarters: '1', ratePct: security?.commission_pct ?? facility?.bg_commission_pct ?? ''
  });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const all: any[] = accounts.data ?? [];
  const byId = useMemo(() => new Map(all.map((a) => [a.id, a])), [accounts.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const firmId = facility?.firm_id ?? security?.firm_id;
  const choices = all.filter((a) => a.active && a.postable && (a.firm_id == null || a.firm_id === firmId) &&
    (['cash', 'bank'].includes(a.control) || (a.type === 'liability' && byId.get(a.parent_id)?.code === '2200')));
  useEffect(() => {
    if (!f.moneyAccountId && f.kind === 'markup' && facility?.account_id) setF((x) => ({ ...x, moneyAccountId: String(facility.account_id) }));
  }, [accounts.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const base = security?.amount ?? facility?.sanctioned_limit;
  const calc = f.kind === 'bg_commission' && base && f.ratePct ? (toP(base) * pctMicro(f.ratePct) * BigInt(Number(f.quarters) || 0) + 500_000n) / 1_000_000n : null;
  const fed = f.withFed && f.kind !== 'fed' && toP(f.amount) > 0n ? (toP(f.amount) * pctMicro(f.fedPct) + 500_000n) / 1_000_000n : 0n;
  return (
    <Dialog title={`Record bank charge${security ? ` · ${SECURITY_LABEL[security.kind]} ${security.bank_ref_no ?? ''}` : facility ? ` · ${facility.title}` : ''}`} onClose={onClose} wide>
      <div className="seg-wrap"><Seg value={f.kind} options={Object.entries(CHARGE_LABEL) as [string, string][]} onChange={(v) => setF({ ...f, kind: v, withFed: v === 'bg_commission' || v === 'handling' })} /></div>
      <div className="form-grid" style={{ marginTop: 12 }}>
        <Field label="Date charged"><input type="date" className="input" value={f.chargeDate} onChange={(e) => setF({ ...f, chargeDate: e.target.value })} /></Field>
        <Field label="Period from"><input type="date" className="input" value={f.periodFrom} onChange={(e) => setF({ ...f, periodFrom: e.target.value })} /></Field>
        <Field label="Period to"><input type="date" className="input" value={f.periodTo} onChange={(e) => setF({ ...f, periodTo: e.target.value })} /></Field>
        {f.kind === 'bg_commission' && base && (
          <>
            <Field label="Rate (% a quarter)"><input className="input num" value={f.ratePct} onChange={(e) => setF({ ...f, ratePct: pctInput(e.target.value) })} placeholder="0.2" /></Field>
            <Field label="Quarters"><input className="input num" value={f.quarters} onChange={(e) => setF({ ...f, quarters: e.target.value.replace(/\D/g, '') })} /></Field>
          </>
        )}
        <Field label="Amount (Rs)" hint={calc !== null ? <>Worked out: {rs(base)} × {f.ratePct}% × {f.quarters} = <button type="button" className="btn btn-sm btn-ghost" onClick={() => setF({ ...f, amount: fromP(calc) })}>{rs(fromP(calc), { keepZero: true })}</button></> : 'As the bank charged it'}>
          <input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} />
        </Field>
        <Field label={f.kind === 'markup' ? 'Debited from (or added to the facility)' : 'Debited from'}>
          <select className="input" value={f.moneyAccountId} onChange={(e) => setF({ ...f, moneyAccountId: e.target.value })}>
            <option value="">Choose…</option>
            {choices.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}{a.firm_code ? ` · ${a.firm_code}` : ''}</option>)}
          </select>
        </Field>
        <Field label="Bank reference"><input className="input" value={f.bankReference} onChange={(e) => setF({ ...f, bankReference: e.target.value })} /></Field>
      </div>
      {f.kind !== 'fed' && (
        <label className="row small" style={{ gap: 6, marginTop: 8 }}>
          <input type="checkbox" checked={f.withFed} onChange={(e) => setF({ ...f, withFed: e.target.checked })} /> Also record FED at
          <input className="input num" style={{ width: 70 }} value={f.fedPct} onChange={(e) => setF({ ...f, fedPct: pctInput(e.target.value) })} />%
          {fed > 0n && <strong>= {rs(fromP(fed), { keepZero: true })}</strong>}
        </label>
      )}
      <div className="small muted" style={{ marginTop: 6 }}>Booked as an expense in the July–June year of the charge date.</div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || toP(f.amount) <= 0n || !f.moneyAccountId} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post('/api/finance/charges', {
              kind: f.kind, facilityId: facility?.id ?? init?.facilityId ?? null, securityId: security?.id ?? init?.securityId ?? null,
              chargeDate: f.chargeDate, periodFrom: f.periodFrom || null, periodTo: f.periodTo || null, amount: fromP(toP(f.amount)),
              moneyAccountId: Number(f.moneyAccountId), bankReference: f.bankReference.trim() || null, note: f.note.trim() || null,
              fedPct: f.withFed && f.kind !== 'fed' ? f.fedPct : null
            }, key.key());
            key.renew();
            toast(`${CHARGE_LABEL[f.kind]} ${r.entryNo}${r.fed ? ` + FED ${r.fed.entryNo}` : ''} posted`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Post {rs(fromP(toP(f.amount) + fed), { keepZero: true })}</button>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
function SecurityTable({ title, rows }: { title: string; rows: any[] }) {
  const nav = useNavigate();
  return (
    <Panel title={title} pad={false}>
      {!rows.length ? <Empty>None.</Empty> : (
        <div className="table-wrap">
          <table className="t">
            <thead><tr><th>Security</th><th>Company · dealer code</th><th>Agency</th><th className="num">Amount</th><th className="num">Used</th><th className="num">Committed</th><th className="num">Available</th><th>Expiry</th><th>Status</th></tr></thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id} className={s.status === 'active' ? '' : 'muted'} style={{ cursor: 'pointer' }} onClick={() => nav(`/finance/securities/${s.id}`)}>
                  <td><Link to={`/finance/securities/${s.id}`} onClick={(e) => e.stopPropagation()}>{SECURITY_LABEL[s.kind]} {s.bank_ref_no ?? `#${s.id}`}</Link>
                    <div className="small muted">{[s.bank_code, s.company_ref_no && `sys ${s.company_ref_no}`, s.cheque_pool_no && `pool ${s.cheque_pool_no}`].filter(Boolean).join(' · ')}</div></td>
                  <td>{s.supplier_name}<div className="small muted">{s.dealer_code ? `${s.dealer_code}${s.district ? ` · ${s.district}` : ''}` : 'no dealer code'}</div></td>
                  <td>{s.firm_code}</td>
                  <td className="num">{rs(s.amount)}{s.margin_pct && <div className="small muted">margin {s.margin_pct}%</div>}</td>
                  <td className="num">{toP(s.used) ? rs(s.used) : '—'}</td>
                  <td className="num">{toP(s.committed) ? rs(s.committed) : '—'}</td>
                  <td className="num" style={toP(s.available) < 0n ? { color: 'var(--red-tx)', fontWeight: 600 } : undefined}>{rs(s.available, { keepZero: true })}</td>
                  <td><Expiry date={s.expiry_date} days={s.days_to_expiry} /></td>
                  <td><span className={`chip ${STATUS_CLS[s.status] ?? ''}`}>{s.status}</span>{s.credit_days ? <div className="small muted">{s.credit_days} credit days</div> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export function Securities() {
  const { can } = useSession();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const firm = sp.get('firm') ?? '';
  const kind = sp.get('kind') ?? '';
  const status = sp.get('status') ?? 'active';
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const list = useApi(() => api.get(`/api/finance/securities${qs({ firmId: firm, kind, status })}`), [firm, kind, status]);
  const [add, setAdd] = useState(false);
  const rows: any[] = list.data ?? [];
  const total = rows.filter((r) => r.status === 'active').reduce((s, r) => s + toP(r.amount), 0n);
  const avail = rows.filter((r) => r.status === 'active').reduce((s, r) => s + toP(r.available), 0n);
  return (
    <>
      <PageHead kicker="Finance" title="Securities given to companies" sub="Bank guarantees, security cheques, DCF and pledges. A BG revolves: paying a company invoice makes that amount available again.">
        {can('finance.manage') && <button className="btn btn-primary" onClick={() => setAdd(true)}>Add security</button>}
      </PageHead>
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
        <FirmPicker value={firm} onChange={(v) => set('firm', v)} />
        <Seg value={kind} options={[['', 'All types'], ['bg', 'BG'], ['security_cheque', 'Cheques'], ['dcf', 'DCF'], ['pledge', 'Pledge']]} onChange={(v) => set('kind', v)} />
        <Seg value={status} options={[['active', 'Active'], ['all', 'All']]} onChange={(v) => set('status', v === 'active' ? '' : v)} />
        <span className="spacer" />
        <span className="small muted">{rows.length} shown · {rs(fromP(total), { keepZero: true })} active · {rs(fromP(avail), { keepZero: true })} available</span>
      </div>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : <SecurityTable title="Securities" rows={rows} />}
      {add && <SecurityForm onClose={() => setAdd(false)} onSaved={(id) => nav(`/finance/securities/${id}`)} />}
    </>
  );
}

function SecurityForm({ security, onClose, onSaved }: { security?: any; onClose: () => void; onSaved: (id: number) => void }) {
  const { me } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const banks = useApi(() => api.get('/api/finance/banks'), []);
  const codes = useApi(() => api.get('/api/purchases/dealer-codes'), []);
  const facilities = useApi(() => api.get('/api/finance/facilities?active=true'), []);
  const money = useApi(() => api.get('/api/money-accounts'), []);
  const e0 = security ?? {};
  const [f, setF] = useState({
    firmId: e0.firm_id ? String(e0.firm_id) : '', kind: (e0.kind ?? 'bg') as string, supplierId: e0.supplier_id ? String(e0.supplier_id) : '',
    dealerCodeId: e0.dealer_code_id ? String(e0.dealer_code_id) : '', facilityId: e0.facility_id ? String(e0.facility_id) : '',
    bankId: e0.bank_id ? String(e0.bank_id) : '', bankRefNo: e0.bank_ref_no ?? '', companyRefNo: e0.company_ref_no ?? '',
    chequePoolNo: e0.cheque_pool_no ?? '', drawnOnAccountId: e0.drawn_on_account_id ? String(e0.drawn_on_account_id) : '', amount: '',
    marginPct: e0.margin_pct ?? '', issueDate: me!.businessDate, expiryDate: '', creditDays: e0.credit_days ? String(e0.credit_days) : '30',
    revolving: e0.revolving ?? true, commissionPct: e0.commission_pct ?? '', bgChargePerBag: e0.bg_charge_per_bag ?? '', terms: e0.terms ?? '', note: e0.note ?? ''
  });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const s = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const firmCodes = (codes.data ?? []).filter((c: any) => !f.firmId || String(c.firm_id) === f.firmId);
  const suppliers: [string, string][] = [...new Map<string, string>(firmCodes.map((c: any) => [String(c.supplier_id), String(c.supplier_name)])).entries()];
  const lines = (facilities.data ?? []).filter((x: any) => String(x.firm_id) === f.firmId && (f.kind === 'bg' ? x.kind === 'bg_line' : f.kind === 'dcf' ? x.kind === 'dcf' : f.kind === 'pledge' ? x.kind === 'pledge' : false));
  const ok = security ? true : f.firmId && f.supplierId && toP(f.amount) > 0n && f.issueDate && (f.kind !== 'security_cheque' || (f.bankRefNo && f.drawnOnAccountId));
  return (
    <Dialog title={security ? `Edit ${SECURITY_LABEL[security.kind]} ${security.bank_ref_no ?? ''}` : 'Add security'} onClose={onClose} wide>
      {!security && <div className="seg-wrap"><Seg value={f.kind} options={[['bg', 'Bank guarantee'], ['security_cheque', 'Security cheque'], ['dcf', 'DCF'], ['pledge', 'Pledge']]} onChange={(v) => setF({ ...f, kind: v, revolving: v !== 'security_cheque' ? f.revolving : true })} /></div>}
      <div className="form-grid" style={{ marginTop: 12 }}>
        {!security && <Field label="Agency"><FirmPicker value={f.firmId} onChange={(v) => setF({ ...f, firmId: v, dealerCodeId: '', facilityId: '' })} all={false} /></Field>}
        {!security && (
          <Field label="Company">
            <select className="input" value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value, dealerCodeId: '' })}>
              <option value="">Choose…</option>
              {suppliers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </Field>
        )}
        {!security && (
          <Field label="Dealer code" hint="Where the funds sit with the company">
            <select className="input" value={f.dealerCodeId} onChange={s('dealerCodeId')}>
              <option value="">Not yet assigned</option>
              {firmCodes.filter((c: any) => String(c.supplier_id) === f.supplierId && c.active).map((c: any) => <option key={c.id} value={c.id}>{c.code} · {c.title}</option>)}
            </select>
          </Field>
        )}
        {lines.length > 0 && (
          <Field label="Under facility">
            <select className="input" value={f.facilityId} onChange={s('facilityId')}>
              <option value="">—</option>
              {lines.map((x: any) => <option key={x.id} value={x.id}>{x.title} · available {rs(x.available)}</option>)}
            </select>
          </Field>
        )}
        {!f.facilityId && (
          <Field label="Bank">
            <select className="input" value={f.bankId} onChange={s('bankId')}>
              <option value="">—</option>
              {(banks.data ?? []).map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </Field>
        )}
        <Field label={f.kind === 'security_cheque' ? 'Cheque number' : 'Bank\'s BG number'}><input className="input" value={f.bankRefNo} onChange={s('bankRefNo')} /></Field>
        {f.kind !== 'security_cheque' && <Field label="Company's system BG number"><input className="input" value={f.companyRefNo} onChange={s('companyRefNo')} placeholder="e.g. 24832" /></Field>}
        <Field label="Cheque pool number"><input className="input" value={f.chequePoolNo} onChange={s('chequePoolNo')} placeholder="e.g. 9711" /></Field>
        {f.kind === 'security_cheque' && (
          <Field label="Drawn on">
            <select className="input" value={f.drawnOnAccountId} onChange={s('drawnOnAccountId')}>
              <option value="">Choose…</option>
              {(money.data ?? []).filter((a: any) => a.control === 'bank').map((a: any) => <option key={a.id} value={a.id}>{a.code} {a.name}{a.firm_code ? ` · ${a.firm_code}` : ''}</option>)}
            </select>
          </Field>
        )}
        {!security && <Field label="Amount (Rs)"><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>}
        <Field label="Margin (%)" hint="10, 15, 25 or 100. Can be filled later"><input className="input num" value={f.marginPct} onChange={(e) => setF({ ...f, marginPct: pctInput(e.target.value) })} /></Field>
        {!security && <Field label="Issue date"><input type="date" className="input" value={f.issueDate} onChange={s('issueDate')} /></Field>}
        {!security && f.kind !== 'security_cheque' && <Field label="Expiry date" hint="Reminders start two months before"><input type="date" className="input" value={f.expiryDate} onChange={s('expiryDate')} /></Field>}
        <div className="field" style={{ alignItems: 'flex-start' }}><span>Credit days on invoices</span><Seg value={f.creditDays} options={CREDIT_DAYS} onChange={(v) => setF({ ...f, creditDays: v })} /></div>
        {f.kind === 'bg' && <Field label="BG commission (% a quarter)"><input className="input num" value={f.commissionPct} onChange={(e) => setF({ ...f, commissionPct: pctInput(e.target.value) })} placeholder="0.2" /></Field>}
        {f.kind === 'bg' && <Field label="BG charges per bag (Rs)" hint="Added to the bag rate on orders under this BG"><input className="input num" value={f.bgChargePerBag} onChange={(e) => setF({ ...f, bgChargePerBag: amountInput(e.target.value) })} /></Field>}
      </div>
      <label className="row small" style={{ gap: 6, marginTop: 8 }}>
        <input type="checkbox" checked={f.revolving} onChange={(e) => setF({ ...f, revolving: e.target.checked })} /> Revolving: paying an invoice makes that amount available again
      </label>
      <Field label="Terms" hint="Early-payment cashback, late charges, anything specific to this deal"><textarea className="input" rows={2} value={f.terms} onChange={s('terms')} /></Field>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !ok} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const common = {
              facilityId: f.facilityId ? Number(f.facilityId) : null, bankId: f.bankId ? Number(f.bankId) : null, bankRefNo: f.bankRefNo.trim() || null,
              companyRefNo: f.companyRefNo.trim() || null, chequePoolNo: f.chequePoolNo.trim() || null,
              drawnOnAccountId: f.drawnOnAccountId ? Number(f.drawnOnAccountId) : null, marginPct: f.marginPct || null,
              creditDays: f.creditDays ? Number(f.creditDays) : null, revolving: f.revolving, commissionPct: f.commissionPct || null,
              bgChargePerBag: f.bgChargePerBag ? fromP(toP(f.bgChargePerBag)) : null, terms: f.terms.trim() || null, note: f.note.trim() || null
            };
            if (security) {
              await api.put(`/api/finance/securities/${security.id}`, common, key.key());
              toast('Saved');
              onSaved(security.id);
            } else {
              const r = await api.post('/api/finance/securities', {
                ...common, firmId: Number(f.firmId), kind: f.kind, supplierId: Number(f.supplierId), dealerCodeId: f.dealerCodeId ? Number(f.dealerCodeId) : null,
                amount: fromP(toP(f.amount)), issueDate: f.issueDate, expiryDate: f.expiryDate || null
              }, key.key());
              toast(`${SECURITY_LABEL[f.kind]} added`);
              onSaved(r.id);
            }
            key.renew();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}

export function SecurityDetail() {
  const { id } = useParams();
  const { can } = useSession();
  const s = useApi(() => api.get(`/api/finance/securities/${id}`), [id]);
  const [dialog, setDialog] = useState<null | 'edit' | 'event' | 'charge' | 'clear'>(null);
  if (s.loading && !s.data) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  const x = s.data;
  const manage = can('finance.manage');
  return (
    <>
      <PageHead kicker={`${SECURITY_LABEL[x.kind]} · ${x.firm_code}`} title={`${x.supplier_name} · ${x.bank_ref_no ?? `#${x.id}`}`}
        sub={<>{x.dealer_code ? `Dealer code ${x.dealer_code}${x.district ? ` (${x.district})` : ''}` : 'No dealer code yet'}{x.bank_name ? ` · ${x.bank_name}` : ''}{x.facility_title ? ` · under ${x.facility_title}` : ''} · <span className={`chip ${STATUS_CLS[x.status] ?? ''}`}>{x.status}</span></>}>
        {manage && <button className="btn" onClick={() => setDialog('edit')}>Edit details</button>}
        {manage && x.kind === 'bg' && <button className="btn" onClick={() => setDialog('charge')}>Record commission</button>}
        {manage && x.orders.length > 0 && <button className="btn" onClick={() => setDialog('clear')}>BG clearance</button>}
        {manage && <button className="btn btn-primary" onClick={() => setDialog('event')}>Record change</button>}
      </PageHead>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Kpi label="Amount" value={rsShort(x.amount)} sub={x.revolving ? 'revolving' : 'used once'} />
        <Kpi label="Used" value={rsShort(x.used)} sub={`committed on open orders ${rsShort(x.committed)}`} />
        <Kpi label="Available" value={rsShort(x.available)} warn={toP(x.available) < 0n} sub={x.next_due ? `next company payment ${d(x.next_due)}` : ''} />
        <div className="kpi"><div className="label">Expiry</div><div className="value" style={{ fontSize: 20 }}><Expiry date={x.expiry_date} days={x.days_to_expiry} /></div></div>
      </div>
      <div className="stack">
        <Panel title="Details">
          <div className="form-grid small">
            <div><div className="muted">Bank's number</div>{x.bank_ref_no ?? '—'}</div>
            <div><div className="muted">Company's system BG number</div>{x.company_ref_no ?? '—'}</div>
            <div><div className="muted">Cheque pool number</div>{x.cheque_pool_no ?? '—'}</div>
            {x.drawn_on_name && <div><div className="muted">Drawn on</div>{x.drawn_on_name}</div>}
            <div><div className="muted">Issued</div>{d(x.issue_date)}</div>
            <div><div className="muted">Credit days</div>{x.credit_days ?? '—'}</div>
            <div><div className="muted">Margin</div>{x.margin_pct ? `${x.margin_pct}% = ${rs(x.margin_expected)}` : '—'} · held {rs(x.margin_held, { keepZero: true })}</div>
            {x.commission_pct && <div><div className="muted">Commission</div>{x.commission_pct}% a quarter</div>}
            {x.bg_charge_per_bag && <div><div className="muted">BG charges per bag</div>{rs(x.bg_charge_per_bag)}</div>}
            {x.commission && (
              <div>
                <div className="muted">Bank commission (from the slabs)</div>
                {x.commission.firstQuarterPct}% first quarter = {rs(x.commission.firstQuarter)}, then {x.commission.nextQuarterPct}% = {rs(x.commission.nextQuarter)} a quarter
                <div className="muted">{x.commission.quarters} quarter{x.commission.quarters > 1 ? 's' : ''} to expiry: about {rs(x.commission.total)}</div>
              </div>
            )}
          </div>
          {x.terms && <p className="small" style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>{x.terms}</p>}
        </Panel>
        <Panel title="Ledger of this security" pad={false}>
          <table className="t">
            <thead><tr><th>Date</th><th>What happened</th><th className="num">Amount</th><th>Detail</th><th>By</th></tr></thead>
            <tbody>
              {x.events.map((e: any) => (
                <tr key={e.id}>
                  <td>{d(e.event_date)}</td>
                  <td>{EVENT_LABEL[e.kind] ?? e.kind}</td>
                  <td className="num">{e.amount ? rs(e.amount) : ''}</td>
                  <td className="small">
                    {e.kind === 'transfer' && `${e.from_dealer_code ?? 'none'} → ${e.to_dealer_code}`}
                    {e.kind === 'issued' && e.to_dealer_code && `on ${e.to_dealer_code}`}
                    {e.new_expiry_date && `expiry ${d(e.new_expiry_date)}`}
                    {e.money_account_name && ` ${e.money_account_name}`}{e.entry_no && ` · ${e.entry_no}`}
                    {e.note && <div className="muted">{e.note}</div>}
                  </td>
                  <td className="small">{e.created_by_name}<div className="muted">{dt(e.created_at)}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel title="Company orders on this security" pad={false}>
          {!x.orders.length ? <Empty>No orders yet. The finance head picks the security when booking a company order.</Empty> : (
            <table className="t">
              <thead><tr><th>Order</th><th>Status</th><th className="num">Value</th><th className="num">Invoiced</th><th className="num">Paid</th><th className="num">Payable</th><th>Due</th></tr></thead>
              <tbody>
                {x.orders.map((o: any) => (
                  <tr key={o.id}>
                    <td><Link to={`/purchases/orders/${o.id}`}>{o.order_no}</Link>{o.company_order_no && <div className="small muted">CO {o.company_order_no}</div>}</td>
                    <td>{toP(o.invoiced_amount) > 0n ? 'Invoiced' : 'Pending'}{o.status !== 'open' ? ` · ${o.status}` : ''}</td>
                    <td className="num">{rs(o.order_value)}</td><td className="num">{rs(o.invoiced_amount, { keepZero: true })}</td>
                    <td className="num">{rs(o.paid, { keepZero: true })}</td><td className="num">{toP(o.payable) > 0n ? rs(o.payable) : '—'}</td>
                    <td>{o.due_date ? d(o.due_date) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <ChargesTable rows={x.charges} />
        {x.clearances?.length > 0 && (
          <Panel title="BG clearances" pad={false}>
            <table className="t">
              <thead><tr><th>Clearance</th><th>Date</th><th>Terms</th><th className="num">Company charges</th><th className="num">Bank charges</th><th className="num">FED</th><th className="num">Total cost</th><th>Voucher</th></tr></thead>
              <tbody>
                {x.clearances.map((k: any) => (
                  <tr key={k.id}>
                    <td>{k.clearance_no}{k.note && <div className="small muted">{k.note}</div>}</td><td>{d(k.clearance_date)}</td>
                    <td className="small">{k.days_limit} days, then Rs {Number(k.over_rate)} a bag a day</td>
                    <td className="num">{rs(k.supplier_charges, { keepZero: true })}</td><td className="num">{rs(k.bank_charges, { keepZero: true })}</td>
                    <td className="num">{rs(k.fed_charges, { keepZero: true })}</td><td className="num"><strong>{rs(k.total, { keepZero: true })}</strong></td>
                    <td>{k.entry_no ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}
      </div>
      {dialog === 'edit' && <SecurityForm security={x} onClose={() => setDialog(null)} onSaved={() => void s.reload()} />}
      {dialog === 'event' && <EventForm security={x} onClose={() => setDialog(null)} onSaved={() => void s.reload()} />}
      {dialog === 'charge' && <ChargeForm init={{ securityId: x.id, kind: 'bg_commission' }} security={x} onClose={() => setDialog(null)} onSaved={() => void s.reload()} />}
      {dialog === 'clear' && <ClearanceForm security={x} onClose={() => setDialog(null)} onSaved={() => void s.reload()} />}
    </>
  );
}

function EventForm({ security, onClose, onSaved }: { security: any; onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const codes = useApi(() => api.get('/api/purchases/dealer-codes'), []);
  const money = useApi(() => api.get('/api/money-accounts'), []);
  const active = security.status === 'active';
  const cheque = security.kind === 'security_cheque';
  const kinds: [string, string][] = (active
    ? [['renewed', 'Renew'], ['increase', 'Increase'], ['decrease', 'Reduce'], ['transfer', 'Move to dealer code'], ['margin_in', 'Margin placed'],
       ['margin_out', 'Margin released'], ['returned', 'Returned'], ['encashed', 'Encashed'], ['expired', 'Expired'], ['cancelled', 'Cancelled'],
       ...(cheque ? [['rolled_over', 'Roll over'], ['presented', 'Presented'], ['bounced', 'Bounced']] : []), ['note', 'Note']]
    : [['renewed', 'Renew'], ['margin_out', 'Margin released'], ...(security.status === 'expired' ? [['returned', 'Returned']] : []),
       ...(cheque && security.status === 'encashed' ? [['bounced', 'Bounced']] : []), ['note', 'Note']]) as [string, string][];
  const [f, setF] = useState({ kind: kinds[0]![0], eventDate: me!.businessDate, amount: '', toDealerCodeId: '', newExpiryDate: '', moneyAccountId: '', note: '', newChequeNo: '', newChequeDate: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const needAmount = ['increase', 'decrease', 'margin_in', 'margin_out'].includes(f.kind);
  const ok = (!needAmount || toP(f.amount) > 0n) && (f.kind !== 'transfer' || f.toDealerCodeId) && (f.kind !== 'renewed' || f.newExpiryDate)
    && (!['note', 'bounced'].includes(f.kind) || f.note.trim()) && (f.kind !== 'rolled_over' || f.newChequeDate);
  return (
    <Dialog title={`Record change · ${SECURITY_LABEL[security.kind]} ${security.bank_ref_no ?? ''}`} onClose={onClose} wide>
      <div className="seg-wrap"><Seg value={f.kind} options={kinds} onChange={(v) => setF({ ...f, kind: v })} /></div>
      <div className="form-grid" style={{ marginTop: 12 }}>
        <Field label="Date"><input type="date" className="input" value={f.eventDate} onChange={(e) => setF({ ...f, eventDate: e.target.value })} /></Field>
        {needAmount && <Field label="Amount (Rs)" hint={f.kind === 'margin_out' ? `Held ${rs(security.margin_held, { keepZero: true })}` : f.kind === 'decrease' ? `Now ${rs(security.amount)}` : undefined}><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>}
        {f.kind === 'transfer' && (
          <Field label="Move the funds to">
            <select className="input" value={f.toDealerCodeId} onChange={(e) => setF({ ...f, toDealerCodeId: e.target.value })}>
              <option value="">Choose…</option>
              {(codes.data ?? []).filter((c: any) => c.supplier_id === security.supplier_id && c.firm_id === security.firm_id && c.id !== security.dealer_code_id && c.active)
                .map((c: any) => <option key={c.id} value={c.id}>{c.code} · {c.title}</option>)}
            </select>
          </Field>
        )}
        {f.kind === 'rolled_over' && (
          <>
            <Field label="New cheque number (if replaced)"><input className="input" value={f.newChequeNo} onChange={(e) => setF({ ...f, newChequeNo: e.target.value })} /></Field>
            <Field label="New cheque date"><input type="date" className="input" value={f.newChequeDate} onChange={(e) => setF({ ...f, newChequeDate: e.target.value })} /></Field>
            <Field label="New amount (optional)" hint={`Now ${rs(security.amount)}`}><input className="input num" value={f.amount} onChange={(e) => setF({ ...f, amount: amountInput(e.target.value) })} /></Field>
          </>
        )}
        {f.kind === 'renewed' && <Field label="New expiry date"><input type="date" className="input" value={f.newExpiryDate} onChange={(e) => setF({ ...f, newExpiryDate: e.target.value })} /></Field>}
        {(f.kind === 'margin_in' || f.kind === 'margin_out') && (
          <Field label={f.kind === 'margin_in' ? 'Paid from' : 'Returned to'} hint="Leave empty when the bank only blocks it inside your account (lien)">
            <select className="input" value={f.moneyAccountId} onChange={(e) => setF({ ...f, moneyAccountId: e.target.value })}>
              <option value="">Lien inside an account (no posting)</option>
              {(money.data ?? []).filter((a: any) => a.control === 'bank' && (!a.firm_id || a.firm_id === security.firm_id)).map((a: any) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
            </select>
          </Field>
        )}
      </div>
      <Field label="Note"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder={f.kind === 'returned' && security.kind === 'security_cheque' ? 'e.g. Payment made, cheque taken back' : ''} /></Field>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !ok} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await api.post(`/api/finance/securities/${security.id}/events`, {
              kind: f.kind, eventDate: f.eventDate, amount: needAmount || (f.kind === 'rolled_over' && toP(f.amount) > 0n) ? fromP(toP(f.amount)) : null,
              newChequeNo: f.newChequeNo.trim() || null, newChequeDate: f.newChequeDate || null, toDealerCodeId: f.toDealerCodeId ? Number(f.toDealerCodeId) : null,
              newExpiryDate: f.newExpiryDate || null, moneyAccountId: f.moneyAccountId ? Number(f.moneyAccountId) : null, note: f.note.trim() || null
            }, key.key());
            key.renew();
            toast(EVENT_LABEL[f.kind] ?? 'Recorded');
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Record</button>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
export function BankCharges() {
  const [fy, setFy] = useState('');
  const [firm, setFirm] = useState('');
  const c = useApi(() => api.get(`/api/finance/charges${qs({ fiscalYear: fy, firmId: firm })}`), [fy, firm]);
  return (
    <>
      <PageHead kicker="Finance" title="Bank charges" sub="BG commission, FED, markup and handling charges, booked as expenses in the July–June year. Record them from a facility or a security.">
        <FirmPicker value={firm} onChange={setFirm} />
        {c.data && (
          <select className="input" style={{ width: 'auto' }} value={c.data.fiscalYear} onChange={(e) => setFy(e.target.value)} aria-label="Year">
            {c.data.years.map((y: string) => <option key={y} value={y}>July {y.slice(0, 4)} – June 20{y.slice(5)}</option>)}
          </select>
        )}
      </PageHead>
      {c.loading && !c.data ? <Loading /> : c.error ? <ErrorBox error={c.error} /> : (
        <>
          <div className="grid4" style={{ marginBottom: 16 }}>
            <Kpi label="Total this year" value={rsShort(c.data.total)} />
            {['bg_commission', 'fed', 'markup'].map((k) => <Kpi key={k} label={CHARGE_LABEL[k]!} value={rsShort(c.data.totals[k] ?? '0')} />)}
          </div>
          <Panel pad={false}>
            {!c.data.rows.length ? <Empty>No charges recorded this year.</Empty> : (
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Date</th><th>Charge</th><th>On</th><th>Agency</th><th>Period</th><th>Paid from</th><th className="num">Amount</th></tr></thead>
                  <tbody>
                    {c.data.rows.map((r: any) => (
                      <tr key={r.id} className={r.reversed ? 'muted' : ''}>
                        <td>{d(r.charge_date)}<div className="small"><Link to={`/ledger/journals/${r.journal_entry_id}`}>{r.entry_no}</Link></div></td>
                        <td>{CHARGE_LABEL[r.kind]}{r.reversed && <span className="chip chip-red" style={{ marginLeft: 6 }}>Reversed</span>}{r.bank_reference && <div className="small muted">{r.bank_reference}</div>}</td>
                        <td className="small">{r.facility_title ?? (r.security_ref ? `${r.security_ref} · ${r.supplier_name}` : '—')}{r.bank_code && <div className="muted">{r.bank_code}</div>}</td>
                        <td>{r.firm_code}</td>
                        <td className="small">{r.period_from ? `${d(r.period_from)} – ${d(r.period_to)}` : '—'}</td>
                        <td className="small">{r.money_account_name}</td>
                        <td className="num">{rs(r.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// BG clearance (EduSoft "BG Clearance"): the company's late-payment charges on each invoice the BG carried
// (days past the allowed days x over-rate per bag per day), with the bank's charges and FED: the total cost of the BG.
function ClearanceForm({ security, onClose, onSaved }: { security: any; onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  const key = useSubmitKey();
  const [f, setF] = useState({ clearanceDate: me!.businessDate, daysLimit: String(security.credit_days ?? 30), overRate: '', note: '' });
  const ready = /^\d+$/.test(f.daysLimit) && /^\d+(\.\d{1,4})?$/.test(f.overRate || '0');
  const pv = useApi(
    () => (ready ? api.get(`/api/finance/securities/${security.id}/clearance-preview${qs({ clearanceDate: f.clearanceDate, daysLimit: f.daysLimit, overRate: f.overRate || '0' })}`) : Promise.resolve(null)),
    [f.clearanceDate, f.daysLimit, f.overRate]
  );
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const x = pv.data;
  return (
    <Dialog title={`BG clearance · ${security.bank_ref_no ?? security.supplier_name}`} onClose={onClose} wide>
      <div className="form-grid">
        <Field label="Clearance date"><input type="date" className="input" value={f.clearanceDate} max={me!.businessDate} onChange={(e) => setF({ ...f, clearanceDate: e.target.value })} /></Field>
        <Field label="Days allowed by the company"><input className="input num" value={f.daysLimit} onChange={(e) => setF({ ...f, daysLimit: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Over-rate (Rs per bag per day)"><input className="input num" value={f.overRate} placeholder="0" onChange={(e) => setF({ ...f, overRate: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
        <Field label="Note (optional)"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
      </div>
      {pv.loading && !x ? <Loading /> : pv.error ? <ErrorBox error={pv.error} /> : x && (
        <>
          {x.since && <div className="small muted" style={{ margin: '8px 0' }}>Invoices and bank charges since the last clearance on {d(x.since)}.</div>}
          {!x.lines.length ? <Empty>No invoices on this security since its last clearance.</Empty> : (
            <table className="t" style={{ marginTop: 8 }}>
              <thead><tr><th>Invoice</th><th>Order</th><th>Invoice date</th><th className="num">Bags</th><th className="num">Days</th><th className="num">Chargeable</th><th className="num">Charges</th></tr></thead>
              <tbody>
                {x.lines.map((l: any) => (
                  <tr key={l.invoice_id}><td>{l.invoice_no}</td><td>{l.order_no}{l.company_order_no && <div className="small muted">CO {l.company_order_no}</div>}</td><td>{d(l.invoice_date)}</td>
                    <td className="num">{l.bags}</td><td className="num">{l.days}</td><td className="num">{l.chargeable_days}</td><td className="num">{rs(l.amount, { keepZero: true })}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="totals">
            <div><span>Company late-payment charges</span><strong>{rs(x.supplierCharges, { keepZero: true })}</strong></div>
            <div><span>Bank charges booked on this BG</span><strong>{rs(x.bankCharges, { keepZero: true })}</strong></div>
            <div><span>FED</span><strong>{rs(x.fedCharges, { keepZero: true })}</strong></div>
            <div><span>Total cost</span><strong>{rs(x.total, { keepZero: true })}</strong></div>
          </div>
          {toP(x.supplierCharges) > 0n && <div className="note small">Posts a JV: Dr 5340 Company late-payment charges · Cr {security.supplier_name}. Bank charges and FED were already posted when recorded.</div>}
        </>
      )}
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !ready || !x?.lines.length} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await api.post(`/api/finance/securities/${security.id}/clearances`, { clearanceDate: f.clearanceDate, daysLimit: Number(f.daysLimit), overRate: f.overRate || '0', note: f.note || null }, key.key());
            key.renew();
            toast(`${r.clearanceNo}: total cost ${rs(r.total)}`);
            onSaved();
            onClose();
          } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>Record clearance</button>
      </div>
    </Dialog>
  );
}

// Bank BG commission slabs (EduSoft "Bank BG Charges").
export function BgSlabs() {
  const { can } = useSession();
  const list = useApi(() => api.get('/api/finance/bg-slabs'), []);
  const [edit, setEdit] = useState<any>(null);
  return (
    <>
      <PageHead kicker="Finance" title="BG commission slabs" sub="The bank's commission on a guarantee by its amount: a rate for the first quarter and one for each later quarter. A slab with no bank applies to all banks.">
        {can('finance.manage') && <button className="btn btn-primary" onClick={() => setEdit({})}>Add slab</button>}
      </PageHead>
      <Panel pad={false}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.length ? <Empty>No slabs yet. Add the bank's schedule of charges.</Empty> : (
          <table className="t">
            <thead><tr><th>Bank</th><th className="num">BG amount from</th><th className="num">to</th><th className="num">First quarter %</th><th className="num">Later quarters %</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {list.data.map((r: any) => (
                <tr key={r.id} className={r.active ? '' : 'muted'}>
                  <td>{r.bank_code ? `${r.bank_code} · ${r.bank_name}` : 'All banks'}</td>
                  <td className="num">{rs(r.amount_from, { keepZero: true })}</td><td className="num">{r.amount_to ? rs(r.amount_to) : 'and above'}</td>
                  <td className="num">{Number(r.first_quarter_pct)}</td><td className="num">{Number(r.next_quarter_pct)}</td>
                  <td>{r.active ? 'Active' : 'Off'}</td>
                  <td>{can('finance.manage') && <button className="btn btn-sm" onClick={() => setEdit(r)}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {edit && <SlabForm r={edit} onClose={() => setEdit(null)} onSaved={() => void list.reload()} />}
    </>
  );
}

function SlabForm({ r, onClose, onSaved }: { r: any; onClose: () => void; onSaved: () => void }) {
  const key = useSubmitKey();
  const banks = useApi(() => api.get('/api/finance/banks'), []);
  const [f, setF] = useState({
    bankId: r.bank_id ? String(r.bank_id) : '', amountFrom: r.amount_from ?? '0', amountTo: r.amount_to ?? '',
    firstQuarterPct: r.first_quarter_pct ? String(Number(r.first_quarter_pct)) : '', nextQuarterPct: r.next_quarter_pct ? String(Number(r.next_quarter_pct)) : '', active: r.active ?? true
  });
  const [err, setErr] = useState<unknown>(null);
  const pct = (v: string) => v.replace(/[^\d.]/g, '');
  return (
    <Dialog title={r.id ? 'Edit slab' : 'Add slab'} onClose={onClose}>
      <div className="form-grid">
        <Field label="Bank">
          <select className="input" value={f.bankId} onChange={(e) => setF({ ...f, bankId: e.target.value })}>
            <option value="">All banks</option>
            {(banks.data ?? []).map((b: any) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
          </select>
        </Field>
        <Field label="BG amount from (Rs)"><input className="input num" value={f.amountFrom} onChange={(e) => setF({ ...f, amountFrom: amountInput(e.target.value) })} /></Field>
        <Field label="BG amount to (Rs)" hint="Empty: no upper limit"><input className="input num" value={f.amountTo} onChange={(e) => setF({ ...f, amountTo: amountInput(e.target.value) })} /></Field>
        <Field label="First quarter %"><input className="input num" value={f.firstQuarterPct} onChange={(e) => setF({ ...f, firstQuarterPct: pct(e.target.value) })} /></Field>
        <Field label="Each later quarter %"><input className="input num" value={f.nextQuarterPct} onChange={(e) => setF({ ...f, nextQuarterPct: pct(e.target.value) })} /></Field>
        <label className="row small"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>
      </div>
      <FormError error={err} />
      <div className="dialog-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!f.firstQuarterPct || !f.nextQuarterPct} onClick={async () => {
          try {
            const body = { bankId: f.bankId ? Number(f.bankId) : null, amountFrom: f.amountFrom || '0', amountTo: f.amountTo || null, firstQuarterPct: f.firstQuarterPct, nextQuarterPct: f.nextQuarterPct, active: f.active };
            if (r.id) await api.put(`/api/finance/bg-slabs/${r.id}`, body, key.key());
            else await api.post('/api/finance/bg-slabs', body, key.key());
            key.renew();
            onSaved();
            onClose();
          } catch (e) { setErr(e); }
        }}>Save</button>
      </div>
    </Dialog>
  );
}
