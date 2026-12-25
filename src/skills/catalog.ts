import { z } from "zod";

const text = z.string().trim().min(1);
const workflow = z.strictObject({
  guide: z.string().regex(/^https:\/\/docs\.usehardal\.com\/setup\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/),
  reference: z.string(),
  prerequisites: text,
  requiredEvidence: text,
});
export const setup = z.strictObject({
  clarification: text,
  workflows: z.record(z.string().regex(/^[a-z]+(?:-[a-z]+)*$/).refine(key => !["constructor", "prototype"].includes(key)), workflow)
    .refine(value => Object.keys(value).length > 0),
});

const unique = (values: string[]) => new Set(values).size === values.length;
const skill = z.strictObject({
  name: z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: text,
  path: z.string(),
  requires: z.array(z.string().regex(/^[a-z]+(?:-[a-z]+)*$/)).min(1).refine(unique),
  references: z.array(z.string().regex(/^[a-z0-9-]+\/references\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.md$/)).refine(unique),
  setup: setup.optional(),
}).refine(entry =>
  entry.path === entry.name + "/SKILL.md"
  && entry.references.every(path => path.startsWith(entry.name + "/"))
  && Object.values(entry.setup?.workflows ?? {}).every(item => entry.references.includes(item.reference)));

const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const catalog = z.strictObject({
  schemaVersion: z.literal(1),
  revision: sha,
  skills: z.array(skill).refine(entries => unique(entries.map(entry => entry.name))),
});

export type RequestGitHub = (url: string, init: RequestInit) => Promise<Response>;
export const repository = "https://api.github.com/repos/usehardal/hardal-skills";
const mainRef = z.object({
  ref: z.literal("refs/heads/main"),
  object: z.object({ type: z.literal("commit"), sha }),
});
const ancestor = z.object({
  status: z.literal("ahead"),
  behind_by: z.literal(0),
  base_commit: z.object({ sha }),
  merge_base_commit: z.object({ sha }),
});

// Check once per snapshot lookup, never per file. Pin both sides so main
// moving during the comparison cannot change the commit being verified.
export async function onMain(revision: string, request: RequestGitHub) {
  // Limit both metadata reads together to a quarter of the default 20s
  // tool budget, leaving time for the guide itself on a rollback.
  const signal = AbortSignal.timeout(5000);
  async function read(path: string): Promise<unknown> {
    const response = await request(repository + path, { redirect: "error", signal });
    if (response.status !== 200) {
      await response.body?.cancel();
      return null;
    }
    return response.json();
  }
  try {
    const head = mainRef.parse(await read("/git/ref/heads/main")).object.sha;
    if (head === revision) return true;
    // Page two omits the potentially large changed-files list on page one.
    const result = ancestor.parse(await read("/compare/" + revision + "..." + head + "?per_page=1&page=2"));
    return result.base_commit.sha === revision && result.merge_base_commit.sha === revision;
  } catch {
    return false;
  }
}

// Files must come from the pinned revision. No path comes from a tool argument.
export async function discoverGuides(
  input: unknown,
  snapshot: { revision: string; files: ReadonlyMap<string, string> },
  grants: ReadonlySet<string>,
  request: RequestGitHub = fetch,
) {
  if (!grants.has("guidance")) return [];
  const parsed = catalog.safeParse(input);
  if (!parsed.success || parsed.data.revision !== snapshot.revision) return [];
  if (!await onMain(parsed.data.revision, request) || snapshot.revision !== parsed.data.revision) return [];
  return parsed.data.skills.filter(entry =>
    entry.requires.every(key => key === "guidance" && grants.has(key))
    && [entry.path, ...entry.references].every(path => snapshot.files.get(path)?.trim()));
}
