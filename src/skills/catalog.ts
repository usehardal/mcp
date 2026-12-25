import { z } from "zod";

const text = z.string().trim().min(1);
const workflow = z.strictObject({
  guide: z.string().regex(/^https:\/\/docs\.usehardal\.com\/setup\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/),
  reference: z.string(),
  prerequisites: text,
  requiredEvidence: text,
});
const setup = z.strictObject({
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

const catalog = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  skills: z.array(skill).refine(entries => unique(entries.map(entry => entry.name))),
});

// The caller supplies a trusted snapshot from one approved revision. No path comes
// from a tool argument. Re-evaluate grants on every lookup, including rollbacks.
export function discoverGuides(
  input: unknown,
  snapshot: { revision: string; files: ReadonlyMap<string, string> },
  grants: ReadonlySet<string>,
) {
  const parsed = catalog.safeParse(input);
  if (!parsed.success || parsed.data.revision !== snapshot.revision) return [];
  return parsed.data.skills.filter(entry =>
    entry.requires.every(key => key === "guidance" && grants.has(key))
    && [entry.path, ...entry.references].every(path => snapshot.files.get(path)?.trim()));
}
