// What ZaraiPOS (Mirqon) does that the ERP did not (29 Dec 2026), and FBR digital invoicing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { readFbrResponse, sendToFbr, spread, type FbrPayload } from '../src/services/fbr.js';
import { as, ids, login, ownerQuery, testApp, type Call, type TestApp } from './helpers.js';

let t: TestApp;
let I: Awaited<ReturnType<typeof ids>>;
let owner: Call, accounts: Call, dist: Call, procure: Call, finance: Call, sales1: Call, auditor: Call;
let today: string;
const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]).toString('base64');

beforeAll(async () => {
  t = await testApp({ FBR_MODE: 'practice' });
  I = await ids();
  owner = as(t.app, await login(t.app, 'owner'));
  accounts = as(t.app, await login(t.app, 'accounts'));
  dist = as(t.app, await login(t.app, 'dist'));
  procure = as(t.app, await login(t.app, 'procure'));
  finance = as(t.app, await login(t.app, 'finance'));
  sales1 = as(t.app, await login(t.app, 'sales1'));
  auditor = as(t.app, await login(t.app, 'auditor'));
  today = t.app.today();
});
afterAll(async () => t.close());

const bal = async (code: string) =>
  (await ownerQuery(`select coalesce(sum(debit - credit), 0) as b from posted_lines pl join accounts a on a.id = pl.account_id where a.code = $1`, [code]))[0].b as string;
const customerBalance = async (id: number | undefined) => (await ownerQuery('select coalesce(balance, 0) as b from party_receivables where party_id = $1', [id]))[0]?.b ?? '0.00';
const truck = (over: Record<string, unknown> = {}) => ({
  truckNo: 'LES-7781', vehicleDetails: 'Hino', driverName: 'Akram', driverPhone: '0300-1112223', freightSettlement: 'none',
  photos: [{ mime: 'image/jpeg', data: PHOTO }], ...over
});
async function approvedOg(customer: string, bags = 20, rate = '4500') {
  const r = await owner('POST', '/api/ogs', {
    customerId: I.parties[customer], branchId: I.branches.PK, terms: 'credit', creditDays: 30, delivery: 'x',
    lines: [{ productId: I.products['SONA-U'], bags, rate }]
  });
  expect(r.body.status).toBe('approved');
  return r.body.id as string;
}

