import { expect, test } from "bun:test";
import { createDocsSearch } from "../../src/tools/docs-search";

const plain = (text: string) => new Response(text, { headers: { "content-type": "text/plain" } });
const root = "https://docs.usehardal.com";
const hits = (...urls: string[]) => async () => urls.map(url => ({
  url, parent_url: url, version: "Current", content: "Evidence",
}));
const index = root + "/llms.txt";
const catalog = [
  "## Current",
  "- [Consent & Privacy](" + root + "/user-guide/concepts/consent.md): Consent settings.",
  "- [Metrics Glossary](" + root + "/user-guide/metrics.md): Metric definitions.",
  "- [Acquisition](" + root + "/user-guide/reports/acquisition.md): Attribution settings.",
  "- [Web Setup](" + root + "/setup/web.md): Install the tracker.",
  "## Legacy",
  "- [Other platform](" + root + "/setup/retired.md): retired",
].join("\n");

for (const [keyword, path] of [
  ["consent", "/user-guide/concepts/consent"],
  ["metrics glossary", "/user-guide/metrics"],
  ["acquisition attribution", "/user-guide/reports/acquisition"],
  ["install tracker", "/setup/web"],
] as const) {
  test("reads only the public index and matching page for " + keyword, async () => {
    const calls: string[] = [];
    const search = createDocsSearch(async (url, init) => {
      expect(init.headers).toBeUndefined();
      expect(init.credentials).toBe("omit");
      expect(init.redirect).toBe("error");
      calls.push(url);
      return plain(url === index ? catalog : "Preamble\n# Guide\nEvidence");
    }, Date.now, hits(root + path));
    expect(await search(keyword)).toMatchObject({ url: root + path, excerpt: "# Guide\nEvidence" });
    expect(calls).toEqual([index, root + path + ".md"]);
  });
}

test("ignores unlisted topics, foreign hosts, restricted paths and retired sections", async () => {
  const bad = ["https://example.com/page.md", root + ".example.com/page.md", root + "/internal-faq.md",
    root + "/legacy/setup.md", root + "/setup/../internal-faq.md", root + "/setup/%2e%2e/secret.md",
    root + "/setup/web.md?other", root + "/setup/web.md#other"];
  const search = createDocsSearch(async url => {
    expect(url).toBe(index);
    return plain(catalog.replace("## Current", "## Current\n" +
      bad.map(url => "- [Restricted](" + url + ")").join("\n")));
  }, Date.now, hits(...bad, root + "/setup/retired"));
  for (const question of ["restricted", "retired", "what is Hardal xyzzy", root + "/internal-faq", ""]) {
    expect(await search(question)).toBeNull();
  }
});

test("shares requests, refreshes both documents and forgets a removed page", async () => {
  let now = 0;
  let calls = 0;
  const search = createDocsSearch(async url => {
    calls++;
    return plain(url === index ? (now < 600000 ? catalog : "## Current") : "# Guide\n" + now);
  }, () => now, hits(root + "/setup/web"));
  await Promise.all([search("tracker"), search("tracker")]);
  expect(calls).toBe(2);
  now = 300000;
  expect((await search("tracker"))?.excerpt).toBe("# Guide\n300000");
  now = 600000;
  expect(await search("tracker")).toBeNull();
  expect(calls).toBe(5);
});

test("fails closed on redirects, HTML and oversize bodies, then retries", async () => {
  const errors = [new Response("", { status: 302, headers: { "content-type": "text/plain" } }), new Response("html", { headers: { "Content-Type": "text/html" } }),
    plain("x".repeat(262145))];
  const search = createDocsSearch(async url => url === index ? plain(catalog)
    : errors.shift() ?? plain("# Guide\n" + "a".repeat(8100)), Date.now, hits(root + "/user-guide/concepts/consent"));
  for (let i = 0; i < 3; i++) await expect(search("consent")).rejects.toThrow();
  const hit = await search("consent");
  expect(hit?.truncated).toBe(true);
  expect(hit?.excerpt.length).toBe(8000);
});

test("does not cite restricted or empty content", async () => {
  for (const body of ["# Internal FAQ\nSecret", "# Guide\n/internal-faq", "# Guide", "# Guide  \n\n", "missing"]) {
    const search = createDocsSearch(async url => plain(url === index ? catalog : body), Date.now, hits(root + "/user-guide/concepts/consent"));
    expect(await search("consent")).toBeNull();
  }
});

