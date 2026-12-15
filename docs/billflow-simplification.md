# BillFlow simplification

The [invoice workflow audit](invoice-workflow-audit.md) documents the current invoice lifecycle, MCP catalog, and reference-index upgrade.

## What changed

The invoice builder introduced in the earlier UI refresh centered on the client, contract and amounts. Later legal issuer, compliance and installment changes added valid controls, but put them in the invoice form or a large editor. The preview also resolved defaults independently of invoice creation. The dashboard and MCP already shared issuance, payments, corrections and PDF generation, so those services remain the entry points.

| Before | After |
|---|---|
| Choose issuer, draft reference and currency alongside the client | Choose a client and optional contract. Review the inherited issuer, references, currency and other preferences under Invoice options. |
| Enter dates and lines, then navigate to a draft compliance editor | Enter lines and review the live preview. The deadline follows payment terms and can be overridden. |
| Find issuance at the bottom of the full draft editor | Review the draft PDF and issue from the top of the invoice. If facts are missing, enter the actual service date, operation or purchase order inline, or follow the relevant Settings link. |
| Configure issuer and contract terms individually through MCP | Discover the supported schemas, preview and approve a batch, and apply it in one transaction. |

Invoice values inherit from the invoice, contract, client, legal issuer and application, in that order. A contract with a named issuer uses that issuer. A legacy contract without a verified issuer still requires agreement review. A known purchase order or a contract that requires one takes precedence over an invoice preference. Inherited currency, VAT, payment terms and PDF preferences are available with their sources through MCP. Configuration changes apply prospectively. Issued invoices retain their numbering, snapshots, files and payment records.

## MCP inventory

Use the authenticated HTTP MCP endpoint for owner configuration. The local stdio endpoint exposes the existing read-only catalog. `tools/list` is the authoritative list of actions and accepted inputs for the connected endpoint.

| Area | Tools |
|---|---|
| Discovery and review | `get_application_settings`, `get_configuration_schema`, `get_effective_configuration`, `check_configuration_readiness`, `get_configuration_history`, `preview_configuration_changes`, `apply_configuration_changes`, `update_application_settings`, `reset_configuration_defaults`, `set_billing_preferences` |
| Issuers and numbering | `list_invoice_issuers`, `get_invoice_issuer`, `create_invoice_issuer`, `update_invoice_issuer`, `archive_invoice_issuer`, `preview_numbering_cutover`, `approve_numbering_cutover` |
| Clients and contracts | `list_clients`, `get_client`, `create_client`, `update_client`, `create_contract`, `update_contract`, `get_contract_invoice_terms`, `update_contract_invoice_terms` |
| Rates and PDF preferences | `list_payment_rate_periods`, `create_payment_rate_period`, `update_payment_rate_period`, `set_billing_preferences`, `update_invoice_issuer` |
| Invoices and quotes | `create_invoice`, `update_invoice`, `preview_invoice`, `check_invoice_compliance`, `regenerate_draft_invoice_pdf`, `issue_invoice`, `preview_invoice_deletion`, `delete_invoice`, `bulk_delete_invoices`, `list_trashed_invoices`, `restore_invoice`, `create_quote`, `search`, `fetch` |
| Recurring drafts and installments | `list_recurring_draft_schedules`, `configure_recurring_draft_schedule`, `prepare_recurring_draft`, `list_contract_installments`, `prepare_installment_invoice`, `review_historical_installment` |
| Payments and requests | `record_payment`, `create_contract_payment_request`, `get_contract_payment_request`, `list_contract_payment_requests`, `record_contract_advance`, `cancel_contract_payment_request` |
| Corrections and historical data | `get_invoice_audit`, `preview_invoice_correction`, `apply_invoice_correction`, `get_invoice_correction_history`, `create_replacement_invoice`, `create_credit_note` |
| Delivery and reminders | `preview_invoice_reminder`, `send_invoice`, `set_billing_preferences` for email templates and reminder timing |
| Documents | `upload_document`, `classify_document`, `search`, `fetch` |
| Reporting | `get_financial_summary`, `billflow_collections` |

For a batch, pass the ordered `proposals` to `preview_configuration_changes`, review the returned changes with the owner, and pass the same proposals and token to `apply_configuration_changes` with `confirmed: true` and a unique request ID. Retry the same approved operation with the same request ID and proposal values. Tokens expire after 15 minutes. A batch that fails validation rolls back its writes and audit entries. Review dependent changes in order when one step needs the ID or result of another.

For a correction, review the original document, accounting method, payment history and findings returned by `preview_invoice_correction`. `apply_invoice_correction` checks the same fingerprint and performs the approved correction as one transaction. The original source PDF and payment ledger are retained.

## Migration and operation

For an existing SQLite install, back up the database and vault and apply [billing-preferences-upgrade.sql](../prisma/billing-preferences-upgrade.sql) once after the earlier compliance, configuration audit and recurring billing upgrades. The SQL only adds nullable preference fields and two false-by-default flags. Regenerate the Prisma client and build before restarting. A fresh database can use the current Prisma schema directly.

Use Settings for global defaults, legal issuers, tax and notification preferences. Client and contract pages have their own billing preferences. Reviewed multi-installment terms remain on the contract. The recurring drafts editor handles one draft per period. Set the schedule to active and opt in to scheduled preparation, then run `npm run invoices:prepare-recurring` from the host scheduler if desired. The job prepares drafts and PDFs. Issuance and delivery continue to require explicit approval.

Email templates can interpolate `{number}`, `{amount}`, `{dueDate}` and `{sender}`. Reminder timing flags a draft message for the owner. SMTP connection settings are managed through the server environment. Use an approved external platform where electronic invoicing is mandatory.

## French invoicing

French invoice date, actual performance or delivery date, chronological numbering, party identity, line details, purchase order when previously issued, and applicable VAT/payment mentions remain issuance checks. An internal numbering cutover review, historical allocation evidence and recurring-payment approval are BillFlow accounting safeguards. The official rollout requires electronic receipt from September 2026 for covered businesses, and emission starts in September 2026 for large and intermediate companies and September 2027 for SMEs and micro-enterprises. [Service Public invoice mentions](https://entreprendre.service-public.gouv.fr/vosdroits/F31808) · [Service Public invoicing guidance](https://entreprendre.service-public.gouv.fr/vosdroits/F23208) · [DGFiP rollout calendar](https://www.impots.gouv.fr/professionnel/questions/partir-de-quand-suis-je-concerne-par-la-reforme-de-la-facturation)

## Boundaries

- PDF editing covers the logo, accent theme and default content in the supplied layout.
- Reminders are message drafts for manual review and delivery. Electronic invoicing requires an external platform.
- Enter hourly and daily quantities directly on the invoice. Agreement-specific installment billing uses the reviewed schedules.
- The legacy issuer import still has its dedicated dashboard review. An owner can configure issuer, cutover and client profiles directly through MCP.
- Corrections that alter financial amounts, previously reconciled advances or special invoicing channels still require the appropriate accounting workflow.

## Validation

Run `npm test` with Node.js 22.13 or newer. The test runner creates disposable databases and storage directories. Tests cover dashboard invoice creation, MCP discovery and batch approval, stale previews, rollback and retries, read-only authorization, numbering conflicts, installment billing, advance receipts, corrections, and preservation of historical totals and documents.

All 54 automated tests passed. On the local test fixture, the standalone invoice workflow took 12 seconds from client selection to verified issuance. The contract-linked draft inherited the agreed amount and seven-day payment deadline. A migration rehearsal against the previous schema preserved the original invoice, VAT and payment records, numbering, document references and foreign keys.
