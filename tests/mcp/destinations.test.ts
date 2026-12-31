import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { config } from "../../src/config";
import { classifyResult } from "../../src/analytics/result-status";
import { resetDiscoveryCache } from "../../src/oauth/discovery";
import { resetExchangeCache } from "../../src/oauth/exchange-cache";
import { SCHEMA_VERSION } from "../../src/tools/output/errors";
// Saved from a local Beacon, with the event lists shortened.
import beacon from "../tools/destinations-fixture.json";
import { authorizationServerMetadata, sourceId, tenantId } from "./v1-fixtures";

let scopes: string[] = [];
mock.module("../../src/oauth/introspection", () => ({
  introspectToken: async () => ({
    active: true, userId: "destinations-user", clientId: "client-1", scopes, tenantIds: [tenantId],
    resource: config.oauth.mcpResource, expiresAt: null,
  }),
}));
const { mcpRoutes } = await import("../../src/modules/mcp/routes");

const [meta] = beacon.destinations;
const destinationId = meta!.id;
const bothScopes = ["reports:read", "destinations:manage"];
let requests: Array<{ url: URL; method: string; bearer: string | null }> = [];
let answer: (path: string) => Response;

async function rpc(method: string, params: object = {}) {
  const response = await mcpRoutes.handle(new Request("http://localhost/", {
    method: "POST",
    headers: {
      authorization: "Bearer mcp-token", "content-type": "application/json", accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  expect(response.status).toBe(200);
  return (await response.json() as { result: any }).result;
}

const call = (args: object, name = "get_destinations") => rpc("tools/call", { name, arguments: { tenantId, ...args } });
const toolNames = async () => (await rpc("tools/list")).tools.map((tool: { name: string }) => tool.name);
const ok = (data: object) => Response.json({ success: true, data });
const refused = (status: number, code: string) => Response.json({ success: false, error: { code } }, { status });

beforeEach(() => {
  scopes = bothScopes;
  requests = [];
  const { platforms, destinations } = beacon;
  answer = (path) => path.endsWith("/platforms") ? ok({ platforms })
    : path.endsWith("/destinations") ? ok({ destinations })
    : path.endsWith(destinationId) ? ok(meta!) : ok({});
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/oauth-authorization-server")) return Response.json(authorizationServerMetadata());
    if (url.pathname === "/oauth/token") {
      const scope = new URLSearchParams(String(init?.body)).get("scope")!;
      return Response.json({ access_token: `token for ${scope}`, expires_in: 300, scope });
    }
    requests.push({ url, method: init?.method ?? "GET", bearer: new Headers(init?.headers).get("authorization") });
    return answer(url.pathname);
  }) as typeof fetch);
});

afterEach(() => {
  resetDiscoveryCache();
  resetExchangeCache();
  mock.restore();
});

describe("get_destinations", () => {
  it("is listed and callable only for a connection that may manage destinations", async () => {
    const allowed = await toolNames();
    scopes = ["reports:read"];
    const reportsOnly = await toolNames();
    expect(reportsOnly).toHaveLength(8);
    expect(allowed).toEqual([...reportsOnly, "get_destinations", "preview_destination_change", "apply_destination_change"]);
    expect((await call({ mode: "platforms" })).isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it("lists a source's destinations with the state a user needs to know", async () => {
    const testing = {
      ...meta!, id: sourceId, name: "Shop", status: "active", statusReason: null, consentedOnly: false,
      testMode: { endsAt: "2026-12-30T16:00:00.000Z" },
    };
    answer = () => ok({ destinations: [meta, testing] });
    const result = await call({ mode: "list", sourceId });
    expect(result.content[0].text).toBe([
      "Destinations of this source (2):",
      `- Meta [meta]: paused (no access token yet), consented events only. destinationId: ${destinationId}`,
      `- Shop [meta]: active, events with and without consent, test mode until 2026-12-30T16:00:00.000Z: every event carries the platform's test code. destinationId: ${sourceId}`,
    ].join("\n"));
    expect(result.structuredContent.data).toEqual({ destinations: [meta, testing] });
    const [request] = requests;
    expect([request!.method, request!.url.pathname]).toEqual(["GET", "/v1/destinations"]);
    expect(Object.fromEntries(request!.url.searchParams)).toEqual({ tenantId, sourceId });
  });

  it("says when a source has none", async () => {
    answer = () => ok({ destinations: [] });
    expect((await call({ mode: "list", sourceId })).content[0].text).toBe("This source has no destinations yet.");
  });

  it("reads one destination", async () => {
    const result = await call({ mode: "destination", destinationId });
    expect(result.structuredContent.data).toEqual({ destination: meta });
    expect(requests[0]!.url.pathname).toBe(`/v1/destinations/${destinationId}`);
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ tenantId });
  });

  it("shows any platform and status reason Beacon returns, including ones this server has never seen", async () => {
    const added = { ...beacon.platforms[0]!, platform: "made_up", name: "Made Up Ads" };
    answer = () => ok({ platforms: [...beacon.platforms, added] });
    const platforms = await call({ mode: "platforms" });
    expect(platforms.content[0].text).toBe([
      "Platforms that can be connected (3):",
      "- Meta [meta]",
      "- Webhook [webhook]: can be created only in the Hardal dashboard",
      "- Made Up Ads [made_up]",
    ].join("\n"));
    expect(platforms.structuredContent.data.platforms).toEqual([...beacon.platforms, added]);

    answer = () => ok({ destinations: [{ ...meta!, platform: "made_up", statusReason: "made-up-reason" }] });
    expect((await call({ mode: "list", sourceId })).content[0].text).toContain("[made_up]: paused (made-up-reason)");
  });

  it("reads destinations and reports with separate tokens", async () => {
    await call({ mode: "platforms" });
    await call({}, "get_overview");
    await call({ mode: "platforms" });
    expect(requests.map(({ bearer }) => bearer)).toEqual([
      "Bearer token for destinations:manage", "Bearer token for reports:read", "Bearer token for destinations:manage",
    ]);
  });

  it.each([
    [{ mode: "list" }, "Provide sourceId"],
    [{ mode: "destination" }, "Provide destinationId"],
    [{ mode: "destination", destinationId: "../reports/overview" }, "destinationId"],
    [{ mode: "platforms", tenantId: sourceId }, "does not grant the requested tenant"],
  ])("refuses %j before calling Beacon", async (args, message) => {
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(message);
    expect(requests).toEqual([]);
  });

  it.each([
    [403, "role-not-allowed", "access-denied: This needs the admin role"],
    [403, "feature-not-enabled", "feature-unavailable: This feature is not switched on"],
    [404, "destination-not-found", "resource-not-found: This tenant has no such destination"],
  ])("explains a Beacon %s %s", async (status, code, message) => {
    answer = () => refused(status, code);
    const result = await call({ mode: "destination", destinationId });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toStartWith(message);
  });

  it.each([
    [{ destinations: [meta] }, { mcp_result_status: "rows", mcp_returned_rows: 1 }],
    [{ destinations: [] }, { mcp_result_status: "empty", mcp_returned_rows: 0 }],
    [{ destination: meta }, { mcp_result_status: "not_applicable" }],
    [{ platforms: beacon.platforms }, { mcp_result_status: "not_applicable" }],
  ])("measures usage without the content %#", (data, expected) => {
    expect(classifyResult({
      $mcp_tool_name: "get_destinations",
      $mcp_response: { structuredContent: { schemaVersion: SCHEMA_VERSION, ok: true, data } },
    })).toEqual(expected as ReturnType<typeof classifyResult>);
  });
});
