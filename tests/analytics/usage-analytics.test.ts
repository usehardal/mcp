import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import * as posthogMcp from "@posthog/mcp";
import { PostHog } from "posthog-node";
import { classifyResult } from "../../src/analytics/result-status";
import { createUsageAnalytics, type UsageAnalytics } from "../../src/analytics/usage-analytics";
import { config } from "../../src/config";
import { createMcpServer } from "../../src/mcp/server";
import { resetDiscoveryCache } from "../../src/oauth/discovery";
import { resetExchangeCache } from "../../src/oauth/exchange-cache";
import { SCHEMA_VERSION } from "../../src/tools/output/errors";
import {
  beaconFixtureFetch, compareArgs, funnelId, page, paths, previewDefinition, reportScope, resetFixtureState, savedScope,
  sourceScope, tenantId,
} from "../mcp/v1-fixtures";
import { beaconFixtures } from "../tools/fixtures";

type SentEvent = { event: string; distinct_id: string; properties: Record<string, unknown> };

const otherTenant = "44444444-4444-4444-8444-444444444444";
const organizationId = "55555555-5555-4555-8555-555555555555";
const otherOrganizationId = "66666666-6666-4666-8666-666666666666";
const posthogOptions = { enabled: true, projectToken: "phc_test", host: "https://eu.i.posthog.com" };
const selectionKey = config.reports.selectionKey;

function authInfo(extra: Record<string, unknown> = {}): AuthInfo {
  return {
    token: "mcp-token",
    clientId: "client-1",
    scopes: ["reports:read"],
    extra: {
      userId: "user-1",
      tenantIds: [tenantId],
      tenantOrganizations: { [tenantId]: organizationId },
      isInternal: true,
      clientName: "Claude",
      productAnalyticsConsent: true,
      ...extra,
    },
  };
}

function recordingAnalytics(fail = false) {
  const sent: SentEvent[] = [];
  const analytics = createUsageAnalytics(posthogOptions, (token, host) =>
    new PostHog(token, {
      host,
      flushAt: 1,
      disableCompression: true,
      enableExceptionAutocapture: false,
      fetch: async (_url: string, init: { body?: string }) => {
        if (fail) throw new Error("posthog down");
        sent.push(...(JSON.parse(init.body!) as { batch: SentEvent[] }).batch);
        return Response.json({ results: {} });
      },
    } as ConstructorParameters<typeof PostHog>[1]),
  );
  return { analytics, sent };
}

