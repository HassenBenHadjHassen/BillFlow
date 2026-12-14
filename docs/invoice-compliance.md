# BillFlow invoice compliance and remediation

## Codebase audit

| Area | Finding in the pre-compliance code |
| --- | --- |
| Business and client settings | Invoicing used the first mutable `CompanySettings` row. It could not identify a legal issuer per invoice or contract. The client model had no customer type and no separate SIREN or billing address. |
| Invoice entry points | The dashboard could create a row already marked Sent. Recurring billing also used that path, and the MCP send tool could email a draft or render an attachment using current settings. The authorization checks differed across paths. |
| PDF | The template rendered the information it received. The application had no shared check for issuer identity, service dates, payment conditions, or VAT applicability. Regeneration could replace the issued PDF reference. |
| Tax and payments | New and imported invoices forced VAT to zero. A payment-date shortcut could create a full payment using the invoice total. Reports used document rows directly, so adding a replacement could change economic revenue and balances. |
| Numbering | `FYYYYMMDD-CLIENT` encoded date and client, with optional duplicate suffixes. The unique database constraint prevented identical strings. There was no continuous, issuer-specific legal sequence or issue-date check. |
| Documents | BillFlow linked PDFs through vault records and file URLs. It had no stable fingerprint, invoice-date rules engine or reconciliation between the printed and database invoice numbers. |

This checkout did not contain the business ledger or vault evidence for production. The supplied French issuer identity and priority invoice scenario were exercised with a test fixture. Verify the actual issuer in the business profile and against the supporting registration document. Use the existing contract and client record to confirm the service period, purchase order applicability and phone before saving the real draft.

## Phased rollout

1. **Establish legal identity and evidence.** Verify the current vault path, back up the SQLite database consistently, and back up the vault at the same point in time. Record independent issuer profiles for the French business and any other legal entity. Transfer bank details and contacts only after verifying ownership of the existing profile.
2. **Audit the backup.** Run the read-only CLI with the pre-upgrade SQLite backup and its matching vault. Review rows with missing PDFs, unknown issuers, duplicated uploads, or mismatched numbers before assigning an issuer or proposing a correction.
3. **Approve a remediation report.** For each historical finding record the original number and date, PDF evidence, legal issuer, economic amount, receipts, and proposed treatment. Include the last confirmed number and issue date for each new sequence alongside the rationale for the cutover. Obtain explicit approval of the backup, findings, proposed accounting treatment and production maintenance window.
4. **Rehearse the upgrade.** Apply `prisma/invoice-compliance-upgrade.sql` once to a disposable copy of the pre-compliance schema. Compare invoice counts, numbers, payment rows, foreign-key checks and VAT and cash exports. Run the application and audit against that copy. Confirm that `STORAGE_DIR` points at the matching vault before opening the application. Older builds always used the project’s `storage` directory even when `STORAGE_DIR` was set.
5. **Apply the approved upgrade.** Stop writers during the maintenance window. Apply the reviewed SQL with SQLite’s bail-on-error option, regenerate Prisma, build and restart. The production launcher generates Prisma without pushing schema changes. The upgrade SQL preserves existing numbers and leaves pre-existing issuer links and snapshots unset. Record the approved numbering cutover in Settings before issuing new invoices.
6. **Remediate individually.** Correct an unissued draft in place. For an unpaid issued invoice, review and approve a linked annul-and-replace draft. For an invoice with receipts, review and approve the full credit and replacement together. The original payment records remain associated with the sale and the replacement shows the remaining balance. This workflow covers legal-information corrections with unchanged currency, taxable base, VAT and gross total. Route corrections involving different accounting amounts or uncertain VAT allocation to the accountant for a separate treatment.

## Read-only audit

Run on Node.js 22.13 or later. Give the CLI an output filename that does not yet exist.

```powershell
npm run invoices:audit -- --database "C:/backup/billflow.db" --vault "C:/backup/storage" --out "C:/review/invoice-compliance.csv"
```

The CLI opens the database read-only and supports the pre-upgrade schema. It inspects original PDF bytes, uses local OCR where needed and reports gaps in the available evidence. The authenticated Invoice Compliance dashboard offers the same checks, filters and CSV export after the upgrade. OCR findings and historical invoices without an issuance snapshot require human review. Review source contracts and any invoices issued outside BillFlow alongside the export.

The JSON API accepts authenticated draft creation at `POST /api/invoices`, draft edits at `PATCH /api/invoices/{id}` and confirmed issuance at `POST /api/invoices/{id}/issue`. Supply an `Idempotency-Key` for each write and reuse it for a retry of the same request. The MCP server uses the same services. MCP credit-note and replacement actions require an approval reference created in the owner's dashboard.

## Priority draft acceptance

- Keep `F20261215-ALIZEE` as a draft reference. Confirm ALIZEE WEB and `CTR-2026-616` against their saved records.
- Keep the planned issue date of December 15, 2026, the December 22, 2026 deadline, the €500 amount, the existing service description and the verified franchise en base treatment.
- Verify the French issuer registration and contact details, then select that issuer explicitly. Confirm the client number’s digits before formatting them, and confirm the actual service date or period.
- Regenerate the draft and inspect the resulting PDF. The franchise notice uses the CIBS wording. Where the verified contract uses the default B2B terms, the second-half 2026 penalty rate is 12.40% with the 8.25% contractual minimum and the applicable €40 indemnity. The invoice shows the early-payment terms recorded for that issuer or contract.

## Legal references

- Mandatory identity, invoice dates, service details, numbering and payment terms. [Service Public Entreprendre, invoice mentions](https://entreprendre.service-public.gouv.fr/vosdroits/F31808)
- The CIBS franchise wording applies from September 1, 2026. A reference to Article 293 B remains accepted through December 31, 2027. Historical findings use the invoice’s original issue date. [Service Public Entreprendre, invoicing](https://entreprendre.service-public.gouv.fr/vosdroits/F23208)
- Statutory late-payment rates use the ECB refinancing rate on the first day of each calendar semester plus ten percentage points. A contractual rate must meet the applicable legal floor. [Service Public Entreprendre, B2B payment deadlines and late penalties](https://entreprendre.service-public.gouv.fr/vosdroits/F23211)
- An issued invoice is corrected through a new numbered document referencing the original. Paid invoices use an avoir. [Service Public Entreprendre, invoice corrections](https://entreprendre.service-public.gouv.fr/vosdroits/F23208)
- Micro-enterprise tax status and the VAT franchise are assessed separately. [Service Public Entreprendre, micro-enterprise taxation](https://entreprendre.service-public.gouv.fr/vosdroits/F36244)
- Domestic B2B invoices subject to mandatory electronic issuance require an approved platform. BillFlow blocks eligible PDF-only issuance at the relevant cutoff. Approved-platform integration and e-reporting remain outside this rollout. Public-sector invoices, consumer goods disclosures, foreign-jurisdiction issuance and standard VAT invoicing without a euro tax basis require a separate workflow. [Service Public Entreprendre, e-invoicing and the invoice calendar](https://entreprendre.service-public.gouv.fr/vosdroits/F23208)
