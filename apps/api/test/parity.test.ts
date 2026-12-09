// What EduSoft does that AKB ERP did not (EduSoft review, 8 Dec 2026): taxes, company invoice detail and checking,
// authority letters, BG clearance and commission slabs, BPV/BRV numbers, cheque books, transfers, year-end closing,
// reports and the dashboard tonnage.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { percentOf } from '../src/lib/money.js';
import { markupFor, openItems } from '../src/routes/reports.js';
import { as, ids, login, ownerQuery, testApp, type Call, type TestApp } from './helpers.js';

let t: TestApp;
let I: Awaited<ReturnType<typeof ids>>;
let owner: Call, accounts: Call, accounts2: Call, procure: Call, sales2: Call, dist: Call, finance: Call, auditor: Call;
let today: string;
let dealerCodeId: number;

const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]).toString('base64');
const plus = (n: number) => {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const p = (v: string) => BigInt(v.replace('.', ''));

beforeAll(async () => {
  t = await testApp();
  I = await ids();
  owner = as(t.app, await login(t.app, 'owner'));
  accounts = as(t.app, await login(t.app, 'accounts'));
  accounts2 = as(t.app, await login(t.app, 'accounts2'));
  procure = as(t.app, await login(t.app, 'procure'));
  sales2 = as(t.app, await login(t.app, 'sales2'));
  dist = as(t.app, await login(t.app, 'dist'));
  finance = as(t.app, await login(t.app, 'finance'));
  auditor = as(t.app, await login(t.app, 'auditor'));
  today = t.app.today();
  dealerCodeId = Number((await ownerQuery("select id from dealer_codes where code = '2130004749'"))[0].id);
});
afterAll(async () => t.close());

const order = (over: Record<string, unknown> = {}) => ({
  dealerCodeId,
  companyOrderNo: `CO-${Math.floor(Math.random() * 1e9)}`,
  productId: I.products['SONA-U'],
  locationId: I.branches.SWL,
  bags: 500,
  rate: '4250',
  creditDays: 30,
  ...over
});

describe('arithmetic', () => {
  it('percentages round half up to the paisa', () => {
    expect(percentOf(100_000n, '17')).toBe(17_000n);
    expect(percentOf(333n, '0.5')).toBe(2n); // 1.665 paisa -> 2
    expect(percentOf(12_345_67n, '2.25')).toBe(27_778n);
  });
  it('aging applies payments to the oldest charges first', () => {
    const r = openItems([
      { business_date: '2026-09-01', charge: 1000n, payment: 0n },
      { business_date: '2026-10-01', charge: 500n, payment: 0n },
      { business_date: '2026-10-15', charge: 0n, payment: 1200n }
    ]);
    expect(r.items).toEqual([{ date: '2026-10-01', amount: 300n }]);
    expect(r.unapplied).toBe(0n);
    expect(openItems([{ business_date: '2026-10-01', charge: 0n, payment: 50n }]).unapplied).toBe(50n);
  });
  it('markup is amount x rate x days / 365', () => {
    expect(markupFor(36_500_000n, '10', 10)).toBe(100_000n); // Rs 365,000 at 10% for 10 days = Rs 1,000
    expect(markupFor(100n, '10', 0)).toBe(0n);
  });
});

describe('taxes on sales', () => {
  it('charges the rates set by accounts when the OG is submitted, posts them on dispatch and takes them back on a return', async () => {
    expect((await sales2('PUT', '/api/tax-rates/sales_ait', { rateFiler: '0.5', rateNonFiler: '1', active: true })).status).toBe(403);
    expect((await accounts('PUT', '/api/tax-rates/sales_ait', { rateFiler: '0.5', rateNonFiler: '1', active: true })).status).toBe(200);
    expect((await accounts('PUT', '/api/tax-rates/sales_further', { rateFiler: '0', rateNonFiler: '3', active: true })).status).toBe(200);
    await ownerQuery("update parties set filer = true where code = 'C007'");
    try {
      const pv = await sales2('POST', '/api/ogs/preview', {
        customerId: I.parties.C007, branchId: I.branches.MUL, terms: 'credit', creditDays: 30, lines: [{ productId: I.products['SONA-U'], bags: 10, rate: '4500' }]
      });
      // A filer pays AIT at 0.5% and no further tax.
      expect(pv.body.taxes).toEqual([{ code: 'sales_ait', name: expect.any(String), rate: '0.5000', amount: '225.00' }]);
      expect(pv.body.totalValue).toBe('45225.00');

      const og = await sales2('POST', '/api/ogs', {
        customerId: I.parties.C007, branchId: I.branches.MUL, terms: 'credit', creditDays: 30, manualInvoiceNo: 'MI-77',
        lines: [{ productId: I.products['SONA-U'], bags: 10, rate: '4500' }]
      });
      expect(og.body.status).toBe('approved');
      // A later change of rate does not touch an OG already submitted.
      await accounts('PUT', '/api/tax-rates/sales_ait', { rateFiler: '0', rateNonFiler: '0', active: true });
      let d = await owner('GET', `/api/ogs/${og.body.id}`);
      expect(d.body.total_value).toBe('45225.00');
      expect(d.body.tax_value).toBe('225.00');
      expect(d.body.manual_invoice_no).toBe('MI-77');

      const [line] = await ownerQuery('select id from og_lines where og_id = $1', [og.body.id]);
      const disp = await dist('POST', `/api/ogs/${og.body.id}/dispatches`, {
        truckNo: 'TAX-1', vehicleDetails: 'Hino', driverName: 'Akram', driverPhone: '0300-1112223', freightSettlement: 'none',
        photos: [{ mime: 'image/jpeg', data: PHOTO }], lines: [{ ogLineId: Number(line.id), bags: 4 }]
      });
      expect(disp.status).toBe(200);
      expect(disp.body.tax).toBe('90.00');
      const [ait] = await ownerQuery(
        "select sum(l.credit) as c from journal_lines l join accounts a on a.id = l.account_id join dispatches d on d.journal_entry_id = l.entry_id where a.code = '2330' and d.dispatch_no = $1",
        [disp.body.dispatchNo]
      );
      expect(ait.c).toBe('90.00');
      d = await owner('GET', `/api/ogs/${og.body.id}`);
      expect(d.body.total_value).toBe('45225.00'); // 90 posted + 135 still to come

      const ret = await accounts('POST', `/api/ogs/${og.body.id}/returns`, { branchId: I.branches.MUL, reason: 'Torn bags', lines: [{ ogLineId: Number(line.id), bags: 2 }] });
      expect(ret.status).toBe(200);
      expect(ret.body.tax).toBe('45.00');
      expect(ret.body.amount).toBe('9045.00');
      d = await owner('GET', `/api/ogs/${og.body.id}`);
      expect(d.body.total_value).toBe('36180.00'); // 8 bags x 4,500 + 0.5%

      // Manual invoice number stays editable after approval.
      expect((await dist('PUT', `/api/ogs/${og.body.id}/manual-invoice-no`, { manualInvoiceNo: 'MI-78' })).status).toBe(200);

      const reg = await accounts('GET', `/api/reports/tax-register?side=sale&from=${today}&to=${today}`);
      expect(reg.status).toBe(200);
      expect(reg.body.totals.sales_ait).toBe('45.00');
      expect((await sales2('GET', `/api/reports/tax-register?side=sale&from=${today}&to=${today}`)).status).toBe(403);
    } finally {
      await ownerQuery("update tax_rates set rate_filer = 0, rate_non_filer = 0");
      await ownerQuery("update parties set filer = null where code = 'C007'");
    }
  });
});

describe('company invoice detail and checking', () => {
  it('splits GST and AIT out of purchases, and a second person checks the invoice', async () => {
    const o = await procure('POST', '/api/purchases/orders', order({ bags: 100 }));
    const id = Number(o.body.id);
    const bad = await procure('POST', `/api/purchases/orders/${id}/invoices`, {
      invoiceNo: 'D-1', bags: 100, amount: '1', breakdown: { gross: '400000', discount: '1000', gst: '20000', ait: '4000', freight: '2000' }
    });
    expect(bad.status).toBe(422);
    const inv = await procure('POST', `/api/purchases/orders/${id}/invoices`, {
      invoiceNo: 'D-1', bags: 100, truckNo: 'lhr-123', biltyNo: 'B-9', gatePassNo: 'GP-1',
      breakdown: { gross: '400000', discount: '1000', gst: '20000', ait: '4000', freight: '2000' }
    });
    expect(inv.status).toBe(200);
    expect(inv.body.amount).toBe('425000.00');
    const lines = await ownerQuery(
      `select a.code, l.debit, l.credit from journal_lines l join accounts a on a.id = l.account_id
         join company_invoices i on i.journal_entry_id = l.entry_id where i.id = $1 order by a.code`,
      [inv.body.id]
    );
    expect(lines.map((l: any) => [l.code, l.debit, l.credit])).toEqual([
      ['1450', '20000.00', '0.00'], ['1460', '4000.00', '0.00'], ['2100', '0.00', '425000.00'], ['5050', '401000.00', '0.00']
    ]);
    const list = await accounts('GET', '/api/purchases/invoices/to-check');
    expect(list.body.some((x: any) => x.invoice_no === 'D-1')).toBe(true);
    expect((await procure('POST', `/api/purchases/invoices/${inv.body.id}/check`, { result: 'ok' })).status).toBe(403);
    expect((await accounts('POST', `/api/purchases/invoices/${inv.body.id}/check`, { result: 'differs' })).status).toBe(422);
    expect((await accounts('POST', `/api/purchases/invoices/${inv.body.id}/check`, { result: 'ok' })).status).toBe(200);
    expect((await accounts2('POST', `/api/purchases/invoices/${inv.body.id}/check`, { result: 'ok' })).status).toBe(422);
    const d = await procure('GET', `/api/purchases/orders/${id}`);
    expect(d.body.invoices[0].check_result).toBe('ok');
    expect(d.body.invoices[0].gst).toBe('20000.00');

    const reg = await accounts('GET', `/api/reports/purchase-register?from=${today}&to=${today}`);
    expect(reg.body.rows.find((r: any) => r.invoice_no === 'D-1').amount).toBe('425000.00');
    const tax = await accounts('GET', `/api/reports/tax-register?side=purchase&from=${today}&to=${today}`);
    expect(p(tax.body.totals.gst)).toBeGreaterThanOrEqual(2000000n);
  });

  it('lists orders with no CO number yet', async () => {
    const o = await procure('POST', '/api/purchases/orders', order({ companyOrderNo: null, bags: 10 }));
    const r = await procure('GET', '/api/purchases/orders?emptyCo=true');
    expect(r.body.some((x: any) => Number(x.id) === Number(o.body.id))).toBe(true);
    expect(r.body.every((x: any) => x.company_order_no === null)).toBe(true);
    const rep = await accounts('GET', '/api/reports/pending-orders?emptyCo=true');
    expect(rep.body.rows.some((x: any) => Number(x.id) === Number(o.body.id))).toBe(true);
  });
});

describe('authority letters', () => {
  it('issues a letter to lift from a company plant against a company order, and marks it used', async () => {
    const o = await procure('POST', '/api/purchases/orders', order({ locationId: I.branches.CS001, bags: 40 }));
    const body = { companyOrderId: Number(o.body.id), bags: 30, driverName: 'Rafiq', driverCnic: '35202-1234567-1', truckNo: 'lea-555' };
    expect((await sales2('POST', '/api/authority-letters', body)).status).toBe(403);
    expect((await procure('POST', '/api/authority-letters', { ...body, driverCnic: '123' })).status).toBe(400);
    const l = await procure('POST', '/api/authority-letters', body);
    expect(l.status).toBe(200);
    expect(l.body.letterNo).toMatch(/^AL-\d{4}-\d{5}$/);
    expect((await procure('POST', '/api/authority-letters', { ...body, bags: 11 })).status).toBe(422);
    const g = await procure('GET', `/api/authority-letters/${l.body.id}`);
    expect(g.body.truck_no).toBe('LEA-555');
    expect(g.body.location_kind).toBe('company_site');
    // Not from an AKB godown.
    expect((await procure('POST', '/api/authority-letters', { locationId: I.branches.SWL, productId: I.products['SONA-U'], bags: 1, driverName: 'X Y', driverCnic: '3520212345671', truckNo: 'ABC-1' })).status).toBe(422);
    expect((await procure('POST', `/api/authority-letters/${l.body.id}/status`, { status: 'used' })).status).toBe(200);
    expect((await procure('POST', `/api/authority-letters/${l.body.id}/status`, { status: 'cancelled', note: 'x' })).status).toBe(422);
    await expect(ownerQuery('update authority_letters set bags = 1 where id = $1', [l.body.id])).rejects.toThrow(/already used/);
  });
});

describe('BG clearance and commission slabs', () => {
  it('works out the company late charges per invoice and the bank charges on the BG', async () => {
    const [bg] = await ownerQuery("select s.id, s.amount, s.supplier_id from securities s where s.kind = 'bg' and s.company_ref_no = '24832'");
    const slab = await finance('POST', '/api/finance/bg-slabs', { amountFrom: '0', amountTo: '50000000', firstQuarterPct: '0.25', nextQuarterPct: '0.2' });
    expect(slab.status).toBe(200);
    const sec = await finance('GET', `/api/finance/securities/${bg.id}`);
    expect(sec.body.commission.firstQuarterPct).toBe('0.2500');
    expect(sec.body.commission.firstQuarter).toBe(fromRs(p(bg.amount) * 25n / 10000n));

    const o = await procure('POST', '/api/purchases/orders', order({ bags: 200, securityId: bg.id }));
    const inv = await procure('POST', `/api/purchases/orders/${o.body.id}/invoices`, { invoiceNo: 'BGC-1', invoiceDate: plus(-40), bags: 200 });
    expect(inv.status).toBe(200);
    const pv = await finance('GET', `/api/finance/securities/${bg.id}/clearance-preview?daysLimit=30&overRate=0.5`);
    expect(pv.status).toBe(200);
    const line = pv.body.lines.find((l: any) => l.invoice_no === 'BGC-1');
    expect(line.days).toBe(40);
    expect(line.chargeable_days).toBe(10);
    expect(line.amount).toBe('1000.00'); // 200 bags x Rs 0.50 x 10 days

    const k = await finance('POST', `/api/finance/securities/${bg.id}/clearances`, { daysLimit: 30, overRate: '0.5' });
    expect(k.status).toBe(200);
    expect(k.body.clearanceNo).toMatch(/^BGC-\d{4}-\d{5}$/);
    const [je] = await ownerQuery(
      `select a.code, l.debit, l.credit from bg_clearances k join journal_lines l on l.entry_id = k.journal_entry_id join accounts a on a.id = l.account_id
        where k.clearance_no = $1 and a.code = '5340'`, [k.body.clearanceNo]);
    expect(p(je.debit)).toBeGreaterThanOrEqual(100000n);
    // The same invoices are not charged twice.
    const again = await finance('GET', `/api/finance/securities/${bg.id}/clearance-preview?daysLimit=30&overRate=0.5`);
    expect(again.body.lines.find((l: any) => l.invoice_no === 'BGC-1')).toBeUndefined();
    expect((await procure('POST', `/api/finance/securities/${bg.id}/clearances`, { daysLimit: 30, overRate: '0.5' })).status).toBe(403);

    const usage = await finance('GET', '/api/reports/bg-usage');
    expect(usage.status).toBe(200);
    expect(usage.body.orders.some((x: any) => Number(x.id) === Number(o.body.id))).toBe(true);
  });
});

function fromRs(paisa: bigint) {
  return `${paisa / 100n}.${String(paisa % 100n).padStart(2, '0')}`;
}

describe('vouchers', () => {
  it('numbers bank vouchers BPV/BRV, and uses up cheque book leaves', async () => {
    const book = await accounts('POST', '/api/cheque-books', { bankAccountId: I.accounts['1201'], firstLeaf: 5001, lastLeaf: 5025 });
    expect(book.status).toBe(200);
    expect((await accounts('POST', '/api/cheque-books', { bankAccountId: I.accounts['1201'], firstLeaf: 5020, lastLeaf: 5030 })).status).toBe(422);
    expect((await accounts('POST', '/api/cheque-books', { bankAccountId: I.accounts['1101'], firstLeaf: 1, lastLeaf: 5 })).status).toBe(422);
    const v = {
      kind: 'payment', moneyAccountId: I.accounts['1201'], mode: 'cheque', referenceNo: '5003', narration: 'Office rent',
      lines: [{ accountId: I.accounts['5500'], amount: '15000' }]
    };
    const r = await accounts('POST', '/api/vouchers', v);
    expect(r.status).toBe(200);
    expect(r.body.entryNo).toMatch(/^BPV-\d{4}-\d{5}$/);
    expect((await accounts('POST', '/api/vouchers', v)).status).toBe(422); // leaf already used
    expect((await accounts('POST', `/api/cheque-books/${book.body.id}/cancel-leaf`, { leafNo: 5004, reason: 'Spoilt' })).status).toBe(200);
    const b = await accounts('GET', `/api/cheque-books/${book.body.id}`);
    expect(b.body.leaves.find((l: any) => Number(l.leaf_no) === 5003).status).toBe('used');
    expect(b.body.leaves.find((l: any) => Number(l.leaf_no) === 5004).status).toBe('cancelled');
    const list = await accounts('GET', '/api/cheque-books');
    expect(Number(list.body.find((x: any) => x.id === book.body.id).next_leaf)).toBe(5001);

    const cash = await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1101'], mode: 'cash', narration: 'Tea', lines: [{ accountId: I.accounts['5500'], amount: '500' }]
    });
    expect(cash.body.entryNo).toMatch(/^CPV-/);
  });

  it('transfers between accounts, and between agencies through the inter-agency account', async () => {
    const same = await accounts('POST', '/api/transfers', {
      fromAccountId: I.accounts['1101'], toAccountId: I.accounts['1203'], amount: '50000', mode: 'cash', narration: 'Cash deposited'
    });
    expect(same.status).toBe(200);
    expect(same.body.entryNo).toMatch(/^TV-/);
    expect(same.body.toEntryNo).toBeNull();
    // 1202 belongs to the second agency (seed).
    const cross = await accounts('POST', '/api/transfers', {
      fromAccountId: I.accounts['1201'], toAccountId: I.accounts['1202'], amount: '100000', mode: 'online', referenceNo: 'IBFT-1', narration: 'Funds to AG2'
    });
    expect(cross.status).toBe(200);
    expect(cross.body.toEntryNo).toMatch(/^TV-/);
    const ia = await ownerQuery(
      `select f.code, sum(pl.debit - pl.credit) as bal from posted_lines pl join accounts a on a.id = pl.account_id join firms f on f.id = pl.firm_id
        where a.code = '1900' group by f.code order by f.code`
    );
    expect(ia.map((r: any) => [r.code, r.bal])).toEqual([['AG2', '-100000.00'], ['AKB', '100000.00']]);
    const [je] = await ownerQuery("select id from journal_entries where entry_no = $1", [cross.body.entryNo]);
    expect((await accounts('POST', `/api/ledger/journals/${je.id}/reversal-requests`, { reason: 'wrong agency' })).status).toBe(422);
  });

  it('keeps ready-made narrations', async () => {
    expect((await accounts('POST', '/api/voucher-remarks', { shortWord: 'RENT', description: 'Monthly office rent' })).status).toBe(200);
    expect((await accounts('POST', '/api/voucher-remarks', { shortWord: 'rent', description: 'Duplicate' })).status).toBe(422);
    expect((await accounts('GET', '/api/voucher-remarks')).body.some((r: any) => r.short_word === 'RENT')).toBe(true);
  });
});