async function connect(analytics: UsageAnalytics | undefined, auth: AuthInfo = authInfo()) {
  const server = analytics ? createMcpServer(analytics) : createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: auth });
  const client = new Client({ name: "claude-ai", version: "0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

async function run(analytics: UsageAnalytics, auth?: AuthInfo) {
  const { server, client } = await connect(analytics, auth);
  await client.listTools();
  const ok = await client.callTool({
    name: "get_overview",
    arguments: { ...reportScope, filters: { city: "private-filter-value" } },
  });
  const failed = await client.callTool({
    name: "get_overview",
    arguments: { ...reportScope, period: { startDate: "2026-04-07", endDate: "2026-04-01" } },
  });
  await client.close();
  await server.close();
  await analytics.shutdown();
  return { ok, failed };
}

beforeEach(() => {
  resetFixtureState();
  spyOn(globalThis, "fetch").mockImplementation(beaconFixtureFetch());
});

afterEach(() => {
  setSystemTime();
  config.reports.selectionKey = selectionKey;
  resetDiscoveryCache();
  resetExchangeCache();
  mock.restore();
});

describe("usage analytics", () => {
  it("sends initialize, tools list and tool calls with the user, tenant, organization and AI client", async () => {
    const { analytics, sent } = recordingAnalytics();
    const { failed } = await run(analytics);

    expect(sent.map((event) => event.event).sort()).toEqual(
      ["$mcp_initialize", "$mcp_tool_call", "$mcp_tool_call", "$mcp_tools_list"],
    );
    for (const event of sent) {
      expect(event.distinct_id).toBe("user-1");
      expect(event.properties).toMatchObject({
        app: "hardal-mcp",
        environment: config.nodeEnv,
        ai_client: "claude",
        is_internal: true,
        organization_id: organizationId,
        tenant_id: tenantId,
      });
      expect(event.properties.$groups).toEqual({ organization: organizationId, tenant: tenantId });
    }
    const calls = sent.filter((event) => event.event === "$mcp_tool_call");
    for (const call of calls) {
      expect(call.properties.$mcp_tool_name).toBe("get_overview");
    }
    const failedCode = String((failed.content as Array<{ text: string }>)[0]!.text).split(":")[0];
    expect(calls.map((call) => [call.properties.$mcp_is_error, call.properties.$mcp_error_type ?? null]).sort())
      .toEqual([[false, null], [true, failedCode]].sort());
    expect(calls.find((call) => call.properties.$mcp_is_error)?.properties.mcp_result_status).toBe("unknown");
    expect(calls.find((call) => call.properties.$mcp_is_error)?.properties).not.toHaveProperty("mcp_returned_rows");
    expect(calls.find((call) => call.properties.$mcp_is_error)?.properties).toMatchObject({
      mcp_tool_variant: "overview", mcp_date_preset: "custom",
    });
    expect(calls.find((call) => call.properties.$mcp_is_error)?.properties).not.toHaveProperty("mcp_date_range_days");
    for (const event of sent.filter((event) => event.event !== "$mcp_tool_call")) {
      expect(event.properties).not.toHaveProperty("mcp_result_status");
      expect(event.properties).not.toHaveProperty("mcp_returned_rows");
      expect(event.properties).not.toHaveProperty("mcp_tool_variant");
      expect(event.properties).not.toHaveProperty("mcp_date_preset");
    }
  });

  it.each([false, undefined])("sends no analytics when consent is %j", async (productAnalyticsConsent) => {
    const { analytics, sent } = recordingAnalytics();
    const { ok } = await run(analytics, authInfo({ productAnalyticsConsent }));
    expect(ok.isError).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it.each([
    { scope: "one tenant", tenantIds: [tenantId], groups: { organization: organizationId, tenant: tenantId }, otherOrg: otherOrganizationId },
    { scope: "multiple tenants in one organization", tenantIds: [tenantId, otherTenant], groups: { organization: organizationId } },
    { scope: "multiple organizations", tenantIds: [tenantId, otherTenant], groups: undefined, otherOrg: otherOrganizationId },
    { scope: "a missing organization mapping", tenantIds: [tenantId, otherTenant], groups: undefined, otherOrg: "" },
  ])("attributes unscoped events with $scope", async ({ tenantIds, groups, otherOrg = organizationId }) => {
    const { analytics, sent } = recordingAnalytics();
    const { server, client } = await connect(analytics, authInfo({
      tenantIds,
      tenantOrganizations: { [tenantId]: organizationId, ...(otherOrg ? { [otherTenant]: otherOrg } : {}) },
      isInternal: false,
    }));
    // Follow a scoped call in the same session to catch inherited groups.
    await client.callTool({ name: "get_overview", arguments: reportScope });
    await client.callTool({ name: "get_context" });
    await client.listTools();
    await client.close();
    await server.close();
    await analytics.shutdown();

    const scopedCall = sent.find((event) => event.properties.$mcp_tool_name === "get_overview")!;
    expect(scopedCall.properties).toMatchObject({
      $groups: { organization: organizationId, tenant: tenantId },
      organization_id: organizationId,
      tenant_id: tenantId,
    });
    const unscoped = sent.filter((event) => event !== scopedCall);
    expect(unscoped.map((event) => event.event).sort()).toEqual(["$mcp_initialize", "$mcp_tool_call", "$mcp_tools_list"]);
    expect(unscoped.find((event) => event.event === "$mcp_tool_call")?.properties.$mcp_tool_name).toBe("get_context");
    for (const { properties } of unscoped) {
      expect(properties.$groups).toEqual(groups);
      expect(properties.organization_id).toBe(groups?.organization);
      expect(properties.tenant_id).toBe(groups?.tenant);
    }
    for (const { properties } of sent) {
      expect(properties).toMatchObject({ app: "hardal-mcp", environment: config.nodeEnv, is_internal: false });
    }
  });

  it("only sends allowlisted properties and excludes private values", async () => {
    const intent = "private-intent-text";
    const intentSource = "private-intent-source";
    const conversationId = "private-conversation-id";
    inspectToolCapture((properties) => {
      properties.$mcp_intent = intent;
      properties.$mcp_intent_source = intentSource;
      properties.$mcp_conversation_id = conversationId;
    });
    const { analytics, sent } = recordingAnalytics();
    const name = "Example Actor";
    const email = "actor@example.test";
    const auth = authInfo({ name, email });
    const { server, client } = await connect(analytics, auth);
    await client.callTool({
      name: "get_breakdown",
      arguments: { ...reportScope, report: "overview", dimension: "browsers" },
    });
    const search = "private-search-term";
    const eventName = "private-customer-event";
    await client.callTool({
      name: "get_events",
      arguments: { ...sourceScope, mode: "options", target: "funnel", search },
    });
    await client.callTool({
      name: "get_events",
      arguments: { ...reportScope, metricEventNames: [eventName], conversionEventNames: [eventName] },
    });
    await client.close();
    await server.close();
    const { failed } = await run(analytics, auth);
    const errorText = (failed.content as Array<{ text: string }>)[0]!.text;

    // Everything that may be sent; arguments, responses, error text, intent, model and conversation are not.
    const allowed = new Set([
      "$geoip_disable", "$groups", "$is_server", "$lib", "$lib_version", "$mcp_client_name", "$mcp_client_version",
      "$mcp_duration_ms", "$mcp_error_type", "$mcp_input_keys", "$mcp_interface", "$mcp_is_error",
      "$mcp_listed_tool_names", "$mcp_protocol_version", "$mcp_resource_name", "$mcp_server_name",
      "$mcp_server_version", "$mcp_source", "$mcp_tool_description", "$mcp_tool_name", "ai_client", "app", "environment",
      "is_internal", "organization_id", "tenant_id", "mcp_result_status", "mcp_returned_rows",
      "mcp_tool_variant", "mcp_dimensions", "mcp_metrics", "mcp_filter_names", "mcp_date_range_days", "mcp_date_preset",
    ]);
    for (const event of sent) {
      expect(Object.keys(event.properties).filter((key) => !allowed.has(key))).toEqual([]);
    }
    expect(sent.find((event) => event.properties.$mcp_tool_name === "get_breakdown")?.properties)
      .toMatchObject({
        mcp_result_status: "rows", mcp_returned_rows: 1,
        mcp_tool_variant: "overview", mcp_dimensions: ["browsers"], mcp_date_preset: "custom", mcp_date_range_days: 7,
      });
    expect(sent.find((event) => event.properties.mcp_tool_variant === "options:funnel")?.properties)
      .toMatchObject({ mcp_filter_names: ["search", "sourceId"] });
    expect(sent.find((event) => event.properties.$mcp_tool_name === "get_events" &&
      event.properties.mcp_tool_variant === "overview")?.properties)
      .toMatchObject({ mcp_filter_names: ["conversionEventNames", "metricEventNames", "sourceId"] });
    const payload = JSON.stringify(sent);
    for (const value of [
      "2026-04-01", "2026-04-07", "Europe/Berlin", reportScope.sourceId, "Chrome", "mcp-token", "delegated-fixture",
      name, email, errorText, "private-filter-value", "/catalog", search, eventName, intent, intentSource, conversationId,
    ]) {
      expect(payload).not.toContain(value);
    }
    expect(sent.find((event) => event.event === "$mcp_tool_call")?.properties.$mcp_input_keys).toBeDefined();
  });

  it("omits attribution for an unapproved tenant and buckets unknown client names", async () => {
    const { analytics, sent } = recordingAnalytics();
    const { server, client } = await connect(analytics, authInfo({ isInternal: false, clientName: "MCP Inspector" }));
    await client.callTool({ name: "get_overview", arguments: { ...reportScope, tenantId: otherTenant } });
    await client.close();
    await server.close();
    await analytics.shutdown();

    const call = sent.find((event) => event.event === "$mcp_tool_call")!;
    expect(call.properties.$groups).toBeUndefined();
    expect(call.properties).not.toHaveProperty("organization_id");
    expect(call.properties).not.toHaveProperty("tenant_id");
    expect(call.properties.ai_client).toBe("other");
    expect(call.properties.is_internal).toBe(false);
  });

  it("keeps the advertised tool input schemas unchanged", async () => {
    const schemas = async (analytics?: UsageAnalytics) => {
      const { server, client } = await connect(analytics);
      const { tools } = await client.listTools();
      await client.close();
      await server.close();
      return tools.map((tool) => [tool.name, tool.inputSchema]);
    };
    const { analytics } = recordingAnalytics();

    expect(await schemas(analytics)).toEqual(await schemas());
    await analytics.shutdown();
  });

  it("keeps the client error and success responses byte-for-byte identical", async () => {
    setSystemTime(new Date());
    const off = createUsageAnalytics({ ...posthogOptions, enabled: false });
    const { analytics } = recordingAnalytics();
    expect(JSON.stringify(await run(analytics))).toBe(JSON.stringify(await run(off)));
  });

  it("does not fail a tool call when PostHog is down", async () => {
    const { analytics } = recordingAnalytics(true);
    const { ok } = await run(analytics);

    expect(ok.isError).toBeUndefined();
  });

  it("creates no PostHog client when analytics is off or has no token", () => {
    let created = 0;
    const create = (token: string, host: string) => {
      created++;
      return new PostHog(token, { host });
    };
    createUsageAnalytics({ ...posthogOptions, enabled: false }, create);
    createUsageAnalytics({ ...posthogOptions, projectToken: undefined }, create);

    expect(created).toBe(0);
  });
});

const v1Defaults = {};

const eventsPath = "/reports/events/overview";
const pageTrendsPath = "/reports/pages/time-series";
const topPagesPath = "/reports/pages/top";
const flowPath = "/reports/pages/flow";
const previewPath = "/funnels/preview";
const realtimePath = "/reports/realtime";

function stubReports(reports: Record<string, unknown>) {
  const fallback = beaconFixtureFetch();
  const prefix = config.oauth.reportsApiResource;
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.href.startsWith(prefix + "/") ? url.pathname.slice(new URL(prefix).pathname.length) : "";
    return Object.prototype.hasOwnProperty.call(reports, path) ? Response.json({ success: true, data: reports[path] }) : fallback(input, init);
  }) as typeof fetch);
}

function expectResult(sent: SentEvent[], status: string, rows?: number) {
  const calls = sent.filter((event) => event.event === "$mcp_tool_call");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.properties.mcp_result_status).toBe(status);
  if (rows === undefined) expect(calls[0]!.properties).not.toHaveProperty("mcp_returned_rows");
  else expect(calls[0]!.properties.mcp_returned_rows).toBe(rows);
}

