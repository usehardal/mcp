import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { createSkillSource, resolveSetup } from "../src/skills/release";

test("a missing grant makes no network request", async () => {
  let calls = 0;
  const source = createSkillSource(async () => { calls++; throw new Error("unexpected"); });
  expect(await source(() => false)).toEqual([]);
  expect(calls).toBe(0);
});

const revision = "a".repeat(40);
const next = "b".repeat(40);
const entry = {
  name: "hardal-setup", description: "Demo", path: "hardal-setup/SKILL.md", requires: ["guidance"],
  references: ["hardal-setup/references/web.md"],
  setup: { clarification: "Where?", workflows: { web: {
    guide: "https://docs.usehardal.com/setup/web", reference: "hardal-setup/references/web.md",
    prerequisites: "Domain", requiredEvidence: "Confirm an event",
  } } },
};
const allowed = () => true;
const header = '---\nname: hardal-setup\ndescription: Demo\nmetadata:\n  mcp-publish: "true"\n  mcp-requires: "guidance"\n  mcp-setup: "setup.json"\n---\nRead me';
const api = "https://api.github.com/repos/usehardal/hardal-skills";
const cdn = "https://release-assets.githubusercontent.com/download";
function fixture() {
  const state = {
    now: 0, tag: revision, head: revision, ancestor: revision, redirect: cdn, invalidDigest: false, moved: false,
    payload: { schemaVersion: 1, revision, skills: [entry] }, failed: false,
    skill: header, setup: JSON.stringify(entry.setup), reference: "Verify", missing: false,
    asset: undefined as string | undefined, invalidTagJson: false, failedHistory: false,
  };
  const calls: string[] = [];
  const failures: string[] = [];
  const request = async (url: string, init: RequestInit) => {
    calls.push(url);
    expect(init.credentials).toBe("omit");
    expect(init.headers).toBeUndefined();
    const download = "https://github.com/usehardal/hardal-skills/releases/download/skills-" + state.tag + "/catalog.json";
    expect(init.redirect).toBe(url === download ? "manual" : "error");
    if (state.failed) throw new Error("Sensitive URL");
    const payload = state.asset ?? JSON.stringify(state.payload);
    if (url === api + "/releases/latest") return Response.json({
      tag_name: "skills-" + state.tag, draft: false, prerelease: false,
      assets: [{ name: "catalog.json", state: "uploaded",
        digest: state.invalidDigest ? "wrong" : "sha256:" + createHash("sha256").update(payload).digest("hex") }],
    });
    if (url === api + "/git/ref/tags/skills-" + state.tag) {
      if (state.invalidTagJson) return new Response("invalid tag JSON fixture");
      return Response.json({ ref: "refs/tags/skills-" + state.tag, object: { type: "commit", sha: state.moved ? next : state.tag } });
    }
    if (url === download) return new Response(null, { status: 302, headers: { location: state.redirect } });
    if (url === cdn) return new Response(payload);
    if (url === api + "/git/ref/heads/main") {
      if (state.failedHistory) throw new Error("Sensitive failure in history request");
      return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: state.head } });
    }
    if (url.startsWith(api + "/compare/")) return Response.json({
      status: "ahead", behind_by: 0, base_commit: { sha: state.tag }, merge_base_commit: { sha: state.ancestor },
    });
    const raw = "https://raw.githubusercontent.com/usehardal/hardal-skills/" + state.tag + "/hardal-setup/";
    if (url === raw + "SKILL.md") return new Response(state.skill);
    if (url === raw + "setup.json") return new Response(state.setup);
    if (url === raw + "references/web.md") return state.missing
      ? new Response(null, { status: 404 })
      : new Response(state.reference);
    throw new Error("Unexpected URL");
  };
  const source = createSkillSource(request, () => state.now, reason => failures.push(reason));
  return { state, calls, failures, source };
}

