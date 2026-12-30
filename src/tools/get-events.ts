import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reportsApiRequest } from "../reports/client";
import { DEFAULT_TIMEZONE } from "./shared";
import {
  calendarKeys, calendarQuery, ignoreArguments, rejectUnsupported, scopeKeys, validatePointBudget,
} from "./report-arguments";
import { pageRows, pagination, reportRows, type ReportRow } from "./report-result";
import { catalogScope } from "./output/context";
import { guard, reportResult } from "./output/result";
import { reportOutput } from "./output/tool-outputs";

import { eventInput } from "./get-events-input";

const optionPaths = {
  acquisition: "/reports/acquisition/event-options",
  commerce: "/reports/commerce/event-options",
  funnel: "/funnels/options/events",
};

export function registerGetEventsTool(server: McpServer) {
  server.registerTool(
    "get_events",
    {
      title: "Hardal event counts",
      description: "Aggregate event metrics and timeline, or event options for acquisition, commerce or funnels. A period can contain at most 90 days. There are no channel, country or device filters. target applies only to options mode, and funnel options take no dates.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: eventInput,
      outputSchema: reportOutput,
    },
    guard<typeof eventInput>("get_events", async ({ mode = "overview", ...args }, extra) => {
      if (mode === "options") {
        const { target, search, limit = 20, offset = 0 } = args;
        if (!target) throw new Error("invalid-arguments: Event options require a target.");
        const catalog = target === "funnel";
        const { kept: input, ignored } = ignoreArguments(args, catalog ? ["period", "timeframe", "startDate", "endDate"] : []);
        rejectUnsupported(input, [
          ...(catalog ? [...scopeKeys, "timezone"] : calendarKeys),
          "target", "limit", "offset", ...(target !== "commerce" ? ["search"] : []),
        ], `${target} event options`);
        const calendar = catalog ? undefined : calendarQuery(input);
        const query = calendar?.query ?? {
          tenantId: input.tenantId, sourceId: input.sourceId, timezone: input.timezone ?? DEFAULT_TIMEZONE,
        };
        const { data } = await reportsApiRequest<ReportRow>(extra.authInfo, optionPaths[target], {
          ...query, search, ...(catalog ? {} : { limit, offset }),
        });
        const items = reportRows(data.items);
        const page = catalog
          ? pageRows(items, limit, offset, false)
          : { rows: items.slice(0, limit), pagination: pagination(limit, offset, Math.min(items.length, limit), null) };
        return reportResult({ items: page.rows, pagination: page.pagination }, {
          scope: calendar?.scope ?? catalogScope(input),
          filters: calendar?.filters,
          fields: { mode, target, ...(catalog ? { timeBasis: "catalog" } : {}) },
          context: { applied: { search }, pagination: page.pagination, ignoredArguments: ignored },
        });
      }

      const { kept: input, ignored } = ignoreArguments(args, ["target"]);
      rejectUnsupported(input, [
        ...calendarKeys, "interval", "metricEventNames", "conversionEventNames", "timeline", "metricsOnly", "limit", "offset",
      ], "events overview");
      const { query, filters, range, scope } = calendarQuery(input);
      const { interval = "day", metricEventNames, conversionEventNames, timeline, metricsOnly } = input;
      if (metricsOnly && timeline?.eventNames.length) throw new Error("unsupported-filter: Timeline selection requires metricsOnly to be false.");
      if (!metricsOnly) {
        validatePointBudget(range, interval);
      }
      const { data } = await reportsApiRequest<ReportRow>(extra.authInfo, "/reports/events/overview", {
        ...query, interval, metricEventNames, conversionEventNames, metricsOnly,
        timelineOptionMode: timeline?.eventNames.length ? timeline.mode : undefined,
        timelineEventNames: timeline?.eventNames,
      });
      const context = {
        previousRange: data.previousRange,
        ignoredArguments: ignored,
        interval,
        applied: {
          metricEventNames, conversionEventNames, metricsOnly,
          timelineOptionMode: timeline?.eventNames.length ? timeline.mode : undefined, timelineEventNames: timeline?.eventNames,
        },
        returnedRows: Array.isArray(data.timeline) ? data.timeline.length : 0,
      };
      if (Array.isArray(data.timeline) && data.timeline.length > 2000) {
        throw new Error("response-too-large: Choose a coarser interval or a shorter date range.");
      }
      if (input.limit === undefined && input.offset === undefined) return reportResult(data, { scope, filters, context });
      const page = pageRows(reportRows(data.timelineEventOptions), input.limit, input.offset, false);
      return reportResult({ ...data, timelineEventOptions: page.rows, pagination: page.pagination }, {
        scope, filters, context: { ...context, pagination: page.pagination },
      });
    }),
  );
}
