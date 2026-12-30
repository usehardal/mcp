import { expect, it } from "bun:test";
import type { PostHog } from "posthog-node";
import { tenantId } from "./v1-fixtures";

async function callWithConsent(choices: unknown[], request?: { method: string; params?: object }) {
  const fixture = Bun.spawn([
    process.execPath, "--no-env-file", "run", "--preload", "./tests/setup.ts",
    "./tests/mcp/consent.fixture.ts",
    JSON.stringify(choices.map((choice) => ({ product_analytics_consent: choice }))),
    ...(request ? [JSON.stringify(request)] : []),
  ], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(fixture.stdout).text(), new Response(fixture.stderr).text(), fixture.exited,
  ]);
  if (exitCode !== 0) throw new Error(`Consent fixture failed (exit ${exitCode})\n${stderr}`);
  const result = JSON.parse(stdout) as {
    results: Array<{ status: number; body: unknown; events: Parameters<PostHog["capture"]>[0][] }>;
    tokens: string[];
  };
  for (const { events } of result.results) {
    for (const { properties } of events) {
      expect(properties).not.toHaveProperty("product_analytics_consent");
    }
  }
  return result;
}

function withoutGeneratedAt(body: unknown) {
  // The timestamp appears in both structuredContent and the JSON text content.
  return JSON.stringify(body).replace(/("generatedAt":"|\\"generatedAt\\":\\")[^"\\]+/g, "$1<timestamp>");
}

it.each(["grant", "rollout switch off"])("POST / preserves the tool-call event for %s (Beacon returns true)", async () => {
  const { results } = await callWithConsent([true]);
  expect(results[0]).toMatchObject({ status: 200, body: { result: { structuredContent: { ok: true } } } });
  const { events } = results[0]!;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    event: "$mcp_tool_call",
    distinctId: "consent-user",
    groups: { organization: "55555555-5555-4555-8555-555555555555", tenant: tenantId },
  });
  expect(events[0]!.properties).toEqual({
    $mcp_interface: "mcp",
    $mcp_source: "posthog_mcp_analytics",
    $session_id: expect.any(String),
    $groups: { organization: "55555555-5555-4555-8555-555555555555", tenant: tenantId },
    $mcp_resource_name: "get_overview",
    $mcp_tool_name: "get_overview",
    $mcp_tool_description: expect.any(String),
    $mcp_server_name: "Hardal MCP",
    $mcp_server_version: "1.0.0",
    $mcp_input_keys: ["period", "sourceId", "tenantId", "timezone"],
    $mcp_is_error: false,
    $mcp_duration_ms: expect.any(Number),
    app: "hardal-mcp",
    environment: "test",
    ai_client: "claude",
    is_internal: true,
    organization_id: "55555555-5555-4555-8555-555555555555",
    tenant_id: tenantId,
    mcp_result_status: "rows",
    mcp_tool_variant: "overview",
    mcp_filter_names: ["sourceId"],
    mcp_date_range_days: 7,
    mcp_date_preset: "custom",
  });
});

it.each([
  ["false", false],
  ["missing", undefined],
  ["non-boolean", "true"],
])("POST / suppresses tool-call analytics for %s consent and preserves the result", async (_label, choice) => {
  const { results } = await callWithConsent([choice, true]);
  expect(results.map(({ events }) => events.length)).toEqual([0, 1]);
  expect(results.map(({ status }) => status)).toEqual([200, 200]);
  expect(withoutGeneratedAt(results[1]!.body)).toBe(withoutGeneratedAt(results[0]!.body));
});

it.each([
  ["initialize", "$mcp_initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Claude", version: "1.0.0" },
  }],
  ["tools/list", "$mcp_tools_list", undefined],
  ["tools/call", "$mcp_unknown_tool", { name: "unknown_fixture_tool", arguments: {} }],
  ["resources/list", "$mcp_resources_list", undefined],
  ["resources/templates/list", "$mcp_resources_list", undefined],
  ["resources/read", "$mcp_resource_read", { uri: "test://fixture" }],
] as const)("POST / requires consent for %s (%s)", async (method, event, params) => {
  const { results } = await callWithConsent([false, undefined, true], { method, params });
  expect(results.map(({ status }) => status)).toEqual([200, 200, 200]);
  expect(results.map(({ events }) => events.map(({ event, distinctId }) => ({ event, distinctId })))).toEqual([
    [],
    [],
    [{ event, distinctId: "consent-user" }],
  ]);
});

it("POST / applies withdrawal on the next request using the same token", async () => {
  const { results, tokens } = await callWithConsent([true, false]);
  expect(tokens).toEqual(["consent-token", "consent-token"]);
  expect(results.map(({ events }) => events.length)).toEqual([1, 0]);
  expect(results.map(({ status }) => status)).toEqual([200, 200]);
  expect(withoutGeneratedAt(results[1]!.body)).toBe(withoutGeneratedAt(results[0]!.body));
});
