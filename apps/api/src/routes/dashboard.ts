import type { FastifyInstance } from 'fastify';
import { requirePerm } from '../auth.js';
import { many, one } from '../db.js';

export async function dashboardRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePerm('dashboard.read') }, async (req) =>
    app.read(req, async (c) => {
      const today = app.today();
      const money = await one<{ cash: string; bank: string }>(
        c,
        `select coalesce(sum(balance) filter (where control = 'cash'),0) as cash,
                coalesce(sum(balance) filter (where control = 'bank'),0) as bank
           from account_balances where control in ('cash','bank')`
      );
      const recv = await one<{ receivable: string; advances: string; customers_owing: string }>(
        c,
        `select coalesce(sum(balance) filter (where balance > 0),0) as receivable,
                coalesce(-sum(balance) filter (where balance < 0),0) as advances,
                count(*) filter (where balance > 0) as customers_owing
           from party_receivables`
      );
      const overdue = await one<{ amount: string; count: string }>(
        c,
        `select coalesce(sum(outstanding),0) as amount, count(*) as count from og_status s join ogs o on o.id = s.og_id
          where o.status = 'approved' and s.payment = 'Overdue'`
      );
      const ageing = await many(
        c,
        `select bucket, coalesce(sum(outstanding),0) as amount, count(*) as count from (
           select s.outstanding,
                  case when $1::date - o.business_date <= 15 then '0-15'
                       when $1::date - o.business_date <= 30 then '16-30'
                       when $1::date - o.business_date <= 60 then '31-60'
                       else '60+' end as bucket
             from ogs o join og_status s on s.og_id = o.id
            where o.status = 'approved' and s.outstanding > 0 and s.dispatched_bags > 0) x
         group by bucket order by min(case bucket when '0-15' then 1 when '16-30' then 2 when '31-60' then 3 else 4 end)`,
        [today]
      );
      const stock = await one<{ bags: string }>(c, 'select coalesce(sum(bags),0) as bags from stock_on_hand');
      const unpurchased = await one<{ bags: string; ogs: string }>(
        c,
        `with oh as (select product_id, branch_id, bags from stock_on_hand),
              cm as (select product_id, branch_id, sum(bags) as bags from stock_committed group by product_id, branch_id)
         select coalesce(sum(greatest(cm.bags - coalesce(oh.bags,0), 0)),0) as bags,
                (select count(*) from ogs o join og_status s on s.og_id = o.id
                  where o.status = 'approved' and o.unpurchased_bags > 0 and s.fulfilment <> 'Dispatched') as ogs
           from cm left join oh on oh.product_id = cm.product_id and oh.branch_id = cm.branch_id`
      );
      const mtd = await one<{ bags: string; value: string }>(
        c,
        `select coalesce(sum((select sum(bags) from dispatch_lines dl where dl.dispatch_id = d.id)),0) as bags,
                coalesce(sum(d.goods_value + d.freight_value - d.discount_value),0) as value
           from dispatches d where date_trunc('month', d.business_date) = date_trunc('month', $1::date)`,
        [today]
      );
      const daily = await many(
        c,
        `select g::date as date, coalesce((select sum(-m.bags) from stock_movements m where m.kind = 'dispatch' and m.business_date = g::date),0) as bags
           from generate_series($1::date - 29, $1::date, interval '1 day') g order by g`,
        [today]
      );
      const pending = await one<{ ogs: string; journals: string; adjustments: string; reversals: string }>(
        c,
        `select (select count(*) from ogs where status = 'submitted') as ogs,
                (select count(*) from journal_entries where status = 'pending_approval') as journals,
                (select count(*) from stock_adjustments where status = 'pending') as adjustments,
                (select count(*) from reversal_requests where status = 'pending') as reversals`
      );
      const returned = await many(
        c,
        `select cr.return_no, cr.business_date, cr.reason, r.instrument_no, r.amount, p.name_en as party_name, p.id as party_id
           from cheque_returns cr join receipts r on r.id = cr.receipt_id join parties p on p.id = r.party_id
          where cr.business_date >= $1::date - 14 order by cr.business_date desc limit 10`,
        [today]
      );
      const inactive = await many(
        c,
        `select p.id, p.name_en, p.city, max(o.business_date) as last_order, $1::date - max(o.business_date) as days
           from parties p join ogs o on o.customer_id = p.id and o.status = 'approved'
          where p.kind = 'customer' and p.active
          group by p.id having $1::date - max(o.business_date) >= 45
          order by days desc limit 20`,
        [today]
      );
      const openDays = await many(
        c,
        `select distinct e.business_date from journal_entries e
          where e.status = 'posted' and e.business_date < $1
            and not exists (select 1 from business_days b where b.business_date = e.business_date and b.status = 'locked')
          order by e.business_date limit 10`,
        [today]
      );
      // Tonnage, as on EduSoft's dashboard: what was booked with customers and with companies, today and this month,
      // how much was sold before AKB bought it, and company orders still to be lifted.
      const booked = await one<{ today_tons: string; today_value: string; mtd_tons: string; mtd_value: string;
        unp_today_tons: string; unp_mtd_tons: string }>(
        c,
        `with og as (
           select o.business_date, o.unpurchased_bags, sum(l.bags * p.bag_kg) / 1000 as tons, sum(l.bags * l.rate) as value,
                  sum(l.bags * p.bag_kg) / nullif(sum(l.bags), 0) / 1000 as tons_per_bag
             from ogs o join og_lines l on l.og_id = o.id join products p on p.id = l.product_id
            where o.status = 'approved' and date_trunc('month', o.business_date) = date_trunc('month', $1::date)
            group by o.id)
         select coalesce(round(sum(tons) filter (where business_date = $1), 2), 0) as today_tons,
                coalesce(sum(value) filter (where business_date = $1), 0) as today_value,
                coalesce(round(sum(tons), 2), 0) as mtd_tons, coalesce(sum(value), 0) as mtd_value,
                coalesce(round(sum(unpurchased_bags * tons_per_bag) filter (where business_date = $1), 2), 0) as unp_today_tons,
                coalesce(round(sum(unpurchased_bags * tons_per_bag), 2), 0) as unp_mtd_tons
           from og`,
        [today]
      );
      const companyOrders = await many(
        c,
        `select p.id as product_id, p.name_en as product_name,
                round(sum(o.bags * p.bag_kg) filter (where o.order_date = $1) / 1000, 2) as today_tons,
                round(sum(o.bags * p.bag_kg) filter (where o.order_date > $1::date - 30) / 1000, 2) as d30_tons,
                round(sum((o.bags - st.received_bags) * p.bag_kg) filter (where o.order_date > $1::date - 30 and o.status = 'open') / 1000, 2) as d30_remaining_tons,
                round(sum(o.bags * p.bag_kg) filter (where o.order_date > $1::date - 365) / 1000, 2) as y1_tons
           from company_orders o join company_order_status st on st.company_order_id = o.id join products p on p.id = o.product_id
          where o.status <> 'cancelled' and o.order_date > $1::date - 365
          group by p.id, p.name_en order by p.name_en`,
        [today]
      );
      const oldOrders = await one<{ tons: string; orders: string }>(
        c,
        `select coalesce(round(sum((o.bags - st.received_bags) * p.bag_kg) / 1000, 2), 0) as tons, count(*) as orders
           from company_orders o join company_order_status st on st.company_order_id = o.id join products p on p.id = o.product_id
          where o.status = 'open' and o.order_date <= $1::date - 30 and st.received_bags < o.bags`,
        [today]
      );
      const bgWeek = await one<{ amount: string; count: string }>(
        c,
        `select coalesce(sum(amount), 0) as amount, count(*) as count from securities
          where status = 'active' and kind = 'bg' and expiry_date between $1 and $1::date + 7`,
        [today]
      );
      // Sales against the same stretch of the previous period (ZaraiPOS parity): today vs yesterday, this week vs last week
      // to the same weekday, this month vs last month to the same day, this July–June year vs last year to the same date.
      const periods = await many<{ period: string; cur_value: string; cur_bags: string; prev_value: string; prev_bags: string; cur_collected: string; prev_collected: string }>(
        c,
        `with p(period, cs, ce, ps, pe) as (values
            ('today', $1::date, $1::date, $1::date - 1, $1::date - 1),
            ('week',  date_trunc('week', $1::date)::date, $1::date, date_trunc('week', $1::date)::date - 7, $1::date - 7),
            ('month', date_trunc('month', $1::date)::date, $1::date, (date_trunc('month', $1::date) - interval '1 month')::date,
                      least(($1::date - interval '1 month')::date, (date_trunc('month', $1::date) - interval '1 day')::date)),
            ('year',  make_date(case when extract(month from $1::date) >= 7 then extract(year from $1::date)::int else extract(year from $1::date)::int - 1 end, 7, 1),
                      $1::date,
                      make_date(case when extract(month from $1::date) >= 7 then extract(year from $1::date)::int - 1 else extract(year from $1::date)::int - 2 end, 7, 1),
                      ($1::date - interval '1 year')::date)),
          s as (select d.business_date, d.goods_value + d.freight_value - d.discount_value as value,
                       (select sum(bags) from dispatch_lines dl where dl.dispatch_id = d.id) as bags from dispatches d
                 where d.business_date >= $1::date - 800),
          r as (select business_date, -amount as value, 0 as bags from og_adjustments where business_date >= $1::date - 800),
          x as (select * from s union all select * from r),
          col as (select business_date, amount from receipts where status = 'posted' and business_date >= $1::date - 800)
         select p.period,
                coalesce((select sum(value) from x where business_date between p.cs and p.ce), 0) as cur_value,
                coalesce((select sum(bags) from x where business_date between p.cs and p.ce), 0) as cur_bags,
                coalesce((select sum(value) from x where business_date between p.ps and p.pe), 0) as prev_value,
                coalesce((select sum(bags) from x where business_date between p.ps and p.pe), 0) as prev_bags,
                coalesce((select sum(amount) from col where business_date between p.cs and p.ce), 0) as cur_collected,
                coalesce((select sum(amount) from col where business_date between p.ps and p.pe), 0) as prev_collected
           from p`,
        [today]
      );
      const topProducts = await many(
        c,
        `select pr.id, pr.name_en, sum(dl.bags)::bigint as bags, sum(dl.bags * ol.rate) as value
           from dispatch_lines dl join dispatches d on d.id = dl.dispatch_id join og_lines ol on ol.id = dl.og_line_id join products pr on pr.id = dl.product_id
          where date_trunc('month', d.business_date) = date_trunc('month', $1::date)
          group by pr.id, pr.name_en order by bags desc limit 5`,
        [today]
      );
      // Low stock: fewer than 7 days of the last 30 days' average dispatches left across all stores.
      const lowStock = await many(
        c,
        `with sold as (select m.product_id, -sum(m.bags) / 30.0 as per_day from stock_movements m
                        where m.kind = 'dispatch' and m.business_date > $1::date - 30 group by m.product_id),
              oh as (select product_id, sum(bags) as bags from stock_on_hand group by product_id)
         select pr.id, pr.name_en, coalesce(oh.bags, 0)::bigint as on_hand, round(sold.per_day, 1) as per_day,
                round(coalesce(oh.bags, 0) / nullif(sold.per_day, 0), 1) as days_left
           from sold join products pr on pr.id = sold.product_id left join oh on oh.product_id = sold.product_id
          where sold.per_day > 0 and coalesce(oh.bags, 0) < sold.per_day * 7
          order by days_left nulls first limit 10`,
        [today]
      );
      const inHand = await one<{ count: string; amount: string; security_count: string; security_amount: string; transit: string; transit_count: string; fbr_unsent: string }>(
        c,
        `select (select count(*) from customer_cheques where kind = 'payment' and status in ('in_hand','deposited')) as count,
                (select coalesce(sum(amount),0) from customer_cheques where kind = 'payment' and status in ('in_hand','deposited')) as amount,
                (select count(*) from customer_cheques where kind = 'security' and status = 'in_hand') as security_count,
                (select coalesce(sum(amount),0) from customer_cheques where kind = 'security' and status = 'in_hand') as security_amount,
                (select coalesce(sum(amount),0) from cash_deposits where status = 'in_transit') as transit,
                (select count(*) from cash_deposits where status = 'in_transit') as transit_count,
                (select count(*) from sale_invoices si left join fbr_submissions f on f.sale_invoice_id = si.id
                  where f.id is null or f.status <> 'valid') as fbr_unsent`
      );
      return {
        asOf: today,
        periods: periods.map((p) => ({
          period: p.period, value: p.cur_value, bags: Number(p.cur_bags), prevValue: p.prev_value, prevBags: Number(p.prev_bags),
          collected: p.cur_collected, prevCollected: p.prev_collected
        })),
        topProducts,
        lowStock,
        chequesInHand: { count: Number(inHand.count), amount: inHand.amount, securityCount: Number(inHand.security_count), securityAmount: inHand.security_amount },
        cashInTransit: { count: Number(inHand.transit_count), amount: inHand.transit },
        fbr: { mode: app.deps.config.FBR_MODE, unsent: Number(inHand.fbr_unsent) },
        tonnage: {
          booked: { todayTons: booked.today_tons, todayValue: booked.today_value, mtdTons: booked.mtd_tons, mtdValue: booked.mtd_value },
          unpurchased: { todayTons: booked.unp_today_tons, mtdTons: booked.unp_mtd_tons },
          oldOrders: { tons: oldOrders.tons, orders: Number(oldOrders.orders) },
          bgDueWeek: { amount: bgWeek.amount, count: Number(bgWeek.count) },
          companyOrders
        },
        cash: money.cash,
        bank: money.bank,
        receivable: recv.receivable,
        advances: recv.advances,
        customersOwing: Number(recv.customers_owing),
        overdue: { amount: overdue.amount, count: Number(overdue.count) },
        ageing,
        stockBags: Number(stock.bags),
        unpurchased: { bags: Number(unpurchased.bags), ogs: Number(unpurchased.ogs) },
        salesMtd: { bags: Number(mtd.bags), value: mtd.value },
        daily: daily.map((d) => ({ date: d.date, bags: Number(d.bags) })),
        pendingApprovals: {
          ogs: Number(pending.ogs),
          journals: Number(pending.journals),
          adjustments: Number(pending.adjustments),
          reversals: Number(pending.reversals)
        },
        alerts: { returnedCheques: returned, inactiveCustomers: inactive, unlockedDays: openDays.map((d) => d.business_date) },
        // Margin and financing figures arrive with the finance and procurement modules.
        margin: null
      };
    })
  );
}