describe('customer cheques: in hand until they clear', () => {
  let chequeId: string;
  let ogId: string;

  it('a cheque received changes nothing in the books until it clears', async () => {
    ogId = await approvedOg('C003');
    const dl = await owner('GET', `/api/ogs/${ogId}`);
    await dist('POST', `/api/ogs/${ogId}/dispatches`, truck({ lines: [{ ogLineId: Number(dl.body.lines[0].id), bags: 20 }] }));
    const before = await customerBalance(I.parties.C003);
    const r = await accounts('POST', '/api/customer-cheques', {
      partyId: I.parties.C003, instrumentNo: '7781001', drawerBank: 'MCB', chequeDate: today, amount: '50000',
      allocations: [{ ogId: Number(ogId), amount: '50000' }]
    });
    expect(r.status).toBe(200);
    chequeId = r.body.id;
    expect(r.body.chequeRef).toMatch(/^CHQ-/);
    expect(await customerBalance(I.parties.C003)).toBe(before);
    // the same cheque cannot be taken twice
    const dup = await accounts('POST', '/api/customer-cheques', { partyId: I.parties.C003, instrumentNo: '7781001', drawerBank: 'mcb', chequeDate: today, amount: '1' });
    expect(dup.status).toBe(422);
    // and it cannot clear before it is deposited
    expect((await accounts('POST', `/api/customer-cheques/${chequeId}/clear`, {})).status).toBe(422);
  });

  it('deposited, then cleared: the receipt is posted and matched to the OG', async () => {
    const before = await customerBalance(I.parties.C003);
    expect((await accounts('POST', `/api/customer-cheques/${chequeId}/deposit`, { bankAccountId: I.accounts['1201'], slipNo: 'DS-55' })).status).toBe(200);
    const c = await accounts('POST', `/api/customer-cheques/${chequeId}/clear`, {});
    expect(c.status).toBe(200);
    expect(c.body.receiptNo).toMatch(/^RV-/);
    expect(c.body.allocated).toBe('50000.00');
    const after = await customerBalance(I.parties.C003);
    expect(BigInt(before.replace('.', '')) - BigInt(after.replace('.', ''))).toBe(5000000n);
    const paid = (await ownerQuery('select paid from og_status where og_id = $1', [ogId]))[0].paid;
    expect(paid).toBe('50000.00');
    // a cleared cheque is final
    expect((await accounts('POST', `/api/customer-cheques/${chequeId}/bounce`, { reason: 'Insufficient funds' })).status).toBe(422);
    const detail = await accounts('GET', `/api/customer-cheques/${chequeId}`);
    expect(detail.body.events.map((e: any) => e.kind)).toEqual(['received', 'deposited', 'cleared']);
  });

  it('a bounced cheque never touched the balance; bank charges go to the customer', async () => {
    const r = await accounts('POST', '/api/customer-cheques', { partyId: I.parties.C003, instrumentNo: '7781002', drawerBank: 'MCB', chequeDate: today, amount: '20000' });
    await accounts('POST', `/api/customer-cheques/${r.body.id}/deposit`, { bankAccountId: I.accounts['1201'] });
    const before = await customerBalance(I.parties.C003);
    const b = await accounts('POST', `/api/customer-cheques/${r.body.id}/bounce`, { reason: 'Funds insufficient', bankCharges: '500' });
    expect(b.status).toBe(200);
    const after = await customerBalance(I.parties.C003);
    expect(BigInt(after.replace('.', '')) - BigInt(before.replace('.', ''))).toBe(50000n);
  });

  it('a security cheque is held against an OG and handed back', async () => {
    const r = await accounts('POST', '/api/customer-cheques', {
      kind: 'security', partyId: I.parties.C003, ogId: Number(ogId), instrumentNo: '7781003', drawerBank: 'HBL', chequeDate: '2027-06-30', amount: '500000'
    });
    expect(r.status).toBe(200);
    // a post-dated cheque cannot be deposited before its date
    expect((await accounts('POST', `/api/customer-cheques/${r.body.id}/deposit`, { bankAccountId: I.accounts['1201'] })).status).toBe(422);
    expect((await accounts('POST', `/api/customer-cheques/${r.body.id}/return`, { reason: 'OG paid in full' })).status).toBe(200);
    const list = await accounts('GET', '/api/customer-cheques?kind=security');
    expect(list.body.cheques.find((x: any) => x.id === r.body.id).status).toBe('returned');
    // the sales team cannot record cheques
    expect((await sales1('POST', '/api/customer-cheques', { partyId: I.parties.C001, instrumentNo: '1', drawerBank: 'HBL', chequeDate: today, amount: '1' })).status).toBe(403);
  });
});

describe('cash sent to the bank', () => {
  it('waits in transit, then reaches the bank', async () => {
    // put cash in the till first
    await accounts('POST', '/api/receipts', { partyId: I.parties.C004, mode: 'cash', accountId: I.accounts['1101'], amount: '90000' });
    const transit0 = await bal('1150');
    const s = await accounts('POST', '/api/cash-deposits', { cashAccountId: I.accounts['1101'], bankAccountId: I.accounts['1201'], amount: '60000', carriedBy: 'Bilal (cashier)', slipNo: '4412' });
    expect(s.status).toBe(200);
    expect(Number(await bal('1150')) - Number(transit0)).toBe(60000);
    // more than the till holds is refused
    expect((await accounts('POST', '/api/cash-deposits', { cashAccountId: I.accounts['1101'], bankAccountId: I.accounts['1201'], amount: '99999999', carriedBy: 'Xavier' })).status).toBe(422);
    const c = await accounts('POST', `/api/cash-deposits/${s.body.id}/confirm`, {});
    expect(c.status).toBe(200);
    expect(Number(await bal('1150'))).toBe(Number(transit0));
    expect((await accounts('POST', `/api/cash-deposits/${s.body.id}/cancel`, { reason: 'x' })).status).toBe(422);
  });
});