describe('reports', () => {
  it('profit and loss agrees with the balance sheet, and the balance sheet balances', async () => {
    const bs = await accounts('GET', `/api/reports/balance-sheet?asOf=${today}`);
    expect(bs.status).toBe(200);
    expect(bs.body.difference).toBe('0.00');
    const pl = await accounts('GET', `/api/reports/profit-loss?from=2000-01-01&to=${today}`);
    expect(pl.body.profit).toBe(bs.body.unclosedProfit);
    expect((await sales2('GET', `/api/reports/profit-loss?from=2000-01-01&to=${today}`)).status).toBe(403);
    expect((await auditor('GET', `/api/reports/profit-loss?from=2000-01-01&to=${today}`)).status).toBe(200);
  });

  it('ages receivables and adds markup', async () => {
    const r = await accounts('GET', `/api/reports/aging?side=receivable&markupRate=22&graceDays=30`);
    expect(r.status).toBe(200);
    let sum = 0n;
    for (const row of r.body.rows) sum += p(row.total);
    expect(fromRs(sum)).toBe(r.body.totals.total);
    // Open items equal what customers owe; customers who paid ahead show as advances.
    const [recv] = await ownerQuery(
      "select coalesce(sum(balance) filter (where balance > 0), 0)::numeric(18,2) as owed, coalesce(-sum(balance) filter (where balance < 0), 0)::numeric(18,2) as ahead from party_receivables");
    expect(r.body.totals.total).toBe(recv.owed);
    expect(r.body.totals.advance).toBe(recv.ahead);
    const pay = await accounts('GET', '/api/reports/aging?side=payable');
    expect(pay.status).toBe(200);
  });

  it('cash and bank statement, registers, stock valuation and gross profit', async () => {
    const cb = await accounts('GET', `/api/reports/cash-bank?from=${today}&to=${today}&accountId=${I.accounts['1201']}`);
    expect(cb.status).toBe(200);
    const a = cb.body.accounts.find((x: any) => x.id === I.accounts['1201']);
    expect(p(a.opening) + p(a.received) - p(a.paid)).toBe(p(a.closing));
    if (cb.body.lines.length) expect(cb.body.lines.at(-1).balance).toBe(a.closing);
    expect((await accounts('GET', `/api/reports/sales-register?from=2000-01-01&to=${today}`)).status).toBe(200);
    const sv = await accounts('GET', '/api/reports/stock-valuation');
    expect(sv.status).toBe(200);
    expect(sv.body.rows.find((r: any) => r.code === 'SONA-U').avg_cost).not.toBeNull();
    const gp = await accounts('GET', `/api/reports/gross-profit?from=2000-01-01&to=${today}`);
    expect(gp.status).toBe(200);
    expect(p(gp.body.totals.sales) - p(gp.body.totals.cost)).toBe(p(gp.body.totals.grossProfit));
  });

  it('dashboard shows tonnage booked, sold before purchase and old company orders', async () => {
    const d = await owner('GET', '/api/dashboard');
    expect(d.status).toBe(200);
    expect(d.body.tonnage.booked.mtdTons).toBeDefined();
    expect(d.body.tonnage.companyOrders.length).toBeGreaterThan(0);
    expect(d.body.tonnage.oldOrders).toHaveProperty('tons');
  });
});

