import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import type { Db } from '../db.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound, rule } from '../lib/errors.js';
import { Amount, AmountOrZero, fromPaisa, toPaisa } from '../lib/money.js';
import { ACC, accountId, firmId, postEntry } from '../services/posting.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Payment modes used with the companies and banks (finance questionnaire, Nov 2026). */
export const MODES = ['cash', 'cheque', 'online', 'bg_adj', 'dd', 'cds', 'cpr', 'dcf', 'dcf_adj'] as const;
const NEEDS_REFERENCE = new Set(['cheque', 'online', 'dd', 'cds', 'cpr']);

const Attachment = z.object({
  mime: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  data: z.string().min(100).max(4_300_000) // base64, about 3 MB
});

const VoucherLine = z.object({
  accountId: z.number().int(),
  amount: Amount,
  partyId: z.number().int().nullish(),
  branchId: z.number().int().nullish(),
  memo: z.string().trim().max(200).nullish()
});

const VoucherInput = z.object({
  kind: z.enum(['payment', 'receipt']),
  businessDate: DateStr.optional(),
  moneyAccountId: z.number().int(),
  mode: z.enum(MODES),
  referenceNo: z.string().trim().max(60).nullish(),
  /** Paid to / received from. Payable and receivable lines default to this party. */
  partyId: z.number().int().nullish(),
  narration: z.string().trim().min(3).max(500),
  lines: z.array(VoucherLine).min(1).max(50),
  /** Payments to a company can be allocated to its orders (an advance if the order is not yet invoiced). */
  allocations: z.array(z.object({ companyOrderId: z.number().int(), amount: Amount })).max(50).default([]),
  attachment: Attachment.nullish(),
  /** Withholding tax kept back from a payment to a company and owed to FBR (2350): the bank pays the rest. */
  withholding: Amount.nullish(),
  /** Expense category (and sub-category) the payment is booked under. */
  expenseCategoryId: z.number().int().nullish()
});

const OpeningInput = z.object({
  businessDate: DateStr,
  narration: z.string().trim().min(3).max(500),
  lines: z
    .array(
      z.object({
        accountId: z.number().int(),
        partyId: z.number().int().nullish(),
        branchId: z.number().int().nullish(),
        debit: AmountOrZero.default('0.00'),
        credit: AmountOrZero.default('0.00'),
        memo: z.string().trim().max(200).nullish()
      })
    )
    .min(1)
    .max(500),
  /** Put any difference to Opening equity (3300) instead of refusing an unbalanced voucher. */
  balanceToEquity: z.boolean().default(false),
  /** Which agency's books these balances belong to. */
  firmId: z.number().int().nullish()
});

/** Decode an upload and confirm the bytes really are the type claimed. */
export function decodeAttachment(a: z.infer<typeof Attachment>): Buffer {
  const buf = Buffer.from(a.data, 'base64');
  if (buf.length === 0 || buf.length > 3 * 1024 * 1024) throw rule('The proof file must be under 3 MB');
  const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const png = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
  const pdf = buf.subarray(0, 5).toString('latin1') === '%PDF-';
  const ok =
    (a.mime === 'image/jpeg' && jpeg) || (a.mime === 'image/png' && png) || (a.mime === 'image/webp' && webp) || (a.mime === 'application/pdf' && pdf);
  if (!ok) throw rule('The proof file is not a valid image or PDF');
  return buf;
}

async function saveAttachment(c: Db, voucherId: string, a: z.infer<typeof Attachment>, userId: number) {
  const buf = decodeAttachment(a);
  const r = await one<{ id: string }>(
    c,
    `insert into voucher_attachments(voucher_id, mime, bytes, size, sha256, created_by) values ($1,$2,$3,$4,$5,$6) returning id`,
    [voucherId, a.mime, buf, buf.length, createHash('sha256').update(buf).digest('hex'), userId]
  );
  return r.id;
}

interface AccountRow {
  id: number;
  code: string;
  name: string;
  type: string;
  control: string | null;
  postable: boolean;
  active: boolean;
  parent_code: string | null;
  firm_id: number | null;
}

async function loadAccount(c: Db, id: number): Promise<AccountRow> {
  const a = await maybeOne<AccountRow>(
    c,
    `select a.id, a.code, a.name, a.type, a.control, a.postable, a.active, p.code as parent_code, a.firm_id
       from accounts a left join accounts p on p.id = a.parent_id where a.id = $1`,
    [id]
  );
  if (!a) throw notFound('Account');
  if (!a.postable || !a.active) throw rule(`${a.code} ${a.name} is not open for entries`);
  return a;
}

async function allocateToOrders(
  c: Db,
  voucherId: string,
  supplierId: number | null,
  available: bigint,
  allocs: { companyOrderId: number; amount: string }[],
  userId: number
) {
  if (allocs.length === 0) return;
  if (!supplierId) throw rule('Choose the company paid before allocating to its orders');
  let total = 0n;
  const seen = new Set<number>();
  for (const a of allocs) {
    if (seen.has(a.companyOrderId)) throw rule('An order appears twice in the allocations');
    seen.add(a.companyOrderId);
    total += toPaisa(a.amount);
  }
  if (total > available) throw rule('Allocations are more than the payment');
  for (const a of allocs) {
    await c.query(
      'insert into company_payment_allocations(voucher_id, company_order_id, amount, created_by) values ($1,$2,$3,$4)',
      [voucherId, a.companyOrderId, a.amount, userId]
    );
  }
}