describe('payments: withholding tax and expense categories', () => {
  it('withholding tax is kept back from a payment to a company and owed to FBR', async () => {
    const wht0 = await bal('2350');
    const v = await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1201'], mode: 'online', referenceNo: 'IBFT-9001', partyId: I.parties.S001,
      narration: 'Payment to FFC', lines: [{ accountId: I.accounts['2100'], amount: '100000' }], withholding: '1000'
    });
    expect(v.status).toBe(200);
    expect(BigInt((await bal('2350')).replace('.', '')) - BigInt(wht0.replace('.', ''))).toBe(-100000n); // credit 1,000
    const lines = await ownerQuery(
      `select a.code, l.debit, l.credit from journal_lines l join accounts a on a.id = l.account_id join cash_vouchers v on v.journal_entry_id = l.entry_id where v.id = $1 order by l.line_no`,
      [v.body.id]
    );
    expect(lines.find((l) => l.code === '1201').credit).toBe('99000.00');
    // not on a customer payment
    const bad = await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1101'], mode: 'cash', narration: 'Office tea', lines: [{ accountId: I.accounts['5500'], amount: '100' }], withholding: '1'
    });
    expect(bad.status).toBe(422);
  });

  it('an expense is booked under its category and listed by category', async () => {
    const cats = await accounts('GET', '/api/expense-categories');
    const elec = cats.body.find((x: any) => x.name === 'Electricity');
    expect(elec.parent_name).toBe('Office and utilities');
    const ok = await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1101'], mode: 'cash', narration: 'WAPDA bill December',
      lines: [{ accountId: elec.account_id, amount: '12500' }], expenseCategoryId: elec.id
    });
    expect(ok.status).toBe(200);
    // a line on another account than the category's is refused
    const wrong = await accounts('POST', '/api/vouchers', {
      kind: 'payment', moneyAccountId: I.accounts['1101'], mode: 'cash', narration: 'Office tea', lines: [{ accountId: I.accounts['5400'], amount: '1' }], expenseCategoryId: elec.id
    });
    expect(wrong.status).toBe(422);
    const ex = await accounts('GET', `/api/expenses?from=${today}&to=${today}`);
    expect(ex.body.byCategory.find((x: any) => x.category === 'Office and utilities').amount).toBe('12500.00');
    // only accounts managers add categories
    expect((await dist('POST', '/api/expense-categories', { name: 'Tea', parentId: elec.parent_id })).status).toBe(403);
    expect((await accounts('POST', '/api/expense-categories', { name: 'Tea and refreshments', parentId: elec.parent_id })).status).toBe(200);
  });
});

