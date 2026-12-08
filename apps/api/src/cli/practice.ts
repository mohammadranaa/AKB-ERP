// Practice OGs for the trial system: made-up orders ready to be dispatched, so the logistics team can run
// OGs end to end (dispatch, gate pass, delivery to the party's warehouse) before the real BG data is in.
// Also adds company orders backed by the made-up BGs, invoiced and received, so the stock behind the OGs
// comes through the same path as in real life. Never for real company data: the callers check TRIAL_MODE
// or that the database holds demo data.
import type pg from 'pg';
import type { Db } from '../db.js';
import { ACC, accountId, postEntry } from '../services/posting.js';

type Client = pg.Client | pg.PoolClient;

interface PracticeOg {
  customer: string;
  from: string;              // location code
  rep: 'sales1' | 'sales2';
  delivery: 'pohnch' | 'x';
  terms?: 'credit' | 'cbd';
  lines: [string, number, string][]; // product code, bags, rate
  /** Below the floor price, so it waits for approval. */
  needsApproval?: boolean;
}

// Spread over every kind of place goods are collected from: AKB godowns, a company plant and a customer's
// warehouse (amanat); Pohnch (AKB delivers to the party) and X (the party collects); credit and cash.
const OGS: PracticeOg[] = [
  { customer: 'C001', from: 'PK', rep: 'sales1', delivery: 'pohnch', lines: [['SONA-U', 300, '4560'], ['FFC-DAP', 60, '12100']] },
  { customer: 'C002', from: 'SWL', rep: 'sales1', delivery: 'pohnch', lines: [['SONA-U', 200, '4580']] },
  { customer: 'C003', from: 'SWL', rep: 'sales1', delivery: 'x', lines: [['SARS-U', 150, '4500'], ['CAN', 40, '5050']] },
  { customer: 'C004', from: 'SWL', rep: 'sales1', delivery: 'pohnch', lines: [['ENG-U', 120, '4520']] },
  { customer: 'C005', from: 'BWP', rep: 'sales2', delivery: 'pohnch', lines: [['SONA-U', 400, '4570'], ['SARS-NP', 80, '9150']] },
  { customer: 'C006', from: 'BWP', rep: 'sales2', delivery: 'x', lines: [['ENG-U', 250, '4510']] },
  { customer: 'C007', from: 'MUL', rep: 'sales2', delivery: 'pohnch', lines: [['SONA-U', 180, '4590'], ['FFC-DAP', 40, '12150']] },
  { customer: 'C006', from: 'MUL', rep: 'sales2', delivery: 'pohnch', lines: [['SARS-U', 220, '4490']] },
  { customer: 'C001', from: 'FSD', rep: 'sales1', delivery: 'x', lines: [['SARS-U', 300, '4480'], ['ENG-U', 100, '4520']] },
  { customer: 'C005', from: 'CS001', rep: 'sales2', delivery: 'pohnch', lines: [['ENG-U', 600, '4460']] },
  { customer: 'C006', from: 'CS001', rep: 'sales2', delivery: 'x', lines: [['ENG-U', 400, '4470']] },
  { customer: 'C001', from: 'AM001', rep: 'sales1', delivery: 'x', lines: [['SONA-U', 150, '4550']] },
  { customer: 'C004', from: 'PK', rep: 'sales1', delivery: 'pohnch', terms: 'cbd', lines: [['BS-U', 100, '4400']] },
  { customer: 'C007', from: 'MUL', rep: 'sales2', delivery: 'pohnch', needsApproval: true, lines: [['SONA-U', 100, '4300']] },
  { customer: 'C002', from: 'PK', rep: 'sales1', delivery: 'x', needsApproval: true, lines: [['FFC-DAP', 50, '11500']] }
];

async function ids(c: Client, sql: string): Promise<Record<string, number>> {
  return Object.fromEntries((await c.query(sql)).rows.map((r: { k: string; id: number }) => [r.k, Number(r.id)]));
}

