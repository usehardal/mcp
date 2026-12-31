import { randomUUID } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DESTINATIONS_MANAGE_SCOPE } from "../oauth/constants";
import { sealChange } from "../reports/change-token";
import { reportsApiRequests } from "../reports/client";
import {
  changeConflict, createBody, createChanges, destinationActions, eventsDigest, settingsInput, statusChanges, updateChanges,
  type Destination, type ExistingChange, type Platform, type SettingsChange, type ShownChange,
} from "./destination-change";
import { catalogContext } from "./output/context";
import { ToolFailure } from "./output/errors";
import { envelope, guard } from "./output/result";
import { catalogOutput } from "./output/tool-outputs";
import { tenantIdInput } from "./shared";

const previewInput = {
  tenantId: tenantIdInput,
  action: z.enum(destinationActions).describe("create: set up a new destination on a source. update: change the name, settings or events given below. pause: stop sending. resume: start sending again."),
  destinationId: z.uuid().optional().describe("Destination to update, pause or resume. Get it from get_destinations."),
  sourceId: z.uuid().optional().describe("Only for create: the source whose events are sent. Get it from get_context."),
  platform: z.string().max(100).optional().describe("Only for create: the platform to connect, from get_destinations mode platforms."),
  ...settingsInput,
};
type PreviewInput = z.infer<z.ZodObject<typeof previewInput>>;

const scope = DESTINATIONS_MANAGE_SCOPE;
const doubleCounting = "If the platform's own pixel also runs on the site, events can be counted twice.";

function shownValue(value: ShownChange["current"]): string {
  if (value === null) return "not sent";
  if (typeof value === "string") return value || "empty";
  return value.enabled ? `sent as ${value.platformEvent}` : `not sent (${value.platformEvent})`;
}

function warnings({ status, testMode }: Destination, action: string, changes: readonly ShownChange[]): string[] {
  const startsSending = action === "resume" ||
    changes.some(({ current, proposed }) => typeof proposed === "object" && proposed?.enabled && !(current as typeof proposed | null)?.enabled);
  const changesSettings = changes.some(({ setting }) => setting.startsWith("settings."));
  return [
    ...(action === "pause" ? ["Events collected while it is paused are not sent later."] : []),
    ...(action === "resume" ? ["Events collected while it was paused are not sent."] : []),
    ...(startsSending ? [doubleCounting] : []),
    ...(changesSettings && status === "auth_broken" ? ["The platform rejected the access token before. With the new settings the destination starts sending again with that token."] : []),
    ...(testMode ? [`Test mode is on until ${testMode.endsAt}: every event carries the platform's test code.`] : []),
  ];
}

function requestedChanges(
  action: ExistingChange["action"],
  destination: Destination,
  platform: Platform | undefined,
  change: SettingsChange,
): ShownChange[] {
  // Beacon lists only the platforms open to customers, and lets a destination on any other one only be paused.
  if (!platform && action !== "pause") {
    throw new ToolFailure("feature-unavailable", "This platform is not open to customers yet. Its destinations can only be paused here.");
  }
  const { name, settings, events } = change;
  const hasSettings = Boolean(name !== undefined || settings || events);
  if (action !== "update") {
    if (hasSettings) {
      throw new ToolFailure("invalid-arguments", `Action ${action} takes only destinationId. Use action update to change the name, settings or events.`, { fields: ["name", "settings", "events"] });
    }
    return statusChanges(destination, action, platform?.createdOnlyInBeacon ?? false);
  }
  if (!hasSettings) {
    throw new ToolFailure("invalid-arguments", "Give the name, settings or events to change.", { fields: ["name", "settings", "events"] });
  }
  const changes = updateChanges(destination, platform!, change);
  if (destination.testMode && changes.some(({ setting }) => setting.startsWith("settings."))) throw changeConflict("test-mode-on")!;
  return changes;
}

function previewResult(title: string, data: { action: string; destination: object; changes: ShownChange[] }, notes: string[], sealed: ReturnType<typeof sealChange>) {
  const text = [
    `Preview for ${title}. Nothing has changed yet.`,
    ...data.changes.map(({ setting, current, proposed }) =>
      `- ${setting}: ${data.action === "create" ? "" : `${shownValue(current)} -> `}${shownValue(proposed)}`),
    ...notes.map((note) => `Warning: ${note}`),
    `Show this to the user. Only after they agree, call apply_destination_change with the changeToken. It works until ${sealed.expiresAt}.`,
  ].join("\n");
  return envelope(text, catalogContext(), { ...data, warnings: notes, ...sealed });
}

