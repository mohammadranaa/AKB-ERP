// Customer cheques kept in hand until they clear, customers' security cheques, and cash sent to the bank
// (ZaraiPOS parity, 29 Dec 2026). Decision of 1 Dec 2026: the customer's balance goes down when the cheque
// clears, not when it is received.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import type { Db } from '../db.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound, rule } from '../lib/errors.js';
import { Amount, formatPkr, fromPaisa, toPaisa } from '../lib/money.js';
import { accountId, firmId, postEntry } from '../services/posting.js';
import { postReceipt } from './receipts.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Id = z.object({ id: z.string().regex(/^\d+$/) });

const ChequeInput = z.object({
  kind: z.enum(['payment', 'security']).default('payment'),
  partyId: z.number().int(),
  ogId: z.number().int().nullish(),
  instrumentNo: z.string().trim().min(1).max(40),
  drawerBank: z.string().trim().min(2).max(80),
  chequeDate: DateStr,
  amount: Amount,
  receivedDate: DateStr.optional(),
  note: z.string().trim().max(500).nullish(),
  allocations: z.array(z.object({ ogId: z.number().int(), amount: Amount })).max(100).default([])
});

interface ChequeRow {
  id: string;
  cheque_ref: string;
  kind: 'payment' | 'security';
  party_id: number;
  og_id: string | null;
  instrument_no: string;
  drawer_bank: string;
  cheque_date: string;
  amount: string;
  status: string;
  deposit_account_id: number | null;
  planned_allocations: { ogId: number; amount: string }[];
  note: string | null;
}

async function loadCheque(c: Db, id: string): Promise<ChequeRow> {
  const r = await maybeOne<ChequeRow>(c, 'select * from customer_cheques where id = $1 for update', [id]);
  if (!r) throw notFound('Cheque');
  return r;
}

async function event(c: Db, chequeId: string, kind: string, date: string, note: string | null, userId: number) {
  await c.query('insert into customer_cheque_events(cheque_id, kind, event_date, note, created_by) values ($1,$2,$3,$4,$5)', [chequeId, kind, date, note, userId]);
}

/** The same cheque number from the same bank must not be taken twice (in hand or already posted as a receipt). */
async function assertNewCheque(c: Db, instrumentNo: string, drawerBank: string) {
  const dup = await maybeOne<{ ref: string }>(
    c,
    `select cheque_ref as ref from customer_cheques where instrument_no = $1 and lower(drawer_bank) = lower($2) and status not in ('returned','bounced')
     union all
     select receipt_no from receipts where mode = 'cheque' and instrument_no = $1 and lower(coalesce(drawer_bank,'')) = lower($2)
     limit 1`,
    [instrumentNo, drawerBank]
  );
  if (dup) throw rule(`Cheque ${instrumentNo} from ${drawerBank} is already recorded (${dup.ref})`);
}

