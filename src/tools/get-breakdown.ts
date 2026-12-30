import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reportsApiRequest, type ReportsQuery } from "../reports/client";
import { commerceBreakdown } from "./commerce-breakdown";
import {
  acquisitionDimensions, aiGraphDimensions, breakdownInput, commerceDimensions, overviewDimensions, pagesDimensions, type BreakdownInput,
} from "./get-breakdown-input";
import {
  calendarKeys, calendarQuery, parseArgument, pickFields, rejectUnsupported, unknownDimension, validatePointBudget,
} from "./report-arguments";
import {
  acquisitionDistributionFields, acquisitionFilters, acquisitionSortFields, aiFilterFields, aiFilters, aiPageReportFilters,
  acquisitionQuery, appliedAcquisitionControls, overviewFilterFields, overviewFilters,
} from "./report-filters";
import { extendPagination, pageRows, pagination, reportRows, type ReportRow } from "./report-result";
import { catalogScope } from "./output/context";
import { guard, reportResult } from "./output/result";
import { reportOutput } from "./output/tool-outputs";

const pagedKeys = [...calendarKeys, "limit", "offset"];
const aiFilterDimensions = ["agentType", ...aiGraphDimensions];
const reportDimensions: Record<NonNullable<BreakdownInput["report"]>, readonly string[]> = {
  overview: overviewDimensions,
  acquisition: acquisitionDimensions,
  pages: pagesDimensions,
  commerce: commerceDimensions,
  ai_visibility: [...aiGraphDimensions, "pageAgent"],
};
const acquisitionSubgroupFields = acquisitionDistributionFields.exclude(["channel"]).options;
export const defaultChannelColumns = [
  "channel", "sessions", "conversions", "conversion_rate", "bounce_rate", "revenue", "revenue_per_conversion",
];
const overviewRows = {
  channels: ["acquisitionBreakdowns", "channels"],
  sources: ["acquisitionBreakdowns", "sources"],
  countries: ["locations", "countries"],
  cities: ["locations", "cities"],
  devices: ["sessionBreakdowns", "devices"],
  browsers: ["sessionBreakdowns", "browsers"],
  operating_systems: ["sessionBreakdowns", "operatingSystems"],
  pages: ["pages"],
};

function pathValue(data: ReportRow, fields: string[]): unknown {
  return fields.reduce<unknown>((parent, key) => (parent as ReportRow | undefined)?.[key], data);
}

async function options(input: BreakdownInput, authInfo: AuthInfo | undefined) {
  const { target, dimension, search, limit = 20, offset = 0 } = input;
  const extra = { mode: "options", target, dimension };
  if (target === "funnel_breakdowns") {
    rejectUnsupported(input, ["tenantId", "target"], target);
    const { data } = await reportsApiRequest<ReportRow>(authInfo, "/funnels/options/breakdowns", { tenantId: input.tenantId });
    const items = reportRows(data.items);
    return reportResult({ items }, { scope: catalogScope(input), fields: extra, context: { returnedRows: items.length } });
  }
  if (target !== "ai_visibility" && target !== "funnel_pages") {
    throw new Error("invalid-arguments: Select an options target: ai_visibility, funnel_pages or funnel_breakdowns.");
  }
  const ai = target === "ai_visibility";
  rejectUnsupported(input, [...pagedKeys, "target", "search", ...(ai ? ["dimension", "filters"] : [])], target);
  if (ai && (!dimension || !aiFilterDimensions.includes(dimension as (typeof aiFilterDimensions)[number]))) {
    throw unknownDimension("AI filter", aiFilterDimensions);
  }
  rejectUnsupported(input.filters, ai ? Object.keys(aiFilterFields) : [], target);
  const upstreamLimit = Math.min(limit + offset, 500);
  if (ai && offset >= 500) throw new Error("invalid-pagination: AI filter options have a 500-row catalog limit.");
  const { query, filters, scope } = calendarQuery(input);
  const { data } = await reportsApiRequest<ReportRow>(authInfo,
    ai ? "/reports/ai-visibility/filter-options" : "/funnels/options/pages",
    { ...query, search, ...(ai ? { dimension, limit: upstreamLimit, ...parseArgument("filters", aiFilters, input.filters ?? {}) } : { limit, offset }) },
  );
  const rows = reportRows(ai ? data.options : data.items);
  const page = ai
    ? pageRows(rows, limit, offset, rows.length < upstreamLimit)
    : { rows: rows.slice(0, limit), pagination: pagination(limit, offset, Math.min(rows.length, limit), null) };
  return reportResult({ items: page.rows, pagination: page.pagination }, {
    scope, filters, fields: extra, context: { applied: { search, dimension: ai ? dimension : undefined }, pagination: page.pagination },
  });
}

