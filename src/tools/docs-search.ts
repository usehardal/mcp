const origin = "https://docs.usehardal.com";
const indexUrl = origin + "/llms.txt";
// Refresh edited guides within five minutes without polling on every lookup.
const lifetime = 5 * 60_000;
// Cap cached response bodies at 8 MiB of source bytes per search instance.
const maxEntries = 32;
const maxBytes = 256 * 1024;

// Two sequential reads leave at least 12 s of the default 20 s tool budget for other work.
const requestTimeoutMs = 4000;
// Keep each citation bounded and flag longer pages for reading at the source.
const excerptLimit = 8000;

type Page = { title: string; url: string; description: string };

function currentPages(index: string): Page[] {
  const pages = new Map<string, Page>();
  let current = false;
  for (const line of index.split(/\r?\n/)) {
    if (line.startsWith("## ")) current = line.trim() === "## Current";
    if (!current) continue;
    const match = /^- \[([^\]]+)\]\(https:\/\/docs\.usehardal\.com\/((?:[a-z0-9_-]+\/)*[a-z0-9_-]+)\.md\)(?:: (.*))?$/.exec(line);
    if (!match) continue;
    const [, title, path, description] = match;
    if (!title || !path || /(?:internal|legacy|private|roadmap)/i.test(path + " " + title)) continue;
    const url = origin + "/" + path;
    pages.set(url, { title, url, description: description ?? "" });
  }
  return [...pages.values()];
}

function terms(text: string) {
  return new Set(text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []);
}

function rank(pages: Page[], query: string) {
  const words = terms(query);
  for (const word of ["how", "is", "do", "does", "the", "in", "to", "of", "what", "hardal", "my", "and", "for"]) words.delete(word);
  return pages.map(page => {
    const title = terms(page.title);
    const description = terms(page.description);
    let score = 0;
    for (const word of words) {
      if (title.has(word)) score += 4;
      if (description.has(word)) score++;
    }
    return { page, score };
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score)[0]?.page;
}

type RequestDocs = (url: string, init: RequestInit) => Promise<Response>;

async function readText(url: string, request: RequestDocs) {
  const response = await request(url, { signal: AbortSignal.timeout(requestTimeoutMs), redirect: "error", credentials: "omit" });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing documentation");
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    if (response.status !== 200 || !/^text\/(?:plain|markdown)(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      throw new Error("Unexpected documentation response");
    }
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Documentation too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

// Only index-selected URLs reach the cache. A user query is never a URL or a cache key.
export function createDocsSearch(request: RequestDocs = fetch, now = Date.now) {
  const cache = new Map<string, { expires: number; value: Promise<string> }>();
  function read(url: string) {
    const hit = cache.get(url);
    if (hit && hit.expires > now()) return hit.value;
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value ?? "");
    const value = readText(url, request).catch(error => {
      if (cache.get(url)?.value === value) cache.delete(url);
      throw error;
    });
    cache.set(url, { expires: now() + lifetime, value });
    return value;
  }

  return async function searchDocs(keywords: string) {
    if (/internal|legacy|private|https?:/i.test(keywords) || !keywords.trim() || keywords.length > 160) return null;
    const page = rank(currentPages(await read(indexUrl)), keywords);
    if (!page) return null;
    const markdown = await read(page.url + ".md");
    const heading = /^# (.+)$/m.exec(markdown);
    if (!heading || /internal|legacy|private/i.test(heading[1] ?? "")) return null;
    const content = markdown.slice(heading.index).trim();
    if (content.includes("internal-faq") || !markdown.slice(heading.index + heading[0].length).trim()) return null;
    return { title: page.title, url: page.url, excerpt: content.slice(0, excerptLimit), truncated: content.length > excerptLimit };
  };
}