describe('credit cards, short bags, purchase returns, security cheques, ATL', () => {
  it('a credit card is a facility with monthly statements', async () => {
    const firm = Number((await ownerQuery("select id from firms where code = 'AKB'"))[0].id);
    const bank = Number((await ownerQuery("select id from banks where code = 'HBL'"))[0].id);
    const f = await finance('POST', '/api/finance/facilities', { firmId: firm, bankId: bank, kind: 'card', sanctionedLimit: '500000', cardLast4: '4421' });
    expect(f.status).toBe(200);
    expect(f.body.accountId).toBeTruthy();
    expect((await finance('POST', `/api/finance/facilities/${f.body.id}/statements`, { statementDate: today, amount: '84000', minimumDue: '8400', dueDate: today })).status).toBe(200);
    const cards = await finance('GET', '/api/finance/cards');
    const card = cards.body.find((x: any) => x.id === f.body.id);
    expect(card.card_last4).toBe('4421');
    expect(card.statement_amount).toBe('84000.00');
    const alerts = await finance('GET', '/api/finance/alerts');
    expect(alerts.body.some((a: any) => a.kind === 'card_due')).toBe(true);
  });

  it('short bags are recovered from the transporter, no more than were short', async () => {
    const gr = await dist('POST', '/api/stock/goods-receipts', {
      branchId: I.branches.PK, supplierId: I.parties.S001, truckNo: 'TLH-100',
      lines: [{ productId: I.products['SONA-U'], bagsReceived: 598, bagsShort: 2 }]
    });
    expect(gr.status).toBe(200);
    expect((await accounts('POST', `/api/stock/goods-receipts/${gr.body.id}/short-recoveries`, { bags: 3, amount: '13500', moneyAccountId: I.accounts['1101'], transporterId: I.parties.T001 })).status).toBe(422);
    const r = await accounts('POST', `/api/stock/goods-receipts/${gr.body.id}/short-recoveries`, { bags: 2, amount: '9000', moneyAccountId: I.accounts['1101'], transporterId: I.parties.T001 });
    expect(r.status).toBe(200);
    expect(r.body.recoveryNo).toMatch(/^SB-/);
    const list = await dist('GET', '/api/stock/goods-receipts');
    const row = list.body.find((g: any) => String(g.id) === String(gr.body.id));
    expect(Number(row.bags_recovered)).toBe(2);
  });

  it('goods returned to the company leave stock and reduce what AKB owes', async () => {
    const stock0 = Number((await ownerQuery('select bags from stock_on_hand where product_id = $1 and branch_id = $2', [I.products['SONA-U'], I.branches.PK]))[0].bags);
    const r = await procure('POST', '/api/purchases/returns', { supplierId: I.parties.S001, branchId: I.branches.PK, productId: I.products['SONA-U'], bags: 10, rate: '4100', reason: 'Torn bags' });
    expect(r.status).toBe(200);
    expect(r.body.amount).toBe('41000.00');
    const stock1 = Number((await ownerQuery('select bags from stock_on_hand where product_id = $1 and branch_id = $2', [I.products['SONA-U'], I.branches.PK]))[0].bags);
    expect(stock0 - stock1).toBe(10);
    expect((await procure('POST', '/api/purchases/returns', { supplierId: I.parties.S001, branchId: I.branches.PK, productId: I.products['SONA-U'], bags: 9_999_999, rate: '1', reason: 'x too many' })).status).toBe(422);
    const co = await procure('GET', `/api/purchases/companies/${I.parties.S001}`);
    expect(co.body.returns[0].return_no).toBe(r.body.returnNo);
  });

  it('a security cheque given to a company is rolled over, then bounces', async () => {
    const firm = Number((await ownerQuery("select id from firms where code = 'AKB'"))[0].id);
    const s = await finance('POST', '/api/finance/securities', {
      firmId: firm, kind: 'security_cheque', supplierId: I.parties.S003, bankRefNo: 'SC-ROLL-1', drawnOnAccountId: I.accounts['1201'], amount: '800000', issueDate: today
    });
    expect(s.status).toBe(200);
    const roll = await finance('POST', `/api/finance/securities/${s.body.id}/events`, { kind: 'rolled_over', newChequeNo: 'SC-ROLL-2', newChequeDate: '2027-03-31', amount: '900000' });
    expect(roll.status).toBe(200);
    const row = (await ownerQuery('select bank_ref_no, amount, cheque_date::text from securities where id = $1', [s.body.id]))[0];
    expect(row).toMatchObject({ bank_ref_no: 'SC-ROLL-2', amount: '900000.00', cheque_date: '2027-03-31' });
    expect((await finance('POST', `/api/finance/securities/${s.body.id}/events`, { kind: 'bounced' })).status).toBe(422); // needs a reason
    expect((await finance('POST', `/api/finance/securities/${s.body.id}/events`, { kind: 'bounced', note: 'Signature mismatch' })).status).toBe(200);
    expect((await ownerQuery('select status from securities where id = $1', [s.body.id]))[0].status).toBe('bounced');
  });

  it('the ATL status of a company is recorded; unchecked companies are flagged', async () => {
    const alerts0 = await finance('GET', '/api/finance/alerts');
    expect(alerts0.body.some((a: any) => a.key === `atl-${I.parties.S002}`)).toBe(true);
    expect((await procure('PUT', `/api/purchases/companies/${I.parties.S002}/atl`, { status: 'active' })).status).toBe(200);
    const alerts1 = await finance('GET', '/api/finance/alerts');
    expect(alerts1.body.some((a: any) => a.key === `atl-${I.parties.S002}`)).toBe(false);
  });
});