async function acquisition(input: BreakdownInput, authInfo: AuthInfo | undefined) {
  rejectUnsupported(input, [
    ...pagedKeys, "dimension", "filters", "trafficScope", "interval", "groupBy", "columns", "sortBy", "sortEventMetricName", "sortDirection",
  ], "Acquisition");
  const dimension = input.dimension === "acquisition" ? undefined : input.dimension;
  if (dimension && !(acquisitionDimensions as readonly string[]).includes(dimension)) throw unknownDimension("Acquisition breakdown", acquisitionDimensions);
  rejectUnsupported(input.filters, Object.keys(acquisitionFilters.shape), "Acquisition filters");
  const selected = parseArgument("filters", acquisitionFilters, input.filters ?? {});
  if (input.trafficScope && selected.trafficScope && input.trafficScope !== selected.trafficScope) {
    throw new Error("invalid-arguments: Provide one Acquisition consent filter.");
  }
  const trafficScope = input.trafficScope ?? selected.trafficScope;
  const sortBy = input.sortBy === undefined ? undefined : parseArgument("sortBy", acquisitionSortFields, input.sortBy);
  const columns = input.columns?.map((column) => parseArgument("columns", acquisitionSortFields.exclude(["event_metric"]), column));
  if (columns && sortBy && sortBy !== "event_metric" && !columns.includes(sortBy)) {
    throw new Error("invalid-arguments: Include the Acquisition sort column in columns.");
  }
  if (sortBy === "event_metric" && (!input.sortEventMetricName || !selected.eventMetricNames?.includes(input.sortEventMetricName))) {
    throw new Error("invalid-arguments: Select the event metric to sort by in eventMetricNames.");
  }
  if (input.sortEventMetricName && sortBy !== "event_metric") {
    throw new Error("unsupported-filter: sortEventMetricName requires event_metric sorting.");
  }
  const { query, filters, range, scope } = calendarQuery(input);
  const { interval = "day", limit = 20, offset = 0, sortDirection, sortEventMetricName } = input;
  validatePointBudget(range, interval);
  const requestedGroupBy = input.groupBy === undefined || input.groupBy === "none"
    ? input.groupBy
    : parseArgument("groupBy", acquisitionDistributionFields, input.groupBy);
  const defaultChannelGrouping = dimension === "channels" && input.groupBy === undefined
    && !acquisitionSubgroupFields.some((field) => sortBy === field || columns?.includes(field));
  const groupBy = defaultChannelGrouping ? "channel" : requestedGroupBy;
  const appliedColumns = columns ?? (defaultChannelGrouping ? defaultChannelColumns : undefined);
  const { data } = await reportsApiRequest<ReportRow>(authInfo, "/reports/acquisition", {
    ...query, ...acquisitionQuery(selected), interval, trafficScope,
    breakdownMode: dimension, groupBy, columns: appliedColumns?.join(","), limit, offset,
    sortBy, sortDirection, sortEventMetricName,
  });
  const controls = data.controls as ReportRow | undefined;
  const consent = typeof controls?.trafficScope === "string" ? controls.trafficScope : trafficScope;
  const distribution = data.trafficDistribution as ReportRow | undefined;
  const page = distribution
    ? extendPagination(distribution.pagination, reportRows(distribution.rows).length, { limit, offset })
    : undefined;
  const output = distribution ? { ...data, trafficDistribution: { ...distribution, pagination: page } } : data;
  return reportResult(output, {
    scope: { ...scope, filters: { ...scope.filters, consent } },
    filters: { ...filters, consent },
    fields: { dimension: input.dimension },
    context: {
      previousRange: data.previousRange, interval, currency: data.currency, pagination: page,
      applied: appliedAcquisitionControls(
        { ...selected, trafficScope: consent, groupBy, columns: appliedColumns, sortBy, sortDirection, sortEventMetricName }, controls,
      ),
    },
  });
}

