// Demo data for development and testing. Every name and number here is invented.
// Refuses to run in production or on a database that already has users.
import pg from 'pg';
import { hashPassword } from '../auth.js';
import { loadDotEnv } from '../env-file.js';
import { addPracticeData } from './practice.js';

loadDotEnv();

export const DEMO_PASSWORD = 'Demo-Pass-2026';

export const DEMO_USERS = [
  { username: 'owner', fullName: 'Demo Owner', role: 'owner' },
  { username: 'accounts', fullName: 'Demo Accounts', role: 'accounts' },
  { username: 'accounts2', fullName: 'Demo Accounts Two', role: 'accounts' },
  { username: 'sales1', fullName: 'Demo Sales Rep One', role: 'sales' },
  { username: 'sales2', fullName: 'Demo Sales Rep Two', role: 'sales' },
  { username: 'dist', fullName: 'Demo Distribution', role: 'distribution' },
  { username: 'procure', fullName: 'Demo Procurement', role: 'procurement' },
  { username: 'finance', fullName: 'Demo Finance', role: 'finance' },
  { username: 'auditor', fullName: 'Demo Auditor', role: 'auditor' },
  { username: 'admin', fullName: 'Demo Admin', role: 'admin' }
] as const;

/**
 * Practice system only: easy passwords the owners asked for (8 Dec 2026), the role's name and 12345678,
 * e.g. sales1 and sales2 -> sales12345678, accounts2 -> accounts12345678. Never for real data.
 */
export const practicePassword = (username: string) => `${username.replace(/\d+$/, '')}12345678`;

