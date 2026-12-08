// Finance (AKB master document, Dec 2026): agencies, bank facilities, securities given to companies,
// bank charges, reminders, net exposure, company ledgers, sales returns and the changed sales rules.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { facilityExpiryReminder, fiscalYear, paymentReminder, securityExpiryReminder } from '../src/routes/finance.js';
import { as, ids, login, ownerQuery, testApp, type Call, type TestApp } from './helpers.js';

let t: TestApp;
let I: Awaited<ReturnType<typeof ids>>;
let owner: Call, finance: Call, accounts: Call, procure: Call, sales2: Call, dist: Call, admin: Call;
let today: string;
let akb: number;
let ag2: number;
let hbl: number;
let ffcSwl: number;
let ffcMul: number;

const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]).toString('base64');
const plus = (n: number) => {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

beforeAll(async () => {
  t = await testApp();
  I = await ids();
  owner = as(t.app, await login(t.app, 'owner'));
  finance = as(t.app, await login(t.app, 'finance'));
  accounts = as(t.app, await login(t.app, 'accounts'));
  procure = as(t.app, await login(t.app, 'procure'));
  sales2 = as(t.app, await login(t.app, 'sales2'));
  dist = as(t.app, await login(t.app, 'dist'));
  admin = as(t.app, await login(t.app, 'admin'));
  today = t.app.today();
  akb = Number((await ownerQuery("select id from firms where code = 'AKB'"))[0].id);
  ag2 = Number((await ownerQuery("select id from firms where code = 'AG2'"))[0].id);
  hbl = Number((await ownerQuery("select id from banks where code = 'HBL'"))[0].id);
  ffcSwl = Number((await ownerQuery("select id from dealer_codes where code = '2130004749'"))[0].id);
  ffcMul = Number((await ownerQuery("select id from dealer_codes where code = '2130005120'"))[0].id);
});
afterAll(async () => t.close());

describe('reminder schedule and dates', () => {
  it('guarantee expiry: weekly from two months, daily in the last month', () => {
    expect(securityExpiryReminder(61)).toBeNull();
    expect(securityExpiryReminder(60)).toEqual({ level: 'warn', remindToday: true });
    expect(securityExpiryReminder(59)?.remindToday).toBe(false);
    expect(securityExpiryReminder(53)?.remindToday).toBe(true);
    expect(securityExpiryReminder(30)).toEqual({ level: 'urgent', remindToday: true });
    expect(securityExpiryReminder(-3)?.level).toBe('urgent');
  });
  it('facility renewal: at two months and one month, every other day, then daily in the last two weeks', () => {
    expect(facilityExpiryReminder(60)).toEqual({ level: 'info', remindToday: true });
    expect(facilityExpiryReminder(45)?.remindToday).toBe(false);
    expect(facilityExpiryReminder(30)?.remindToday).toBe(true);
    expect(facilityExpiryReminder(29)?.remindToday).toBe(false);
    expect(facilityExpiryReminder(28)?.remindToday).toBe(true);
    expect(facilityExpiryReminder(14)).toEqual({ level: 'urgent', remindToday: true });
  });
  it('payments: daily from 15 days before', () => {
    expect(paymentReminder(16)).toBeNull();
    expect(paymentReminder(15)).toEqual({ level: 'warn', remindToday: true });
    expect(paymentReminder(2)?.level).toBe('urgent');
  });
  it('fiscal year runs July to June', () => {
    expect(fiscalYear('2026-07-01')).toBe('2026-27');
    expect(fiscalYear('2027-06-30')).toBe('2026-27');
    expect(fiscalYear('2026-06-30')).toBe('2025-26');
  });
});

describe('agencies', () => {
  it('admin adds an agency; vouchers on its bank account and the trial balance are kept per agency', async () => {
    const r = await admin('POST', '/api/firms', { code: 'ag9', name: 'Ninth Agency', ntn: '1234567-8', strn: '03-00-0000-000-00' });
    expect(r.status).toBe(200);
    expect((await accounts('POST', '/api/firms', { code: 'XX', name: 'Nope' })).status).toBe(403);
    const list = await owner('GET', '/api/firms');
    expect(list.body.find((f: any) => f.code === 'AG9').ntn).toBe('1234567-8');

    // 1202 belongs to the second agency (seed): its voucher is booked in that agency's books.
    const v = await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1202'], mode: 'online', referenceNo: 'AG2-1', narration: 'Second agency bank charges',
      lines: [{ accountId: I.accounts['5300'], amount: '700' }]
    });
    expect(v.status).toBe(200);
    const [je] = await ownerQuery('select firm_id from journal_entries where entry_no = $1', [v.body.entryNo]);
    expect(Number(je.firm_id)).toBe(ag2);
    const tb = await accounts('GET', `/api/ledger/trial-balance?firmId=${ag2}`);
    expect(tb.body.totals.balanced).toBe(true);
    expect(tb.body.rows.some((x: any) => x.code === '5300')).toBe(true);
    expect(tb.body.rows.some((x: any) => x.code === '4100')).toBe(false);
  });

  it('a dealer code belongs to one agency, and cannot move once used', async () => {
    const dc = await owner('POST', '/api/purchases/dealer-codes', { firmId: ag2, supplierId: I.parties.S003, code: 'EN-T1', title: 'Engro test code' });
    expect(dc.status).toBe(200);
    const list = await procure('GET', '/api/purchases/dealer-codes');
    expect(list.body.find((x: any) => x.id === dc.body.id).firm_code).toBe('AG2');
    const used = await owner('PUT', `/api/purchases/dealer-codes/${ffcSwl}`, { firmId: ag2, supplierId: I.parties.S002, code: '2130004749', title: 'x' });
    expect(used.status).toBe(422);
  });
});