export async function voucherRoutes(app: FastifyInstance) {
  const { config } = app.deps;
  app.get('/vouchers', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) => {
    const q = z
      .object({ kind: z.enum(['payment', 'receipt']).optional(), from: DateStr.optional(), to: DateStr.optional(), partyId: z.coerce.number().int().optional() })
      .parse(req.query);
    return app.read(req, (c) =>
      many(
        c,
        `select v.id, v.kind, v.business_date, v.mode, v.reference_no, v.narration, v.amount, v.party_id,
                p.name_en as party_name, a.code as money_account_code, a.name as money_account_name,
                e.id as entry_id, e.entry_no, e.reversed_by is not null as reversed, u.full_name as created_by_name,
                (select count(*) from voucher_attachments x where x.voucher_id = v.id)::int as attachments,
                (select coalesce(sum(amount),0) from company_payment_allocations x where x.voucher_id = v.id) as allocated,
                v.withholding, v.expense_category_id, coalesce(pc.name || ' › ', '') || ec.name as expense_category
           from cash_vouchers v join accounts a on a.id = v.money_account_id join journal_entries e on e.id = v.journal_entry_id
           left join parties p on p.id = v.party_id join users u on u.id = v.created_by
           left join expense_categories ec on ec.id = v.expense_category_id left join expense_categories pc on pc.id = ec.parent_id
          where ($1::text is null or v.kind = $1) and ($2::date is null or v.business_date >= $2)
            and ($3::date is null or v.business_date <= $3) and ($4::int is null or v.party_id = $4)
          order by v.business_date desc, v.id desc limit 500`,
        [q.kind ?? null, q.from ?? null, q.to ?? null, q.partyId ?? null]
      )
    );
  });

  app.get('/vouchers/:id', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return app.read(req, async (c) => {
      const v = await maybeOne(
        c,
        `select v.*, p.name_en as party_name, p.kind as party_kind, a.code as money_account_code, a.name as money_account_name,
                e.entry_no, e.reversed_by is not null as reversed, rb.entry_no as reversed_by_no, u.full_name as created_by_name
           from cash_vouchers v join accounts a on a.id = v.money_account_id join journal_entries e on e.id = v.journal_entry_id
           left join journal_entries rb on rb.id = e.reversed_by
           left join parties p on p.id = v.party_id join users u on u.id = v.created_by where v.id = $1`,
        [id]
      );
      if (!v) throw notFound('Voucher');
      const lines = await many(
        c,
        `select l.line_no, l.debit, l.credit, l.memo, a.id as account_id, a.code as account_code, a.name as account_name,
                p.name_en as party_name, b.code as branch_code
           from journal_lines l join accounts a on a.id = l.account_id left join parties p on p.id = l.party_id
           left join branches b on b.id = l.branch_id where l.entry_id = $1 order by l.line_no`,
        [v.journal_entry_id]
      );
      const attachments = await many(
        c, 'select id, mime, size, created_at from voucher_attachments where voucher_id = $1 order by id', [id]);
      const allocations = await many(
        c,
        `select x.id, x.amount, o.id as company_order_id, o.order_no, o.company_order_no
           from company_payment_allocations x join company_orders o on o.id = x.company_order_id where x.voucher_id = $1 order by x.id`,
        [id]
      );
      return { ...v, lines, attachments, allocations };
    });
  });

  app.get('/vouchers/:id/attachments/:attId', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req, reply) => {
    const { id, attId } = z.object({ id: z.coerce.number().int(), attId: z.coerce.number().int() }).parse(req.params);
    const f = await app.read(req, (c) =>
      maybeOne<{ mime: string; bytes: Buffer }>(c, 'select mime, bytes from voucher_attachments where id = $1 and voucher_id = $2', [attId, id])
    );
    if (!f) throw notFound('Attachment');
    return reply
      .header('content-type', f.mime)
      .header('content-disposition', 'inline')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=86400')
      .send(f.bytes);
  });

  // CPV / CRV. Posted at once: a payment credits the cash/bank account and debits the lines;
  // a receipt debits the cash/bank account and credits the lines.
  app.post('/vouchers', { preHandler: requirePerm('voucher.create'), bodyLimit: 6 * 1024 * 1024 }, async (req) => {
    const b = VoucherInput.parse(req.body);
    const date = b.businessDate ?? app.today();
    if (NEEDS_REFERENCE.has(b.mode) && !b.referenceNo) throw rule('Enter the cheque, transaction or instrument number');
    if (b.kind === 'receipt' && b.allocations.length) throw rule('Only payments to companies are allocated to orders');
    return app.mutate(req, 'vouchers.create', async (c) => {
      const money = await loadAccount(c, b.moneyAccountId);
      const isFacility = money.type === 'liability' && money.parent_code === '2200';
      if (!(money.control === 'cash' || money.control === 'bank' || isFacility)) {
        throw rule('Pay from or into a cash account, a bank account or a bank facility (DCF)');
      }
      if ((b.mode === 'cash') !== (money.control === 'cash')) {
        throw rule(b.mode === 'cash' ? 'A cash voucher must use a cash account' : 'A cash account can only be used with the cash mode');
      }
      let party: { id: number; kind: string; name_en: string } | null = null;
      if (b.partyId) {
        party = await maybeOne(c, 'select id, kind, name_en from parties where id = $1', [b.partyId]);
        if (!party) throw notFound('Party');
      }
      let total = 0n;
      const lines = [];
      for (const l of b.lines) {
        const a = await loadAccount(c, l.accountId);
        if (a.id === money.id) throw rule('A line cannot use the same account the money comes from or goes to');
        let partyId = l.partyId ?? null;
        if (a.control === 'receivable' || a.control === 'payable') {
          partyId = partyId ?? party?.id ?? null;
          if (!partyId) throw rule(`${a.code} ${a.name} needs a party on the line`);
          if (b.kind === 'receipt' && a.control === 'receivable') {
            const k = await one<{ kind: string }>(c, 'select kind from parties where id = $1', [partyId]);
            if (k.kind === 'customer') throw rule('Money from customers is recorded on the Receipts screen, so it can be matched to their OGs');
          }
        } else if (partyId) {
          throw rule(`${a.code} ${a.name} does not keep balances by party; leave the party empty on that line`);
        }
        total += toPaisa(l.amount);
        lines.push({
          accountId: a.id,
          partyId,
          branchId: l.branchId ?? null,
          memo: l.memo ?? null,
          [b.kind === 'payment' ? 'debit' : 'credit']: l.amount
        });
      }
      const amount = fromPaisa(total);
      const wht = b.withholding ? toPaisa(b.withholding) : 0n;
      if (wht > 0n) {
        if (b.kind !== 'payment' || party?.kind !== 'supplier') throw rule('Withholding tax is deducted on payments to a company');
        if (wht >= total) throw rule('The withholding tax must be less than the payment');
      }
      if (b.expenseCategoryId) {
        if (b.kind !== 'payment') throw rule('Expense categories are for payments');
        const cat = await maybeOne<{ account_id: number; active: boolean }>(c, 'select account_id, active from expense_categories where id = $1', [b.expenseCategoryId]);
        if (!cat?.active) throw rule('Choose an active expense category');
        if (!b.lines.every((l) => l.accountId === cat.account_id)) throw rule('The expense lines must use the account of the chosen category');
      }
      // The voucher belongs to the agency whose cash or bank account it uses.
      const fid = money.firm_id ?? (await firmId(c, config.FIRM_CODE));
      const ref = b.referenceNo ? ` (${b.mode.toUpperCase()} ${b.referenceNo})` : '';
      const entry = await postEntry(c, {
        firmId: fid,
        businessDate: date,
        narration: `${b.narration}${ref}`,
        sourceType: b.kind === 'payment' ? 'payment_voucher' : 'receipt_voucher',
        // Bank and DCF vouchers are numbered BPV/BRV as in EduSoft; cash ones CPV/CRV.
        docPrefix: money.control === 'cash' ? null : b.kind === 'payment' ? 'BPV' : 'BRV',
        createdBy: req.user!.id,
        lines: [
          ...lines,
          { accountId: money.id, [b.kind === 'payment' ? 'credit' : 'debit']: fromPaisa(total - wht), memo: party ? party.name_en : null },
          ...(wht > 0n ? [{ accountId: await accountId(c, '2350'), credit: fromPaisa(wht), memo: `Withholding tax deducted from ${party!.name_en}` }] : [])
        ]
      });
      const v = await one<{ id: string }>(
        c,
        `insert into cash_vouchers(kind, business_date, money_account_id, mode, reference_no, party_id, narration, amount, journal_entry_id, created_by,
                                   withholding, expense_category_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
        [b.kind, date, money.id, b.mode, b.referenceNo ?? null, party?.id ?? null, b.narration, amount, entry.id, req.user!.id,
         fromPaisa(wht), b.expenseCategoryId ?? null]
      );
      if (b.allocations.length) {
        if (party?.kind !== 'supplier') throw rule('Only payments to a company can be allocated to company orders');
        await allocateToOrders(c, v.id, party.id, total, b.allocations, req.user!.id);
      }
      if (b.attachment) await saveAttachment(c, v.id, b.attachment, req.user!.id);
      // A cheque written on one of AKB's bank accounts uses up a leaf of its cheque book.
      if (b.kind === 'payment' && b.mode === 'cheque' && money.control === 'bank' && b.referenceNo) {
        await useChequeLeaf(c, money.id, b.referenceNo, v.id, req.user!.id);
      }
      await audit(c, req.user!.id, 'create', b.kind === 'payment' ? 'payment_voucher' : 'receipt_voucher', v.id, {
        entryNo: entry.entryNo, amount, mode: b.mode, referenceNo: b.referenceNo, partyId: party?.id, allocations: b.allocations,
        attachment: !!b.attachment
      });
      return { id: v.id, entryNo: entry.entryNo, amount };
    });
  });

  // Proof added after the voucher (the IBFT screenshot often arrives later).
  app.post('/vouchers/:id/attachments', { preHandler: requirePerm('voucher.create'), bodyLimit: 6 * 1024 * 1024 }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const a = Attachment.parse(req.body);
    return app.mutate(req, 'vouchers.attach', async (c) => {
      const v = await maybeOne(c, 'select id from cash_vouchers where id = $1', [id]);
      if (!v) throw notFound('Voucher');
      const attId = await saveAttachment(c, String(id), a, req.user!.id);
      await audit(c, req.user!.id, 'attach', 'voucher', id, { mime: a.mime });
      return { id: attId };
    });
  });

  // Allocate (more of) an earlier payment to company orders.
  app.post('/vouchers/:id/allocations', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const { allocations } = z
      .object({ allocations: z.array(z.object({ companyOrderId: z.number().int(), amount: Amount })).min(1).max(50) })
      .parse(req.body);
    return app.mutate(req, 'vouchers.allocate', async (c) => {
      const v = await maybeOne<{ kind: string; party_id: number | null; amount: string }>(c, 'select * from cash_vouchers where id = $1', [id]);
      if (!v) throw notFound('Voucher');
      if (v.kind !== 'payment') throw rule('Only payments to companies are allocated to orders');
      const used = await one<{ s: string }>(c, 'select coalesce(sum(amount),0) as s from company_payment_allocations where voucher_id = $1', [id]);
      await allocateToOrders(c, String(id), v.party_id, toPaisa(v.amount) - toPaisa(used.s), allocations, req.user!.id);
      await audit(c, req.user!.id, 'allocate', 'payment_voucher', id, { allocations });
      return { id };
    });
  });

  // Opening balances (OPV). Waits for a second person to approve, on the Approvals screen.
  app.post('/vouchers/opening', { preHandler: requirePerm('opening.create') }, async (req) => {
    const b = OpeningInput.parse(req.body);
    return app.mutate(req, 'opening.create', async (c) => {
      let d = 0n;
      let cr = 0n;
      const lines = [];
      for (const l of b.lines) {
        const ld = toPaisa(l.debit);
        const lc = toPaisa(l.credit);
        if ((ld > 0n) === (lc > 0n)) throw rule('Each line needs either a debit or a credit, not both');
        const a = await loadAccount(c, l.accountId);
        if ((a.control === 'receivable' || a.control === 'payable') && !l.partyId) {
          throw rule(`${a.code} ${a.name} needs a party on each line`);
        }
        d += ld;
        cr += lc;
        lines.push({ accountId: a.id, partyId: l.partyId ?? null, branchId: l.branchId ?? null, debit: l.debit, credit: l.credit, memo: l.memo ?? null });
      }
      if (d !== cr) {
        if (!b.balanceToEquity) {
          throw rule(`Debits ${fromPaisa(d)} and credits ${fromPaisa(cr)} differ by ${fromPaisa(d > cr ? d - cr : cr - d)}`);
        }
        const eq = await accountId(c, ACC.openingEquity);
        lines.push(
          d > cr
            ? { accountId: eq, partyId: null, branchId: null, debit: '0.00', credit: fromPaisa(d - cr), memo: 'Balancing figure' }
            : { accountId: eq, partyId: null, branchId: null, debit: fromPaisa(cr - d), credit: '0.00', memo: 'Balancing figure' }
        );
      }
      const fid = b.firmId ?? (await firmId(c, config.FIRM_CODE));
      const e = await postEntry(c, {
        firmId: fid,
        businessDate: b.businessDate,
        narration: b.narration,
        sourceType: 'opening',
        createdBy: req.user!.id,
        status: 'pending_approval',
        lines
      });
      await audit(c, req.user!.id, 'submit', 'opening_voucher', e.id, { date: b.businessDate, lines: lines.length });
      return { id: e.id, status: 'pending_approval' };
    });
  });
}

/** Record that a cheque leaf of AKB's own cheque book was used. Books are optional: a cheque with no book is let through. */
export async function useChequeLeaf(c: Db, bankAccountId: number, reference: string, voucherId: string | null, userId: number) {
  const m = /^([A-Za-z]*)[\s-]*0*(\d{1,15})$/.exec(reference.trim());
  if (!m) return;
  const prefix = m[1] ? m[1].toUpperCase() : null;
  const leaf = BigInt(m[2]!);
  const book = await maybeOne<{ id: number }>(
    c,
    `select id from cheque_books where bank_account_id = $1 and first_leaf <= $2 and last_leaf >= $2
        and ($3::text is null or upper(coalesce(prefix,'')) = $3 or prefix is null)
      order by (upper(coalesce(prefix,'')) = coalesce($3,'')) desc limit 1`,
    [bankAccountId, leaf.toString(), prefix]
  );
  if (!book) return;
  const used = await maybeOne<{ status: string }>(c, 'select status from cheque_leaves where cheque_book_id = $1 and leaf_no = $2', [book.id, leaf.toString()]);
  if (used) throw rule(`Cheque ${reference} has already been ${used.status === 'used' ? 'used' : 'cancelled'}`);
  await c.query('insert into cheque_leaves(cheque_book_id, leaf_no, status, voucher_id, created_by) values ($1,$2,$3,$4,$5)', [
    book.id, leaf.toString(), 'used', voucherId, userId
  ]);
}

/** The July–June year a date falls in, and its first and last day: "2026-27" → 2026-07-01 .. 2027-06-30. */
export function fiscalYearRange(fy: string): { from: string; to: string } {
  const start = Number(fy.slice(0, 4));
  return { from: `${start}-07-01`, to: `${start + 1}-06-30` };
}

/** Income and expense balances of one agency up to a date, closed to retained earnings. */
async function closingLines(c: Db, firm: number, to: string) {
  const rows = await many<{ account_id: number; code: string; name: string; type: string; balance: string }>(
    c,
    `select a.id as account_id, a.code, a.name, a.type, sum(pl.credit - pl.debit) as balance
       from posted_lines pl join accounts a on a.id = pl.account_id
      where a.type in ('income','expense') and pl.firm_id = $1 and pl.business_date <= $2
      group by a.id, a.code, a.name, a.type having sum(pl.credit - pl.debit) <> 0
      order by a.code`,
    [firm, to]
  );
  let profit = 0n;
  for (const r of rows) profit += toPaisa(r.balance);
  return { rows, profit: fromPaisa(profit) };
}

export async function moneyRoutes(app: FastifyInstance) {
  const { config } = app.deps;
  const DateQ = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

  // ---------------- Cheque books ----------------
  app.get('/cheque-books', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select b.*, a.code as account_code, a.name as account_name, u.full_name as created_by_name,
                (b.last_leaf - b.first_leaf + 1)::int as leaves,
                (select count(*) from cheque_leaves l where l.cheque_book_id = b.id and l.status = 'used')::int as used,
                (select count(*) from cheque_leaves l where l.cheque_book_id = b.id and l.status = 'cancelled')::int as cancelled,
                (select min(n) from generate_series(b.first_leaf, b.last_leaf) n
                  where not exists (select 1 from cheque_leaves l where l.cheque_book_id = b.id and l.leaf_no = n)) as next_leaf
           from cheque_books b join accounts a on a.id = b.bank_account_id join users u on u.id = b.created_by
          order by a.code, b.first_leaf`
      )
    )
  );

  app.get('/cheque-books/:id', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return app.read(req, async (c) => {
      const b = await maybeOne(
        c,
        `select b.*, a.code as account_code, a.name as account_name from cheque_books b join accounts a on a.id = b.bank_account_id where b.id = $1`,
        [id]
      );
      if (!b) throw notFound('Cheque book');
      const leaves = await many(
        c,
        `select n as leaf_no, l.status, l.reason, l.created_at, u.full_name as by_name, v.id as voucher_id, e.entry_no, v.amount,
                p.name_en as party_name, v.business_date
           from cheque_books b cross join generate_series(b.first_leaf, b.last_leaf) n
           left join cheque_leaves l on l.cheque_book_id = b.id and l.leaf_no = n
           left join users u on u.id = l.created_by
           left join cash_vouchers v on v.id = l.voucher_id left join journal_entries e on e.id = v.journal_entry_id
           left join parties p on p.id = v.party_id
          where b.id = $1 order by n`,
        [id]
      );
      return { ...b, leaves };
    });
  });

  app.post('/cheque-books', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const b = z
      .object({
        bankAccountId: z.number().int(),
        prefix: z.string().trim().regex(/^[A-Za-z]{0,6}$/, 'The prefix is letters only').nullish(),
        firstLeaf: z.number().int().positive(),
        lastLeaf: z.number().int().positive(),
        receivedDate: DateQ.optional(),
        note: z.string().trim().max(300).nullish()
      })
      .parse(req.body);
    if (b.lastLeaf < b.firstLeaf) throw rule('The last leaf comes before the first');
    if (b.lastLeaf - b.firstLeaf >= 1000) throw rule('A cheque book has at most 1,000 leaves');
    return app.mutate(req, 'cheque-books.create', async (c) => {
      const r = await one<{ id: number }>(
        c,
        `insert into cheque_books(bank_account_id, prefix, first_leaf, last_leaf, received_date, note, created_by)
         values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [b.bankAccountId, b.prefix ? b.prefix.toUpperCase() : null, b.firstLeaf, b.lastLeaf, b.receivedDate ?? app.today(), b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'cheque_book', r.id, b);
      return { id: r.id };
    });
  });

  app.post('/cheque-books/:id/cancel-leaf', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ leafNo: z.number().int().positive(), reason: z.string().trim().min(3, 'Give the reason').max(300) }).parse(req.body);
    return app.mutate(req, 'cheque-books.cancel-leaf', async (c) => {
      const book = await maybeOne(c, 'select id from cheque_books where id = $1', [id]);
      if (!book) throw notFound('Cheque book');
      const used = await maybeOne<{ status: string }>(c, 'select status from cheque_leaves where cheque_book_id = $1 and leaf_no = $2', [id, b.leafNo]);
      if (used) throw rule(`Leaf ${b.leafNo} is already ${used.status}`);
      await c.query('insert into cheque_leaves(cheque_book_id, leaf_no, status, reason, created_by) values ($1,$2,$3,$4,$5)', [
        id, b.leafNo, 'cancelled', b.reason, req.user!.id
      ]);
      await audit(c, req.user!.id, 'cancel_leaf', 'cheque_book', id, b);
      return { id, leafNo: b.leafNo };
    });
  });

  // ---------------- Transfers between cash and bank accounts (TV) ----------------
  app.get('/transfers', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) => {
    const q = z.object({ from: DateQ.optional(), to: DateQ.optional() }).parse(req.query);
    return app.read(req, (c) =>
      many(
        c,
        `select t.*, fa.code as from_code, fa.name as from_name, ta.code as to_code, ta.name as to_name,
                ff.code as from_firm, tf.code as to_firm, e1.entry_no as from_entry_no, e2.entry_no as to_entry_no,
                e1.reversed_by is not null as reversed, u.full_name as created_by_name
           from fund_transfers t join accounts fa on fa.id = t.from_account_id join accounts ta on ta.id = t.to_account_id
           join journal_entries e1 on e1.id = t.from_entry_id left join journal_entries e2 on e2.id = t.to_entry_id
           join firms ff on ff.id = e1.firm_id left join firms tf on tf.id = coalesce(e2.firm_id, e1.firm_id)
           join users u on u.id = t.created_by
          where ($1::date is null or t.business_date >= $1) and ($2::date is null or t.business_date <= $2)
          order by t.business_date desc, t.id desc limit 500`,
        [q.from ?? null, q.to ?? null]
      )
    );
  });

  app.post('/transfers', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const b = z
      .object({
        businessDate: DateQ.optional(),
        fromAccountId: z.number().int(),
        toAccountId: z.number().int(),
        amount: Amount,
        mode: z.enum(['cash', 'cheque', 'online', 'dd']),
        referenceNo: z.string().trim().max(60).nullish(),
        narration: z.string().trim().min(3).max(500)
      })
      .parse(req.body);
    if (b.fromAccountId === b.toAccountId) throw rule('Choose two different accounts');
    if (b.mode !== 'cash' && !b.referenceNo) throw rule('Enter the cheque or transaction number');
    const date = b.businessDate ?? app.today();
    return app.mutate(req, 'transfers.create', async (c) => {
      const from = await loadAccount(c, b.fromAccountId);
      const to = await loadAccount(c, b.toAccountId);
      for (const a of [from, to]) {
        if (a.control !== 'cash' && a.control !== 'bank') throw rule(`${a.code} ${a.name} is not a cash or bank account`);
      }
      if (b.mode === 'cash' && from.control !== 'cash' && to.control !== 'cash') throw rule('A cash transfer has cash on one side');
      if (b.mode === 'cheque' && from.control !== 'bank') throw rule('A cheque is drawn on a bank account');
      const def = await firmId(c, config.FIRM_CODE);
      const fromFirm = from.firm_id ?? def;
      const toFirm = to.firm_id ?? def;
      const ref = b.referenceNo ? ` (${b.mode.toUpperCase()} ${b.referenceNo})` : '';
      let toEntry: { id: string; entryNo: string | null } | null = null;
      let fromEntry: { id: string; entryNo: string | null };
      if (fromFirm === toFirm) {
        fromEntry = await postEntry(c, {
          firmId: fromFirm, businessDate: date, narration: `${b.narration}${ref}`, sourceType: 'transfer', createdBy: req.user!.id,
          lines: [
            { accountId: to.id, debit: b.amount, memo: `From ${from.code} ${from.name}` },
            { accountId: from.id, credit: b.amount, memo: `To ${to.code} ${to.name}` }
          ]
        });
      } else {
        // Between agencies: each agency's books show what it owes or is owed through the inter-agency account.
        const ia = await accountId(c, ACC.interAgency);
        fromEntry = await postEntry(c, {
          firmId: fromFirm, businessDate: date, narration: `${b.narration}${ref} (to another agency)`, sourceType: 'transfer', createdBy: req.user!.id,
          lines: [
            { accountId: ia, debit: b.amount, memo: `To ${to.code} ${to.name}` },
            { accountId: from.id, credit: b.amount, memo: `To ${to.code} ${to.name}` }
          ]
        });
        toEntry = await postEntry(c, {
          firmId: toFirm, businessDate: date, narration: `${b.narration}${ref} (from another agency)`, sourceType: 'transfer', createdBy: req.user!.id,
          lines: [
            { accountId: to.id, debit: b.amount, memo: `From ${from.code} ${from.name}` },
            { accountId: ia, credit: b.amount, memo: `From ${from.code} ${from.name}` }
          ]
        });
      }
      const t = await one<{ id: string }>(
        c,
        `insert into fund_transfers(business_date, from_account_id, to_account_id, amount, mode, reference_no, narration, from_entry_id, to_entry_id, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [date, from.id, to.id, b.amount, b.mode, b.referenceNo ?? null, b.narration, fromEntry.id, toEntry?.id ?? null, req.user!.id]
      );
      if (b.mode === 'cheque' && b.referenceNo) await useChequeLeaf(c, from.id, b.referenceNo, null, req.user!.id);
      await audit(c, req.user!.id, 'create', 'transfer', t.id, { ...b, entryNo: fromEntry.entryNo, toEntryNo: toEntry?.entryNo ?? null });
      return { id: t.id, entryNo: fromEntry.entryNo, toEntryNo: toEntry?.entryNo ?? null };
    });
  });

  // ---------------- Voucher remarks (ready-made narrations) ----------------
  app.get('/voucher-remarks', { preHandler: requirePerm('voucher.create', 'ledger.read', 'journal.create') }, async (req) =>
    app.read(req, (c) => many(c, 'select * from voucher_remarks order by active desc, short_word'))
  );

  const RemarkInput = z.object({
    shortWord: z.string().trim().min(1).max(20),
    description: z.string().trim().min(3).max(300),
    active: z.boolean().default(true)
  });

  app.post('/voucher-remarks', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const b = RemarkInput.parse(req.body);
    return app.mutate(req, 'voucher-remarks.create', async (c) => {
      const dup = await maybeOne(c, 'select 1 from voucher_remarks where lower(short_word) = lower($1)', [b.shortWord]);
      if (dup) throw rule(`"${b.shortWord}" is already used`);
      const r = await one<{ id: number }>(
        c, 'insert into voucher_remarks(short_word, description, active, created_by) values ($1,$2,$3,$4) returning id',
        [b.shortWord, b.description, b.active, req.user!.id]);
      await audit(c, req.user!.id, 'create', 'voucher_remark', r.id, b);
      return { id: r.id };
    });
  });

  app.put('/voucher-remarks/:id', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = RemarkInput.parse(req.body);
    return app.mutate(req, 'voucher-remarks.update', async (c) => {
      const before = await maybeOne(c, 'select * from voucher_remarks where id = $1', [id]);
      if (!before) throw notFound('Remark');
      const dup = await maybeOne(c, 'select 1 from voucher_remarks where lower(short_word) = lower($1) and id <> $2', [b.shortWord, id]);
      if (dup) throw rule(`"${b.shortWord}" is already used`);
      await c.query('update voucher_remarks set short_word=$2, description=$3, active=$4 where id=$1', [id, b.shortWord, b.description, b.active]);
      await audit(c, req.user!.id, 'update', 'voucher_remark', id, { before, after: b });
      return { id };
    });
  });

  // ---------------- Year-end closing (CLV) ----------------
  const Fy = z.string().regex(/^\d{4}-\d{2}$/).refine((v) => (Number(v.slice(0, 4)) + 1) % 100 === Number(v.slice(5)), 'A year is written like 2025-26');

  app.get('/year-close', { preHandler: requirePerm('year.close', 'ledger.read') }, async (req) => {
    const q = z.object({ fiscalYear: Fy }).parse(req.query);
    const { from, to } = fiscalYearRange(q.fiscalYear);
    return app.read(req, async (c) => {
      const firms = await many<{ id: number; code: string; name: string }>(c, 'select id, code, name from firms order by id');
      const out = [];
      for (const f of firms) {
        const done = await maybeOne<{ entry_no: string; profit: string; closing_date: string }>(
          c,
          `select e.entry_no, y.profit, y.closing_date from year_closings y join journal_entries e on e.id = y.journal_entry_id
            where y.fiscal_year = $1 and y.firm_id = $2`,
          [q.fiscalYear, f.id]
        );
        const { rows, profit } = await closingLines(c, f.id, to);
        out.push({ firm: f, closed: done, profit: done ? done.profit : profit, accounts: rows });
      }
      return { fiscalYear: q.fiscalYear, from, to, ended: app.today() > to, firms: out };
    });
  });

  app.post('/year-close', { preHandler: requirePerm('year.close') }, async (req) => {
    const b = z.object({ fiscalYear: Fy, firmId: z.number().int() }).parse(req.body);
    const { to } = fiscalYearRange(b.fiscalYear);
    if (app.today() <= to) throw rule(`The year ${b.fiscalYear} ends on ${to}; it can be closed after that`);
    return app.mutate(req, 'year-close', async (c) => {
      const f = await maybeOne<{ code: string }>(c, 'select code from firms where id = $1', [b.firmId]);
      if (!f) throw notFound('Agency');
      const done = await maybeOne(c, 'select 1 from year_closings where fiscal_year = $1 and firm_id = $2', [b.fiscalYear, b.firmId]);
      if (done) throw rule(`${f.code} is already closed for ${b.fiscalYear}`);
      const { rows, profit } = await closingLines(c, b.firmId, to);
      if (rows.length === 0) throw rule(`${f.code} has no income or expenses to close for ${b.fiscalYear}`);
      const re = await accountId(c, ACC.retainedEarnings);
      const p = toPaisa(profit);
      const lines = rows.map((r) => {
        const bal = toPaisa(r.balance); // credit balance positive
        return bal > 0n
          ? { accountId: r.account_id, debit: fromPaisa(bal), memo: `Close ${b.fiscalYear}` }
          : { accountId: r.account_id, credit: fromPaisa(-bal), memo: `Close ${b.fiscalYear}` };
      });
      if (p !== 0n) {
        lines.push(p > 0n ? { accountId: re, credit: fromPaisa(p), memo: `Profit ${b.fiscalYear}` } : { accountId: re, debit: fromPaisa(-p), memo: `Loss ${b.fiscalYear}` });
      }
      const e = await postEntry(c, {
        firmId: b.firmId, businessDate: to, narration: `Year-end closing ${b.fiscalYear} (${f.code}): income and expenses to retained earnings`,
        sourceType: 'closing', sourceId: b.fiscalYear, createdBy: req.user!.id, lines
      });
      await c.query(
        'insert into year_closings(fiscal_year, firm_id, closing_date, profit, journal_entry_id, created_by) values ($1,$2,$3,$4,$5,$6)',
        [b.fiscalYear, b.firmId, to, profit, e.id, req.user!.id]
      );
      await audit(c, req.user!.id, 'close_year', 'firm', b.firmId, { fiscalYear: b.fiscalYear, profit, entryNo: e.entryNo });
      return { entryNo: e.entryNo, profit };
    });
  });
}

