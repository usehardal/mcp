import { SCHEMA_VERSION } from "../tools/output/errors";

type Result = {
  mcp_result_status: "rows" | "empty" | "not_applicable" | "unknown";
  mcp_returned_rows?: number;
  mcp_destination_action?: string;
  mcp_destination_platform?: string;
};

type Fields = Record<string, unknown>;
type Measurement = "rows" | "empty" | "unknown";
type RowCount = number | "partial" | undefined;
const unknownResult: Result = { mcp_result_status: "unknown" };
// Keep partial evidence distinct from a complete measurement that has no row count.
const partialRows: Result = { mcp_result_status: "rows" };
const breadthMarker = "[MaxProperties ~]";

function record(value: unknown): Fields | undefined {
  // The SDK adds this key when normalizing a record with more than 100 fields.
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      (value as Fields)["..."] === breadthMarker) return;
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

function decodedTextPrefix(text: string, keepOpenObjects = false): Fields | undefined {
  const closers: string[] = [];
  let arrayDepth: number | undefined;
  let end = 0;
  let suffix = "";
  // Stop at an unfinished string and keep only complete elements of the first open array.
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*"|["[\]{},]/g)) {
    if (token === '"') break;
    if (token === "{" || token === "[") {
      closers.push(token === "{" ? "}" : "]");
      if (token === "[") arrayDepth ??= closers.length;
      // A docs reference counts as soon as its object starts, even if no field survives.
      if (keepOpenObjects && arrayDepth === undefined) {
        end = index + token.length;
        suffix = [...closers].reverse().join("");
      }
      continue;
    }
    if (token === "}" || token === "]") {
      if (closers.pop() !== token) return;
      if (token === "]" && arrayDepth === closers.length + 1) arrayDepth = undefined;
    } else if (token !== "," && closers[closers.length - 1] !== "]") continue;
    if (arrayDepth !== undefined && closers.length > arrayDepth) continue;
    end = token === "," ? index : index + token.length;
    suffix = [...closers].reverse().join("");
  }
  return decodedRecord(text.slice(0, end) + suffix);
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

function isRow(row: unknown): boolean {
  return row !== null && typeof row === "object" && !Array.isArray(row);
}

function isPath(row: unknown): boolean {
  return typeof row === "string" && row !== breadthMarker;
}

function isPlaceholder(row: unknown): boolean {
  return row === "[Object]" || row === "[Array]";
}

function partialRowCount(value: unknown, paths = false): RowCount {
  if (Array.isArray(value) && value.some(paths ? (row) => typeof row === "string" && row.startsWith("/") : isRow)) return "partial";
}

function rowCount(value: unknown, paths = false): RowCount {
  // Normalized arrays can end with a truncation marker, or contain depth placeholders.
  if (!Array.isArray(value)) return;
  if (value.every(paths ? isPath : isRow)) return value.length;
  if (value.includes(breadthMarker) || (!paths && value.some(isPlaceholder))) return partialRowCount(value, paths);
}

function pageResult(count: RowCount, offset: number | undefined, measured: Measurement = "empty"): Result {
  if (count === "partial") return partialRows;
  if (count === undefined) return unknownResult;
  if (count > 0) return result("rows", count);
  if (offset === undefined) return unknownResult;
  if (offset > 0) return result("unknown", count);
  return measured === "unknown" ? unknownResult : result(measured, count);
}

function breakdown(data: Fields, report: Fields, args: Fields | undefined, countRows: typeof rowCount): Result {
  if ((data.mode ?? args?.mode) === "options") return Array.isArray(report.items) ? result("not_applicable") : unknownResult;
  const type = data.reportType ?? args?.report ?? data.dimension;
  const dimension = data.dimension ?? args?.dimension;
  const offset = pageOffset(args, "offset", report.pagination);
  switch (type) {
    case "acquisition": {
      const distribution = record(report.trafficDistribution);
      return pageResult(countRows(distribution?.rows), pageOffset(args, "offset", distribution?.pagination));
    }
    case "pages":
      if (dimension === "flow") return pageResult(countRows(report.edges), 0);
      if (dimension === "attribution") {
        const sourceOffset = pageOffset(args, "pageOffset", report.topPagesPagination);
        return pageResult(countRows(report.rows), sourceOffset === 0 ? offset : sourceOffset);
      }
      return pageResult(countRows(report.rows ?? report.items), offset);
    case "ai_visibility":
      return pageResult(countRows(dimension === "pageAgent" ? report.rows : report.points), offset);
    case "commerce":
    case "overview":
      return pageResult(countRows(report.rows ?? report.items), offset);
    default:
      return unknownResult;
  }
}

function events(data: Fields, report: Fields, args: Fields | undefined, countRows: typeof rowCount): Result {
  if ((data.mode ?? args?.mode) === "options") return Array.isArray(report.items) ? result("not_applicable") : unknownResult;
  const offset = pageOffset(args, "offset", report.pagination);
  const measured = totals(report.metrics, ["current", "previous"]);
  if (!("timeline" in report)) return result(measured === "empty" && offset !== 0 ? "unknown" : measured);
  return pageResult(countRows(report.timeline), offset, "metrics" in report ? measured : "empty");
}