describe('bank facilities', () => {
  it('a funded facility gets its own borrowing account; limits are revised with history', async () => {
    const r = await finance('POST', '/api/finance/facilities', {
      firmId: akb, bankId: hbl, kind: 'rf', sanctionedLimit: '5000000', expiryDate: plus(20), kiborPct: '11', spreadPct: '1'
    });
    expect(r.status).toBe(200);
    const [acc] = await ownerQuery('select a.code, a.firm_id, p.code as parent from accounts a join accounts p on p.id = a.parent_id where a.id = $1', [r.body.accountId]);
    expect(acc.parent).toBe('2200');
    expect(Number(acc.firm_id)).toBe(akb);

    // Draw 1,000,000 of RF into the bank (a receipt voucher whose line is the RF account).
    const draw = await accounts('POST', '/api/vouchers', {
      kind: 'receipt', moneyAccountId: I.accounts['1201'], mode: 'online', referenceNo: 'RF-1', narration: 'RF drawn',
      lines: [{ accountId: r.body.accountId, amount: '1000000' }]
    });
    expect(draw.status).toBe(200);
    let f = await finance('GET', `/api/finance/facilities/${r.body.id}`);
    expect(f.body.used).toBe('1000000.00');
    expect(f.body.available).toBe('4000000.00');
    expect(f.body.ratePct).toBe('12.0000');

    // Markup: 1,000,000 × 12% ÷ 365 × 10 days = 3,287.67
    const m = await finance('GET', `/api/finance/facilities/${r.body.id}/markup?from=${today}&to=${plus(9)}`);
    expect(m.body.days).toBe(10);
    expect(m.body.markup).toBe('3287.67');

    // Limit revised: kept in history; over-limit is flagged.
    expect((await finance('POST', `/api/finance/facilities/${r.body.id}/limit`, { effectiveDate: today, newLimit: '800000', note: 'Quarterly review' })).status).toBe(200);
    f = await finance('GET', `/api/finance/facilities/${r.body.id}`);
    expect(f.body.limits).toHaveLength(2);
    expect(f.body.available).toBe('-200000.00');
    const alerts = await finance('GET', '/api/finance/alerts');
    expect(alerts.body.some((a: any) => a.key === `fac-over-${r.body.id}` && a.level === 'urgent')).toBe(true);
    expect(alerts.body.some((a: any) => a.key === `fac-exp-${r.body.id}` && a.remindToday === (20 % 2 === 0))).toBe(true);
    expect((await procure('POST', '/api/finance/facilities', { firmId: akb, bankId: hbl, kind: 'bg_line', sanctionedLimit: '1' })).status).toBe(403);
  });

  it('DCF: the bank pays the company, AKB repays the bank after the tenor', async () => {
    const f = await finance('POST', '/api/finance/facilities', { firmId: akb, bankId: hbl, kind: 'dcf', sanctionedLimit: '10000000', tenorDays: 30 });
    // Bank disburses 600,000 to FFC (payment voucher, mode DCF, paid from the DCF account).
    const pay = await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: f.body.accountId, mode: 'dcf', referenceNo: 'DCF-77', partyId: I.parties.S002, narration: 'DCF to FFC',
      lines: [{ accountId: I.accounts['2100'], amount: '600000' }]
    });
    expect(pay.status).toBe(200);
    let d = await finance('GET', `/api/finance/facilities/${f.body.id}`);
    expect(d.body.drawdowns).toHaveLength(1);
    expect(d.body.drawdowns[0].dueDate).toBe(plus(30));
    expect(d.body.drawdowns[0].outstanding).toBe('600000.00');
    // Part repayment from the bank account.
    await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1201'], mode: 'online', referenceNo: 'REP-1', narration: 'DCF repayment',
      lines: [{ accountId: f.body.accountId, amount: '250000' }]
    });
    d = await finance('GET', `/api/finance/facilities/${f.body.id}`);
    expect(d.body.drawdowns[0].outstanding).toBe('350000.00');
    expect(d.body.used).toBe('350000.00');
  });
});