/** Add one round of practice data dated `date`. Returns the OG numbers made. */
export async function addPracticeData(c: Client, date: string): Promise<{ ogs: string[]; companyOrders: string[] }> {
  const db = c as unknown as Db;
  const users = await ids(c, 'select username as k, id from users');
  const products = await ids(c, 'select code as k, id from products');
  const branches = await ids(c, 'select code as k, id from branches');
  const parties = await ids(c, 'select code as k, id from parties');
  const by = users.procure ?? users.admin ?? users.owner;
  if (!by || !products['SONA-U'] || !parties.C001) throw new Error('Practice data needs the demo data (users, products and parties) to be loaded first');

  // ---- Company orders backed by the made-up BGs and security cheque: booked, invoiced (PV) and received.
  const securities = (await c.query(
    `select s.id, s.firm_id, s.supplier_id, s.dealer_code_id, s.credit_days, p.code as supplier_code
       from securities s join parties p on p.id = s.supplier_id
      where s.status = 'active' and s.dealer_code_id is not null order by s.id`
  )).rows as { id: number; firm_id: number; supplier_id: number; dealer_code_id: number; credit_days: number | null; supplier_code: string }[];
  const plan: Record<string, { product: string; at: string; bags: number; rate: string }> = {
    S002: { product: 'SONA-U', at: 'SWL', bags: 1200, rate: '4250.00' },   // FFC, on the HBL BG
    S001: { product: 'SARS-U', at: 'MUL', bags: 800, rate: '4230.00' },    // Fatima, on the Meezan BG (second agency)
    S003: { product: 'ENG-U', at: 'CS001', bags: 1000, rate: '4240.00' }   // Engro, on the security cheque, held at the plant
  };
  const companyOrders: string[] = [];
  const purchases = await accountId(db, ACC.purchases);
  const payables = await accountId(db, ACC.payables);
  let n = 0;
  const done = new Set<string>();
  for (const s of securities) {
    // One practice order per company, on the first active security given to it.
    const p = plan[s.supplier_code];
    if (!p || !branches[p.at] || done.has(s.supplier_code)) continue;
    done.add(s.supplier_code);
    n++;
    const credit = [0, 30, 45, 60, 90, 180].includes(s.credit_days ?? -1) ? s.credit_days! : 30;
    const o = (await c.query(
      `insert into company_orders(order_no, company_order_no, order_date, firm_id, dealer_code_id, supplier_id, product_id, location_id,
                                  bags, rate, bg_charge_per_bag, credit_days, note, created_by, security_id, payment_mode)
       values (next_doc_no('PO',$1), $2, $1, $3, $4, $5, $6, $7, $8, $9, '10.00', $10, 'Practice order (made-up data)', $11, $12, 'bg')
       returning id, order_no`,
      [date, `PR-${Date.now().toString().slice(-6)}${n}`, s.firm_id, s.dealer_code_id, s.supplier_id, products[p.product], branches[p.at],
        p.bags, p.rate, credit, by, s.id]
    )).rows[0] as { id: string; order_no: string };
    companyOrders.push(o.order_no);
    // The company invoices the whole order (PV)...
    const amount = (BigInt(p.bags) * (BigInt(p.rate.replace('.', '')) + 1000n));
    const amt = `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`;
    const due = new Date(`${date}T00:00:00Z`);
    due.setUTCDate(due.getUTCDate() + Math.max(credit - 1, 0));
    const inv = `PINV-${o.order_no.slice(-5)}`;
    const e = await postEntry(db, {
      firmId: s.firm_id, businessDate: date, narration: `Company invoice ${inv}: ${p.bags} bags ${p.product} on ${o.order_no} (practice)`,
      sourceType: 'company_invoice', sourceId: o.order_no, createdBy: by,
      lines: [
        { accountId: purchases, debit: amt, branchId: branches[p.at], memo: `${o.order_no} inv ${inv}` },
        { accountId: payables, credit: amt, partyId: s.supplier_id, memo: `${o.order_no} inv ${inv}` }
      ]
    });
    await c.query(
      `insert into company_invoices(company_order_id, invoice_no, invoice_date, bags, amount, due_date, journal_entry_id, created_by, truck_no, bilty_no)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'PRAC-100','B-PRAC')`,
      [o.id, inv, date, p.bags, amt, due.toISOString().slice(0, 10), e.id, by]
    );
    // ...and the bags arrive where the order is held.
    const gr = (await c.query(
      `insert into goods_receipts(gr_no, business_date, branch_id, supplier_id, company_order_ref, truck_no, note, created_by, company_order_id)
       values (next_doc_no('GR',$1),$1,$2,$3,$4,'PRAC-100','Practice receipt (made-up data)',$5,$6) returning id, gr_no`,
      [date, branches[p.at], s.supplier_id, o.order_no, users.dist ?? by, o.id]
    )).rows[0] as { id: string; gr_no: string };
    await c.query('insert into goods_receipt_lines(gr_id, product_id, bags_received) values ($1,$2,$3)', [gr.id, products[p.product], p.bags]);
    await c.query(
      `insert into stock_movements(business_date, kind, product_id, branch_id, bags, ref_type, ref_id, note, created_by)
       values ($1,'receipt',$2,$3,$4,'goods_receipt',$5,$6,$7)`,
      [date, products[p.product], branches[p.at], p.bags, gr.gr_no, o.order_no, users.dist ?? by]
    );
  }

  // ---- OGs ready to dispatch (and two waiting for approval).
  const made: string[] = [];
  for (const g of OGS) {
    const customer = parties[g.customer];
    const branch = branches[g.from];
    if (!customer || !branch) continue;
    // Only what is in stock, so every practice OG can be dispatched in full.
    let ok = true;
    for (const [code, bags] of g.lines) {
      const r = (await c.query(
        `select coalesce((select bags from stock_on_hand where product_id = $1 and branch_id = $2), 0)
              - coalesce((select sum(bags) from stock_committed where product_id = $1 and branch_id = $2), 0) as free`,
        [products[code], branch]
      )).rows[0];
      if (Number(r.free) < bags) ok = false;
    }
    if (!ok) continue;
    const cbd = g.terms === 'cbd';
    const rep = (await c.query('select rep_user_id, credit_days from parties where id = $1', [customer])).rows[0];
    const creditDays = cbd ? 0 : Number(rep.credit_days ?? 30);
    const og = (await c.query(
      `insert into ogs(business_date, customer_id, branch_id, terms, credit_days, freight_by, note, created_by, rep_user_id)
       values ($1,$2,$3,$4,$5,$6,'Practice OG (made-up data)',$7,$8) returning id`,
      [date, customer, branch, cbd ? 'cbd' : 'credit', creditDays, g.delivery === 'pohnch' ? 'akb' : 'customer', users[g.rep] ?? by, rep.rep_user_id]
    )).rows[0] as { id: string };
    let line = 1;
    for (const [code, bags, rate] of g.lines) {
      await c.query(
        'insert into og_lines(og_id, line_no, product_id, bags, rate, floor_price) values ($1,$2,$3,$4,$5,(select floor_price from products where id = $3))',
        [og.id, line++, products[code], bags, rate]
      );
    }
    const approved = !g.needsApproval;
    const no = (await c.query(
      `update ogs set og_no = next_doc_no('OG', $2), status = $3, submitted_at = now(),
              approval_reasons = $4, due_date = $5,
              decided_at = case when $3 = 'approved' then now() end,
              decision_comment = case when $3 = 'approved' then 'Practice OG: approved automatically' end
        where id = $1 returning og_no`,
      [og.id, date, approved ? 'approved' : 'submitted', approved ? [] : ['Below the floor price (practice OG)'],
        cbd ? null : new Date(Date.parse(`${date}T00:00:00Z`) + creditDays * 86_400_000).toISOString().slice(0, 10)]
    )).rows[0].og_no as string;
    await c.query("insert into audit_log(user_id, action, entity, entity_id, detail) values ($1,'practice','og',$2,$3)",
      [users[g.rep] ?? by, og.id, JSON.stringify({ ogNo: no, practice: true })]);
    made.push(no);
  }
  return { ogs: made, companyOrders };
}
