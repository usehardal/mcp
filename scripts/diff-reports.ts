import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const object = z.record(z.string(), z.unknown());
const document = z.object({
  openapi: z.string().startsWith("3."),
  paths: z.record(z.string(), object),
  security: z.array(object).optional(),
  components: z.object({
    securitySchemes: object.optional(),
    parameters: object.optional(),
    schemas: object.optional(),
    responses: object.optional(),
  }).optional(),
});
type Document = z.infer<typeof document>;
type Item = Record<string, unknown>;

function resolve(doc: Document, value: unknown, section: "schemas" | "parameters" | "responses"): Item {
  const item = object.parse(value);
  if (!("$ref" in item)) return item;
  const prefix = "#/components/" + section + "/";
  const ref = z.string().startsWith(prefix).parse(item.$ref);
  const target = object.parse(doc.components?.[section]?.[ref.slice(prefix.length)]);
  if ("$ref" in target) throw new Error("Chained references are unsupported");
  return target;
}

function fields(doc: Document, operation: Item) {
  const result = new Set<string>();
  const refs = new Set<string>();
  function visit(value: unknown, path: string) {
    const ref = object.parse(value).$ref;
    if (typeof ref === "string" && refs.has(ref)) return;
    if (typeof ref === "string") refs.add(ref);
    const schema = resolve(doc, value, "schemas");
    for (const [name, child] of Object.entries(object.parse(schema.properties ?? {}))) {
      const key = path ? path + "." + name : name;
      result.add(key);
      visit(child, key);
    }
    if (schema.items) visit(schema.items, path + "[]");
    for (const key of ["allOf", "anyOf", "oneOf"]) {
      for (const child of z.array(object).parse(schema[key] ?? [])) visit(child, path);
    }
    if (typeof ref === "string") refs.delete(ref);
  }
  const response = object.parse(operation.responses)["200"];
  if (response) {
    const content = resolve(doc, response, "responses").content;
    const json = object.parse(content ?? {})["application/json"];
    if (json) visit(object.parse(json).schema, "");
  }
  return result;
}

function reports(input: unknown) {
  const doc = document.parse(input);
  const routes = new Map<string, { auth: unknown; query: Map<string, Item>; fields: Set<string> }>();
  for (const [path, entry] of Object.entries(doc.paths)) {
    if (!/^\/v1\/reports\/[a-zA-Z0-9_{}-]+(?:\/[a-zA-Z0-9_{}-]+)*$/.test(path) || !entry.get) continue;
    const get = object.parse(entry.get);
    if ([entry, get].some(item => item["x-internal"] || item["x-private"])) continue;
    const security = z.array(object).parse(get.security ?? doc.security ?? []);
    const schemes = Object.fromEntries(security.flatMap(rule =>
      Object.keys(rule).map(key => [key, doc.components?.securitySchemes?.[key]])));
    const query = new Map<string, Item>();
    for (const owner of [entry, get]) {
      for (const raw of z.array(object).parse(owner.parameters ?? [])) {
        const param = resolve(doc, raw, "parameters");
        if (param.in === "query") {
          const schema = param.schema ? resolve(doc, param.schema, "schemas") : undefined;
          query.set(z.string().parse(param.name), { ...param, schema });
        }
      }
    }
    routes.set(path, { auth: { security, schemes }, query, fields: fields(doc, get) });
  }
  return routes;
}

// Review evidence only. No diff can register a tool or authorize an operation.
export function diffReports(pinned: unknown, candidate: unknown) {
  const before = reports(pinned);
  const after = reports(candidate);
  const changes: { path: string; change: string; field?: string }[] = [];
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(path);
    const next = after.get(path);
    if (!old || !next) {
      changes.push({ path, change: old ? "read-removed" : "read-needs-review" });
      continue;
    }
    if (!isDeepStrictEqual(old.auth, next.auth)) changes.push({ path, change: "authorization-changed" });
    for (const [field, param] of next.query) {
      const previous = old.query.get(field);
      if (!previous) {
        changes.push({ path, change: param.required ? "required-query-added" : "optional-query-added", field });
      } else if (Boolean(previous.required) !== Boolean(param.required) || !isDeepStrictEqual(previous.schema, param.schema)) {
        changes.push({ path, change: "query-changed", field });
      }
    }
    for (const field of old.query.keys()) {
      if (!next.query.has(field)) changes.push({ path, change: "query-removed", field });
    }
    for (const field of old.fields) {
      if (!next.fields.has(field)) changes.push({ path, change: "response-field-removed", field });
    }
  }
  return changes;
}

if (import.meta.main) {
  const [pinned, candidate] = Bun.argv.slice(2);
  if (!pinned || !candidate) throw new Error("Usage: bun scripts/diff-reports.ts pinned.json candidate.json");
  const diff = diffReports(await Bun.file(pinned).json(), await Bun.file(candidate).json());
  console.log(JSON.stringify(diff, null, 2));
}
