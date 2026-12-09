// Products tab: everyone sees the products and can add a new one; the owner sets each product's base price
// (the floor price: the starting rate on a new OG, and below it an OG needs the owner's approval).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { can, requirePerm } from '../auth.js';
import { many, maybeOne, one } from '../db.js';
import { audit } from '../lib/audit.js';
import { notFound, rule } from '../lib/errors.js';
import { Amount, toPaisa } from '../lib/money.js';

const NewProduct = z.object({
  nameEn: z.string().trim().min(2, 'Enter the product name').max(200),
  nameUr: z.string().trim().max(200).nullish(),
  manufacturer: z.string().trim().min(2, 'Enter the company that makes it').max(100),
  nutrient: z.string().trim().max(30).nullish(),
  bagKg: z.number().positive().max(1000).default(50),
  /** Leave empty to have one made from the name. */
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,20}$/, 'Codes are 2 to 20 letters, numbers or dashes').nullish()
});

/** A short code from the name, e.g. "Sona Urea" -> SONA-UREA; a number is added if it is taken. */
function codeFrom(name: string) {
  const parts = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0]!.slice(0, 8)}-${parts.slice(1).join('').slice(0, 8)}` : (parts[0] ?? 'PRODUCT').slice(0, 12)) || 'PRODUCT';
}

export async function productRoutes(app: FastifyInstance) {
  // The product list for the Products tab, with stock on hand. The base price is shown to those who see money.
  app.get('/products/list', { preHandler: requirePerm('masters.read') }, async (req) => {
    const money = can(req.user, 'money.read');
    return app.read(req, async (c) => {
      const rows = await many<Record<string, unknown>>(
        c,
        `select p.*, coalesce(s.bags, 0)::int as bags_on_hand, round(coalesce(s.bags, 0) * p.bag_kg / 1000, 2) as tons_on_hand,
                (select full_name from users u join audit_log a on a.user_id = u.id
                  where a.entity = 'product' and a.entity_id = p.id::text and a.action = 'create' order by a.at limit 1) as added_by
           from products p left join (select product_id, sum(bags) as bags from stock_on_hand group by 1) s on s.product_id = p.id
          order by p.active desc, p.manufacturer, p.name_en`
      );
      return rows.map((r) => (money ? r : { ...r, floor_price: undefined }));
    });
  });

  app.post('/products/add', { preHandler: requirePerm('products.add') }, async (req) => {
    const b = NewProduct.parse(req.body);
    return app.mutate(req, 'products.add', async (c) => {
      const same = await maybeOne<{ code: string }>(
        c, 'select code from products where lower(name_en) = lower($1) and lower(manufacturer) = lower($2)', [b.nameEn, b.manufacturer]);
      if (same) throw rule(`${b.nameEn} by ${b.manufacturer} is already in the list (${same.code})`);
      let code = b.code || codeFrom(b.nameEn);
      if (b.code) {
        if (await maybeOne(c, 'select 1 from products where code = $1', [code])) throw rule(`The code ${code} is already used`);
      } else {
        const base = code;
        for (let i = 2; await maybeOne(c, 'select 1 from products where code = $1', [code]); i++) code = `${base}-${i}`;
      }
      const r = await one<{ id: number }>(
        c,
        `insert into products(code, name_en, name_ur, manufacturer, nutrient, bag_kg, floor_price, active)
         values ($1,$2,$3,$4,$5,$6,null,true) returning id`,
        [code, b.nameEn, b.nameUr || null, b.manufacturer, b.nutrient || null, b.bagKg]
      );
      await audit(c, req.user!.id, 'create', 'product', r.id, { ...b, code });
      return { id: r.id, code };
    });
  });

  // Owner: every product with its base price, and what it was bought and sold at, to set the price against.
  app.get('/products/prices', { preHandler: requirePerm('price.floor') }, async (req) =>
    app.read(req, (c) =>
      many(
        c,
        `select p.id, p.code, p.name_en, p.name_ur, p.manufacturer, p.bag_kg, p.active, p.floor_price,
                (select o.rate + o.bg_charge_per_bag from company_orders o where o.product_id = p.id and o.status <> 'cancelled'
                  order by o.order_date desc, o.id desc limit 1) as last_purchase_rate,
                (select round(sum(i.amount - i.gst - i.ait) / nullif(sum(i.bags), 0), 2) from live_company_invoices i
                   join company_orders o on o.id = i.company_order_id where o.product_id = p.id) as avg_purchase_cost,
                (select round(sum(dl.bags * ol.rate) / nullif(sum(dl.bags), 0), 2) from dispatch_lines dl
                   join dispatches d on d.id = dl.dispatch_id join og_lines ol on ol.id = dl.og_line_id
                  where dl.product_id = p.id and d.business_date > current_date - 30) as avg_sale_rate_30d,
                (select max(a.at) from audit_log a where a.entity = 'product' and a.entity_id = p.id::text and a.action = 'base_price') as price_changed_at,
                (select u.full_name from audit_log a join users u on u.id = a.user_id
                  where a.entity = 'product' and a.entity_id = p.id::text and a.action = 'base_price' order by a.at desc limit 1) as price_changed_by
           from products p
          order by p.active desc, p.floor_price is null desc, p.manufacturer, p.name_en`
      )
    )
  );

  app.put('/products/:id/base-price', { preHandler: requirePerm('price.floor') }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ basePrice: Amount.nullable() }).parse(req.body);
    return app.mutate(req, 'products.base-price', async (c) => {
      const p = await maybeOne<{ floor_price: string | null; name_en: string }>(c, 'select floor_price, name_en from products where id = $1 for update', [id]);
      if (!p) throw notFound('Product');
      if ((p.floor_price === null ? null : toPaisa(p.floor_price)) === (b.basePrice === null ? null : toPaisa(b.basePrice))) return { id, unchanged: true };
      await c.query('update products set floor_price = $2 where id = $1', [id, b.basePrice]);
      await audit(c, req.user!.id, 'base_price', 'product', id, { product: p.name_en, before: p.floor_price, after: b.basePrice });
      return { id, basePrice: b.basePrice };
    });
  });
}
