import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import type { Db } from '../db.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound, rule } from '../lib/errors.js';
import { Amount, AmountOrZero, fromPaisa, toPaisa } from '../lib/money.js';
import { ACC, accountId, firmId, postEntry } from '../services/posting.js';
import { dealerCodeCushions } from './finance.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const CreditDays = z.union([z.literal(0), z.literal(30), z.literal(45), z.literal(60), z.literal(90), z.literal(180)]);

const DealerCodeInput = z.object({
  /** The agency (firm) that holds the code with the company. */
  firmId: z.number().int().nullish(),
  supplierId: z.number().int(),
  code: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(120),
  district: z.string().trim().max(60).nullish(),
  active: z.boolean().default(true)
});

const OrderInput = z.object({
  orderDate: DateStr.optional(),
  companyOrderNo: z.string().trim().max(40).nullish(),
  dealerCodeId: z.number().int(),
  productId: z.number().int(),
  locationId: z.number().int(),
  bags: z.number().int().positive().max(1_000_000),
  rate: Amount,
  bgChargePerBag: AmountOrZero.default('0.00'),
  freightBy: z.enum(['company', 'akb']).default('company'),
  freightPerBag: AmountOrZero.default('0.00'),
  creditDays: CreditDays.default(0),
  /** How the order is paid for. Defaults to "bg" when a security is given, otherwise "cash". */
  paymentMode: z.enum(['cash', 'cheque', 'facility', 'bg']).optional(),
  /** The BG, security cheque or DCF that backs the order (payment mode "bg"). */
  securityId: z.number().int().nullish(),
  /** The running, cash or DCF facility the bank pays the company from (payment mode "facility"). */
  facilityId: z.number().int().nullish(),
  /** Cheque or instrument number, when known. */
  paymentRef: z.string().trim().max(60).nullish(),
  /** Book it even though it is more than is free on the BG or facility (finance's reminders will flag it). */
  allowOver: z.boolean().optional(),
  note: z.string().trim().max(500).nullish()
});

type Mode = 'cash' | 'cheque' | 'facility' | 'bg';
const MODE_LABEL: Record<Mode, string> = { cash: 'cash', cheque: 'cheque', facility: 'bank facility', bg: 'bank guarantee' };

/** The payment mode and its backing, checked: a BG or facility is required for those modes, and nothing else for cash or cheque. */
function paymentOf(b: { paymentMode?: Mode; securityId?: number | null; facilityId?: number | null; paymentRef?: string | null }) {
  const mode: Mode = b.paymentMode ?? (b.securityId ? 'bg' : 'cash');
  if (mode === 'bg' && !b.securityId) throw rule('Choose the bank guarantee or security this order is booked against');
  if (mode === 'facility' && !b.facilityId) throw rule('Choose the bank facility that pays for this order');
  return {
    mode,
    securityId: mode === 'bg' ? b.securityId! : null,
    facilityId: mode === 'facility' ? b.facilityId! : null,
    paymentRef: b.paymentRef || null
  };
}

/**
 * What is still free on each BG / security of a company (and agency), and on each facility that can pay it:
 * the amount, less what it carries now (used), less open orders booked on it and not yet invoiced or paid (committed).
 */
export async function backingOptions(c: Db, supplierId: number, firmId: number, excludeOrderId: number | null = null) {
  const securities = await many<{ id: number; free: string }>(
    c,
    `select s.id, s.kind, s.bank_ref_no, s.company_ref_no, b.code as bank_code, s.amount, s.expiry_date, s.revolving,
            s.credit_days, s.bg_charge_per_bag, sdc.code as dealer_code,
            st.used, st.committed - coalesce(own.pending, 0) as committed,
            (st.available - st.committed + coalesce(own.pending, 0))::numeric(18,2) as free
       from securities s join security_status st on st.security_id = s.id left join banks b on b.id = s.bank_id
       left join dealer_codes sdc on sdc.id = s.dealer_code_id
       left join (select co.security_id, greatest(cs.order_value - cs.invoiced_amount, 0) as pending
                    from company_orders co join company_order_status cs on cs.company_order_id = co.id
                   where co.id = $3 and co.status = 'open') own on own.security_id = s.id
      where s.supplier_id = $1 and s.firm_id = $2 and s.status = 'active'
      order by s.expiry_date nulls last, s.id`,
    [supplierId, firmId, excludeOrderId]
  );
  const facilities = await many<{ id: number; free: string }>(
    c,
    `select f.id, f.kind, f.title, b.code as bank_code, f.sanctioned_limit, f.expiry_date, fs.used,
            coalesce(o.committed, 0)::numeric(18,2) as committed,
            (f.sanctioned_limit - fs.used - coalesce(o.committed, 0))::numeric(18,2) as free
       from bank_facilities f join facility_status fs on fs.facility_id = f.id join banks b on b.id = f.bank_id
       left join (select co.facility_id, sum(greatest(cs.order_value - cs.paid, 0)) as committed
                    from company_orders co join company_order_status cs on cs.company_order_id = co.id
                   where co.status = 'open' and co.facility_id is not null and co.id is distinct from $2
                   group by co.facility_id) o on o.facility_id = f.id
      where f.firm_id = $1 and f.active and f.kind in ('rf','cf','dcf','other')
      order by f.kind, f.id`,
    [firmId, excludeOrderId]
  );
  return { securities, facilities };
}

/** The order must fit in what is free on the BG or facility it is booked against. */
async function checkBacking(c: Db, pay: ReturnType<typeof paymentOf>, supplierId: number, firmId: number, value: bigint, orderId: number | null, allowOver = false) {
  if (pay.mode !== 'bg' && pay.mode !== 'facility') return;
  const opts = await backingOptions(c, supplierId, firmId, orderId);
  const hit = pay.mode === 'bg' ? opts.securities.find((x) => x.id === pay.securityId) : opts.facilities.find((x) => x.id === pay.facilityId);
  if (!hit) {
    throw rule(pay.mode === 'bg' ? 'That BG or security is not active for this company and agency' : 'That facility is not active for this agency');
  }
  if (value > toPaisa(hit.free) && !allowOver) {
    throw rule(`The order is Rs ${fromPaisa(value)} but only Rs ${fromPaisa(toPaisa(hit.free) > 0n ? toPaisa(hit.free) : 0n)} is free on that ${MODE_LABEL[pay.mode]}. Book fewer bags, use another one, or confirm booking over the limit.`);
  }
}

