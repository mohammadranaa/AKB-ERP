# FBR digital invoicing

Every sale invoice (SI, one per dispatch) can be reported to FBR through PRAL's Digital Invoicing API
(Technical Specification for DI API v1.12). FBR answers with its own invoice number, which is printed on the
sale invoice with a QR code and the "FBR Digital Invoicing System" mark.

Sending invoices to FBR is a legal duty for sales-tax-registered sellers. It is the second exception to
"no company data to third-party services" (the first is AKB's own AWS account), and it is **off until the
owners switch it on**.

## Modes (`FBR_MODE`)

| Mode | What happens | Where |
|---|---|---|
| `off` (default) | Nothing is sent. | Real server until the owners decide |
| `practice` | A made-up `PRACTICE-…` number is issued; nothing leaves the server. The printed invoice says it is not a real FBR number. | The trial (default there), training |
| `sandbox` | Sent to PRAL's test gateway (`…/postinvoicedata_sb`) under `FBR_SCENARIO_ID` (default `SN001`). | Testing with PRAL before going live |
| `production` | Sent to the live gateway (`…/postinvoicedata`). A valid invoice can never be sent again. | Real server, after sandbox passes |

A `TRIAL_MODE` system refuses `sandbox` and `production` (it holds made-up data). `sandbox` and `production`
need `FBR_TOKEN`.

## Switching it on

1. **Register with PRAL** on IRIS › Digital Invoicing: technical contact, ERP details, and the server's **public
   IP address for whitelisting** (the AWS Elastic IP, or the office's fixed IP if the system runs in the office).
   PRAL only accepts calls from whitelisted addresses, so this cannot be done from the Vercel trial.
2. Copy the **security token** PRAL issues (valid 5 years) into `.env` on the server as `FBR_TOKEN`, set
   `FBR_MODE=sandbox`, and restart the API.
3. In the system, **Accounts › FBR invoicing**:
   - *Seller and products*: the agency's NTN (7 digits) or CNIC (13), STRN, province and address; for each
     product its HS code, FBR unit of measure, sale type, rate and SRO if reduced or exempt. Take these from
     FBR's lists or the tax adviser; FBR refuses codes it does not know.
   - *Customers*: NTN/CNIC, province, address and whether they are sales-tax registered.
4. Dispatch a few test orders. Each invoice is sent when the truck is dispatched; anything refused shows FBR's
   error code and message on the FBR screen. "What is sent" shows the exact JSON.
5. When PRAL confirms the sandbox scenarios, set `FBR_MODE=production` and restart. Use **Send all waiting from**
   to report invoices from the go-live date that were not sent.

## How the invoice is built

- Goods lines come from the dispatch: bags × OG rate, less the dispatch's share of the OG discount.
- Sales tax and further tax are the amounts posted on the dispatch, spread over its lines to the paisa.
- Freight charged to the customer is a separate service and is not sent as a goods line.
- Unit `KG` sends bags × bag weight; any other unit sends the number of bags.
- An invoice is checked before it is sent (NTN lengths, province, HS code, unit, rate, an FBR rate with no tax
  charged). If something is missing it is not sent and waits with the reasons.
- A failed send never undoes the dispatch. Retries happen from the FBR screen.

## Not done yet

- Debit notes (FBR's `Debit Note` type) for sales returns and price changes.
- Reading FBR's reference lists (HS codes, units, rates) into the system automatically; they are entered by hand.
- The official Digital Invoicing logo image from PRAL's document: the printed invoice shows the text mark until
  the image file is added.
