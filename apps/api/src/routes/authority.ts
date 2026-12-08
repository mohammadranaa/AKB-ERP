import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound, rule } from '../lib/errors.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Places bags are lifted from on an authority letter: a company plant/warehouse, a customer warehouse or a stockholder. */
const LIFT_FROM = ['company_site', 'amanat', 'dealer'];

const LetterInput = z
  .object({
    issueDate: DateStr.optional(),
    validUntil: DateStr.nullish(),
    ogId: z.number().int().nullish(),
    companyOrderId: z.number().int().nullish(),
    locationId: z.number().int().nullish(),
    productId: z.number().int().nullish(),
    customerId: z.number().int().nullish(),
    bags: z.number().int().positive().max(100_000),
    driverName: z.string().trim().min(2, "Enter the driver's name").max(100),
    driverCnic: z.string().trim().regex(/^[0-9]{5}-?[0-9]{7}-?[0-9]$/, "Enter the driver's CNIC (13 digits)"),
    driverPhone: z.string().trim().regex(/^[0-9+\- ]{7,20}$/).nullish(),
    truckNo: z.string().trim().min(3).max(30),
    note: z.string().trim().max(500).nullish()
  })
  .refine((b) => b.ogId || b.companyOrderId || (b.locationId && b.productId), {
    message: 'Issue the letter against an OG, a company order, or choose the location and product'
  });

const LIST_SQL = `
  select l.*, b.code as location_code, b.name_en as location_name, b.kind as location_kind, b.city as location_city,
         s.name_en as supplier_name, cu.name_en as customer_name, cu.name_ur as customer_name_ur, cu.city as customer_city,
         p.code as product_code, p.name_en as product_name, p.name_ur as product_name_ur, p.bag_kg,
         o.og_no, co.order_no, co.company_order_no, u.full_name as created_by_name,
         f.name as firm_name, f.legal_name as firm_legal_name, f.address as firm_address, f.phone as firm_phone, f.ntn as firm_ntn
    from authority_letters l
    join branches b on b.id = l.location_id
    left join parties s on s.id = l.supplier_id
    left join parties cu on cu.id = l.customer_id
    join products p on p.id = l.product_id
    left join ogs o on o.id = l.og_id
    left join company_orders co on co.id = l.company_order_id
    join users u on u.id = l.created_by
    left join firms f on f.id = coalesce(co.firm_id, b.firm_id)`;

