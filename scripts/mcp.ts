import { Console } from "node:console";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// Only the MCP transport may write to stdout. Some parsers and Prisma log through console.
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

async function main() {
  const baseUrl = new URL(process.env.BILLFLOW_MCP_BASE_URL || process.env.BETTER_AUTH_URL || "http://localhost:2027");
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password) {
    throw new Error("BILLFLOW_MCP_BASE_URL must be an HTTP or HTTPS URL without credentials.");
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required. Run the server from the configured BillFlow directory.");

  const { createBillFlowMcp } = await import("@/lib/mcp/server");
  const server = createBillFlowMcp(baseUrl);
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not start the BillFlow MCP server.");
  process.exitCode = 1;
});