test("discovers a new guide without a client release and rejects stale or unlisted hits", async () => {
  const url = root + "/setup/new-platform";
  let now = 0;
  const search = createDocsSearch(async target => {
    if (target === index) return plain(now ? "## Current\n- [New guide](" + url + ".md)" : catalog);
    expect(target).toBe(url + ".md");
    return plain("# New guide\n## Setup\nCurrent evidence");
  }, () => now, async () => [
    { version: "Legacy", url, parent_url: url, content: "Old" },
    { version: "Current", url: "https://example.com", parent_url: url, content: "Untrusted" },
    { version: "Current", url: url + "#setup", parent_url: url, content: "Current evidence" },
  ]);
  expect(await search("new platform")).toBeNull();
  now = 300000;
  expect(await search("new platform")).toMatchObject({ url: url + "#setup", title: "New guide" });
});

test("uses the current Markdown section even when search still returns an older paragraph", async () => {
  const url = root + "/setup/web";
  const article = "# Web\n" + "a".repeat(8100) + "\n## Install the script\nNew steps";
  const search = createDocsSearch(async target => plain(target === index ? catalog : article),
    Date.now, async () => [{ url: url + "#install-the-script", parent_url: url, version: "Current", content: "Obsolete" }]);
  expect((await search("web"))?.excerpt).toBe("## Install the script\nNew steps");
});

test("a removed section cannot be cited from the search cache", async () => {
  const url = root + "/setup/web";
  const search = createDocsSearch(async target => plain(target === index ? catalog : "# Web\nOther content"),
    Date.now, async () => [{ url: url + "#removed", parent_url: url, version: "Current", content: "Obsolete" }]);
  expect(await search("web")).toBeNull();
});

test("never cites the following section for an empty heading", async () => {
  const url = root + "/setup/web";
  for (const body of ["", "Instructions"]) {
    const search = createDocsSearch(async target => plain(target === index ? catalog
      : "# Web\n## Install\n" + body + "\n## Uninstall\nRemove the script"),
      Date.now, async () => [{ version: "Current", url: url + "#install", parent_url: url, content: "Old" }]);
    expect((await search("web"))?.excerpt).toBe(body ? "## Install\nInstructions" : undefined);
  }
});

test("tries later sections of the same guide without fetching another page", async () => {
  const url = root + "/setup/web";
  let reads = 0;
  const search = createDocsSearch(async target => {
    reads++;
    return plain(target === index ? catalog : "# Web\n## Setup\nCurrent steps");
  }, Date.now, async () => ["removed", "setup"].map(anchor => ({
    version: "Current", url: url + "#" + anchor, parent_url: url, content: "Result",
  })));
  expect(await search("web")).toMatchObject({ url: url + "#setup", excerpt: "## Setup\nCurrent steps" });
  expect(reads).toBe(2);
});

test("a shell comment cannot create or truncate a section", async () => {
  const url = root + "/setup/web";
  const section = "## Install\n~~~sh\n# Example\nrun\n~~~\nVerify";
  const article = "# Web\n```sh\n# Install\n```\n" + section + "\n## Next\nStop";
  const search = createDocsSearch(async target => plain(target === index ? catalog : article),
    Date.now, async () => [{ version: "Current", url: url + "#install", parent_url: url, content: "Old" }]);
  expect((await search("web"))?.excerpt).toBe(section);
});

async function expectGuideAfter(topic: string, first: string) {
  const guide = root + "/user-guide/metrics";
  const calls: string[] = [];
  const pages = catalog.replace("## Current", "## Current\n- [Other](" + first + ".md)");
  const search = createDocsSearch(async target => {
    calls.push(target);
    return plain(target === index ? pages : "# Metrics\n## Sessions\nDuration");
  }, Date.now, async () => [
    { version: "Current", url: first + "#old-anchor", parent_url: first, content: "Update" },
    { version: "Current", url: guide + "#sessions", parent_url: guide, content: "Duration" },
  ]);
  expect(await search(topic)).toMatchObject({ url: guide + "#sessions", excerpt: "## Sessions\nDuration" });
  expect(calls).toEqual([index, guide + ".md"]);
}

test("a changelog hit cannot hide the next guide", () => expectGuideAfter("session duration", root + "/changelog"));

test.each(["exclude internal traffic", "private browsing", "migrate legacy tracker"])(
  "finds a public guide for %s without reading restricted pages",
  topic => expectGuideAfter(topic, root + "/internal-faq"),
);