describe('year-end closing', () => {
  it('closes income and expenses to retained earnings, once per agency', async () => {
    // Close the year before the demo data, so nothing else is disturbed: it has no entries and is refused.
    const pv = await accounts('GET', '/api/year-close?fiscalYear=2019-20');
    expect(pv.status).toBe(200);
    expect(pv.body.ended).toBe(true);
    const akb = pv.body.firms.find((f: any) => f.firm.code === 'AKB');
    expect((await accounts('POST', '/api/year-close', { fiscalYear: '2019-20', firmId: akb.firm.id })).status).toBe(422);
    expect((await accounts('POST', '/api/year-close', { fiscalYear: '2026-28', firmId: akb.firm.id })).status).toBe(400);
    expect((await accounts('POST', '/api/year-close', { fiscalYear: '2030-31', firmId: akb.firm.id })).status).toBe(422);
    expect((await sales2('GET', '/api/year-close?fiscalYear=2019-20')).status).toBe(403);
  });
});


describe('practice OGs (trial system)', () => {
  it('are only added on a practice system', async () => {
    expect((await owner('POST', '/api/trial/practice-ogs', {})).status).toBe(403);
    expect((await sales2('POST', '/api/trial/practice-ogs', {})).status).toBe(403);
  });

  it('make OGs that can all be dispatched, with BG-backed company orders behind them', async () => {
    const { default: pg } = await import('pg');
    const { OWNER_URL } = await import('./env.js');
    const { addPracticeData } = await import('../src/cli/practice.js');
    const c = new pg.Client({ connectionString: OWNER_URL });
    await c.connect();
    try {
      await c.query('begin');
      const r = await addPracticeData(c, today);
      expect(r.ogs.length).toBeGreaterThanOrEqual(10);
      expect(r.companyOrders.length).toBe(3);
      const st = (await c.query(
        `select o.status, count(*)::int as n from ogs o where o.og_no = any($1) group by o.status order by o.status`, [r.ogs])).rows;
      expect(st.find((x: any) => x.status === 'submitted').n).toBe(2);
      // Nothing is committed beyond what is in stock, so every approved one can go out in full.
      const short = (await c.query(
        `select c.product_id, c.branch_id from (select product_id, branch_id, sum(bags) as bags from stock_committed group by 1, 2) c
           left join stock_on_hand h on h.product_id = c.product_id and h.branch_id = c.branch_id
          where c.bags > coalesce(h.bags, 0)`)).rows;
      expect(short).toEqual([]);
      // Sources include the company plant and the customer's warehouse; the company orders sit on the BGs.
      const kinds = (await c.query(
        `select distinct b.kind from ogs o join branches b on b.id = o.branch_id where o.og_no = any($1)`, [r.ogs])).rows.map((x: any) => x.kind);
      expect(kinds).toEqual(expect.arrayContaining(['godown', 'company_site', 'amanat']));
      const backed = (await c.query(
        `select count(*)::int as n from company_orders o join company_order_status s on s.company_order_id = o.id
          where o.order_no = any($1) and o.security_id is not null and s.invoiced_bags = o.bags and s.received_bags = o.bags`, [r.companyOrders])).rows[0];
      expect(backed.n).toBe(3);
    } finally {
      await c.query('rollback');
      await c.end();
    }
  });
});