async function previewCreate({ tenantId, sourceId, platform: key, destinationId, name, settings, events }: PreviewInput, authInfo: AuthInfo | undefined) {
  if (!sourceId || !key || destinationId) {
    throw new ToolFailure("invalid-arguments", "Action create takes sourceId and platform, and no destinationId.", { fields: ["sourceId", "platform", "destinationId"] });
  }
  const [catalog, list] = await reportsApiRequests<unknown>(authInfo, [
    { path: "/destinations/platforms", query: { tenantId }, scope },
    { path: "/destinations", query: { tenantId, sourceId }, scope },
  ]);
  const { platforms } = catalog!.data as { platforms: Platform[] };
  const { destinations } = list!.data as { destinations: Destination[] };
  const platform = platforms.find((candidate) => candidate.platform === key);
  if (!platform) {
    const known = platforms.map((candidate) => candidate.platform).join(", ");
    throw new ToolFailure("invalid-arguments", `Platforms that can be connected now: ${known}.`, { fields: ["platform"] });
  }

  const change = { name, settings, events };
  const changes = createChanges(platform, change);
  const body = createBody(platform, change);
  const same = destinations.some((existing) => existing.platform === key &&
    Object.entries(body.platformConfig).every(([setting, value]) => existing.platformConfig[setting] === value));
  const notes = [
    ...(platform.connection === "none" ? [] : ["It does not send until the user connects the account in the Hardal dashboard."]),
    ...(same ? [`The source already has a ${platform.name} destination with these settings. A second one sends every event twice.`] : []),
    doubleCounting,
    platform.consentedOnlyDefault ? "Only events with the visitor's consent are sent." : "Events are sent with and without the visitor's consent.",
  ];
  const sealed = sealChange(authInfo, tenantId, {
    action: "create", sourceId, platform: key, idempotencyKey: randomUUID(), eventsDigest: eventsDigest(body.eventRules), ...change,
  });
  return previewResult(`a new ${platform.name} destination`, { action: "create", destination: { name: body.name, platform: key, sourceId }, changes }, notes, sealed);
}

async function previewExisting({ tenantId, action, sourceId, platform: key, destinationId, name, settings, events }: PreviewInput & { action: ExistingChange["action"] }, authInfo: AuthInfo | undefined) {
  if (!destinationId || sourceId || key) {
    throw new ToolFailure("invalid-arguments", `Action ${action} takes a destinationId, and no sourceId or platform.`, { fields: ["destinationId", "sourceId", "platform"] });
  }
  const [read, catalog] = await reportsApiRequests<unknown>(authInfo, [
    { path: `/destinations/${destinationId}`, query: { tenantId }, scope },
    { path: "/destinations/platforms", query: { tenantId }, scope },
  ]);
  const destination = read!.data as Destination;
  const { platforms } = catalog!.data as { platforms: Platform[] };
  const platform = platforms.find((candidate) => candidate.platform === destination.platform);

  const change = { name, settings, events };
  const changes = requestedChanges(action, destination, platform, change);
  const { status, statusReason } = destination;
  const data = { action, destination: { id: destinationId, name: destination.name, platform: destination.platform, status, statusReason }, changes };
  const title = `${destination.name} [${destination.platform}]`;
  if (!changes.length) {
    return envelope(`${title}: nothing would change. Status: ${status}${statusReason ? ` (${statusReason})` : ""}.`, catalogContext(), { ...data, warnings: [], changeToken: null, expiresAt: null });
  }
  const sealed = sealChange(authInfo, tenantId, { action, destinationId, configVersion: destination.configVersion, ...change });
  return previewResult(title, data, warnings(destination, action, changes), sealed);
}

export function registerPreviewDestinationChangeTool(server: McpServer) {
  server.registerTool(
    "preview_destination_change",
    {
      title: "Preview a change to a Hardal destination",
      description:
        "Show what a change to a destination would do, before anything changes: set up a new one, rename it, change its platform settings, turn events on or off, send an event as another platform event, pause it or resume it. Returns the current and the new values, warnings and a changeToken for apply_destination_change. Show the user the changes and warnings and wait for their answer. Never ask the user for a platform access token or secret; those are entered only in the Hardal dashboard.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: previewInput,
      outputSchema: catalogOutput,
    },
    guard<typeof previewInput>("preview_destination_change", async (input, extra) =>
      input.action === "create" ? previewCreate(input, extra.authInfo) : previewExisting({ ...input, action: input.action }, extra.authInfo)),
  );
}