/** Authority letters: AKB authorises a named driver to lift bags directly from a company plant or a stockholder. */
export async function authorityRoutes(app: FastifyInstance) {
  app.get('/authority-letters', { preHandler: requirePerm('authority.create', 'og.read', 'purchase.read') }, async (req) => {
    const q = z.object({ status: z.enum(['issued', 'used', 'cancelled']).optional() }).parse(req.query);
    return app.read(req, (c) =>
      many(c, `${LIST_SQL} where ($1::text is null or l.status = $1) order by l.issue_date desc, l.id desc limit 500`, [q.status ?? null])
    );
  });

  app.get('/authority-letters/:id', { preHandler: requirePerm('authority.create', 'og.read', 'purchase.read') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return app.read(req, async (c) => {
      const l = await maybeOne(c, `${LIST_SQL} where l.id = $1`, [id]);
      if (!l) throw notFound('Authority letter');
      return l;
    });
  });

  app.post('/authority-letters', { preHandler: requirePerm('authority.create') }, async (req) => {
    const b = LetterInput.parse(req.body);
    const date = b.issueDate ?? app.today();
    if (b.validUntil && b.validUntil < date) throw rule('The letter cannot expire before it is issued');
    return app.mutate(req, 'authority-letters.create', async (c) => {
      let supplierId: number | null = null;
      let customerId = b.customerId ?? null;
      let locationId = b.locationId ?? null;
      let productId = b.productId ?? null;
      if (b.companyOrderId) {
        const o = await maybeOne<{ supplier_id: number; product_id: number; location_id: number; status: string; order_no: string; bags: number; received_bags: number }>(
          c,
          `select o.supplier_id, o.product_id, o.location_id, o.status, o.order_no, o.bags, st.received_bags
             from company_orders o join company_order_status st on st.company_order_id = o.id where o.id = $1`,
          [b.companyOrderId]
        );
        if (!o) throw notFound('Company order');
        if (o.status === 'cancelled') throw rule(`Company order ${o.order_no} is cancelled`);
        if (productId && productId !== o.product_id) throw rule(`Company order ${o.order_no} is for a different product`);
        supplierId = o.supplier_id;
        productId = o.product_id;
        locationId = locationId ?? o.location_id;
        const issued = await one<{ bags: number }>(
          c, "select coalesce(sum(bags),0)::int as bags from authority_letters where company_order_id = $1 and status <> 'cancelled'", [b.companyOrderId]);
        if (issued.bags + b.bags > o.bags) {
          throw rule(`Letters for ${issued.bags} of the ${o.bags} bags on ${o.order_no} are already issued`);
        }
      }
      if (b.ogId) {
        const og = await maybeOne<{ status: string; og_no: string; customer_id: number; branch_id: number }>(
          c, 'select status, og_no, customer_id, branch_id from ogs where id = $1', [b.ogId]);
        if (!og) throw notFound('OG');
        if (og.status !== 'approved') throw rule(`OG ${og.og_no} is not approved`);
        if (customerId && customerId !== og.customer_id) throw rule(`OG ${og.og_no} is for a different customer`);
        customerId = og.customer_id;
        locationId = locationId ?? og.branch_id;
        const lines = await many<{ product_id: number; pending: number }>(
          c,
          `select l.product_id, sum(l.bags - ld.dispatched)::int as pending from og_lines l join og_line_dispatched ld on ld.og_line_id = l.id
            where l.og_id = $1 group by l.product_id`,
          [b.ogId]
        );
        if (!productId) {
          if (lines.length !== 1) throw rule('This OG has more than one product; choose which one the letter is for');
          productId = lines[0]!.product_id;
        }
        const line = lines.find((l) => l.product_id === productId);
        if (!line) throw rule(`OG ${og.og_no} does not have that product`);
        if (b.bags > line.pending) throw rule(`Only ${line.pending} bags of that product are still to be lifted on ${og.og_no}`);
      }
      const loc = await maybeOne<{ kind: string; code: string; active: boolean; party_id: number | null }>(
        c, 'select kind, code, active, party_id from branches where id = $1', [locationId]);
      if (!loc || !loc.active) throw notFound('Location');
      if (!LIFT_FROM.includes(loc.kind)) throw rule('An authority letter is for lifting from a company plant, a customer warehouse or a stockholder');
      const p = await maybeOne<{ active: boolean }>(c, 'select active from products where id = $1', [productId]);
      if (!p) throw notFound('Product');
      if (customerId) {
        const cu = await maybeOne<{ kind: string }>(c, 'select kind from parties where id = $1', [customerId]);
        if (cu?.kind !== 'customer') throw notFound('Customer');
      }
      const no = (await one<{ n: string }>(c, "select next_doc_no('AL', $1) as n", [date])).n;
      const r = await one<{ id: string }>(
        c,
        `insert into authority_letters(letter_no, issue_date, valid_until, og_id, company_order_id, supplier_id, location_id, customer_id,
                                       product_id, bags, driver_name, driver_cnic, driver_phone, truck_no, note, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
        [no, date, b.validUntil ?? null, b.ogId ?? null, b.companyOrderId ?? null, supplierId, locationId, customerId, productId, b.bags,
          b.driverName, b.driverCnic, b.driverPhone ?? null, b.truckNo.toUpperCase(), b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'create', 'authority_letter', r.id, { letterNo: no, ...b });
      return { id: r.id, letterNo: no };
    });
  });

  app.post('/authority-letters/:id/status', { preHandler: requirePerm('authority.create') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ status: z.enum(['used', 'cancelled']), note: z.string().trim().max(300).nullish() }).parse(req.body);
    if (b.status === 'cancelled' && !b.note) throw rule('Give the reason for cancelling');
    return app.mutate(req, 'authority-letters.status', async (c) => {
      const l = await maybeOne<{ letter_no: string; status: string }>(c, 'select letter_no, status from authority_letters where id = $1 for update', [id]);
      if (!l) throw notFound('Authority letter');
      if (l.status !== 'issued') throw rule(`Letter ${l.letter_no} is already ${l.status}`);
      await c.query('update authority_letters set status = $2, status_note = $3 where id = $1', [id, b.status, b.note ?? null]);
      await audit(c, req.user!.id, b.status, 'authority_letter', id, { letterNo: l.letter_no, note: b.note });
      return { id, status: b.status };
    });
  });
}
