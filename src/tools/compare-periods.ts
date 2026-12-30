import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reportsApiRequests } from "../reports/client";
import { buildReportQuery, filtersLine } from "./shared";
import {
  calendarDays, parseArgument, rejectUnsupported, resolveCalendar,
  sameRange, shiftDays, validateRange, type CalendarRange,
} from "./report-arguments";
import {
  acquisitionFilterFields, acquisitionFilters, acquisitionQuery, appliedAcquisitionControls, overviewFilterFields, overviewFilters,
} from "./report-filters";
import type { ReportRow } from "./report-result";
import { timezoneOrigin } from "./output/context";
import { guard, toolResult } from "./output/result";
import { reportOutput } from "./output/tool-outputs";

import { compareInput, type ComparisonInput } from "./compare-periods-input";
import { defaultChannelColumns } from "./get-breakdown";

const reportMetrics = {
  overview: ["consentedVisitors", "sessions", "pageViews", "bounceRate", "sessionDuration", "totalEvents", "consentRate"],
  acquisition: ["consentedVisitors", "sessions", "conversions", "sessionDuration", "revenue"],
};

function previousYear(date: string): string {
  const [year, month] = date.split("-").map(Number);
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCFullYear(year! - 1);
  if (shifted.getUTCMonth() + 1 !== month) shifted.setUTCDate(0);
  return shifted.toISOString().slice(0, 10);
}

function comparisonRange(current: CalendarRange, comparison: ComparisonInput): CalendarRange {
  if ("startDate" in comparison) return validateRange(comparison);
  if (comparison.mode === "previous_year") {
    return { startDate: previousYear(current.startDate), endDate: previousYear(current.endDate) };
  }
  return { startDate: shiftDays(current.startDate, -calendarDays(current)), endDate: shiftDays(current.startDate, -1) };
}

function dateFields(name: "current" | "previous", startDate?: string, endDate?: string): CalendarRange | undefined {
  if (startDate === undefined && endDate === undefined) return undefined;
  if (!startDate || !endDate) throw new Error(`invalid-date-range: Supply both ${name}Start and ${name}End.`);
  return validateRange({ startDate, endDate });
}

function metricValue(value: unknown): number | null {
  const number = typeof value === "object" && value !== null && "value" in value ? value.value : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
}

export function registerComparePeriodsTool(server: McpServer) {
  server.registerTool(
    "compare_periods",
    {
      title: "Compare two Hardal periods",
      description: "Compare Overview or Acquisition by calendar period and calculate absolute and relative changes. Supply period and comparison. Each period can contain at most 90 days.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: compareInput,
      outputSchema: reportOutput,
    },
    guard<typeof compareInput>("compare_periods", async ({ report = "overview", filters, ...input }, extra) => {
      const { currentStart, currentEnd, previousStart, previousEnd, period, comparison } = input;
      const currentDates = dateFields("current", currentStart, currentEnd);
      const previousDates = dateFields("previous", previousStart, previousEnd);
      if (!(period || currentDates) || !(comparison || previousDates)) {
        throw new Error("invalid-arguments: Supply period and comparison.");
      }
      const currentRange = resolveCalendar({ ...input, ...(period ? {} : currentDates) });
      if (currentDates && !sameRange(currentRange, currentDates)) {
        throw new Error("invalid-arguments: period and currentStart/currentEnd describe different dates. Use only period and comparison.");
      }
      const previousRange = comparison ? validateRange(comparisonRange(currentRange, comparison)) : previousDates!;
      if (previousDates && !sameRange(previousRange, previousDates)) {
        throw new Error("invalid-arguments: comparison and previousStart/previousEnd describe different dates. Use only period and comparison.");
      }

      const allowedFilters = report === "acquisition" ? Object.keys(acquisitionFilterFields) : Object.keys(overviewFilterFields);
      rejectUnsupported(filters, allowedFilters, `${report} period comparison`);
      const acquisition = report === "acquisition" ? parseArgument("filters", acquisitionFilters, filters ?? {}) : undefined;
      const overview = acquisition ? undefined : parseArgument("filters", overviewFilters, filters ?? {});
      const forwarded = acquisition ? acquisitionQuery(acquisition) : overview;
      const channelGrouping = acquisition
        ? { breakdownMode: "channels", groupBy: "channel", columns: defaultChannelColumns.join(",") }
        : {};
      const current = buildReportQuery({ ...input, ...currentRange, timeframe: "custom" }, acquisition);
      const previous = buildReportQuery({ ...input, ...previousRange, timeframe: "custom" }, acquisition);

      const [currentReport, previousReport] = await reportsApiRequests<ReportRow>(extra.authInfo, [
        { path: `/reports/${report}`, query: { ...current.query, interval: "day", ...forwarded, ...channelGrouping } },
        { path: `/reports/${report}`, query: { ...previous.query, interval: "day", ...forwarded, ...channelGrouping } },
      ]);
      if (!currentReport || !previousReport) throw new Error("upstream-contract-mismatch: Missing comparison report.");
      const currentScores = currentReport.data.scoreCards as ReportRow | undefined;
      const previousScores = previousReport.data.scoreCards as ReportRow | undefined;
      const metrics = Object.fromEntries(reportMetrics[report].map((name) => {
        const currentValue = metricValue(currentScores?.[name]);
        const previousValue = metricValue(previousScores?.[name]);
        const absoluteChange = currentValue === null || previousValue === null ? null : currentValue - previousValue;
        const relativeChangePercent = absoluteChange === null || !previousValue ? null : absoluteChange / previousValue * 100;
        return [name, {
          current: currentValue, previous: previousValue, absoluteChange, relativeChangePercent,
          ...(relativeChangePercent === null ? { reason: absoluteChange === null ? "value-unavailable" : "previous-zero" } : {}),
        }];
      }));

      return toolResult(
        `Current — ${filtersLine(current.filters)}\nPrevious — ${filtersLine(previous.filters)}`,
        {
          report, metrics,
          current: { appliedFilters: current.filters, report: currentReport.data },
          previous: { appliedFilters: previous.filters, report: previousReport.data },
        },
        { filters: current.filters, range: currentRange, timezoneOrigin: timezoneOrigin(input) },
        {
          previousRange: { ...previousRange, timezone: current.filters.timezone },
          interval: "day",
          applied: acquisition ? appliedAcquisitionControls(acquisition, currentReport.data.controls) : overview,
          currency: currentReport.data.currency,
        },
      );
    }),
  );
}