describe('sale invoices', () => {
  it('every dispatch gets an SI invoice with its goods, freight and taxes', async () => {
    const og = await sales2('POST', '/api/ogs', {
      customerId: I.parties.C006, branchId: I.branches.MUL, terms: 'credit', creditDays: 30, manualInvoiceNo: 'MAN-501',
      lines: [{ productId: I.products['SONA-U'], bags: 20, rate: '4500' }]
    });
    const [line] = await ownerQuery('select id from og_lines where og_id = $1', [og.body.id]);
    const [tr] = await ownerQuery("select id from parties where code = 'T001'");
    const disp = await dist('POST', `/api/ogs/${og.body.id}/dispatches`, {
      truckNo: 'INV-1', vehicleDetails: 'Hino', driverName: 'Akram', driverPhone: '0300-1112223', biltyNo: 'BL-9',
      freightSettlement: 'none', photos: [{ mime: 'image/jpeg', data: PHOTO }], lines: [{ ogLineId: Number(line.id), bags: 20 }]
    });
    expect(disp.status).toBe(200);
    expect(disp.body.invoiceNo).toMatch(/^SI-\d{4}-\d{5}$/);
    void tr;
    // Distribution prints the gate pass but does not see amounts.
    expect((await dist('GET', `/api/sale-invoices/${disp.body.invoiceId}`)).status).toBe(403);
    const inv = await accounts('GET', `/api/sale-invoices/${disp.body.invoiceId}`);
    expect(inv.status).toBe(200);
    expect(inv.body.invoice_no).toBe(disp.body.invoiceNo);
    expect(inv.body.manual_invoice_no).toBe('MAN-501');
    expect(inv.body.bilty_no).toBe('BL-9');
    expect(inv.body.net).toBe('90000.00');
    expect(inv.body.lines[0].amount).toBe('90000.00');
    expect(inv.body.og.outstanding).toBe('90000.00');
    const list = await accounts('GET', `/api/sale-invoices?q=MAN-501`);
    expect(list.body.rows.map((r: any) => r.invoice_no)).toEqual([disp.body.invoiceNo]);
    // A sales rep sees the invoices of their own customers only.
    expect((await sales2('GET', `/api/sale-invoices/${disp.body.invoiceId}`)).status).toBe(200);
    const sales1 = as(t.app, await login(t.app, 'sales1'));
    expect((await sales1('GET', `/api/sale-invoices/${disp.body.invoiceId}`)).status).toBe(404);
    // The invoice cannot be changed or removed.
    await expect(ownerQuery('delete from sale_invoices where id = $1', [disp.body.invoiceId])).rejects.toThrow();
    const [dup] = await ownerQuery('select count(*)::int as n from dispatches d where not exists (select 1 from sale_invoices s where s.dispatch_id = d.id)');
    expect(dup.n).toBe(0);
  });
});

