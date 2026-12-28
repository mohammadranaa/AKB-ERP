// FBR digital invoicing through PRAL's DI API (Technical Specification for DI API v1.12).
// Each sale invoice (SI, one per dispatch) is posted as a "Sale Invoice"; FBR answers with its own invoice number,
// which is printed on the invoice with a QR code and the Digital Invoicing logo.
//   practice   : nothing leaves the server; a made-up PRACTICE- number is issued (trial system, training)
//   sandbox    : PRAL's test gateway, with the scenario id
//   production : the live gateway; a valid invoice can never be sent again
import type { Db } from '../db.js';
import { many, maybeOne } from '../db.js';
import { rule } from '../lib/errors.js';
import { fromPaisa, toPaisa } from '../lib/money.js';

export type FbrMode = 'off' | 'practice' | 'sandbox' | 'production';

export const FBR_URLS = {
  sandbox: {
    post: 'https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata_sb',
    validate: 'https://gw.fbr.gov.pk/di_data/v1/di/validateinvoicedata_sb'
  },
  production: {
    post: 'https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata',
    validate: 'https://gw.fbr.gov.pk/di_data/v1/di/validateinvoicedata'
  }
} as const;

export const PROVINCES = [
  'PUNJAB', 'SINDH', 'KHYBER PAKHTUNKHWA', 'BALOCHISTAN', 'CAPITAL TERRITORY', 'GILGIT BALTISTAN', 'AZAD JAMMU AND KASHMIR'
] as const;

export const DEFAULT_SALE_TYPE = 'Goods at Standard Rate (default)';

export interface FbrItem {
  hsCode: string;
  productDescription: string;
  rate: string;
  uoM: string;
  quantity: number;
  totalValues: number;
  valueSalesExcludingST: number;
  fixedNotifiedValueOrRetailPrice: number;
  salesTaxApplicable: number;
  salesTaxWithheldAtSource: number;
  extraTax: string;
  furtherTax: number;
  sroScheduleNo: string;
  fedPayable: number;
  discount: number;
  saleType: string;
  sroItemSerialNo: string;
}

export interface FbrPayload {
  invoiceType: 'Sale Invoice' | 'Debit Note';
  invoiceDate: string;
  sellerNTNCNIC: string;
  sellerBusinessName: string;
  sellerProvince: string;
  sellerAddress: string;
  buyerNTNCNIC: string;
  buyerBusinessName: string;
  buyerProvince: string;
  buyerAddress: string;
  buyerRegistrationType: 'Registered' | 'Unregistered';
  invoiceRefNo: string;
  scenarioId?: string;
  items: FbrItem[];
}

const num = (p: bigint) => Number(fromPaisa(p));
const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

/** Split a whole-dispatch amount over lines in proportion to their value; the last line takes the rounding. */
export function spread(total: bigint, weights: bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum === 0n) return weights.map((_, i) => (i === weights.length - 1 ? total : 0n));
  let used = 0n;
  return weights.map((w, i) => {
    if (i === weights.length - 1) return total - used;
    const share = (total * w) / sum;
    used += share;
    return share;
  });
}

const fmtRate = (r: string) => `${Number(r)}%`;

/**
 * Build the FBR JSON for one sale invoice and list anything missing that FBR would reject.
 * Goods value and discount come from the dispatch; GST and further tax from the taxes posted on it.
 * Freight charged to the customer is a separate service and is not part of the goods lines.
 */
