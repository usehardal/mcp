import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../src/mcp/server";
import * as reportsClient from "../../src/reports/client";
import { beaconFixtures, envelopeCases, leakyPath, tenantId } from "./fixtures";

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: { schemaVersion: string; ok: boolean; context: Record<string, any>; data: Record<string, any> };
};

let single: Mock<typeof reportsClient.reportsApiRequest>;
let many: Mock<typeof reportsClient.reportsApiRequests>;
let logged: string[];
const consoleSpies: Array<Mock<typeof console.error>> = [];

function fixture(request: reportsClient.ReportRequest | string) {
  const path = typeof request === "string" ? request : request.path;
  const data = beaconFixtures[path];
  if (!data) throw new Error(`No fixture for ${path}`);
  return { data: structuredClone(data) };
}

async function connect() {
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "envelope-test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  await client.listTools();
  return { server, client };
}

function leaves(value: unknown, prefix = ""): Array<[string, unknown]> {
  if (Array.isArray(value)) return value.flatMap((entry, index) => leaves(entry, `${prefix}/${index}`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, entry]) => leaves(entry, `${prefix}/${key}`));
  return [[prefix, value]];
}

function at(value: unknown, path: string): unknown {
  return path.split("/").slice(1).reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value);
}

const stripped = (value: unknown) => typeof value === "string" && /^(?:\/|https?:\/\/)/.test(value) ? value.replace(/[?#].*$/, "") : value;

beforeEach(() => {
  logged = [];
  for (const level of ["debug", "info", "warn", "error"] as const) {
    consoleSpies.push(spyOn(console, level).mockImplementation((...parts: unknown[]) => { logged.push(parts.join(" ")); }));
  }
  single = spyOn(reportsClient, "reportsApiRequest").mockImplementation(
    (async (_auth: unknown, request: reportsClient.ReportRequest | string) => fixture(request)) as typeof reportsClient.reportsApiRequest,
  );
  many = spyOn(reportsClient, "reportsApiRequests").mockImplementation(
    (async (_auth: unknown, requests: readonly reportsClient.ReportRequest[]) => requests.map((request) => fixture(request))) as typeof reportsClient.reportsApiRequests,
  );
});

afterEach(() => {
  single.mockRestore();
  many.mockRestore();
  for (const spy of consoleSpies.splice(0)) spy.mockRestore();
});

describe("tool result envelope", () => {
  it("advertises an output schema for every tool", async () => {
    const { server, client } = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(8);
      for (const tool of tools) expect(tool.outputSchema?.type).toBe("object");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(envelopeCases.map((entry) => [entry.tool, entry.args, entry] as const))("%s %j keeps every upstream field", async (tool, args, entry) => {
    const { server, client } = await connect();
    try {
      const result = await client.callTool({ name: tool, arguments: args }) as ToolResult;
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ schemaVersion: "1.0.0", ok: true });
      expect(JSON.parse(result.content[1]!.text!)).toEqual(result.structuredContent);
      const actual = entry.actual(result.structuredContent!.data);
      for (const [path, value] of leaves(entry.expected(structuredClone(beaconFixtures[entry.upstream]!)))) {
        expect([path, at(actual, path)]).toEqual([path, stripped(value)]);
      }
      expect(JSON.stringify(result)).not.toContain("utm_source=leak");
      if (tool !== "get_context") expect(result.structuredContent!.context).toMatchObject({ tenantId, timezoneOrigin: expect.any(String) });
      expect(logged.join("\n")).not.toContain("kept");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("discloses pagination, missing values and stripped paths without touching values", async () => {
    const { server, client } = await connect();
    try {
      const top = await client.callTool({ name: "get_breakdown", arguments: { tenantId, period: { startDate: "2026-04-01", endDate: "2026-04-07" }, report: "pages", dimension: "top" } }) as ToolResult;
      expect(top.structuredContent!.data.report.rows[0]).toMatchObject({ pagePath: "/catalog", scrollDepth: null, sessions: 9, nested: { note: "kept" } });
      expect(top.structuredContent!.data.report.pagination).toEqual({ limit: 20, offset: 0, total: 1, returnedRows: 1, hasMore: false, truncated: false });
      expect(top.structuredContent!.context).toMatchObject({
        redactedLabels: 1,
        missingValues: [{ path: "/data/report/rows/*/scrollDepth", reason: "upstream_null", count: 1 }],
        completeness: { complete: true, returnedRows: 1, limit: 20, hasMore: false },
        range: { startDate: "2026-04-01", endDate: "2026-04-07", timezone: "Europe/Istanbul" },
        timezoneOrigin: "default",
        source: { mode: "all_sources", sourceId: null },
      });
      const realtime = await client.callTool({ name: "get_overview", arguments: { tenantId, report: "realtime" } }) as ToolResult;
      expect(realtime.structuredContent!.data).toMatchObject({ timeBasis: "rolling_window", range: null });
      expect(realtime.structuredContent!.context.missingValues).toEqual([]);
      expect(realtime.structuredContent!.context).toMatchObject({ timeBasis: "rolling_window", window: { minutes: 5 } });
      const trends = await client.callTool({ name: "get_overview", arguments: { tenantId, report: "page_trends", pagePaths: ["/catalog"] } }) as ToolResult;
      expect(trends.structuredContent!.context.completeness).toEqual({ complete: true, reason: null, returnedRows: 1, limit: 20, hasMore: false });
      expect(trends.structuredContent!.data.report.pagePathPagination).toEqual({ limit: 20, offset: 0, hasMore: false, total: null, returnedRows: 1, truncated: false });
      const context = await client.callTool({ name: "get_context", arguments: {} }) as ToolResult;
      expect(context.structuredContent!.data.pagination).toEqual({ total: 1, limit: 1, offset: 0, hasNext: false, returnedRows: 1, hasMore: false, truncated: false });
      const options = await client.callTool({ name: "get_breakdown", arguments: { tenantId, mode: "options", target: "funnel_pages", search: "/catalog?x=1#f" } }) as ToolResult;
      expect(options.structuredContent!.context.filters).toContainEqual({ name: "search", status: "applied", value: "/catalog" });
      expect(options.structuredContent!.context.redactedLabels).toBe(2);
      const acquisition = await client.callTool({ name: "get_breakdown", arguments: { tenantId, dimension: "acquisition" } }) as ToolResult;
      expect(acquisition.structuredContent!.data.report.trafficDistribution.pagination).toMatchObject({ limit: 20, offset: 0, total: 1, returnedRows: 1, hasMore: false });
      expect(acquisition.structuredContent!.data.appliedFilters.consent).toBe("consented_traffic");
      expect(acquisition.structuredContent!.context.currency).toEqual({ reportingCurrency: "TRY", status: "available", excludedCount: 0 });
      expect(acquisition.structuredContent!.context.filters).toContainEqual({ name: "trafficScope", status: "applied", value: "consented_traffic" });
      expect(acquisition.structuredContent!.context.filters).toContainEqual({ name: "attributionModel", status: "applied", value: "last_touch" });
      const compared = await client.callTool({ name: "compare_periods", arguments: { tenantId, report: "acquisition", period: { startDate: "2026-04-01", endDate: "2026-04-07" }, comparison: { mode: "previous_period" } } }) as ToolResult;
      expect(compared.structuredContent!.context.filters).toContainEqual({ name: "attributionModel", status: "applied", value: "last_touch" });
      expect(acquisition.structuredContent!.context.previousRange).toEqual({ startDate: "2026-03-25", endDate: "2026-03-31", timezone: "Europe/Berlin" });
      expect(leakyPath.startsWith("/catalog")).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("answers failures with the error envelope in text content and no upstream detail", async () => {
    single.mockRejectedValue(new Error("Reports API request to /reports/overview failed: tenant-not-granted"));
    const { server, client } = await connect();
    try {
      const rejected = await client.callTool({ name: "get_overview", arguments: { tenantId, interval: "weekly" } }) as ToolResult;
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toBeUndefined();
      const rejectedEnvelope = JSON.parse(rejected.content[1]!.text!);
      expect(rejectedEnvelope).toMatchObject({ schemaVersion: "1.0.0", ok: false, error: { code: "invalid-arguments", retryable: false } });
      expect(rejectedEnvelope.error.message).toContain("interval");
      expect(single).not.toHaveBeenCalled();
      const unsupported = await client.callTool({ name: "get_overview", arguments: { tenantId, report: "pages", interval: "hour" } }) as ToolResult;
      expect(unsupported.isError).toBe(true);
      expect(unsupported.structuredContent).toBeUndefined();
      expect(JSON.parse(unsupported.content[1]!.text!)).toMatchObject({
        schemaVersion: "1.0.0", ok: false, error: { code: "unsupported-filter", retryable: false, retryAfterSeconds: null },
      });
      const failed = await client.callTool({ name: "get_overview", arguments: { tenantId } }) as ToolResult;
      expect(failed.isError).toBe(true);
      expect(JSON.parse(failed.content[1]!.text!).error.code).toBe("upstream-contract-mismatch");
      expect(JSON.stringify(failed)).not.toContain("/reports/overview");
    } finally {
      await client.close();
      await server.close();
    }
  });

  const period = { startDate: "2026-04-01", endDate: "2026-04-07" };
  it.each<[string, string, object, string, string]>([
    ["Acquisition country filter", "get_breakdown", { report: "acquisition", dimension: "channels", period, filters: { country: "secret-value" } },
      "unsupported-filter", "country is unsupported for Acquisition filters. Supported: attributionModel, attributionWindowDays, trafficScope, conversionEventNames, eventMetricNames, aiFocus, filter."],
    ["Acquisition item filter", "get_breakdown", { report: "acquisition", dimension: "channels", period, filters: { filter: { field: "brand", value: "secret-value" } } },
      "invalid-arguments", 'filters.filter.field: Invalid option: expected one of "source"|"medium"|"campaign"|"channel"'],
    ["Acquisition dimension", "get_breakdown", { report: "acquisition", dimension: "countries", period },
      "invalid-arguments", "Unknown Acquisition breakdown dimension. Supported: channels, campaigns, source, medium."],
    ["Commerce items sort", "get_breakdown", { report: "commerce", dimension: "items", period, sortBy: "sessions" },
      "invalid-arguments", 'sortBy: Invalid option: expected one of "item_name"|"item_id"|"brand"|"category"|"price"|"quantity"|"coupon"|"discount"|"view_item_count"|"add_to_cart_count"|"orders"|"items"|"revenue"'],
    ["Commerce items country filter", "get_breakdown", { report: "commerce", dimension: "items", period, filters: { country: "secret-value" } },
      "unsupported-filter", "country is unsupported for Commerce items filters. Supported: filter."],
    ["Commerce dimension", "get_breakdown", { report: "commerce", dimension: "campaigns", period },
      "invalid-arguments", "Unknown Commerce breakdown dimension. Supported: items, group_items, attribution."],
    ["Entry pages channel filter", "get_breakdown", { report: "pages", dimension: "entry", period, filters: { channel: "secret-value" } },
      "unsupported-filter", "channel is unsupported for pages/entry. It takes no filters."],
    ["Commerce overview country filter", "get_overview", { report: "commerce", period, filters: { country: "secret-value" } },
      "unsupported-filter", "filters is unsupported for commerce. Supported: tenantId, sourceId, period, timeframe, startDate, endDate, timezone, interval."],
    ["Long period", "get_overview", { period: { startDate: "2026-01-01", endDate: "2026-06-30" } },
      "range-too-large", "A report period can contain at most 90 calendar days. Use a separate call for each part of a longer period. Do not add up unique visitors across calls."],
  ])("explains a rejected %s and what is supported", async (_name, tool, args, code, message) => {
    const { server, client } = await connect();
    try {
      const result = await client.callTool({ name: tool, arguments: { tenantId, ...args } }) as ToolResult;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toBe(`${code}: ${message}`);
      expect(JSON.parse(result.content[1]!.text!).error).toMatchObject({ code, message });
      expect(JSON.stringify(result)).not.toContain("secret-value");
      expect(single).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  const FUNNEL = "33333333-3333-4333-8333-333333333333";
  const SOURCE = "22222222-2222-4222-8222-222222222222";
  const OTHER_SOURCE = "44444444-4444-4444-8444-444444444444";
  const range = { startDate: "2026-04-01", endDate: "2026-04-07" };
  const previous = { startDate: "2026-03-25", endDate: "2026-03-31" };

  it.each<[string, string, object, object, string[] | undefined]>([
    ["sources in Acquisition", "get_breakdown", { report: "acquisition", dimension: "sources", period },
      { report: "acquisition", dimension: "source", period }, undefined],
    ["a target on the events overview", "get_events", { mode: "overview", target: "commerce", period }, { period }, ["target"]],
    ["dates on the funnel list", "get_funnels", { mode: "list", timeframe: "custom", ...range, timezone: "Europe/Istanbul" },
      { mode: "list" }, ["timeframe", "startDate", "endDate", "timezone"]],
    ["dates on funnel event options", "get_events", { mode: "options", target: "funnel", ...range },
      { mode: "options", target: "funnel" }, ["startDate", "endDate"]],
    ["a custom timeframe next to period", "get_breakdown", { report: "acquisition", dimension: "channels", timeframe: "custom", period },
      { report: "acquisition", dimension: "channels", period }, undefined],
    ["the same dates in both forms", "get_overview", { period, timeframe: "custom", ...range }, { period }, undefined],
    ["current dates with a comparison mode", "compare_periods",
      { currentStart: range.startDate, currentEnd: range.endDate, comparison: { mode: "previous_period" } },
      { period, comparison: { mode: "previous_period" } }, undefined],
    ["the same comparison in both forms", "compare_periods", {
      period, comparison: previous, currentStart: range.startDate, currentEnd: range.endDate,
      previousStart: previous.startDate, previousEnd: previous.endDate,
    }, { period, comparison: previous }, undefined],
  ])("accepts %s", async (_name, tool, args, plain, ignoredArguments) => {
    const { server, client } = await connect();
    const requests = () => [...single.mock.calls, ...many.mock.calls].map(([, ...sent]) => sent);
    try {
      const expected = await client.callTool({ name: tool, arguments: { tenantId, ...plain } }) as ToolResult;
      const expectedRequests = requests();
      single.mockClear();
      many.mockClear();
      const result = await client.callTool({ name: tool, arguments: { tenantId, ...args } }) as ToolResult;
      expect(expected.isError).toBeUndefined();
      expect(result.isError).toBeUndefined();
      expect(requests()).toEqual(expectedRequests);
      expect(result.structuredContent!.context.ignoredArguments).toEqual(ignoredArguments);
      expect(result.structuredContent!.data).toEqual(expected.structuredContent!.data);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each<[string, string, object, string]>([
    ["period and dates", "get_overview", { period, startDate: "2026-04-02", endDate: "2026-04-07" },
      "invalid-arguments: period and the timeframe or date fields describe different dates. Use only period."],
    ["period and a preset timeframe", "get_overview", { period, timeframe: "last7days" },
      "invalid-arguments: period and the timeframe or date fields describe different dates. Use only period."],
    ["current dates", "compare_periods",
      { period, comparison: previous, currentStart: "2026-04-02", currentEnd: "2026-04-07" },
      "invalid-arguments: period and currentStart/currentEnd describe different dates. Use only period and comparison."],
    ["previous dates", "compare_periods",
      { period, comparison: previous, previousStart: "2026-03-24", previousEnd: "2026-03-31" },
      "invalid-arguments: comparison and previousStart/previousEnd describe different dates. Use only period and comparison."],
    ["half a comparison", "compare_periods", { period, comparison: previous, currentStart: "2026-04-01" },
      "invalid-date-range: Supply both currentStart and currentEnd."],
  ])("rejects conflicting %s", async (_name, tool, args, message) => {
    const { server, client } = await connect();
    try {
      const result = await client.callTool({ name: tool, arguments: { tenantId, ...args } }) as ToolResult;
      expect(result.content[0]!.text).toBe(message);
      expect(single).not.toHaveBeenCalled();
      expect(many).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each<[string, object, string]>([
    ["overview", { report: "overview" }, "channels, sources, countries, cities, devices, browsers, operating_systems, pages"],
    ["acquisition", { report: "acquisition" }, "channels, campaigns, source, medium"],
    ["pages", { report: "pages" }, "top, attribution, entry, exit, flow"],
    ["commerce", { report: "commerce" }, "items, group_items, attribution"],
    ["AI Visibility", { report: "ai_visibility" }, "agentName, agentPlatform, agentCategory, pagePath, pageAgent"],
  ])("lists the dimensions when %s has none", async (_name, args, supported) => {
    const { server, client } = await connect();
    try {
      const result = await client.callTool({ name: "get_breakdown", arguments: { tenantId, period, ...args } }) as ToolResult;
      expect(result.content[0]!.text).toBe(`invalid-arguments: Select a breakdown dimension. Supported: ${supported}.`);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each<[string, string | null, string, string | undefined]>([
    ["runs a saved funnel for its own source", SOURCE, SOURCE, undefined],
    ["rejects another source for a saved funnel", SOURCE, OTHER_SOURCE,
      "invalid-arguments: This saved funnel uses another source, which metadata mode shows. Remove sourceId to use it, or preview the same steps with your sourceId."],
    ["rejects one source for a funnel that covers all sources", null, SOURCE,
      "invalid-arguments: This saved funnel covers all sources. Remove sourceId to use it, or preview the same steps with your sourceId."],
  ])("%s", async (_name, saved, requested, message) => {
    single.mockImplementation((async (_auth: unknown, path: string) => (
      path === `/funnels/${FUNNEL}` ? { data: { funnelId: FUNNEL, sourceId: saved } } : { data: { steps: [] } }
    )) as typeof reportsClient.reportsApiRequest);
    const { server, client } = await connect();
    try {
      const result = await client.callTool({ name: "get_funnels", arguments: { tenantId, mode: "saved", funnelId: FUNNEL, sourceId: requested, period } }) as ToolResult;
      if (message) {
        expect(result.content[0]!.text).toBe(message);
        expect(single).toHaveBeenCalledTimes(1);
        return;
      }
      expect(result.isError).toBeUndefined();
      const [, path, query] = single.mock.calls[1]!;
      expect(path).toBe(`/funnels/${FUNNEL}/summary`);
      expect(query?.sourceId).toBeUndefined();
      expect(result.structuredContent!.context.source).toEqual({ mode: "saved_funnel", sourceId: null });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("names the rejected argument in fields", async () => {
    const { server, client } = await connect();
    try {
      const result = await client.callTool({ name: "get_breakdown", arguments: { tenantId, report: "commerce", dimension: "items", sortBy: "sessions" } }) as ToolResult;
      expect(JSON.parse(result.content[1]!.text!).error.fields).toEqual(["sortBy"]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
