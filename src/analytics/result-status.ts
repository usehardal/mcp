import { SCHEMA_VERSION } from "../tools/output/errors";

type Result = {
  mcp_result_status: "rows" | "empty" | "not_applicable" | "unknown";
  mcp_returned_rows?: number;
};

type Fields = Record<string, unknown>;
type Measurement = "rows" | "empty" | "unknown";
const unknownResult: Result = { mcp_result_status: "unknown" };

function record(value: unknown): Fields | undefined {
  // The SDK adds this key when normalizing a record with more than 100 fields.
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      (value as Fields)["..."] === "[MaxProperties ~]") return;
  return value as Fields;
}

function decodedRecord(value: unknown): Fields | undefined {
  if (typeof value !== "string") return record(value);
  try {
    return record(JSON.parse(value));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function measurement(values: unknown[]): Measurement {
  if (values.some((value) => typeof value === "number" && Number.isFinite(value))) return "rows";
  return values.every((value) => value === null) ? "empty" : "unknown";
}

function totals(value: unknown, keys: readonly string[]): Measurement {
  const metrics = record(value);
  if (!metrics) return "unknown";
  return measurement(Object.values(metrics).flatMap((metric) => {
    const entry = record(metric);
    if (!entry) return [metric];
    const values = keys.filter((key) => key in entry).map((key) => entry[key]);
    return values.length ? values : [undefined];
  }));
}

function result(status: Result["mcp_result_status"], count?: number): Result {
  return count === undefined ? { mcp_result_status: status } : { mcp_result_status: status, mcp_returned_rows: count };
}

function pageOffset(args: Fields | undefined, key: string, page: unknown): number | undefined {
  const requested = args?.[key];
  const returned = record(page)?.offset;
  if (typeof requested === "number" && Number.isInteger(requested) && requested > 0) return requested;
  if (typeof returned === "number") return Number.isInteger(returned) && returned >= 0 ? returned : undefined;
  if (args && (requested === undefined || requested === 0)) return 0;
}

function rowCount(value: unknown, paths = false): number | undefined {
  // Normalized arrays can end with a truncation marker, or contain depth placeholders.
  if (Array.isArray(value) && value.every((row) => paths
    ? typeof row === "string" && row !== "[MaxProperties ~]"
    : row !== null && typeof row === "object" && !Array.isArray(row))) return value.length;
}

function pageResult(count: number | undefined, offset: number | undefined, measured: Measurement = "empty"): Result {
  if (count === undefined) return unknownResult;
  if (count > 0) return result("rows", count);
  if (offset === undefined) return unknownResult;
  if (offset > 0) return result("unknown", count);
  return measured === "unknown" ? unknownResult : result(measured, count);
}

function breakdown(data: Fields, report: Fields, args: Fields | undefined): Result {
  if ((data.mode ?? args?.mode) === "options") return Array.isArray(report.items) ? result("not_applicable") : unknownResult;
  const type = data.reportType ?? args?.report ?? data.dimension;
  const dimension = data.dimension ?? args?.dimension;
  const offset = pageOffset(args, "offset", report.pagination);
  switch (type) {
    case "acquisition": {
      const distribution = record(report.trafficDistribution);
      return pageResult(rowCount(distribution?.rows), pageOffset(args, "offset", distribution?.pagination));
    }
    case "pages":
      if (dimension === "flow") return pageResult(rowCount(report.edges), 0);
      if (dimension === "attribution") {
        const sourceOffset = pageOffset(args, "pageOffset", report.topPagesPagination);
        return pageResult(rowCount(report.rows), sourceOffset === 0 ? offset : sourceOffset);
      }
      return pageResult(rowCount(report.rows ?? report.items), offset);
    case "ai_visibility":
      return pageResult(rowCount(dimension === "pageAgent" ? report.rows : report.points), offset);
    case "commerce":
    case "overview":
      return pageResult(rowCount(report.rows ?? report.items), offset);
    default:
      return unknownResult;
  }
}

function events(data: Fields, report: Fields, args: Fields | undefined): Result {
  if ((data.mode ?? args?.mode) === "options") return Array.isArray(report.items) ? result("not_applicable") : unknownResult;
  const offset = pageOffset(args, "offset", report.pagination);
  const measured = totals(report.metrics, ["current", "previous"]);
  if (!("timeline" in report)) return result(measured === "empty" && offset !== 0 ? "unknown" : measured);
  return pageResult(rowCount(report.timeline), offset, "metrics" in report ? measured : "empty");
}

function overview(data: Fields, report: Fields, args: Fields | undefined): Result {
  const type = data.reportType ?? args?.report ?? (data.timeBasis === "rolling_window" ? "realtime" : "overview");
  switch (type) {
    case "page_trends":
      return pageResult(rowCount(report.pagePaths, true), pageOffset(args, "pagePathOffset", report.pagePathPagination));
    case "realtime":
      if (data.timeBasis !== "rolling_window") return unknownResult;
      return result(measurement(["consentedVisitors", "sessions", "events"].map((key) => report[key] ?? null)));
    case "overview":
    case "commerce":
    case "sessions":
    case "ai_visibility":
    case "pages": {
      const measured = [
        ...("scoreCards" in report ? [totals(report.scoreCards, ["value", "previousValue"])] : []),
        ...("metrics" in report ? [totals(report.metrics, ["current", "previous"])] : []),
      ];
      if (args?.includeTrend !== false) {
        for (const key of ["timeSeries", "series", "trend"]) {
          if (!(key in report)) continue;
          const series = report[key];
          measured.push(Array.isArray(series) && series.some((point) => point !== null && typeof point === "object")
            ? "rows" : Array.isArray(series) && series.length === 0 ? "empty" : "unknown");
        }
      }
      if (measured.includes("rows")) return result("rows");
      return measured.length > 0 && measured.every((value) => value === "empty") ? result("empty") : unknownResult;
    }
    default:
      return unknownResult;
  }
}

function stepMeasurement(steps: unknown[], key: string): Measurement {
  return measurement(steps.map((step) => record(step)?.[key]));
}

function funnels(data: Fields, report: Fields | undefined, args: Fields | undefined): Result {
  if (Array.isArray(record(data.funnels)?.items)) return result("not_applicable");
  if (!report) return unknownResult;
  const mode = data.mode ?? args?.mode;
  if (mode === "metadata") return result("not_applicable");
  if (mode === "preview") {
    const count = rowCount(report.steps);
    if (count === undefined) return unknownResult;
    const measured = stepMeasurement(report.steps as unknown[], "value");
    return measured === "unknown" ? unknownResult : result(measured, count);
  }
  const summary = record(report.funnelSummary);
  const steps = summary?.steps;
  const measured = !summary ? "unknown"
    : !("steps" in summary) ? "empty"
      : Array.isArray(steps) ? stepMeasurement(steps, "count") : "unknown";
  if (!("breakdown" in report) && !args?.breakdown) return result(measured);
  const breakdown = record(report.breakdown);
  const count = rowCount(breakdown?.rows);
  if (count === undefined) return unknownResult;
  const offset = pageOffset(record(args?.breakdown), "offset", breakdown?.pagination);
  return pageResult(count, offset, measured);
}

function classify(tool: unknown, envelope: Fields | undefined, args: Fields | undefined): Result {
  const data = record(envelope?.data);
  if (envelope?.schemaVersion !== SCHEMA_VERSION || envelope?.ok !== true || !data) return unknownResult;
  const report = record(data.report);
  switch (tool) {
    case "get_context":
      return Array.isArray(data.tenants) ? result("not_applicable") : unknownResult;
    case "compare_periods":
      return result(totals(data.metrics, ["current", "previous"]));
    case "get_funnels":
      return funnels(data, report, args);
    case "get_breakdown":
      return report ? breakdown(data, report, args) : unknownResult;
    case "get_events":
      return report ? events(data, report, args) : unknownResult;
    case "get_overview":
      return report ? overview(data, report, args) : unknownResult;
    default:
      return unknownResult;
  }
}

export function classifyResult(properties: Record<string, unknown>): Result {
  if (properties.$mcp_is_error === true) return unknownResult;
  const response = decodedRecord(properties.$mcp_response);
  if (!response) return unknownResult;
  const parameters = decodedRecord(properties.$mcp_parameters);
  const request = decodedRecord(parameters?.request);
  const args = decodedRecord(decodedRecord(request?.params)?.arguments);
  const tool = properties.$mcp_tool_name;
  const structured = classify(tool, decodedRecord(response.structuredContent), args);
  if (structured.mcp_result_status !== "unknown" || structured.mcp_returned_rows !== undefined) return structured;

  // Hardal also returns the envelope as its second text block. It can retain
  // complete JSON when the SDK caps the structured array's length.
  const copy = Array.isArray(response.content) ? record(response.content[1]) : undefined;
  return copy?.type === "text" ? classify(tool, decodedRecord(copy.text), args) : unknownResult;
}