export async function buildFbrInvoice(
  c: Db,
  saleInvoiceId: string,
  firmCode: string,
  mode: FbrMode,
  scenarioId: string
): Promise<{ payload: FbrPayload; problems: string[]; invoiceNo: string }> {
  const h = await maybeOne<{
    invoice_no: string; invoice_date: string; dispatch_id: string; discount_value: string;
    party_name: string; tax_no: string | null; p_address: string | null; city: string | null; p_province: string | null; p_registered: boolean;
  }>(
    c,
    `select si.invoice_no, si.invoice_date, d.id as dispatch_id, d.discount_value,
            p.name_en as party_name, p.tax_no, p.address as p_address, p.city, p.province as p_province, p.st_registered as p_registered
       from sale_invoices si join dispatches d on d.id = si.dispatch_id join ogs o on o.id = d.og_id
       join parties p on p.id = o.customer_id where si.id = $1`,
    [saleInvoiceId]
  );
  if (!h) throw rule('Sale invoice not found');
  const firm = await maybeOne<{ name: string; legal_name: string | null; ntn: string | null; address: string | null; province: string | null }>(
    c, 'select name, legal_name, ntn, address, province from firms where code = $1', [firmCode]);
  const lines = await many<{
    product_id: number; name_en: string; bags: number; rate: string; bag_kg: string | null; hs_code: string | null; fbr_uom: string | null;
    fbr_sale_type: string | null; fbr_rate: string | null; sro_schedule_no: string | null; sro_item_serial_no: string | null;
  }>(
    c,
    `select pr.id as product_id, pr.name_en, dl.bags, ol.rate, pr.bag_kg::text as bag_kg, pr.hs_code, pr.fbr_uom, pr.fbr_sale_type, pr.fbr_rate,
            pr.sro_schedule_no, pr.sro_item_serial_no
       from dispatch_lines dl join og_lines ol on ol.id = dl.og_line_id join products pr on pr.id = dl.product_id
      where dl.dispatch_id = $1 order by dl.id`,
    [h.dispatch_id]
  );
  const taxes = await many<{ tax_code: string; rate: string; amount: string }>(
    c, 'select tax_code, rate::text as rate, amount from dispatch_taxes where dispatch_id = $1', [h.dispatch_id]);
  const problems: string[] = [];
  const sellerNtn = digits(firm?.ntn);
  if (!(sellerNtn.length === 7 || sellerNtn.length === 13)) problems.push("The agency's NTN (7 digits) or CNIC (13 digits) is missing: Setup lists › agencies");
  if (!firm?.province) problems.push("The agency's province is missing: Setup lists › agencies");
  if (!firm?.address) problems.push("The agency's address is missing: Setup lists › agencies");
  const buyerNtn = digits(h.tax_no);
  if (h.p_registered && !(buyerNtn.length === 7 || buyerNtn.length === 13)) {
    problems.push(`${h.party_name} is marked sales-tax registered but has no valid NTN or CNIC`);
  }
  if (buyerNtn && !(buyerNtn.length === 7 || buyerNtn.length === 13)) problems.push(`${h.party_name}'s NTN/CNIC must be 7 or 13 digits`);
  if (!h.p_province) problems.push(`${h.party_name}'s province is missing`);

  const value = lines.map((l) => toPaisa(l.rate) * BigInt(l.bags));
  const discounts = spread(toPaisa(h.discount_value), value);
  const gst = taxes.find((t) => t.tax_code === 'sales_gst');
  const further = taxes.find((t) => t.tax_code === 'sales_further');
  const gstShare = spread(gst ? toPaisa(gst.amount) : 0n, value);
  const furtherShare = spread(further ? toPaisa(further.amount) : 0n, value);

  const items: FbrItem[] = lines.map((l, i) => {
    if (!l.hs_code) problems.push(`${l.name_en} has no HS code: Products › FBR details`);
    if (!l.fbr_uom) problems.push(`${l.name_en} has no FBR unit of measure: Products › FBR details`);
    const rate = l.fbr_rate ?? (gst ? fmtRate(gst.rate) : null);
    if (!rate) problems.push(`${l.name_en} has no sales tax rate for FBR (no GST on this dispatch and none set on the product)`);
    if (rate && parseFloat(rate) > 0 && gstShare[i] === 0n) {
      problems.push(`${l.name_en}: FBR rate ${rate} but no sales tax was charged on this dispatch (set the GST rate on Tax rates, or the product's FBR rate)`);
    }
    const kg = /^kg$/i.test(l.fbr_uom ?? '') && l.bag_kg ? Number(l.bag_kg) * l.bags : null;
    const excl = value[i]! - discounts[i]!;
    return {
      hsCode: l.hs_code ?? '',
      productDescription: l.name_en,
      rate: rate ?? '',
      uoM: l.fbr_uom ?? '',
      quantity: kg ?? l.bags,
      totalValues: num(excl + gstShare[i]! + furtherShare[i]!),
      valueSalesExcludingST: num(excl),
      fixedNotifiedValueOrRetailPrice: 0,
      salesTaxApplicable: num(gstShare[i]!),
      salesTaxWithheldAtSource: 0,
      extraTax: '',
      furtherTax: num(furtherShare[i]!),
      sroScheduleNo: l.sro_schedule_no ?? '',
      fedPayable: 0,
      discount: num(discounts[i]!),
      saleType: l.fbr_sale_type ?? DEFAULT_SALE_TYPE,
      sroItemSerialNo: l.sro_item_serial_no ?? ''
    };
  });
  const payload: FbrPayload = {
    invoiceType: 'Sale Invoice',
    invoiceDate: h.invoice_date,
    sellerNTNCNIC: sellerNtn,
    sellerBusinessName: firm?.legal_name ?? firm?.name ?? '',
    sellerProvince: firm?.province ?? '',
    sellerAddress: firm?.address ?? '',
    buyerNTNCNIC: buyerNtn,
    buyerBusinessName: h.party_name,
    buyerProvince: h.p_province ?? '',
    buyerAddress: h.p_address ?? h.city ?? '',
    buyerRegistrationType: h.p_registered ? 'Registered' : 'Unregistered',
    invoiceRefNo: '',
    ...(mode === 'sandbox' ? { scenarioId } : {}),
    items
  };
  return { payload, problems: [...new Set(problems)], invoiceNo: h.invoice_no };
}

