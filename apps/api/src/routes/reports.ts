// Reports matching the ones EduSoft ships for fertilizer distribution (EduSoft review, Dec 2026):
// aging (with markup, EduSoft's "Kibor" report), profit and loss, balance sheet, cash and bank statement,
// BG usage and orders by BG, empty company orders and pending lifting, purchase / sales / tax registers,
// stock valuation and gross profit.
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import type { Db } from '../db.js';
import { many, maybeOne, one } from '../db.js';
import { notFound } from '../lib/errors.js';
import { fromPaisa, toPaisa } from '../lib/money.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Rate = z
  .string()
  .trim()
  .regex(/^\d{1,3}(\.\d{1,4})?$/, 'A rate in percent with at most four decimals');

export const AGING_BUCKETS = [
  { key: 'd0_30', label: '0–30 days', max: 30 },
  { key: 'd31_60', label: '31–60 days', max: 60 },
  { key: 'd61_90', label: '61–90 days', max: 90 },
  { key: 'd91_180', label: '91–180 days', max: 180 },
  { key: 'd180_plus', label: 'Over 180 days', max: Infinity }
] as const;

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function rateUnits(r: string): bigint {
  const [i, f = ''] = r.split('.');
  return BigInt(i || '0') * 10_000n + BigInt((f + '0000').slice(0, 4));
}

/** Markup on an amount for some days at an annual rate: amount x rate% x days / 365, rounded to the paisa. */
export function markupFor(paisa: bigint, ratePct: string, days: number): bigint {
  if (days <= 0 || paisa <= 0n) return 0n;
  const num = paisa * rateUnits(ratePct) * BigInt(days);
  const den = 1_000_000n * 365n;
  return (num + den / 2n) / den;
}

interface AgingItem { date: string; amount: bigint }

/**
 * Open items of one party, oldest first: what they were charged, less what they paid, applied oldest first (FIFO).
 * A balance the other way (an advance) is returned as a negative "unapplied" figure.
 */
export function openItems(lines: { business_date: string; charge: bigint; payment: bigint }[]): { items: AgingItem[]; unapplied: bigint } {
  const items: AgingItem[] = [];
  let credit = 0n;
  for (const l of lines) {
    if (l.charge > 0n) items.push({ date: l.business_date, amount: l.charge });
    credit += l.payment;
  }
  for (const it of items) {
    if (credit <= 0n) break;
    const used = credit < it.amount ? credit : it.amount;
    it.amount -= used;
    credit -= used;
  }
  return { items: items.filter((i) => i.amount > 0n), unapplied: credit };
}

async function firmFilter(c: Db, firmId: number | undefined) {
  if (!firmId) return null;
  const f = await maybeOne<{ id: number; code: string; name: string }>(c, 'select id, code, name from firms where id = $1', [firmId]);
  if (!f) throw notFound('Agency');
  return f;
}

