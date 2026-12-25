import { marked } from "marked";
import { searchPublicTopic } from "./docs-reader";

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

// Bound outbound input to a short search phrase rather than a conversation transcript.
const maxTopicLength = 160;

type Page = { title: string; url: string };

function currentPages(index: string): Page[] {
  const pages = new Map<string, Page>();
  let current = false;
  for (const line of index.split(/\r?\n/)) {
    if (line.startsWith("## ")) current = line.trim() === "## Current";
    if (!current) continue;
    const match = /^- \[([^\]]+)\]\(https:\/\/docs\.usehardal\.com\/((?:[a-z0-9_-]+\/)*[a-z0-9_-]+)\.md\)(?:: (.*))?$/.exec(line);
    if (!match) continue;
    const [, title, path] = match;
    if (!title || !path || /(?:internal|legacy|private|roadmap)/i.test(path + " " + title)) continue;
    // Changelog anchors do not reliably map to Markdown headings. Reserve the page read for guides.
    if (path === "changelog") continue;
    const url = origin + "/" + path;
    pages.set(url, { title, url });
  }
  return [...pages.values()];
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
export function createDocsSearch(request: RequestDocs = fetch, now = Date.now, lookup = searchPublicTopic) {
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
    if (/https?:/i.test(keywords) || !keywords.trim() || keywords.length > maxTopicLength) return null;
    const pages = currentPages(await read(indexUrl));
    if (!pages.length) return null;
    const hits = await lookup(keywords, request);
    const candidates = hits.filter(item => item.version === "Current" && item.content.trim() && pages.some(page => page.url === item.parent_url)
      && item.url.split("#")[0] === item.parent_url && !/internal-faq/i.test(item.content));
    const page = pages.find(candidate => candidate.url === candidates[0]?.parent_url);
    if (!page) return null;
    // Parse top-level blocks only. Code samples may contain Markdown-like headings.
    const blocks = marked.lexer(await read(page.url + ".md"));
    const start = blocks.findIndex(block => block.type === "heading" && block.depth === 1);
    const title = blocks[start];
    if (title?.type !== "heading" || /internal|legacy|private/i.test(title.text)) return null;
    const guide = blocks.slice(start);
    if (guide.some(block => /internal-faq/i.test(block.raw))) return null;

    // Keep the two-read budget even when the first result points to a deleted section.
    for (const hit of candidates) {
      if (hit.parent_url !== page.url) continue;
      const anchor = hit.url.slice(page.url.length);
      const index = anchor ? guide.findIndex(block => block.type === "heading" &&
        "#" + block.text.trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s+/g, "-") === anchor) : 0;
      const heading = guide[index];
      if (heading?.type !== "heading") continue;
      const section = guide.slice(index + 1);
      const next = anchor ? section.findIndex(block => block.type === "heading" && block.depth <= heading.depth) : -1;
      const body = section.slice(0, next < 0 ? undefined : next).map(block => block.raw).join("");
      if (!body.trim()) continue;
      const text = (heading.raw + body).trim();
      return { title: page.title, url: hit.url, excerpt: text.slice(0, excerptLimit), truncated: text.length > excerptLimit };
    }
    return null;
  };
}
