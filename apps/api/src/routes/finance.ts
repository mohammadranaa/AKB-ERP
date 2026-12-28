// Finance: bank facilities, securities given to companies (BG, security cheque, DCF, pledge),
// bank charges, reminders and the owner's net exposure. Answers from the AKB master document, Dec 2026.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { can, requirePerm } from '../auth.js';
import type { Db } from '../db.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound, rule } from '../lib/errors.js';
import { Amount, AmountOrZero, formatPkr, fromPaisa, toPaisa } from '../lib/money.js';
import { ACC, accountId, firmId, postEntry } from '../services/posting.js';
import { suggestCode } from './masters.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Pct = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,3}(\.\d{1,4})?$/.test(v), 'A percentage with at most four decimals');
const CreditDays = z.union([z.literal(0), z.literal(30), z.literal(45), z.literal(60), z.literal(90), z.literal(180)]);

export const FACILITY_KINDS = ['bg_line', 'rf', 'cf', 'dcf', 'pledge', 'hypo', 'card', 'other'] as const;
const FUNDED = new Set(['rf', 'cf', 'dcf', 'pledge', 'card']);
const FACILITY_LABEL: Record<string, string> = {
  bg_line: 'BG line', rf: 'Running finance', cf: 'Cash finance', dcf: 'DCF', pledge: 'Pledge', hypo: 'Hypothecation', card: 'Credit card', other: 'Facility'
};
const SECURITY_LABEL: Record<string, string> = { bg: 'BG', security_cheque: 'Security cheque', dcf: 'DCF', pledge: 'Pledge' };
const CHARGE_ACCOUNT: Record<string, string> = {
  bg_commission: ACC.bgCommission, fed: ACC.fedOnCharges, markup: ACC.markup, handling: ACC.bankCharges, other: ACC.bankCharges
};
const CHARGE_LABEL: Record<string, string> = {
  bg_commission: 'BG commission', fed: 'FED on bank charges', markup: 'Markup', handling: 'Handling charges', other: 'Bank charges'
};