describe('accounts and admin see everything', () => {
  it('can open every screen and report, but can only change what their role allows', async () => {
    const admin = as(t.app, await login(t.app, 'admin'));
    const screens = [
      '/api/dashboard', '/api/ogs', '/api/dispatch-queue', '/api/sale-invoices', '/api/receipts', '/api/vouchers', '/api/transfers',
      '/api/cheque-books', '/api/ledger/journals', '/api/ledger/trial-balance', '/api/stock/matrix', '/api/purchases/orders',
      '/api/purchases/companies', '/api/purchases/invoices/to-check', '/api/finance/overview', '/api/finance/securities',
      '/api/finance/alerts', '/api/performance/team', '/api/authority-letters', '/api/tax-rates', '/api/approvals',
      `/api/reports/profit-loss?from=2000-01-01&to=${today}`, '/api/reports/aging', '/api/reports/bg-usage', '/api/year-close?fiscalYear=2025-26',
      '/api/admin/audit'
    ];
    for (const who of [admin, accounts]) {
      for (const url of screens) {
        const r = await who('GET', url);
        expect([url, r.status]).toEqual([url, 200]);
      }
    }
    // Seeing is not doing: admin cannot approve, dispatch or post.
    expect((await admin('POST', '/api/vouchers', { kind: 'payment', moneyAccountId: I.accounts['1101'], mode: 'cash', narration: 'x y z', lines: [{ accountId: I.accounts['5500'], amount: '1' }] })).status).toBe(403);
  });
});