describe('securities', () => {
  it('a revolving BG is used by unpaid invoices and freed again by payment', async () => {
    const s = await finance('POST', '/api/finance/securities', {
      firmId: akb, kind: 'bg', supplierId: I.parties.S002, dealerCodeId: ffcMul, bankId: hbl, bankRefNo: 'BG-T-1', companyRefNo: '55555',
      chequePoolNo: '9711', amount: '3000000', marginPct: '10', issueDate: today, expiryDate: plus(20), creditDays: 45
    });
    expect(s.status).toBe(200);
    const sid = s.body.id;
    // The finance head puts an order on this BG.
    const dcMul = ffcMul;
    const o = await finance('POST', '/api/purchases/orders', {
      dealerCodeId: dcMul, productId: I.products['SONA-U'], locationId: I.branches.MUL, bags: 500, rate: '4000', creditDays: 45, securityId: sid
    });
    expect(o.status).toBe(200);
    let st = await finance('GET', `/api/finance/securities/${sid}`);
    expect(st.body.committed).toBe('2000000.00');
    expect(st.body.used).toBe('0.00');
    await procure('POST', `/api/purchases/orders/${o.body.id}/invoices`, { invoiceNo: 'T-INV-1', bags: 500 });
    st = await finance('GET', `/api/finance/securities/${sid}`);
    expect(st.body.used).toBe('2000000.00');
    expect(st.body.available).toBe('1000000.00');
    expect(st.body.committed).toBe('0.00');
    // Paying 1.5m makes it available again (answer 7).
    await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1201'], mode: 'online', referenceNo: 'P-T-1', partyId: I.parties.S002, narration: 'FFC',
      lines: [{ accountId: I.accounts['2100'], amount: '1500000' }], allocations: [{ companyOrderId: Number(o.body.id), amount: '1500000' }]
    });
    st = await finance('GET', `/api/finance/securities/${sid}`);
    expect(st.body.used).toBe('500000.00');
    expect(st.body.available).toBe('2500000.00');
    expect(st.body.margin_expected).toBe('300000.00');

    // Margin from a bank account posts to Margin money with banks; it cannot be released beyond what is held.
    expect((await finance('POST', `/api/finance/securities/${sid}/events`, { kind: 'margin_in', amount: '300000', moneyAccountId: I.accounts['1201'] })).status).toBe(200);
    const [m] = await ownerQuery("select coalesce(sum(debit - credit), 0) as b from posted_lines where account_id = $1 and source_type = 'security_margin'", [I.accounts['1600']]);
    expect(m.b).toBe('300000.00');
    expect((await finance('POST', `/api/finance/securities/${sid}/events`, { kind: 'margin_out', amount: '300000.01' })).status).toBe(422);

    // Funds moved to another dealer code of the same company and agency; not to another agency's code.
    expect((await finance('POST', `/api/finance/securities/${sid}/events`, { kind: 'transfer', toDealerCodeId: ffcSwl })).status).toBe(200);
    const other = await owner('POST', '/api/purchases/dealer-codes', { firmId: ag2, supplierId: I.parties.S002, code: 'FFC-AG2', title: 'FFC second agency' });
    expect((await finance('POST', `/api/finance/securities/${sid}/events`, { kind: 'transfer', toDealerCodeId: other.body.id })).status).toBe(422);

    // Renewal and the ledger of events.
    expect((await finance('POST', `/api/finance/securities/${sid}/events`, { kind: 'renewed', newExpiryDate: plus(200) })).status).toBe(200);
    st = await finance('GET', `/api/finance/securities/${sid}`);
    expect(st.body.events.map((e: any) => e.kind)).toEqual(['issued', 'margin_in', 'transfer', 'renewed']);
    expect(st.body.dealer_code).toBe('2130004749');

    // Procurement can see securities and what is left, but not margin.
    const pl = await procure('GET', `/api/finance/securities?supplierId=${I.parties.S002}`);
    expect(pl.status).toBe(200);
    expect(pl.body.find((x: any) => x.id === sid).margin_held).toBeUndefined();
    expect((await procure('GET', `/api/finance/securities/${sid}`)).status).toBe(403);
  });

  it('a one-time security stays used after payment; a returned security cheque cannot back new orders', async () => {
    const s = await finance('POST', '/api/finance/securities', {
      firmId: akb, kind: 'security_cheque', supplierId: I.parties.S003, bankRefNo: 'CHQ-T-9', drawnOnAccountId: I.accounts['1201'],
      amount: '1000000', issueDate: today, revolving: false
    });
    expect(s.status).toBe(200);
    expect((await finance('POST', '/api/finance/securities', { firmId: akb, kind: 'security_cheque', supplierId: I.parties.S003, bankRefNo: 'X', amount: '1', issueDate: today })).status).toBe(422);
    expect((await finance('POST', `/api/finance/securities/${s.body.id}/events`, { kind: 'returned', note: 'Payment made, cheque taken back' })).status).toBe(200);
    const eng = Number((await ownerQuery("select id from dealer_codes where code = 'EN-40177'"))[0].id);
    const o = await finance('POST', '/api/purchases/orders', {
      dealerCodeId: eng, productId: I.products['ENG-U'], locationId: I.branches.SWL, bags: 10, rate: '4000', securityId: s.body.id
    });
    expect(o.status).toBe(422);
  });

  it('flags a dealer code whose claims are above its security, every day', async () => {
    // A small BG on a fresh dealer code, then an invoice bigger than it.
    const dc = await owner('POST', '/api/purchases/dealer-codes', { firmId: akb, supplierId: I.parties.S002, code: 'FFC-OVER', title: 'FFC over test' });
    const s = await finance('POST', '/api/finance/securities', {
      firmId: akb, kind: 'bg', supplierId: I.parties.S002, dealerCodeId: dc.body.id, bankId: hbl, bankRefNo: 'BG-SMALL', amount: '100000',
      issueDate: today, expiryDate: plus(46), creditDays: 30
    });
    const o = await finance('POST', '/api/purchases/orders', {
      dealerCodeId: dc.body.id, productId: I.products['SONA-U'], locationId: I.branches.SWL, bags: 100, rate: '4000', creditDays: 30, securityId: s.body.id
    });
    expect(o.status).toBe(422); // more than the BG has free: refused unless confirmed
    const o2 = await finance('POST', '/api/purchases/orders', {
      dealerCodeId: dc.body.id, productId: I.products['SONA-U'], locationId: I.branches.SWL, bags: 100, rate: '4000', creditDays: 30, securityId: s.body.id,
      allowOver: true
    });
    Object.assign(o, o2);
    await procure('POST', `/api/purchases/orders/${o.body.id}/invoices`, { invoiceNo: 'OVER-1', bags: 100, invoiceDate: plus(-20) });
    const alerts = (await finance('GET', '/api/finance/alerts')).body;
    const over = alerts.find((a: any) => a.key === `dc-over-${dc.body.id}`);
    expect(over.level).toBe('urgent');
    expect(over.remindToday).toBe(true);
    expect(alerts.find((a: any) => a.key === `sec-exp-${s.body.id}`).remindToday).toBe(true); // 46 days: weekly day
    expect(alerts.some((a: any) => a.key === `co-due-${o.body.id}`)).toBe(true); // due in 9 days
    // Company ledger shows the cushion per dealer code.
    const comp = await procure('GET', `/api/purchases/companies/${I.parties.S002}`);
    const row = comp.body.dealerCodes.find((d: any) => d.dealer_code_id === dc.body.id);
    expect(row.cushion).toBe('-300000.00');
    const list = await procure('GET', '/api/purchases/companies');
    expect(list.body.find((x: any) => x.supplier_id === I.parties.S002).codes_over_security).toBeGreaterThan(0);
    // The admin is reminded too, but does not see the owner's figures.
    expect((await admin('GET', '/api/finance/alerts')).status).toBe(200);
    expect((await admin('GET', '/api/finance/overview')).status).toBe(200); // admin sees everything (016)
    expect((await sales2('GET', '/api/finance/alerts')).status).toBe(403);
  });
});

