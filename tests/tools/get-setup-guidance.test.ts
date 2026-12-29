import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { logger } from "../../src/common/logger";
import { config } from "../../src/config";
import { reserveReportRequests } from "../../src/reports/rate-limit";
import { repository } from "../../src/skills/catalog";
import { createSkillSource } from "../../src/skills/release";
import { createGetSetupGuidanceHandler } from "../../src/tools/get-setup-guidance";

afterEach(() => setSystemTime());

const owner = "usehardal/hardal-skills";
const revision = "a".repeat(40);
const next = "b".repeat(40);
const cacheLifetime = 300_000;
const latest = repository + "/releases/latest";
const clarification = "Which setup are you working on?";
const debugWorkflow = {
  ...workflow("debug"), reference: "hardal-setup-debug/references/debug.md",
};

function workflow(page: string) {
  return {
    guide: "https://docs.usehardal.com/setup/" + page,
    reference: "hardal-setup/references/" + page + ".md",
    prerequisites: "Connect the collection domain before setup.",
    requiredEvidence: "Check for a new event from the intended source after setup.",
  };
}

function auth(overrides: Partial<AuthInfo> = {}): AuthInfo {
  return {
    token: "fixture-bearer",
    clientId: "fixture-client",
    scopes: ["reports:read"],
    expiresAt: 3600,
    extra: { userId: "fixture-user", tenantIds: ["fixture-tenant"] },
    ...overrides,
  };
}

function requestExtra(authInfo?: AuthInfo) {
  return {
    authInfo,
    requestId: 1,
    signal: new AbortController().signal,
    sendNotification: async () => { throw new Error("Unexpected notification"); },
    sendRequest: async () => { throw new Error("Unexpected request"); },
  };
}

function fixture() {
  const state = {
    now: 0, revision, head: revision, addedSkill: false, unavailable: false,
    empty: false, asset: undefined as string | undefined, catalogRevision: undefined as string | undefined,
  };
  const workflows: Record<string, ReturnType<typeof workflow>> = {
    web: workflow("web"), mobile: workflow("mobile"), backend: workflow("api"), "ai-visibility": workflow("ai-visibility"),
  };
  const calls: { url: string; init: RequestInit }[] = [];
  let refreshGate: Promise<void> | undefined;
  const source = createSkillSource(async (url, init) => {
    calls.push({ url, init });
    const raw = "https://raw.githubusercontent.com/" + owner + "/" + state.revision + "/";
    const tag = "skills-" + state.revision;
    const download = "https://github.com/" + owner + "/releases/download/" + tag + "/catalog.json";
    const setup = { clarification, workflows };
    const entries = state.empty ? [] : [{
      name: "hardal-setup", description: "Setup instructions", path: "hardal-setup/SKILL.md", requires: ["guidance"],
      references: Object.values(workflows).map(step => step.reference), setup,
    }, ...(state.addedSkill ? [{
      name: "hardal-setup-debug", description: "Additional guidance", path: "hardal-setup-debug/SKILL.md",
      requires: ["guidance"], references: [debugWorkflow.reference],
      setup: { clarification, workflows: { debug: debugWorkflow } },
    }] : [])];
    const payload = state.asset ?? JSON.stringify({
      schemaVersion: 1, revision: state.catalogRevision ?? state.revision, skills: entries,
    });
    if (url === latest) {
      await refreshGate;
      if (state.unavailable) throw new Error("Fixture upstream detail");
      return Response.json({
        tag_name: tag, draft: false, prerelease: false,
        assets: [{ name: "catalog.json", state: "uploaded", digest: "sha256:" + createHash("sha256").update(payload).digest("hex") }],
      });
    }
    if (url === repository + "/git/ref/tags/" + tag) {
      return Response.json({ ref: "refs/tags/" + tag, object: { type: "commit", sha: state.revision } });
    }
    if (url === download) return new Response(payload);
    if (url === repository + "/git/ref/heads/main") {
      return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: state.head } });
    }
    if (url === repository + "/compare/" + state.revision + "..." + state.head + "?per_page=1&page=2") {
      return Response.json({
        status: "ahead", behind_by: 0, base_commit: { sha: state.revision }, merge_base_commit: { sha: state.revision },
      });
    }
    const metadata = entries.find(item => url === raw + item.name + "/setup.json");
    if (metadata) return Response.json(metadata.setup);
    if (entries.some(item => item.references.some(path => url === raw + path))) {
      return new Response("Fixture reference body\n\n```sh\nsh install.sh\n```");
    }
    const entry = entries.find(item => url === raw + item.path);
    if (entry) {
      const setupLine = "setup" in entry ? '  mcp-setup: "setup.json"\n' : "";
      return new Response(
        `---\nname: ${entry.name}\ndescription: ${entry.description}\nmetadata:\n  mcp-publish: "true"\n  mcp-requires: "guidance"\n${setupLine}---\nFixture guide body`,
      );
    }
    throw new Error("Unexpected fixture URL");
  }, () => state.now);

  const handle = createGetSetupGuidanceHandler(source, () => state.now);
  function pauseRefresh() {
    let resume!: () => void;
    refreshGate = new Promise<void>(resolve => { resume = resolve; });
    return resume;
  }
  return { state, workflows, calls, handle, pauseRefresh };
}

