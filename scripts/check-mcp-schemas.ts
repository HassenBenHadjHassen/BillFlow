import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MCP_SCOPE } from "@/lib/mcp/http-config";
import { createBillFlowMcp } from "@/lib/mcp/server";

const clientInfo = { name: "BillFlow schema verifier", version: "1.0.0" };

async function schemas(client: Client) {
  const result = new Map<string, unknown>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools({ cursor });
    for (const { name, inputSchema } of page.tools) result.set(name, inputSchema);
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

async function main() {
  const endpoint = URL.canParse(process.argv[2] ?? "") ? new URL(process.argv[2]) : null;
  const token = process.env.BILLFLOW_MCP_VERIFY_ACCESS_TOKEN;
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password || !token) {
    console.error("Pass the HTTPS /mcp URL and set BILLFLOW_MCP_VERIFY_ACCESS_TOKEN to a temporary OAuth access token.");
    process.exitCode = 1;
    return;
  }
  const server = createBillFlowMcp(new URL(endpoint.origin), [MCP_SCOPE]);
  const expected = new Client(clientInfo);
  const deployed = new Client(clientInfo);
  const [localClient, localServer] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(localServer);
    await expected.connect(localClient);
    await deployed.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
    }));
    const [local, remote] = await Promise.all([schemas(expected), schemas(deployed)]);
    const changed = [...new Set([...local.keys(), ...remote.keys()])].filter((name) =>
      !local.has(name) || !remote.has(name) || !isDeepStrictEqual(local.get(name), remote.get(name)));
    if (changed.length) {
      console.error(`Missing or different input schemas: ${changed.join(", ")}`);
      process.exitCode = 1;
    } else {
      console.log(`All ${local.size} deployed MCP input schemas match this checkout.`);
    }
  } finally {
    await Promise.allSettled([deployed.close(), expected.close(), server.close()]);
  }
}

main().catch(() => {
  console.error("Could not read the deployed MCP catalog. Verify the endpoint and OAuth access token.");
  process.exitCode = 1;
});