describe('bank charges and the owner summary', () => {
  it('BG commission with FED is booked as expenses in the July–June year', async () => {
    const sec = Number((await ownerQuery("select id from securities where bank_ref_no = 'HBL-BG-DEMO-101'"))[0].id);
    const r = await finance('POST', '/api/finance/charges', {
      kind: 'bg_commission', securityId: sec, amount: '40000', moneyAccountId: I.accounts['1201'], periodFrom: today, periodTo: plus(89), fedPct: '16'
    });
    expect(r.status).toBe(200);
    expect(r.body.fed.amount).toBe('6400.00');
    const list = await finance('GET', '/api/finance/charges');
    expect(list.body.fiscalYear).toBe(fiscalYear(today));
    expect(list.body.totals.bg_commission).toBe('40000.00');
    expect(list.body.totals.fed).toBe('6400.00');
    const [e] = await ownerQuery("select sum(debit) as d from posted_lines p join accounts a on a.id = p.account_id where a.code in ('5320','5330') and p.source_type = 'bank_charge'");
    expect(e.d).toBe('46400.00');
    expect((await finance('POST', '/api/finance/charges', { kind: 'other', amount: '1', moneyAccountId: I.accounts['4100'] })).status).toBe(422);
  });

  it('net liabilities follow the BANK sheet: guarantees + cheques + funded − free guarantees − margin − free balance', async () => {
    const o = await finance('GET', '/api/finance/overview');
    expect(o.status).toBe(200);
    const x = o.body.total;
    const p = (v: string) => BigInt(v.replace('.', ''));
    expect(p(x.netLiabilities)).toBe(p(x.guarantees) + p(x.securityCheques) + p(x.fundedUsed) - p(x.freeGuarantees) - p(x.margin) - p(x.freeBalance));
    expect(o.body.firms.map((f: any) => f.firmCode)).toEqual(expect.arrayContaining(['AKB', 'AG2']));
    expect(o.body.banks.length).toBeGreaterThan(0);
    expect((await procure('GET', '/api/finance/overview')).status).toBe(403);
  });
});

