import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { logger } from "../common/logger";
import { catalog, onMain, repository, setup, type RequestGitHub } from "./catalog";

const latest = z.object({
  tag_name: z.string().regex(/^skills-[a-f0-9]{40}$/),
  draft: z.literal(false),
  prerelease: z.literal(false),
  assets: z.array(z.object({
    name: z.string(),
    state: z.string(),
    digest: z.string().nullable(),
  })),
});
const owner = "usehardal/hardal-skills";
// Five minutes keeps even rollback checks below GitHub's anonymous hourly
// budget for a single reader. There is no background job or stale fallback.
const lifetime = 300_000;
// One refresh shares half the default tool deadline. Limit each body to 256 KiB
// and fan out at most four requests at a time across up to 64 public files.
const refreshMs = 10_000;
const maxBytes = 256 * 1024;

async function bytes(response: Response) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("Unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Oversized");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

type Entry = z.infer<typeof catalog>["skills"][number];
type Guide = Entry & { revision: string };
type Failure = "malformed-catalog" | "revision-mismatch" | "unverified-history" | "unavailable";

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function refresh(request: RequestGitHub, fail: (reason: Failure) => Guide[]): Promise<Guide[]> {
  const signal = AbortSignal.timeout(refreshMs);
  const get = (url: string, redirect: "manual" | "error" = "error") =>
    request(url, { credentials: "omit", redirect, signal });
  const read = async (url: string) => (await bytes(await get(url))).toString("utf8");
  const release = latest.safeParse(parseJson(await read(repository + "/releases/latest")));
  if (!release.success) return fail("malformed-catalog");
  const assets = release.data.assets.filter(item => item.name === "catalog.json");
  const digest = assets[0]?.digest;
  if (assets.length !== 1 || assets[0]?.state !== "uploaded" || !digest) return fail("malformed-catalog");
  const tagName = release.data.tag_name;
  const revision = tagName.slice("skills-".length);
  // The publisher creates a lightweight tag. A moved tag or a tag object
  // with a different target must not silently select another revision.
  const tag = z.object({
    ref: z.literal("refs/tags/" + tagName),
    object: z.object({ type: z.literal("commit"), sha: z.literal(revision) }),
  });
  const tagRef = parseJson(await read(repository + "/git/ref/tags/" + tagName));
  if (tagRef === undefined) return fail("malformed-catalog");
  if (!tag.safeParse(tagRef).success) {
    return fail("revision-mismatch");
  }
  const download = "https://github.com/" + owner + "/releases/download/" + tagName + "/catalog.json";
  let response = await get(download, "manual");
  if (response.status === 302) {
    await response.body?.cancel();
    const target = URL.parse(response.headers.get("location") ?? "");
    if (target?.protocol !== "https:" || target.origin !== "https://release-assets.githubusercontent.com" || target.username || target.password) {
      return fail("malformed-catalog");
    }
    response = await get(target.href);
  }
  const payload = await bytes(response);
  if ("sha256:" + createHash("sha256").update(payload).digest("hex") !== digest) return fail("malformed-catalog");
  const parsed = catalog.safeParse(parseJson(payload.toString("utf8")));
  if (!parsed.success) return fail("malformed-catalog");
  if (parsed.data.revision !== revision) return fail("revision-mismatch");
  let historyUnavailable = false;
  const verified = await onMain(revision, async (url, init) => {
    try {
      const body = await bytes(await request(url, {
        ...init, credentials: "omit", signal: AbortSignal.any([signal, init.signal ?? signal]),
      }));
      return new Response(body);
    } catch (error) {
      // onMain folds transport failures into false for standalone discovery.
      historyUnavailable = true;
      throw error;
    }
  });
  if (!verified) return fail(historyUnavailable ? "unavailable" : "unverified-history");

  const skills = parsed.data.skills.filter(entry => entry.requires.every(key => key === "guidance"));
  const paths = skills.flatMap(entry => [entry.path, ...entry.references,
    ...(entry.setup ? [entry.name + "/setup.json"] : [])]);
  if (paths.length > 64) return fail("malformed-catalog");
  const files = new Map<string, string>();
  const base = "https://raw.githubusercontent.com/" + owner + "/" + revision + "/";
  for (let i = 0; i < paths.length; i += 4) {
    const present = await Promise.all(paths.slice(i, i + 4).map(async path => {
      const body = await read(base + path);
      if (!body.trim()) return false;
      if (!path.includes("/references/")) files.set(path, body);
      return true;
    }));
    if (present.includes(false)) return fail("malformed-catalog");
  }
  for (const entry of skills) {
    const [front, ...body] = (files.get(entry.path) ?? "").replaceAll("\r\n", "\n").split("\n---\n");
    const header = front?.split("\n");
    if (!body.join("").trim() || header?.[0] !== "---" || header[1] !== "name: " + entry.name
      || !header[2]?.startsWith("description: ") || header[2].slice("description: ".length).trim() !== entry.description
      || Boolean(entry.setup) !== header.includes('  mcp-setup: "setup.json"')
      || !header.includes('  mcp-publish: "true"') || !header.includes('  mcp-requires: "guidance"')) {
      return fail("malformed-catalog");
    }
    if (entry.setup) {
      const metadata = setup.safeParse(parseJson(files.get(entry.name + "/setup.json") ?? ""));
      if (!metadata.success || !isDeepStrictEqual(entry.setup, metadata.data)) return fail("malformed-catalog");
    }
  }
  return skills.map(entry => ({ ...entry, revision }));
}

// Only verified public metadata is shared. A caller must supply an explicit
// permission check, never a token or an inferred grant from the release.
export function createSkillSource(
  request: RequestGitHub = fetch,
  now = Date.now,
  diagnostic: (reason: Failure) => void = reason => logger.warn("Skills refresh failed", { reason }),
) {
  let cached: { expires: number; value: Promise<Guide[]> } | undefined;
  return async (canReadGuidance: () => boolean): Promise<Guide[]> => {
    if (!canReadGuidance()) return [];
    if (!cached || now() >= cached.expires) {
      const fail = (reason: Failure): Guide[] => {
        diagnostic(reason);
        return [];
      };
      cached = { expires: now() + lifetime, value: refresh(request, fail).catch(() => fail("unavailable")) };
    }
    const entries = await cached.value;
    return canReadGuidance() ? structuredClone(entries) : [];
  };
}

// The caller selects a workflow key, never a path. Nothing is run or verified
// on the user's site by returning these instructions.
export async function resolveSetup(
  source: ReturnType<typeof createSkillSource>,
  canReadGuidance: () => boolean,
  workflow: string,
) {
  const entry = (await source(canReadGuidance)).find(item => item.name === "hardal-setup");
  const workflows = entry?.setup?.workflows;
  if (!entry || !workflows || !Object.prototype.hasOwnProperty.call(workflows, workflow)) return null;
  const step = workflows[workflow]!;
  return {
    mode: "manual" as const,
    guide: step.guide,
    source: "https://github.com/" + owner + "/blob/" + entry.revision + "/" + step.reference,
    prerequisites: step.prerequisites,
    requiredEvidence: step.requiredEvidence,
  };
}
