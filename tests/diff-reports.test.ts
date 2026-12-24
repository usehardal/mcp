import { expect, test } from "bun:test";
import { diffReports } from "../scripts/diff-reports";

// Reduced projection of the public v1 Realtime contract. Examples and prose omitted.
const path = "/v1/reports/realtime";
const get = {
  parameters: [
    { $ref: "#/components/parameters/TenantId" },
    { $ref: "#/components/parameters/SourceId" },
    { name: "windowMinutes", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 60 } },
  ],
  responses: {
    "200": { content: { "application/json": { schema: {
      type: "object", properties: { data: { $ref: "#/components/schemas/RealtimeReportResponse" } },
    } } } },
  },
};
const snapshot = {
  openapi: "3.0.3",
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
    parameters: {
      TenantId: { in: "query", name: "tenantId", required: true, schema: { type: "string", format: "uuid" } },
      SourceId: { in: "query", name: "sourceId", required: false, schema: { type: "string", format: "uuid" } },
    },
    schemas: { RealtimeReportResponse: { type: "object", properties: {
      windowMinutes: { type: "number" }, consentedVisitors: { type: "number" },
      sessions: { type: "number" }, events: { type: "number" },
    } } },
  },
  paths: { [path]: { get } },
};

test("reports a new GET for review without surfacing writes or private operations", () => {
  const paths = {
    ...snapshot.paths,
    "/internal/metrics": { get },
    "/v1/reports/hidden": { get: { ...get, "x-internal": true } },
    "/v1/reports/draft": { "x-private": true, get },
    "/v1/reports/write": { post: get, put: get, delete: get },
    "/v1/reports/traffic": { get },
  };
  expect(diffReports(snapshot, { ...snapshot, paths })).toEqual([
    { path: "/v1/reports/traffic", change: "read-needs-review" },
  ]);
  expect(diffReports(snapshot, { ...snapshot, paths: {} })).toEqual([{ path, change: "read-removed" }]);
});

test("separates optional filters from required inputs and removed response fields", () => {
  const next = structuredClone(snapshot);
  const parameters = [
    ...get.parameters,
    { name: "country", in: "query", schema: { type: "string" } },
    { name: "limit", in: "query", required: true, schema: { type: "integer" } },
  ];
  Reflect.deleteProperty(next.components.schemas.RealtimeReportResponse.properties, "events");
  expect(diffReports(snapshot, { ...next, paths: { [path]: { get: { ...get, parameters } } } })).toEqual([
    { path, change: "optional-query-added", field: "country" },
    { path, change: "required-query-added", field: "limit" },
    { path, change: "response-field-removed", field: "data.events" },
  ]);
});

test("honors authorization inheritance, operation overrides and scheme changes", () => {
  const change = [{ path, change: "authorization-changed" }];
  expect(diffReports(snapshot, { ...snapshot, security: [] })).toEqual(change);
  expect(diffReports(snapshot, { ...snapshot, paths: { [path]: { get: { ...get, security: [] } } } })).toEqual(change);
  const next = structuredClone(snapshot);
  next.components.securitySchemes.bearerAuth.scheme = "basic";
  expect(diffReports(snapshot, next)).toEqual(change);
});

test("compares effective query parameters and rejects unresolved references offline", () => {
  expect(diffReports(snapshot, snapshot)).toEqual([]);
  const next = structuredClone(snapshot);
  next.components.parameters.SourceId.required = true;
  next.paths[path].get.parameters.pop();
  expect(diffReports(snapshot, next)).toEqual([
    { path, change: "query-changed", field: "sourceId" },
    { path, change: "query-removed", field: "windowMinutes" },
  ]);
  next.paths[path].get.parameters.push({ $ref: "other.json#/missing" });
  expect(() => diffReports(snapshot, next)).toThrow();
});