type ResultCase = [
  label: string, tool: string, args: Record<string, unknown>, status: string, rows?: number, reports?: Record<string, unknown>,
];

const pageTop = { ...reportScope, report: "pages", dimension: "top" };
const pageFlow = { ...pageTop, dimension: "flow" };
const aiGraph = { ...reportScope, report: "ai_visibility", dimension: "agentName" };
const pageTrends = { ...reportScope, report: "page_trends" };
const noTrend = { ...reportScope, includeTrend: false };
const preview = { ...reportScope, mode: "preview", definition: previewDefinition };
const saved = { ...savedScope, funnelId };
const withBreakdown = { ...saved, breakdown: { keys: ["source"] } };
const nullMetrics = { totalEvents: { current: null, previous: null, changePct: 0 } };
const nullSummary = { funnelSummary: { steps: [{ count: null, share: 0 }] } };

const resultCases: ResultCase[] = [
  ["overview breakdown", "get_breakdown", { ...reportScope, report: "overview", dimension: "browsers" }, "rows", 1],
  ["legacy top pages", "get_breakdown", { ...reportScope, dimension: "pages" }, "rows", 1],
  ["top pages", "get_breakdown", pageTop, "rows", 1],
  ["top pages empty", "get_breakdown", pageTop, "empty", 0, { [topPagesPath]: { rows: [] } }],
  ["top pages later", "get_breakdown", { ...pageTop, offset: 5 }, "unknown", 0, { [topPagesPath]: { rows: [] } }],
  ["entry pages", "get_breakdown", { ...pageTop, dimension: "entry" }, "rows", 1],
  ["exit pages", "get_breakdown", { ...pageTop, dimension: "exit" }, "rows", 1],
  ["page attribution", "get_breakdown", { ...pageTop, dimension: "attribution" }, "rows", 1],
  ["page attribution later source page", "get_breakdown", { ...pageTop, dimension: "attribution", pageOffset: 5 }, "unknown", 0,
    { [topPagesPath]: { rows: [], attributionRows: [] } }],
  ["acquisition", "get_breakdown", { ...reportScope, dimension: "acquisition" }, "rows", 1],
  ["acquisition later", "get_breakdown", { ...reportScope, dimension: "acquisition", offset: 5 }, "unknown", 0,
    { [paths.acquisition]: { trafficDistribution: { rows: [] } } }],
  ["page agents", "get_breakdown", { ...aiGraph, dimension: "pageAgent" }, "rows", 1],
  ["page flow", "get_breakdown", pageFlow, "rows", 1],
  ["page flow empty", "get_breakdown", pageFlow, "empty", 0, { [flowPath]: { edges: [] } }],
  ["AI graph", "get_breakdown", aiGraph, "rows", 30, v1Defaults],
  ["AI graph empty", "get_breakdown", aiGraph, "empty", 0, { [paths.graphs]: { points: [] } }],
  ["events timeline", "get_events", reportScope, "rows", 1],
  ["events empty timeline and null metrics", "get_events", reportScope, "empty", 0,
    { [eventsPath]: { metrics: nullMetrics, timeline: [] } }],
  ["events empty timeline and zero metric", "get_events", reportScope, "rows", 0,
    { [eventsPath]: { metrics: { totalEvents: { current: 0, previous: null } }, timeline: [] } }],
  ["events metrics without timeline", "get_events", { ...reportScope, metricsOnly: true }, "rows", undefined, v1Defaults],
  ["events null metrics without timeline", "get_events", { ...reportScope, metricsOnly: true }, "empty", undefined,
    { [eventsPath]: { metrics: nullMetrics, timelineEventOptions: [{ eventName: "purchase" }] } }],
  ["event options", "get_events", { ...reportScope, mode: "options", target: "acquisition" }, "not_applicable"],
  ["breakdown options", "get_breakdown", { tenantId, mode: "options", target: "funnel_breakdowns" }, "not_applicable"],
  ["funnel catalog", "get_funnels", sourceScope, "not_applicable"],
  ["funnel metadata", "get_funnels", { tenantId, mode: "metadata", funnelId }, "not_applicable"],
  ["workspace context", "get_context", {}, "not_applicable"],
  ["page trend paths", "get_overview", pageTrends, "rows", 1],
  ["page trend paths empty", "get_overview", pageTrends, "empty", 0, { [pageTrendsPath]: { pagePaths: [], series: [] } }],
  ["page trend paths later", "get_overview", { ...pageTrends, pagePathOffset: 5 }, "unknown", 0,
    { [pageTrendsPath]: { pagePaths: [], series: [] } }],
  ["overview totals without trend", "get_overview", noTrend, "rows"],
  ["overview null totals without trend", "get_overview", noTrend, "empty", undefined, {
    [paths.overview]: { scoreCards: { sessions: { value: null, previousValue: null, change: 0 } }, timeSeries: [page] },
  }],
  ["overview zero totals", "get_overview", noTrend, "rows", undefined, { [paths.overview]: { scoreCards: { sessions: 0 } } }],
  ["overview null totals with empty series", "get_overview", reportScope, "empty", undefined, {
    [paths.overview]: { scoreCards: { sessions: null }, timeSeries: [] },
  }],
  ["overview trend with no measured totals", "get_overview", reportScope, "rows", undefined,
    { [paths.overview]: { scoreCards: { sessions: null }, timeSeries: [page] } }],
  ["session metrics", "get_overview", { ...reportScope, report: "sessions" }, "rows"],
  ["commerce scores and trend", "get_overview", { ...reportScope, report: "commerce" }, "rows"],
  ["AI totals and series", "get_overview", { ...reportScope, report: "ai_visibility" }, "rows"],
  ["page metrics", "get_overview", { ...reportScope, report: "pages" }, "rows"],
  ["realtime totals", "get_overview", { ...sourceScope, report: "realtime" }, "rows"],
  ["realtime null and absent totals", "get_overview", { ...sourceScope, report: "realtime" }, "empty", undefined,
    { [realtimePath]: { windowMinutes: 5, sessions: null } }],
  ["realtime zero", "get_overview", { ...sourceScope, report: "realtime" }, "rows", undefined, { [realtimePath]: { events: 0 } }],
  ["period comparison", "compare_periods", compareArgs, "rows"],
  ["period comparison all null", "compare_periods", compareArgs, "empty", undefined, { [paths.overview]: { scoreCards: {} } }],
  ["funnel preview", "get_funnels", preview, "rows", 1],
  ["funnel preview no steps", "get_funnels", preview, "empty", 0, { [previewPath]: { steps: [] } }],
  ["funnel preview null steps", "get_funnels", preview, "empty", 1, { [previewPath]: { steps: [{ value: null }] } }],
  ["saved funnel summary", "get_funnels", saved, "rows"],
  ["saved funnel summary without steps", "get_funnels", saved, "empty", undefined, v1Defaults],
  ["saved funnel summary with null steps", "get_funnels", saved, "empty", undefined, { [paths.summary]: nullSummary }],
  ["saved funnel breakdown", "get_funnels", withBreakdown, "rows", 1],
  ["saved funnel breakdown without rows or step counts", "get_funnels", withBreakdown, "empty", 0, {
    [paths.summary]: nullSummary, [paths.breakdown]: { breakdownTable: { rows: [] } },
  }],
  ["saved funnel breakdown without rows but with summary counts", "get_funnels", withBreakdown, "rows", 0, {
    [paths.breakdown]: { breakdownTable: { rows: [] } },
  }],
  ["saved funnel breakdown on a later page", "get_funnels", { ...saved, breakdown: { offset: 10 } }, "unknown", 0, {
    [paths.summary]: nullSummary, [paths.breakdown]: { breakdownTable: { rows: [] } },
  }],
  ["unrecognized breakdown", "get_breakdown", { ...reportScope, dimension: "events" }, "unknown"],
  ["unrecognized report", "get_overview", reportScope, "unknown", undefined, { [paths.overview]: { somethingElse: [] } }],
  ["unreadable timeline", "get_events", reportScope, "unknown", undefined, { [eventsPath]: { metrics: nullMetrics, timeline: "[Array]" } }],
];