test("requires reports:read in valid, unexpired trusted auth before a cold or warm Skills read", async () => {
  const { calls, handle } = fixture();
  for (const denied of [
    undefined, auth({ scopes: [] }), auth({ scopes: ["guidance", "reports:write"] }),
    auth({ expiresAt: undefined }), auth({ expiresAt: 0 }), auth({ expiresAt: -1 }),
    auth({ expiresAt: Infinity }), auth({ token: "" }), auth({ extra: {} }),
  ]) {
    expect((await handle({ workflow: "web" }, requestExtra(denied))).structuredContent?.data).toEqual({});
  }
  expect((await handle({ scopes: ["reports:read"], token: "fixture-bearer" }, requestExtra())).structuredContent?.data).toEqual({});
  expect(calls).toEqual([]);

  const signIn = auth();
  expect((await handle({ workflow: "web" }, requestExtra(signIn))).structuredContent?.data).toHaveProperty("mode", "manual");
  const count = calls.length;
  signIn.scopes = [];
  expect((await handle({}, requestExtra(signIn))).structuredContent?.data).toEqual({});
  expect((await handle({ workflow: "web" }, requestExtra())).structuredContent?.data).toEqual({});
  expect(calls).toHaveLength(count);
});

test("returns a retryable quota error before fetching setup guidance", async () => {
  const { handle, calls } = fixture();
  const userId = "setup-quota-user";
  reserveReportRequests(userId, config.reports.rateLimitPerMinute);
  const result = await handle({}, requestExtra(auth({ extra: { userId } })));
  expect(result.isError).toBe(true);
  const block = result.content[1];
  if (block?.type !== "text") throw new Error("Expected error envelope");
  const { error } = JSON.parse(block.text);
  expect(error.code).toBe("quota-exceeded");
  expect(error.retryable).toBe(true);
  expect(error.retryAfterSeconds).toBeGreaterThan(0);
  expect(calls).toEqual([]);
});

test("returns only approved discovery fields and manual guidance for the four exact keys", async () => {
  const { calls, handle, workflows } = fixture();
  const extra = requestExtra(auth());
  expect((await handle(undefined, extra)).structuredContent?.data).toEqual({
    skills: [{ name: "hardal-setup", description: "Setup instructions" }],
    clarification, workflows: ["web", "mobile", "backend", "ai-visibility"],
  });
  for (const [key, { guide, reference, prerequisites, requiredEvidence }] of Object.entries(workflows)) {
    const result = await handle({ workflow: key }, extra);
    expect(result.content[0]).toEqual({
      type: "text", text: "Follow the guide manually and check the required evidence after setup.",
    });
    expect(result.structuredContent?.data).toEqual({
      mode: "manual", guide, source: "https://github.com/" + owner + "/blob/" + revision + "/" + reference,
      prerequisites, requiredEvidence,
    });
    expect(JSON.stringify(result)).not.toContain("Fixture guide body");
  }
  expect(workflows.backend?.guide).toBe("https://docs.usehardal.com/setup/api");
  expect(calls.map(call => call.url)).toEqual([
    latest, repository + "/git/ref/tags/skills-" + revision,
    "https://github.com/" + owner + "/releases/download/skills-" + revision + "/catalog.json",
    repository + "/git/ref/heads/main",
    ...["SKILL.md", "references/web.md", "references/mobile.md", "references/api.md", "references/ai-visibility.md", "setup.json"]
      .map(path => "https://raw.githubusercontent.com/" + owner + "/" + revision + "/hardal-setup/" + path),
  ]);
  for (const { init } of calls) {
    expect(init.credentials).toBe("omit");
    expect(Object.keys(init).sort()).toEqual(["credentials", "redirect", "signal"]);
  }
});