async function readBreakdown(
  report: "overview" | "pages" | "ai_visibility" | "events",
  dimension: string,
  input: BreakdownInput,
  authInfo: AuthInfo | undefined,
) {
  const { query, filters, range, scope } = calendarQuery(input);
  const { limit = 20, offset = 0 } = input;
  const fields = { reportType: report, dimension };
  let applied: Record<string, unknown> = {};
  let interval: string | null = null;
  const allowed = report === "overview" ? Object.keys(overviewFilterFields)
    : report === "ai_visibility" && dimension === "pageAgent" ? Object.keys(aiPageReportFilters.shape)
      : report === "ai_visibility" ? Object.keys(aiFilterFields) : [];
  rejectUnsupported(input.filters, allowed, `${report}/${dimension}`);
  let path: string;
  let params: ReportsQuery;
  let rows: string[] | undefined;
  let serverPaged = false;
  if (report === "overview") {
    rejectUnsupported(input, [...pagedKeys, "filters"], report);
    if (!Object.prototype.hasOwnProperty.call(overviewRows, dimension)) throw unknownDimension("Overview breakdown", Object.keys(overviewRows));
    path = "/reports/overview";
    const selected = parseArgument("filters", overviewFilters, input.filters ?? {});
    applied = selected;
    params = { ...query, interval: "day", ...selected };
    rows = overviewRows[dimension as keyof typeof overviewRows];
  } else if (report === "pages") {
    switch (dimension) {
      case "top":
        rejectUnsupported(input, pagedKeys, "Pages");
        path = "/reports/pages/top";
        params = { ...query, limit, offset };
        rows = ["rows"];
        serverPaged = true;
        break;
      case "attribution":
        rejectUnsupported(input, [...pagedKeys, "pageLimit", "pageOffset"], "Pages attribution");
        path = "/reports/pages/top";
        params = { ...query, limit: input.pageLimit ?? 20, offset: input.pageOffset ?? 0 };
        rows = ["attributionRows"];
        break;
      case "entry":
      case "exit":
        rejectUnsupported(input, pagedKeys, "entry and exit pages");
        if (offset !== 0) throw new Error("invalid-pagination: Entry and exit pages require offset zero.");
        path = "/reports/pages/entry-exit";
        params = { ...query, limit: input.limit ?? 5 };
        rows = [dimension === "entry" ? "entryPages" : "exitPages"];
        break;
      case "flow":
        rejectUnsupported(input, [...calendarKeys, "limit", "steps", "destinationPath"], "Page Flow");
        path = "/reports/pages/flow";
        applied = { destinationPath: input.destinationPath, steps: input.steps ?? 2 };
        params = { ...query, steps: input.steps ?? 2, limit: input.limit ?? 50, destinationPath: input.destinationPath };
        break;
      default:
        throw unknownDimension("Pages breakdown", pagesDimensions);
    }
  } else if (report === "ai_visibility") {
    rejectUnsupported(input, [...pagedKeys, "filters", ...(dimension !== "pageAgent" ? ["interval"] : [])], "AI Visibility");
    if (dimension === "pageAgent") {
      path = "/reports/ai-visibility/page-report";
      const pageReportFilters = parseArgument("filters", aiPageReportFilters, input.filters ?? {});
      applied = pageReportFilters;
      params = { ...query, ...pageReportFilters };
      rows = ["rows"];
    } else {
      if (!aiGraphDimensions.includes(dimension as (typeof aiGraphDimensions)[number])) {
        throw unknownDimension("AI Visibility breakdown", [...aiGraphDimensions, "pageAgent"]);
      }
      interval = input.interval ?? "day";
      validatePointBudget(range, input.interval ?? "day");
      path = "/reports/ai-visibility/graphs";
      const graphFilters = parseArgument("filters", aiFilters, input.filters ?? {});
      applied = graphFilters;
      params = { ...query, ...graphFilters, category: dimension, interval };
      rows = ["points"];
    }
  } else {
    rejectUnsupported(input, calendarKeys, "events");
    path = "/reports/events/overview";
    interval = "day";
    params = { ...query, interval };
  }

  const { data } = await reportsApiRequest<ReportRow>(authInfo, path, params);
  const context = { previousRange: data.previousRange, applied, interval };
  if (!rows) {
    if (dimension === "flow") {
      const edges = reportRows(data.edges);
      if (edges.length > 250) throw new Error("response-too-large: Select fewer steps or edges.");
      return reportResult({ ...data, returnedEdges: edges.length, limitPerStep: input.limit ?? 50 }, {
        scope, filters, fields, context: { ...context, returnedRows: edges.length },
      });
    }
    return reportResult(data, { scope, filters, fields, context });
  }
  const upstreamRows = reportRows(pathValue(data, rows));
  const entries = report === "overview" && (dimension === "countries" || dimension === "cities")
    ? [...upstreamRows].sort((left, right) => Number(right.sessions ?? 0) - Number(left.sessions ?? 0))
    : upstreamRows;
  const effectiveLimit = dimension === "entry" || dimension === "exit" ? (input.limit ?? 5) : limit;
  const upstreamPage = data.pagination as ReportRow | undefined;
  const total = serverPaged && typeof upstreamPage?.total === "number" ? upstreamPage.total : null;
  if (rows[0] === "points") {
    const allPoints = entries.map((entry) => pickFields(entry, ["date", "visits", "categoryValue"]));
    const categoryVisits = new Map<string, number | null>();
    for (const { categoryValue, visits } of allPoints) {
      if (typeof categoryValue !== "string" || !categoryValue) continue;
      const current = categoryVisits.get(categoryValue);
      categoryVisits.set(categoryValue, typeof visits === "number" && current !== null ? (current ?? 0) + visits : null);
    }
    const categories = Array.from(categoryVisits, ([value, visits]) => ({ value, visits }))
      .sort((left, right) => (right.visits ?? -1) - (left.visits ?? -1));
    const page = pageRows(categories, limit, offset, false);
    const selected = new Set(page.rows.map((row) => row.value));
    const points = allPoints.filter((point) => selected.has(point.categoryValue as string));
    if (points.length > 2000) throw new Error("response-too-large: Use a coarser interval or shorter range.");
    return reportResult({ points, ...page }, { scope, filters, fields, context: { ...context, pagination: page.pagination } });
  }
  if (dimension === "attribution") {
    const topPagesLimit = input.pageLimit ?? 20;
    const topPagesOffset = input.pageOffset ?? 0;
    const topPagesTotal = typeof upstreamPage?.total === "number" ? upstreamPage.total : null;
    const topPagesPagination = pagination(topPagesLimit, topPagesOffset, reportRows(data.rows).length, topPagesTotal);
    const page = pageRows(entries, limit, offset, false);
    return reportResult({ ...page, topPagesPagination }, { scope, filters, fields, context: { ...context, pagination: page.pagination } });
  }
  const page = serverPaged
    ? { rows: entries.slice(0, effectiveLimit), pagination: pagination(effectiveLimit, offset, Math.min(entries.length, effectiveLimit), total) }
    : pageRows(entries, effectiveLimit, offset, false);
  return reportResult(page, { scope, filters, fields, context: { ...context, pagination: page.pagination } });
}