/**
 * Orders held at a company's plant or warehouse go into stock as soon as they are booked: an automatic goods
 * receipt brings what has not been received yet. Returns the bags received.
 */
async function autoReceive(c: Db, orderId: number, userId: number, date: string): Promise<number> {
  const o = await one<{ order_no: string; bags: number; product_id: number; location_id: number; kind: string; status: string; received_bags: number; supplier_id: number; company_order_no: string | null }>(
    c,
    `select o.order_no, o.bags, o.product_id, o.location_id, b.kind, o.status, st.received_bags, o.supplier_id, o.company_order_no
       from company_orders o join branches b on b.id = o.location_id join company_order_status st on st.company_order_id = o.id
      where o.id = $1`,
    [orderId]
  );
  if (o.kind !== 'company_site' || o.status !== 'open') return 0;
  const left = o.bags - o.received_bags;
  if (left <= 0) return 0;
  const gr = await one<{ id: string; gr_no: string }>(
    c,
    `insert into goods_receipts(gr_no, business_date, branch_id, supplier_id, company_order_ref, note, created_by, company_order_id, automatic)
     values (next_doc_no('GR',$1),$1,$2,$3,$4,'Automatic: held at the company''s plant / warehouse',$5,$6,true) returning id, gr_no`,
    [date, o.location_id, o.supplier_id, o.company_order_no ?? o.order_no, userId, orderId]
  );
  await c.query('insert into goods_receipt_lines(gr_id, product_id, bags_received) values ($1,$2,$3)', [gr.id, o.product_id, left]);
  await c.query(
    `insert into stock_movements(business_date, kind, product_id, branch_id, bags, ref_type, ref_id, note, created_by)
     values ($1,'receipt',$2,$3,$4,'goods_receipt',$5,$6,$7)`,
    [date, o.product_id, o.location_id, left, gr.gr_no, `${o.order_no} held at the company's plant`, userId]
  );
  return left;
}

const OrderUpdate = OrderInput.omit({ orderDate: true, dealerCodeId: true, productId: true });

const InvoiceInput = z.object({
  invoiceNo: z.string().trim().min(1).max(40),
  invoiceDate: DateStr.optional(),
  bags: z.number().int().positive(),
  /** Defaults to bags x (rate + BG charge). Enter the company's figure when it differs. */
  amount: Amount.optional(),
  truckNo: z.string().trim().max(30).nullish(),
  biltyNo: z.string().trim().max(40).nullish(),
  gatePassNo: z.string().trim().max(40).nullish(),
  /** The figures printed on the company's invoice. When given, gross - discount + GST + AIT + freight is the amount. */
  breakdown: z
    .object({
      gross: Amount,
      discount: AmountOrZero.default('0.00'),
      gst: AmountOrZero.default('0.00'),
      ait: AmountOrZero.default('0.00'),
      freight: AmountOrZero.default('0.00')
    })
    .nullish()
});

const CheckInput = z.object({
  result: z.enum(['ok', 'differs']),
  rateFound: Amount.nullish(),
  note: z.string().trim().max(500).nullish()
});