// Expenses (ZaraiPOS parity): categories and sub-categories on payment vouchers, and the spending by category.
export async function expenseRoutes(app: FastifyInstance) {
  app.get('/expense-categories', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select ec.id, ec.name, ec.parent_id, pc.name as parent_name, ec.account_id, a.code as account_code, a.name as account_name, ec.active
           from expense_categories ec join accounts a on a.id = ec.account_id left join expense_categories pc on pc.id = ec.parent_id
          order by coalesce(pc.name, ec.name), ec.parent_id nulls first, ec.name`
      )
    )
  );

  const Cat = z.object({
    name: z.string().trim().min(2).max(80),
    parentId: z.number().int().nullish(),
    accountId: z.number().int().nullish(),
    active: z.boolean().default(true)
  });

  app.post('/expense-categories', { preHandler: requirePerm('accounts.manage') }, async (req) => {
    const b = Cat.parse(req.body);
    return app.mutate(req, 'expense_categories.create', async (c) => {
      let account = b.accountId ?? null;
      if (b.parentId) {
        const p = await maybeOne<{ account_id: number }>(c, 'select account_id from expense_categories where id = $1', [b.parentId]);
        if (!p) throw notFound('Category');
        account = account ?? p.account_id;
      }
      if (!account) throw rule('Choose the expense account this category is booked to');
      const r = await one<{ id: number }>(
        c, 'insert into expense_categories(name, parent_id, account_id, active) values ($1,$2,$3,$4) returning id', [b.name, b.parentId ?? null, account, b.active]);
      await audit(c, req.user!.id, 'create', 'expense_category', r.id, b);
      return r;
    });
  });

  app.put('/expense-categories/:id', { preHandler: requirePerm('accounts.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = Cat.parse(req.body);
    return app.mutate(req, 'expense_categories.update', async (c) => {
      const r = await maybeOne<{ id: number }>(
        c, 'update expense_categories set name = $2, account_id = coalesce($3, account_id), active = $4 where id = $1 returning id', [id, b.name, b.accountId ?? null, b.active]);
      if (!r) throw notFound('Category');
      await audit(c, req.user!.id, 'update', 'expense_category', id, b);
      return r;
    });
  });

  app.get('/expenses', { preHandler: requirePerm('voucher.create', 'ledger.read') }, async (req) => {
    const q = z.object({ from: DateStr, to: DateStr, categoryId: z.coerce.number().int().optional() }).parse(req.query);
    return app.read(req, async (c) => {
      const rows = await many(
        c,
        `select v.id, v.business_date, v.mode, v.reference_no, v.narration, v.amount, ma.name as paid_from,
                coalesce(pc.name, ec.name) as category, case when pc.id is null then null else ec.name end as sub_category,
                e.entry_no, e.reversed_by is not null as reversed, u.full_name as created_by_name
           from cash_vouchers v join expense_categories ec on ec.id = v.expense_category_id left join expense_categories pc on pc.id = ec.parent_id
           join accounts ma on ma.id = v.money_account_id join journal_entries e on e.id = v.journal_entry_id join users u on u.id = v.created_by
          where v.business_date between $1 and $2 and ($3::int is null or ec.id = $3 or ec.parent_id = $3)
          order by v.business_date desc, v.id desc limit 1000`,
        [q.from, q.to, q.categoryId ?? null]
      );
      const byCategory = await many(
        c,
        `select coalesce(pc.name, ec.name) as category, count(*)::int as vouchers, sum(v.amount) as amount
           from cash_vouchers v join expense_categories ec on ec.id = v.expense_category_id left join expense_categories pc on pc.id = ec.parent_id
           join journal_entries e on e.id = v.journal_entry_id
          where v.business_date between $1 and $2 and e.reversed_by is null
          group by 1 order by 3 desc`,
        [q.from, q.to]
      );
      return { rows, byCategory };
    });
  });
}