export async function reportRoutes(app: FastifyInstance) {
  const canRead = requirePerm('reports.read');

  // ---------------- Aging (receivables or payables), with optional markup ----------------
  app.get('/aging', { preHandler: canRead }, async (req) => {
    const q = z
      .object({
        side: z.enum(['receivable', 'payable']).default('receivable'),
        asOf: DateStr.optional(),
        firmId: z.coerce.number().int().optional(),
        /** Annual markup rate (e.g. KIBOR + spread) charged on what is outstanding past the grace days. */
        markupRate: Rate.optional(),
        graceDays: z.coerce.number().int().min(0).max(365).default(0)
      })
      .parse(req.query);
    const asOf = q.asOf ?? app.today();
    return app.read(req, async (c) => {
      const firm = await firmFilter(c, q.firmId);
      // Reversed entries and their reversals cancel out, so they are left out of the open items.
      const rows = await many<{ party_id: number; business_date: string; debit: string; credit: string }>(
        c,
        `select pl.party_id, to_char(pl.business_date, 'YYYY-MM-DD') as business_date, pl.debit, pl.credit
           from posted_lines pl join accounts a on a.id = pl.account_id
          where a.control = $1 and pl.business_date <= $2 and pl.party_id is not null
            and pl.reversed_by is null and pl.reversal_of is null and ($3::int is null or pl.firm_id = $3)
          order by pl.party_id, pl.business_date, pl.entry_id, pl.line_no`,
        [q.side, asOf, firm?.id ?? null]
      );
      const parties = await many<{ id: number; code: string; name_en: string; kind: string; city: string | null; credit_days: number; credit_limit: string }>(
        c, 'select id, code, name_en, kind, city, credit_days, credit_limit from parties');
      const byId = new Map(parties.map((p) => [p.id, p]));
      const grouped = new Map<number, { business_date: string; charge: bigint; payment: bigint }[]>();
      for (const r of rows) {
        const d = toPaisa(r.debit);
        const cr = toPaisa(r.credit);
        const line = q.side === 'receivable' ? { business_date: r.business_date, charge: d, payment: cr } : { business_date: r.business_date, charge: cr, payment: d };
        const list = grouped.get(r.party_id) ?? [];
        list.push(line);
        grouped.set(r.party_id, list);
      }
      const totals: Record<string, bigint> = Object.fromEntries(AGING_BUCKETS.map((b) => [b.key, 0n]));
      let grand = 0n;
      let grandMarkup = 0n;
      let grandAdvance = 0n;
      const out = [];
      for (const [partyId, lines] of grouped) {
        const { items, unapplied } = openItems(lines);
        if (items.length === 0 && unapplied === 0n) continue;
        const buckets: Record<string, bigint> = Object.fromEntries(AGING_BUCKETS.map((b) => [b.key, 0n]));
        let total = 0n;
        let markup = 0n;
        let oldest: string | null = null;
        for (const it of items) {
          const age = daysBetween(it.date, asOf);
          const b = AGING_BUCKETS.find((x) => age <= x.max)!;
          buckets[b.key]! += it.amount;
          total += it.amount;
          if (!oldest) oldest = it.date;
          if (q.markupRate) markup += markupFor(it.amount, q.markupRate, age - q.graceDays);
        }
        for (const k of Object.keys(buckets)) totals[k]! += buckets[k]!;
        grand += total;
        grandMarkup += markup;
        grandAdvance += unapplied;
        const p = byId.get(partyId);
        out.push({
          party_id: partyId, code: p?.code, name: p?.name_en, kind: p?.kind, city: p?.city, credit_days: p?.credit_days,
          oldest, oldest_days: oldest ? daysBetween(oldest, asOf) : null,
          ...Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, fromPaisa(v)])),
          total: fromPaisa(total), advance: fromPaisa(unapplied), markup: q.markupRate ? fromPaisa(markup) : null
        });
      }
      out.sort((a, b) => Number(toPaisa(b.total) - toPaisa(a.total)));
      return {
        side: q.side, asOf, firm, markupRate: q.markupRate ?? null, graceDays: q.graceDays,
        buckets: AGING_BUCKETS.map((b) => ({ key: b.key, label: b.label })),
        rows: out,
        totals: {
          ...Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, fromPaisa(v)])),
          total: fromPaisa(grand), advance: fromPaisa(grandAdvance), markup: q.markupRate ? fromPaisa(grandMarkup) : null
        }
      };
    });
  });

  // ---------------- Profit and loss ----------------
  app.get('/profit-loss', { preHandler: canRead }, async (req) => {
    const q = z.object({ from: DateStr, to: DateStr, firmId: z.coerce.number().int().optional() }).parse(req.query);
    return app.read(req, async (c) => {
      const firm = await firmFilter(c, q.firmId);
      const rows = await many<{ code: string; name: string; type: string; amount: string }>(
        c,
        `select a.code, a.name, a.type,
                case when a.type = 'income' then sum(pl.credit - pl.debit) else sum(pl.debit - pl.credit) end as amount
           from posted_lines pl join accounts a on a.id = pl.account_id
          where a.type in ('income','expense') and pl.business_date between $1 and $2 and pl.source_type <> 'closing'
            and ($3::int is null or pl.firm_id = $3)
          group by a.code, a.name, a.type having sum(pl.debit - pl.credit) <> 0
          order by a.code`,
        [q.from, q.to, firm?.id ?? null]
      );
      let income = 0n;
      let expense = 0n;
      for (const r of rows) {
        if (r.type === 'income') income += toPaisa(r.amount);
        else expense += toPaisa(r.amount);
      }
      return {
        from: q.from, to: q.to, firm,
        income: rows.filter((r) => r.type === 'income'),
        expenses: rows.filter((r) => r.type === 'expense'),
        totalIncome: fromPaisa(income), totalExpenses: fromPaisa(expense), profit: fromPaisa(income - expense)
      };
    });
  });

  // ---------------- Balance sheet ----------------
  app.get('/balance-sheet', { preHandler: canRead }, async (req) => {
    const q = z.object({ asOf: DateStr.optional(), firmId: z.coerce.number().int().optional() }).parse(req.query);
    const asOf = q.asOf ?? app.today();
    return app.read(req, async (c) => {
      const firm = await firmFilter(c, q.firmId);
      const rows = await many<{ code: string; name: string; type: string; group_code: string | null; group_name: string | null; balance: string }>(
        c,
        `select a.code, a.name, a.type, g.code as group_code, g.name as group_name,
                case when a.type = 'asset' then sum(pl.debit - pl.credit) else sum(pl.credit - pl.debit) end as balance
           from posted_lines pl join accounts a on a.id = pl.account_id left join accounts g on g.id = a.parent_id
          where a.type in ('asset','liability','equity') and pl.business_date <= $1 and ($2::int is null or pl.firm_id = $2)
          group by a.code, a.name, a.type, g.code, g.name having sum(pl.debit - pl.credit) <> 0
          order by a.code`,
        [asOf, firm?.id ?? null]
      );
      // Income and expenses not yet closed to retained earnings show as this period's profit.
      const unclosed = await one<{ profit: string }>(
        c,
        `select coalesce(sum(pl.credit - pl.debit), 0) as profit
           from posted_lines pl join accounts a on a.id = pl.account_id
          where a.type in ('income','expense') and pl.business_date <= $1 and ($2::int is null or pl.firm_id = $2)`,
        [asOf, firm?.id ?? null]
      );
      const sum = (t: string) => rows.filter((r) => r.type === t).reduce((s, r) => s + toPaisa(r.balance), 0n);
      const assets = sum('asset');
      const liabilities = sum('liability');
      const equity = sum('equity') + toPaisa(unclosed.profit);
      return {
        asOf, firm,
        assets: rows.filter((r) => r.type === 'asset'),
        liabilities: rows.filter((r) => r.type === 'liability'),
        equity: rows.filter((r) => r.type === 'equity'),
        unclosedProfit: unclosed.profit,
        totalAssets: fromPaisa(assets), totalLiabilities: fromPaisa(liabilities), totalEquity: fromPaisa(equity),
        difference: fromPaisa(assets - liabilities - equity)
      };
    });
  });

  // ---------------- Cash and bank statement ----------------
  app.get('/cash-bank', { preHandler: canRead }, async (req) => {
    const q = z
      .object({ from: DateStr, to: DateStr, accountId: z.coerce.number().int().optional(), firmId: z.coerce.number().int().optional() })
      .parse(req.query);
    return app.read(req, async (c) => {
      const firm = await firmFilter(c, q.firmId);
      const accounts = await many<{ id: number; code: string; name: string; control: string; opening: string; received: string; paid: string; closing: string; firm_code: string | null }>(
        c,
        `select a.id, a.code, a.name, a.control, f.code as firm_code,
                coalesce(sum(pl.debit - pl.credit) filter (where pl.business_date < $1), 0) as opening,
                coalesce(sum(pl.debit) filter (where pl.business_date between $1 and $2), 0) as received,
                coalesce(sum(pl.credit) filter (where pl.business_date between $1 and $2), 0) as paid,
                coalesce(sum(pl.debit - pl.credit) filter (where pl.business_date <= $2), 0) as closing
           from accounts a left join firms f on f.id = a.firm_id left join posted_lines pl on pl.account_id = a.id
          where a.control in ('cash','bank') and ($3::int is null or coalesce(a.firm_id, (select id from firms where code = $4)) = $3)
          group by a.id, a.code, a.name, a.control, f.code order by a.code`,
        [q.from, q.to, firm?.id ?? null, app.deps.config.FIRM_CODE]
      );
      let lines: unknown[] = [];
      if (q.accountId) {
        const acct = accounts.find((a) => a.id === q.accountId);
        if (!acct) throw notFound('Cash or bank account');
        lines = await many(
          c,
          `select to_char(pl.business_date, 'YYYY-MM-DD') as business_date, pl.entry_id, pl.entry_no, pl.narration, pl.memo, pl.debit, pl.credit,
                  $3::numeric + sum(pl.debit - pl.credit) over (order by pl.business_date, pl.entry_id, pl.line_no) as balance
             from posted_lines pl where pl.account_id = $4 and pl.business_date between $1 and $2
            order by pl.business_date, pl.entry_id, pl.line_no`,
          [q.from, q.to, acct.opening, q.accountId]
        );
      }
      const tot = (k: 'opening' | 'received' | 'paid' | 'closing') => fromPaisa(accounts.reduce((s, a) => s + toPaisa(a[k]), 0n));
      return { from: q.from, to: q.to, firm, accounts, lines, totals: { opening: tot('opening'), received: tot('received'), paid: tot('paid'), closing: tot('closing') } };
    });
  });

  // ---------------- BG usage and orders by BG ----------------
  app.get('/bg-usage', { preHandler: requirePerm('reports.read', 'finance.read') }, async (req) => {
    const q = z.object({ status: z.enum(['active', 'all']).default('active') }).parse(req.query);
    return app.read(req, async (c) => {
      const today = app.today();
      const rows = await many(
        c,
        `select s.id, s.kind, s.bank_ref_no, s.company_ref_no, s.status, s.issue_date, s.expiry_date, s.expiry_date - $1::date as days_to_expiry,
                s.amount, st.used, st.committed, st.available, st.invoiced, st.paid, st.next_due, st.orders, st.margin_held,
                f.code as firm_code, sup.name_en as supplier_name, b.code as bank_code, dc.code as dealer_code
           from securities s join security_status st on st.security_id = s.id join firms f on f.id = s.firm_id
           join parties sup on sup.id = s.supplier_id left join banks b on b.id = s.bank_id left join dealer_codes dc on dc.id = s.dealer_code_id
          where ($2 = 'all' or s.status = 'active')
          order by sup.name_en, s.expiry_date nulls last`,
        [today, q.status]
      );
      const orders = await many(
        c,
        `select o.id, o.security_id, o.order_no, o.company_order_no, o.order_date, o.status, o.bags, p.name_en as product_name,
                st.order_value, st.invoiced_bags, st.invoiced_amount, st.received_bags, st.paid, st.payable, st.due_date
           from company_orders o join company_order_status st on st.company_order_id = o.id join products p on p.id = o.product_id
           join securities s on s.id = o.security_id
          where o.status <> 'cancelled' and ($1 = 'all' or s.status = 'active')
          order by o.security_id, o.order_date`,
        [q.status]
      );
      return { asOf: today, securities: rows, orders };
    });
  });

  // ---------------- Company orders: empty CO numbers and pending lifting ----------------
  app.get('/pending-orders', { preHandler: requirePerm('reports.read', 'purchase.read') }, async (req) => {
    const q = z.object({ olderThan: z.coerce.number().int().min(0).max(3650).default(0), emptyCo: z.enum(['true', 'false']).default('false') }).parse(req.query);
    const today = app.today();
    return app.read(req, async (c) =>
      ({
        asOf: today,
        rows: await many(
          c,
          `select o.id, o.order_no, o.company_order_no, o.order_date, $1::date - o.order_date as age_days, o.bags, st.invoiced_bags, st.received_bags,
                  o.bags - st.received_bags as bags_to_lift, round((o.bags - st.received_bags) * p.bag_kg / 1000, 2) as tons_to_lift,
                  st.order_value, st.invoiced_amount, st.paid, st.payable, s.name_en as supplier_name, p.name_en as product_name,
                  dc.code as dealer_code, f.code as firm_code, b.code as location_code
             from company_orders o join company_order_status st on st.company_order_id = o.id
             join parties s on s.id = o.supplier_id join products p on p.id = o.product_id join dealer_codes dc on dc.id = o.dealer_code_id
             join firms f on f.id = o.firm_id join branches b on b.id = o.location_id
            where o.status = 'open' and $1::date - o.order_date >= $2
              and (not $3::boolean or o.company_order_no is null)
            order by o.order_date, o.id`,
          [today, q.olderThan, q.emptyCo === 'true']
        )
      })
    );
  });

  // ---------------- Purchase register (company invoices) ----------------
  app.get('/purchase-register', { preHandler: requirePerm('reports.read', 'purchase.read') }, async (req) => {
    const q = z
      .object({ from: DateStr, to: DateStr, supplierId: z.coerce.number().int().optional(), productId: z.coerce.number().int().optional(), firmId: z.coerce.number().int().optional() })
      .parse(req.query);
    return app.read(req, async (c) => {
      const rows = await many<{ amount: string; gst: string; ait: string; discount: string; freight: string; gross: string; bags: number }>(
        c,
        `select i.id, i.invoice_no, i.invoice_date, i.bags, round(i.bags * p.bag_kg / 1000, 3) as tons,
                coalesce(i.gross, i.amount) as gross, i.discount, i.gst, i.ait, i.freight, i.amount, i.truck_no, i.bilty_no, i.gate_pass_no,
                o.order_no, o.company_order_no, s.name_en as supplier_name, s.tax_no as supplier_ntn, p.name_en as product_name,
                f.code as firm_code, dc.code as dealer_code, e.entry_no, ck.result as check_result
           from live_company_invoices i join company_orders o on o.id = i.company_order_id join parties s on s.id = o.supplier_id
           join products p on p.id = o.product_id join firms f on f.id = o.firm_id join dealer_codes dc on dc.id = o.dealer_code_id
           join journal_entries e on e.id = i.journal_entry_id left join company_invoice_checks ck on ck.invoice_id = i.id
          where i.invoice_date between $1 and $2 and ($3::int is null or o.supplier_id = $3) and ($4::int is null or o.product_id = $4)
            and ($5::int is null or o.firm_id = $5)
          order by i.invoice_date, i.id`,
        [q.from, q.to, q.supplierId ?? null, q.productId ?? null, q.firmId ?? null]
      );
      const t = (k: 'amount' | 'gst' | 'ait' | 'discount' | 'freight' | 'gross') => fromPaisa(rows.reduce((s, r) => s + toPaisa(r[k]), 0n));
      return {
        from: q.from, to: q.to, rows,
        totals: { bags: rows.reduce((s, r) => s + r.bags, 0), gross: t('gross'), discount: t('discount'), gst: t('gst'), ait: t('ait'), freight: t('freight'), amount: t('amount') }
      };
    });
  });

  // ---------------- Sales register (dispatches) ----------------
  app.get('/sales-register', { preHandler: canRead }, async (req) => {
    const q = z
      .object({ from: DateStr, to: DateStr, customerId: z.coerce.number().int().optional(), productId: z.coerce.number().int().optional(), repId: z.coerce.number().int().optional() })
      .parse(req.query);
    return app.read(req, async (c) => {
      const rows = await many<{ value: string; bags: string }>(
        c,
        `select d.id as dispatch_id, d.dispatch_no, d.business_date, o.og_no, o.manual_invoice_no, cu.name_en as customer_name, cu.city,
                p.name_en as product_name, dl.bags, round(dl.bags * p.bag_kg / 1000, 3) as tons, ol.rate, dl.bags * ol.rate as value,
                rep.full_name as rep_name, b.code as source_code, d.truck_no, d.bilty_no, d.gate_pass_no, e.entry_no
           from dispatch_lines dl join dispatches d on d.id = dl.dispatch_id join og_lines ol on ol.id = dl.og_line_id
           join ogs o on o.id = d.og_id join parties cu on cu.id = o.customer_id join products p on p.id = dl.product_id
           join branches b on b.id = d.branch_id left join users rep on rep.id = o.rep_user_id
           left join journal_entries e on e.id = d.journal_entry_id
          where d.business_date between $1 and $2 and ($3::int is null or o.customer_id = $3) and ($4::int is null or dl.product_id = $4)
            and ($5::int is null or o.rep_user_id = $5)
          order by d.business_date, d.id`,
        [q.from, q.to, q.customerId ?? null, q.productId ?? null, q.repId ?? null]
      );
      const byProduct = await many(
        c,
        `select p.name_en as product_name, sum(dl.bags)::int as bags, round(sum(dl.bags * p.bag_kg) / 1000, 3) as tons, sum(dl.bags * ol.rate) as value
           from dispatch_lines dl join dispatches d on d.id = dl.dispatch_id join og_lines ol on ol.id = dl.og_line_id
           join ogs o on o.id = d.og_id join products p on p.id = dl.product_id
          where d.business_date between $1 and $2 and ($3::int is null or o.customer_id = $3) and ($4::int is null or dl.product_id = $4)
            and ($5::int is null or o.rep_user_id = $5)
          group by p.name_en order by value desc`,
        [q.from, q.to, q.customerId ?? null, q.productId ?? null, q.repId ?? null]
      );
      return {
        from: q.from, to: q.to, rows, byProduct,
        totals: { bags: rows.reduce((s, r) => s + Number(r.bags), 0), value: fromPaisa(rows.reduce((s, r) => s + toPaisa(r.value), 0n)) }
      };
    });
  });

  // ---------------- Tax registers ----------------
  app.get('/tax-register', { preHandler: canRead }, async (req) => {
    const q = z.object({ side: z.enum(['sale', 'purchase']), from: DateStr, to: DateStr }).parse(req.query);
    return app.read(req, async (c) => {
      if (q.side === 'purchase') {
        const rows = await many<{ gst: string; ait: string; amount: string }>(
          c,
          `select i.invoice_no, i.invoice_date, s.name_en as supplier_name, s.tax_no as supplier_ntn, p.name_en as product_name, i.bags,
                  coalesce(i.gross, i.amount) - i.discount as value, i.gst, i.ait, i.amount, o.order_no, e.entry_no
             from live_company_invoices i join company_orders o on o.id = i.company_order_id join parties s on s.id = o.supplier_id
             join products p on p.id = o.product_id join journal_entries e on e.id = i.journal_entry_id
            where i.invoice_date between $1 and $2 and (i.gst > 0 or i.ait > 0)
            order by i.invoice_date, i.id`,
          [q.from, q.to]
        );
        return {
          side: q.side, from: q.from, to: q.to, rows,
          totals: { gst: fromPaisa(rows.reduce((s, r) => s + toPaisa(r.gst), 0n)), ait: fromPaisa(rows.reduce((s, r) => s + toPaisa(r.ait), 0n)) }
        };
      }
      const rows = await many<{ amount: string; tax_code: string }>(
        c,
        `select d.business_date, d.dispatch_no as doc_no, 'dispatch' as doc, o.og_no, o.manual_invoice_no, cu.name_en as customer_name,
                cu.tax_no as customer_ntn, cu.filer, t.tax_code, r.name as tax_name, t.rate, t.base, t.amount
           from dispatch_taxes t join dispatches d on d.id = t.dispatch_id join ogs o on o.id = d.og_id
           join parties cu on cu.id = o.customer_id join tax_rates r on r.code = t.tax_code
          where d.business_date between $1 and $2
         union all
         select a.business_date, a.adj_no, 'return', o.og_no, o.manual_invoice_no, cu.name_en, cu.tax_no, cu.filer, t.tax_code, r.name,
                null, -a.amount, -t.amount
           from og_adjustment_taxes t join og_adjustments a on a.id = t.adjustment_id join ogs o on o.id = a.og_id
           join parties cu on cu.id = o.customer_id join tax_rates r on r.code = t.tax_code
          where a.business_date between $1 and $2
          order by 1, 2`,
        [q.from, q.to]
      );
      const byTax: Record<string, string> = {};
      for (const r of rows) byTax[r.tax_code] = fromPaisa(toPaisa(byTax[r.tax_code] ?? '0') + toPaisa(r.amount));
      return { side: q.side, from: q.from, to: q.to, rows, totals: byTax };
    });
  });

  // ---------------- Stock valuation and gross profit ----------------
  // Purchases are expensed when bought, so these use the weighted average cost of company invoices
  // (goods cost: amount less GST and AIT) as an estimate until stock is carried at cost in the ledger.
  async function averageCosts(c: Db, asOf: string) {
    const rows = await many<{ product_id: number; bags: string; cost: string }>(
      c,
      `select o.product_id, sum(i.bags) as bags, sum(i.amount - i.gst - i.ait) as cost
         from live_company_invoices i join company_orders o on o.id = i.company_order_id
        where i.invoice_date <= $1 group by o.product_id`,
      [asOf]
    );
    const m = new Map<number, bigint>();
    for (const r of rows) {
      const bags = BigInt(r.bags);
      if (bags > 0n) m.set(r.product_id, (toPaisa(r.cost) + bags / 2n) / bags);
    }
    return m;
  }

  app.get('/stock-valuation', { preHandler: canRead }, async (req) => {
    const q = z.object({ asOf: DateStr.optional() }).parse(req.query);
    const asOf = q.asOf ?? app.today();
    return app.read(req, async (c) => {
      const avg = await averageCosts(c, asOf);
      const rows = await many<{ product_id: number; bags: string; bag_kg: string }>(
        c,
        `select p.id as product_id, p.code, p.name_en, p.bag_kg, sum(m.bags)::bigint as bags,
                round(sum(m.bags) * p.bag_kg / 1000, 3) as tons
           from stock_movements m join products p on p.id = m.product_id join branches b on b.id = m.branch_id
          where m.business_date <= $1 group by p.id, p.code, p.name_en, p.bag_kg having sum(m.bags) <> 0 order by p.name_en`,
        [asOf]
      );
      let total = 0n;
      const out = rows.map((r) => {
        const cost = avg.get(r.product_id) ?? null;
        const value = cost === null ? null : cost * BigInt(r.bags);
        if (value) total += value;
        return { ...r, avg_cost: cost === null ? null : fromPaisa(cost), value: value === null ? null : fromPaisa(value) };
      });
      return { asOf, rows: out, total: fromPaisa(total) };
    });
  });

  app.get('/gross-profit', { preHandler: canRead }, async (req) => {
    const q = z.object({ from: DateStr, to: DateStr }).parse(req.query);
    return app.read(req, async (c) => {
      const avg = await averageCosts(c, q.to);
      const rows = await many<{ product_id: number; bags: string; sales: string }>(
        c,
        `with s as (
           select dl.product_id, sum(dl.bags) as bags, sum(dl.bags * ol.rate) as sales
             from dispatch_lines dl join dispatches d on d.id = dl.dispatch_id join og_lines ol on ol.id = dl.og_line_id
            where d.business_date between $1 and $2 group by dl.product_id),
         r as (
           select al.product_id, sum(al.bags) as bags, sum(al.bags * al.rate) as value
             from og_adjustment_lines al join og_adjustments a on a.id = al.adjustment_id
            where a.kind = 'return' and a.business_date between $1 and $2 group by al.product_id)
         select p.id as product_id, p.name_en, coalesce(s.bags, 0) - coalesce(r.bags, 0) as bags,
                coalesce(s.sales, 0) - coalesce(r.value, 0) as sales
           from products p left join s on s.product_id = p.id left join r on r.product_id = p.id
          where s.product_id is not null or r.product_id is not null order by p.name_en`,
        [q.from, q.to]
      );
      let sales = 0n;
      let cost = 0n;
      const out = rows.map((r) => {
        const avgCost = avg.get(r.product_id) ?? null;
        const cogs = avgCost === null ? null : avgCost * BigInt(r.bags);
        sales += toPaisa(r.sales);
        if (cogs !== null) cost += cogs;
        const gp = cogs === null ? null : toPaisa(r.sales) - cogs;
        return {
          ...r, avg_cost: avgCost === null ? null : fromPaisa(avgCost), cost: cogs === null ? null : fromPaisa(cogs),
          gross_profit: gp === null ? null : fromPaisa(gp),
          margin_pct: gp === null || toPaisa(r.sales) === 0n ? null : (Number((gp * 10000n) / toPaisa(r.sales)) / 100).toFixed(2)
        };
      });
      return { from: q.from, to: q.to, rows: out, totals: { sales: fromPaisa(sales), cost: fromPaisa(cost), grossProfit: fromPaisa(sales - cost) } };
    });
  });

  // Books health (ZaraiPOS parity): each sub-ledger agrees with its control account in the general ledger,
  // nothing is half-posted, and nothing is stuck.
  app.get('/books-health', { preHandler: requirePerm('reports.read', 'ledger.read') }, async (req) =>
    app.read(req, async (c) => {
      const today = app.today();
      const checks: { key: string; title: string; ok: boolean; detail: string; link?: string }[] = [];
      const add = (key: string, title: string, ok: boolean, detail: string, link?: string) => checks.push({ key, title, ok, detail, link });
      const rs = (v: string | bigint) => `Rs ${fromPaisa(typeof v === 'bigint' ? v : toPaisa(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;

      const tb = await one<{ d: string; cr: string }>(c, 'select coalesce(sum(debit),0) as d, coalesce(sum(credit),0) as cr from posted_lines');
      const diff = toPaisa(tb.d) - toPaisa(tb.cr);
      add('trial_balance', 'Debits equal credits', diff === 0n, diff === 0n ? `Both ${rs(tb.d)}` : `Out by ${rs(diff)}`, '/ledger/trial-balance');

      for (const [key, control, label, link] of [
        ['receivables', 'receivable', 'Customer balances agree with trade receivables', '/customers'],
        ['payables', 'payable', 'Company balances agree with trade payables', '/purchases/companies']
      ] as const) {
        const r = await one<{ total: string; by_party: string; no_party: string; n: string }>(
          c,
          `select coalesce(sum(pl.debit - pl.credit),0) as total,
                  coalesce(sum(pl.debit - pl.credit) filter (where pl.party_id is not null),0) as by_party,
                  coalesce(sum(pl.debit - pl.credit) filter (where pl.party_id is null),0) as no_party,
                  count(*) filter (where pl.party_id is null) as n
             from posted_lines pl join accounts a on a.id = pl.account_id where a.control = $1`,
          [control]
        );
        const ok = toPaisa(r.no_party) === 0n && Number(r.n) === 0;
        const shown = control === 'payable' ? -toPaisa(r.total) : toPaisa(r.total); // payables are credit balances
        add(key, label, ok, ok ? `Control ${rs(shown)} = sum of parties` : `${r.n} line(s) without a party, ${rs(r.no_party)}`, link);
      }

      const transit = await one<{ gl: string; open: string }>(
        c,
        `select coalesce((select sum(pl.debit - pl.credit) from posted_lines pl join accounts a on a.id = pl.account_id where a.code = '1150'),0) as gl,
                coalesce((select sum(amount) from cash_deposits where status = 'in_transit'),0) as open`
      );
      add('cash_in_transit', 'Cash in transit agrees with deposits not yet confirmed', toPaisa(transit.gl) === toPaisa(transit.open),
        `Ledger ${rs(transit.gl)}, open deposits ${rs(transit.open)}`, '/cash-deposits');

      const dispatches = await one<{ n: string }>(c, 'select count(*) as n from dispatches where journal_entry_id is null');
      add('dispatches_posted', 'Every dispatch is in the books', Number(dispatches.n) === 0, Number(dispatches.n) === 0 ? 'All posted' : `${dispatches.n} dispatch(es) with no voucher`, '/dispatch');

      const receipts = await one<{ n: string }>(
        c, `select count(*) as n from receipts r join journal_entries e on e.id = r.journal_entry_id where r.status = 'posted' and e.reversed_by is not null`);
      add('receipts', 'Receipts and their vouchers agree', Number(receipts.n) === 0, Number(receipts.n) === 0 ? 'All agree' : `${receipts.n} receipt(s) whose voucher was reversed`, '/receipts');

      const cheques = await one<{ n: string }>(c, "select count(*) as n from customer_cheques where status = 'cleared' and receipt_id is null");
      add('cheques', 'Every cleared cheque has its receipt', Number(cheques.n) === 0, Number(cheques.n) === 0 ? 'All agree' : `${cheques.n} cleared cheque(s) with no receipt`, '/cheques');

      const pending = await one<{ drafts: string; approval: string }>(
        c, "select count(*) filter (where status = 'draft') as drafts, count(*) filter (where status = 'pending_approval') as approval from journal_entries");
      add('unposted', 'No journal is waiting', Number(pending.drafts) + Number(pending.approval) === 0,
        `${pending.drafts} draft(s), ${pending.approval} waiting for approval`, '/approvals');

      const neg = await one<{ n: string }>(c, 'select count(*) as n from stock_on_hand where bags < 0');
      add('stock', 'No store shows negative stock', Number(neg.n) === 0, Number(neg.n) === 0 ? 'All stores at or above zero' : `${neg.n} product/store pair(s) below zero`, '/stock');

      const days = await one<{ n: string; first: string | null }>(
        c,
        `select count(distinct e.business_date) as n, min(e.business_date)::text as first from journal_entries e
          where e.status = 'posted' and e.business_date < $1
            and not exists (select 1 from business_days b where b.business_date = e.business_date and b.status = 'locked')`,
        [today]
      );
      add('days', 'Past days are closed', Number(days.n) === 0, Number(days.n) === 0 ? 'All closed' : `${days.n} day(s) not closed, from ${days.first}`, '/days');

      if (app.deps.config.FBR_MODE !== 'off') {
        const fbr = await one<{ n: string }>(c, `select count(*) as n from sale_invoices si left join fbr_submissions f on f.sale_invoice_id = si.id where f.id is null or f.status <> 'valid'`);
        add('fbr', 'Every sale invoice is reported to FBR', Number(fbr.n) === 0, Number(fbr.n) === 0 ? 'All reported' : `${fbr.n} invoice(s) not reported`, '/fbr');
      }
      return { asOf: today, healthy: checks.every((x) => x.ok), checks };
    })
  );

  // Any report on screen saved as a real Excel file (ZaraiPOS parity): the screen sends the columns and rows it shows.
  app.post('/xlsx', { preHandler: requirePerm('reports.read', 'ledger.read', 'purchase.read', 'finance.read'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const b = z
      .object({
        title: z.string().trim().min(1).max(120),
        sub: z.string().trim().max(300).nullish(),
        columns: z.array(z.object({ key: z.string().max(60), label: z.string().max(80), money: z.boolean().optional(), num: z.boolean().optional() })).min(1).max(40),
        rows: z.array(z.record(z.string(), z.unknown())).max(20000)
      })
      .parse(req.body);
    const wb = new ExcelJS.Workbook();
    wb.creator = 'AKB ERP';
    const ws = wb.addWorksheet(b.title.slice(0, 31).replace(/[\\/?*[\]:]/g, ' '));
    ws.addRow([b.title]).font = { bold: true, size: 14 };
    ws.addRow([`${b.sub ? `${b.sub} · ` : ''}Saved ${app.today()} by ${req.user!.fullName ?? req.user!.username}`]).font = { italic: true, color: { argb: 'FF666666' } };
    ws.addRow([]);
    const head = ws.addRow(b.columns.map((c) => c.label));
    head.font = { bold: true };
    head.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } }; });
    for (const r of b.rows) {
      ws.addRow(b.columns.map((c) => {
        const v = r[c.key];
        if (v === null || v === undefined) return null;
        if ((c.money || c.num) && typeof v !== 'object' && v !== '' && !Number.isNaN(Number(v))) return Number(v);
        return typeof v === 'object' ? JSON.stringify(v) : String(v);
      }));
    }
    b.columns.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      col.width = Math.min(45, Math.max(10, c.label.length + 2, ...b.rows.slice(0, 200).map((r) => String(r[c.key] ?? '').length + 2)));
      if (c.money) col.numFmt = '#,##0.00;[Red]-#,##0.00';
    });
    ws.views = [{ state: 'frozen', ySplit: 4 }];
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const name = b.title.replace(/[^A-Za-z0-9 -]/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'report';
    return reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="${name}.xlsx"`)
      .send(buf);
  });
}
