import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import { many, maybeOne } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound } from '../lib/errors.js';

const Rate = z
  .union([z.string(), z.number()])
  .transform((v) => (typeof v === 'number' ? String(v) : v.trim()))
  .refine((v) => /^\d{1,3}(\.\d{1,4})?$/.test(v) && Number(v) <= 100, 'A rate is a percent from 0 to 100, with at most 4 decimals');

/** Tax rates charged on sales (and the purchase taxes recorded from company invoices). */
export async function taxRoutes(app: FastifyInstance) {
  app.get('/tax-rates', { preHandler: requirePerm('tax.manage', 'og.create', 'ledger.read', 'reports.read') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select t.code, t.name, t.applies_to, t.rate_filer, t.rate_non_filer, t.account_code, a.name as account_name, t.active, t.note,
                u.full_name as updated_by_name, t.updated_at
           from tax_rates t left join accounts a on a.code = t.account_code left join users u on u.id = t.updated_by
          order by t.applies_to desc, t.code`
      )
    )
  );

  app.put('/tax-rates/:code', { preHandler: requirePerm('tax.manage') }, async (req) => {
    const { code } = z.object({ code: z.string().regex(/^[a-z_]{3,30}$/) }).parse(req.params);
    const b = z
      .object({ rateFiler: Rate, rateNonFiler: Rate, active: z.boolean(), note: z.string().trim().max(300).nullish() })
      .parse(req.body);
    return app.mutate(req, 'tax-rates.update', async (c) => {
      const before = await maybeOne(c, 'select * from tax_rates where code = $1 for update', [code]);
      if (!before) throw notFound('Tax');
      await c.query(
        'update tax_rates set rate_filer=$2, rate_non_filer=$3, active=$4, note=$5, updated_by=$6, updated_at=now() where code=$1',
        [code, b.rateFiler, b.rateNonFiler, b.active, b.note ?? null, req.user!.id]
      );
      await audit(c, req.user!.id, 'update', 'tax_rate', code, { before, after: b });
      return { code };
    });
  });
}
