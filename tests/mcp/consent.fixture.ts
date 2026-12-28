import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PostHog } from "posthog-node";

// This fixture runs in a separate process from the route tests' introspection module mock.
process.env.POSTHOG_ENABLED = "true";
process.env.POSTHOG_PROJECT_TOKEN = "phc_test";
process.env.LOG_LEVEL = "error";
process.env.NODE_ENV = "test";

const { mcpRoutes } = await import("../../src/modules/mcp/routes");
const { config } = await import("../../src/config");
const { beaconFixtureFetch, reportScope, tenantId } = await import("./v1-fixtures");
const organizationId = "55555555-5555-4555-8555-555555555555";
const beaconFetch = beaconFixtureFetch();
const events: Parameters<PostHog["capture"]>[0][] = [];
const tokens: Array<string | null> = [];
const request = Bun.argv[3] ? JSON.parse(Bun.argv[3]) as { method: string; params?: object } : {
  method: "tools/call",
  params: { name: "get_overview", arguments: reportScope },
};
let consent: object;

// Production has no resources. Register one in the fixture to exercise the SDK's resource hooks.
if (request.method.startsWith("resources/")) {
  const connect = McpServer.prototype.connect;
  McpServer.prototype.connect = function (transport) {
    this.registerResource("fixture", "test://fixture", {}, (uri) => ({
      contents: [{ uri: uri.href, text: "fixture" }],
    }));
    return connect.call(this, transport);
  };
}

PostHog.prototype.capture = (event) => { events.push(event); };
globalThis.fetch = (async (input, init) => {
  if (String(input) !== `${config.oauth.beaconApiUrl}/oauth/introspect`) return beaconFetch(input, init);
  tokens.push(new URLSearchParams(String(init?.body)).get("token"));
  return Response.json({
    active: true,
    sub: "consent-user",
    client_id: "client-1",
    scope: "reports:read",
    aud: config.oauth.mcpResource,
    tenant_ids: [tenantId],
    tenant_organizations: { [tenantId]: organizationId },
    is_internal: true,
    client_name: "Claude",
    ...consent,
  });
}) as typeof fetch;

const results = [];
for (const flags of JSON.parse(Bun.argv[2]!) as object[]) {
  consent = flags;
  const response = await mcpRoutes.handle(new Request("http://localhost/", {
    method: "POST",
    headers: {
      authorization: "Bearer consent-token",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      ...request,
    }),
  }));
  // The SDK publishes captures asynchronously.
  await new Promise<void>((resolve) => setImmediate(resolve));
  results.push({ status: response.status, body: await response.json(), events: events.splice(0) });
}

console.log(JSON.stringify({ results, tokens }));
