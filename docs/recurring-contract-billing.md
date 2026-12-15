# Recurring contract billing

## What changed

Draft compliance previously called `prepareInvoiceDocument` without the actual issue date. Final issuance supplied the date, which activated a blanket future-service rule. A December installment could show zero findings until the user tried to issue it. Draft checks, HTTP issuance, the dashboard and MCP now run the same billing rules for the current French civil date. Drafts created for other dates can still be saved. Issuance requires the owner to review the saved issue date and deadline.

The contract retains the signed amount and payment conditions. Its reviewed installment schedule holds payment-request permission, recurrence, fixed period amount, date offsets, amounts or percentages, service approval requirements, additional-charge policy, and evidence for any advance-invoicing eligibility. Installment date, billing period, actual service date, actual issue date, deadline and receipt date are separate inputs. Weekly, monthly, quarterly, annual and fixed-length custom periods use calendar dates. Calendar months start on the first. An annual agreement can use the first of a month other than January as its anchor. Save one-time changes on the invoice. For permanent schedule or currency changes after a schedule has been used, create a reviewed contract version through renewal so the previous installment history remains interpretable.

## French rules applied on 15 December 2026

| Case | Rule applied by BillFlow |
|---|---|
| Completed service and additional work | In the ordinary case, issue when the service is performed. Keep the actual service date or completed service period. Separately approved work or reimbursable purchases have their own date and supporting evidence. [Code de commerce L. 441-9, version applicable through 31 December 2026](https://www.legifrance.gouv.fr/codes/article_lc/LEGIARTI000038414397/2026-12-15) · [Service Public F31808, verified 11 August 2026](https://entreprendre.service-public.gouv.fr/vosdroits/F31808) |
| Some recurring services and subscriptions | Service Public allows advance invoices at the beginning of a period for some recurring services. Review the exact entitlement, scope and dates in the contract and record the legal basis. A fixed monthly fee or a schedule of payments alone does not establish entitlement. BOFiP describes period expiry for successive statements or payments under the ordinary rule and distinguishes this from a monthly recap invoice. [Service Public F23208, verified 7 August 2026](https://entreprendre.service-public.gouv.fr/vosdroits/F23208) · [BOFiP, invoice timing, §70–110](https://bofip.impots.gouv.fr/bofip/13245-PGP.html/identifiant%3DBOI-TVA-DECLA-30-20-10-40-20210813) · [BOFiP, successive statements and payments](https://bofip.impots.gouv.fr/bofip/127-PGP.html/identifiant%3DBOI-TVA-BASE-20-40-20190807) |
| Requested advance and received advance | Where the terms permit a request, issue a separate pro forma document referencing the agreement and the installment. A verified receipt can be recorded separately and reconciled to its legal advance invoice upon confirmed issuance. For ordinary taxable services VAT is generally due on collection, subject to exceptions including the debit option. Review the applicable timing independently from the issue date. The December 2026 transition retains the relevant CGI invoicing rules and provides the successor CIBS provisions. [CGI art. 289 I.1.c and I.3, transitional version](https://www.legifrance.gouv.fr/codes/section_lc/LEGITEXT000006069577/LEGISCTA000006162565/2026-09-01/) · [CIBS recodification and transition](https://www.legifrance.gouv.fr/jorf/id/JORFTEXT000053091516) · [CIBS arts. L. 214-6, L. 214-9 and L. 216-32 in the July 2026 ordinance](https://www.legifrance.gouv.fr/jorf/id/JORFSCTA000054497687) |
| Payment terms and mandatory particulars | Derive the scheduled invoice’s deadline from its actual issue day and the approved net days. The general agreed B2B ceiling is 60 days from issue, with a specific 45-days-end-of-month option and a separate 45-day ceiling for qualifying recap invoices. Preserve required terms, indemnity, purchase order applicability, numbering and the e-invoicing timetable. BillFlow uses the applicable CIBS franchise wording from 1 September 2026. Service Public describes the legacy CGI legend tolerance through 31 December 2027. [Service Public F23211](https://entreprendre.service-public.gouv.fr/vosdroits/F23211) · [Code de commerce L. 441-10](https://www.legifrance.gouv.fr/codes/section_lc/LEGITEXT000005634379/LEGISCTA000038411051/) · [Service Public F23208](https://entreprendre.service-public.gouv.fr/vosdroits/F23208) |
| Reimbursements and débours | Software or expenses incurred in the issuer’s own name are ordinary recharges. A qualifying débours needs a prior explicit mandate, a purchase in the client’s name and on their behalf, exact reimbursement, an accounting pass-through entry, client reporting and supporting proof. BillFlow supports ordinary recharges with the applicable invoice VAT treatment. The pass-through accounting workflow for true débours remains outside this release. Review those separately before billing. [CGI art. 267](https://www.legifrance.gouv.fr/codes/section_lc/LEGITEXT000006069577/LEGISCTA000006179650/2026-01-30/) · [BOFiP on débours and evidence](https://bofip.impots.gouv.fr/bofip/488-PGP.html/identifiant%3DBOI-TVA-BASE-10-10-30-20120912) |

Advance eligibility is documented by the owner after reviewing the agreement and the applicable rules. BillFlow uses the selected billing mode and checks client type, scope, installment, dates and eligibility evidence. For completed work, it also checks any service approval required by the contract. Ordinary VAT rates may differ by taxable line. The contract, issuer or invoice VAT regime remains the basis for ordinary reimbursements. Different legal VAT regimes on the same document, multiple separate advances against one installment, and automated corrections to a reconciled advance/final invoice pair require a separate accounting review.

## ALIZEE WEB handoff

The owner confirmed that the €500 of services billed by `F20261215-ALIZEE-3` were completed and validated on December 15. Use the completed-services workflow and retain the December 1–31 contractual period. See the [invoice workflow audit](invoice-workflow-audit.md) for the existing invoice ID, the production read status, and deployment verification.

## Deploy and verify

1. Identify the actual SQLite database and document vault from the active PM2 process’s deployment configuration. Pause all writers, including any external scheduler. Back up the database using SQLite’s backup facility and copy the vault. Verify the backup opens, its foreign keys check cleanly, and the original draft, cancelled invoice, invoice counts, issuer sequence and payment totals are present. Keep the pre-upgrade code available for rollback.
2. On the deployment checkout, install dependencies from the lock file and apply the additive migration once. The existing compliance, issuer and MCP configuration-audit upgrades must already be present. Replace `$DB` with the verified absolute SQLite path on the VPS.

   ```bash
   sqlite3 -bail "$DB" < prisma/recurring-contract-billing-upgrade.sql
   sqlite3 -bail "$DB" 'PRAGMA integrity_check; PRAGMA foreign_key_check;'
   npm run db:generate
   npm run build
   npx pm2 reload ecosystem.config.js
   ```

3. Validate the running dashboard, invoice compliance and contract installment preview before processing any documents. The migration adds a contract schedule, draft billing fields and line classification and two independent audit-backed records. It leaves issued invoices, documents, payments and sequences intact. A failed migration can be retried after SQLite rolls the transaction back. If a rollback after successful migration is needed, preserve any writes made after cutover and reconcile them before restoring an older database.
4. Compare the authenticated production MCP catalog to this checkout and refresh the installed BillFlow connector. Provide a temporary read token through the existing environment variable `BILLFLOW_MCP_VERIFY_ACCESS_TOKEN`.

   ```bash
   npm run mcp:check-schemas -- https://billflow.hassenbenhadjhassen.com/mcp
   ```

## Interface and reporting

- Read `list_contract_installments` to preview dates, defaults, approved eligibility, historical review findings and remaining net amounts. Write tools are `prepare_installment_invoice`, `create_contract_payment_request`, `record_contract_advance` and `review_historical_installment`. Each write requires confirmation and an idempotency key. A request returns a downloadable authenticated PDF URL. The PDF is regenerated from the original saved snapshot each time it is opened.
- `get_contract_invoice_terms`, `update_contract_invoice_terms` and `check_configuration_readiness` expose the reviewed schedule. Use the existing configuration preview token before changing terms. `create_invoice` and `update_invoice` accept billing mode, slot, approved adjustment and classified charge metadata. `check_invoice_compliance`, `regenerate_draft_invoice_pdf` and `issue_invoice` preserve the shared draft and confirmed issuance workflow. The HTTP API provides the same compliance result at `GET /api/invoices/:id/issue` and a request creation, receipt and PDF path under `/api/payment-requests`.
- `get_financial_summary` includes a separate contract billing breakdown. Installment consumption uses the classified contractual amount excluding VAT and any previously invoiced advance deduction. Supplementary charges remain separately visible and do not consume scheduled installments. Only an evidenced receipt counts as cash. Before the advance invoice is issued it appears as received cash pending reconciliation. Issuance reconciles the same receipt into one payment. The final invoice may reference and deduct the reconciled advance while recording only the residual balance as newly invoiced. Existing invoice-only CSV exports retain their structure.

## Implementation map

- Policy, schema and migration live in `lib/contract-billing.ts`, `schemas/index.ts`, `prisma/schema.prisma` and `prisma/recurring-contract-billing-upgrade.sql`.

## Payment requests and invoice Trash

An unpaid request can be cancelled from the invoice. Deleting its draft offers to cancel the request and move the invoice to Trash together. The original request keeps its reference and history. Restoring the draft leaves the request cancelled. Partially paid requests show the recorded receipts and remaining balance. Once the full advance has been received, review the draft and issue it to reconcile the receipts into the invoice ledger. If an advance is being refunded, reconcile the refund with the accountant against those receipts.

In MCP, call `preview_invoice_deletion` with an `invoiceId` or with `statuses` such as `["Draft", "Cancelled"]`. Review the affected records, blockers, and unpaid requests with the owner. Pass the returned `previewToken`, the same invoice ID or statuses, and `confirmed: true` to `delete_invoice` or `bulk_delete_invoices`. Set `cancelUnpaidRequests: true` when the owner approved those cancellations. A changed preview requires fresh review. Reuse the same `requestId` and arguments for a retry. Use `get_contract_payment_request` or `list_contract_payment_requests` to review requests, `cancel_contract_payment_request` to cancel an unpaid request on its own, and `list_trashed_invoices` and `restore_invoice` to recover an invoice. `get_payment_request` and `set_invoice_trash` remain available for existing clients.

For an existing SQLite install, apply [the payment request lifecycle upgrade](../prisma/contract-payment-request-lifecycle-upgrade.sql) once after the recurring billing SQL, before starting the updated build. Rehearse on a copy of the database. The upgrade retains request references and snapshots and migrates each recorded receipt to the advance receipt ledger. A fresh database can use the current Prisma schema directly.
- The shared paths are `services/contract-billing.service.ts`, `services/payment-request.service.ts`, `services/invoice-record.ts`, `services/invoice-issuance.service.ts` and the existing contract, invoice, payment, correction and PDF services. Reporting uses `lib/invoice-accounting.ts`, `services/dashboard.service.ts`, `services/report.service.ts` and the MCP financial summary.
- Dashboard, JSON and connector changes are under `components/contracts`, `components/invoices`, `actions`, `app/api` and `lib/mcp`. Tests exercise completed and advance billing, €600 plus €500 consumption, taxable supplements and discounts, historical review, receipts and final deduction, invoice numbering, HTTP/stdio schemas, and confirmation and permission checks.

## Verification status

- The additive SQL was applied to a baseline SQLite database. Prisma reported no schema differences. A separate populated fixture preserved the existing columns in seven tables, including the draft, cancelled invoice, payments, issuer sequence and correction linkage, and passed SQLite integrity and foreign-key checks.
- The production build and serial regression suite ran locally. The suite uses a disposable shared SQLite database and runs without file parallelism. It verifies the local HTTP and stdio MCP input catalogs, including the confirmation requirement and write scope.
- The production backup, migration, MCP catalog comparison, connector refresh and live ALIZEE WEB draft compliance check are deployment acceptance steps.