function overview(data: Fields, report: Fields, args: Fields | undefined, countRows: typeof rowCount): Result {
  const type = data.reportType ?? args?.report ?? (data.timeBasis === "rolling_window" ? "realtime" : "overview");
  switch (type) {
    case "page_trends":
      return pageResult(countRows(report.pagePaths, true), pageOffset(args, "pagePathOffset", report.pagePathPagination));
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

function funnels(data: Fields, report: Fields | undefined, args: Fields | undefined, countRows: typeof rowCount): Result {
  if (Array.isArray(record(data.funnels)?.items)) return result("not_applicable");
  if (!report) return unknownResult;
  const mode = data.mode ?? args?.mode;
  if (mode === "metadata") return result("not_applicable");
  if (mode === "preview") {
    const count = countRows(report.steps);
    if (count === "partial") return partialRows;
    if (count === undefined) return unknownResult;
    const measured = stepMeasurement(report.steps as unknown[], "value");
    return measured === "unknown" ? unknownResult : result(measured, count);
  }
  const summary = record(report.funnelSummary);
  const steps = summary?.steps;
  const partialSteps = countRows(steps) === "partial";
  const measured = !summary ? "unknown"
    : !("steps" in summary) ? "empty"
      : Array.isArray(steps) ? stepMeasurement(steps, "count") : "unknown";
  if (!("breakdown" in report) && !args?.breakdown) return partialSteps ? partialRows : result(measured);
  const breakdown = record(report.breakdown);
  const count = countRows(breakdown?.rows);
  if (count === undefined) return unknownResult;
  if (count === 0 && partialSteps) return partialRows;
  const offset = pageOffset(record(args?.breakdown), "offset", breakdown?.pagination);
  return pageResult(count, offset, measured);
}

function classify(tool: unknown, envelope: Fields | undefined, args: Fields | undefined, countRows = rowCount): Result {
  const data = record(envelope?.data);
  if (envelope?.schemaVersion !== SCHEMA_VERSION || envelope?.ok !== true || !data) return unknownResult;
  const report = record(data.report);
  switch (tool) {
    case "search_docs": {
      const { reference, topics } = data;
      if (isRow(reference) || reference === "[Object]") return result("rows", 1);
      if (reference !== null && reference !== undefined) return unknownResult;
      if (args && (args.query === undefined || (typeof args.query === "string" && args.query.trim() === "")) &&
          Array.isArray(topics) && topics.length > 0 &&
          topics.every((topic) => isRow(topic) || topic === "[Object]" || topic === breadthMarker)) {
        return result("not_applicable");
      }
      return pageResult(countRows(topics), 0);
    }
    case "get_setup_guidance":
      return Array.isArray(data.skills) || data.mode === "manual" ? result("not_applicable") : unknownResult;
    case "get_context":
      return Array.isArray(data.tenants) ? result("not_applicable") : unknownResult;
    case "get_destinations":
      if (Array.isArray(data.platforms) || record(data.destination)) return result("not_applicable");
      return pageResult(countRows(data.destinations), 0);
    case "preview_destination_change":
    case "apply_destination_change": {
      const platform = record(data.destination)?.platform;
      if (typeof data.action !== "string" || typeof platform !== "string") return unknownResult;
      return { ...result("not_applicable"), mcp_destination_action: data.action, mcp_destination_platform: platform };
    }
    case "compare_periods":
      return result(totals(data.metrics, ["current", "previous"]));
    case "get_funnels":
      return funnels(data, report, args, countRows);
    case "get_breakdown":
      return report ? breakdown(data, report, args, countRows) : unknownResult;
    case "get_events":
      return report ? events(data, report, args, countRows) : unknownResult;
    case "get_overview":
      return report ? overview(data, report, args, countRows) : unknownResult;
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
  if (structured !== partialRows && (structured.mcp_result_status !== "unknown" || structured.mcp_returned_rows !== undefined)) return structured;

  // Hardal also returns the envelope as its second text block. It can retain
  // complete JSON when the SDK caps the structured array's length.
  const copy = Array.isArray(response.content) ? record(response.content[1]) : undefined;
  if (copy?.type !== "text") return structured;
  const complete = decodedRecord(copy.text);
  if (complete) return classify(tool, complete, args);
  if (structured === partialRows) return structured;
  if (typeof copy.text === "string" && copy.text.endsWith("...")) {
    const searchDocs = tool === "search_docs";
    const partial = classify(tool, decodedTextPrefix(copy.text.slice(0, -3), searchDocs), args, partialRowCount);
    if (partial === partialRows || (searchDocs && partial.mcp_result_status !== "unknown")) return partial;
  }
  return unknownResult;
}