test("concurrent calls share only public metadata and cannot mutate the next result", async () => {
  const { source, calls, failures } = fixture();
  let grant = true;
  const a = source(() => grant);
  const b = source(allowed);
  grant = false;
  expect(await a).toEqual([]);
  const visible = await b;
  expect(visible).toEqual([{ ...entry, revision }]);
  visible[0]!.references.length = 0;
  expect(await source(allowed)).toEqual([{ ...entry, revision }]);
  expect(await source(() => false)).toEqual([]);
  expect(calls.filter(url => url.endsWith("/latest"))).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("a published addition, withdrawal and main rollback need no restart", async () => {
  const { source, state, failures } = fixture();
  state.payload.skills = [];
  expect(await source(allowed)).toEqual([]);
  state.now += 300000;
  state.tag = state.payload.revision = state.head = next;
  state.payload.skills = [entry];
  expect(await source(allowed)).toEqual([{ ...entry, revision: next }]);
  state.now += 300000;
  state.tag = state.payload.revision = revision;
  state.payload.skills = [];
  expect(await source(allowed)).toEqual([]);
  expect(failures).toEqual([]);
});

test("failed refresh never falls back to a withdrawn guide or exposes raw errors", async () => {
  const { source, state, failures } = fixture();
  expect(await source(allowed)).toHaveLength(1);
  state.now += 300000;
  state.failed = true;
  expect(await source(allowed)).toEqual([]);
  expect(failures).toEqual(["unavailable"]);
});

test("off-branch history and mismatched revisions stop before Markdown downloads", async () => {
  const { source, state, failures, calls } = fixture();
  state.head = state.ancestor = next;
  expect(await source(allowed)).toEqual([]);
  state.now += 300000;
  state.tag = next;
  expect(await source(allowed)).toEqual([]);
  expect(failures).toEqual(["unverified-history", "revision-mismatch"]);
  expect(calls.some(url => url.includes("raw.githubusercontent"))).toBe(false);
});

test("invalid assets, redirects, paths and partial snapshots never become guides", async () => {
  for (const [bad, reason] of [
    [{ redirect: "https://example.invalid/asset" }, "malformed-catalog"],
    [{ redirect: "https://x@release-assets.githubusercontent.com/file" }, "malformed-catalog"],
    [{ redirect: "invalid redirect fixture" }, "malformed-catalog"],
    [{ moved: true }, "revision-mismatch"],
    [{ invalidTagJson: true }, "malformed-catalog"],
    [{ invalidDigest: true }, "malformed-catalog"],
    [{ asset: "invalid catalog JSON fixture" }, "malformed-catalog"],
    [{ payload: { schemaVersion: 2, revision, skills: [entry] } }, "malformed-catalog"],
    [{ payload: { schemaVersion: 1, revision, skills: [{ ...entry, path: "../a" }] } }, "malformed-catalog"],
    [{ skill: header.replace("true", "false") }, "malformed-catalog"],
    [{ setup: "{}" }, "malformed-catalog"],
    [{ setup: "invalid setup JSON fixture" }, "malformed-catalog"],
    [{ reference: " " }, "malformed-catalog"],
    [{ missing: true }, "unavailable"],
    [{ failedHistory: true }, "unavailable"],
    [{ skill: "x".repeat(262145) }, "unavailable"],
  ] as const) {
    const { source, state, calls, failures } = fixture();
    Object.assign(state, bad);
    expect(await source(allowed)).toEqual([]);
    expect(failures).toEqual([reason]);
    expect(calls.some(url => url.includes("example.invalid") || url.includes("@") || url.includes("../"))).toBe(false);
  }
});

test("a workflow reference absent from the catalog is refused before any file read", async () => {
  const { source, state, calls, failures } = fixture();
  state.payload.skills = [{ ...entry, references: [] }];
  expect(await resolveSetup(source, allowed, "web")).toBeNull();
  expect(failures).toEqual(["malformed-catalog"]);
  expect(calls.some(url => url.startsWith("https://raw.githubusercontent.com/"))).toBe(false);
});

test("valid whitespace in published descriptions and setup text preserves the guide", async () => {
  const { source, state } = fixture();
  const published = structuredClone(entry);
  published.description += "  ";
  published.setup.workflows.web.prerequisites = " Domain ";
  state.payload.skills = [published];
  state.skill = header.replace("Demo", published.description);
  state.setup = JSON.stringify(published.setup);
  expect(await source(allowed)).toEqual([{ ...entry, revision }]);
});

test("non-HTTPS redirects never reach the download client", async () => {
  const { source, state, calls } = fixture();
  state.redirect = "blob:" + cdn;
  expect(await source(allowed)).toEqual([]);
  expect(calls).not.toContain(state.redirect);
});

test("setup resolves only published workflows and never claims execution", async () => {
  const { source } = fixture();
  expect(await resolveSetup(source, allowed, "web")).toEqual({
    mode: "manual", guide: entry.setup.workflows.web.guide,
    source: "https://github.com/usehardal/hardal-skills/blob/" + revision + "/hardal-setup/references/web.md",
    prerequisites: "Domain", requiredEvidence: "Confirm an event",
  });
  expect(await resolveSetup(async () => [], allowed, "web")).toBeNull();
  expect(await resolveSetup(source, () => false, "web")).toBeNull();
  for (const key of ["constructor", "toString", "../web.md", "mobile"]) {
    expect(await resolveSetup(source, allowed, key)).toBeNull();
  }
});