export interface FbrResult {
  status: 'valid' | 'invalid' | 'error';
  fbrInvoiceNo: string | null;
  dated: string | null;
  error: string | null;
  response: unknown;
}

/** Read PRAL's answer: statusCode "00" is valid; "01" invalid with an error code and message (per invoice or per item). */
export function readFbrResponse(httpStatus: number, body: unknown): FbrResult {
  if (httpStatus === 401) return { status: 'error', fbrInvoiceNo: null, dated: null, error: 'FBR refused the security token (401). Check FBR_TOKEN.', response: body };
  if (httpStatus >= 500) return { status: 'error', fbrInvoiceNo: null, dated: null, error: `FBR's server failed (${httpStatus}). Try again later.`, response: body };
  const b = (body ?? {}) as {
    invoiceNumber?: string; dated?: string;
    validationResponse?: { statusCode?: string; status?: string; errorCode?: string; error?: string;
      invoiceStatuses?: { itemSNo?: string; statusCode?: string; errorCode?: string; error?: string }[] | null };
  };
  const v = b.validationResponse;
  if (httpStatus === 200 && v?.statusCode === '00' && b.invoiceNumber) {
    return { status: 'valid', fbrInvoiceNo: b.invoiceNumber, dated: b.dated ?? null, error: null, response: body };
  }
  if (v) {
    const parts: string[] = [];
    if (v.error) parts.push(`${v.errorCode ? `${v.errorCode}: ` : ''}${v.error}`);
    for (const s of v.invoiceStatuses ?? []) {
      if (s.statusCode && s.statusCode !== '00' && s.error) parts.push(`Item ${s.itemSNo ?? '?'}: ${s.errorCode ? `${s.errorCode} ` : ''}${s.error}`);
    }
    return { status: 'invalid', fbrInvoiceNo: null, dated: null, error: parts.join(' · ') || `FBR marked the invoice ${v.status ?? 'invalid'}`, response: body };
  }
  return { status: 'error', fbrInvoiceNo: null, dated: null, error: `Unexpected answer from FBR (HTTP ${httpStatus})`, response: body };
}

export type FbrFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

/** Send the JSON to PRAL (or make up a practice number). Never throws: failures come back as status 'error'. */
export async function sendToFbr(
  mode: Exclude<FbrMode, 'off'>,
  token: string | undefined,
  payload: FbrPayload,
  ref: { id: string; invoiceNo: string },
  fetchFn: FbrFetch = fetch as unknown as FbrFetch
): Promise<FbrResult> {
  if (mode === 'practice') {
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const no = `PRACTICE-${payload.sellerNTNCNIC || '0000000'}-${stamp}-${ref.id}`;
    const response = { invoiceNumber: no, dated: new Date().toISOString(), validationResponse: { statusCode: '00', status: 'Valid', error: '' }, practice: true };
    return { status: 'valid', fbrInvoiceNo: no, dated: response.dated, error: null, response };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30_000);
  try {
    const r = await fetchFn(FBR_URLS[mode].post, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    let body: unknown = null;
    try { body = await r.json(); } catch { body = null; }
    return readFbrResponse(r.status, body);
  } catch (e) {
    const msg = (e as Error).name === 'AbortError' ? 'FBR did not answer within 30 seconds' : `Could not reach FBR: ${(e as Error).message}`;
    return { status: 'error', fbrInvoiceNo: null, dated: null, error: msg, response: null };
  } finally {
    clearTimeout(timer);
  }
}
