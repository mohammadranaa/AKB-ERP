// FBR digital invoicing screens: readiness, the tax details FBR needs, and sending sale invoices.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound, rule } from '../lib/errors.js';
import { buildFbrInvoice, PROVINCES, sendToFbr, type FbrFetch } from '../services/fbr.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Province = z.enum(PROVINCES);

/**
 * Send one sale invoice to FBR. Three steps so no database transaction is held open while waiting for FBR:
 * build and record the attempt, call FBR, store the answer. An invoice already valid is never sent again.
 */
export async function submitSaleInvoice(app: FastifyInstance, req: FastifyRequest, saleInvoiceId: string, fetchFn?: FbrFetch) {
  const { config, db } = app.deps;
  const mode = config.FBR_MODE;
  if (mode === 'off') throw rule('FBR digital invoicing is switched off on this system');
  const ctx = { userId: req.user!.id, role: req.user!.role };
  const prepared = await db.tx(ctx, async (c) => {
    const prior = await maybeOne<{ status: string; fbr_invoice_no: string | null }>(
      c, 'select status, fbr_invoice_no from fbr_submissions where sale_invoice_id = $1 for update', [saleInvoiceId]);
    if (prior?.status === 'valid') return { done: true as const, fbrInvoiceNo: prior.fbr_invoice_no };
    const built = await buildFbrInvoice(c, saleInvoiceId, config.FIRM_CODE, mode, config.FBR_SCENARIO_ID);
    if (built.problems.length) {
      await c.query(
        `insert into fbr_submissions(sale_invoice_id, mode, status, payload, error, submitted_by)
         values ($1,$2,'error',$3,$4,$5)
         on conflict (sale_invoice_id) do update set mode = excluded.mode, status = 'error', payload = excluded.payload, error = excluded.error,
                                                     submitted_by = excluded.submitted_by`,
        [saleInvoiceId, mode, JSON.stringify(built.payload), `Not sent. ${built.problems.join('; ')}`, req.user!.id]
      );
      return { done: false as const, problems: built.problems, payload: null, invoiceNo: built.invoiceNo };
    }
    await c.query(
      `insert into fbr_submissions(sale_invoice_id, mode, status, payload, attempts, last_attempt_at, submitted_by)
       values ($1,$2,'pending',$3,1,now(),$4)
       on conflict (sale_invoice_id) do update set mode = excluded.mode, status = 'pending', payload = excluded.payload,
              attempts = fbr_submissions.attempts + 1, last_attempt_at = now(), submitted_by = excluded.submitted_by`,
      [saleInvoiceId, mode, JSON.stringify(built.payload), req.user!.id]
    );
    return { done: false as const, problems: [] as string[], payload: built.payload, invoiceNo: built.invoiceNo };
  });
  if (prepared.done) return { saleInvoiceId, status: 'valid', fbrInvoiceNo: prepared.fbrInvoiceNo, alreadySent: true };
  if (prepared.problems.length || !prepared.payload) return { saleInvoiceId, invoiceNo: prepared.invoiceNo, status: 'error', error: prepared.problems.join('; '), problems: prepared.problems };
  const result = await sendToFbr(mode, config.FBR_TOKEN, prepared.payload, { id: saleInvoiceId, invoiceNo: prepared.invoiceNo }, fetchFn);
  await db.tx(ctx, async (c) => {
    await c.query(
      `update fbr_submissions set status = $2, response = $3, fbr_invoice_no = $4, fbr_dated = $5, error = $6 where sale_invoice_id = $1`,
      [saleInvoiceId, result.status, JSON.stringify(result.response ?? null), result.fbrInvoiceNo, result.dated, result.error]
    );
    await audit(c, req.user!.id, 'fbr_submit', 'sale_invoice', prepared.invoiceNo, { mode, status: result.status, fbrInvoiceNo: result.fbrInvoiceNo, error: result.error });
  });
  return { saleInvoiceId, invoiceNo: prepared.invoiceNo, status: result.status, fbrInvoiceNo: result.fbrInvoiceNo, error: result.error };
}