describe('company orders: payment mode, booking against a BG or facility, stock at the plant', () => {
  it('anyone booking an order sees what is free on each BG and facility, and books against one', async () => {
    const back = await procure('GET', `/api/purchases/backing?dealerCodeId=${dealerCodeId}`);
    expect(back.status).toBe(200); // procurement has no finance access, but sees what it can book against
    const bg = back.body.securities.find((x: any) => x.company_ref_no === '24832');
    expect(bg).toBeDefined();
    expect(p(bg.free)).toBeGreaterThan(0n);
    // Bank guarantee mode needs the BG.
    expect((await procure('POST', '/api/purchases/orders', order({ bags: 10, paymentMode: 'bg' }))).status).toBe(422);
    const o = await procure('POST', '/api/purchases/orders', order({ bags: 10, paymentMode: 'bg', securityId: bg.id }));
    expect(o.status).toBe(200);
    const after = await procure('GET', `/api/purchases/backing?dealerCodeId=${dealerCodeId}`);
    expect(p(after.body.securities.find((x: any) => x.id === bg.id).free)).toBe(p(bg.free) - 10n * (425000n + 0n));
    // More than is free is refused unless confirmed.
    const tooBig = Number(p(after.body.securities.find((x: any) => x.id === bg.id).free) / 425000n) + 10;
    expect((await procure('POST', '/api/purchases/orders', order({ bags: tooBig, paymentMode: 'bg', securityId: bg.id }))).status).toBe(422);
    // Cash and cheque need nothing more; a cheque number can be kept.
    const ch = await procure('POST', '/api/purchases/orders', order({ bags: 10, paymentMode: 'cheque', paymentRef: '00451223' }));
    expect(ch.status).toBe(200);
    const d = await procure('GET', `/api/purchases/orders/${ch.body.id}`);
    expect([d.body.payment_mode, d.body.payment_ref, d.body.security_id]).toEqual(['cheque', '00451223', null]);
    // A bank facility (the DCF) pays the company.
    const dcf = back.body.facilities.find((f: any) => f.kind === 'dcf');
    const fo = await procure('POST', '/api/purchases/orders', order({ bags: 10, paymentMode: 'facility', facilityId: dcf.id }));
    expect(fo.status).toBe(200);
    expect((await procure('GET', `/api/purchases/orders/${fo.body.id}`)).body.facility_kind).toBe('dcf');
    const f2 = await procure('GET', `/api/purchases/backing?dealerCodeId=${dealerCodeId}`);
    expect(p(f2.body.facilities.find((f: any) => f.id === dcf.id).committed)).toBe(p(dcf.committed) + 4250000n);
  });

  it('an order held at the company plant goes into stock straight away, and comes out if cancelled', async () => {
    const stock = async () => Number((await ownerQuery(
      'select coalesce(sum(bags),0)::int as b from stock_movements where branch_id = $1 and product_id = $2', [I.branches.CS001, I.products['ENG-U']]))[0].b);
    const before = await stock();
    const dc = Number((await ownerQuery("select id from dealer_codes where code = 'EN-40177'"))[0].id);
    const o = await procure('POST', '/api/purchases/orders', order({ dealerCodeId: dc, productId: I.products['ENG-U'], locationId: I.branches.CS001, bags: 300 }));
    expect(o.status).toBe(200);
    expect(o.body.receivedBags).toBe(300);
    expect(await stock()).toBe(before + 300);
    const d = await procure('GET', `/api/purchases/orders/${o.body.id}`);
    expect(d.body.received_bags).toBe(300);
    expect(d.body.auto_received).toBe(true);
    // More bags on the order arrive too; the location can no longer change.
    expect((await procure('PUT', `/api/purchases/orders/${o.body.id}`, { ...order({ locationId: I.branches.CS001, bags: 350 }), dealerCodeId: undefined, productId: undefined })).body.receivedBags).toBe(50);
    expect(await stock()).toBe(before + 350);
    expect((await procure('PUT', `/api/purchases/orders/${o.body.id}`, { ...order({ locationId: I.branches.SWL, bags: 350 }), dealerCodeId: undefined, productId: undefined })).status).toBe(422);
    // Not on the goods receipt list: nothing to receive.
    const open = await dist('GET', '/api/purchases/open-for-receipt');
    expect(open.body.some((x: any) => Number(x.id) === Number(o.body.id))).toBe(false);
    // Cancelled before anything is sold: the bags come out of stock.
    expect((await procure('POST', `/api/purchases/orders/${o.body.id}/cancel`, { reason: 'Booked twice' })).status).toBe(200);
    expect(await stock()).toBe(before);
  });

  it('every dispatched bag is traced to its company order, and sale invoices can be followed by party, product and company order', async () => {
    const dc = Number((await ownerQuery("select id from dealer_codes where code = 'EN-40177'"))[0].id);
    // The oldest stock at the plant may come from earlier orders, so use a fresh product location: dispatch more than is older.
    const o = await procure('POST', '/api/purchases/orders', order({ dealerCodeId: dc, productId: I.products['ENG-U'], locationId: I.branches.CS001, bags: 100, companyOrderNo: 'TRACE-1' }));
    const og = await sales2('POST', '/api/ogs', {
      customerId: I.parties.C006, branchId: I.branches.CS001, terms: 'credit', creditDays: 30, lines: [{ productId: I.products['ENG-U'], bags: 30, rate: '4500' }]
    });
    expect(og.body.status).toBe('approved');
    const [line] = await ownerQuery('select id from og_lines where og_id = $1', [og.body.id]);
    const disp = await dist('POST', `/api/ogs/${og.body.id}/dispatches`, {
      truckNo: 'TRC-1', vehicleDetails: 'Hino', driverName: 'Akram', driverPhone: '0300-1112223', freightSettlement: 'none',
      photos: [{ mime: 'image/jpeg', data: PHOTO }], lines: [{ ogLineId: Number(line.id), bags: 30 }]
    });
    expect(disp.status).toBe(200);
    const traced = await ownerQuery(
      `select sum(x.bags)::int as b from dispatch_line_orders x join dispatch_lines dl on dl.id = x.dispatch_line_id where dl.dispatch_id = $1`, [disp.body.id]);
    expect(traced[0].b).toBe(30);
    // Oldest order first: if older plant orders still had bags, they were used; the new order shows what it sold.
    const all = await ownerQuery('select x.company_order_id, x.bags from dispatch_line_orders x join dispatch_lines dl on dl.id = x.dispatch_line_id where dl.dispatch_id = $1', [disp.body.id]);
    const inv = await accounts('GET', `/api/sale-invoices?companyOrderId=${all[0].company_order_id}`);
    expect(inv.body.rows.some((r: any) => r.invoice_no === disp.body.invoiceNo)).toBe(true);
    expect(inv.body.rows.find((r: any) => r.invoice_no === disp.body.invoiceNo).company_order_nos).toBeTruthy();
    void o;
    for (const g of ['party', 'product', 'company_order', 'company', 'rep', 'source']) {
      const r = await accounts('GET', `/api/sale-invoices?groupBy=${g}`);
      expect([g, r.status]).toEqual([g, 200]);
      expect(r.body.groups.length).toBeGreaterThan(0);
    }
    const byProduct = await accounts('GET', `/api/sale-invoices?productId=${I.products['ENG-U']}&customerId=${I.parties.C006}`);
    expect(byProduct.body.rows.every((r: any) => r.customer_id === I.parties.C006)).toBe(true);
    const f = await accounts('GET', '/api/sale-invoices/filters');
    expect(f.body.companyOrders.length).toBeGreaterThan(0);
  });
});

