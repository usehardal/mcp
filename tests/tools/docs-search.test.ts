import { expect, test } from "bun:test";
import { createDocsSearch } from "../../src/tools/docs-search";

const plain = (text: string) => new Response(text, { headers: { "content-type": "text/plain" } });
const root = "https://docs.usehardal.com";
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
    });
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
  });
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
  }, () => now);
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
    : errors.shift() ?? plain("# Guide\n" + "a".repeat(8100)));
  for (let i = 0; i < 3; i++) await expect(search("consent")).rejects.toThrow();
  const hit = await search("consent");
  expect(hit?.truncated).toBe(true);
  expect(hit?.excerpt.length).toBe(8000);
});

test("does not cite restricted or empty content", async () => {
  for (const body of ["# Internal FAQ\nSecret", "# Guide\n/internal-faq", "# Guide", "# Guide  \n\n", "missing"]) {
    const search = createDocsSearch(async url => plain(url === index ? catalog : body));
    expect(await search("consent")).toBeNull();
  }
});