export async function fbrRoutes(app: FastifyInstance) {
  const { config } = app.deps;

  app.get('/fbr/status', { preHandler: requirePerm('fbr.read') }, async (req) =>
    app.read(req, async (c) => {
      const firm = await maybeOne<{ id: number; name: string; legal_name: string | null; ntn: string | null; strn: string | null; address: string | null; province: string | null }>(
        c, 'select id, name, legal_name, ntn, strn, address, province from firms where code = $1', [config.FIRM_CODE]);
      const products = await many(
        c,
        `select id, code, name_en, bag_kg, hs_code, fbr_uom, fbr_sale_type, fbr_rate, sro_schedule_no, sro_item_serial_no
           from products where active order by name_en`
      );
      const counts = await many(c, `select status, count(*)::int as count from fbr_submissions group by status`);
      const unsent = await one<{ n: number }>(
        c, `select count(*)::int as n from sale_invoices si where not exists (select 1 from fbr_submissions f where f.sale_invoice_id = si.id)`);
      const problems: string[] = [];
      const ntn = (firm?.ntn ?? '').replace(/\D/g, '');
      if (!(ntn.length === 7 || ntn.length === 13)) problems.push("The agency's NTN or CNIC");
      if (!firm?.province) problems.push("The agency's province");
      if (!firm?.address) problems.push("The agency's address");
      const missing = (products as { hs_code: string | null; fbr_uom: string | null }[]).filter((p) => !p.hs_code || !p.fbr_uom).length;
      if (missing) problems.push(`HS code and unit for ${missing} product${missing === 1 ? '' : 's'}`);
      return {
        mode: config.FBR_MODE, scenarioId: config.FBR_MODE === 'sandbox' ? config.FBR_SCENARIO_ID : null,
        firm, products, counts, unsent: unsent.n, problems, provinces: PROVINCES
      };
    })
  );

  app.get('/fbr/invoices', { preHandler: requirePerm('fbr.read') }, async (req) => {
    const q = z.object({ status: z.enum(['unsent', 'pending', 'valid', 'invalid', 'error']).optional(), from: DateStr.optional(), to: DateStr.optional() }).parse(req.query);
    return app.read(req, (c) =>
      many(
        c,
        `select si.id, si.invoice_no, si.invoice_date, p.name_en as party_name, p.st_registered, o.og_no,
                (d.goods_value + d.freight_value - d.discount_value + d.tax_value) as total,
                coalesce(f.status, 'unsent') as status, f.mode, f.fbr_invoice_no, f.fbr_dated, f.error, f.attempts, f.last_attempt_at
           from sale_invoices si join dispatches d on d.id = si.dispatch_id join ogs o on o.id = d.og_id join parties p on p.id = o.customer_id
           left join fbr_submissions f on f.sale_invoice_id = si.id
          where ($1::text is null or coalesce(f.status, 'unsent') = $1)
            and ($2::date is null or si.invoice_date >= $2) and ($3::date is null or si.invoice_date <= $3)
          order by si.invoice_date desc, si.id desc limit 500`,
        [q.status ?? null, q.from ?? null, q.to ?? null]
      )
    );
  });

  // The exact JSON that would be sent, with anything missing.
  app.get('/fbr/invoices/:id/payload', { preHandler: requirePerm('fbr.read') }, async (req) => {
    const { id } = z.object({ id: z.string().regex(/^\d+$/) }).parse(req.params);
    return app.read(req, async (c) => {
      const mode = config.FBR_MODE === 'off' ? 'practice' : config.FBR_MODE;
      const built = await buildFbrInvoice(c, id, config.FIRM_CODE, mode, config.FBR_SCENARIO_ID);
      const sub = await maybeOne(c, 'select status, mode, fbr_invoice_no, fbr_dated, error, attempts, response from fbr_submissions where sale_invoice_id = $1', [id]);
      return { ...built, submission: sub };
    });
  });

  app.post('/fbr/invoices/:id/submit', { preHandler: requirePerm('fbr.submit') }, async (req) => {
    const { id } = z.object({ id: z.string().regex(/^\d+$/) }).parse(req.params);
    const exists = await app.read(req, (c) => maybeOne(c, 'select 1 from sale_invoices where id = $1', [id]));
    if (!exists) throw notFound('Sale invoice');
    return submitSaleInvoice(app, req, id);
  });

  // Send every invoice not yet reported (and retry failed ones) from a date, oldest first, up to 50 at a time.
  app.post('/fbr/submit-pending', { preHandler: requirePerm('fbr.submit') }, async (req) => {
    const b = z.object({ from: DateStr }).parse(req.body);
    const ids = await app.read(req, (c) =>
      many<{ id: string }>(
        c,
        `select si.id from sale_invoices si left join fbr_submissions f on f.sale_invoice_id = si.id
          where si.invoice_date >= $1 and (f.id is null or f.status in ('error','pending'))
          order by si.invoice_date, si.id limit 50`,
        [b.from]
      )
    );
    const results = [];
    for (const r of ids) results.push(await submitSaleInvoice(app, req, r.id));
    return { sent: results.length, valid: results.filter((r) => r.status === 'valid').length, results };
  });

  // Tax details FBR needs on each product.
  app.put('/fbr/products/:id', { preHandler: requirePerm('fbr.submit') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z
      .object({
        hsCode: z.string().trim().regex(/^\d{4}\.\d{4}$/, 'HS code looks like 3102.1000').nullish(),
        fbrUom: z.string().trim().max(60).nullish(),
        fbrSaleType: z.string().trim().max(120).nullish(),
        fbrRate: z.string().trim().regex(/^\d+(\.\d+)?%$|^Exempt$/i, 'Rate looks like 18% (or Exempt)').nullish(),
        sroScheduleNo: z.string().trim().max(120).nullish(),
        sroItemSerialNo: z.string().trim().max(40).nullish()
      })
      .parse(req.body);
    return app.mutate(req, 'fbr.product', async (c) => {
      const r = await maybeOne<{ code: string }>(
        c,
        `update products set hs_code = $2, fbr_uom = $3, fbr_sale_type = $4, fbr_rate = $5, sro_schedule_no = $6, sro_item_serial_no = $7
          where id = $1 returning code`,
        [id, b.hsCode || null, b.fbrUom || null, b.fbrSaleType || null, b.fbrRate || null, b.sroScheduleNo || null, b.sroItemSerialNo || null]
      );
      if (!r) throw notFound('Product');
      await audit(c, req.user!.id, 'fbr_details', 'product', r.code, b);
      return { id };
    });
  });

  // Seller details (the agency) and buyer details (a customer).
  app.put('/fbr/firm', { preHandler: requirePerm('fbr.submit') }, async (req) => {
    const b = z
      .object({
        legalName: z.string().trim().max(150).nullish(),
        ntn: z.string().trim().regex(/^[\d-]{7,15}$/, 'NTN is 7 digits; CNIC 13').nullish(),
        strn: z.string().trim().max(30).nullish(),
        address: z.string().trim().max(250).nullish(),
        province: Province.nullish()
      })
      .parse(req.body);
    const nd = (b.ntn ?? '').replace(/\D/g, '');
    if (nd && nd.length !== 7 && nd.length !== 13) throw rule('NTN is 7 digits; CNIC 13');
    return app.mutate(req, 'fbr.firm', async (c) => {
      await c.query(
        `update firms set legal_name = coalesce($2, legal_name), ntn = $3, strn = $4, address = $5, province = $6 where code = $1`,
        [config.FIRM_CODE, b.legalName || null, b.ntn || null, b.strn || null, b.address || null, b.province ?? null]
      );
      await audit(c, req.user!.id, 'fbr_details', 'firm', config.FIRM_CODE, b);
      return { ok: true };
    });
  });

  app.put('/fbr/parties/:id', { preHandler: requirePerm('fbr.submit') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z
      .object({
        taxNo: z.string().trim().regex(/^[\d-]{7,15}$/, 'NTN is 7 digits; CNIC 13').nullish(),
        address: z.string().trim().max(250).nullish(),
        province: Province.nullish(),
        stRegistered: z.boolean()
      })
      .parse(req.body);
    const digits = (b.taxNo ?? '').replace(/\D/g, '');
    if (digits && digits.length !== 7 && digits.length !== 13) throw rule('NTN is 7 digits; CNIC 13');
    if (b.stRegistered && !digits) throw rule('A sales-tax registered customer needs an NTN or CNIC');
    return app.mutate(req, 'fbr.party', async (c) => {
      const r = await maybeOne<{ code: string }>(
        c, 'update parties set tax_no = $2, address = $3, province = $4, st_registered = $5 where id = $1 returning code',
        [id, b.taxNo || null, b.address || null, b.province ?? null, b.stRegistered]);
      if (!r) throw notFound('Party');
      await audit(c, req.user!.id, 'fbr_details', 'party', r.code, b);
      return { id };
    });
  });
}