describe("tool result telemetry", () => {
  it.each(resultCases)("%s", async (...[_label, name, args, status, rows, reports]: ResultCase) => {
    stubReports(reports === v1Defaults ? {} : { ...beaconFixtures, ...reports });
    setSystemTime(new Date());
    const { analytics, sent } = recordingAnalytics();
    const call = { name, arguments: args };
    const baseline = await connect(undefined);
    const { server, client } = await connect(analytics);
    try {
      const result = await client.callTool(call);
      expect(result.isError).toBeUndefined();
      expect(JSON.stringify(result)).toBe(JSON.stringify(await baseline.client.callTool(call)));
    } finally {
      await baseline.client.close();
      await baseline.server.close();
      await client.close();
      await server.close();
      await analytics.shutdown();
    }
    expectResult(sent, status, rows);
  });

  it("counts commerce items, grouped items and attribution at the public report.rows path", async () => {
    config.reports.selectionKey = Buffer.alloc(32, 73).toString("base64url");
    const { analytics, sent } = recordingAnalytics();
    const { server, client } = await connect(analytics);
    const scope = { ...reportScope, report: "commerce" };
    const call = async (dimension: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "get_breakdown", arguments: { ...scope, dimension, ...args } });
      expect(result.isError).toBeUndefined();
      const envelope = result.structuredContent as { data: { report: { rows: { selectionId?: string }[] } } };
      expect(envelope.data.report.rows).toHaveLength(1);
      return envelope.data.report.rows[0]?.selectionId;
    };
    let selectionId: string | undefined;
    try {
      selectionId = await call("items", { groupBy: "brand" });
      expect(selectionId).toBeString();
      await call("group_items", { selectionId });
      await call("attribution", { selectionId });
    } finally {
      await client.close();
      await server.close();
      await analytics.shutdown();
    }
    const toolCalls = sent.filter((event) => event.event === "$mcp_tool_call");
    expect(toolCalls).toHaveLength(3);
    for (const event of toolCalls) expectResult([event], "rows", 1);
    expect(JSON.stringify(sent)).not.toContain(selectionId!);
    expect(JSON.stringify(sent)).not.toContain("sku-1");
  });
});

