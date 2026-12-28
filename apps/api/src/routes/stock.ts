import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import type { Db } from '../db.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { forbidden, notFound, rule } from '../lib/errors.js';
import { Amount } from '../lib/money.js';
import { accountId, firmId, postEntry } from '../services/posting.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

async function move(
  c: Db,
  m: { date: string; kind: string; productId: number; branchId: number; bags: number; refType: string; refId: string; note?: string | null; userId: number }
) {
  await c.query(
    `insert into stock_movements(business_date, kind, product_id, branch_id, bags, ref_type, ref_id, note, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [m.date, m.kind, m.productId, m.branchId, m.bags, m.refType, m.refId, m.note ?? null, m.userId]
  );
}
export { move as recordMovement };

/**
 * Branch assignments limit a user to their own AKB stores. Company warehouses and customer warehouses
 * (amanat) are open to the whole team. Trading dealers hold no AKB stock, so no stock moves there.
 */
async function assertBranch(c: Db, user: { branchIds: number[] | null }, branchId: number) {
  const b = await maybeOne<{ kind: string; active: boolean; code: string }>(c, 'select kind, active, code from branches where id = $1', [branchId]);
  if (!b) throw notFound('Location');
  if (b.kind === 'dealer') throw rule(`${b.code} is a trading dealer: AKB keeps no stock there`);
  if (['godown', 'office', 'sale_point'].includes(b.kind) && user.branchIds && !user.branchIds.includes(branchId)) {
    throw forbidden('You are not assigned to this branch');
  }
}

export async function stockRoutes(app: FastifyInstance) {
  // Product × branch matrix. Every figure is computed from movements and OGs.
  app.get('/matrix', { preHandler: requirePerm('stock.read') }, async (req) =>
    app.read(req, async (c) => {
      const cells = await many(
        c,
        `with oh as (select product_id, branch_id, bags from stock_on_hand),
              cm as (select product_id, branch_id, sum(bags)::bigint as bags from stock_committed group by product_id, branch_id)
         select p.id as product_id, b.id as branch_id,
                coalesce(oh.bags,0)::bigint as on_hand,
                coalesce(cm.bags,0)::bigint as committed,
                (coalesce(oh.bags,0) - coalesce(cm.bags,0))::bigint as available,
                greatest(coalesce(cm.bags,0) - coalesce(oh.bags,0), 0)::bigint as unpurchased
           from products p cross join branches b
           left join oh on oh.product_id = p.id and oh.branch_id = b.id
           left join cm on cm.product_id = p.id and cm.branch_id = b.id
          where p.active and b.active and b.kind in ('godown','company_site','amanat')
          order by p.manufacturer, p.name_en, b.code`
      );
      const products = await many(c, 'select id, code, name_en, name_ur, manufacturer, bag_kg from products where active order by manufacturer, name_en');
      // AKB's own godowns, stock held at company warehouses/plants, and AKB stock kept at customer warehouses (amanat).
      const branches = await many(
        c,
        `select b.id, b.code, b.name_en, b.name_ur, b.kind, p.name_en as party_name
           from branches b left join parties p on p.id = b.party_id
          where b.active and b.kind in ('godown','company_site','amanat')
          order by case b.kind when 'godown' then 1 when 'company_site' then 2 else 3 end, b.code`
      );
      return { products, branches, cells };
    })
  );

  app.get('/movements', { preHandler: requirePerm('stock.read') }, async (req) => {
    const q = z.object({ productId: z.coerce.number().int(), branchId: z.coerce.number().int() }).parse(req.query);
    return app.read(req, (c) =>
      many(
        c,
        `select m.id, m.business_date, m.kind, m.bags, m.ref_type, m.ref_id, m.note, m.created_at, u.full_name as created_by_name,
                sum(m.bags) over (order by m.business_date, m.id) as running
           from stock_movements m join users u on u.id = m.created_by
          where m.product_id = $1 and m.branch_id = $2
          order by m.business_date, m.id`,
        [q.productId, q.branchId]
      )
    );
  });

  // ---------------- Goods receipts ----------------
  const GR = z.object({
    businessDate: DateStr.optional(),
    branchId: z.number().int(),
    supplierId: z.number().int().nullish(),
    /** The company order the bags came against (the company is then taken from the order). */
    companyOrderId: z.number().int().nullish(),
    companyOrderRef: z.string().trim().max(60).nullish(),
    truckNo: z.string().trim().max(30).nullish(),
    note: z.string().max(500).nullish(),
    lines: z
      .array(
        z.object({
          productId: z.number().int(),
          bagsReceived: z.number().int().positive(),
          bagsShort: z.number().int().min(0).default(0),
          bagsDamaged: z.number().int().min(0).default(0)
        })
      )
      .min(1)
  });

  app.post('/goods-receipts', { preHandler: requirePerm('stock.receive') }, async (req) => {
    const b = GR.parse(req.body);
    const date = b.businessDate ?? app.today();
    return app.mutate(req, 'goods-receipts.create', async (c) => {
      await assertBranch(c, req.user!, b.branchId);
      let ref = b.companyOrderRef ?? null;
      if (b.companyOrderId) {
        const o = await maybeOne<{ order_no: string; company_order_no: string | null }>(
          c, 'select order_no, company_order_no from company_orders where id = $1', [b.companyOrderId]);
        if (!o) throw notFound('Company order');
        ref = o.company_order_no ? `${o.order_no} / CO ${o.company_order_no}` : o.order_no;
      }
      const gr = await one<{ id: string; gr_no: string }>(
        c,
        `insert into goods_receipts(gr_no, business_date, branch_id, supplier_id, company_order_ref, truck_no, note, created_by, company_order_id)
         values (next_doc_no('GR',$1),$1,$2,$3,$4,$5,$6,$7,$8) returning id, gr_no`,
        [date, b.branchId, b.supplierId ?? null, ref, b.truckNo ?? null, b.note ?? null, req.user!.id, b.companyOrderId ?? null]
      );
      for (const l of b.lines) {
        if (l.bagsDamaged > l.bagsReceived) throw rule('Damaged bags cannot exceed bags received');
        await c.query(
          'insert into goods_receipt_lines(gr_id, product_id, bags_received, bags_short, bags_damaged) values ($1,$2,$3,$4,$5)',
          [gr.id, l.productId, l.bagsReceived, l.bagsShort, l.bagsDamaged]
        );
        await move(c, { date, kind: 'receipt', productId: l.productId, branchId: b.branchId, bags: l.bagsReceived, refType: 'goods_receipt', refId: gr.gr_no, note: ref, userId: req.user!.id });
        if (l.bagsDamaged > 0) {
          // Damaged bags are received, then held back as an adjustment request for approval.
          await c.query(
            `insert into stock_adjustments(adj_no, business_date, branch_id, product_id, bags, reason, requested_by)
             values (next_doc_no('ADJ',$1),$1,$2,$3,$4,$5,$6)`,
            [date, b.branchId, l.productId, -l.bagsDamaged, `Damaged on arrival (${gr.gr_no})`, req.user!.id]
          );
        }
      }
      await audit(c, req.user!.id, 'create', 'goods_receipt', gr.gr_no, b);
      return { id: gr.id, grNo: gr.gr_no };
    });
  });

  app.get('/goods-receipts', { preHandler: requirePerm('stock.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select g.*, b.code as branch_code, p.name_en as supplier_name, u.full_name as created_by_name,
                (select sum(bags_received) from goods_receipt_lines l where l.gr_id = g.id)::bigint as bags,
                (select sum(bags_short) from goods_receipt_lines l where l.gr_id = g.id)::bigint as bags_short,
                (select coalesce(sum(bags),0) from short_bag_recoveries r where r.gr_id = g.id)::bigint as bags_recovered,
                (select coalesce(sum(amount),0) from short_bag_recoveries r where r.gr_id = g.id) as amount_recovered
           from goods_receipts g join branches b on b.id = g.branch_id
           left join parties p on p.id = g.supplier_id join users u on u.id = g.created_by
          order by g.business_date desc, g.id desc limit 300`
      )
    )
  );

  // Short bags recovered from the transporter (ZaraiPOS parity): money into cash or bank, booked as a recovery.
  app.get('/goods-receipts/:id/short-recoveries', { preHandler: requirePerm('stock.read') }, async (req) => {
    const { id } = z.object({ id: z.string().regex(/^\d+$/) }).parse(req.params);
    return app.read(req, (c) =>
      many(
        c,
        `select r.recovery_no, r.business_date, r.bags, r.amount, coalesce(t.name_en, r.transporter_name) as transporter,
                a.name as money_account_name, e.entry_no, r.note, u.full_name as created_by_name
           from short_bag_recoveries r left join parties t on t.id = r.transporter_id join accounts a on a.id = r.money_account_id
           join journal_entries e on e.id = r.journal_entry_id join users u on u.id = r.created_by
          where r.gr_id = $1 order by r.id`,
        [id]
      )
    );
  });

  app.post('/goods-receipts/:id/short-recoveries', { preHandler: requirePerm('voucher.create') }, async (req) => {
    const { id } = z.object({ id: z.string().regex(/^\d+$/) }).parse(req.params);
    const b = z
      .object({
        bags: z.number().int().positive(),
        amount: Amount,
        moneyAccountId: z.number().int(),
        transporterId: z.number().int().nullish(),
        transporterName: z.string().trim().max(120).nullish(),
        businessDate: DateStr.optional(),
        note: z.string().trim().max(300).nullish()
      })
      .parse(req.body);
    if (!b.transporterId && !b.transporterName) throw rule('Name the transporter the bags are recovered from');
    const date = b.businessDate ?? app.today();
    return app.mutate(req, 'short_recoveries.create', async (c) => {
      const gr = await maybeOne<{ gr_no: string; branch_id: number }>(c, 'select gr_no, branch_id from goods_receipts where id = $1', [id]);
      if (!gr) throw notFound('Goods receipt');
      const money = await maybeOne<{ control: string | null; firm_id: number | null }>(c, 'select control, firm_id from accounts where id = $1 and postable and active', [b.moneyAccountId]);
      if (!money || !['cash', 'bank'].includes(money.control ?? '')) throw rule('Choose the cash or bank account the money came into');
      const no = (await one<{ n: string }>(c, "select next_doc_no('SB', $1) as n", [date])).n;
      let who = b.transporterName ?? null;
      if (b.transporterId) who = (await one<{ name_en: string }>(c, 'select name_en from parties where id = $1', [b.transporterId])).name_en;
      const e = await postEntry(c, {
        firmId: money.firm_id ?? (await firmId(c, app.deps.config.FIRM_CODE)),
        businessDate: date,
        narration: `Short bags recovered ${no}: ${b.bags} bags on ${gr.gr_no} from ${who}`,
        sourceType: 'short_bag_recovery', sourceId: no, docPrefix: money.control === 'bank' ? 'BRV' : 'CRV', createdBy: req.user!.id,
        lines: [
          { accountId: b.moneyAccountId, debit: b.amount, memo: no },
          { accountId: await accountId(c, '4250'), credit: b.amount, branchId: gr.branch_id, memo: `${gr.gr_no} · ${b.bags} short bags` }
        ]
      });
      const r = await one<{ id: string }>(
        c,
        `insert into short_bag_recoveries(recovery_no, gr_id, transporter_id, transporter_name, bags, amount, money_account_id, business_date, journal_entry_id, note, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
        [no, id, b.transporterId ?? null, b.transporterId ? null : b.transporterName, b.bags, b.amount, b.moneyAccountId, date, e.id, b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'short_recovery', 'goods_receipt', gr.gr_no, { recoveryNo: no, bags: b.bags, amount: b.amount, transporter: who });
      return { id: r.id, recoveryNo: no, entryNo: e.entryNo };
    });
  });

  // ---------------- Transfers ----------------
  const Transfer = z.object({
    businessDate: DateStr.optional(),
    fromBranchId: z.number().int(),
    toBranchId: z.number().int(),
    truckNo: z.string().trim().max(30).nullish(),
    lines: z.array(z.object({ productId: z.number().int(), bags: z.number().int().positive() })).min(1)
  });

  app.post('/transfers', { preHandler: requirePerm('stock.transfer') }, async (req) => {
    const b = Transfer.parse(req.body);
    const date = b.businessDate ?? app.today();
    return app.mutate(req, 'transfers.create', async (c) => {
      await assertBranch(c, req.user!, b.fromBranchId);
      const toLoc = await maybeOne<{ kind: string }>(c, 'select kind from branches where id = $1', [b.toBranchId]);
      if (!toLoc) throw notFound('Location');
      if (toLoc.kind === 'dealer') throw rule('Stock cannot be sent to a trading dealer');
      const t = await one<{ id: string; transfer_no: string }>(
        c,
        `insert into stock_transfers(transfer_no, business_date, from_branch_id, to_branch_id, truck_no, created_by)
         values (next_doc_no('TRF',$1),$1,$2,$3,$4,$5) returning id, transfer_no`,
        [date, b.fromBranchId, b.toBranchId, b.truckNo ?? null, req.user!.id]
      );
      for (const l of b.lines) {
        await c.query('insert into stock_transfer_lines(transfer_id, product_id, bags) values ($1,$2,$3)', [t.id, l.productId, l.bags]);
        await move(c, { date, kind: 'transfer_out', productId: l.productId, branchId: b.fromBranchId, bags: -l.bags, refType: 'transfer', refId: t.transfer_no, userId: req.user!.id });
      }
      await audit(c, req.user!.id, 'send', 'transfer', t.transfer_no, b);
      return { id: t.id, transferNo: t.transfer_no };
    });
  });

  app.post('/transfers/:id/receive', { preHandler: requirePerm('stock.transfer') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const { businessDate } = z.object({ businessDate: DateStr.optional() }).parse(req.body ?? {});
    const date = businessDate ?? app.today();
    return app.mutate(req, 'transfers.receive', async (c) => {
      const t = await maybeOne<{ transfer_no: string; to_branch_id: number; status: string }>(
        c,
        'select transfer_no, to_branch_id, status from stock_transfers where id = $1 for update',
        [id]
      );
      if (!t) throw notFound('Transfer');
      await assertBranch(c, req.user!, t.to_branch_id);
      if (t.status !== 'in_transit') throw rule('This transfer has already been received');
      const lines = await many<{ product_id: number; bags: number }>(c, 'select product_id, bags from stock_transfer_lines where transfer_id = $1', [id]);
      for (const l of lines) {
        await move(c, { date, kind: 'transfer_in', productId: l.product_id, branchId: t.to_branch_id, bags: l.bags, refType: 'transfer', refId: t.transfer_no, userId: req.user!.id });
      }
      await c.query("update stock_transfers set status='received', received_by=$2, received_at=now(), received_date=$3 where id=$1", [id, req.user!.id, date]);
      await audit(c, req.user!.id, 'receive', 'transfer', t.transfer_no);
      return { id, status: 'received' };
    });
  });

  app.get('/transfers', { preHandler: requirePerm('stock.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select t.*, fb.code as from_code, tb.code as to_code,
                (select sum(bags) from stock_transfer_lines l where l.transfer_id = t.id)::bigint as bags
           from stock_transfers t join branches fb on fb.id = t.from_branch_id join branches tb on tb.id = t.to_branch_id
          order by t.business_date desc, t.id desc limit 300`
      )
    )
  );

  // ---------------- Adjustments (always need a second person) ----------------
  app.post('/adjustments', { preHandler: requirePerm('stock.adjust.request') }, async (req) => {
    const b = z
      .object({
        businessDate: DateStr.optional(),
        branchId: z.number().int(),
        productId: z.number().int(),
        bags: z.number().int().refine((n) => n !== 0, 'Bags cannot be zero'),
        reason: z.string().trim().min(5)
      })
      .parse(req.body);
    const date = b.businessDate ?? app.today();
    return app.mutate(req, 'adjustments.request', async (c) => {
      await assertBranch(c, req.user!, b.branchId);
      const r = await one<{ id: string; adj_no: string }>(
        c,
        `insert into stock_adjustments(adj_no, business_date, branch_id, product_id, bags, reason, requested_by)
         values (next_doc_no('ADJ',$1),$1,$2,$3,$4,$5,$6) returning id, adj_no`,
        [date, b.branchId, b.productId, b.bags, b.reason, req.user!.id]
      );
      await audit(c, req.user!.id, 'request', 'stock_adjustment', r.adj_no, b);
      return { id: r.id, adjNo: r.adj_no };
    });
  });

  app.post('/adjustments/:id/decide', { preHandler: requirePerm('stock.adjust.approve') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ approve: z.boolean(), note: z.string().trim().min(1, 'A comment is required') }).parse(req.body);
    return app.mutate(req, 'adjustments.decide', async (c) => {
      const a = await maybeOne<{ adj_no: string; status: string; branch_id: number; product_id: number; bags: number }>(
        c,
        'select adj_no, status, branch_id, product_id, bags from stock_adjustments where id = $1 for update',
        [id]
      );
      if (!a) throw notFound('Adjustment');
      if (a.status !== 'pending') throw rule('This adjustment has already been decided');
      await c.query('update stock_adjustments set status=$2, decided_by=$3, decided_at=now(), decision_note=$4 where id=$1', [
        id,
        b.approve ? 'approved' : 'rejected',
        req.user!.id,
        b.note
      ]);
      if (b.approve) {
        await move(c, { date: app.today(), kind: 'adjustment', productId: a.product_id, branchId: a.branch_id, bags: a.bags, refType: 'adjustment', refId: a.adj_no, note: b.note, userId: req.user!.id });
      }
      await audit(c, req.user!.id, b.approve ? 'approve' : 'reject', 'stock_adjustment', a.adj_no, { note: b.note });
      return { id, status: b.approve ? 'approved' : 'rejected' };
    });
  });
}