export async function chequeRoutes(app: FastifyInstance) {
  const { config } = app.deps;

  app.get('/customer-cheques', { preHandler: requirePerm('receipt.read') }, async (req) => {
    const q = z
      .object({ status: z.string().optional(), kind: z.enum(['payment', 'security']).optional(), partyId: z.coerce.number().int().optional() })
      .parse(req.query);
    return app.read(req, async (c) => {
      const rows = await many(
        c,
        `select q.id, q.cheque_ref, q.kind, q.party_id, p.name_en as party_name, q.og_id, o.og_no, q.instrument_no, q.drawer_bank,
                q.cheque_date, q.amount, q.received_date, q.status, q.deposit_slip_no, q.deposited_date, q.closed_date,
                a.code as deposit_account_code, a.name as deposit_account_name, r.receipt_no, q.receipt_id, q.note,
                q.cheque_date - $4::date as days_to_date, u.full_name as created_by_name, q.created_at
           from customer_cheques q join parties p on p.id = q.party_id
           left join ogs o on o.id = q.og_id left join accounts a on a.id = q.deposit_account_id
           left join receipts r on r.id = q.receipt_id join users u on u.id = q.created_by
          where ($1::text is null or q.status = any(string_to_array($1, ',')))
            and ($2::text is null or q.kind = $2) and ($3::int is null or q.party_id = $3)
          order by case q.status when 'in_hand' then 0 when 'deposited' then 1 else 2 end, q.cheque_date, q.id desc
          limit 500`,
        [q.status ?? null, q.kind ?? null, q.partyId ?? null, app.today()]
      );
      const totals = await many(
        c,
        `select kind, status, count(*)::int as count, coalesce(sum(amount),0) as amount
           from customer_cheques where status in ('in_hand','deposited') group by kind, status`
      );
      return { cheques: rows, totals };
    });
  });

  app.get('/customer-cheques/:id', { preHandler: requirePerm('receipt.read') }, async (req) => {
    const { id } = Id.parse(req.params);
    return app.read(req, async (c) => {
      const q = await maybeOne(
        c,
        `select q.*, p.name_en as party_name, o.og_no, r.receipt_no, a.code as deposit_account_code, a.name as deposit_account_name
           from customer_cheques q join parties p on p.id = q.party_id left join ogs o on o.id = q.og_id
           left join receipts r on r.id = q.receipt_id left join accounts a on a.id = q.deposit_account_id where q.id = $1`,
        [id]
      );
      if (!q) throw notFound('Cheque');
      const events = await many(
        c,
        `select e.kind, e.event_date, e.note, u.full_name as by_name, e.created_at
           from customer_cheque_events e join users u on u.id = e.created_by where e.cheque_id = $1 order by e.id`,
        [id]
      );
      return { ...q, events };
    });
  });

  // A cheque received: nothing is posted until it clears.
  app.post('/customer-cheques', { preHandler: requirePerm('receipt.create') }, async (req) => {
    const b = ChequeInput.parse(req.body);
    const date = b.receivedDate ?? app.today();
    if (b.kind === 'security' && b.allocations.length) throw rule('A security cheque is not matched to OGs; it is held against them');
    return app.mutate(req, 'customer_cheques.create', async (c) => {
      const party = await maybeOne<{ kind: string; name_en: string; rep_user_id: number | null }>(c, 'select kind, name_en, rep_user_id from parties where id = $1', [b.partyId]);
      if (!party) throw notFound('Customer');
      if (party.kind !== 'customer') throw rule('Cheques from companies or others are entered as receipt vouchers');
      if (b.ogId) {
        const og = await maybeOne<{ customer_id: number }>(c, 'select customer_id from ogs where id = $1', [b.ogId]);
        if (!og || og.customer_id !== b.partyId) throw rule('The OG belongs to a different customer');
      }
      let planned = 0n;
      for (const a of b.allocations) {
        const og = await maybeOne<{ customer_id: number; og_no: string }>(c, 'select customer_id, og_no from ogs where id = $1', [a.ogId]);
        if (!og || og.customer_id !== b.partyId) throw rule('An OG in the allocation belongs to a different customer');
        planned += toPaisa(a.amount);
      }
      if (planned > toPaisa(b.amount)) throw rule('The OGs to settle add up to more than the cheque');
      await assertNewCheque(c, b.instrumentNo, b.drawerBank);
      const ref = (await one<{ n: string }>(c, "select next_doc_no('CHQ', $1) as n", [date])).n;
      const r = await one<{ id: string }>(
        c,
        `insert into customer_cheques(cheque_ref, kind, party_id, og_id, instrument_no, drawer_bank, cheque_date, amount, received_date,
                                      planned_allocations, note, rep_user_id, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
        [ref, b.kind, b.partyId, b.ogId ?? null, b.instrumentNo, b.drawerBank, b.chequeDate, b.amount, date,
         JSON.stringify(b.allocations), b.note ?? null, party.rep_user_id, req.user!.id]
      );
      await event(c, r.id, 'received', date, b.kind === 'security' ? 'Security cheque' : null, req.user!.id);
      await audit(c, req.user!.id, 'create', 'customer_cheque', ref, { kind: b.kind, party: b.partyId, amount: b.amount, instrumentNo: b.instrumentNo });
      return { id: r.id, chequeRef: ref };
    });
  });

  // Deposited in a bank with a slip. A security cheque deposited becomes a payment cheque (presented).
  app.post('/customer-cheques/:id/deposit', { preHandler: requirePerm('receipt.create') }, async (req) => {
    const { id } = Id.parse(req.params);
    const b = z.object({ bankAccountId: z.number().int(), slipNo: z.string().trim().max(40).nullish(), date: DateStr.optional() }).parse(req.body);
    const date = b.date ?? app.today();
    return app.mutate(req, 'customer_cheques.deposit', async (c) => {
      const q = await loadCheque(c, id);
      if (q.status !== 'in_hand') throw rule(`This cheque is ${q.status.replace('_', ' ')}`);
      const acct = await maybeOne<{ control: string | null }>(c, 'select control from accounts where id = $1 and postable and active', [b.bankAccountId]);
      if (acct?.control !== 'bank') throw rule('Choose the bank account the cheque was deposited in');
      if (q.cheque_date > date) throw rule(`The cheque is dated ${q.cheque_date}; it cannot be deposited before then`);
      await c.query(
        `update customer_cheques set status = 'deposited', kind = 'payment', deposit_account_id = $2, deposit_slip_no = $3, deposited_date = $4 where id = $1`,
        [id, b.bankAccountId, b.slipNo ?? null, date]
      );
      if (q.kind === 'security') await event(c, id, 'presented', date, 'Security cheque presented for payment', req.user!.id);
      await event(c, id, 'deposited', date, b.slipNo ? `Slip ${b.slipNo}` : null, req.user!.id);
      await audit(c, req.user!.id, 'deposit', 'customer_cheque', q.cheque_ref, { bankAccountId: b.bankAccountId, slipNo: b.slipNo });
      return { id, status: 'deposited' };
    });
  });

  // Cleared by the bank: now the receipt is posted and matched to the OGs planned at receipt
  // (as far as they are still outstanding; the rest stays as an advance).
  app.post('/customer-cheques/:id/clear', { preHandler: requirePerm('receipt.create') }, async (req) => {
    const { id } = Id.parse(req.params);
    const b = z.object({ date: DateStr.optional() }).parse(req.body ?? {});
    const date = b.date ?? app.today();
    return app.mutate(req, 'customer_cheques.clear', async (c) => {
      const q = await loadCheque(c, id);
      if (q.status !== 'deposited') throw rule(q.status === 'in_hand' ? 'Deposit the cheque first' : `This cheque is ${q.status}`);
      const allocations: { ogId: number; amount: string }[] = [];
      let left = toPaisa(q.amount);
      for (const a of q.planned_allocations) {
        const og = await maybeOne<{ status: string; outstanding: string }>(
          c, 'select o.status, s.outstanding from ogs o join og_status s on s.og_id = o.id where o.id = $1', [a.ogId]);
        if (!og || og.status !== 'approved') continue;
        const amt = [toPaisa(a.amount), toPaisa(og.outstanding), left].reduce((m, v) => (v < m ? v : m));
        if (amt <= 0n) continue;
        allocations.push({ ogId: a.ogId, amount: fromPaisa(amt) });
        left -= amt;
      }
      const rec = await postReceipt(
        c,
        config.FIRM_CODE,
        {
          partyId: q.party_id, mode: 'cheque', accountId: q.deposit_account_id!, instrumentNo: q.instrument_no, drawerBank: q.drawer_bank,
          amount: q.amount, note: `Cheque ${q.cheque_ref} cleared${q.note ? ` · ${q.note}` : ''}`, allocations
        },
        date,
        req.user!.id
      );
      await c.query(`update customer_cheques set status = 'cleared', closed_date = $2, receipt_id = $3 where id = $1`, [id, date, rec.id]);
      await event(c, id, 'cleared', date, rec.receiptNo, req.user!.id);
      await audit(c, req.user!.id, 'clear', 'customer_cheque', q.cheque_ref, { receiptNo: rec.receiptNo });
      return { id, status: 'cleared', receiptNo: rec.receiptNo, entryNo: rec.entryNo, allocated: rec.allocated, advance: rec.advance };
    });
  });

  // Bounced: nothing was posted, so the customer's balance never changed. Bank charges, if any, are charged to them.
  app.post('/customer-cheques/:id/bounce', { preHandler: requirePerm('cheque.return') }, async (req) => {
    const { id } = Id.parse(req.params);
    const b = z.object({ reason: z.string().trim().min(3).max(300), bankCharges: Amount.nullish(), date: DateStr.optional() }).parse(req.body);
    const date = b.date ?? app.today();
    return app.mutate(req, 'customer_cheques.bounce', async (c) => {
      const q = await loadCheque(c, id);
      if (q.status !== 'deposited' && q.status !== 'in_hand') throw rule(`This cheque is ${q.status}`);
      let entryNo: string | null = null;
      if (b.bankCharges && toPaisa(b.bankCharges) > 0n) {
        if (!q.deposit_account_id) throw rule('Bank charges only apply to a deposited cheque');
        const e = await postEntry(c, {
          firmId: await firmId(c, config.FIRM_CODE),
          businessDate: date,
          narration: `Bank charges on bounced cheque ${q.instrument_no} (${q.cheque_ref})`,
          sourceType: 'cheque_return_charges',
          sourceId: q.cheque_ref,
          createdBy: req.user!.id,
          lines: [
            { accountId: await accountId(c, '1300'), debit: b.bankCharges, partyId: q.party_id, memo: `Cheque ${q.instrument_no} bounced` },
            { accountId: q.deposit_account_id, credit: b.bankCharges, memo: `Cheque ${q.instrument_no} bounced` }
          ]
        });
        entryNo = e.entryNo;
      }
      await c.query(`update customer_cheques set status = 'bounced', closed_date = $2 where id = $1`, [id, date]);
      await event(c, id, 'bounced', date, b.reason, req.user!.id);
      await audit(c, req.user!.id, 'bounce', 'customer_cheque', q.cheque_ref, { reason: b.reason, bankCharges: b.bankCharges, entryNo });
      return { id, status: 'bounced', chargesEntryNo: entryNo };
    });
  });

  // Handed back to the customer (a security cheque no longer needed, or a cheque replaced).
  app.post('/customer-cheques/:id/return', { preHandler: requirePerm('receipt.create') }, async (req) => {
    const { id } = Id.parse(req.params);
    const b = z.object({ reason: z.string().trim().min(3).max(300), date: DateStr.optional() }).parse(req.body);
    const date = b.date ?? app.today();
    return app.mutate(req, 'customer_cheques.return', async (c) => {
      const q = await loadCheque(c, id);
      if (q.status !== 'in_hand') throw rule('Only a cheque still in hand can be given back');
      await c.query(`update customer_cheques set status = 'returned', closed_date = $2 where id = $1`, [id, date]);
      await event(c, id, 'returned', date, b.reason, req.user!.id);
      await audit(c, req.user!.id, 'return_to_customer', 'customer_cheque', q.cheque_ref, { reason: b.reason });
      return { id, status: 'returned' };
    });
  });

  // ---------------- Cash sent to the bank ----------------
  app.get('/cash-deposits', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select d.id, d.deposit_no, d.sent_date, d.amount, d.carried_by, d.slip_no, d.status, d.closed_date, d.note,
                ca.code as cash_code, ca.name as cash_name, ba.code as bank_code, ba.name as bank_name,
                se.entry_no as sent_entry_no, ce.entry_no as closed_entry_no, u.full_name as created_by_name, $1::date - d.sent_date as days
           from cash_deposits d join accounts ca on ca.id = d.cash_account_id join accounts ba on ba.id = d.bank_account_id
           join journal_entries se on se.id = d.sent_entry_id left join journal_entries ce on ce.id = d.closed_entry_id
           join users u on u.id = d.created_by
          order by case d.status when 'in_transit' then 0 else 1 end, d.sent_date desc, d.id desc limit 300`,
        [app.today()]
      )
    )
  );

  app.post('/cash-deposits', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const b = z
      .object({
        cashAccountId: z.number().int(),
        bankAccountId: z.number().int(),
        amount: Amount,
        carriedBy: z.string().trim().min(2).max(80),
        slipNo: z.string().trim().max(40).nullish(),
        date: DateStr.optional(),
        note: z.string().trim().max(300).nullish()
      })
      .parse(req.body);
    const date = b.date ?? app.today();
    return app.mutate(req, 'cash_deposits.create', async (c) => {
      const cash = await maybeOne<{ control: string | null; firm_id: number | null; name: string }>(c, 'select control, firm_id, name from accounts where id = $1 and postable and active', [b.cashAccountId]);
      const bank = await maybeOne<{ control: string | null; firm_id: number | null; name: string }>(c, 'select control, firm_id, name from accounts where id = $1 and postable and active', [b.bankAccountId]);
      if (cash?.control !== 'cash') throw rule('Choose the cash account the money leaves');
      if (bank?.control !== 'bank') throw rule('Choose the bank account it goes into');
      const bal = (await maybeOne<{ b: string }>(c, 'select balance as b from account_balances where account_id = $1', [b.cashAccountId]))?.b ?? '0.00';
      if (toPaisa(b.amount) > toPaisa(bal)) throw rule(`Only Rs ${formatPkr(bal)} is in ${cash.name}`);
      const no = (await one<{ n: string }>(c, "select next_doc_no('CD', $1) as n", [date])).n;
      const fid = cash.firm_id ?? (await firmId(c, config.FIRM_CODE));
      const e = await postEntry(c, {
        firmId: fid, businessDate: date, narration: `Cash ${no} sent to ${bank.name} with ${b.carriedBy}${b.slipNo ? ` · slip ${b.slipNo}` : ''}`,
        sourceType: 'cash_deposit', sourceId: no, docPrefix: 'TV', createdBy: req.user!.id,
        lines: [
          { accountId: await accountId(c, '1150'), debit: b.amount, memo: no },
          { accountId: b.cashAccountId, credit: b.amount, memo: no }
        ]
      });
      const d = await one<{ id: string }>(
        c,
        `insert into cash_deposits(deposit_no, sent_date, cash_account_id, bank_account_id, amount, carried_by, slip_no, sent_entry_id, note, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [no, date, b.cashAccountId, b.bankAccountId, b.amount, b.carriedBy, b.slipNo ?? null, e.id, b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'cash_deposit', no, { amount: b.amount, carriedBy: b.carriedBy, slipNo: b.slipNo });
      return { id: d.id, depositNo: no, entryNo: e.entryNo };
    });
  });

  // The bank confirms the money arrived (into the bank), or the cash comes back (cancelled).
  app.post('/cash-deposits/:id/:action', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const { id, action } = z.object({ id: z.string().regex(/^\d+$/), action: z.enum(['confirm', 'cancel']) }).parse(req.params);
    const b = z.object({ date: DateStr.optional(), slipNo: z.string().trim().max(40).nullish(), reason: z.string().trim().max(300).nullish() }).parse(req.body ?? {});
    const date = b.date ?? app.today();
    if (action === 'cancel' && !b.reason) throw rule('Give the reason the cash came back');
    return app.mutate(req, `cash_deposits.${action}`, async (c) => {
      const d = await maybeOne<{ deposit_no: string; status: string; amount: string; cash_account_id: number; bank_account_id: number; sent_date: string; slip_no: string | null }>(
        c, 'select deposit_no, status, amount, cash_account_id, bank_account_id, sent_date, slip_no from cash_deposits where id = $1 for update', [id]);
      if (!d) throw notFound('Deposit');
      if (d.status !== 'in_transit') throw rule(`This deposit is already ${d.status}`);
      if (date < d.sent_date) throw rule('The date is before the cash was sent');
      const to = action === 'confirm' ? d.bank_account_id : d.cash_account_id;
      const acc = await one<{ firm_id: number | null }>(c, 'select firm_id from accounts where id = $1', [d.cash_account_id]);
      const e = await postEntry(c, {
        firmId: acc.firm_id ?? (await firmId(c, config.FIRM_CODE)), businessDate: date,
        narration: action === 'confirm' ? `Cash ${d.deposit_no} received by the bank` : `Cash ${d.deposit_no} came back: ${b.reason}`,
        sourceType: 'cash_deposit', sourceId: d.deposit_no, docPrefix: 'TV', createdBy: req.user!.id,
        lines: [
          { accountId: to, debit: d.amount, memo: d.deposit_no },
          { accountId: await accountId(c, '1150'), credit: d.amount, memo: d.deposit_no }
        ]
      });
      await c.query(
        `update cash_deposits set status = $2, closed_entry_id = $3, closed_date = $4, closed_by = $5, slip_no = coalesce($6, slip_no),
                note = case when $7::text is null then note else coalesce(note || ' · ', '') || $7 end where id = $1`,
        [id, action === 'confirm' ? 'confirmed' : 'cancelled', e.id, date, req.user!.id, b.slipNo ?? null, b.reason ?? null]
      );
      await audit(c, req.user!.id, action, 'cash_deposit', d.deposit_no, { entryNo: e.entryNo, reason: b.reason });
      return { id, status: action === 'confirm' ? 'confirmed' : 'cancelled', entryNo: e.entryNo };
    });
  });
}
