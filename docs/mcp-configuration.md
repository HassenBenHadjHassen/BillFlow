# BillFlow MCP configuration

For the complete operational catalog, see the [invoice workflow audit](invoice-workflow-audit.md#mcp-capability-inventory).

Use the owner-authorized HTTPS BillFlow connection. The local stdio connection retains its existing read-only catalog. The configuration read tools use `billflow.read`. Previews of proposed changes and all configuration writes require `billflow.write` in addition to the read scope.

| Tool | Purpose and inputs |
| --- | --- |
| `get_invoice_issuer` | Read `issuerId` returned by `list_invoice_issuers`. Returns legal and commercial identity, registration, address, contacts, default VAT, currency, payment terms, and numbering status. Banking is masked by default. Set `includeBanking: true` only when the owner asks for full bank details. |
| `create_invoice_issuer` | Supply verified `profile` and `evidence`. Set `setAsFrenchDefault: true` to make the new profile the default for standalone French drafts. |
| `update_invoice_issuer` | Supply `issuerId`, `changes` and `evidence`. Omit `setAsFrenchDefault` to preserve the existing default. `true` selects this issuer and `false` clears it if it is currently the default. |
| `get_client` | Read a client’s legal and billing details, address, notes, registration, classification and purchase order applicability with `clientId`. |
| `update_client` | Supply `clientId`, `changes` and `evidence`. Use a verified billing profile for registration and classification edits. |
| `get_contract_invoice_terms` | Read `contractId` from a BillFlow contract search. Returns the existing terms together with the linked client’s purchase order setting and issuer’s billing defaults. |
| `update_contract_invoice_terms` | Supply an existing `contractId`, `changes` and `evidence` identifying the authoritative agreement. Supports issuer, currency, VAT treatment and rate, payment deadline and method, purchase order applicability and reference, and early and late payment terms. When assigning the first issuer, record a verified late-payment basis or explicitly select `RequiresReview` if the contract has no recorded basis. |
| `list_payment_rate_periods` | Read configured and built-in French semester rates, including their official source links. Uses `YYYY-01-01` and `YYYY-07-01` as period identifiers. |
| `create_payment_rate_period` | Supply `period` with `startsOn`, `ecbRate`, `legalRate` and `sourceUrl`, plus `evidence`. Use an official French or EU HTTPS source. |
| `update_payment_rate_period` | Supply `startsOn`, `changes` and `evidence`. Correcting a built-in period stores a reviewed override. |
| `preview_numbering_cutover` | Supply `issuerId`, the verified `lastNumber` and `lastIssueDate` (or `null` for a new unused series), and a `reason`. Review the series and proposed starting point with the owner. |
| `approve_numbering_cutover` | Supply the exact previewed values after explicit owner approval. Approval is one-time for the issuer. BillFlow checks the historical register, including cancelled numbers, before accepting it. |
| `check_configuration_readiness` | Call with no arguments for the readiness checklist. For a configuration change, submit `proposal` with `action` set to the tool name and the exact operation fields. The result includes a field-by-field preview and a `previewToken`. |

## Review and apply a change

1. Read the current record and consult the verified registration, signed terms, or official rate source. The tool uses the supplied evidence to identify the basis for the change. Leave unresolved terms unset or marked for review.
2. Preview the exact change. Use `check_configuration_readiness` with `proposal` for issuer, client, contract and rate changes. Use `preview_numbering_cutover` for numbering. Previews leave BillFlow records untouched and mask financial and contact details.
3. Show the owner the proposed changes and obtain explicit confirmation. Call the matching write tool with the same operation fields plus `confirmed: true`, the `previewToken`, and a fresh `requestId`. A preview expires after 15 minutes. A change to the underlying record or proposal requires a new preview and confirmation.
4. Reuse the same `requestId` and operation fields to retry a successful write. An earlier success is returned without creating another audit event. Reuse with different details is rejected. Each applied change records the acting owner, timestamp, entity, and field changes in `ConfigurationAudit`. Banking and contact values are redacted there. Contract issuer and late-payment reviews and numbering cutovers keep their dedicated approval evidence.

Update tools preserve omitted fields. Explicit `null` clears a nullable field when permitted, `false` records that a purchase order is unnecessary, and `null` leaves applicability for inheritance or review. An approved numbering series and a recorded issuer registration are protected against replacement through profile edits. Issued invoices retain their original legal snapshots, document numbers, and PDF bytes.

With a configured issuer and verified contract, `create_invoice` can inherit the contract’s issuer, deadline, currency, VAT and applicable payment conditions. The client’s purchase order requirement applies in the absence of a contract or invoice override. A verified French default applies to standalone French drafts. Payment method comes from the explicit invoice, contract, or issuer setting. The draft compliance check reports remaining information needed for issuance.

## Deploy and verify

After backing up SQLite and the vault, apply [`prisma/mcp-configuration-audit-upgrade.sql`](../prisma/mcp-configuration-audit-upgrade.sql) once to the production database. It follows the [issuer configuration upgrade](../prisma/invoice-configuration-upgrade.sql) and creates only the audit table and its index. Generate Prisma, build and restart BillFlow using the [rollout runbook](issuer-configuration.md). A deployment must include the audit table before enabling the new configuration actions.

With a temporary OAuth access token in `BILLFLOW_MCP_VERIFY_ACCESS_TOKEN`, compare the deployed MCP catalog to this checkout. The command only reads the catalog.

```sh
npm run mcp:check-schemas -- https://billing.example.com/mcp
```

Refresh tools in the existing ChatGPT BillFlow app after the catalog matches. Check readiness or read an existing profile to verify the connection. Production acceptance checks can use the read tools and previews without applying changes.
