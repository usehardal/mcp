import { describe, expect, it } from "bun:test";
import { requestShape } from "../../src/analytics/request-shape";

function shape(tool: string, args: Record<string, unknown> = {}) {
  return requestShape(tool, { request: { params: { arguments: args } } });
}

describe("MCP request shape", () => {
  it.each([
    ["get_context", {}, "context"],
    ["get_overview", {}, "overview"],
    ["get_overview", { report: "page_trends" }, "page_trends"],
    ["get_breakdown", {}, "other"],
    ["get_breakdown", { dimension: "acquisition" }, "acquisition"],
    ["get_breakdown", { dimension: "pages" }, "pages"],
    ["get_breakdown", { dimension: "events" }, "events"],
    ["get_breakdown", { dimension: "commerce" }, "other"],
    ["get_breakdown", { report: "overview", dimension: "pages" }, "overview"],
    ["get_breakdown", { mode: "options", report: "overview" }, "options"],
    ["get_events", {}, "overview"],
    ["get_events", { mode: "options" }, "options"],
    ["get_events", { mode: "options", target: "acquisition" }, "options:acquisition"],
    ["get_events", { mode: "options", target: "commerce" }, "options:commerce"],
    ["get_events", { mode: "options", target: "funnel" }, "options:funnel"],
    ["get_events", { mode: "options:funnel" }, "other"],
    ["get_events", { target: "funnel" }, "other"],
    ["get_funnels", {}, "list"],
    ["get_funnels", { funnelId: "private-funnel-id" }, "saved"],
    ["get_funnels", { mode: "metadata", funnelId: "private-funnel-id" }, "metadata"],
    ["get_funnels", { mode: "preview" }, "preview"],
    ["get_funnels", { mode: "saved" }, "saved"],
    ["compare_periods", {}, "overview"],
    ["compare_periods", { report: "acquisition" }, "acquisition"],
    ["get_overview", { report: "private-report" }, "other"],
    ["search_docs", {}, "other"],
  ] as const)("derives the %s variant for %j", (tool, args, expected) => {
    expect(shape(tool, args).mcp_tool_variant).toBe(expected);
  });

  it("sorts and deduplicates dimensions and metrics and buckets unknown values", () => {
    expect(shape("get_breakdown", {
      dimension: "source", groupBy: "source", sortBy: "bounce_rate",
      columns: ["sessions", "bounce_rate", "private-metric", "revenue_per_conversion", "private-metric-2"],
    })).toMatchObject({
      mcp_dimensions: ["source"],
      mcp_metrics: ["bounce_rate", "other", "revenue_per_conversion", "sessions"],
    });
    expect(shape("get_breakdown", { dimension: "private-dimension", groupBy: "none" }).mcp_dimensions).toEqual(["other"]);
    expect(shape("get_breakdown", { groupBy: "none" })).not.toHaveProperty("mcp_dimensions");
  });

  it("caps sorted funnel dimensions at five and breakdown metrics at thirteen", () => {
    expect(shape("get_funnels", {
      breakdown: { keys: ["source", "medium", "country", "browser", "city", "country"], sortBy: "stepCount" },
      definition: { breakdowns: [{ breakdownKey: "channel" }, { breakdownKey: "private-funnel-dimension" }] },
    })).toMatchObject({
      mcp_dimensions: ["browser", "channel", "city", "country", "medium"],
      mcp_metrics: ["stepCount"],
    });
    expect(shape("get_funnels", {
      definition: { breakdowns: [{ breakdownKey: "source" }, { breakdownKey: "private-funnel-dimension" }] },
    }).mcp_dimensions).toEqual(["other", "source"]);
    expect(shape("get_breakdown", {
      columns: [
        "sessions", "revenue_per_conversion", "revenue", "quantity", "price", "orders", "medium",
        "items", "item_name", "item_id", "discount", "coupon", "conversion_rate",
      ],
      sortBy: "bounce_rate",
    }).mcp_metrics).toEqual([
      "bounce_rate", "conversion_rate", "coupon", "discount", "item_id", "item_name",
      "items", "medium", "orders", "price", "quantity", "revenue", "revenue_per_conversion",
    ]);
  });

  it("collects only allowlisted filter and control names", () => {
    expect(shape("get_breakdown", {
      filters: {
        filter: { field: "campaign", value: "private-filter" },
        isAi: false, trafficScope: "private-scope", conversionEventNames: ["private-conversion"],
        "private-filter-name": "private-filter-value", city: undefined,
      },
      trafficScope: "private-scope", search: "private-search", sourceId: "private-source",
      destinationPath: "/private-destination", pagePaths: ["/private-page"], engagedEventNames: ["private-engagement"],
      metricEventNames: ["private-event"], conversionEventNames: ["private-conversion"],
      timeline: { eventNames: ["private-timeline"] }, selectionId: "private-selection",
    })).toEqual({
      mcp_tool_variant: "other",
      mcp_filter_names: [
        "conversionEventNames", "destinationPath", "engagedEventNames", "filter:campaign", "isAi", "metricEventNames",
        "other", "pagePaths", "search", "selectionId", "sourceId", "timeline", "trafficScope",
      ],
      mcp_date_preset: "default",
      mcp_date_range_days: 7,
    });
    expect(shape("get_breakdown", {
      filters: { filter: { field: "private-field", value: "private-filter" } },
    }).mcp_filter_names).toEqual(["other"]);
  });

  it.each([
    ["get_context", {}],
    ["get_overview", { report: "realtime" }],
    ["get_funnels", {}],
    ["get_funnels", { mode: "metadata", funnelId: "private-funnel-id" }],
    ["get_breakdown", { mode: "options", target: "funnel_breakdowns" }],
    ["get_events", { mode: "options", target: "funnel" }],
  ] as const)("omits dates on the no-range %s call with %j", (tool, args) => {
    const properties = shape(tool, { ...args, period: { preset: "last30days" } });
    expect(properties).not.toHaveProperty("mcp_date_preset");
    expect(properties).not.toHaveProperty("mcp_date_range_days");
  });

  it.each([["today", 1], ["yesterday", 1], ["last7days", 7], ["last30days", 30]] as const)(
    "maps the %s period and legacy timeframe to %i days", (preset, days) => {
      for (const args of [{ period: { preset } }, { timeframe: preset }]) {
        expect(shape("get_overview", args)).toMatchObject({ mcp_date_preset: preset, mcp_date_range_days: days });
      }
    },
  );

  it("defaults to seven days when the report has no range arguments", () => {
    expect(shape("get_overview")).toMatchObject({ mcp_date_preset: "default", mcp_date_range_days: 7 });
    expect(shape("get_overview", { timeframe: "private-timeframe" })).not.toHaveProperty("mcp_date_preset");
  });

  it("counts inclusive custom days in UTC for period and legacy date fields", () => {
    const dates = { startDate: "2026-03-28", endDate: "2026-03-30" };
    for (const args of [{ period: dates }, { timeframe: "custom", ...dates }, dates]) {
      expect(shape("get_overview", { ...args, timezone: "Europe/Berlin" }))
        .toMatchObject({ mcp_date_preset: "custom", mcp_date_range_days: 3 });
    }
  });

  it("uses the current range for compare_periods, including legacy currentStart and currentEnd", () => {
    const current = { startDate: "2024-02-28", endDate: "2024-03-01" };
    expect(shape("compare_periods", { period: current, comparison: { mode: "previous_year" } }))
      .toMatchObject({ mcp_date_preset: "custom", mcp_date_range_days: 3 });
    expect(shape("compare_periods", {
      currentStart: current.startDate, currentEnd: current.endDate, previousStart: "2023-02-28", previousEnd: "2023-03-01",
    })).toMatchObject({ mcp_date_preset: "custom", mcp_date_range_days: 3 });
    expect(shape("compare_periods", { currentStart: current.startDate }))
      .toEqual({ mcp_tool_variant: "overview", mcp_date_preset: "custom" });
  });

  it.each([
    { period: { startDate: "2026-02-30", endDate: "2026-03-01" } },
    { period: { startDate: "2026-04-03", endDate: "2026-04-01" } },
    { startDate: "2026-04-01T00:00:00Z", endDate: "2026-04-03" },
    { timeframe: "custom", endDate: "2026-04-03" },
  ])("keeps custom as the preset and omits invalid day counts for %j", (args) => {
    expect(shape("get_overview", args)).toEqual({ mcp_tool_variant: "overview", mcp_date_preset: "custom" });
  });
});
