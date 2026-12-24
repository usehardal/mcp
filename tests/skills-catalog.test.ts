import { expect, test } from "bun:test";
import { discoverGuides } from "../src/skills/catalog";

const revision = "a".repeat(40);
const next = "b".repeat(40);
const grants = new Set(["guidance"]);
const path = "demo/SKILL.md";
const reference = "demo/references/web.md";
const files = new Map([[path, "Read this"], [reference, "Verify the setup"]]);
const snapshot = { revision, files };
const entry = { name: "demo", description: "Test", path, requires: ["guidance"], references: [reference] };
const catalog = { schemaVersion: 1, revision, skills: [entry] };

test("discovers new skills without a central list and respects withdrawal and approved rollback", () => {
  const empty = { ...catalog, skills: [], revision: next };
  expect(discoverGuides(catalog, snapshot, grants)).toEqual([entry]);
  expect(discoverGuides(catalog, { revision: next, files }, grants)).toEqual([]);
  expect(discoverGuides(empty, { revision: next, files }, grants)).toEqual([]);
  expect(discoverGuides(catalog, snapshot, grants)).toEqual([entry]);
  const renamed = { ...entry, name: "another", path: "another/SKILL.md", references: [] };
  const updated = { ...catalog, skills: [renamed], revision: next };
  const current = { revision: next, files: new Map([[renamed.path, "New guide"]]) };
  expect(discoverGuides(updated, current, grants)).toEqual([renamed]);
});

test("a catalog never grants privileges or enables unknown capabilities", () => {
  expect(discoverGuides(catalog, snapshot, new Set())).toEqual([]);
  for (const requires of [[], ["guidance", "write"], ["run-script"], ["guidance", "guidance"]]) {
    const input = { ...catalog, skills: [{ ...entry, requires }] };
    expect(discoverGuides(input, snapshot, new Set(["guidance", "write", "run-script"]))).toEqual([]);
  }
});

test("rejects invalid, ambiguous or incomplete snapshots", () => {
  for (const input of [null, { ...catalog, schemaVersion: 2 }, { ...catalog, skills: [entry, entry] },
    { ...catalog, skills: [{ ...entry, path: "../SKILL.md" }] }]) {
    expect(discoverGuides(input, snapshot, grants)).toEqual([]);
  }
  for (const value of [undefined, " "]) {
    const partial = new Map(files);
    if (value) partial.set(reference, value);
    else partial.delete(reference);
    expect(discoverGuides(catalog, { revision, files: partial }, grants)).toEqual([]);
  }
});

test("rejects even present files outside the owning skill's Markdown references", () => {
  for (const file of ["other/references/web.md", "demo/references/../web.md", "demo/scripts/run.sh",
    "https://example.com/guide.md", "demo/references/%2e%2e/web.md", "demo/references/web.md?query"]) {
    const input = { ...catalog, skills: [{ ...entry, references: [file] }] };
    expect(discoverGuides(input, { revision, files: new Map(files).set(file, "text") }, grants)).toEqual([]);
  }
});

test("requires a public setup guide and a declared reference for every workflow", () => {
  const web = { guide: "https://docs.usehardal.com/setup/web", reference, prerequisites: "Domain", requiredEvidence: "Event" };
  const resolve = (workflow: typeof web) => discoverGuides({ ...catalog, skills: [
    { ...entry, setup: { clarification: "Which?", workflows: { web: workflow } } },
  ] }, snapshot, grants);
  expect(resolve(web)).toHaveLength(1);
  expect(resolve({ ...web, reference: "demo/references/secret.md" })).toEqual([]);
  expect(resolve({ ...web, guide: "https://example.com/setup/web" })).toEqual([]);
  expect(resolve({ ...web, requiredEvidence: "" })).toEqual([]);
});