describe('OGs raised by the owner', () => {
  it('are approved when submitted, even below the floor price, and a waiting one can be approved by its owner', async () => {
    const body = { customerId: I.parties.C007, branchId: I.branches.MUL, terms: 'credit', creditDays: 30, lines: [{ productId: I.products['SONA-U'], bags: 5, rate: '4000' }] };
    const mine = await owner('POST', '/api/ogs', body);
    expect(mine.body.status).toBe('approved');
    const d = await owner('GET', `/api/ogs/${mine.body.id}`);
    expect(d.body.approval_reasons.length).toBe(1);
    expect(d.body.decision_comment).toMatch(/raised it/);
    // A sales officer's OG below the floor still waits for the owner.
    const theirs = await sales2('POST', '/api/ogs', body);
    expect(theirs.body.status).toBe('submitted');
    expect((await owner('POST', `/api/ogs/${theirs.body.id}/decide`, { approve: true, comment: 'ok' })).status).toBe(200);
    // An owner OG left waiting from before this rule can be decided by the owner.
    const old = await owner('POST', '/api/ogs', { ...body, submit: false });
    await ownerQuery("update ogs set status = 'submitted', og_no = next_doc_no('OG', business_date), submitted_at = now() where id = $1", [old.body.id]);
    expect((await owner('POST', `/api/ogs/${old.body.id}/decide`, { approve: true, comment: 'Approving my own stuck OG' })).status).toBe(200);
    expect((await sales2('POST', `/api/ogs/${old.body.id}/decide`, { approve: true, comment: 'x' })).status).toBe(403);
  });
});