describe('sales changes', () => {
  it('records a sales return and a rate difference against the OG, and recalculates it', async () => {
    const og = await sales2('POST', '/api/ogs', {
      customerId: I.parties.C006, branchId: I.branches.MUL, terms: 'credit', creditDays: 30, lines: [{ productId: I.products['SONA-U'], bags: 50, rate: '4500' }]
    });
    expect(og.body.status).toBe('approved');
    const [line] = await ownerQuery('select id from og_lines where og_id = $1', [og.body.id]);
    await dist('POST', `/api/ogs/${og.body.id}/dispatches`, {
      truckNo: 'MNA-1', vehicleDetails: 'Hino', driverName: 'Akram', driverPhone: '0300-1112223', freightSettlement: 'none',
      photos: [{ mime: 'image/jpeg', data: PHOTO }], lines: [{ ogLineId: Number(line.id), bags: 30 }]
    });
    // More than dispatched cannot come back.
    expect((await accounts('POST', `/api/ogs/${og.body.id}/returns`, { branchId: I.branches.MUL, reason: 'Wet bags', lines: [{ ogLineId: Number(line.id), bags: 31 }] })).status).toBe(422);
    expect((await sales2('POST', `/api/ogs/${og.body.id}/returns`, { branchId: I.branches.MUL, reason: 'Wet bags', lines: [{ ogLineId: Number(line.id), bags: 5 }] })).status).toBe(403);
    const ret = await accounts('POST', `/api/ogs/${og.body.id}/returns`, { branchId: I.branches.MUL, reason: 'Wet bags', lines: [{ ogLineId: Number(line.id), bags: 5 }] });
    expect(ret.status).toBe(200);
    expect(ret.body.adjNo).toMatch(/^SR-2627-\d{5}$/);
    expect(ret.body.amount).toBe('22500.00');
    const disc = await accounts('POST', `/api/ogs/${og.body.id}/discounts`, { amount: '1000', reason: 'Rate difference agreed' });
    expect(disc.status).toBe(200);
    const d = await owner('GET', `/api/ogs/${og.body.id}`);
    expect(Number(d.body.bags)).toBe(45);
    expect(Number(d.body.dispatched_bags)).toBe(25);
    expect(d.body.total_value).toBe(String(45 * 4500 - 1000) + '.00');
    expect(d.body.fulfilment).toBe('Partly dispatched');
    expect(d.body.adjustments).toHaveLength(2);
    expect(d.body.lines[0].returned).toBe(5);
    const [mv] = await ownerQuery("select sum(bags) as b from stock_movements where kind = 'sales_return' and ref_id = $1", [ret.body.adjNo]);
    expect(Number(mv.b)).toBe(5);
    // A return's entry is corrected on the OG, not by reversing it.
    const [je] = await ownerQuery('select journal_entry_id from og_adjustments where adj_no = $1', [ret.body.adjNo]);
    expect((await accounts('POST', `/api/ledger/journals/${je.journal_entry_id}/reversal-requests`, { reason: 'test reversal' })).status).toBe(422);
  });

  it('only the owner sets floor prices', async () => {
    const p = (await owner('GET', '/api/products')).body.find((x: any) => x.code === 'CAN');
    const body = { code: p.code, nameEn: p.name_en, manufacturer: p.manufacturer, bagKg: Number(p.bag_kg), active: true };
    expect((await admin('PUT', `/api/products/${p.id}`, { ...body, floorPrice: '999' })).status).toBe(403);
    expect((await admin('PUT', `/api/products/${p.id}`, { ...body, nameEn: `${p.name_en}`, floorPrice: p.floor_price })).status).toBe(200);
    expect((await owner('PUT', `/api/products/${p.id}`, { ...body, floorPrice: '999' })).status).toBe(200);
  });
});