test("hides hardal-setup-debug from discovery while its guidance is unavailable", async () => {
  const { handle, state } = fixture();
  state.addedSkill = true;
  const extra = requestExtra(auth());
  for (const workflow of ["debug", "hardal-setup-debug"]) {
    const result = await handle({ workflow }, extra);
    expect(result.content[0]).toEqual({ type: "text", text: "No setup guidance is available for this request." });
    expect(result.structuredContent?.data).toEqual({});
  }
  expect((await handle({}, extra)).structuredContent?.data).toEqual({
    skills: [{ name: "hardal-setup", description: "Setup instructions" }],
    clarification, workflows: ["web", "mobile", "backend", "ai-visibility"],
  });
});

test("rejects invalid selectors before reading and returns no guidance for unknown or inherited keys", async () => {
  const { calls, handle } = fixture();
  const extra = requestExtra(auth());
  for (const args of [
    null, { workflow: 1 }, { workflow: "" }, { workflow: "Web" }, { workflow: "web " }, { workflow: "web\n" },
    { workflow: "../web" }, { workflow: "hardal-setup/references/web.md" }, { workflow: "https://example.invalid/web" },
    { workflow: "install.sh" }, { workflow: "web;pwd" }, { workflow: "skills-" + revision }, { workflow: revision },
    { workflow: "abcdefa" }, { workflow: "v1.2.3" }, { workflow: "__proto__" },
    { workflow: "web", tenantId: "fixture-tenant" },
  ]) {
    expect((await handle(args, extra)).structuredContent?.data).toEqual({});
  }
  expect(calls).toEqual([]);
  for (const key of ["unknown", "constructor", "prototype", "toString"]) {
    const result = await handle({ workflow: key }, extra);
    expect(result.structuredContent?.data).toEqual({});
    expect(JSON.stringify(result)).not.toContain("https://");
  }
});

test("coalesces the refresh and returns empty guidance after expiry or revocation during the read", async () => {
  setSystemTime(new Date()); // Compare complete envelopes with identical catalog timestamps.
  const { calls, handle, pauseRefresh, state } = fixture();
  const resume = pauseRefresh();
  const expiring = handle({ workflow: "web" }, requestExtra(auth({ expiresAt: 1 })));
  const allowed = handle({}, requestExtra(auth({ extra: { userId: "another-user" } })));
  const revoked = auth({ extra: { userId: "revoked-user" } });
  const pending = handle({}, requestExtra(revoked));
  const denied = await handle({}, requestExtra(auth({ scopes: [] })));
  expect(denied.structuredContent?.data).toEqual({});
  revoked.scopes = [];
  state.now = 1000;
  resume();
  expect(await expiring).toEqual(denied);
  expect(await pending).toEqual(denied);
  expect((await allowed).structuredContent?.data).toHaveProperty("clarification", clarification);
  expect(calls.filter(call => call.url === latest)).toHaveLength(1);
});

test("bounds each caller's wait without cancelling a shared refresh", async () => {
  const { calls, handle, pauseRefresh } = fixture();
  const resume = pauseRefresh();
  const original = config.reports.toolDeadlineMs;
  config.reports.toolDeadlineMs = 20;
  const timedOut = handle({}, requestExtra(auth()));
  config.reports.toolDeadlineMs = original;
  const remaining = handle({}, requestExtra(auth({ extra: { userId: "another-user" } })));
  try {
    expect((await timedOut).structuredContent?.data).toEqual({});
    expect(calls.find(call => call.url === latest)?.init.signal?.aborted).toBe(false);
  } finally {
    resume();
  }
  expect((await remaining).structuredContent?.data).toHaveProperty("clarification", clarification);
  expect(calls.filter(call => call.url === latest)).toHaveLength(1);
});

test("bounds the full guidance envelope without returning partial instructions", async () => {
  const { handle, workflows } = fixture();
  workflows.web!.prerequisites = "x".repeat(140_000);
  const result = await handle({ workflow: "web" }, requestExtra(auth()));
  expect(result.structuredContent?.data).toEqual({});
  expect(JSON.stringify(result)).not.toContain("https://");
});