/** The July–June year a date falls in, e.g. 2026-11-30 → "2026-27". */
export function fiscalYear(date: string): string {
  const y = Number(date.slice(0, 4));
  const start = Number(date.slice(5, 7)) >= 7 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** "12.3456" → 123456n (percent × 10,000), so rates never pass through floating point. */
function pctMicro(p: string): bigint {
  const [i, f = ''] = p.split('.');
  return BigInt(i || '0') * 10_000n + BigInt((f + '0000').slice(0, 4));
}

function addPct(a: string | null, b: string | null): string | null {
  if (a == null && b == null) return null;
  const m = pctMicro(a ?? '0') + pctMicro(b ?? '0');
  return `${m / 10_000n}.${String(m % 10_000n).padStart(4, '0')}`;
}

// ---------------------------------------------------------------------------
// Reminder schedule (answers 17 and 25)
export interface Alert {
  key: string;
  kind: 'security_expiry' | 'facility_expiry' | 'company_due' | 'dcf_due' | 'dealer_code_over' | 'facility_over' | 'security_over'
    | 'card_due' | 'cheque_to_deposit' | 'atl_check';
  level: 'urgent' | 'warn' | 'info';
  remindToday: boolean;
  title: string;
  detail: string;
  date: string | null;
  daysLeft: number | null;
  amount: string | null;
  firm: string | null;
  link: string;
}

/** Guarantee expiry: from two months before, weekly; in the last month, daily. */
export function securityExpiryReminder(daysLeft: number): { level: Alert['level']; remindToday: boolean } | null {
  if (daysLeft < 0 || daysLeft <= 30) return { level: 'urgent', remindToday: true };
  if (daysLeft <= 60) return { level: 'warn', remindToday: (60 - daysLeft) % 7 === 0 };
  return null;
}

/** Facility renewal: at two months and one month; every other day in the last month; daily in the last two weeks. */
export function facilityExpiryReminder(daysLeft: number): { level: Alert['level']; remindToday: boolean } | null {
  if (daysLeft < 0 || daysLeft <= 14) return { level: 'urgent', remindToday: true };
  if (daysLeft <= 30) return { level: 'warn', remindToday: daysLeft === 30 || daysLeft % 2 === 0 };
  if (daysLeft <= 60) return { level: 'info', remindToday: daysLeft === 60 };
  return null;
}

/** Payments to companies and banks: daily from 15 days before; urgent in the last three days and once overdue. */
export function paymentReminder(daysLeft: number): { level: Alert['level']; remindToday: boolean } | null {
  if (daysLeft <= 3) return { level: 'urgent', remindToday: true };
  if (daysLeft <= 15) return { level: 'warn', remindToday: true };
  return null;
}

// ---------------------------------------------------------------------------
async function defaultFirm(app: FastifyInstance, c: Db) {
  return firmId(c, app.deps.config.FIRM_CODE);
}

interface FacilityRow {
  id: number;
  firm_id: number;
  firm_code: string;
  bank_code: string;
  bank_name: string;
  kind: string;
  title: string;
  sanctioned_limit: string;
  used: string;
  account_id: number | null;
  account_code: string | null;
  expiry_date: string | null;
  tenor_days: number | null;
  kibor_pct: string | null;
  spread_pct: string | null;
  bg_commission_pct: string | null;
  active: boolean;
}

const FACILITY_SQL = `
  select f.id, f.firm_id, fi.code as firm_code, fi.name as firm_name, f.bank_id, b.code as bank_code, b.name as bank_name,
         f.kind, f.title, f.offer_letter_ref, f.sanctioned_limit, st.used, f.sanctioned_limit - st.used as available,
         f.account_id, a.code as account_code, f.start_date, f.expiry_date, f.expiry_date - $1::date as days_to_expiry,
         f.tenor_days, f.kibor_pct, f.spread_pct, f.bg_commission_pct, f.terms, f.active, f.created_at,
         (select count(*) from securities s where s.facility_id = f.id and s.status = 'active')::int as securities
    from bank_facilities f join firms fi on fi.id = f.firm_id join banks b on b.id = f.bank_id
    join facility_status st on st.facility_id = f.id left join accounts a on a.id = f.account_id`;

const SECURITY_SQL = `
  select s.id, s.firm_id, fi.code as firm_code, fi.name as firm_name, s.kind, s.supplier_id, sp.name_en as supplier_name,
         s.dealer_code_id, dc.code as dealer_code, dc.title as dealer_title, dc.district,
         s.facility_id, f.title as facility_title, s.bank_id, b.code as bank_code, b.name as bank_name,
         s.bank_ref_no, s.company_ref_no, s.cheque_pool_no, s.drawn_on_account_id, da.name as drawn_on_name,
         s.amount, s.margin_pct, s.issue_date, s.expiry_date, s.expiry_date - $1::date as days_to_expiry,
         s.credit_days, s.revolving, s.commission_pct, s.bg_charge_per_bag, s.terms, s.status, s.note, s.created_at,
         st.used, st.committed, st.available, st.invoiced, st.paid, st.next_due, st.orders, st.margin_held, st.margin_expected
    from securities s join firms fi on fi.id = s.firm_id join parties sp on sp.id = s.supplier_id
    join security_status st on st.security_id = s.id
    left join dealer_codes dc on dc.id = s.dealer_code_id left join bank_facilities f on f.id = s.facility_id
    left join banks b on b.id = s.bank_id left join accounts da on da.id = s.drawn_on_account_id`;

/** Drawdowns still unpaid on a funded facility, oldest first, with their due dates (bank pays company; AKB repays after the tenor). */
async function openDrawdowns(c: Db, accountId: number, tenorDays: number | null, today: string) {
  const lines = await many<{ id: string; business_date: string; debit: string; credit: string; entry_no: string; narration: string; entry_id: string }>(
    c,
    `select l.id, to_char(l.business_date, 'YYYY-MM-DD') as business_date, l.debit, l.credit, l.entry_no, l.narration, l.entry_id
       from posted_lines l
      where l.account_id = $1 and l.reversed_by is null and l.reversal_of is null
      order by l.business_date, l.id`,
    [accountId]
  );
  const open: { entryId: string; entryNo: string; date: string; narration: string; amount: bigint; remaining: bigint }[] = [];
  let credit = 0n; // repayments not yet matched
  for (const l of lines) {
    const cr = toPaisa(l.credit);
    const dr = toPaisa(l.debit);
    if (cr > 0n) open.push({ entryId: l.entry_id, entryNo: l.entry_no, date: l.business_date, narration: l.narration, amount: cr, remaining: cr });
    credit += dr;
    while (credit > 0n && open.length) {
      const head = open.find((o) => o.remaining > 0n);
      if (!head) break;
      const take = head.remaining < credit ? head.remaining : credit;
      head.remaining -= take;
      credit -= take;
    }
  }
  return open
    .filter((o) => o.remaining > 0n)
    .map((o) => {
      const due = tenorDays ? addDays(o.date, tenorDays) : null;
      return {
        entryId: o.entryId, entryNo: o.entryNo, date: o.date, narration: o.narration,
        amount: fromPaisa(o.amount), outstanding: fromPaisa(o.remaining),
        dueDate: due, daysLeft: due ? daysBetween(today, due) : null
      };
    });
}

/** Markup on a funded facility: each day's balance × (KIBOR + spread) ÷ 365 (answer 16). */
async function markupFor(c: Db, accountId: number, from: string, to: string, ratePct: string) {
  const days = await many<{ d: string; bal: string }>(
    c,
    `select to_char(d, 'YYYY-MM-DD') as d,
            coalesce((select sum(p.credit - p.debit) from posted_lines p where p.account_id = $1 and p.business_date <= d), 0) as bal
       from generate_series($2::date, $3::date, interval '1 day') d`,
    [accountId, from, to]
  );
  const rate = pctMicro(ratePct);
  let num = 0n;
  let sum = 0n;
  for (const r of days) {
    const b = toPaisa(r.bal);
    if (b > 0n) {
      num += b * rate;
      sum += b;
    }
  }
  const den = 100n * 10_000n * 365n;
  const markup = (num + den / 2n) / den;
  return { from, to, days: days.length, ratePct, averageBalance: fromPaisa(days.length ? sum / BigInt(days.length) : 0n), markup: fromPaisa(markup) };
}

// ---------------------------------------------------------------------------
const FacilityInput = z.object({
  firmId: z.number().int(),
  bankId: z.number().int(),
  kind: z.enum(FACILITY_KINDS),
  title: z.string().trim().max(120).nullish(),
  offerLetterRef: z.string().trim().max(60).nullish(),
  sanctionedLimit: AmountOrZero,
  startDate: DateStr.nullish(),
  expiryDate: DateStr.nullish(),
  tenorDays: z.number().int().min(1).max(720).nullish(),
  kiborPct: Pct.nullish(),
  spreadPct: Pct.nullish(),
  bgCommissionPct: Pct.nullish(),
  cardLast4: z.string().regex(/^\d{4}$/, 'The last 4 digits of the card').nullish(),
  terms: z.string().trim().max(2000).nullish()
});
const FacilityUpdate = FacilityInput.omit({ firmId: true, kind: true, sanctionedLimit: true }).extend({ active: z.boolean().default(true) });

const SecurityInput = z.object({
  firmId: z.number().int(),
  kind: z.enum(['bg', 'security_cheque', 'dcf', 'pledge']),
  supplierId: z.number().int(),
  dealerCodeId: z.number().int().nullish(),
  facilityId: z.number().int().nullish(),
  bankId: z.number().int().nullish(),
  bankRefNo: z.string().trim().max(60).nullish(),
  companyRefNo: z.string().trim().max(60).nullish(),
  chequePoolNo: z.string().trim().max(60).nullish(),
  drawnOnAccountId: z.number().int().nullish(),
  amount: Amount,
  marginPct: Pct.nullish(),
  issueDate: DateStr,
  expiryDate: DateStr.nullish(),
  creditDays: CreditDays.nullish(),
  revolving: z.boolean().default(true),
  commissionPct: Pct.nullish(),
  bgChargePerBag: AmountOrZero.nullish(),
  terms: z.string().trim().max(2000).nullish(),
  note: z.string().trim().max(500).nullish()
});
const SecurityUpdate = SecurityInput.omit({ firmId: true, kind: true, supplierId: true, amount: true, dealerCodeId: true, issueDate: true, expiryDate: true });

const EventInput = z.object({
  kind: z.enum(['increase', 'decrease', 'transfer', 'renewed', 'margin_in', 'margin_out', 'returned', 'encashed', 'expired', 'cancelled', 'note',
                 'rolled_over', 'presented', 'bounced']),
  eventDate: DateStr.optional(),
  newChequeNo: z.string().trim().max(40).nullish(),
  newChequeDate: DateStr.nullish(),
  amount: Amount.nullish(),
  toDealerCodeId: z.number().int().nullish(),
  newExpiryDate: DateStr.nullish(),
  moneyAccountId: z.number().int().nullish(),
  note: z.string().trim().max(500).nullish()
});

const ChargeInput = z.object({
  kind: z.enum(['bg_commission', 'fed', 'markup', 'handling', 'other']),
  firmId: z.number().int().nullish(),
  facilityId: z.number().int().nullish(),
  securityId: z.number().int().nullish(),
  chargeDate: DateStr.optional(),
  periodFrom: DateStr.nullish(),
  periodTo: DateStr.nullish(),
  amount: Amount,
  /** The bank account the bank debited, or the facility account the markup was added to. */
  moneyAccountId: z.number().int(),
  bankReference: z.string().trim().max(60).nullish(),
  note: z.string().trim().max(300).nullish(),
  /** Also record FED on this charge (16% unless another rate is given). */
  fedPct: Pct.nullish()
});

/** The bank's BG commission for a guarantee, from the slab its amount falls in, per quarter until expiry. */
async function commissionEstimate(c: Db, s: { amount: string; bank_id: number | null; issue_date: string; expiry_date: string | null }) {
  const slab = await maybeOne<{ id: number; first_quarter_pct: string; next_quarter_pct: string }>(
    c,
    `select id, first_quarter_pct::text, next_quarter_pct::text from bg_charge_slabs
      where active and (bank_id = $1 or bank_id is null) and amount_from <= $2 and (amount_to is null or $2 <= amount_to)
      order by bank_id nulls last, amount_from desc limit 1`,
    [s.bank_id, s.amount]
  );
  if (!slab) return null;
  const issue = String(s.issue_date).slice(0, 10);
  const quarters = s.expiry_date ? Math.max(1, Math.ceil((daysBetween(issue, String(s.expiry_date).slice(0, 10)) + 1) / 91)) : 1;
  const amt = toPaisa(s.amount);
  const pct = (rate: string) => (amt * pctMicro(rate) + 500_000n) / 1_000_000n;
  const first = pct(slab.first_quarter_pct);
  const next = pct(slab.next_quarter_pct);
  return {
    slabId: slab.id,
    firstQuarterPct: slab.first_quarter_pct,
    nextQuarterPct: slab.next_quarter_pct,
    quarters,
    firstQuarter: fromPaisa(first),
    nextQuarter: fromPaisa(next),
    total: fromPaisa(first + next * BigInt(quarters - 1))
  };
}

/** Rs per bag per day with up to 4 decimals → ten-thousandths of a rupee. */
function rateTenThousandths(v: string): bigint {
  const [i, f = ''] = v.split('.');
  return BigInt(i || '0') * 10_000n + BigInt((f + '0000').slice(0, 4));
}

/**
 * What clearing a BG would cost now: for each invoice on orders it backs (since its last clearance), the days from the
 * invoice to the clearance, the days over the company's limit, and bags x over-rate x those days; plus the bank's
 * charges and FED booked against the BG since its last clearance.
 */
export async function clearancePreview(c: Db, securityId: number, date: string, daysLimit: number, overRate: string) {
  const last = await maybeOne<{ d: string }>(
    c, "select to_char(max(clearance_date), 'YYYY-MM-DD') as d from bg_clearances where security_id = $1", [securityId]);
  const invoices = await many<{ invoice_id: string; invoice_no: string; invoice_date: string; bags: number; amount: string; order_no: string; company_order_no: string | null }>(
    c,
    `select i.id as invoice_id, i.invoice_no, to_char(i.invoice_date, 'YYYY-MM-DD') as invoice_date, i.bags, i.amount, o.order_no, o.company_order_no
       from live_company_invoices i join company_orders o on o.id = i.company_order_id
      where o.security_id = $1 and i.invoice_date <= $2
        and not exists (select 1 from bg_clearance_lines l where l.company_invoice_id = i.id)
      order by i.invoice_date, i.id`,
    [securityId, date]
  );
  const rate = rateTenThousandths(overRate);
  let supplier = 0n;
  const lines = invoices.map((i) => {
    const days = Math.max(0, daysBetween(i.invoice_date, date));
    const chargeable = Math.max(0, days - daysLimit);
    // bags x (Rs/10^4) x days → paisa: divide by 100, rounding half up.
    const paisa = (BigInt(i.bags) * rate * BigInt(chargeable) + 50n) / 100n;
    supplier += paisa;
    return { ...i, days, chargeable_days: chargeable, amount: fromPaisa(paisa) };
  });
  const ch = await one<{ bank: string; fed: string }>(
    c,
    `select coalesce(sum(ch.amount) filter (where ch.kind <> 'fed'), 0) as bank, coalesce(sum(ch.amount) filter (where ch.kind = 'fed'), 0) as fed
       from bank_charges ch join journal_entries e on e.id = ch.journal_entry_id
      where ch.security_id = $1 and e.reversed_by is null and ch.charge_date <= $2 and ($3::date is null or ch.charge_date > $3)`,
    [securityId, date, last?.d ?? null]
  );
  const total = supplier + toPaisa(ch.bank) + toPaisa(ch.fed);
  return {
    clearanceDate: date, daysLimit, overRate, since: last?.d ?? null, lines,
    supplierCharges: fromPaisa(supplier), bankCharges: ch.bank, fedCharges: ch.fed, total: fromPaisa(total)
  };
}

export async function financeRoutes(app: FastifyInstance) {
  app.get('/banks', { preHandler: requirePerm('finance.read', 'masters.read') }, async (req) =>
    app.read(req, (c) => many(c, 'select id, code, name from banks where active order by name'))
  );

  // ---------------- Facilities ----------------
  app.get('/facilities', { preHandler: requirePerm('finance.read') }, async (req) => {
    const q = z.object({ firmId: z.coerce.number().int().optional(), active: z.enum(['true', 'false']).optional() }).parse(req.query);
    return app.read(req, (c) =>
      many(
        c,
        `${FACILITY_SQL} where ($2::int is null or f.firm_id = $2) and ($3::boolean is null or f.active = $3)
          order by fi.id, b.name, f.kind, f.id`,
        [app.today(), q.firmId ?? null, q.active == null ? null : q.active === 'true']
      )
    );
  });

  app.get('/facilities/:id', { preHandler: requirePerm('finance.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const today = app.today();
    return app.read(req, async (c) => {
      const f = await maybeOne<FacilityRow & Record<string, unknown>>(c, `${FACILITY_SQL} where f.id = $2`, [today, id]);
      if (!f) throw notFound('Facility');
      const limits = await many(
        c,
        `select l.effective_date, l.new_limit, l.note, u.full_name as created_by_name, l.created_at
           from facility_limit_changes l join users u on u.id = l.created_by where l.facility_id = $1 order by l.effective_date desc, l.id desc`,
        [id]
      );
      const securities = await many(c, `${SECURITY_SQL} where s.facility_id = $2 order by s.status, s.expiry_date nulls last`, [today, id]);
      const charges = await many(
        c,
        `select ch.id, ch.kind, ch.charge_date, ch.period_from, ch.period_to, ch.fiscal_year, ch.amount, ch.bank_reference, ch.note,
                e.entry_no, e.reversed_by is not null as reversed
           from bank_charges ch join journal_entries e on e.id = ch.journal_entry_id where ch.facility_id = $1 order by ch.charge_date desc`,
        [id]
      );
      let ledger: unknown[] = [];
      let drawdowns: unknown[] = [];
      if (f.account_id) {
        ledger = await many(
          c,
          `select l.entry_id, l.entry_no, to_char(l.business_date, 'YYYY-MM-DD') as business_date, l.narration, l.debit, l.credit,
                  sum(l.credit - l.debit) over (order by l.business_date, l.id) as balance
             from posted_lines l where l.account_id = $1 order by l.business_date, l.id`,
          [f.account_id]
        );
        drawdowns = await openDrawdowns(c, f.account_id, f.tenor_days, today);
      }
      return { ...f, ratePct: addPct(f.kibor_pct, f.spread_pct), limits, securities, charges, ledger, drawdowns };
    });
  });

  app.post('/facilities', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const b = FacilityInput.parse(req.body);
    return app.mutate(req, 'facilities.create', async (c) => {
      const firm = await maybeOne<{ code: string }>(c, 'select code from firms where id = $1 and active', [b.firmId]);
      if (!firm) throw notFound('Agency');
      const bank = await maybeOne<{ code: string }>(c, 'select code from banks where id = $1', [b.bankId]);
      if (!bank) throw notFound('Bank');
      const title = b.title || `${bank.code} ${FACILITY_LABEL[b.kind]}`;
      let accountIdNew: number | null = null;
      if (FUNDED.has(b.kind)) {
        // A funded facility is money AKB owes the bank: its own account under Bank borrowings.
        const parent = await one<{ id: number }>(c, "select id from accounts where code = '2200'");
        const code = await suggestCode(c, parent.id);
        accountIdNew = (await one<{ id: number }>(
          c,
          `insert into accounts(code, name, type, parent_id, postable, firm_id) values ($1,$2,'liability',$3,true,$4) returning id`,
          [code, `${title} (${firm.code})`, parent.id, b.firmId]
        )).id;
      }
      const r = await one<{ id: number }>(
        c,
        `insert into bank_facilities(firm_id, bank_id, kind, title, offer_letter_ref, sanctioned_limit, account_id, start_date, expiry_date,
                                     tenor_days, kibor_pct, spread_pct, bg_commission_pct, terms, created_by, card_last4)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
        [b.firmId, b.bankId, b.kind, title, b.offerLetterRef ?? null, b.sanctionedLimit, accountIdNew, b.startDate ?? null, b.expiryDate ?? null,
          b.tenorDays ?? null, b.kiborPct ?? null, b.spreadPct ?? null, b.bgCommissionPct ?? null, b.terms ?? null, req.user!.id,
          b.kind === 'card' ? b.cardLast4 ?? null : null]
      );
      await c.query(
        'insert into facility_limit_changes(facility_id, effective_date, new_limit, note, created_by) values ($1,$2,$3,$4,$5)',
        [r.id, b.startDate ?? app.today(), b.sanctionedLimit, 'Sanctioned', req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'bank_facility', r.id, { ...b, title });
      return { id: r.id, accountId: accountIdNew };
    });
  });

  app.put('/facilities/:id', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = FacilityUpdate.parse(req.body);
    return app.mutate(req, 'facilities.update', async (c) => {
      const before = await maybeOne<{ bank_id: number }>(c, 'select * from bank_facilities where id = $1', [id]);
      if (!before) throw notFound('Facility');
      await c.query(
        `update bank_facilities set bank_id=$2, title=coalesce($3, title), offer_letter_ref=$4, start_date=$5, expiry_date=$6, tenor_days=$7,
                kibor_pct=$8, spread_pct=$9, bg_commission_pct=$10, terms=$11, active=$12 where id=$1`,
        [id, b.bankId, b.title || null, b.offerLetterRef ?? null, b.startDate ?? null, b.expiryDate ?? null, b.tenorDays ?? null,
          b.kiborPct ?? null, b.spreadPct ?? null, b.bgCommissionPct ?? null, b.terms ?? null, b.active]
      );
      await audit(c, req.user!.id, 'update', 'bank_facility', id, { before, after: b });
      return { id };
    });
  });

  // ---------------- Credit cards (ZaraiPOS parity) ----------------
  // A card is a funded facility: spending is credited to its account, payments debit it. Each month's statement
  // is recorded with its due date; paid = payments into the card account since the statement.
  app.get('/cards', { preHandler: requirePerm('finance.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select f.id, f.title, f.card_last4, f.sanctioned_limit, f.active, b.code as bank_code, fi.code as firm_code, f.account_id,
                coalesce(ab.credit - ab.debit, 0) as owed,
                f.sanctioned_limit - coalesce(ab.credit - ab.debit, 0) as available,
                st.statement_date, st.amount as statement_amount, st.minimum_due, st.due_date,
                coalesce((select sum(l.debit) from posted_lines l where l.account_id = f.account_id and l.business_date > st.statement_date), 0) as paid_since,
                st.due_date - $1::date as days_to_due
           from bank_facilities f join banks b on b.id = f.bank_id join firms fi on fi.id = f.firm_id
           left join account_balances ab on ab.account_id = f.account_id
           left join lateral (select * from card_statements s where s.facility_id = f.id order by s.statement_date desc limit 1) st on true
          where f.kind = 'card' order by f.active desc, f.title`,
        [app.today()]
      )
    )
  );

  app.post('/facilities/:id/statements', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z
      .object({ statementDate: DateStr, amount: AmountOrZero, minimumDue: AmountOrZero.default('0.00'), dueDate: DateStr, note: z.string().trim().max(300).nullish() })
      .parse(req.body);
    if (b.dueDate < b.statementDate) throw rule('The due date is before the statement date');
    return app.mutate(req, 'cards.statement', async (c) => {
      const r = await one<{ id: string }>(
        c,
        `insert into card_statements(facility_id, statement_date, amount, minimum_due, due_date, note, created_by)
         values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [id, b.statementDate, b.amount, b.minimumDue, b.dueDate, b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'statement', 'bank_facility', id, b);
      return r;
    });
  });

  // Limits change every quarter (answer 20): each revision is kept.
  app.post('/facilities/:id/limit', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ effectiveDate: DateStr, newLimit: AmountOrZero, note: z.string().trim().max(300).nullish() }).parse(req.body);
    return app.mutate(req, 'facilities.limit', async (c) => {
      const f = await maybeOne<{ sanctioned_limit: string }>(c, 'select sanctioned_limit from bank_facilities where id = $1 for update', [id]);
      if (!f) throw notFound('Facility');
      await c.query('insert into facility_limit_changes(facility_id, effective_date, new_limit, note, created_by) values ($1,$2,$3,$4,$5)', [
        id, b.effectiveDate, b.newLimit, b.note ?? null, req.user!.id
      ]);
      await c.query('update bank_facilities set sanctioned_limit = $2 where id = $1', [id, b.newLimit]);
      await audit(c, req.user!.id, 'limit', 'bank_facility', id, { from: f.sanctioned_limit, to: b.newLimit, effective: b.effectiveDate, note: b.note });
      return { id };
    });
  });

  app.get('/facilities/:id/markup', { preHandler: requirePerm('finance.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const q = z.object({ from: DateStr, to: DateStr, ratePct: Pct.optional() }).parse(req.query);
    if (q.to < q.from) throw rule('The end date is before the start date');
    if (daysBetween(q.from, q.to) > 400) throw rule('Work out markup for at most about a year at a time');
    return app.read(req, async (c) => {
      const f = await maybeOne<{ account_id: number | null; kibor_pct: string | null; spread_pct: string | null }>(
        c, 'select account_id, kibor_pct, spread_pct from bank_facilities where id = $1', [id]);
      if (!f) throw notFound('Facility');
      if (!f.account_id) throw rule('Markup is worked out on funded facilities only (RF, CF, DCF, pledge)');
      const rate = q.ratePct ?? addPct(f.kibor_pct, f.spread_pct);
      if (!rate) throw rule('Enter the KIBOR and spread on the facility, or give a rate');
      return markupFor(c, f.account_id, q.from, q.to, rate);
    });
  });

  // ---------------- Securities ----------------
  app.get('/securities', { preHandler: requirePerm('finance.read', 'purchase.read') }, async (req) => {
    const q = z
      .object({
        firmId: z.coerce.number().int().optional(),
        supplierId: z.coerce.number().int().optional(),
        dealerCodeId: z.coerce.number().int().optional(),
        kind: z.enum(['bg', 'security_cheque', 'dcf', 'pledge']).optional(),
        status: z.enum(['active', 'returned', 'expired', 'encashed', 'cancelled', 'all']).optional()
      })
      .parse(req.query);
    const status = q.status ?? 'active';
    return app.read(req, async (c) => {
      const rows = await many(
        c,
        `${SECURITY_SQL}
          where ($2::int is null or s.firm_id = $2) and ($3::int is null or s.supplier_id = $3) and ($4::int is null or s.dealer_code_id = $4)
            and ($5::text is null or s.kind = $5) and ($6::text = 'all' or s.status = $6)
          order by s.expiry_date nulls last, s.id`,
        [app.today(), q.firmId ?? null, q.supplierId ?? null, q.dealerCodeId ?? null, q.kind ?? null, status]
      );
      // Procurement sees which securities exist and what is left, not margin or bank terms.
      return can(req.user, 'finance.read') ? rows : rows.map((r) => ({ ...r, margin_pct: undefined, margin_held: undefined, margin_expected: undefined, terms: undefined, commission_pct: undefined }));
    });
  });

  app.get('/securities/:id', { preHandler: requirePerm('finance.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return app.read(req, async (c) => {
      const s = await maybeOne(c, `${SECURITY_SQL} where s.id = $2`, [app.today(), id]);
      if (!s) throw notFound('Security');
      const events = await many(
        c,
        `select e.id, e.kind, e.event_date, e.amount, e.new_expiry_date, e.note, e.created_at, u.full_name as created_by_name,
                fd.code as from_dealer_code, td.code as to_dealer_code, ma.name as money_account_name, je.entry_no,
                je.reversed_by is not null as reversed
           from security_events e join users u on u.id = e.created_by
           left join dealer_codes fd on fd.id = e.from_dealer_code_id left join dealer_codes td on td.id = e.to_dealer_code_id
           left join accounts ma on ma.id = e.money_account_id left join journal_entries je on je.id = e.journal_entry_id
          where e.security_id = $1 order by e.event_date, e.id`,
        [id]
      );
      const orders = await many(
        c,
        `select o.id, o.order_no, o.company_order_no, o.order_date, o.status, o.bags, p.name_en as product_name,
                st.order_value, st.invoiced_amount, st.paid, st.payable, st.due_date
           from company_orders o join company_order_status st on st.company_order_id = o.id join products p on p.id = o.product_id
          where o.security_id = $1 order by o.order_date desc, o.id desc`,
        [id]
      );
      const charges = await many(
        c,
        `select ch.id, ch.kind, ch.charge_date, ch.period_from, ch.period_to, ch.fiscal_year, ch.amount, ch.bank_reference,
                e.entry_no, e.reversed_by is not null as reversed
           from bank_charges ch join journal_entries e on e.id = ch.journal_entry_id where ch.security_id = $1 order by ch.charge_date desc`,
        [id]
      );
      const clearances = await many(
        c,
        `select k.id, k.clearance_no, k.clearance_date, k.days_limit, k.over_rate, k.supplier_charges, k.bank_charges, k.fed_charges,
                k.supplier_charges + k.bank_charges + k.fed_charges as total, k.note, e.entry_no, u.full_name as created_by_name
           from bg_clearances k left join journal_entries e on e.id = k.journal_entry_id join users u on u.id = k.created_by
          where k.security_id = $1 order by k.clearance_date desc, k.id desc`,
        [id]
      );
      const sec = s as { kind: string; amount: string; bank_id: number | null; issue_date: string; expiry_date: string | null };
      const commission = sec.kind === 'bg' ? await commissionEstimate(c, sec) : null;
      return { ...s, events, orders, charges, clearances, commission };
    });
  });

  // ---------------- BG commission slabs (EduSoft "Bank BG Charges") ----------------
  const SlabInput = z.object({
    bankId: z.number().int().nullish(),
    amountFrom: AmountOrZero,
    amountTo: Amount.nullish(),
    firstQuarterPct: Pct,
    nextQuarterPct: Pct,
    active: z.boolean().default(true)
  });

  app.get('/bg-slabs', { preHandler: requirePerm('finance.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select s.*, b.code as bank_code, b.name as bank_name from bg_charge_slabs s left join banks b on b.id = s.bank_id
          order by b.code nulls first, s.amount_from`
      )
    )
  );

  app.post('/bg-slabs', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const b = SlabInput.parse(req.body);
    if (b.amountTo && toPaisa(b.amountTo) <= toPaisa(b.amountFrom)) throw rule('"Amount to" must be more than "amount from"');
    return app.mutate(req, 'bg-slabs.create', async (c) => {
      const r = await one<{ id: number }>(
        c,
        `insert into bg_charge_slabs(bank_id, amount_from, amount_to, first_quarter_pct, next_quarter_pct, active, created_by)
         values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [b.bankId ?? null, b.amountFrom, b.amountTo ?? null, b.firstQuarterPct, b.nextQuarterPct, b.active, req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'bg_slab', r.id, b);
      return { id: r.id };
    });
  });

  app.put('/bg-slabs/:id', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = SlabInput.parse(req.body);
    if (b.amountTo && toPaisa(b.amountTo) <= toPaisa(b.amountFrom)) throw rule('"Amount to" must be more than "amount from"');
    return app.mutate(req, 'bg-slabs.update', async (c) => {
      const before = await maybeOne(c, 'select * from bg_charge_slabs where id = $1', [id]);
      if (!before) throw notFound('Slab');
      await c.query(
        'update bg_charge_slabs set bank_id=$2, amount_from=$3, amount_to=$4, first_quarter_pct=$5, next_quarter_pct=$6, active=$7 where id=$1',
        [id, b.bankId ?? null, b.amountFrom, b.amountTo ?? null, b.firstQuarterPct, b.nextQuarterPct, b.active]
      );
      await audit(c, req.user!.id, 'update', 'bg_slab', id, { before, after: b });
      return { id };
    });
  });

  // ---------------- BG clearance (EduSoft "BG Clearance") ----------------
  const ClearanceQuery = z.object({
    clearanceDate: DateStr.optional(),
    daysLimit: z.coerce.number().int().min(0).max(365),
    overRate: z
      .union([z.string(), z.number()])
      .transform((v) => String(v).trim())
      .refine((v) => /^\d{1,6}(\.\d{1,4})?$/.test(v), 'The over-rate is rupees per bag per day, with at most four decimals')
  });

  app.get('/securities/:id/clearance-preview', { preHandler: requirePerm('finance.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const q = ClearanceQuery.parse(req.query);
    return app.read(req, (c) => clearancePreview(c, id, q.clearanceDate ?? app.today(), q.daysLimit, q.overRate));
  });

  app.post('/securities/:id/clearances', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = ClearanceQuery.extend({ note: z.string().trim().max(500).nullish() }).parse(req.body);
    const date = b.clearanceDate ?? app.today();
    return app.mutate(req, 'bg-clearances.create', async (c) => {
      const sec = await maybeOne<{ firm_id: number; supplier_id: number; kind: string; bank_ref_no: string | null; supplier_name: string }>(
        c, 'select s.firm_id, s.supplier_id, s.kind, s.bank_ref_no, p.name_en as supplier_name from securities s join parties p on p.id = s.supplier_id where s.id = $1 for update of s', [id]);
      if (!sec) throw notFound('Security');
      const pv = await clearancePreview(c, id, date, b.daysLimit, b.overRate);
      if (pv.lines.length === 0) throw rule('There are no invoices on this security since its last clearance');
      const no = (await one<{ n: string }>(c, "select next_doc_no('BGC', $1) as n", [date])).n;
      let entryId: string | null = null;
      if (toPaisa(pv.supplierCharges) > 0n) {
        const e = await postEntry(c, {
          firmId: sec.firm_id,
          businessDate: date,
          narration: `BG clearance ${no}: late-payment charges from ${sec.supplier_name}${sec.bank_ref_no ? ` on BG ${sec.bank_ref_no}` : ''}`,
          sourceType: 'bg_clearance',
          sourceId: no,
          createdBy: req.user!.id,
          lines: [
            { accountId: await accountId(c, ACC.lateCharges), debit: pv.supplierCharges, memo: no },
            { accountId: await accountId(c, ACC.payables), credit: pv.supplierCharges, partyId: sec.supplier_id, memo: `Late-payment charges ${no}` }
          ]
        });
        entryId = e.id;
      }
      const k = await one<{ id: string }>(
        c,
        `insert into bg_clearances(clearance_no, security_id, clearance_date, days_limit, over_rate, supplier_charges, bank_charges, fed_charges,
                                   journal_entry_id, note, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
        [no, id, date, b.daysLimit, b.overRate, pv.supplierCharges, pv.bankCharges, pv.fedCharges, entryId, b.note ?? null, req.user!.id]
      );
      for (const l of pv.lines) {
        await c.query(
          `insert into bg_clearance_lines(clearance_id, company_invoice_id, invoice_date, bags, days, chargeable_days, amount)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [k.id, l.invoice_id, l.invoice_date, l.bags, l.days, l.chargeable_days, l.amount]
        );
      }
      await audit(c, req.user!.id, 'clear', 'security', id, { clearanceNo: no, ...b, total: pv.total });
      return { id: k.id, clearanceNo: no, total: pv.total, supplierCharges: pv.supplierCharges };
    });
  });

  app.post('/securities', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const b = SecurityInput.parse(req.body);
    return app.mutate(req, 'securities.create', async (c) => {
      if (b.kind === 'security_cheque' && !b.drawnOnAccountId) throw rule('Choose the bank account the security cheque is drawn on');
      const r = await one<{ id: number }>(
        c,
        `insert into securities(firm_id, kind, supplier_id, dealer_code_id, facility_id, bank_id, bank_ref_no, company_ref_no, cheque_pool_no,
                                drawn_on_account_id, amount, margin_pct, issue_date, expiry_date, credit_days, revolving, commission_pct,
                                bg_charge_per_bag, terms, note, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) returning id`,
        [b.firmId, b.kind, b.supplierId, b.dealerCodeId ?? null, b.facilityId ?? null, b.bankId ?? null, b.bankRefNo ?? null,
          b.companyRefNo ?? null, b.chequePoolNo ?? null, b.drawnOnAccountId ?? null, b.amount, b.marginPct ?? null, b.issueDate,
          b.expiryDate ?? null, b.creditDays ?? null, b.revolving, b.commissionPct ?? null, b.bgChargePerBag ?? null, b.terms ?? null,
          b.note ?? null, req.user!.id]
      );
      await c.query(
        `insert into security_events(security_id, kind, event_date, amount, to_dealer_code_id, new_expiry_date, note, created_by)
         values ($1,'issued',$2,$3,$4,$5,$6,$7)`,
        [r.id, b.issueDate, b.amount, b.dealerCodeId ?? null, b.expiryDate ?? null, b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'security', r.id, b);
      return { id: r.id };
    });
  });

  app.put('/securities/:id', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = SecurityUpdate.parse(req.body);
    return app.mutate(req, 'securities.update', async (c) => {
      const before = await maybeOne(c, 'select * from securities where id = $1', [id]);
      if (!before) throw notFound('Security');
      await c.query(
        `update securities set facility_id=$2, bank_id=$3, bank_ref_no=$4, company_ref_no=$5, cheque_pool_no=$6, drawn_on_account_id=$7,
                margin_pct=$8, credit_days=$9, revolving=$10, commission_pct=$11, bg_charge_per_bag=$12, terms=$13, note=$14 where id=$1`,
        [id, b.facilityId ?? null, b.bankId ?? null, b.bankRefNo ?? null, b.companyRefNo ?? null, b.chequePoolNo ?? null,
          b.drawnOnAccountId ?? null, b.marginPct ?? null, b.creditDays ?? null, b.revolving, b.commissionPct ?? null,
          b.bgChargePerBag ?? null, b.terms ?? null, b.note ?? null]
      );
      await audit(c, req.user!.id, 'update', 'security', id, { before, after: b });
      return { id };
    });
  });

  // Everything that happens to a security is an event in its ledger (answer 7).
  app.post('/securities/:id/events', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = EventInput.parse(req.body);
    const date = b.eventDate ?? app.today();
    return app.mutate(req, 'securities.event', async (c) => {
      const s = await maybeOne<{ amount: string; status: string; dealer_code_id: number | null; firm_id: number; kind: string; bank_ref_no: string | null; supplier_name: string }>(
        c,
        `select s.amount, s.status, s.dealer_code_id, s.firm_id, s.kind, s.bank_ref_no, p.name_en as supplier_name
           from securities s join parties p on p.id = s.supplier_id where s.id = $1 for update of s`,
        [id]
      );
      if (!s) throw notFound('Security');
      const label = `${SECURITY_LABEL[s.kind]} ${s.bank_ref_no ?? `#${id}`} (${s.supplier_name})`;
      let journalId: string | null = null;
      let fromDc: number | null = null;
      let toDc: number | null = null;
      const needAmount = () => {
        if (!b.amount) throw rule('Enter the amount');
        return b.amount;
      };
      const mustBeActive = () => {
        if (s.status !== 'active') throw rule(`This security is ${s.status}`);
      };
      switch (b.kind) {
        case 'increase':
          mustBeActive();
          await c.query('update securities set amount = amount + $2 where id = $1', [id, needAmount()]);
          break;
        case 'decrease': {
          mustBeActive();
          const a = needAmount();
          if (toPaisa(a) > toPaisa(s.amount)) throw rule(`The security is only Rs ${formatPkr(s.amount)}`);
          await c.query('update securities set amount = amount - $2 where id = $1', [id, a]);
          break;
        }
        case 'transfer':
          // "FUNDS TRF @ 113164": the security now sits on another dealer code of the same company and agency.
          mustBeActive();
          if (!b.toDealerCodeId) throw rule('Choose the dealer code the funds move to');
          if (b.toDealerCodeId === s.dealer_code_id) throw rule('The security is already on that dealer code');
          fromDc = s.dealer_code_id;
          toDc = b.toDealerCodeId;
          await c.query('update securities set dealer_code_id = $2 where id = $1', [id, toDc]);
          break;
        case 'renewed':
          if (!b.newExpiryDate) throw rule('Enter the new expiry date');
          if (b.newExpiryDate < date) throw rule('The new expiry date is in the past');
          await c.query("update securities set expiry_date = $2, status = case when status = 'expired' then 'active' else status end where id = $1", [id, b.newExpiryDate]);
          break;
        case 'margin_in':
        case 'margin_out': {
          const a = needAmount();
          if (b.kind === 'margin_out') {
            const held = await one<{ margin_held: string }>(c, 'select margin_held from security_status where security_id = $1', [id]);
            if (toPaisa(a) > toPaisa(held.margin_held)) throw rule(`Only Rs ${formatPkr(held.margin_held)} margin is recorded on this security`);
          }
          // With a bank account the margin moves into Margin money with banks (1600); without one it is a lien
          // blocked inside a bank account and recorded only here.
          if (b.moneyAccountId) {
            const money = await maybeOne<{ control: string | null; firm_id: number | null }>(c, 'select control, firm_id from accounts where id = $1', [b.moneyAccountId]);
            if (!money || !['cash', 'bank'].includes(money.control ?? '')) throw rule('Choose the bank account the margin is paid from or returned to');
            const margin = await accountId(c, ACC.marginMoney);
            const e = await postEntry(c, {
              firmId: s.firm_id,
              businessDate: date,
              narration: `${b.kind === 'margin_in' ? 'Margin placed against' : 'Margin released from'} ${label}`,
              sourceType: 'security_margin',
              sourceId: String(id),
              createdBy: req.user!.id,
              lines: b.kind === 'margin_in'
                ? [{ accountId: margin, debit: a, memo: label }, { accountId: b.moneyAccountId, credit: a, memo: label }]
                : [{ accountId: b.moneyAccountId, debit: a, memo: label }, { accountId: margin, credit: a, memo: label }]
            });
            journalId = e.id;
          }
          break;
        }
        case 'returned':
        case 'encashed':
        case 'expired':
        case 'cancelled':
          if (!(s.status === 'active' || (b.kind === 'returned' && s.status === 'expired'))) throw rule(`This security is already ${s.status}`);
          await c.query('update securities set status = $2 where id = $1', [id, b.kind]);
          break;
        case 'note':
          if (!b.note) throw rule('Write the note');
          break;
        // Security cheques (ZaraiPOS parity): a cheque replaced by a new one with a new date and amount,
        // presented by the company for payment, or bounced.
        case 'rolled_over': {
          if (s.kind !== 'security_cheque') throw rule('Only security cheques are rolled over');
          mustBeActive();
          if (!b.newChequeDate) throw rule('Enter the new cheque date');
          await c.query(
            'update securities set bank_ref_no = coalesce($2, bank_ref_no), cheque_date = $3, amount = coalesce($4, amount) where id = $1',
            [id, b.newChequeNo || null, b.newChequeDate, b.amount ?? null]
          );
          break;
        }
        case 'presented':
          if (s.kind !== 'security_cheque') throw rule('Only security cheques are presented');
          mustBeActive();
          await c.query("update securities set status = 'encashed' where id = $1", [id]);
          break;
        case 'bounced':
          if (s.kind !== 'security_cheque') throw rule('Only security cheques bounce');
          if (!b.note) throw rule('Give the reason the cheque bounced');
          if (!['active', 'encashed'].includes(s.status)) throw rule(`This security is already ${s.status}`);
          await c.query("update securities set status = 'bounced' where id = $1", [id]);
          break;
      }
      const ev = await one<{ id: string }>(
        c,
        `insert into security_events(security_id, kind, event_date, amount, from_dealer_code_id, to_dealer_code_id, new_expiry_date,
                                     money_account_id, journal_entry_id, note, created_by, new_amount, new_cheque_no, new_cheque_date)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
        [id, b.kind, date, b.kind === 'rolled_over' ? null : b.amount ?? null, fromDc, toDc, b.newExpiryDate ?? null, b.moneyAccountId ?? null, journalId,
         b.note ?? null, req.user!.id, b.kind === 'rolled_over' ? b.amount ?? null : null, b.newChequeNo || null, b.newChequeDate ?? null]
      );
      await audit(c, req.user!.id, b.kind, 'security', id, b);
      return { id: ev.id };
    });
  });

  // ---------------- Bank charges ----------------
  app.get('/charges', { preHandler: requirePerm('finance.read') }, async (req) => {
    const q = z.object({ fiscalYear: z.string().regex(/^\d{4}-\d{2}$/).optional(), firmId: z.coerce.number().int().optional() }).parse(req.query);
    const fy = q.fiscalYear ?? fiscalYear(app.today());
    return app.read(req, async (c) => {
      const rows = await many<{ kind: string; amount: string; reversed: boolean }>(
        c,
        `select ch.id, ch.kind, ch.charge_date, ch.period_from, ch.period_to, ch.fiscal_year, ch.amount, ch.bank_reference, ch.note,
                fi.code as firm_code, f.title as facility_title, s.bank_ref_no as security_ref, sp.name_en as supplier_name,
                a.name as money_account_name, e.entry_no, ch.journal_entry_id, e.reversed_by is not null as reversed, b.code as bank_code
           from bank_charges ch join firms fi on fi.id = ch.firm_id join accounts a on a.id = ch.money_account_id
           join journal_entries e on e.id = ch.journal_entry_id
           left join bank_facilities f on f.id = ch.facility_id left join securities s on s.id = ch.security_id
           left join parties sp on sp.id = s.supplier_id
           left join banks b on b.id = coalesce(f.bank_id, s.bank_id)
          where ch.fiscal_year = $1 and ($2::int is null or ch.firm_id = $2)
          order by ch.charge_date desc, ch.id desc`,
        [fy, q.firmId ?? null]
      );
      const totals: Record<string, bigint> = {};
      let all = 0n;
      for (const r of rows) {
        if (r.reversed) continue;
        totals[r.kind] = (totals[r.kind] ?? 0n) + toPaisa(r.amount);
        all += toPaisa(r.amount);
      }
      const years = await many<{ fiscal_year: string }>(c, 'select distinct fiscal_year from bank_charges order by fiscal_year desc');
      return {
        fiscalYear: fy,
        years: [...new Set([fy, ...years.map((y) => y.fiscal_year)])].sort().reverse(),
        rows,
        totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, fromPaisa(v)])),
        total: fromPaisa(all)
      };
    });
  });

  app.post('/charges', { preHandler: requirePerm('finance.manage') }, async (req) => {
    const b = ChargeInput.parse(req.body);
    const date = b.chargeDate ?? app.today();
    if (b.periodFrom && b.periodTo && b.periodTo < b.periodFrom) throw rule('The period ends before it starts');
    if (b.fedPct && b.kind === 'fed') throw rule('FED is already this charge');
    return app.mutate(req, 'charges.create', async (c) => {
      let firm = b.firmId ?? null;
      let what = '';
      if (b.facilityId) {
        const f = await maybeOne<{ firm_id: number; title: string }>(c, 'select firm_id, title from bank_facilities where id = $1', [b.facilityId]);
        if (!f) throw notFound('Facility');
        firm = f.firm_id;
        what = f.title;
      }
      if (b.securityId) {
        const s = await maybeOne<{ firm_id: number; kind: string; bank_ref_no: string | null; supplier_name: string }>(
          c, 'select s.firm_id, s.kind, s.bank_ref_no, p.name_en as supplier_name from securities s join parties p on p.id = s.supplier_id where s.id = $1', [b.securityId]);
        if (!s) throw notFound('Security');
        if (firm && firm !== s.firm_id) throw rule('The security and the facility belong to different agencies');
        firm = s.firm_id;
        what = `${SECURITY_LABEL[s.kind]} ${s.bank_ref_no ?? `#${b.securityId}`} (${s.supplier_name})`;
      }
      firm = firm ?? (await defaultFirm(app, c));
      const money = await maybeOne<{ control: string | null; type: string; parent_code: string | null }>(
        c, 'select a.control, a.type, p.code as parent_code from accounts a left join accounts p on p.id = a.parent_id where a.id = $1 and a.active and a.postable',
        [b.moneyAccountId]);
      if (!money || !(['cash', 'bank'].includes(money.control ?? '') || (money.type === 'liability' && money.parent_code === '2200'))) {
        throw rule('Charge the bank account the bank debited, or the facility the markup was added to');
      }
      const fy = fiscalYear(date);
      const period = b.periodFrom ? ` ${b.periodFrom}${b.periodTo ? ` to ${b.periodTo}` : ''}` : '';
      const post = async (kind: string, amount: string, note: string | null) => {
        const e = await postEntry(c, {
          firmId: firm!,
          businessDate: date,
          narration: `${CHARGE_LABEL[kind]}${what ? ` on ${what}` : ''}${period}${b.bankReference ? ` (${b.bankReference})` : ''}`,
          sourceType: 'bank_charge',
          createdBy: req.user!.id,
          lines: [
            { accountId: await accountId(c, CHARGE_ACCOUNT[kind]!), debit: amount, memo: note },
            { accountId: b.moneyAccountId, credit: amount, memo: CHARGE_LABEL[kind] }
          ]
        });
        const r = await one<{ id: string }>(
          c,
          `insert into bank_charges(firm_id, kind, facility_id, security_id, charge_date, period_from, period_to, fiscal_year, amount,
                                    money_account_id, bank_reference, journal_entry_id, note, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
          [firm, kind, b.facilityId ?? null, b.securityId ?? null, date, b.periodFrom ?? null, b.periodTo ?? null, fy, amount,
            b.moneyAccountId, b.bankReference ?? null, e.id, note, req.user!.id]
        );
        return { id: r.id, entryNo: e.entryNo, amount };
      };
      const main = await post(b.kind, b.amount, b.note ?? null);
      let fed = null;
      if (b.fedPct) {
        // FED on the charge, e.g. 16% of the BG commission, recorded separately (answer 24).
        const fedP = (toPaisa(b.amount) * pctMicro(b.fedPct) + 500_000n) / 1_000_000n;
        if (fedP > 0n) fed = await post('fed', fromPaisa(fedP), `FED ${b.fedPct}% on ${CHARGE_LABEL[b.kind]}`);
      }
      await audit(c, req.user!.id, 'create', 'bank_charge', main.id, { ...b, fiscalYear: fy, fed: fed?.amount });
      return { ...main, fed };
    });
  });

  // ---------------- Reminders ----------------
  app.get('/alerts', { preHandler: requirePerm('finance.alerts', 'finance.read') }, async (req) => {
    const today = app.today();
    return app.read(req, async (c) => buildAlerts(c, today));
  });

  // ---------------- Owner summary ----------------
  app.get('/overview', { preHandler: requirePerm('finance.read') }, async (req) => {
    const today = app.today();
    return app.read(req, async (c) => {
      const def = await defaultFirm(app, c);
      const firms = await many<{ id: number; code: string; name: string }>(c, 'select id, code, name from firms where active order by id');
      const sec = await many<{ firm_id: number; kind: string; amount: string; used: string; committed: string; margin_held: string }>(
        c,
        `select s.firm_id, s.kind, s.amount, st.used, st.committed, st.margin_held
           from securities s join security_status st on st.security_id = s.id where s.status = 'active'`
      );
      const funded = await many<{ firm_id: number; used: string }>(
        c,
        `select f.firm_id, st.used from bank_facilities f join facility_status st on st.facility_id = f.id
          where f.kind in ('rf','cf','dcf','pledge')`
      );
      const money = await many<{ firm_id: number; balance: string }>(
        c,
        `select coalesce(a.firm_id, $1) as firm_id, coalesce(sum(p.debit - p.credit), 0) as balance
           from accounts a left join posted_lines p on p.account_id = a.id
          where a.control in ('cash','bank') group by 1`,
        [def]
      );
      const blank = () => ({ guarantees: 0n, securityCheques: 0n, otherSecurities: 0n, fundedUsed: 0n, freeGuarantees: 0n, margin: 0n, freeBalance: 0n });
      const by = new Map<number, ReturnType<typeof blank>>(firms.map((f) => [f.id, blank()]));
      const get = (id: number) => {
        if (!by.has(id)) by.set(id, blank());
        return by.get(id)!;
      };
      for (const s of sec) {
        const x = get(s.firm_id);
        const amt = toPaisa(s.amount);
        if (s.kind === 'bg') {
          x.guarantees += amt;
          if (toPaisa(s.used) === 0n && toPaisa(s.committed) === 0n) x.freeGuarantees += amt;
        } else if (s.kind === 'security_cheque') x.securityCheques += amt;
        else x.otherSecurities += amt;
        x.margin += toPaisa(s.margin_held);
      }
      for (const f of funded) get(f.firm_id).fundedUsed += toPaisa(f.used);
      for (const m of money) {
        const b = toPaisa(m.balance);
        if (b > 0n) get(m.firm_id).freeBalance += b;
      }
      const total = blank();
      const rows = [...by.entries()].map(([id, x]) => {
        for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += x[k];
        const f = firms.find((ff) => ff.id === id);
        return { firmId: id, firmCode: f?.code ?? '?', firmName: f?.name ?? '?', ...netOf(x) };
      });
      const banks = await many(
        c,
        `select b.id as bank_id, b.code as bank_code, b.name as bank_name, fi.code as firm_code, fi.id as firm_id,
                coalesce(sum(f.sanctioned_limit) filter (where f.active), 0) as limits,
                coalesce(sum(st.used) filter (where f.active and f.kind in ('rf','cf','dcf','pledge')), 0) as funded_used,
                (select coalesce(sum(s.amount), 0) from securities s where s.bank_id = b.id and s.firm_id = fi.id and s.status = 'active' and s.kind = 'bg') as guarantees,
                (select coalesce(sum(ss.margin_held), 0) from securities s join security_status ss on ss.security_id = s.id
                  where s.bank_id = b.id and s.firm_id = fi.id and s.status = 'active') as margin_held,
                min(f.expiry_date) filter (where f.active) as next_expiry
           from banks b cross join firms fi
           left join bank_facilities f on f.bank_id = b.id and f.firm_id = fi.id
           left join facility_status st on st.facility_id = f.id
          group by b.id, fi.id
         having count(f.id) > 0 or exists (select 1 from securities s where s.bank_id = b.id and s.firm_id = fi.id and s.status = 'active')
          order by fi.id, b.name`
      );
      const soldAhead = await many(
        c,
        `with sold as (
           select sc.product_id, sum(sc.bags)::int as bags
             from stock_committed sc join branches b on b.id = sc.branch_id where b.kind <> 'dealer' group by sc.product_id),
         onhand as (
           select m.product_id, sum(m.bags)::int as bags from stock_movements m group by m.product_id),
         coming as (
           select o.product_id, sum(greatest(o.bags - st.received_bags, 0))::int as bags
             from company_orders o join company_order_status st on st.company_order_id = o.id where o.status = 'open' group by o.product_id)
         select p.id as product_id, p.code, p.name_en, coalesce(s.bags, 0) as sold_not_sent, coalesce(h.bags, 0) as on_hand,
                coalesce(cm.bags, 0) as on_order, coalesce(s.bags, 0) - coalesce(h.bags, 0) - coalesce(cm.bags, 0) as ahead,
                (select round(avg(l.rate), 2) from og_lines l join ogs o on o.id = l.og_id
                  where l.product_id = p.id and o.status = 'approved') as avg_rate
           from products p left join sold s on s.product_id = p.id left join onhand h on h.product_id = p.id left join coming cm on cm.product_id = p.id
          where coalesce(s.bags, 0) - coalesce(h.bags, 0) - coalesce(cm.bags, 0) > 0
          order by ahead desc`
      );
      const alerts = await buildAlerts(c, today);
      return {
        asOf: today,
        firms: rows,
        total: netOf(total),
        banks,
        soldAhead,
        alerts: { today: alerts.filter((a) => a.remindToday).length, urgent: alerts.filter((a) => a.level === 'urgent').length, total: alerts.length }
      };
    });
  });

}

/** Net liabilities as the BANK sheet works them out (answer 23). */
function netOf(x: { guarantees: bigint; securityCheques: bigint; otherSecurities: bigint; fundedUsed: bigint; freeGuarantees: bigint; margin: bigint; freeBalance: bigint }) {
  const net = x.guarantees + x.securityCheques + x.fundedUsed - x.freeGuarantees - x.margin - x.freeBalance;
  return {
    guarantees: fromPaisa(x.guarantees),
    securityCheques: fromPaisa(x.securityCheques),
    otherSecurities: fromPaisa(x.otherSecurities),
    fundedUsed: fromPaisa(x.fundedUsed),
    freeGuarantees: fromPaisa(x.freeGuarantees),
    margin: fromPaisa(x.margin),
    freeBalance: fromPaisa(x.freeBalance),
    netLiabilities: fromPaisa(net)
  };
}

export async function buildAlerts(c: Db, today: string): Promise<Alert[]> {
  const out: Alert[] = [];
  // Securities: expiry, and carrying more than their amount.
  const secs = await many<{
    id: number; kind: string; bank_ref_no: string | null; supplier_name: string; dealer_code: string | null; firm_code: string;
    expiry_date: string | null; amount: string; available: string; bank_code: string | null;
  }>(
    c,
    `select s.id, s.kind, s.bank_ref_no, sp.name_en as supplier_name, dc.code as dealer_code, fi.code as firm_code,
            to_char(s.expiry_date, 'YYYY-MM-DD') as expiry_date, s.amount, st.available, b.code as bank_code
       from securities s join security_status st on st.security_id = s.id join parties sp on sp.id = s.supplier_id
       join firms fi on fi.id = s.firm_id left join dealer_codes dc on dc.id = s.dealer_code_id left join banks b on b.id = s.bank_id
      where s.status = 'active'`
  );
  for (const s of secs) {
    const name = `${SECURITY_LABEL[s.kind]} ${s.bank_ref_no ?? `#${s.id}`}`;
    const where = `${s.supplier_name}${s.dealer_code ? ` · ${s.dealer_code}` : ''}${s.bank_code ? ` · ${s.bank_code}` : ''}`;
    if (s.expiry_date) {
      const d = daysBetween(today, s.expiry_date);
      const r = securityExpiryReminder(d);
      if (r) {
        out.push({
          key: `sec-exp-${s.id}`, kind: 'security_expiry', ...r,
          title: d < 0 ? `${name} expired ${-d} days ago` : d === 0 ? `${name} expires today` : `${name} expires in ${d} days`,
          detail: `${where}. Renew or return it.`, date: s.expiry_date, daysLeft: d, amount: s.amount, firm: s.firm_code, link: `/finance/securities/${s.id}`
        });
      }
    }
    if (toPaisa(s.available) < 0n) {
      out.push({
        key: `sec-over-${s.id}`, kind: 'security_over', level: 'warn', remindToday: true,
        title: `${name} is carrying Rs ${formatPkr(fromPaisa(-toPaisa(s.available)))} more than its amount`,
        detail: where, date: null, daysLeft: null, amount: s.amount, firm: s.firm_code, link: `/finance/securities/${s.id}`
      });
    }
  }
  // Facilities: expiry and over limit.
  const facs = await many<{ id: number; title: string; firm_code: string; expiry_date: string | null; sanctioned_limit: string; used: string; kind: string; active: boolean }>(
    c,
    `select f.id, f.title, fi.code as firm_code, to_char(f.expiry_date, 'YYYY-MM-DD') as expiry_date, f.sanctioned_limit, st.used, f.kind, f.active
       from bank_facilities f join facility_status st on st.facility_id = f.id join firms fi on fi.id = f.firm_id where f.active`
  );
  for (const f of facs) {
    if (f.expiry_date) {
      const d = daysBetween(today, f.expiry_date);
      const r = facilityExpiryReminder(d);
      if (r) {
        out.push({
          key: `fac-exp-${f.id}`, kind: 'facility_expiry', ...r,
          title: d < 0 ? `${f.title} expired ${-d} days ago` : `${f.title} expires in ${d} days`,
          detail: 'Prepare the renewal documents for the bank.', date: f.expiry_date, daysLeft: d, amount: f.sanctioned_limit, firm: f.firm_code, link: `/finance/facilities/${f.id}`
        });
      }
    }
    if (toPaisa(f.used) > toPaisa(f.sanctioned_limit)) {
      out.push({
        key: `fac-over-${f.id}`, kind: 'facility_over', level: 'urgent', remindToday: true,
        title: `${f.title} is Rs ${formatPkr(fromPaisa(toPaisa(f.used) - toPaisa(f.sanctioned_limit)))} over its limit`,
        detail: `Used Rs ${formatPkr(f.used)} of Rs ${formatPkr(f.sanctioned_limit)}.`, date: null, daysLeft: null, amount: f.used, firm: f.firm_code, link: `/finance/facilities/${f.id}`
      });
    }
  }
  // Company invoices due (pay on time, answer 9).
  const dues = await many<{ id: number; order_no: string; company_order_no: string | null; supplier_name: string; dealer_code: string; firm_code: string; due_date: string; payable: string }>(
    c,
    `select o.id, o.order_no, o.company_order_no, sp.name_en as supplier_name, dc.code as dealer_code, fi.code as firm_code,
            to_char(st.due_date, 'YYYY-MM-DD') as due_date, st.payable
       from company_orders o join company_order_status st on st.company_order_id = o.id join parties sp on sp.id = o.supplier_id
       join dealer_codes dc on dc.id = o.dealer_code_id join firms fi on fi.id = o.firm_id
      where o.status <> 'cancelled' and st.payable > 0 and st.due_date is not null`
  );
  for (const o of dues) {
    const d = daysBetween(today, o.due_date);
    const r = paymentReminder(d);
    if (!r) continue;
    out.push({
      key: `co-due-${o.id}`, kind: 'company_due', ...r,
      title: d < 0 ? `${o.supplier_name}: ${o.order_no} overdue by ${-d} days` : d === 0 ? `${o.supplier_name}: ${o.order_no} due today` : `${o.supplier_name}: ${o.order_no} due in ${d} days`,
      detail: `Rs ${formatPkr(o.payable)} on ${o.dealer_code}${o.company_order_no ? ` · CO ${o.company_order_no}` : ''}. Late payment brings markup and fines.`,
      date: o.due_date, daysLeft: d, amount: o.payable, firm: o.firm_code, link: `/purchases/orders/${o.id}`
    });
  }
  // DCF and other funded drawdowns due back to the bank.
  const funded = await many<{ id: number; title: string; firm_code: string; account_id: number; tenor_days: number | null }>(
    c,
    `select f.id, f.title, fi.code as firm_code, f.account_id, f.tenor_days from bank_facilities f join firms fi on fi.id = f.firm_id
      where f.active and f.account_id is not null and f.tenor_days is not null`
  );
  for (const f of funded) {
    for (const dd of await openDrawdowns(c, f.account_id, f.tenor_days, today)) {
      const r = paymentReminder(dd.daysLeft!);
      if (!r) continue;
      out.push({
        key: `dcf-${f.id}-${dd.entryId}`, kind: 'dcf_due', ...r,
        title: dd.daysLeft! < 0 ? `${f.title}: ${dd.entryNo} overdue by ${-dd.daysLeft!} days` : `${f.title}: ${dd.entryNo} due back in ${dd.daysLeft} days`,
        detail: `Rs ${formatPkr(dd.outstanding)} to repay to the bank.`, date: dd.dueDate, daysLeft: dd.daysLeft, amount: dd.outstanding,
        firm: f.firm_code, link: `/finance/facilities/${f.id}`
      });
    }
  }
  // Dealer codes whose claims are above their securities (answer 19): allowed, but flagged daily.
  for (const dc of await dealerCodeCushions(c)) {
    if (toPaisa(dc.cushion) >= 0n || toPaisa(dc.payable) <= 0n) continue;
    out.push({
      key: `dc-over-${dc.dealer_code_id}`, kind: 'dealer_code_over', level: 'urgent', remindToday: true,
      title: `${dc.supplier_name} ${dc.dealer_code}: claims are Rs ${formatPkr(fromPaisa(-toPaisa(dc.cushion)))} above its security`,
      detail: `Owed Rs ${formatPkr(dc.payable)} against securities of Rs ${formatPkr(dc.securities)}.`, date: null, daysLeft: null,
      amount: dc.payable, firm: dc.firm_code, link: `/purchases/companies/${dc.supplier_id}`
    });
  }
  // Credit card statements due (ZaraiPOS parity).
  const cards = await many<{ id: number; title: string; firm_code: string; due_date: string; amount: string; paid: string }>(
    c,
    `select f.id, f.title, fi.code as firm_code, to_char(st.due_date, 'YYYY-MM-DD') as due_date, st.amount,
            coalesce((select sum(l.debit) from posted_lines l where l.account_id = f.account_id and l.business_date > st.statement_date), 0) as paid
       from bank_facilities f join firms fi on fi.id = f.firm_id
       join lateral (select * from card_statements s where s.facility_id = f.id order by s.statement_date desc limit 1) st on true
      where f.kind = 'card' and f.active`
  );
  for (const cd of cards) {
    const left = toPaisa(cd.amount) - toPaisa(cd.paid);
    if (left <= 0n) continue;
    const d = daysBetween(today, cd.due_date);
    const r = paymentReminder(d);
    if (!r) continue;
    out.push({
      key: `card-${cd.id}-${cd.due_date}`, kind: 'card_due', ...r,
      title: d < 0 ? `${cd.title}: statement overdue by ${-d} days` : `${cd.title}: statement due in ${d} days`,
      detail: `Rs ${formatPkr(fromPaisa(left))} still to pay on the statement.`, date: cd.due_date, daysLeft: d, amount: fromPaisa(left),
      firm: cd.firm_code, link: '/finance/cards'
    });
  }
  // Customers' cheques whose date has come: deposit them.
  const due = await many<{ id: string; cheque_ref: string; instrument_no: string; party_name: string; cheque_date: string; amount: string; kind: string }>(
    c,
    `select q.id, q.cheque_ref, q.instrument_no, p.name_en as party_name, to_char(q.cheque_date, 'YYYY-MM-DD') as cheque_date, q.amount, q.kind
       from customer_cheques q join parties p on p.id = q.party_id
      where q.status = 'in_hand' and q.kind = 'payment' and q.cheque_date <= $1::date + 2`,
    [today]
  );
  for (const q of due) {
    const d = daysBetween(today, q.cheque_date);
    out.push({
      key: `chq-${q.id}`, kind: 'cheque_to_deposit', level: d < 0 ? 'urgent' : 'warn', remindToday: true,
      title: `Deposit cheque ${q.instrument_no} from ${q.party_name}`,
      detail: `${q.cheque_ref} · Rs ${formatPkr(q.amount)} · dated ${q.cheque_date}.`, date: q.cheque_date, daysLeft: d, amount: q.amount,
      firm: null, link: '/cheques'
    });
  }
  // Companies paid this year whose ATL status is unknown, inactive or not checked for 30 days (withholding tax).
  const atl = await many<{ id: number; name_en: string; atl_status: string | null; atl_checked_on: string | null }>(
    c,
    `select p.id, p.name_en, p.atl_status, to_char(p.atl_checked_on, 'YYYY-MM-DD') as atl_checked_on from parties p
      where p.kind = 'supplier' and p.active
        and (p.atl_status is distinct from 'active' or p.atl_checked_on is null or p.atl_checked_on < $1::date - 30)`,
    [today]
  );
  for (const p of atl) {
    out.push({
      key: `atl-${p.id}`, kind: 'atl_check', level: p.atl_status === 'inactive' ? 'warn' : 'info', remindToday: false,
      title: p.atl_status === 'inactive' ? `${p.name_en} is not on FBR's Active Taxpayers List` : `Check ${p.name_en} on FBR's Active Taxpayers List`,
      detail: p.atl_status === 'inactive' ? 'Withholding tax on payments is at the higher (non-filer) rate.' :
        p.atl_checked_on ? `Last checked ${p.atl_checked_on}.` : 'Never checked.',
      date: null, daysLeft: null, amount: null, firm: null, link: `/purchases/companies/${p.id}`
    });
  }
  const rank = { urgent: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.level] - rank[b.level] || (a.daysLeft ?? -9999) - (b.daysLeft ?? -9999));
}

/** Per dealer code: active securities, what is owed on its orders, and the cushion between them. */
export async function dealerCodeCushions(c: Db, supplierId: number | null = null) {
  return many<{
    dealer_code_id: number; dealer_code: string; dealer_title: string; district: string | null; supplier_id: number; supplier_name: string;
    firm_id: number; firm_code: string; securities: string; free_securities: string; payable: string; pending: string; cushion: string; active: boolean;
  }>(
    c,
    `select dc.id as dealer_code_id, dc.code as dealer_code, dc.title as dealer_title, dc.district, dc.supplier_id, sp.name_en as supplier_name,
            dc.firm_id, fi.code as firm_code, dc.active,
            coalesce(s.amount, 0)::numeric(18,2) as securities, coalesce(s.free, 0)::numeric(18,2) as free_securities,
            coalesce(o.payable, 0)::numeric(18,2) as payable, coalesce(o.pending, 0)::numeric(18,2) as pending,
            (coalesce(s.amount, 0) - greatest(coalesce(o.payable, 0), 0))::numeric(18,2) as cushion
       from dealer_codes dc join parties sp on sp.id = dc.supplier_id join firms fi on fi.id = dc.firm_id
       left join (select s.dealer_code_id, sum(s.amount) as amount,
                         sum(case when st.used = 0 and st.committed = 0 then s.amount else 0 end) as free
                    from securities s join security_status st on st.security_id = s.id
                   where s.status = 'active' group by s.dealer_code_id) s on s.dealer_code_id = dc.id
       left join (select co.dealer_code_id, sum(st.payable) as payable,
                         sum(case when co.status = 'open' then greatest(st.order_value - st.invoiced_amount, 0) else 0 end) as pending
                    from company_orders co join company_order_status st on st.company_order_id = co.id
                   where co.status <> 'cancelled' group by co.dealer_code_id) o on o.dealer_code_id = dc.id
      where ($1::int is null or dc.supplier_id = $1)
      order by sp.name_en, fi.id, dc.code`,
    [supplierId]
  );
}
