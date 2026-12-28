import { calendarDate, calendarDays } from "../tools/report-arguments";

type Fields = Record<string, unknown>;

const overviewReports = ["overview", "realtime", "pages", "page_trends", "sessions", "commerce", "ai_visibility"];
const breakdownReports = ["overview", "acquisition", "pages", "events", "commerce", "ai_visibility"];
const legacyBreakdownReports = ["acquisition", "pages", "events"];
const eventTargets = ["acquisition", "commerce", "funnel"];
const funnelModes = ["list", "metadata", "saved", "preview"];
const comparisonReports = ["overview", "acquisition"];

const dimensions = [
  "channels", "campaigns", "source", "medium", "sources", "countries", "cities", "devices", "browsers",
  "operating_systems", "pages", "top", "attribution", "entry", "exit", "flow", "agentName", "agentPlatform",
  "agentCategory", "pagePath", "pageAgent", "agentType", "acquisition", "events", "items", "group_items",
  "campaign", "channel", "item_name", "item_id", "brand", "category", "price", "quantity", "coupon",
  "discount", "country", "city", "device", "browser", "os",
];
const metrics = [
  "source", "medium", "campaign", "channel", "sessions", "conversions", "conversion_rate", "bounce_rate",
  "revenue_per_conversion", "item_name", "item_id", "brand", "category", "price", "quantity", "coupon",
  "discount", "view_item_count", "add_to_cart_count", "orders", "items", "revenue", "event_metric",
  "share", "breakdown", "stepCount",
];
const filters = [
  "path", "channel", "source", "device", "os", "country", "city", "eventName", "isAi", "pagePath",
  "agentType", "agentName", "agentPlatform", "agentCategory", "attributionModel", "attributionWindowDays",
  "trafficScope", "conversionEventNames", "eventMetricNames", "aiFocus",
];
const filterFields = ["source", "medium", "campaign", "channel", "item_name", "item_id", "brand", "category", "coupon"];
const controls = [
  "trafficScope", "search", "sourceId", "destinationPath", "pagePaths", "engagedEventNames",
  "metricEventNames", "conversionEventNames", "timeline", "selectionId",
];
const presetDays = { today: 1, yesterday: 1, last7days: 7, last30days: 30, default: 7 } as const;
const presets = ["today", "yesterday", "last7days", "last30days"] as const;

function record(value: unknown): Fields | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Fields;
}

function decodedRecord(value: unknown): Fields | undefined {
  if (value === undefined) return;
  const decoded = record(typeof value === "string" ? JSON.parse(value) : value);
  if (!decoded || decoded["..."] === "[MaxProperties ~]") throw new Error("Invalid MCP capture");
  return decoded;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function allowed<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((entry) => entry === value);
}

function names(values: unknown[], allowlist: string[], limit: number): string[] {
  return [...new Set(values.filter((value) => value !== undefined).map((value) => allowed(allowlist, value) ?? "other"))]
    .sort().slice(0, limit);
}

function toolVariant(tool: unknown, args: Fields): string {
  switch (tool) {
    case "get_context":
      return "context";
    case "get_overview":
      return args.report === undefined ? "overview" : allowed(overviewReports, args.report) ?? "other";
    case "get_breakdown":
      if (args.mode === "options") return "options";
      if (args.report === undefined) return allowed(legacyBreakdownReports, args.dimension) ?? "other";
      return allowed(breakdownReports, args.report) ?? "other";
    case "get_events": {
      const mode = args.mode === undefined ? "overview" : args.mode;
      if (args.target === undefined) return allowed(["overview", "options"], mode) ?? "other";
      const target = allowed(eventTargets, args.target);
      return mode === "options" && target ? `options:${target}` : "other";
    }
    case "get_funnels":
      return args.mode === undefined ? (args.funnelId ? "saved" : "list") : allowed(funnelModes, args.mode) ?? "other";
    case "compare_periods":
      return args.report === undefined ? "overview" : allowed(comparisonReports, args.report) ?? "other";
    default:
      return "other";
  }
}

function filterNames(args: Fields): string[] {
  const names = controls.filter((key) => args[key] !== undefined);
  for (const [key, value] of Object.entries(record(args.filters) ?? {})) {
    if (value === undefined) continue;
    if (key === "filter") {
      const field = allowed(filterFields, record(value)?.field);
      names.push(field ? `filter:${field}` : "other");
    } else {
      names.push(allowed(filters, key) ?? "other");
    }
  }
  return [...new Set(names)].sort();
}

function customRange(start: unknown, end: unknown): Fields {
  const startDate = calendarDate.safeParse(start);
  const endDate = calendarDate.safeParse(end);
  return {
    mcp_date_preset: "custom",
    ...(startDate.success && endDate.success && startDate.data <= endDate.data
      ? { mcp_date_range_days: calendarDays({ startDate: startDate.data, endDate: endDate.data }) }
      : {}),
  };
}

function dateRange(tool: unknown, variant: string, args: Fields): Fields {
  if (tool === "get_context" || (tool === "get_overview" && variant === "realtime") ||
      (tool === "get_funnels" && (variant === "list" || variant === "metadata")) ||
      (tool === "get_breakdown" && variant === "options" && args.target === "funnel_breakdowns") ||
      (tool === "get_events" && variant === "options:funnel")) return {};

  if (tool === "compare_periods" && (args.currentStart !== undefined || args.currentEnd !== undefined ||
      args.previousStart !== undefined || args.previousEnd !== undefined)) {
    return customRange(args.currentStart, args.currentEnd);
  }
  const period = record(args.period);
  if (period?.startDate !== undefined || period?.endDate !== undefined) {
    return customRange(period.startDate, period.endDate);
  }
  if (args.period === undefined &&
      (args.timeframe === "custom" || args.startDate !== undefined || args.endDate !== undefined)) {
    return customRange(args.startDate, args.endDate);
  }
  const preset = args.period !== undefined ? allowed(presets, period?.preset)
    : args.timeframe === undefined ? "default" : allowed(presets, args.timeframe);
  return preset === undefined ? {} : { mcp_date_preset: preset, mcp_date_range_days: presetDays[preset] };
}

export function requestShape(tool: unknown, capture: unknown): Fields {
  const parameters = decodedRecord(capture);
  const request = decodedRecord(parameters?.request);
  const params = decodedRecord(request?.params);
  const args = decodedRecord(params?.arguments) ?? {};
  const variant = toolVariant(tool, args);
  const breakdown = record(args.breakdown);
  const breakdowns = [...array(record(args.definition)?.breakdowns), ...array(args.breakdowns)];
  const requestedDimensions = tool === "get_breakdown"
    ? names([args.dimension, args.groupBy === "none" ? undefined : args.groupBy], dimensions, 5)
    : tool === "get_funnels"
      ? names([...array(breakdown?.keys), ...breakdowns.map((entry) => record(entry)?.breakdownKey)], dimensions, 5)
      : [];
  const requestedMetrics = tool === "get_breakdown"
    ? names([...array(args.columns), args.sortBy], metrics, 13)
    : tool === "get_funnels" ? names([breakdown?.sortBy], metrics, 13) : [];
  const requestedFilters = filterNames(args);
  return {
    mcp_tool_variant: variant,
    ...(requestedDimensions.length ? { mcp_dimensions: requestedDimensions } : {}),
    ...(requestedMetrics.length ? { mcp_metrics: requestedMetrics } : {}),
    ...(requestedFilters.length ? { mcp_filter_names: requestedFilters } : {}),
    ...dateRange(tool, variant, args),
  };
}