test("observes additions, pinned reference changes, withdrawals and outages after cache expiry", async () => {
  const { calls, handle, state, workflows } = fixture();
  const extra = requestExtra(auth());
  const initial = (await handle({}, extra)).structuredContent?.data;
  state.revision = state.head = next;
  state.addedSkill = true;
  workflows.storefront = workflow("storefront");
  workflows.backend = { ...workflow("api"), reference: "hardal-setup/references/api-new.md" };
  state.now += cacheLifetime - 1;
  expect((await handle({}, extra)).structuredContent?.data).toEqual(initial);
  state.now++;
  expect((await handle({}, extra)).structuredContent?.data).toEqual({
    skills: [{ name: "hardal-setup", description: "Setup instructions" }],
    clarification,
    workflows: ["web", "mobile", "backend", "ai-visibility", "storefront"],
  });
  expect((await handle({ workflow: "storefront" }, extra)).structuredContent?.data).toHaveProperty("mode", "manual");
  expect((await handle({ workflow: "debug" }, extra)).structuredContent?.data).toEqual({});
  expect((await handle({ workflow: "backend" }, extra)).structuredContent?.data).toHaveProperty(
    "source", "https://github.com/" + owner + "/blob/" + next + "/hardal-setup/references/api-new.md",
  );

  state.revision = "c".repeat(40);
  state.head = state.revision;
  state.addedSkill = false;
  delete workflows.storefront;
  state.now += cacheLifetime;
  expect((await handle({}, extra)).structuredContent?.data).toEqual(initial);
  expect((await handle({ workflow: "storefront" }, extra)).structuredContent?.data).toEqual({});

  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    state.unavailable = true;
    state.now += cacheLifetime;
    expect((await handle({}, extra)).structuredContent?.data).toEqual({});
    expect((await handle({ workflow: "web" }, extra)).structuredContent?.data).toEqual({});
    expect(warn.mock.calls).toEqual([["Skills refresh failed", { reason: "unavailable" }]]);
    expect(calls.filter(call => call.url === latest)).toHaveLength(4);
  } finally {
    warn.mockRestore();
  }
});

test("can resolve a published release at an approved main ancestor", async () => {
  const { calls, handle, state } = fixture();
  state.head = next;
  expect((await handle({ workflow: "web" }, requestExtra(auth()))).structuredContent?.data).toHaveProperty(
    "source", "https://github.com/" + owner + "/blob/" + revision + "/hardal-setup/references/web.md",
  );
  expect(calls.map(call => call.url)).toContain(repository + "/compare/" + revision + "..." + next + "?per_page=1&page=2");
});

test("accepts a valid empty catalog without reporting a refresh failure", async () => {
  const { calls, handle, state } = fixture();
  state.empty = true;
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    const extra = requestExtra(auth());
    expect((await handle({}, extra)).structuredContent?.data).toEqual({});
    expect((await handle({ workflow: "web" }, extra)).structuredContent?.data).toEqual({});
    expect(calls.some(({ url }) => url.startsWith("https://raw.githubusercontent.com/"))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("logs only the distinct operational reasons for malformed catalogs and revision mismatches", async () => {
  setSystemTime(new Date()); // Compare complete envelopes with identical catalog timestamps.
  const { calls, handle, state } = fixture();
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  const info = spyOn(logger, "info").mockImplementation(() => {});
  const error = spyOn(logger, "error").mockImplementation(() => {});
  try {
    const extra = requestExtra(auth());
    const denied = await handle({}, requestExtra());
    state.asset = '{"private": "Fixture guide body"';
    expect(await handle({ workflow: "web" }, extra)).toEqual(denied);
    state.asset = undefined;
    state.catalogRevision = next;
    state.now += cacheLifetime;
    expect(await handle({}, extra)).toEqual(denied);
    expect(warn.mock.calls).toEqual([
      ["Skills refresh failed", { reason: "malformed-catalog" }],
      ["Skills refresh failed", { reason: "revision-mismatch" }],
    ]);
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(calls.some(({ url }) => url.startsWith("https://raw.githubusercontent.com/"))).toBe(false);
  } finally {
    warn.mockRestore();
    info.mockRestore();
    error.mockRestore();
  }
});

test("does not log raw tool arguments, caller data or unexpected reader errors", async () => {
  const info = spyOn(logger, "info").mockImplementation(() => {});
  const error = spyOn(logger, "error").mockImplementation(() => {});
  const handle = createGetSetupGuidanceHandler(async () => { throw new Error("Sensitive fixture detail"); }, () => 0);
  try {
    expect((await handle({ mode: "raw-argument" }, requestExtra(auth()))).structuredContent?.data).toEqual({});
    const result = await handle({ workflow: "web" }, requestExtra(auth()));
    expect(result.structuredContent?.data).toEqual({});
    expect(JSON.stringify(result)).not.toContain("Sensitive fixture detail");
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  } finally {
    info.mockRestore();
    error.mockRestore();
  }
});
