import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";
import { awaitWithDeadline, toolCallContext } from "../reports/tool-call";
import { createSkillSource, resolveSetup } from "../skills/release";
import { envelope, guard } from "./output/result";

const workflowKey = z.string().max(32).regex(/^[a-z]+(?:-[a-z]+)*$/)
  .refine(key => !/^[a-f]{7,}$/.test(key)); // Exclude abbreviated revisions made entirely of letters.
const input = z.strictObject({ workflow: workflowKey.optional() });
const emptyGuidance = () => envelope("No setup guidance is available for this request.", {}, {});

type SkillSource = ReturnType<typeof createSkillSource>;
let sharedSource: SkillSource | undefined;
const readSkills: SkillSource = canReadGuidance => (sharedSource ??= createSkillSource())(canReadGuidance);

// AuthInfo is supplied by the MCP transport after introspection and audience validation.
function hasGuidanceGrant(auth: AuthInfo | undefined, now: number): boolean {
  const userId = auth?.extra?.userId;
  return typeof userId === "string" && userId.length > 0
    && typeof auth?.token === "string" && auth.token.length > 0
    && typeof auth.expiresAt === "number" && Number.isFinite(auth.expiresAt) && auth.expiresAt > now / 1000
    && Array.isArray(auth.scopes) && auth.scopes.includes("reports:read");
}

export function createGetSetupGuidanceHandler(source = readSkills, now = Date.now) {
  const guarded = guard<typeof input>("get_setup_guidance", async ({ workflow }, { authInfo }) => {
    const canReadGuidance = () => hasGuidanceGrant(authInfo, now());
    if (!canReadGuidance() || toolCallContext()?.signal.aborted) return emptyGuidance();

    if (workflow !== undefined) {
      const guidance = await awaitWithDeadline(resolveSetup(source, canReadGuidance, workflow));
      return guidance && canReadGuidance()
        ? envelope("Follow the guide manually and check the required evidence after setup.", {}, guidance)
        : emptyGuidance();
    }

    const entries = await awaitWithDeadline(source(canReadGuidance));
    if (!entries.length || !canReadGuidance()) return emptyGuidance();
    const setup = entries.find(entry => entry.name === "hardal-setup")?.setup;
    return envelope("Choose a setup workflow to get manual guidance.", {}, {
      skills: entries.map(({ name, description }) => ({ name, description })),
      ...(setup && {
        clarification: setup.clarification,
        workflows: Object.keys(setup.workflows).filter(key => workflowKey.safeParse(key).success),
      }),
    });
  }, { diagnostics: false });

  return async (args: unknown, extra: Parameters<typeof guarded>[1]) => {
    if (!hasGuidanceGrant(extra.authInfo, now())) return emptyGuidance();
    const parsed = input.safeParse(args === undefined ? {} : args);
    if (!parsed.success) return emptyGuidance();
    const result = await guarded(parsed.data, extra);
    return result.isError || !hasGuidanceGrant(extra.authInfo, now()) ? emptyGuidance() : result;
  };
}