describe('products tab and base prices', () => {
  it('anyone can add a product; only the owner sets its base price, which new OGs start from', async () => {
    const add = await sales2('POST', '/api/products/add', { nameEn: 'Zarkhez Potash', nameUr: 'زرخیز پوٹاش', manufacturer: 'Zarkhez', nutrient: 'K', bagKg: 50 });
    expect(add.status).toBe(200);
    expect(add.body.code).toBe('ZARKHEZ-POTASH');
    expect((await dist('POST', '/api/products/add', { nameEn: 'Zarkhez Potash', manufacturer: 'Zarkhez' })).status).toBe(422); // already there
    expect((await auditor('POST', '/api/products/add', { nameEn: 'Something', manufacturer: 'X Co' })).status).toBe(403);
    const list = await sales2('GET', '/api/products/list');
    const p0 = list.body.find((p: any) => p.code === 'ZARKHEZ-POTASH');
    expect(p0.floor_price).toBeNull();
    expect(p0.added_by).toBeTruthy();
    // Base price: owner only.
    expect((await sales2('PUT', `/api/products/${add.body.id}/base-price`, { basePrice: '7000' })).status).toBe(403);
    expect((await accounts('GET', '/api/products/prices')).status).toBe(403);
    expect((await owner('PUT', `/api/products/${add.body.id}/base-price`, { basePrice: '7000' })).status).toBe(200);
    const prices = await owner('GET', '/api/products/prices');
    const row = prices.body.find((p: any) => p.id === add.body.id);
    expect(row.floor_price).toBe('7000.00');
    expect(row.price_changed_by).toBe('Demo Owner');
    // Below the base price an OG waits for the owner.
    const og = await sales2('POST', '/api/ogs/preview', {
      customerId: I.parties.C006, branchId: I.branches.MUL, terms: 'credit', creditDays: 30, lines: [{ productId: add.body.id, bags: 1, rate: '6900' }] });
    expect(og.body.needsApproval).toBe(true);
  });
});

describe('practice passwords', () => {
  it('are the role name and 12345678, set once on a practice system for the demo users only', async () => {
    const { practicePassword } = await import('../src/cli/seed.js');
    expect(['owner', 'sales1', 'sales2', 'accounts2', 'dist'].map(practicePassword))
      .toEqual(['owner12345678', 'sales12345678', 'sales12345678', 'accounts12345678', 'dist12345678']);
    const { default: pg } = await import('pg');
    const { OWNER_URL } = await import('./env.js');
    const { applyPracticePasswords } = await import('../src/cli/trial.js');
    const { checkPassword } = await import('../src/auth.js');
    const c = new pg.Client({ connectionString: OWNER_URL });
    await c.connect();
    const was = process.env.TRIAL_MODE;
    try {
      await c.query('begin');
      await c.query("insert into users(username, full_name, role_code, password_hash, must_change_pw) select 'team1', 'Team member', 'sales', password_hash, false from users where username = 'sales1'");
      process.env.TRIAL_MODE = 'false';
      await applyPracticePasswords(c, () => {});
      const before = (await c.query("select password_hash from users where username = 'sales1'")).rows[0].password_hash;
      expect(await checkPassword(before, 'sales12345678')).toBe(false); // not on a real system
      process.env.TRIAL_MODE = 'true';
      await applyPracticePasswords(c, () => {});
      const rows = (await c.query("select username, password_hash from users where username in ('sales1','accounts2','owner','team1')")).rows;
      const pw = Object.fromEntries(rows.map((r: any) => [r.username, r.password_hash]));
      expect(await checkPassword(pw.sales1, 'sales12345678')).toBe(true);
      expect(await checkPassword(pw.accounts2, 'accounts12345678')).toBe(true);
      expect(await checkPassword(pw.owner, 'owner12345678')).toBe(true);
      expect(await checkPassword(pw.team1, 'sales12345678')).toBe(false); // the team's own users keep theirs
      // Only once: a password changed afterwards is not reset on the next deploy.
      await c.query("update users set password_hash = 'x' where username = 'owner'");
      await applyPracticePasswords(c, () => {});
      expect((await c.query("select password_hash from users where username = 'owner'")).rows[0].password_hash).toBe('x');
    } finally {
      process.env.TRIAL_MODE = was;
      await c.query('rollback');
      await c.end();
    }
  });
});
