import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reportsApiRequest, reportsApiRequests } from "../reports/client";
import { calendarKeys, calendarQuery, ignoreArguments, pickFields, rejectUnsupported, scopeKeys } from "./report-arguments";
import { extendPagination, pageRows, reportRows, type ReportRow } from "./report-result";
import { catalogScope, type Pagination } from "./output/context";
import { ToolFailure } from "./output/errors";
import { guard, reportResult, toolResult } from "./output/result";
import { reportOutput } from "./output/tool-outputs";
import { funnelsInput } from "./get-funnels-input";

export function registerGetFunnelsTool(server: McpServer) {
  server.registerTool(
    "get_funnels",
    {
      title: "Hardal funnels",
      description: "List saved funnels, get funnel metadata, summarize or break down a saved funnel, or preview a definition without saving it. The list takes no dates. A saved funnel uses its own source, so omit sourceId. A period can contain at most 90 days.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: funnelsInput,
      outputSchema: reportOutput,
    },
    guard<typeof funnelsInput>("get_funnels", async ({ mode: requestedMode, funnelId, ...input }, extra) => {
      const mode = requestedMode ?? (funnelId ? "saved" : "list");
      const { tenantId, sourceId, limit, offset, breakdown, definition } = input;
      if (mode === "list") {
        const { kept, ignored } = ignoreArguments(input, ["period", "timeframe", "startDate", "endDate", "timezone"]);
        rejectUnsupported(kept, [...scopeKeys, "limit", "offset"], "the funnel catalog");
        if (funnelId) throw new Error("invalid-arguments: Use metadata or saved mode with funnelId.");
        const { data } = await reportsApiRequest<ReportRow>(extra.authInfo, "/funnels", {
          tenantId, ...(sourceId ? { sourceId } : {}),
        });
        if (requestedMode || limit !== undefined || offset !== undefined) {
          const items = reportRows(data.items);
          const report = pageRows(items, limit, offset, data.total === items.length);
          return toolResult("Saved funnels for the authorized tenant.", {
            funnels: { items: report.rows, pagination: report.pagination },
          }, catalogScope({ tenantId, sourceId }), { pagination: report.pagination, ignoredArguments: ignored });
        }
        return toolResult("Saved funnels for the authorized tenant.", { funnels: data }, catalogScope({ tenantId, sourceId }), {
          returnedRows: Array.isArray(data.items) ? data.items.length : 0, ignoredArguments: ignored,
        });
      }

      if (mode === "preview") {
        rejectUnsupported(input, [...calendarKeys, "definition"], "funnel preview");
        if (funnelId || !definition) throw new Error("invalid-arguments: Preview requires a definition.");
        const { query, filters, scope } = calendarQuery(input);
        const { data } = await reportsApiRequest<ReportRow>(extra.authInfo, {
          method: "POST",
          path: "/funnels/preview",
          query,
          body: {
            steps: definition.steps,
            breakdowns: definition.breakdowns.map((item) => ({ ...item, breakdownLabel: item.breakdownLabel ?? item.breakdownKey })),
          },
        });
        const steps = reportRows(data.steps).map((step) => pickFields(step, ["stepOrder", "stepLabel", "value"]));
        return reportResult({ steps }, { scope, filters, fields: { mode }, context: { returnedRows: steps.length } });
      }

      if (!funnelId) throw new Error("invalid-arguments: Provide a saved funnelId.");
      const path = `/funnels/${encodeURIComponent(funnelId)}`;
      if (mode === "metadata") {
        rejectUnsupported(input, ["tenantId"], "saved funnel metadata");
        const { data } = await reportsApiRequest<ReportRow>(extra.authInfo, path, { tenantId });
        return reportResult(data, { scope: catalogScope({ tenantId }), fields: { mode, funnelId } });
      }

      rejectUnsupported(input, [...calendarKeys, "breakdown"], "saved funnel analysis");
      const { query, filters, scope } = calendarQuery({ ...input, sourceId: undefined });
      if (breakdown && (breakdown.sortBy === "stepCount") !== (breakdown.sortStep !== undefined)) {
        throw new Error("invalid-arguments: Provide sortStep only when sorting by stepCount.");
      }
      if (sourceId) {
        const { data: saved } = await reportsApiRequest<ReportRow>(extra.authInfo, path, { tenantId });
        if (typeof saved.sourceId !== "string") {
          throw new ToolFailure(
            "invalid-arguments",
            "This saved funnel covers all sources. Remove sourceId to use it, or preview the same steps with your sourceId.",
          );
        }
        if (saved.sourceId.toLowerCase() !== sourceId.toLowerCase()) {
          throw new ToolFailure(
            "invalid-arguments",
            "This saved funnel uses another source, which metadata mode shows. Remove sourceId to use it, or preview the same steps with your sourceId.",
          );
        }
      }
      const summaryPath = `${path}/summary`;
      let data: ReportRow;
      let page: Pagination | undefined;
      if (breakdown) {
        const [summary, detail] = await reportsApiRequests<ReportRow>(extra.authInfo, [
          { path: summaryPath, query },
          {
            path: `${path}/breakdown`,
            query: {
              ...query,
              breakdownLimit: breakdown.limit ?? 10,
              breakdownOffset: breakdown.offset ?? 0,
              breakdownSearch: breakdown.search,
              breakdownSortBy: breakdown.sortBy,
              breakdownSortStep: breakdown.sortStep,
              breakdownSortDirection: breakdown.sortDirection,
              breakdownKeys: breakdown.keys?.length ? breakdown.keys.join(",") : undefined,
            },
          },
        ]);
        if (!summary || !detail) throw new Error("upstream-contract-mismatch: Missing funnel analysis.");
        const table = (detail.data.breakdownTable ?? {}) as ReportRow;
        page = extendPagination(table.pagination, reportRows(table.rows).length, { limit: breakdown.limit ?? 10, offset: breakdown.offset ?? 0 });
        data = { ...summary.data, breakdown: { ...table, pagination: page } };
      } else {
        ({ data } = await reportsApiRequest<ReportRow>(extra.authInfo, summaryPath, query));
      }
      return reportResult(data, {
        scope: { ...scope, sourceMode: "saved_funnel" },
        text: `Funnel summary — range: ${filters.range}, timezone: ${filters.timezone}, source: the funnel's own saved source. Aggregate data only.`,
        fields: { funnelId, appliedFilters: { range: filters.range, timezone: filters.timezone, source: "funnel-defined" } },
        context: { applied: { breakdownKeys: breakdown?.keys, search: breakdown?.search }, pagination: page },
      });
    }),
  );
}
