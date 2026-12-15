# Invoice workflow audit

## ALIZEE WEB

The completed-service check compared the contractual billing period end with the actual issuance day even when a service completion date was present. A December 15 completion therefore could not pass against a December 31 period end. The check also accepted the end of a billing period as evidence of completion when the date had passed.

The shared preview and issuance path now accepts the recorded actual completion date, or actual dates on every line. The contract, scheduled installment, billing period, invoice date, payment deadline and any receipt retain their own dates. Client validation remains evidence under the agreement and does not change the service or receipt date. The equivalent isolated €500 fixture issues December 15 with a December 22 deadline, zero VAT and the December 1–31 billing period. It consumes only the second installment and records no payment.

The production draft PDF confirms the December 15 service date and December 1–31 billing period for `F20261215-ALIZEE-3`. The live connector could read the PDF but did not return an active invoice for ID `cmxoso6qz0003hoa1s87omg1y`. After rollout, check that ID in the dashboard and in Trash. Work from the existing record. Use its recorded service completion and validation. If the actual day of issuance has changed, update the proposed invoice date and applicable deadline while retaining the actual service and billing-period dates.

French B2B rules ordinarily tie issuance to the supply of the goods or performance of the services. The invoice shows the actual operation date where applicable. A monthly contractual schedule does not establish completion or create eligibility to invoice in advance. Some recurring services can be invoiced at the start of a period. A genuine received advance has its own receipt and VAT treatment. [Code de commerce L. 441-9](https://www.legifrance.gouv.fr/codes/article_lc/LEGIARTI000038414397/2026-12-15) · [CGI article 289](https://www.legifrance.gouv.fr/codes/article_lc/LEGIARTI000048827413/2026-07-06) · [Service Public invoicing guidance](https://entreprendre.service-public.gouv.fr/vosdroits/F23208) · [Mandatory invoice details](https://entreprendre.service-public.gouv.fr/vosdroits/F31808)

## Restrictions and safeguards

| Area | Classification and treatment |
|---|---|
| Completion and dates | Corrected the comparison with the contractual period end. Require a real delivery or performance date for completed sales and a real receipt for received advances. Use the actual French civil date for formal issuance and retain the legal series chronology. |
| Invoice defaults | A standalone invoice can inherit configured issuer, VAT, instructions, operation type and payment terms. A signed contract determines its own legal party and reviewed terms. A draft can be saved before the facts needed for formal issuance have been supplied. |
| Draft references and legal numbers | Removed the technical restriction caused by a global reference index. A generated draft reference is unique while active. Cancelled and trashed references with recorded draft origin and no legal allocation can be reused. Issued numbers and uncertain legacy numbers remain reserved. Dashboard and MCP show the current next legal number. The register assigns it when issuance succeeds. |
| Billing schedules | Completed work can be issued on day one, day 15 or another eligible day within a scheduled period. Weekly, monthly, quarterly, yearly and fixed-length custom periods are supported by reviewed contract terms. Simple recurring draft preparation uses civil dates and the current proposed issue date. It supports weekly, monthly, quarterly and yearly intervals. Imports leave recurring schedule dates alone. |
| Installments and supplementary work | Keep installment amounts as defaults. Partial billing and one-time deviations use an explicit treatment and evidence. A supplementary €100 line leaves the later €500 installment intact. A contract requiring separate agreement can be satisfied by evidence on the relevant line. Ordinary contract invoices do not have to allocate an installment. Unclassified historical overlaps still require review where allocation cannot be established. |
| Purchase orders and payment instructions | Removed the mandatory declaration that no order exists. A known order or contractual requirement still needs the number. Missing payment-method instructions are a warning for invoices. A request still needs usable payment instructions. |
| Payment deadlines | The inherited contract deadline is a default. A deliberate override remains possible, with a warning when the date differs. Actual dates and French commercial payment terms, late interest and the applicable recovery allowance still matter. Sectoral deadlines, negotiated 45-days-end-of-month terms and recap-invoice limits require review against the agreement. |
| VAT and PDF | Keep required VAT treatment, valid line totals and legally applicable identity, VAT disclosures and invoice mentions. The signed issue snapshot and original PDF remain protected. Existing PDF themes, issuer logos and default text are configurable. |
| Authorized issuance and delivery | Preview and issuance run the same business checks. Issuance reserves the number atomically and requires explicit approval. Delivery has its own recipient confirmation. MCP write scope and same-request retry protections still apply. |
| Payment requests and Trash | Cancelling an unpaid request releases its reservation. An approved deletion can cancel the request and move the draft to Trash together. Restoration does not reactivate the request or duplicate an active installment draft. Give a restored draft a new reference if the original is in use. A request PDF preserves its own reference and an advance request draft must match the advance scope. |
| Payments and historical invoices | Record actual amounts received by date, enforce currency and outstanding balance, and preserve advance and correction evidence. Dashboard payments use request IDs to prevent duplicate submission. Import preserves external numbers and originals. Historical number conflicts stay blocking. Correcting a receipt date through MCP requires evidence and is audited. |

The legal rules on invoice contents and deadlines have exceptions. BillFlow preserves the existing review gates for mandatory e-invoicing, public-sector channels, VAT and issuer jurisdictions that require separate handling. [Payment deadlines and penalties](https://entreprendre.service-public.gouv.fr/vosdroits/F23211) · [DGFiP e-invoicing calendar](https://www.impots.gouv.fr/professionnel/questions/partir-de-quand-suis-je-concerne-par-la-reforme-de-la-facturation)

## MCP capability inventory

The OAuth HTTP endpoint exposes the following catalog. Use `tools/list` for current accepted inputs and `get_configuration_schema` for configuration defaults, dependencies and validation. `get_effective_configuration` shows sources of inherited settings. The local stdio endpoint retains read-only access.

| Area | Tools |
|---|---|
| Search, records and reporting | `search`, `fetch`, `billflow_collections`, `get_financial_summary` |
| Global settings, billing preferences and templates | `get_application_settings`, `get_configuration_schema`, `get_effective_configuration`, `get_configuration_history`, `check_configuration_readiness`, `preview_configuration_changes`, `apply_configuration_changes`, `update_application_settings`, `reset_configuration_defaults`, `set_billing_preferences` |
| Issuers, numbering and statutory rates | `list_invoice_issuers`, `get_invoice_issuer`, `create_invoice_issuer`, `update_invoice_issuer`, `archive_invoice_issuer`, `preview_numbering_cutover`, `approve_numbering_cutover`, `list_payment_rate_periods`, `create_payment_rate_period`, `update_payment_rate_period` |
| Clients and contracts | `list_clients`, `get_client`, `create_client`, `update_client`, `create_contract`, `update_contract`, `get_contract_invoice_terms`, `update_contract_invoice_terms` |
| Drafts and issuance | `create_invoice`, `update_invoice` including `changes.invoiceNumber`, `preview_invoice`, `check_invoice_compliance`, `regenerate_draft_invoice_pdf`, `issue_invoice` |
| Trash and bulk deletion | `preview_invoice_deletion`, `delete_invoice`, `bulk_delete_invoices`, `list_trashed_invoices`, `restore_invoice` with an optional replacement draft reference, `set_invoice_trash` for existing callers |
| Recurring and installment billing | `list_recurring_draft_schedules`, `configure_recurring_draft_schedule`, `prepare_recurring_draft`, `list_contract_installments`, `prepare_installment_invoice`, `review_historical_installment` |
| Requests and receipts | `create_contract_payment_request`, `get_contract_payment_request`, `list_contract_payment_requests`, `get_payment_request` for existing callers, `record_contract_advance`, `cancel_contract_payment_request` |
| Invoice payments | `list_invoice_payments`, `record_payment`, `correct_payment_date` |
| Imports, correction and audit | `import_invoice`, `get_invoice_audit`, `preview_invoice_correction`, `apply_invoice_correction`, `get_invoice_correction_history`, `create_replacement_invoice`, `create_credit_note` |
| Delivery, quotes and files | `preview_invoice_reminder`, `send_invoice`, `create_quote`, `upload_document`, `classify_document` |

Use the same request ID when retrying the same write. Ordinary invoice draft creation and editing use the authorized write scope without a separate confirmation flag. The two tools still accept the original flag for existing callers. Related configuration changes can use the same preview and approval batch. Issuance, permanent numbering cutover, historical import, deletion, cancellation and emailing retain their explicit approvals.

## Remaining limits

- The hosted connector must be refreshed after deploying the new catalog. The direct dashboard and authenticated HTTP tools cover the invoice flows above. Standalone client or contract archiving, contract renewal, legacy issuer profile migration, invoice PDF replacement by file, bulk recurring preparation, and the dashboard's payment deletion action remain dashboard operations. The supplied PDF layout supports the existing theme, logo and default text options.
- Received advances use an evidenced contractual request. A partly paid request keeps its receipts and cannot be cancelled. The existing reconciliation supports a fully collected request and a single advance deduction on the final invoice. Issuing against only part of an open request, refunding advances, true French `débours`, and financial corrections to an advance/final invoice pair still need a separate accounting workflow.
- Legacy archived references without proof that they were provisional remain reserved. PDF generation still depends on the configured vault. A successful preview can become stale if another owner action changes the draft, contract, receipt, numbering sequence or French civil date.

## Deployment and migration

1. Use the approved maintenance window. Identify the active SQLite file and vault, pause BillFlow and any background writers, then back up both. Verify the backup and retain the currently running code revision.
2. With the earlier BillFlow migrations already applied, install the locked dependencies and run the reference-index upgrade on the verified database. Replace `$DB` with its absolute path on the deployment host.

   ```sh
   npm ci
   sqlite3 -bail "$DB" < prisma/invoice-reference-lifecycle-upgrade.sql
   sqlite3 -bail "$DB" 'PRAGMA integrity_check; PRAGMA foreign_key_check; PRAGMA index_list("Invoice");'
   npm run db:generate
   npm run build
   npx pm2 reload ecosystem.config.js
   ```

3. Check that the index listing includes `Invoice_reservedNumber_key`. The migration replaces the old uniqueness index in one transaction. It neither edits invoice rows nor renumbers records. For a fresh install use `npm run db:push`, which also installs the lifecycle index. A pre-upgrade build assumes that all stored references are globally unique. Once the release has accepted duplicate provisional references, use the pre-upgrade backup and reconcile intervening writes if a rollback is necessary.
4. Compare the deployed MCP catalog with `npm run mcp:check-schemas -- https://your-billflow-host/mcp` using the existing verification token environment variable. Refresh the connector, look up the existing ALIZEE draft and check compliance before approving any live issuance.

Local regression coverage includes December 1 and 15 issuance, full-period completion, missing and future service dates, eligible recurring advances, evidenced receipts, supplementary and partial billing, historical preservation, number allocation, payment recording, reference reuse, request cancellation, Trash recovery, and dashboard, JSON API and OAuth MCP parity.