/** Due date as finance works it out today: invoice date + credit days - 1 (same day when there is no credit). */
export function dueDate(invoiceDate: string, creditDays: number): string {
  const d = new Date(`${invoiceDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.max(creditDays - 1, 0));
  return d.toISOString().slice(0, 10);
}

const ORDER_LIST_SQL = `
  select o.id, o.order_no, o.company_order_no, o.order_date, o.status, o.bags, o.rate, o.bg_charge_per_bag,
         o.freight_by, o.freight_per_bag, o.credit_days, o.note, o.cancel_reason, o.created_at,
         o.supplier_id, s.name_en as supplier_name, s.code as supplier_code,
         o.dealer_code_id, dc.code as dealer_code, dc.title as dealer_title, dc.district,
         o.product_id, p.code as product_code, p.name_en as product_name,
         o.location_id, b.code as location_code, b.name_en as location_name, b.kind as location_kind,
         st.order_value, st.invoiced_bags, st.invoiced_amount, st.received_bags, st.paid, st.payable, st.due_date,
         u.full_name as created_by_name, o.firm_id, fi.code as firm_code,
         o.security_id, sec.kind as security_kind, sec.bank_ref_no as security_ref, sb.code as security_bank,
         o.payment_mode, o.payment_ref, o.facility_id, fac.title as facility_title, fac.kind as facility_kind, fb.code as facility_bank,
         coalesce(sold.bags_sold, 0) as bags_sold, coalesce(sold.sale_value, 0) as sale_value, coalesce(sold.invoices, 0) as sale_invoices,
         exists (select 1 from goods_receipts g where g.company_order_id = o.id and g.automatic) as auto_received
    from company_orders o
    left join bank_facilities fac on fac.id = o.facility_id
    left join banks fb on fb.id = fac.bank_id
    left join company_order_sales sold on sold.company_order_id = o.id
    join firms fi on fi.id = o.firm_id
    left join securities sec on sec.id = o.security_id
    left join banks sb on sb.id = sec.bank_id
    join company_order_status st on st.company_order_id = o.id
    join parties s on s.id = o.supplier_id
    join dealer_codes dc on dc.id = o.dealer_code_id
    join products p on p.id = o.product_id
    join branches b on b.id = o.location_id
    join users u on u.id = o.created_by`;

export async function purchaseRoutes(app: FastifyInstance) {
  const { config } = app.deps;
  // ---------------- Dealer codes ----------------
  app.get('/dealer-codes', { preHandler: requirePerm('purchase.read', 'masters.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select dc.*, s.name_en as supplier_name, s.code as supplier_code, f.code as firm_code, f.name as firm_name,
                (select count(*) from company_orders o where o.dealer_code_id = dc.id)::int as orders
           from dealer_codes dc join parties s on s.id = dc.supplier_id join firms f on f.id = dc.firm_id
          order by s.name_en, f.id, dc.code`
      )
    )
  );

  app.post('/dealer-codes', { preHandler: requirePerm('purchase.create', 'masters.write') }, async (req) => {
    const b = DealerCodeInput.parse(req.body);
    return app.mutate(req, 'dealer-codes.create', async (c) => {
      const dup = await maybeOne(c, 'select 1 from dealer_codes where supplier_id = $1 and code = $2', [b.supplierId, b.code]);
      if (dup) throw rule(`Dealer code ${b.code} already exists for this company`);
      const fid = b.firmId ?? (await firmId(c, config.FIRM_CODE));
      const r = await one<{ id: number }>(
        c,
        `insert into dealer_codes(firm_id, supplier_id, code, title, district, active, created_by)
         values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [fid, b.supplierId, b.code, b.title, b.district ?? null, b.active, req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'dealer_code', r.id, b);
      return { id: r.id };
    });
  });

  app.put('/dealer-codes/:id', { preHandler: requirePerm('purchase.create', 'masters.write') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = DealerCodeInput.parse(req.body);
    return app.mutate(req, 'dealer-codes.update', async (c) => {
      const before = await maybeOne<{ supplier_id: number; code: string; firm_id: number }>(c, 'select * from dealer_codes where id = $1', [id]);
      if (!before) throw notFound('Dealer code');
      const firm = b.firmId ?? before.firm_id;
      const used = await maybeOne(
        c, 'select 1 from company_orders where dealer_code_id = $1 union all select 1 from securities where dealer_code_id = $1 limit 1', [id]);
      if (used && (before.supplier_id !== b.supplierId || before.code !== b.code || before.firm_id !== firm)) {
        throw rule('This dealer code has orders or securities, so its company, agency and code cannot change. Add a new code instead.');
      }
      await c.query('update dealer_codes set supplier_id=$2, code=$3, title=$4, district=$5, active=$6, firm_id=$7 where id=$1', [
        id, b.supplierId, b.code, b.title, b.district ?? null, b.active, firm
      ]);
      await audit(c, req.user!.id, 'update', 'dealer_code', id, { before, after: b });
      return { id };
    });
  });

  // ---------------- Company orders ----------------
  app.get('/orders', { preHandler: requirePerm('purchase.read') }, async (req) => {
    const q = z
      .object({
        status: z.enum(['open', 'closed', 'cancelled']).optional(),
        supplierId: z.coerce.number().int().optional(),
        from: DateStr.optional(),
        to: DateStr.optional(),
        /** Orders the company has not given a CO number yet (EduSoft "empty CO No"). */
        emptyCo: z.enum(['true', 'false']).optional()
      })
      .parse(req.query);
    return app.read(req, (c) =>
      many(
        c,
        `${ORDER_LIST_SQL}
          where ($1::text is null or o.status = $1) and ($2::int is null or o.supplier_id = $2)
            and ($3::date is null or o.order_date >= $3) and ($4::date is null or o.order_date <= $4)
            and (not $5::boolean or (o.company_order_no is null and o.status <> 'cancelled'))
          order by o.order_date desc, o.id desc limit 500`,
        [q.status ?? null, q.supplierId ?? null, q.from ?? null, q.to ?? null, q.emptyCo === 'true']
      )
    );
  });

  app.get('/orders/:id', { preHandler: requirePerm('purchase.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return app.read(req, async (c) => {
      const o = await maybeOne(c, `${ORDER_LIST_SQL} where o.id = $1`, [id]);
      if (!o) throw notFound('Company order');
      const invoices = await many(
        c,
        `select i.id, i.invoice_no, i.invoice_date, i.bags, i.amount, i.due_date, i.journal_entry_id, e.entry_no,
                e.reversed_by is not null as reversed, u.full_name as created_by_name,
                i.truck_no, i.bilty_no, i.gate_pass_no, i.gross, i.discount, i.gst, i.ait, i.freight,
                ck.result as check_result, ck.rate_found as check_rate, ck.note as check_note, cu.full_name as checked_by_name, ck.checked_at
           from company_invoices i join journal_entries e on e.id = i.journal_entry_id join users u on u.id = i.created_by
           left join company_invoice_checks ck on ck.invoice_id = i.id left join users cu on cu.id = ck.checked_by
          where i.company_order_id = $1 order by i.invoice_date, i.id`,
        [id]
      );
      const receipts = await many(
        c,
        `select g.id, g.gr_no, g.business_date, g.truck_no, b.code as branch_code,
                (select sum(bags_received) from goods_receipt_lines l where l.gr_id = g.id)::int as bags,
                (select sum(bags_short) from goods_receipt_lines l where l.gr_id = g.id)::int as short,
                (select sum(bags_damaged) from goods_receipt_lines l where l.gr_id = g.id)::int as damaged
           from goods_receipts g join branches b on b.id = g.branch_id
          where g.company_order_id = $1 order by g.business_date, g.id`,
        [id]
      );
      const payments = await many(
        c,
        `select a.id, a.amount, v.id as voucher_id, v.business_date, v.mode, v.reference_no, e.entry_no,
                e.reversed_by is not null as reversed
           from company_payment_allocations a join cash_vouchers v on v.id = a.voucher_id
           join journal_entries e on e.id = v.journal_entry_id
          where a.company_order_id = $1 order by v.business_date, a.id`,
        [id]
      );
      const sales = await many(
        c,
        `select si.id as invoice_id, si.invoice_no, si.invoice_date, d.dispatch_no, og.og_no, cu.name_en as customer_name, b.code as branch_code,
                sum(x.bags)::int as bags, sum(x.bags * ol.rate)::numeric(18,2) as value
           from dispatch_line_orders x join dispatch_lines dl on dl.id = x.dispatch_line_id join dispatches d on d.id = dl.dispatch_id
           join og_lines ol on ol.id = dl.og_line_id join ogs og on og.id = d.og_id join parties cu on cu.id = og.customer_id
           join branches b on b.id = d.branch_id left join sale_invoices si on si.dispatch_id = d.id
          where x.company_order_id = $1
          group by si.id, si.invoice_no, si.invoice_date, d.dispatch_no, og.og_no, cu.name_en, b.code
          order by si.invoice_date, si.invoice_no`,
        [id]
      );
      return { ...o, invoices, receipts, payments, sales };
    });
  });

  // What a new order can be booked against: the company's BGs and securities, and the agency's facilities, with what is free on each.
  app.get('/backing', { preHandler: requirePerm('purchase.create', 'purchase.read') }, async (req) => {
    const q = z.object({ dealerCodeId: z.coerce.number().int(), orderId: z.coerce.number().int().optional() }).parse(req.query);
    return app.read(req, async (c) => {
      const dc = await maybeOne<{ supplier_id: number; firm_id: number }>(c, 'select supplier_id, firm_id from dealer_codes where id = $1', [q.dealerCodeId]);
      if (!dc) throw notFound('Dealer code');
      return backingOptions(c, dc.supplier_id, dc.firm_id, q.orderId ?? null);
    });
  });

  app.post('/orders', { preHandler: requirePerm('purchase.create') }, async (req) => {
    const b = OrderInput.parse(req.body);
    const date = b.orderDate ?? app.today();
    return app.mutate(req, 'company-orders.create', async (c) => {
      const dc = await maybeOne<{ supplier_id: number; active: boolean; code: string }>(
        c, 'select supplier_id, active, code from dealer_codes where id = $1', [b.dealerCodeId]);
      if (!dc) throw notFound('Dealer code');
      if (!dc.active) throw rule(`Dealer code ${dc.code} is inactive`);
      const pay = paymentOf(b);
      const firm = await one<{ firm_id: number }>(c, 'select firm_id from dealer_codes where id = $1', [b.dealerCodeId]);
      await checkBacking(c, pay, dc.supplier_id, firm.firm_id, BigInt(b.bags) * (toPaisa(b.rate) + toPaisa(b.bgChargePerBag)), null, b.allowOver);
      const r = await one<{ id: string; order_no: string }>(
        c,
        `insert into company_orders(order_no, company_order_no, order_date, firm_id, dealer_code_id, supplier_id, product_id,
                                    location_id, bags, rate, bg_charge_per_bag, freight_by, freight_per_bag, credit_days, note, created_by,
                                    security_id, payment_mode, facility_id, payment_ref)
         select next_doc_no('PO',$1), $2, $1, dc.firm_id, dc.id, dc.supplier_id, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17
           from dealer_codes dc where dc.id = $3
         returning id, order_no`,
        [date, b.companyOrderNo || null, b.dealerCodeId, b.productId, b.locationId, b.bags, b.rate, b.bgChargePerBag,
          b.freightBy, b.freightPerBag, b.creditDays, b.note ?? null, req.user!.id, pay.securityId, pay.mode, pay.facilityId, pay.paymentRef]
      );
      const received = await autoReceive(c, Number(r.id), req.user!.id, date);
      await audit(c, req.user!.id, 'create', 'company_order', r.order_no, { ...b, paymentMode: pay.mode, autoReceived: received });
      return { id: r.id, orderNo: r.order_no, receivedBags: received };
    });
  });

  app.put('/orders/:id', { preHandler: requirePerm('purchase.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = OrderUpdate.parse(req.body);
    return app.mutate(req, 'company-orders.update', async (c) => {
      const before = await maybeOne<{ order_no: string; rate: string; bg_charge_per_bag: string; supplier_id: number; firm_id: number; location_id: number; status: string }>(
        c, 'select * from company_orders where id = $1 for update', [id]);
      if (!before) throw notFound('Company order');
      const pay = paymentOf(b);
      await checkBacking(c, pay, before.supplier_id, before.firm_id, BigInt(b.bags) * (toPaisa(b.rate) + toPaisa(b.bgChargePerBag)), id, b.allowOver);
      const got = await one<{ received_bags: number; auto: boolean }>(
        c,
        `select st.received_bags, exists (select 1 from goods_receipts g where g.company_order_id = $1 and g.automatic) as auto
           from company_order_status st where st.company_order_id = $1`,
        [id]
      );
      if (got.received_bags > 0 && b.locationId !== before.location_id) {
        throw rule('Bags have already been received at the current location, so it can no longer change; move them with a stock transfer');
      }
      if (b.bags < got.received_bags) throw rule(`${got.received_bags} bags have already been received, so the order cannot be for fewer`);
      const inv = await one<{ n: number }>(c, 'select count(*)::int as n from live_company_invoices where company_order_id = $1', [id]);
      if (inv.n > 0 && (toPaisa(before.rate) !== toPaisa(b.rate) || toPaisa(before.bg_charge_per_bag) !== toPaisa(b.bgChargePerBag))) {
        throw rule('The company has invoiced this order, so the rate and BG charge can no longer change');
      }
      await c.query(
        `update company_orders set company_order_no=$2, location_id=$3, bags=$4, rate=$5, bg_charge_per_bag=$6,
                freight_by=$7, freight_per_bag=$8, credit_days=$9, note=$10, security_id=$11, payment_mode=$12, facility_id=$13, payment_ref=$14
          where id=$1`,
        [id, b.companyOrderNo || null, b.locationId, b.bags, b.rate, b.bgChargePerBag, b.freightBy, b.freightPerBag, b.creditDays, b.note ?? null,
          pay.securityId, pay.mode, pay.facilityId, pay.paymentRef]
      );
      // More bags on an order held at a company plant go into stock straight away.
      const received = await autoReceive(c, id, req.user!.id, app.today());
      await audit(c, req.user!.id, 'update', 'company_order', before.order_no, { before, after: b, autoReceived: received });
      return { id, receivedBags: received };
    });
  });

  app.post('/orders/:id/close', { preHandler: requirePerm('purchase.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return app.mutate(req, 'company-orders.close', async (c) => {
      const o = await maybeOne<{ order_no: string; status: string }>(c, 'select order_no, status from company_orders where id = $1 for update', [id]);
      if (!o) throw notFound('Company order');
      if (o.status !== 'open') throw rule(`Order ${o.order_no} is already ${o.status}`);
      await c.query("update company_orders set status = 'closed' where id = $1", [id]);
      await audit(c, req.user!.id, 'close', 'company_order', o.order_no, {});
      return { id, status: 'closed' };
    });
  });

  app.post('/orders/:id/cancel', { preHandler: requirePerm('purchase.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(5, 'Give a reason') }).parse(req.body);
    return app.mutate(req, 'company-orders.cancel', async (c) => {
      const o = await maybeOne<{ order_no: string; status: string }>(c, 'select order_no, status from company_orders where id = $1 for update', [id]);
      if (!o) throw notFound('Company order');
      if (o.status !== 'open') throw rule(`Order ${o.order_no} is already ${o.status}`);
      const st = await one<{ invoiced_bags: number; received_bags: number; paid: string; manual_bags: number }>(
        c,
        `select st.invoiced_bags, st.received_bags, st.paid,
                coalesce((select sum(l.bags_received) from goods_receipts g join goods_receipt_lines l on l.gr_id = g.id
                           where g.company_order_id = $1 and not g.automatic), 0)::int as manual_bags
           from company_order_status st where st.company_order_id = $1`,
        [id]
      );
      if (st.invoiced_bags > 0 || st.manual_bags > 0 || toPaisa(st.paid) !== 0n) {
        throw rule('This order already has invoices, goods received or payments. Close it instead of cancelling.');
      }
      if (st.received_bags > 0) {
        // Bags put into stock automatically at the company's plant come out again, if they have not been sold.
        const ord = await one<{ product_id: number; location_id: number; order_no: string }>(c, 'select product_id, location_id, order_no from company_orders where id = $1', [id]);
        const sold = await one<{ bags: number }>(c, 'select coalesce(sum(bags),0)::int as bags from dispatch_line_orders where company_order_id = $1', [id]);
        const free = await one<{ bags: number }>(
          c,
          `select (coalesce((select bags from stock_on_hand where product_id = $1 and branch_id = $2), 0)
                 - coalesce((select sum(bags) from stock_committed where product_id = $1 and branch_id = $2), 0))::int as bags`,
          [ord.product_id, ord.location_id]
        );
        if (sold.bags > 0 || free.bags < st.received_bags) {
          throw rule(`Bags from ${ord.order_no} have already been sold or promised on OGs. Close the order instead of cancelling.`);
        }
        await c.query(
          `insert into stock_movements(business_date, kind, product_id, branch_id, bags, ref_type, ref_id, note, created_by)
           values ($1,'adjustment',$2,$3,$4,'company_order_cancel',$5,$6,$7)`,
          [app.today(), ord.product_id, ord.location_id, -st.received_bags, ord.order_no, `Order cancelled: ${reason}`, req.user!.id]
        );
      }
      await c.query("update company_orders set status = 'cancelled', cancel_reason = $2 where id = $1", [id, reason]);
      await audit(c, req.user!.id, 'cancel', 'company_order', o.order_no, { reason });
      return { id, status: 'cancelled' };
    });
  });

  // The company's invoice: posts a PV (Dr Purchases at the order's location / Cr Trade payables, the company).
  app.post('/orders/:id/invoices', { preHandler: requirePerm('purchase.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = InvoiceInput.parse(req.body);
    const date = b.invoiceDate ?? app.today();
    return app.mutate(req, 'company-invoices.create', async (c) => {
      const o = await maybeOne<{
        order_no: string; company_order_no: string | null; firm_id: number; supplier_id: number; location_id: number;
        rate: string; bg_charge_per_bag: string; credit_days: number; status: string; product_code: string;
      }>(
        c,
        `select o.*, p.code as product_code from company_orders o join products p on p.id = o.product_id where o.id = $1`,
        [id]
      );
      if (!o) throw notFound('Company order');
      if (o.status !== 'open') throw rule(`Order ${o.order_no} is ${o.status}`);
      const dup = await maybeOne(c, 'select 1 from company_invoices where company_order_id = $1 and invoice_no = $2', [id, b.invoiceNo]);
      if (dup) throw rule(`Invoice ${b.invoiceNo} is already recorded on this order`);
      const bd = b.breakdown ?? null;
      let amount: string;
      if (bd) {
        const net = toPaisa(bd.gross) - toPaisa(bd.discount) + toPaisa(bd.gst) + toPaisa(bd.ait) + toPaisa(bd.freight);
        if (net <= 0n) throw rule('The invoice total must be more than zero');
        if (b.amount && toPaisa(b.amount) !== net) {
          throw rule(`Gross - discount + GST + AIT + freight is Rs ${fromPaisa(net)}, not Rs ${b.amount}`);
        }
        amount = fromPaisa(net);
      } else {
        amount = b.amount ?? fromPaisa(BigInt(b.bags) * (toPaisa(o.rate) + toPaisa(o.bg_charge_per_bag)));
      }
      const due = dueDate(date, o.credit_days);
      const co = o.company_order_no ? `, CO ${o.company_order_no}` : '';
      const memo = `${o.order_no} inv ${b.invoiceNo}`;
      // Purchases carry the goods cost (gross - discount + freight); GST and AIT go to their own accounts.
      const cost = bd ? fromPaisa(toPaisa(amount) - toPaisa(bd.gst) - toPaisa(bd.ait)) : amount;
      const entry = await postEntry(c, {
        firmId: o.firm_id,
        businessDate: date,
        narration: `Company invoice ${b.invoiceNo}: ${b.bags} bags ${o.product_code} on ${o.order_no}${co}`,
        sourceType: 'company_invoice',
        sourceId: o.order_no,
        createdBy: req.user!.id,
        lines: [
          { accountId: await accountId(c, ACC.purchases), debit: cost, branchId: o.location_id, memo },
          ...(bd && toPaisa(bd.gst) > 0n ? [{ accountId: await accountId(c, ACC.inputTax), debit: bd.gst, memo: `GST ${memo}` }] : []),
          ...(bd && toPaisa(bd.ait) > 0n ? [{ accountId: await accountId(c, ACC.advanceTaxPaid), debit: bd.ait, memo: `AIT ${memo}` }] : []),
          { accountId: await accountId(c, ACC.payables), credit: amount, partyId: o.supplier_id, memo: `${memo}, due ${due}` }
        ]
      });
      const r = await one<{ id: string }>(
        c,
        `insert into company_invoices(company_order_id, invoice_no, invoice_date, bags, amount, due_date, journal_entry_id, created_by,
                                      truck_no, bilty_no, gate_pass_no, gross, discount, gst, ait, freight)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
        [id, b.invoiceNo, date, b.bags, amount, due, entry.id, req.user!.id, b.truckNo ?? null, b.biltyNo ?? null, b.gatePassNo ?? null,
          bd?.gross ?? null, bd?.discount ?? '0', bd?.gst ?? '0', bd?.ait ?? '0', bd?.freight ?? '0']
      );
      await audit(c, req.user!.id, 'create', 'company_invoice', r.id, { order: o.order_no, ...b, amount, due, entryNo: entry.entryNo });
      return { id: r.id, entryNo: entry.entryNo, amount, dueDate: due };
    });
  });

  // A second person checks a company invoice against the order (EduSoft "purchase invoice verification").
  app.post('/invoices/:id/check', { preHandler: requirePerm('purchase.verify') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = CheckInput.parse(req.body);
    if (b.result === 'differs' && !b.note) throw rule('Say what differs from the order');
    return app.mutate(req, 'company-invoices.check', async (c) => {
      const inv = await maybeOne<{ created_by: number; invoice_no: string; reversed: boolean }>(
        c,
        `select i.created_by, i.invoice_no, e.reversed_by is not null as reversed
           from company_invoices i join journal_entries e on e.id = i.journal_entry_id where i.id = $1`,
        [id]
      );
      if (!inv) throw notFound('Company invoice');
      if (inv.reversed) throw rule('This invoice has been reversed');
      if (inv.created_by === req.user!.id) throw rule('The person who entered an invoice cannot check it');
      const done = await maybeOne(c, 'select 1 from company_invoice_checks where invoice_id = $1', [id]);
      if (done) throw rule(`Invoice ${inv.invoice_no} has already been checked`);
      await c.query(
        'insert into company_invoice_checks(invoice_id, result, rate_found, note, checked_by) values ($1,$2,$3,$4,$5)',
        [id, b.result, b.rateFound ?? null, b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'check', 'company_invoice', id, b);
      return { id, result: b.result };
    });
  });

  // Company invoices waiting for (or failing) the second-person check.
  app.get('/invoices/to-check', { preHandler: requirePerm('purchase.verify', 'purchase.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select i.id, i.invoice_no, i.invoice_date, i.bags, i.amount, i.gross, i.discount, i.gst, i.ait, i.freight,
                i.truck_no, i.bilty_no, i.gate_pass_no, e.entry_no,
                o.id as company_order_id, o.order_no, o.company_order_no, o.rate, o.bg_charge_per_bag,
                i.bags * (o.rate + o.bg_charge_per_bag) as expected, s.name_en as supplier_name, p.name_en as product_name,
                u.full_name as created_by_name, i.created_by, ck.result as check_result, ck.note as check_note
           from company_invoices i join journal_entries e on e.id = i.journal_entry_id
           join company_orders o on o.id = i.company_order_id join parties s on s.id = o.supplier_id
           join products p on p.id = o.product_id join users u on u.id = i.created_by
           left join company_invoice_checks ck on ck.invoice_id = i.id
          where e.reversed_by is null and (ck.id is null or ck.result = 'differs')
          order by ck.id is not null, i.invoice_date, i.id limit 500`
      )
    )
  );

  // For the goods-receipt screen: open orders and what is left to receive, without money.
  app.get('/open-for-receipt', { preHandler: requirePerm('stock.receive') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select o.id, o.order_no, o.company_order_no, o.order_date, o.supplier_id, s.name_en as supplier_name,
                o.product_id, p.code as product_code, p.name_en as product_name, o.location_id, b.code as location_code,
                o.bags, st.received_bags, o.bags - st.received_bags as bags_left
           from company_orders o join company_order_status st on st.company_order_id = o.id
           join parties s on s.id = o.supplier_id join products p on p.id = o.product_id join branches b on b.id = o.location_id
          where o.status = 'open' and st.received_bags < o.bags
          order by o.order_date, o.id`
      )
    )
  );

  // What AKB owes each company, and what is due soon. Negative = advance paid.
  app.get('/payables', { preHandler: requirePerm('purchase.read') }, async (req) => {
    const q = z.object({ asOf: DateStr.optional() }).parse(req.query);
    const asOf = q.asOf ?? app.today();
    return app.read(req, async (c) => {
      const rows = await many<{ balance: string; overdue: string; due_7d: string }>(
        c,
        `with bal as (
           select pl.party_id, sum(pl.credit - pl.debit) as balance
             from posted_lines pl join accounts a on a.id = pl.account_id
            where a.control = 'payable' and pl.business_date <= $1 group by pl.party_id),
         due as (
           select o.supplier_id,
                  sum(case when i.due_date >= $1 then i.amount else 0 end) as not_due,
                  sum(case when i.due_date > $1::date + 7 then i.amount else 0 end) as later
             from live_company_invoices i join company_orders o on o.id = i.company_order_id group by o.supplier_id),
         x as (
           -- Payments clear the oldest invoices first, so what is unpaid is the newest.
           select p.id as supplier_id, p.code, p.name_en, coalesce(bal.balance, 0) as balance,
                  greatest(least(coalesce(bal.balance, 0), coalesce(due.not_due, 0)), 0) as unpaid_not_due,
                  coalesce(due.later, 0) as later
             from parties p left join bal on bal.party_id = p.id left join due on due.supplier_id = p.id
            where p.kind = 'supplier' and (bal.balance is not null or due.supplier_id is not null))
         select supplier_id, code, name_en, balance,
                greatest(balance - unpaid_not_due, 0) as overdue,
                unpaid_not_due - least(unpaid_not_due, later) as due_7d
           from x
          order by balance desc`,
        [asOf]
      );
      let total = 0n;
      let overdue = 0n;
      let due7 = 0n;
      for (const r of rows) {
        total += toPaisa(r.balance);
        overdue += toPaisa(r.overdue);
        due7 += toPaisa(r.due_7d);
      }
      return { asOf, rows, totals: { balance: fromPaisa(total), overdue: fromPaisa(overdue), due7d: fromPaisa(due7) } };
    });
  });

  // ---------------- Company ledgers (what AKB has with each company) ----------------
  app.get('/companies', { preHandler: requirePerm('purchase.read') }, async (req) => {
    const q = z.object({ firmId: z.coerce.number().int().optional() }).parse(req.query);
    const today = app.today();
    return app.read(req, async (c) => {
      const rows = await many<{ supplier_id: number }>(
        c,
        `with bal as (
           select pl.party_id, sum(pl.credit - pl.debit) as balance from posted_lines pl join accounts a on a.id = pl.account_id
            where a.control = 'payable' and ($2::int is null or pl.firm_id = $2) group by pl.party_id),
         ord as (
           select o.supplier_id, count(*) filter (where o.status = 'open')::int as open_orders,
                  sum(case when o.status = 'open' then greatest(st.order_value - st.invoiced_amount, 0) else 0 end) as pending,
                  sum(case when st.payable > 0 and st.due_date < $1 then st.payable else 0 end) as overdue,
                  min(st.due_date) filter (where st.payable > 0) as next_due
             from company_orders o join company_order_status st on st.company_order_id = o.id
            where o.status <> 'cancelled' and ($2::int is null or o.firm_id = $2) group by o.supplier_id),
         sec as (
           select s.supplier_id, sum(s.amount) as securities, sum(st.available) as available, count(*)::int as count
             from securities s join security_status st on st.security_id = s.id
            where s.status = 'active' and ($2::int is null or s.firm_id = $2) group by s.supplier_id),
         dcs as (
           select supplier_id, count(*)::int as dealer_codes, string_agg(distinct f.code, ', ') as firms
             from dealer_codes d join firms f on f.id = d.firm_id where ($2::int is null or d.firm_id = $2) group by supplier_id)
         select p.id as supplier_id, p.code, p.name_en, p.active,
                coalesce(dcs.dealer_codes, 0) as dealer_codes, dcs.firms,
                coalesce(bal.balance, 0) as balance, coalesce(ord.overdue, 0) as overdue, ord.next_due,
                coalesce(ord.open_orders, 0) as open_orders, coalesce(ord.pending, 0) as pending,
                coalesce(sec.securities, 0) as securities, coalesce(sec.available, 0) as available, coalesce(sec.count, 0) as security_count
           from parties p left join bal on bal.party_id = p.id left join ord on ord.supplier_id = p.id
           left join sec on sec.supplier_id = p.id left join dcs on dcs.supplier_id = p.id
          where p.kind = 'supplier' and (dcs.dealer_codes is not null or bal.balance is not null or sec.count is not null or ord.open_orders is not null)
          order by coalesce(bal.balance, 0) desc, p.name_en`,
        [today, q.firmId ?? null]
      );
      const cushions = await dealerCodeCushions(c);
      const over = new Map<number, number>();
      for (const d of cushions) {
        if (q.firmId && d.firm_id !== q.firmId) continue;
        if (toPaisa(d.cushion) < 0n && toPaisa(d.payable) > 0n) over.set(d.supplier_id, (over.get(d.supplier_id) ?? 0) + 1);
      }
      return rows.map((r) => ({ ...r, codes_over_security: over.get(r.supplier_id) ?? 0 }));
    });
  });

  app.get('/companies/:id', { preHandler: requirePerm('purchase.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const q = z.object({ firmId: z.coerce.number().int().optional(), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query);
    const today = app.today();
    return app.read(req, async (c) => {
      const company = await maybeOne(c, "select id, code, name_en, city, phone, tax_no, active, atl_status, atl_checked_on from parties where id = $1 and kind = 'supplier'", [id]);
      if (!company) throw notFound('Company');
      const dealerCodes = (await dealerCodeCushions(c, id)).filter((d) => !q.firmId || d.firm_id === q.firmId);
      const securities = await many(
        c,
        `select s.id, s.kind, s.firm_id, fi.code as firm_code, s.bank_ref_no, s.company_ref_no, b.code as bank_code, dc.code as dealer_code,
                s.amount, st.used, st.committed, st.available, s.expiry_date, s.expiry_date - $2::date as days_to_expiry, s.credit_days, s.status
           from securities s join security_status st on st.security_id = s.id join firms fi on fi.id = s.firm_id
           left join banks b on b.id = s.bank_id left join dealer_codes dc on dc.id = s.dealer_code_id
          where s.supplier_id = $1 and s.status = 'active' and ($3::int is null or s.firm_id = $3)
          order by s.expiry_date nulls last`,
        [id, today, q.firmId ?? null]
      );
      const orders = await many(
        c,
        `${ORDER_LIST_SQL} where o.supplier_id = $1 and o.status <> 'cancelled' and ($2::int is null or o.firm_id = $2)
           and (o.status = 'open' or st.payable <> 0)
          order by st.due_date nulls last, o.order_date`,
        [id, q.firmId ?? null]
      );
      const payments = await many(
        c,
        `select v.id, v.business_date, v.mode, v.reference_no, v.amount, e.entry_no, e.reversed_by is not null as reversed, fi.code as firm_code,
                a.name as money_account_name, v.withholding,
                (select coalesce(sum(x.amount), 0) from company_payment_allocations x where x.voucher_id = v.id) as allocated
           from cash_vouchers v join journal_entries e on e.id = v.journal_entry_id join firms fi on fi.id = e.firm_id
           join accounts a on a.id = v.money_account_id
          where v.party_id = $1 and v.kind = 'payment' and ($2::int is null or e.firm_id = $2)
          order by v.business_date desc, v.id desc limit 100`,
        [id, q.firmId ?? null]
      );
      const from = q.from ?? '1900-01-01';
      const opening = await one<{ balance: string }>(
        c,
        `select coalesce(sum(pl.credit - pl.debit), 0) as balance from posted_lines pl join accounts a on a.id = pl.account_id
          where a.control = 'payable' and pl.party_id = $1 and pl.business_date < $2 and ($3::int is null or pl.firm_id = $3)`,
        [id, from, q.firmId ?? null]
      );
      const ledger = await many(
        c,
        `select pl.entry_id, to_char(pl.business_date, 'YYYY-MM-DD') as business_date, pl.entry_no, pl.narration, pl.memo, pl.source_type,
                pl.debit, pl.credit, fi.code as firm_code,
                $3::numeric + sum(pl.credit - pl.debit) over (order by pl.business_date, pl.entry_id, pl.line_no) as balance
           from posted_lines pl join accounts a on a.id = pl.account_id join firms fi on fi.id = pl.firm_id
          where a.control = 'payable' and pl.party_id = $1 and pl.business_date >= $2 and ($4::int is null or pl.firm_id = $4)
          order by pl.business_date, pl.entry_id, pl.line_no`,
        [id, from, opening.balance, q.firmId ?? null]
      );
      let owed = toPaisa(opening.balance);
      for (const l of ledger as { debit: string; credit: string }[]) owed += toPaisa(l.credit) - toPaisa(l.debit);
      const returns = await many(
        c,
        `select r.id, r.return_no, r.business_date, r.bags, r.rate, r.amount, r.reason, pr.name_en as product_name, b.code as branch_code,
                o.order_no, e.entry_no
           from purchase_returns r join products pr on pr.id = r.product_id join branches b on b.id = r.branch_id
           left join company_orders o on o.id = r.company_order_id join journal_entries e on e.id = r.journal_entry_id
          where r.supplier_id = $1 order by r.business_date desc, r.id desc limit 100`,
        [id]
      );
      return { company, asOf: today, balance: fromPaisa(owed), dealerCodes, securities, orders, payments, opening: opening.balance, ledger, returns };
    });
  });

  // The company's status on FBR's Active Taxpayers List decides the withholding tax rate on payments to it.
  app.put('/companies/:id/atl', { preHandler: requirePerm('purchase.create', 'finance.manage') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ status: z.enum(['active', 'inactive']), checkedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body);
    return app.mutate(req, 'companies.atl', async (c) => {
      const r = await maybeOne<{ code: string }>(
        c, "update parties set atl_status = $2, atl_checked_on = $3 where id = $1 and kind = 'supplier' returning code", [id, b.status, b.checkedOn ?? app.today()]);
      if (!r) throw notFound('Company');
      await audit(c, req.user!.id, 'atl', 'party', r.code, b);
      return { id, status: b.status };
    });
  });

  // Goods returned to the company (ZaraiPOS parity): bags leave the store, the company's account is debited.
  app.get('/returns', { preHandler: requirePerm('purchase.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select r.id, r.return_no, r.business_date, r.bags, r.rate, r.amount, r.reason, sp.name_en as supplier_name, r.supplier_id,
                pr.name_en as product_name, b.code as branch_code, o.order_no, e.entry_no, u.full_name as created_by_name
           from purchase_returns r join parties sp on sp.id = r.supplier_id join products pr on pr.id = r.product_id
           join branches b on b.id = r.branch_id left join company_orders o on o.id = r.company_order_id
           join journal_entries e on e.id = r.journal_entry_id join users u on u.id = r.created_by
          order by r.business_date desc, r.id desc limit 300`
      )
    )
  );

  app.post('/returns', { preHandler: requirePerm('purchase.create') }, async (req) => {
    const b = z
      .object({
        supplierId: z.number().int(),
        companyOrderId: z.number().int().nullish(),
        branchId: z.number().int(),
        productId: z.number().int(),
        bags: z.number().int().positive(),
        rate: Amount,
        businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        reason: z.string().trim().min(3).max(300)
      })
      .parse(req.body);
    const date = b.businessDate ?? app.today();
    return app.mutate(req, 'purchase_returns.create', async (c) => {
      const sp = await maybeOne<{ name_en: string; kind: string }>(c, 'select name_en, kind from parties where id = $1', [b.supplierId]);
      if (sp?.kind !== 'supplier') throw rule('Choose the company the goods go back to');
      let fid = await firmId(c, config.FIRM_CODE);
      if (b.companyOrderId) {
        const o = await maybeOne<{ supplier_id: number; product_id: number; firm_id: number }>(c, 'select supplier_id, product_id, firm_id from company_orders where id = $1', [b.companyOrderId]);
        if (!o) throw notFound('Company order');
        if (o.supplier_id !== b.supplierId) throw rule('The order is with a different company');
        if (o.product_id !== b.productId) throw rule('The order is for a different product');
        fid = o.firm_id;
      }
      const loc = await maybeOne<{ kind: string; code: string }>(c, 'select kind, code from branches where id = $1 and active', [b.branchId]);
      if (!loc || loc.kind === 'dealer') throw rule('Choose the store the bags leave');
      const onHand = await maybeOne<{ bags: number }>(c, 'select bags from stock_on_hand where product_id = $1 and branch_id = $2', [b.productId, b.branchId]);
      if ((onHand?.bags ?? 0) < b.bags) throw rule(`Only ${onHand?.bags ?? 0} bags of this product are in ${loc.code}`);
      const amount = fromPaisa(toPaisa(b.rate) * BigInt(b.bags));
      const no = (await one<{ n: string }>(c, "select next_doc_no('PRN', $1) as n", [date])).n;
      const product = await one<{ name_en: string }>(c, 'select name_en from products where id = $1', [b.productId]);
      const e = await postEntry(c, {
        firmId: fid, businessDate: date,
        narration: `Purchase return ${no}: ${b.bags} bags ${product.name_en} back to ${sp.name_en} (${b.reason})`,
        sourceType: 'purchase_return', sourceId: no, createdBy: req.user!.id,
        lines: [
          { accountId: await accountId(c, ACC.payables), debit: amount, partyId: b.supplierId, memo: no },
          { accountId: await accountId(c, ACC.purchases), credit: amount, branchId: b.branchId, memo: `${no} · ${b.bags} bags` }
        ]
      });
      const r = await one<{ id: string }>(
        c,
        `insert into purchase_returns(return_no, supplier_id, company_order_id, branch_id, product_id, bags, rate, amount, business_date, reason, journal_entry_id, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
        [no, b.supplierId, b.companyOrderId ?? null, b.branchId, b.productId, b.bags, b.rate, amount, date, b.reason, e.id, req.user!.id]
      );
      await c.query(
        `insert into stock_movements(business_date, kind, product_id, branch_id, bags, ref_type, ref_id, note, created_by)
         values ($1,'purchase_return',$2,$3,$4,'purchase_return',$5,$6,$7)`,
        [date, b.productId, b.branchId, -b.bags, no, sp.name_en, req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'purchase_return', no, { ...b, amount, entryNo: e.entryNo });
      return { id: r.id, returnNo: no, amount, entryNo: e.entryNo };
    });
  });
}