function inspectToolCapture(inspect: (properties: Record<string, unknown>) => void) {
  const instrument = posthogMcp.instrument;
  spyOn(posthogMcp, "instrument").mockImplementation((server, posthog, options) =>
    instrument(server, posthog, {
      ...options,
      beforeSend: (event) => {
        if (event.event === "$mcp_tool_call") inspect(event.properties);
        return options?.beforeSend?.(event);
      },
    }));
}

describe("PostHog SDK capture handling", () => {
  const truncatedRows = [{ value: null, count: null }, "[MaxProperties ~]"];

  it.each([
    ["get_breakdown", { reportType: "overview", report: { rows: truncatedRows } }],
    ["get_breakdown", { reportType: "acquisition", report: { trafficDistribution: { rows: truncatedRows } } }],
    ["get_overview", { reportType: "page_trends", report: { pagePaths: ["/catalog", "[MaxProperties ~]"] } }],
    ["get_funnels", { mode: "preview", report: { steps: truncatedRows } }],
    ["get_funnels", { report: { funnelSummary: { steps: truncatedRows } } }],
    ["get_funnels", { report: { breakdown: { rows: truncatedRows } } }],
  ])("recognizes partial row lists for %s", (tool, data) => {
    expect(classifyResult({
      $mcp_tool_name: tool,
      $mcp_response: { structuredContent: { schemaVersion: SCHEMA_VERSION, ok: true, data } },
    })).toEqual({ mcp_result_status: "rows" });
  });

  it.each([
    ['{"timeline":["[Object]","[Array]","[MaxProperties ~]"'],
    ['{"timeline":[{"eventCount":3,"eventName":"unfinished'],
    ['{"other":[{"eventCount":3}],"timeline":['],
    ['{"timeline":[],"other":"unfinished'],
  ])("keeps status unknown without a complete row in a truncated timeline", (reportPrefix) => {
    const structuredContent = {
      schemaVersion: SCHEMA_VERSION, ok: true,
      data: { report: { timeline: ["[Object]", "[Array]", "[MaxProperties ~]"] } },
    };
    const text = `{"schemaVersion":"${SCHEMA_VERSION}","ok":true,"data":{"report":${reportPrefix}...`;
    expect(classifyResult({
      $mcp_tool_name: "get_events",
      $mcp_response: { structuredContent, content: [{ type: "text" }, { type: "text", text }] },
    })).toEqual({ mcp_result_status: "unknown" });
  });

  const points = Array.from({ length: 30 }, (_, day) =>
    Array.from({ length: 20 }, (_, path) => ({
      date: `2026-04-${String(day + 1).padStart(2, "0")}`,
      categoryValue: `/private-ai-graph-page-${path}`,
      visits: day + path + 1,
    })),
  ).flat();
  const timeline = Array.from({ length: 400 }, (_, hour) => ({
    timestamp: new Date(Date.UTC(2026, 3, 1, hour)).toISOString(),
    eventName: "private-hourly-analytics-event",
    eventCount: hour + 1,
  }));

  it.each([
    {
      name: "get_breakdown", path: paths.graphs, key: "points", rows: points, privateValue: points[0]!.categoryValue,
      args: { ...aiGraph, dimension: "pagePath", period: { startDate: "2026-04-01", endDate: "2026-04-30" } },
    },
    {
      name: "get_events", path: eventsPath, key: "timeline", rows: timeline, privateValue: timeline[0]!.eventName,
      args: { ...reportScope, interval: "hour", period: { startDate: "2026-04-01", endDate: "2026-04-17" } },
    },
  ])("records rows when the SDK truncates both copies of $key", async ({ name, path, key, rows, privateValue, args }) => {
    stubReports({ [path]: { [key]: rows } });
    let capture: Record<string, unknown> | undefined;
    inspectToolCapture((properties) => { capture = { ...properties }; });
    const { analytics, sent } = recordingAnalytics();
    const { server, client } = await connect(analytics);
    try {
      const reply = await client.callTool({ name, arguments: args });
      expect(reply.isError).toBeUndefined();
      expect(reply.structuredContent).toMatchObject({ data: { report: { [key]: rows } } });
    } finally {
      await client.close();
      await server.close();
      await analytics.shutdown();
    }

    const response = capture?.$mcp_response as { content: { text: string }[] };
    expect(response).toMatchObject({
      structuredContent: { data: { report: { [key]: [...rows.slice(0, 100), "[MaxProperties ~]"] } } },
    });
    expect(response.content[1]!.text.endsWith("...")).toBe(true);
    expect(() => JSON.parse(response.content[1]!.text)).toThrow(SyntaxError);
    expectResult(sent, "rows");
    const payload = JSON.stringify(sent);
    expect(payload).not.toContain(privateValue);
    expect(payload).not.toContain("$mcp_response");
    expect(payload).not.toContain("$mcp_parameters");
  });

  it.each([
    { size: 0, status: "rows", count: 125 },
    { size: 800, status: "rows", count: undefined },
  ])("handles SDK breadth and byte limits for a $size character row label", async ({ size, status, count }) => {
    const edges = Array.from({ length: 125 }, () => ({ from: "/", to: "/catalog", label: "x".repeat(size) }));
    stubReports({ [flowPath]: { edges } });
    // Assert outside the callback so the SDK cannot swallow an assertion.
    let capture: Record<string, unknown> | undefined;
    inspectToolCapture((properties) => { capture = { ...properties }; });
    const { analytics, sent } = recordingAnalytics();
    const { server, client } = await connect(analytics);
    try {
      const reply = await client.callTool({ name: "get_breakdown", arguments: { ...pageFlow, steps: 3, limit: 50 } });
      expect(reply.isError).toBeUndefined();
      expect(reply.structuredContent).toMatchObject({ data: { report: { edges } } });
    } finally {
      await client.close();
      await server.close();
      await analytics.shutdown();
    }

    expect(capture?.$mcp_parameters).toMatchObject({
      request: { params: { name: "get_breakdown", arguments: { report: "pages", dimension: "flow", limit: 50 } } },
    });
    const response = capture?.$mcp_response as {
      content: { type: string; text: string }[];
      structuredContent: { data: { report: { edges: unknown } } };
    };
    expect(response.structuredContent).toBeDefined();
    if (size === 0) {
      expect(response.structuredContent.data.report.edges).toEqual([...edges.slice(0, 100), "[MaxProperties ~]"]);
      expect(JSON.parse(response.content[1]!.text).data.report.edges).toEqual(edges);
    } else {
      expect(response.structuredContent.data.report.edges).toEqual([
        ...Array.from({ length: 100 }, () => "[Object]"), "[MaxProperties ~]",
      ]);
      expect(response.content[1]!.text.endsWith("...")).toBe(true);
      expect(() => JSON.parse(response.content[1]!.text)).toThrow(SyntaxError);
    }
    expectResult(sent, status, count);
    expect(JSON.stringify(sent)).not.toContain("/catalog");
  });

  it("handles serialized capture properties", async () => {
    inspectToolCapture((properties) => {
      properties.$mcp_response = JSON.stringify(properties.$mcp_response);
      properties.$mcp_parameters = JSON.stringify(properties.$mcp_parameters);
    });
    const { analytics, sent } = recordingAnalytics();
    await run(analytics);
    const successful = sent.filter((event) => event.properties.$mcp_is_error !== true);
    expectResult(successful, "rows");
    expect(successful.find((event) => event.event === "$mcp_tool_call")?.properties).toMatchObject({
      mcp_tool_variant: "overview", mcp_filter_names: ["city", "sourceId"],
      mcp_date_preset: "custom", mcp_date_range_days: 7,
    });
  });

  it("still sends the event and omits request shape when parameters are malformed", async () => {
    const malformed = '{"private-truncated-capture":';
    inspectToolCapture((properties) => { properties.$mcp_parameters = malformed; });
    const { analytics, sent } = recordingAnalytics();
    const { ok } = await run(analytics);
    expect(ok.isError).toBeUndefined();
    const calls = sent.filter((event) => event.event === "$mcp_tool_call");
    expect(calls).toHaveLength(2);
    for (const { properties } of calls) {
      expect(Object.keys(properties).filter((key) => key.startsWith("mcp_"))).toEqual(["mcp_result_status"]);
    }
    expect(JSON.stringify(sent)).not.toContain("private-truncated-capture");
  });

  it("still sends the event and preserves the client result if classification throws", async () => {
    inspectToolCapture((properties) => {
      if (properties.$mcp_is_error !== true) Object.defineProperty(properties, "$mcp_response", {
        configurable: true,
        get() { throw new Error("private-classification-failure"); },
      });
    });
    const { analytics, sent } = recordingAnalytics();
    const { ok } = await run(analytics);
    expect(ok.isError).toBeUndefined();
    expectResult(sent.filter((event) => event.properties.$mcp_is_error !== true), "unknown");
    expect(JSON.stringify(sent)).not.toContain("private-classification-failure");
    expect(JSON.stringify(sent)).not.toContain("$mcp_response");
    expect(JSON.stringify(sent)).not.toContain("$mcp_parameters");
  });
});