describe('owner views', () => {
  it('the dashboard compares each period with the one before and lists top products', async () => {
    const d = await owner('GET', '/api/dashboard');
    expect(d.status).toBe(200);
    expect(d.body.periods.map((p: any) => p.period)).toEqual(['today', 'week', 'month', 'year']);
    expect(d.body.topProducts.length).toBeGreaterThan(0);
    expect(d.body.chequesInHand).toBeDefined();
    expect(d.body.fbr.mode).toBe('practice');
  });

  it('books health checks each sub-ledger against the general ledger', async () => {
    const h = await accounts('GET', '/api/reports/books-health');
    expect(h.status).toBe(200);
    const by = Object.fromEntries(h.body.checks.map((x: any) => [x.key, x]));
    expect(by.trial_balance.ok).toBe(true);
    expect(by.receivables.ok).toBe(true);
    expect(by.cash_in_transit.ok).toBe(true);
    expect(by.cheques.ok).toBe(true);
  });

  it('any report can be saved as a real Excel file', async () => {
    const r = await t.app.inject({
      method: 'POST', url: '/api/reports/xlsx', headers: { authorization: `Bearer ${await login(t.app, 'accounts')}` },
      payload: { title: 'Aging', columns: [{ key: 'name', label: 'Customer' }, { key: 'amount', label: 'Amount', money: true }], rows: [{ name: 'A', amount: '1200.50' }] }
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('spreadsheetml');
    expect(r.rawPayload.subarray(0, 2).toString()).toBe('PK');
  });
});

describe('FBR digital invoicing', () => {
  it('lists what is missing before invoices can be reported', async () => {
    const s = await accounts('GET', '/api/fbr/status');
    expect(s.status).toBe(200);
    expect(s.body.mode).toBe('practice');
    expect(s.body.problems.length).toBeGreaterThan(0);
    expect((await sales1('GET', '/api/fbr/status')).status).toBe(403);
    expect((await auditor('PUT', '/api/fbr/firm', { ntn: '1234567' })).status).toBe(403);
  });

  it('a dispatch is reported straight away once the tax details are in, and never twice', async () => {
    // GST at 18% (the seeded rates are 0 until the team confirms them).
    expect((await accounts('PUT', '/api/tax-rates/sales_gst', { rateFiler: '18', rateNonFiler: '18', active: true })).status).toBe(200);
    // A dispatch before the details are in is held with the reasons.
    const first = await approvedOg('C004', 10);
    const l1 = await owner('GET', `/api/ogs/${first}`);
    const d1 = await dist('POST', `/api/ogs/${first}/dispatches`, truck({ truckNo: 'FBR-1', lines: [{ ogLineId: Number(l1.body.lines[0].id), bags: 10 }] }));
    expect(d1.status).toBe(200);
    expect(d1.body.fbr.status).toBe('error');
    expect(d1.body.fbr.error).toMatch(/HS code/);

    expect((await accounts('PUT', '/api/fbr/firm', { ntn: '1234567', address: 'Grain Market, Sahiwal', province: 'PUNJAB' })).status).toBe(200);
    expect((await accounts('PUT', `/api/fbr/products/${I.products['SONA-U']}`, { hsCode: '3102.1000', fbrUom: 'KG', fbrRate: '18%' })).status).toBe(200);
    expect((await accounts('PUT', `/api/fbr/products/${I.products['SONA-U']}`, { hsCode: '31021000' })).status).toBe(400);
    expect((await accounts('PUT', `/api/fbr/parties/${I.parties.C004}`, { taxNo: '3520112345671', province: 'PUNJAB', address: 'Okara', stRegistered: true })).status).toBe(200);
    expect((await accounts('PUT', `/api/fbr/parties/${I.parties.C004}`, { taxNo: '123', province: 'PUNJAB', stRegistered: true })).status).toBe(400);

    // The held one goes now.
    const again = await accounts('POST', `/api/fbr/invoices/${d1.body.invoiceId}/submit`, {});
    expect(again.body.status).toBe('valid');
    expect(again.body.fbrInvoiceNo).toMatch(/^PRACTICE-1234567-/);

    const second = await approvedOg('C004', 5);
    const l2 = await owner('GET', `/api/ogs/${second}`);
    const d2 = await dist('POST', `/api/ogs/${second}/dispatches`, truck({ truckNo: 'FBR-2', lines: [{ ogLineId: Number(l2.body.lines[0].id), bags: 5 }] }));
    expect(d2.body.fbr.status).toBe('valid');
    const p = await accounts('GET', `/api/fbr/invoices/${d2.body.invoiceId}/payload`);
    expect(p.body.problems).toEqual([]);
    expect(p.body.payload).toMatchObject({ invoiceType: 'Sale Invoice', sellerNTNCNIC: '1234567', sellerProvince: 'PUNJAB', buyerRegistrationType: 'Registered', buyerNTNCNIC: '3520112345671' });
    expect(p.body.payload.items[0]).toMatchObject({ hsCode: '3102.1000', uoM: 'KG', quantity: 250, rate: '18%', valueSalesExcludingST: 22500, extraTax: '' });
    expect(p.body.payload.scenarioId).toBeUndefined();

    const resend = await accounts('POST', `/api/fbr/invoices/${d2.body.invoiceId}/submit`, {});
    expect(resend.body.alreadySent).toBe(true);
    await expect(ownerQuery("update fbr_submissions set fbr_invoice_no = 'X' where sale_invoice_id = $1", [d2.body.invoiceId])).rejects.toThrow(/already reported/);
    expect(p.body.payload.items[0].salesTaxApplicable).toBe(4050);
    expect(p.body.payload.items[0].totalValues).toBe(26550);
    const list = await accounts('GET', '/api/fbr/invoices?status=valid');
    expect(list.body.some((x: any) => String(x.id) === String(d2.body.invoiceId))).toBe(true);
    // An FBR rate with no tax charged is caught before it reaches FBR.
    await accounts('PUT', '/api/tax-rates/sales_gst', { rateFiler: '0', rateNonFiler: '0', active: true });
    const third = await approvedOg('C004', 2);
    const l3 = await owner('GET', `/api/ogs/${third}`);
    const d3 = await dist('POST', `/api/ogs/${third}/dispatches`, truck({ truckNo: 'FBR-3', lines: [{ ogLineId: Number(l3.body.lines[0].id), bags: 2 }] }));
    expect(d3.body.fbr.status).toBe('error');
    expect(d3.body.fbr.error).toMatch(/no sales tax was charged/);
  });

  it('reads PRAL answers: valid, invalid with item errors, refused token, server down', () => {
    expect(readFbrResponse(200, { invoiceNumber: '7000007DI1747119701593', dated: '2025-05-13 12:01:41', validationResponse: { statusCode: '00', status: 'Valid', error: '' } }))
      .toMatchObject({ status: 'valid', fbrInvoiceNo: '7000007DI1747119701593' });
    const bad = readFbrResponse(200, { validationResponse: { statusCode: '01', status: 'Invalid', errorCode: '0052', error: 'Provide proper HS Code', invoiceStatuses: [{ itemSNo: '1', statusCode: '01', errorCode: '0046', error: 'Provide rate.' }] } });
    expect(bad.status).toBe('invalid');
    expect(bad.error).toContain('0052: Provide proper HS Code');
    expect(bad.error).toContain('Item 1: 0046 Provide rate.');
    expect(readFbrResponse(401, null).status).toBe('error');
    expect(readFbrResponse(500, null).error).toMatch(/server failed/);
  });

  it('sends to the sandbox gateway with the token and never throws on a network failure', async () => {
    const payload = { invoiceType: 'Sale Invoice', items: [] } as unknown as FbrPayload;
    let seen: { url: string; auth: string } | null = null;
    const ok = await sendToFbr('sandbox', 'tok-123', payload, { id: '1', invoiceNo: 'SI-1' }, async (url, init) => {
      seen = { url, auth: init.headers.Authorization! };
      return { status: 200, json: async () => ({ invoiceNumber: 'SB-1', dated: 'x', validationResponse: { statusCode: '00', status: 'Valid' } }) };
    });
    expect(ok.status).toBe('valid');
    expect(seen).toEqual({ url: 'https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata_sb', auth: 'Bearer tok-123' });
    const down = await sendToFbr('production', 'tok', payload, { id: '1', invoiceNo: 'SI-1' }, async () => { throw new Error('ECONNREFUSED'); });
    expect(down).toMatchObject({ status: 'error', error: expect.stringMatching(/Could not reach FBR/) });
  });

  it('splits taxes over lines to the paisa', () => {
    expect(spread(1000n, [1n, 1n, 1n])).toEqual([333n, 333n, 334n]);
    expect(spread(0n, [5n, 5n])).toEqual([0n, 0n]);
  });

  it('a practice system can never send to FBR; a live mode needs the token', () => {
    const base = { DATABASE_URL: 'postgres://x', TRIAL_MODE: 'true' };
    expect(loadConfig(base).FBR_MODE).toBe('practice');
    expect(() => loadConfig({ ...base, FBR_MODE: 'production', FBR_TOKEN: 'x'.repeat(30) })).toThrow(/must not send invoices to FBR/);
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', FBR_MODE: 'sandbox' })).toThrow(/needs FBR_TOKEN/);
    expect(loadConfig({ DATABASE_URL: 'postgres://x' }).FBR_MODE).toBe('off');
  });
});
