import { expect, test } from "bun:test";
import { discoverGuides as discover } from "../src/skills/catalog";

const revision = "a".repeat(40);
const next = "b".repeat(40);
const grants = new Set(["guidance"]);
const path = "demo/SKILL.md";
const reference = "demo/references/web.md";
const files = new Map([[path, "Read this"], [reference, "Verify the setup"]]);
const snapshot = { revision, files };
const entry = { name: "demo", description: "Test", path, requires: ["guidance"], references: [reference] };
const catalog = { schemaVersion: 1, revision, skills: [entry] };

const ref = () => Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: next } });
const comparison = {
  status: "ahead", behind_by: 0, base_commit: { sha: revision }, merge_base_commit: { sha: revision },
};
const approved = async (url: string) => url.endsWith("/git/ref/heads/main") ? ref() : Response.json(comparison);
function discoverGuides(input: unknown, filesAtRevision: typeof snapshot, permissions: Set<string>) {
  return discover(input, filesAtRevision, permissions, approved);
}

test("discovers new skills without a central list and respects withdrawal and approved rollback", async () => {
  const empty = { ...catalog, skills: [], revision: next };
  expect(await discoverGuides(catalog, snapshot, grants)).toEqual([entry]);
  expect(await discoverGuides(catalog, { revision: next, files }, grants)).toEqual([]);
  expect(await discoverGuides(empty, { revision: next, files }, grants)).toEqual([]);
  expect(await discoverGuides(catalog, snapshot, grants)).toEqual([entry]);
  const renamed = { ...entry, name: "another", path: "another/SKILL.md", references: [] };
  const updated = { ...catalog, skills: [renamed], revision: next };
  const current = { revision: next, files: new Map([[renamed.path, "New guide"]]) };
  expect(await discoverGuides(updated, current, grants)).toEqual([renamed]);
});

test("a catalog never grants privileges or enables unknown capabilities", async () => {
  expect(await discoverGuides(catalog, snapshot, new Set())).toEqual([]);
  for (const requires of [[], ["guidance", "write"], ["run-script"], ["guidance", "guidance"]]) {
    const input = { ...catalog, skills: [{ ...entry, requires }] };
    expect(await discoverGuides(input, snapshot, new Set(["guidance", "write", "run-script"]))).toEqual([]);
  }
});

test("rejects invalid, ambiguous or incomplete snapshots", async () => {
  for (const input of [null, { ...catalog, schemaVersion: 2 }, { ...catalog, skills: [entry, entry] },
    { ...catalog, skills: [{ ...entry, path: "../SKILL.md" }] }]) {
    expect(await discoverGuides(input, snapshot, grants)).toEqual([]);
  }
  for (const value of [undefined, " "]) {
    const partial = new Map(files);
    if (value) partial.set(reference, value);
    else partial.delete(reference);
    expect(await discoverGuides(catalog, { revision, files: partial }, grants)).toEqual([]);
  }
});

test("rejects even present files outside the owning skill's Markdown references", async () => {
  for (const file of ["other/references/web.md", "demo/references/../web.md", "demo/scripts/run.sh",
    "https://example.com/guide.md", "demo/references/%2e%2e/web.md", "demo/references/web.md?query"]) {
    const input = { ...catalog, skills: [{ ...entry, references: [file] }] };
    expect(await discoverGuides(input, { revision, files: new Map(files).set(file, "text") }, grants)).toEqual([]);
  }
});

test("requires a public setup guide and a declared reference for every workflow", async () => {
  const web = { guide: "https://docs.usehardal.com/setup/web", reference, prerequisites: "Domain", requiredEvidence: "Event" };
  const resolve = (workflow: typeof web) => discoverGuides({ ...catalog, skills: [
    { ...entry, setup: { clarification: "Which?", workflows: { web: workflow } } },
  ] }, snapshot, grants);
  expect(await resolve(web)).toHaveLength(1);
  expect(await resolve({ ...web, reference: "demo/references/secret.md" })).toEqual([]);
  expect(await resolve({ ...web, guide: "https://example.com/setup/web" })).toEqual([]);
  expect(await resolve({ ...web, requiredEvidence: "" })).toEqual([]);
});

test("rejects a release outside main even when its catalog and files agree", async () => {
  for (const result of [
    { ...comparison, status: "diverged", behind_by: 1 },
    { ...comparison, status: "behind" },
    { ...comparison, merge_base_commit: { sha: next } },
    { ...comparison, base_commit: { sha: next } },
    {},
  ]) {
    const outside = async (url: string) => url.endsWith("/main") ? ref() : Response.json(result);
    expect(await discover(catalog, snapshot, grants, outside)).toEqual([]);
  }
});

test("checks an approved rollback against the official pinned head without credentials", async () => {
  const calls: string[] = [];
  const guides = await discover(catalog, snapshot, grants, async (url, init) => {
    calls.push(url);
    expect(init.redirect).toBe("error");
    expect(init.headers).toBeUndefined();
    return approved(url);
  });
  expect(guides).toEqual([entry]);
  const repo = "https://api.github.com/repos/usehardal/hardal-skills";
  expect(calls).toEqual([repo + "/git/ref/heads/main", repo + "/compare/" + revision + "..." + next + "?per_page=1&page=2"]);
});

test("fails closed on missing history and revoked grants", async () => {
  for (const request of [
    async () => new Response(null, { status: 403 }),
    async () => new Response("bad json"),
    async () => Response.json({ ref: "refs/tags/main", object: { type: "commit", sha: revision } }),
    async () => { throw new Error("unavailable"); },
  ]) expect(await discover(catalog, snapshot, grants, request)).toEqual([]);

  const permission = new Set(["guidance"]);
  let calls = 0;
  const revoke = async () => {
    calls++;
    permission.clear();
    return ref();
  };
  const current = { ...catalog, revision: next };
  expect(await discover(current, { revision: next, files }, permission, revoke)).toEqual([]);
  expect(await discover(current, { revision: next, files }, permission, revoke)).toEqual([]);
  expect(calls).toBe(1);
});