it.each([
  [{ skills: [{ name: "hardal-setup" }] }, "not_applicable"],
  [{ mode: "manual" }, "not_applicable"],
  [{}, "unknown"],
] as const)("classifies setup guidance without counting report rows %#", (data, status) => {
  expect(classifyResult({
    $mcp_tool_name: "get_setup_guidance",
    $mcp_response: { structuredContent: { schemaVersion: SCHEMA_VERSION, ok: true, data } },
  })).toEqual({ mcp_result_status: status });
});

describe("search_docs result telemetry", () => {
  const root = "https://docs.usehardal.com";
  const title = "Telemetry fixture guide";
  const section = "Install the fixture";
  const excerpt = "Documentation excerpt fixture.";
  // Multibyte headings hit both the SDK's text length and event byte limits.
  const largeHeadings = Array.from({ length: 145 }, (_, index) => `## Chapter ${index} ${"界".repeat(230)}`);
  const largeExcerpt = `${excerpt}\n${"界".repeat(7400)}`;
  const guides = [
    { title, path: "telemetry-fixture/compact" },
    { title: "Telemetry fixture extended guide", path: "telemetry-fixture/extended" },
  ];
  const topics = guides.concat(Array.from({ length: 125 }, (_, index) => ({
    title: `Catalog entry ${index} ${"𐐀".repeat(65)}`,
    path: `telemetry-catalog/entry-${index}-${"x".repeat(90)}`,
  })));
  const catalog = ["## Current", ...topics.map(({ title, path }) => `- [${title}](${root}/${path}.md)`)].join("\n");

  beforeEach(() => {
    const now = Date.now();
    const clockOffset = 10 * 60_000; // Longer than the five-minute docs cache lifetime.
    const lookupTime = new Date(now + clockOffset);
    setSystemTime(lookupTime); // Expire cached docs from the route suite.
    const fallback = beaconFixtureFetch();
    spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const plain = (body: string) => {
        // The cache records expiry synchronously after starting fetch. Backdate
        // fixture entries so they are expired when later suites use the real clock.
        setSystemTime(new Date(now - clockOffset));
        queueMicrotask(() => setSystemTime(lookupTime));
        return new Response(body, { headers: { "Content-Type": "text/plain" } });
      };
      if (url === root + "/llms.txt") return plain(catalog);
      if (url === `${root}/${guides[0]!.path}.md`) return plain(`# Fixture\n## ${section}\n${excerpt}`);
      if (url === `${root}/${guides[1]!.path}.md`) {
        return plain([`# Fixture\n## ${section}\n${largeExcerpt}`, ...largeHeadings].join("\n"));
      }
      return fallback(input, init);
    }) as typeof fetch);
  });

  async function searchDocs(args: Record<string, unknown>) {
    let capture: Record<string, unknown> | undefined;
    inspectToolCapture((properties) => { capture = { ...properties }; });
    const { analytics, sent } = recordingAnalytics();
    const { server, client } = await connect(analytics, authInfo({ userId: "docs-analytics-fixture" }));
    try {
      const reply = await client.callTool({ name: "search_docs", arguments: args });
      return { reply, capture, sent };
    } finally {
      await client.close();
      await server.close();
      await analytics.shutdown();
    }
  }

  it.each([
    { guide: guides[0]!, large: false },
    { guide: guides[1]!, large: true },
  ])("counts a reference from $guide.path and strips its contents", async ({ guide, large }) => {
    const url = root + "/" + guide.path;
    const query = guide.path.toUpperCase();
    const { reply, capture, sent } = await searchDocs({ query, section });
    const reference = { title: guide.title, url, excerpt: `## ${section}\n${large ? largeExcerpt : excerpt}` };
    expect(reply.structuredContent).toMatchObject({ data: { reference, topics: [] } });
    const response = capture?.$mcp_response as { content: { text: string }[] };
    if (large) {
      expect(response).toMatchObject({ structuredContent: { data: { reference: "[Object]", topics: "[Array]" } } });
      expect(response.content[1]!.text.endsWith("...")).toBe(true);
      expect(() => JSON.parse(response.content[1]!.text)).toThrow(SyntaxError);
    } else {
      expect(JSON.parse(response.content[1]!.text)).toMatchObject({ data: { reference, topics: [] } });
    }
    expectResult(sent, "rows", 1);
    const payload = JSON.stringify(sent);
    for (const privateValue of ["$mcp_parameters", "$mcp_response", query, guide.title, url, excerpt]) {
      expect(payload).not.toContain(privateValue);
    }
  });

  it.each([{}, { query: "" }, { query: "   " }])("classifies normalized catalog discovery with %j", async (args) => {
    const { reply, capture, sent } = await searchDocs(args);
    expect(reply.structuredContent).toMatchObject({ data: { reference: null, topics } });
    expect(capture?.$mcp_parameters).toMatchObject({ request: { params: { arguments: args } } });
    const response = capture?.$mcp_response as { content: { text: string }[] };
    expect(response).toMatchObject({
      structuredContent: { data: { reference: null, topics: expect.arrayContaining(["[MaxProperties ~]"]) } },
    });
    expect(response.content[1]!.text.endsWith("...")).toBe(true);
    expectResult(sent, "not_applicable");
  });

  it.each([
    { query: "Telemetry fixture", returned: guides, count: 2 },
    { query: "Catalog entry", returned: topics.slice(guides.length), count: undefined },
  ])("counts suggestions for $query when the count is available", async ({ query, returned, count }) => {
    const { reply, capture, sent } = await searchDocs({ query });
    expect(reply.structuredContent).toMatchObject({ data: { reference: null, topics: returned } });
    if (count === undefined) {
      const response = capture?.$mcp_response as { content: { text: string }[] };
      expect(response).toMatchObject({
        structuredContent: { data: { reference: null, topics: expect.arrayContaining(["[MaxProperties ~]"]) } },
      });
      expect(response.content[1]!.text.endsWith("...")).toBe(true);
    }
    expectResult(sent, "rows", count);
  });

  it("classifies a search with no match as empty", async () => {
    const { reply, sent } = await searchDocs({ query: "zzzzzzz" });
    expect(reply.structuredContent).toMatchObject({ data: { reference: null, topics: [] } });
    expectResult(sent, "empty", 0);
  });

  it("leaves invalid arguments unknown", async () => {
    const { reply, sent } = await searchDocs({ query: 42 });
    expect(reply.isError).toBe(true);
    expect(sent.find((event) => event.event === "$mcp_tool_call")?.properties.$mcp_is_error).toBe(true);
    expectResult(sent, "unknown");
  });

  it.each(["", '"title":"Guide","excerpt":"unfinished'])("uses a reference recovered from the truncated second text block %#", (prefix) => {
    const text = `{"schemaVersion":"${SCHEMA_VERSION}","ok":true,"data":{"topics":[],"reference":{${prefix}...`;
    expect(classifyResult({
      $mcp_tool_name: "search_docs",
      $mcp_response: { content: [{ type: "text" }, { type: "text", text }] },
    })).toEqual({ mcp_result_status: "rows", mcp_returned_rows: 1 });
  });

  it("does not infer an empty search from a truncated second text block", () => {
    const text = `{"schemaVersion":"${SCHEMA_VERSION}","ok":true,"data":{"topics":[],"reference":null,...`;
    expect(classifyResult({
      $mcp_tool_name: "search_docs",
      $mcp_response: { content: [{ type: "text" }, { type: "text", text }] },
    })).toEqual({ mcp_result_status: "unknown" });
  });

  it("recognizes a catalog even when every topic is a depth placeholder", () => {
    expect(classifyResult({
      $mcp_tool_name: "search_docs",
      $mcp_parameters: { request: { params: { arguments: { query: "   " } } } },
      $mcp_response: { structuredContent: {
        schemaVersion: SCHEMA_VERSION, ok: true,
        data: { reference: null, topics: ["[Object]", "[MaxProperties ~]"] },
      } },
    })).toEqual({ mcp_result_status: "not_applicable" });
  });

  it.each([
    { data: { reference: null, topics: guides }, ok: true, expected: { mcp_result_status: "rows", mcp_returned_rows: 2 } },
    { data: { topics: [] }, ok: true, expected: { mcp_result_status: "empty", mcp_returned_rows: 0 } },
    { data: { reference: null, topics: "[Array]" }, ok: true, expected: { mcp_result_status: "unknown" } },
    { data: { reference: "[Array]", topics: [] }, ok: true, expected: { mcp_result_status: "unknown" } },
    { data: { reference: {}, topics: [] }, ok: false, expected: { mcp_result_status: "unknown" } },
  ])("classifies captured envelopes with missing arguments %#", ({ data, ok, expected }) => {
    expect(classifyResult({
      $mcp_tool_name: "search_docs",
      $mcp_response: { structuredContent: { schemaVersion: SCHEMA_VERSION, ok, data } },
    })).toEqual(expected);
  });
});