test("offers indexed choices for duplicate names and quotes the intended section beyond the first excerpt", async () => {
  const guide = root + "/setup/web";
  const other = root + "/api/web";
  const pages = catalog.replace("## Legacy", "- [Web Setup](" + other + ".md)\n## Legacy");
  const topics: string[] = [];
  const search = createDocsSearch(async url => {
    if (url === index) return plain(pages);
    expect(url).toBe(guide + ".md");
    return plain("# Setup\n" + "x".repeat(8100) + "\n## Verify\nCurrent evidence\n## Next\nDifferent");
  }, Date.now, async title => {
    topics.push(title);
    return hits(other, guide + "#stale")();
  });
  const options = await search.browse("Web Setup");
  expect(options.topics.map(item => item.path)).toEqual(["setup/web", "api/web"]);
  expect(options.reference).toBeNull();
  const page = await search.browse("setup/web");
  expect(page.reference).toMatchObject({ url: guide, truncated: true, headings: ["Setup", "Verify", "Next"] });
  const detail = await search.browse("setup/web", "Verify");
  expect(detail.reference).toMatchObject({ url: guide, excerpt: "## Verify\nCurrent evidence" });
  expect((await search.browse("setup/web", "stale")).reference).toBeNull();
  expect(topics).toEqual(["Web Setup"]);
});

test("only current public selections survive index changes and ambiguous headings", async () => {
  let now = 0;
  const current = catalog.replace("## Legacy", "- [Private](" + root + "/private.md)\n## Legacy");
  const { browse } = createDocsSearch(async url => plain(url === index ? now ? "## Current" : current
    : "# Web Setup\n## Step\nA\n## Step\nB"), () => now, hits());
  expect((await browse("")).topics).toHaveLength(4);
  expect((await browse("setup/web", "Step")).reference).toBeNull();
  expect((await browse("setup/retired")).reference).toBeNull();
  expect((await browse("setup/web")).reference).not.toBeNull();
  now = 300000;
  expect((await browse("setup/web")).reference).toBeNull();
});

test("an exact path wins over another page's title", async () => {
  const pages = "## Current\n- [Welcome](" + root + "/overview.md)\n- [Overview](" + root + "/other.md)";
  const { browse } = createDocsSearch(async target => plain(target === index ? pages : "# Welcome\nEvidence"), Date.now, hits());
  expect((await browse("overview")).reference?.url).toBe(root + "/overview");
});

test("an expired caller cannot start a later stage or cancel another caller's cached page", async () => {
  const stop = new AbortController();
  const calls: string[] = [];
  const { browse } = createDocsSearch(async url => {
    calls.push(url);
    return plain(url === index ? catalog : "# Web\nEvidence");
  }, Date.now, async () => {
    stop.abort();
    return [];
  });
  await expect(browse("setup/web", undefined, stop.signal)).rejects.toThrow();
  expect(calls).toEqual([index]);
  expect((await browse("setup/web")).reference?.title).toBe("Web Setup");
  expect(calls).toEqual([index, root + "/setup/web.md"]);
});

test.each([
  ["consent mode", "Consent & Privacy"],
  ["mobile SDK", "Mobile Setup"],
  ["purchase event", "Track a Purchase"],
  ["invite user", "Invite a Member"],
])("finds title words locally for %s", async (query, title) => {
  const pages = "## Current\n- [" + title + "](" + root + "/guide.md)";
  const { browse } = createDocsSearch(async url => plain(url === index ? pages : "# Guide\nBody"), Date.now, hits());
  expect((await browse(query)).topics).toEqual([{ title, path: "guide" }]);
});

test("prefers a complete short page over the Reader's first section unless explicitly selected", async () => {
  const url = root + "/setup/mcp";
  const pages = "## Current\n- [Connect MCP](" + url + ".md)";
  const body = "# Connect MCP\n## First\nShort\n## Second\n" + "x".repeat(4300);
  const { browse } = createDocsSearch(async target => plain(target === index ? pages : body), Date.now,
    async () => [{ version: "Current", url: url + "#first", parent_url: url, content: "Short" }]);
  expect((await browse("setup/mcp")).reference).toMatchObject({ url, excerpt: body, truncated: false });
  expect((await browse("setup/mcp", "First")).reference?.excerpt).toBe("## First\nShort");
});

test("Reader outage still allows verified Markdown but never a restricted page", async () => {
  const { browse } = createDocsSearch(async target => plain(target === index ? catalog :
    target.endsWith("/web.md") ? "# Web Setup\nGuide" : "# Private FAQ\nRestricted"), Date.now,
    async () => { throw new Error("Reader unavailable"); });
  expect((await browse("setup/web")).reference?.excerpt).toBe("# Web Setup\nGuide");
  expect((await browse("acquisition")).reference).toBeNull();
});

test("the outline offers only headings that fit the section input", async () => {
  const valid = "A".repeat(256);
  const long = "B".repeat(257);
  const { browse } = createDocsSearch(async url => plain(url === index ? catalog :
    "# Setup\n## " + long + "\nDetails\n## " + valid + "\nEvidence"), Date.now, hits());
  expect((await browse("setup/web")).reference?.headings).toEqual(["Setup", valid]);
  expect((await browse("setup/web", valid)).reference?.excerpt).toContain("Evidence");
});