export function registerGetBreakdownTool(server: McpServer) {
  server.registerTool(
    "get_breakdown",
    {
      title: "Hardal breakdown by dimension",
      description: "Aggregate Overview, Acquisition, Pages, Commerce or AI Visibility breakdowns, or supported filter options. A period can contain at most 90 days. Overview, Acquisition, Commerce items and AI Visibility accept filters, each its own set. Pages and events accept none.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: breakdownInput,
      outputSchema: reportOutput,
    },
    guard<typeof breakdownInput>("get_breakdown", async ({ mode = "data", report: explicitReport, ...input }, extra) => {
      if (mode === "options") {
        if (explicitReport) throw new Error("unsupported-filter: Use target for discovery options.");
        return options(input, extra.authInfo);
      }
      // Overview calls this dimension "sources", so clients also send it for Acquisition.
      const dimension = explicitReport === "acquisition" && input.dimension === "sources" ? "source" : input.dimension;
      if (!dimension) {
        const supported = explicitReport ? ` Supported: ${reportDimensions[explicitReport].join(", ")}.` : "";
        throw new Error(`invalid-arguments: Select a breakdown dimension.${supported}`);
      }
      const report = explicitReport ?? (dimension === "acquisition" || dimension === "pages" || dimension === "events" ? dimension : undefined);
      if (!report) throw new Error("invalid-arguments: Select the report for this dimension.");
      const fields = { ...input, dimension: undefined };
      if (report === "commerce") return commerceBreakdown(dimension, fields, extra.authInfo);
      if (report === "acquisition") return acquisition({ ...fields, dimension }, extra.authInfo);
      if (!explicitReport && report === "pages") {
        const { query, filters, scope } = calendarQuery(input);
        rejectUnsupported(fields, calendarKeys, "top pages");
        const { data } = await reportsApiRequest<ReportRow>(extra.authInfo, "/reports/pages/top", query);
        const rows = reportRows(data.rows);
        const page = extendPagination(data.pagination, rows.length, { limit: rows.length, offset: 0 });
        return reportResult({ ...data, pagination: page }, {
          scope, filters, fields: { dimension }, context: { previousRange: data.previousRange, pagination: page },
        });
      }
      return readBreakdown(report, dimension, fields, extra.authInfo);
    }),
  );
}
