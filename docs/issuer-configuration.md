# BillFlow issuer configuration and ALIZEE draft

## Root cause and production preview

The first compliance upgrade introduced `InvoiceIssuer` and intentionally left existing issuer associations empty. The old business settings described one mutable billing profile and could contain details for a different entity. The upgraded PDF renderer requires a resolved issuer before it prints legal identity and banking details. An empty issuer table therefore produced `Émetteur à confirmer`. The unknown customer type also prevented BillFlow from applying the French B2B payment disclosures.

| Record | Observed state and proposed action |
| --- | --- |
| French individual business | Create or complete **Hassen Ben Hadj Hassen EI**, SIREN `106003296`, SIRET `10600329600014`, 49 Boulevard Valbenoite, 42100 Saint-Étienne, France. Set the verified issuer as the French default with **Franchise en base de TVA** and **EUR**. The registration appears in signed and historical documents. Copy email, telephone, bank name, IBAN and BIC only from legacy settings tied to the same legal entity. The authenticated preview shows availability and the last four IBAN characters. Missing values require verification. [PRESTA signed contract](https://billflow.hassenbenhadjhassen.com/documents#document-cmuocnmmn000bhogjbhqved1g) · [Historical PRESTA invoice](https://billflow.hassenbenhadjhassen.com/documents#document-cmvzffzuh001sho0tcq9yiilj) |
| Trinibuy LTD | Keep the UK company and its banking details in its own profile. The importer refuses a legacy profile identified with Trinibuy or a limited company, even when a registration field happens to match. |
| ALIZEE WEB | Classify client `cmuob5mht0002hop50fs6cehf` as Business after confirming the verified SIREN `894073345`. Its SIRET `89407334500023`, VAT number `FR06894073345` and 163 Quai Aulagnier, 92600 Asnières-sur-Seine, France are already on file. The proposed import stores `+33 6 15 56 15 21` and preserves the verified address and registration details. Confirm PO applicability with the client or signed order. [ALIZEE billing profile](https://billflow.hassenbenhadjhassen.com/clients/cmuob5mht0002hop50fs6cehf) |
| Other clients | CFE d’azure and PRESTA LIB have French registration and VAT evidence on file. Review missing identifiers for Mohamed Toumi and Tasty Modena UG against their German registrations. Trinibuy is a distinct UK entity. The optional backfill derives a missing French SIREN only from an internally consistent SIRET and normalizes unambiguous telephone formatting. Remaining customer types, registrations and purchase order applicability appear in the checklist. |
| ALIZEE contract `CTR-2026-616` | **Issuer approval required.** The signed agreement names both Trinibuy LTD and the French EI. A prior invoice used the French EI and supports that association. Confirm the contracting entity against the signed agreement or a written clarification and record that evidence before linking the EI. [Contract settings](https://billflow.hassenbenhadjhassen.com/contracts/cmuoda1ot0011hogjtizct9mp#invoice-terms) · [Signed ALIZEE contract](https://billflow.hassenbenhadjhassen.com/documents#document-cmuoda1ow0013hogjedgt87bf) |
| PRESTA contract `CTR-2026-615` | The signed agreement and historical invoice support the French EI. Record the documents and the owner’s approval before assigning the issuer. [Contract settings](https://billflow.hassenbenhadjhassen.com/contracts/cmuocnmml0009hogj0ynjvlsq#invoice-terms) · [Signed PRESTA contract](https://billflow.hassenbenhadjhassen.com/documents#document-cmuocnmmn000bhogjbhqved1g) |
| ALIZEE draft `F20261215-ALIZEE-2` | Currently a €500 draft with 0% VAT and one line. The issue date is December 15, 2026, the payment deadline is December 22, and the service period is December 1–31. The record number is provisional. Use the existing draft, ID `cmxmk6w4g0003holys33m26ky`. Keep original `F20261215-ALIZEE` cancelled, with its history intact. [Existing draft](https://billflow.hassenbenhadjhassen.com/invoices/cmxmk6w4g0003holys33m26ky) · [Cancelled original](https://billflow.hassenbenhadjhassen.com/invoices/cmxmhlxr60004ho4bg8q87i9i) |

Both contracts specify seven-day payment terms and a €40 fixed recovery indemnity. Clause 3.5 refers to the legal interest rate. That rate for the second half of 2026 is 2.75% for professional creditors, below the 8.25% contractual minimum. Record the literal clause in BillFlow as **Contract refers to the legal interest rate** or **Requires review**, with the approval evidence. Use the statutory 12.40% default only after confirming that it is the applicable basis or obtaining a correction to the agreement. BillFlow flags the conflict and withholds the rate from the PDF while still rendering the B2B indemnity. Verify and record any early-payment discount, or enter `néant` if the agreed terms offer none. [French B2B payment rules and current rates](https://entreprendre.service-public.gouv.fr/vosdroits/F23211)

## Deployment and approval sequence

1. Make a consistent backup of the production SQLite database and vault. Check the actual `DATABASE_URL` and `STORAGE_DIR` and confirm the backup can be restored. Save the original draft and cancelled invoice metadata and the baseline for invoice counts, totals, payments and issued numbers.
2. On a disposable copy, apply the [configuration upgrade](../prisma/invoice-configuration-upgrade.sql) once with SQLite’s bail-on-error option. It expects the earlier [invoice compliance upgrade](../prisma/invoice-compliance-upgrade.sql). It adds nullable configuration fields and the issuer reference without reclassifying existing records. Confirm `PRAGMA foreign_key_check` returns zero rows and compare the baseline. Start BillFlow using the copied data and matching vault.
3. Open [Settings → Migration preview](https://billflow.hassenbenhadjhassen.com/settings#legacy-issuer) on the copy’s host. Enter the French EI values from the table and a verified numbering prefix. For the client change, enter `cmuob5mht0002hop50fs6cehf` and expected SIREN `894073345`. Review the proposed changes, conflicts and contact and bank availability. Keep the report and collect explicit owner approval for the proposed import and associated client changes. Verify PO applicability and the issuer and penalty clauses separately.
4. After approval, pause production writers and take the final database and vault backup. Run the same migration against the resolved production SQLite path from the deployment checkout, generate the Prisma client, rebuild and reload BillFlow. `npm run prod` generates the Prisma client, builds the app and reloads or starts PM2. The production launcher leaves database upgrades to the maintenance window.

   ```sh
   sqlite3 -bail "$BILLFLOW_SQLITE_PATH" < prisma/invoice-configuration-upgrade.sql
   npm run prod
   ```

5. In production, review a new issuer preview before selecting **Apply approved migration**. The apply step validates that the source and proposed changes still match the approved preview. Record the signed evidence in each contract’s **Contract invoice terms** and configure the approved client, contract or draft PO terms. Review the historical series and approve the numbering cutover separately before any eventual issuance. The issuer migration leaves the sequence counter and cutover status as recorded.
6. Open the existing ALIZEE draft, verify exact approved monetary values and the provisional dates, then regenerate its PDF. Its one line must remain `Solde restant de 50 % des prestations de programmation et de conseil informatique – Décembre 2026`, quantity 1, unit price €500, subtotal and total €500, and VAT €0. Confirm the configured issuer and complete details, approved payment terms, and the CIBS notice. The draft must remain a draft, with the cancelled original and all payments preserved. The proposed issue date precedes the end of the service period. For any future issuance, use the actual issue date and verify service completion or receipt of an advance. [French invoice disclosure requirements](https://entreprendre.service-public.gouv.fr/vosdroits/F31808) · [CIBS wording and invoicing](https://entreprendre.service-public.gouv.fr/vosdroits/F23208)
7. Fetch the live MCP tool catalog. Supply an authorized temporary OAuth access token locally as `BILLFLOW_MCP_VERIFY_ACCESS_TOKEN` and run the command below. It initializes the connection and compares `tools/list` with the checkout without calling any tools. Verify `list_invoice_issuers` and `check_invoice_compliance` against the real draft using the refreshed app. Once the outstanding facts and numbering readiness are confirmed, the compliance check should have no unresolved errors. Keep issuance and delivery out of the acceptance test.

   ```sh
   npm run mcp:check-schemas -- https://billflow.hassenbenhadjhassen.com/mcp
   ```

8. Refresh tools in the existing [ChatGPT BillFlow app](https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_6b1f176c4c5c819182ae833add8fd7e0) after the live catalog matches. Check the app’s current action list from a fresh conversation. For a published workspace app, an admin or owner can apply the refreshed actions from the existing app’s Tool control settings. [OpenAI custom MCP app guidance](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## Implementation map

| Area | Files |
| --- | --- |
| Additive SQLite upgrade and validation | `prisma/schema.prisma`, `prisma/invoice-configuration-upgrade.sql`, `schemas/index.ts` |
| Read-only preview and approved issuer import | `services/issuer-configuration.service.ts`, `actions/invoice-compliance.actions.ts` and the Settings dashboard |
| Client, contract and draft inheritance | `services/client.service.ts`, `services/contract.service.ts`, `services/invoice-record.ts`, `services/invoice.service.ts`, `services/invoice-issuance.service.ts` and their dashboard forms |
| PDF disclosures and compliance | `lib/invoice-compliance.ts`, `lib/invoice.ts`, `services/pdf.service.ts` |
| MCP schema publication and live verifier | `lib/mcp/business-tools.ts`, `scripts/check-mcp-schemas.ts` |
| Regression coverage | `tests/issuer-configuration.test.ts`, `tests/invoice-compliance.test.ts`, `tests/mcp-http.test.ts`, `tests/workflows.test.ts` |

## Verification and release status

- The production build and 47 tests passed locally. The HTTP regression checks all 11 write tool input schemas, required literal confirmation for seven invoice mutations and OAuth write-scope protection. The workflow tests exercise issuance and delivery against disposable fixtures with mocked email delivery.
- The two SQL upgrades were rehearsed on synthetic pre-compliance data. Invoice statuses, numbers, dates and amounts, payment rows, ledger totals and legacy settings were preserved. The foreign-key checks returned zero violations.
- Deployment is owner-operated. Pending production checks are the backup and authenticated migration preview, approved configuration and regeneration of the live draft, the deployed tool catalog, and the ChatGPT tool refresh. The production review for this handoff was read-only.