export async function seed(url: string, opts: { date: string; log?: (s: string) => void; password?: string; practice?: boolean; practicePasswords?: boolean } = { date: '2026-10-01' }) {
  const log = opts.log ?? console.log;
  if (process.env.NODE_ENV === 'production' && process.env.TRIAL_MODE !== 'true') throw new Error('Refusing to load demo data in production');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const existing = await c.query('select count(*)::int as n from users');
    if (existing.rows[0].n > 0) throw new Error('Database already has users; seed only runs on an empty database');
    await c.query('begin');
    await c.query("select set_config('TimeZone', 'Asia/Karachi', true)");

    const firm = (await c.query("insert into firms(code, name) values ('AKB','AKB Group (demo)') returning id")).rows[0].id;

    const branches: Record<string, number> = {};
    for (const [code, en, ur, kind] of [
      ['PK', 'PK Godown', 'پی کے گودام', 'godown'],
      ['SWL', 'Sahiwal', 'ساہیوال', 'godown'],
      ['MUL', 'Multan', 'ملتان', 'godown'],
      ['BWP', 'Bahawalpur', 'بہاولپور', 'godown'],
      ['FSD', 'Faisalabad', 'فیصل آباد', 'godown'],
      ['HO', 'Head office', 'ہیڈ آفس', 'office']
    ] as const) {
      branches[code] = (await c.query('insert into branches(firm_id, code, name_en, name_ur, kind) values ($1,$2,$3,$4,$5) returning id', [firm, code, en, ur, kind])).rows[0].id;
    }

    const pwShared = await hashPassword(opts.password ?? DEMO_PASSWORD);
    const users: Record<string, number> = {};
    for (const u of DEMO_USERS) {
      const pw = opts.practicePasswords ? await hashPassword(practicePassword(u.username)) : pwShared;
      users[u.username] = (
        await c.query(
          'insert into users(username, full_name, role_code, password_hash, must_change_pw) values ($1,$2,$3,$4,false) returning id',
          [u.username, u.fullName, u.role, pw]
        )
      ).rows[0].id;
    }

    // Bank accounts under 1200.
    const bankParent = (await c.query("select id from accounts where code = '1200'")).rows[0].id;
    const banks: Record<string, number> = {};
    for (const [code, bank, no] of [
      ['1201', 'Allied Bank', '0011-0098-2231'],
      ['1202', 'Meezan Bank', '0230-0101-7766'],
      ['1203', 'Bank Alfalah', '1190-0045-8823'],
      ['1204', 'Habib Metro', '0067-2290-1104'],
      ['1205', 'Faysal Bank', '0402-7781-0012']
    ] as const) {
      const id = (await c.query("insert into accounts(code, name, type, parent_id, control) values ($1,$2,'asset',$3,'bank') returning id", [code, `${bank} ${no.slice(0, 4)}`, bankParent])).rows[0].id;
      await c.query('insert into bank_accounts(account_id, bank_name, account_title, account_no) values ($1,$2,$3,$4)', [id, bank, 'AKB Group (demo)', no]);
      banks[code] = id;
    }

    const products: Record<string, number> = {};
    for (const [code, en, ur, mk, nut, floor] of [
      ['SONA-U', 'Sona Urea', 'سونا یوریا', 'Fauji (FFC)', 'urea', '4400'],
      ['SARS-U', 'Sarsabz Urea', 'سرسبز یوریا', 'Fatima', 'urea', '4350'],
      ['ENG-U', 'Engro Urea', 'اینگرو یوریا', 'Engro', 'urea', '4380'],
      ['FFC-DAP', 'FFC DAP', 'ایف ایف سی ڈی اے پی', 'Fauji (FFC)', 'DAP', '11850'],
      ['SARS-NP', 'Sarsabz NP', 'سرسبز این پی', 'Fatima', 'NP', '8900'],
      ['BS-U', 'Babbar Sher Urea', 'ببر شیر یوریا', 'Pakarab', 'urea', '4300'],
      ['CAN', 'CAN', 'کین', 'Pakarab', 'CAN', '4950']
    ] as const) {
      products[code] = (await c.query('insert into products(code, name_en, name_ur, manufacturer, nutrient, floor_price) values ($1,$2,$3,$4,$5,$6) returning id', [code, en, ur, mk, nut, floor])).rows[0].id;
    }

    const parties: Record<string, number> = {};
    const customers = [
      ['C001', 'Yousaf Traders', 'یوسف ٹریڈرز', 'Lahore', '6000000', 'sales1'],
      ['C002', 'Saad Green Agri Mall', 'سعد گرین ایگری مال', 'Aminabad', '2000000', 'sales1'],
      ['C003', 'Haji Noor Adda Arooti', 'حاجی نور اڈا آڑھتی', 'Chishtian', '1000000', 'sales1'],
      ['C004', 'Kissan Dost Traders', 'کسان دوست ٹریڈرز', 'Sahiwal', '1500000', 'sales1'],
      ['C005', 'Al-Rehman Agro', 'الرحمان ایگرو', 'Bahawalpur', '12000000', 'sales2'],
      ['C006', 'Malik Fertilizer House', 'ملک فرٹیلائزر ہاؤس', 'Rahim Yar Khan', '12000000', 'sales2'],
      ['C007', 'Chaudhry Khad Store', 'چوہدری کھاد سٹور', 'Multan', '3000000', 'sales2']
    ] as const;
    for (const [code, en, ur, city, limit, rep] of customers) {
      parties[code] = (
        await c.query(
          "insert into parties(code, kind, name_en, name_ur, city, credit_limit, credit_days, rep_user_id) values ($1,'customer',$2,$3,$4,$5,30,$6) returning id",
          [code, en, ur, city, limit, users[rep]]
        )
      ).rows[0].id;
    }
    for (const [code, kind, en] of [
      ['S001', 'supplier', 'Fatima Fertilizer'],
      ['S002', 'supplier', 'Fauji Fertilizer (FFC)'],
      ['S003', 'supplier', 'Engro Fertilizers'],
      ['S004', 'supplier', 'Pakarab Fertilizers'],
      ['T001', 'transporter', 'Al-Madina Goods Transport'],
      ['T002', 'transporter', 'Bismillah Cargo Service']
    ] as const) {
      parties[code] = (await c.query('insert into parties(code, kind, name_en) values ($1,$2,$3) returning id', [code, kind, en])).rows[0].id;
    }

    // Opening stock.
    // Stock held away from AKB's own godowns: at a company plant, and at a customer's warehouse (amanat).
    branches.CS001 = (await c.query(
      "insert into branches(firm_id, code, name_en, kind, city, party_id) values ($1,'CS001','Engro Daharki Plant','company_site','Daharki',$2) returning id",
      [firm, parties.S003]
    )).rows[0].id;
    branches.AM001 = (await c.query(
      "insert into branches(firm_id, code, name_en, kind, city, party_id) values ($1,'AM001',$2,'amanat','Lahore',$3) returning id",
      [firm, 'Yousaf Traders warehouse (amanat)', parties.C001]
    )).rows[0].id;

    const opening: [string, string, number][] = [
      ['ENG-U', 'CS001', 2500], ['SONA-U', 'AM001', 350],
      ['SONA-U', 'PK', 4200], ['SONA-U', 'SWL', 3100], ['SONA-U', 'MUL', 2600], ['SONA-U', 'BWP', 1800], ['SONA-U', 'FSD', 2900],
      ['SARS-U', 'PK', 3800], ['SARS-U', 'SWL', 1200], ['SARS-U', 'MUL', 2200], ['SARS-U', 'FSD', 2400],
      ['ENG-U', 'PK', 2100], ['ENG-U', 'SWL', 900], ['ENG-U', 'BWP', 1300], ['ENG-U', 'FSD', 1700],
      ['FFC-DAP', 'PK', 1600], ['FFC-DAP', 'SWL', 2400], ['FFC-DAP', 'MUL', 1100], ['FFC-DAP', 'FSD', 1200],
      ['SARS-NP', 'PK', 900], ['SARS-NP', 'SWL', 600], ['SARS-NP', 'BWP', 500],
      ['BS-U', 'PK', 1200], ['BS-U', 'SWL', 800], ['BS-U', 'BWP', 400],
      ['CAN', 'PK', 600], ['CAN', 'SWL', 450], ['CAN', 'MUL', 300]
    ];
    for (const [p, b, bags] of opening) {
      await c.query(
        "insert into stock_movements(business_date, kind, product_id, branch_id, bags, ref_type, ref_id, note, created_by) values ($1,'opening',$2,$3,$4,'opening','OPENING','Opening stock (demo)',$5)",
        [opts.date, products[p], branches[b], bags, users.admin]
      );
    }

    // Opening balances: cash, banks, and a few customers who already owe money.
    const acc = async (code: string) => (await c.query('select id from accounts where code = $1', [code])).rows[0].id as number;
    const entry = (await c.query(
      "insert into journal_entries(firm_id, business_date, narration, source_type, status, created_by, approved_by, approved_at) values ($1,$2,'Opening balances (demo)','opening','posted',$3,$3,now()) returning id",
      [firm, opts.date, users.admin]
    )).rows[0].id;
    const lines: [number, string, string, number | null][] = [
      [await acc('1101'), '625000.00', '0', null],
      [banks['1201']!, '21455300.00', '0', null],
      [banks['1202']!, '3434450.00', '0', null],
      [banks['1203']!, '10244900.00', '0', null],
      [banks['1204']!, '4118600.00', '0', null],
      [banks['1205']!, '8620150.00', '0', null],
      [await acc('1300'), '2850000.00', '0', parties.C001!],
      [await acc('1300'), '640000.00', '0', parties.C002!],
      [await acc('1300'), '1250000.00', '0', parties.C005!]
    ];
    let total = 0;
    let n = 1;
    for (const [a, d, cr, party] of lines) {
      await c.query('insert into journal_lines(entry_id, line_no, account_id, debit, credit, party_id) values ($1,$2,$3,$4,$5,$6)', [entry, n++, a, d, cr, party]);
      total += Number(d);
    }
    await c.query('insert into journal_lines(entry_id, line_no, account_id, debit, credit) values ($1,$2,$3,0,$4)', [entry, n, await acc('3300'), total.toFixed(2)]);

    // Sale points, dealer codes and one open company order (no postings, so balances above are unchanged).
    const salePoints: Record<string, number> = {};
    for (const [key, en, ur, district, rep] of [
      ['LHR', 'Lahore', 'لاہور', 'Lahore', 'sales1'],
      ['CHS', 'Chishtian', 'چشتیاں', 'Bahawalnagar', 'sales1'],
      ['BWP', 'Bahawalpur', 'بہاولپور', 'Bahawalpur', 'sales2'],
      ['MUL', 'Multan', 'ملتان', 'Multan', 'sales2']
    ] as const) {
      salePoints[key] = (await c.query(
        'insert into sale_points(name_en, name_ur, district, rep_user_id) values ($1,$2,$3,$4) returning id', [en, ur, district, users[rep]]
      )).rows[0].id;
    }
    for (const [cust, sp] of [['C001', 'LHR'], ['C003', 'CHS'], ['C005', 'BWP'], ['C006', 'BWP'], ['C007', 'MUL']] as const) {
      await c.query('update parties set sale_point_id = $2 where id = $1', [parties[cust], salePoints[sp]]);
    }
    // Agencies: each keeps its own dealer codes, bank accounts, facilities and guarantees. Names are made up.
    await c.query("update firms set legal_name = 'AKB Group (demo)', ntn = '0000001-1', address = 'Demo Road, Sahiwal' where id = $1", [firm]);
    const firm2 = (await c.query(
      "insert into firms(code, name, legal_name, ntn, strn, address) values ('AG2','Second Agency (demo)','Second Agency Traders (demo)','0000002-2','00-00-0000-002-02','Demo Market, Okara') returning id"
    )).rows[0].id;
    await c.query("update accounts set firm_id = $1 where control in ('cash','bank') and code <> '1202'", [firm]);
    await c.query("update accounts set firm_id = $1 where code = '1202'", [firm2]);

    const dealerCodes: Record<string, number> = {};
    for (const [key, sup, code, title, district, f] of [
      ['FFC-SWL', 'S002', '2130004749', 'FFC SWL CC# 2130004749', 'Sahiwal', firm],
      ['FFC-MUL', 'S002', '2130005120', 'FFC MUL CC# 2130005120', 'Multan', firm],
      ['FAT-SWL', 'S001', 'FF-88231', 'Fatima SWL FF-88231', 'Sahiwal', firm2],
      ['ENG-DHK', 'S003', 'EN-40177', 'Engro Daharki EN-40177', 'Ghotki', firm]
    ] as const) {
      dealerCodes[key] = (await c.query(
        'insert into dealer_codes(firm_id, supplier_id, code, title, district, created_by) values ($1,$2,$3,$4,$5,$6) returning id',
        [f, parties[sup], code, title, district, users.admin]
      )).rows[0].id;
    }

    // Bank facilities and securities given to companies (amounts and numbers are made up).
    const bank = async (code: string) => (await c.query('select id from banks where code = $1', [code])).rows[0].id as number;
    const borrowings = (await c.query("select id from accounts where code = '2200'")).rows[0].id;
    const facilityAccount = async (code: string, name: string, f: number) =>
      (await c.query("insert into accounts(code, name, type, parent_id, postable, firm_id) values ($1,$2,'liability',$3,true,$4) returning id", [code, name, borrowings, f])).rows[0].id as number;
    const facility = async (f: number, b: string, kind: string, title: string, limit: string, extra: Record<string, unknown> = {}) => {
      const r = await c.query(
        `insert into bank_facilities(firm_id, bank_id, kind, title, offer_letter_ref, sanctioned_limit, account_id, start_date, expiry_date,
                                     tenor_days, kibor_pct, spread_pct, bg_commission_pct, terms, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,current_date - 200,current_date + $8::int,$9,$10,$11,$12,$13,$14) returning id`,
        [f, await bank(b), kind, title, extra.fol ?? null, limit, extra.account ?? null, extra.expiresIn ?? 365, extra.tenor ?? null,
          extra.kibor ?? null, extra.spread ?? null, extra.commission ?? null, extra.terms ?? null, users.admin]
      );
      await c.query("insert into facility_limit_changes(facility_id, effective_date, new_limit, note, created_by) values ($1, current_date - 200, $2, 'Sanctioned', $3)", [r.rows[0].id, limit, users.admin]);
      return r.rows[0].id as number;
    };
    const hblBg = await facility(firm, 'HBL', 'bg_line', 'HBL BG line', '50000000.00', { fol: 'FOL-DEMO-01', expiresIn: 150, commission: '0.2000' });
    await facility(firm, 'MCB', 'rf', 'MCB Running finance', '20000000.00',
      { account: await facilityAccount('2201', 'MCB Running finance (AKB)', firm), expiresIn: 25, kibor: '11.5000', spread: '1.5000' });
    await facility(firm, 'BAHL', 'dcf', 'BAHL DCF', '30000000.00',
      { account: await facilityAccount('2202', 'BAHL DCF (AKB)', firm), expiresIn: 300, tenor: 30, kibor: '11.5000', spread: '2.0000',
        terms: 'Company credit 30 days; bank allows up to 60. Early repayment may waive markup.' });
    const mebBg = await facility(firm2, 'MEBL', 'bg_line', 'Meezan BG line', '10000000.00', { expiresIn: 400, commission: '0.2500' });

    const security = async (vals: Record<string, unknown>) => {
      const r = await c.query(
        `insert into securities(firm_id, kind, supplier_id, dealer_code_id, facility_id, bank_id, bank_ref_no, company_ref_no, cheque_pool_no,
                                drawn_on_account_id, amount, margin_pct, issue_date, expiry_date, credit_days, revolving, commission_pct, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,current_date - $13::int,current_date + $14::int,$15,true,$16,$17) returning id`,
        [vals.firm, vals.kind, vals.supplier, vals.dc ?? null, vals.facility ?? null, vals.bank ?? null, vals.ref ?? null, vals.companyRef ?? null,
          vals.pool ?? null, vals.drawnOn ?? null, vals.amount, vals.margin ?? null, vals.issuedAgo ?? 300, vals.expiresIn ?? null,
          vals.credit ?? null, vals.commission ?? null, users.admin]
      );
      await c.query(
        "insert into security_events(security_id, kind, event_date, amount, to_dealer_code_id, created_by) values ($1,'issued',current_date - $2::int,$3,$4,$5)",
        [r.rows[0].id, vals.issuedAgo ?? 300, vals.amount, vals.dc ?? null, users.admin]
      );
      return r.rows[0].id as number;
    };
    const ffcBg = await security({
      firm, kind: 'bg', supplier: parties.S002, dc: dealerCodes['FFC-SWL'], facility: hblBg, ref: 'HBL-BG-DEMO-101', companyRef: '24832',
      pool: '9711', amount: '20000000.00', margin: '10.00', expiresIn: 45, credit: 30, commission: '0.2000'
    });
    await c.query(
      "insert into security_events(security_id, kind, event_date, amount, note, created_by) values ($1,'margin_in',current_date - 299,'2000000.00','Lien of 10% held by the bank',$2)",
      [ffcBg, users.admin]
    );
    await security({
      firm, kind: 'security_cheque', supplier: parties.S003, dc: dealerCodes['ENG-DHK'], ref: 'CHQ-500101', amount: '5000000.00',
      drawnOn: (await c.query("select id from accounts where code = '1201'")).rows[0].id, credit: 30, issuedAgo: 60, expiresIn: null
    });
    await security({
      firm: firm2, kind: 'bg', supplier: parties.S001, dc: dealerCodes['FAT-SWL'], facility: mebBg, ref: 'MEB-BG-DEMO-7', amount: '8000000.00',
      margin: '25.00', expiresIn: 200, credit: 60, issuedAgo: 100
    });

    await c.query(
      `insert into company_orders(order_no, company_order_no, order_date, firm_id, dealer_code_id, supplier_id, product_id, location_id,
                                  bags, rate, bg_charge_per_bag, credit_days, note, created_by, security_id, payment_mode)
       values (next_doc_no('PO',$1),'CO-77120',$1,$2,$3,$4,$5,$6,2000,'4250.00','12.00',30,'Demo order',$7,$8,'bg')`,
      [opts.date, firm, dealerCodes['FFC-SWL'], parties.S002, products['SONA-U'], branches.SWL, users.admin, ffcBg]
    );

    await c.query("insert into audit_log(user_id, action, entity, entity_id, detail) values ($1,'seed','database',null,'{\"demo\":true}')", [users.admin]);
    // Practice OGs and BG-backed company orders, for the trial and local copies (not the test database).
    if (opts.practice) {
      const p = await addPracticeData(c, opts.date);
      log(`Added ${p.ogs.length} practice OGs and ${p.companyOrders.length} practice company orders`);
    }
    await c.query('commit');
    log(`Seeded demo data. Sign in as owner / ${opts.practicePasswords ? practicePassword('owner') : opts.password ? '(the trial password)' : DEMO_PASSWORD} (other users: ${DEMO_USERS.map((u) => u.username).join(', ')})`);
    return { firm, branches, users, products, parties, banks };
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    await c.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.env.NODE_ENV === 'production') {
    console.error('Refusing to load demo data in production');
    process.exit(1);
  }
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    console.error('Set MIGRATION_DATABASE_URL (the akb_owner connection)');
    process.exit(1);
  }
  const date = process.env.SEED_DATE ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
  seed(url, { date, practice: true, practicePasswords: true }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
