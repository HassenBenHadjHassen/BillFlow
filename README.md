# Billflow - Private Business & Invoice Management

A custom, private, single-user business management web application built for freelance and company operations. Built with Next.js App Router, TypeScript, Tailwind CSS, Prisma ORM, and Better Auth.

**Strict Privacy & Self-Contained Architecture:**
- **Self-contained core app**: The web application runs with local storage and SQLite. ChatGPT can connect through the VPS over HTTPS or through Secure MCP Tunnel.
- **In-Project Database**: Protected local SQLite database (`prisma/billflow.db`).
- **In-Project Authentication**: `better-auth` backed by the local database with bcrypt password hashing and persistent signed HTTP-only cookies.
- **In-Project Document Vault**: Local protected file storage (`storage/`) with MIME type whitelist, file size restrictions, and session authentication for streaming.
- **In-Project PDF Engine**: Native vector PDF generation using `pdf-lib` running directly in Node.js.
- **Financial Precision**: Floating-point drift eliminated using authoritative banker's rounding algorithms and integer-safe transactional operations.

---

## Features

1. **Dashboard**: High-level financial KPIs (Lifetime Invoiced, Collected, Outstanding, Overdue, Active Clients, MRR), 12-month revenue trend chart, invoice status distribution donut, top clients ranking, and upcoming renewal/due alerts.
2. **Clients**: Client directory, contact details, payment terms, currency preferences, notes, and individual 360° profile with full contract, invoice, payment, and document histories.
3. **Contracts**: Fixed-price and monthly recurring contract management, start/end dates, automatic expiration calculation, renewal lineage tracking, and seamless 1-click renewal.
4. **Recurring Billing**: Automated monthly recurring invoice generator with guaranteed idempotency and period locking (`billingPeriodStart` and `billingPeriodEnd`) to eliminate duplicate billing.
5. **Invoices**: Issuer-specific transactional numbering, French compliance checks, immutable issued PDFs, payment tracking and linked corrections. See the [invoice compliance audit and rollout guide](docs/invoice-compliance.md).
6. **Payments**: Multi-payment tracking against invoices, automatic remaining balance calculation, and real-time status transitions.
7. **Document Vault**: Encrypted/protected in-project storage for contracts, invoices, identity documents, and receipts with categorized filtering.
8. **Financial Reports & CSV Export**: MRR/ARR breakdown, monthly income statements, collection rates, and 1-click streaming CSV exports.
9. **Settings & Admin**: Company invoicing profile (name, tax ID, address, IBAN/SWIFT, footer notes) and owner account credentials management.

---

## Getting Started

### 1. Environment Setup

Create or verify `.env` in the root directory:
```bash
PORT=2027

# In-Project Database (SQLite / Local Protected Database)
DATABASE_URL="file:./billflow.db"

# Better Auth Configuration (100% In-Project, Zero External Services)
BETTER_AUTH_SECRET="bf_sec_8f912a7d4300a4023c914b1820b41058ad9124be3f2a58"
BETTER_AUTH_URL="http://localhost:2027"
AUTH_SECRET="bf_sec_8f912a7d4300a4023c914b1820b41058ad9124be3f2a58"

# In-Project Secure File Storage Vault
STORAGE_DIR="./storage"
```

### 2. Database Sync & Seed

Initialize the SQLite database schema and generate Prisma client:
```bash
# Push Prisma schema to local SQLite database
npm run db:push

# (Optional) Seed realistic demo business data (Clients, Contracts, Invoices, Recurring Schedules)
npm run db:seed
```

### 3. Create Owner Admin Account

Run the interactive CLI setup script to securely create or reset the single owner credentials:
```bash
npm run create-admin
```
*(Default seed credentials if using `npm run db:seed`: `alexandre@billflow.io` / `password123`)*

### 4. Run Development Server

```bash
npm run dev
```
Open [http://localhost:2027](http://localhost:2027) in your browser.

---

## PM2 Production Deployment

The project includes an optimized PM2 production configuration in [`ecosystem.config.js`](file:///c:/Programming/billFlow/ecosystem.config.js) configured specifically for SQLite:
- Single instance (`instances: 1`) and `fork` mode to prevent multi-worker database lock contention.
- Dynamic port loading directly from `.env` (`PORT=2027`).
- Auto-restart on failure with 1GB memory limit.
- Structured daily rotating log files in `./logs/`.

### One-Click Production Launch (Recommended for VPS)

```bash
npm run prod
```
This command creates `.env` if needed, generates Prisma, builds Next.js and starts or reloads PM2. Initialize a new empty database during setup. For an existing installation, use the [reviewed invoice compliance upgrade](docs/invoice-compliance.md).

### Granular PM2 Commands

```bash
# Build the production application bundle
npm run build

# Start production server with PM2
npm run prod:start

# View live status of the PM2 process
npm run prod:status

# View production output and error logs
npm run prod:logs

# Restart or reload after code changes
npm run prod:restart
npm run prod:reload

# Stop production server
npm run prod:stop
```

---

## Running Automated Tests

Run the full Vitest test suite covering financial precision, contract renewals, PDF rendering, auth hashing, and multi-step end-to-end business workflows:

```bash
npm test
```

## Use BillFlow in ChatGPT

The BillFlow MCP server can read client records, contracts, invoices, quotes, and selected vault files. It provides source links back to BillFlow. PDF, Word, text, and CSV files are read locally. Scanned PDFs and PNG, JPEG, or WebP images use on-device OCR with English and French language data. OCR output can contain recognition errors. For longer documents, a fetch result includes a continuation ID for ChatGPT to retrieve the remaining text.

### Connect directly to a VPS

1. Install dependencies from `package-lock.json` and use Node.js 22.13 or newer. Follow the [invoice compliance rollout guide](docs/invoice-compliance.md) and the [billing preferences migration](docs/billflow-simplification.md#migration-and-operation) before upgrading an existing database or restarting the production app.
2. Set `BILLFLOW_MCP_BASE_URL` to the HTTPS origin, such as `https://billing.example.com`, and `BILLFLOW_MCP_OWNER_EMAIL` to the existing BillFlow sign-in email that can approve ChatGPT. Set `BILLFLOW_MCP_CLIENT_SECRET` to the output of the following command and keep that value private. Use a unique `BETTER_AUTH_SECRET` for BillFlow sessions. The `/mcp` route is disabled until those settings are valid.

   ```sh
   node -p "require('node:crypto').randomBytes(32).toString('hex')"
   ```

3. If you have a reverse proxy, forward `/mcp` (including `/mcp/oauth/*`), `/.well-known/oauth-authorization-server`, and `/.well-known/oauth-protected-resource/mcp` to BillFlow. Keep the `Authorization` header and disable caching for these paths. A request to `/mcp` with no token should return `401` with a `WWW-Authenticate` header. The discovery paths should return JSON once enabled.
4. In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **Add custom MCP server**. Use **Server URL** with `https://billing.example.com/mcp` and choose **OAuth**. In the static client fields, enter client ID `billflow-chatgpt` and your `BILLFLOW_MCP_CLIENT_SECRET`. The default callback is `https://chatgpt.com/connector_platform_oauth_redirect`. If ChatGPT displays a callback specific to your plugin, set `BILLFLOW_MCP_REDIRECT_URI` to that exact URL and restart BillFlow.
5. Connect, sign in to BillFlow as the configured owner, and approve **Allow read access**. Try asking ChatGPT to find a tax document and show the title and tax period with a source link. ChatGPT receives the records and text it requests. Keep the plugin private to the BillFlow owner.

Remove `BILLFLOW_MCP_CLIENT_SECRET` and restart BillFlow to disable the HTTPS endpoint. Replace that secret and reconnect ChatGPT to invalidate existing OAuth credentials and issue new ones.

With `billflow.read`, ChatGPT can use `list_clients` and `get_financial_summary` alongside search, document retrieval, and collections. The financial summary reports the period’s invoiced and collected amounts and the ending balances by currency, with dates in UTC. It excludes archived, cancelled, and draft invoices.

The HTTPS connection can request `billflow.write` in addition to `billflow.read`. Refresh the connector’s tools in ChatGPT after deployment and grant the write permission when prompted. `create_invoice` saves a draft with its PDF. `update_invoice` edits a draft and replaces its PDF. `create_quote` stores a quotation PDF in the client’s vault. `create_client`, `record_payment`, and `upload_document` create BillFlow records. For `upload_document`, attach the file in ChatGPT. BillFlow uses the OpenAI attachment link and applies its existing 25 MB file limit and format validation. Use the same request ID when retrying a write.

For issuer, client, contract, rate and numbering administration, follow the [MCP configuration guide](docs/mcp-configuration.md). It covers owner authorization, required previews, partial updates, and the additive configuration audit migration. `create_client` requires `confirmed: true` after the owner reviews the proposed client details.

For installment schedules, flexible invoice amounts and separate contractual payment requests, see the [recurring contract billing rollout](docs/recurring-contract-billing.md).

Set `BILLFLOW_SMTP_HOST`, `BILLFLOW_SMTP_PORT`, and `BILLFLOW_SMTP_FROM` for `send_invoice`. Add `BILLFLOW_SMTP_USER` and `BILLFLOW_SMTP_PASSWORD` when the SMTP server requires credentials. Port 465 uses direct TLS. Other ports require STARTTLS. The tool attaches the issued PDF, emails the confirmed billing address from the client record, and marks the invoice as sent after SMTP acceptance. It creates one delivery record per invoice to prevent duplicate sends. Check the SMTP logs if delivery is uncertain.

After deploying input-schema changes, compare the live MCP tool catalog with this checkout and refresh tools in the existing ChatGPT BillFlow app. See the [issuer configuration rollout](docs/issuer-configuration.md) for the read-only verification command and steps.

### Connect through Secure MCP Tunnel

1. On the machine running BillFlow with its real SQLite database and `storage/` directory, install the project's dependencies (including `tsx`) and run `npm run db:generate`. Use Node.js 22.13 or newer. From the BillFlow directory, `npm run --silent mcp` starts the MCP process for a local client. It uses BillFlow's `DATABASE_URL` from `.env`. Set `BILLFLOW_MCP_BASE_URL` in the same file if citation links should use a different address than `BETTER_AUTH_URL`.
2. Follow the [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) to create a tunnel associated with your intended ChatGPT workspace, install `tunnel-client` on the BillFlow machine, and configure its restricted runtime credential. Start `tunnel-client` **from the BillFlow directory** with the same tunnel ID and this stdio command:

   ```text
   tunnel-client run --control-plane.tunnel-id YOUR_TUNNEL_ID --mcp.command "node --env-file-if-exists=.env --import tsx scripts/mcp.ts"
   ```

3. In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **Add custom MCP server**, select **Tunnel**, and choose the tunnel you created. Choose **No authentication** for this local stdio process, whose access is controlled by the private tunnel and ChatGPT permissions. Install the plugin privately for the BillFlow owner. This process has access to the listed categories across the single-user vault. Share the tunnel and plugin only with people authorized to read those records. ChatGPT receives records and extracted text it requests.
4. Try `@BillFlow Find the latest tax document and show me the title and tax period with a source link.` For a signed contract, ask ChatGPT to open the attachment and quote the relevant clause with a citation.

The stdio process opens no listening port. Keep the tunnel client running while you use the plugin. Stop it to suspend access.
