import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DESTINATIONS_MANAGE_SCOPE } from "../oauth/constants";
import { sealChange } from "../reports/change-token";
import { reportsApiRequests } from "../reports/client";
import {
  changeConflict, destinationActions, settingsInput, statusChanges, updateChanges,
  type Destination, type Platform, type SettingsChange, type ShownChange,
} from "./destination-change";
import { catalogContext } from "./output/context";
import { ToolFailure } from "./output/errors";
import { envelope, guard } from "./output/result";
import { catalogOutput } from "./output/tool-outputs";
import { tenantIdInput } from "./shared";

const previewInput = {
  tenantId: tenantIdInput,
  action: z.enum(destinationActions).describe("update: change the name, settings or events given below. pause: stop sending. resume: start sending again."),
  destinationId: z.uuid().describe("Destination to change. Get it from get_destinations."),
  ...settingsInput,
};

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
    ...(startsSending ? ["If the platform's own pixel also runs on the site, events can be counted twice."] : []),
    ...(changesSettings && status === "auth_broken" ? ["The platform rejected the access token before. With the new settings the destination starts sending again with that token."] : []),
    ...(testMode ? [`Test mode is on until ${testMode.endsAt}: every event carries the platform's test code.`] : []),
  ];
}

function requestedChanges(
  action: (typeof destinationActions)[number],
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

export function registerPreviewDestinationChangeTool(server: McpServer) {
  server.registerTool(
    "preview_destination_change",
    {
      title: "Preview a change to a Hardal destination",
      description:
        "Show what a change to a destination would do, before anything changes: rename it, change its platform settings, turn events on or off, send an event as another platform event, pause it or resume it. Returns the current and the new values, warnings and a changeToken for apply_destination_change. Show the user the changes and warnings and wait for their answer. Never ask the user for a platform access token or secret; those are entered only in the Hardal dashboard.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: previewInput,
      outputSchema: catalogOutput,
    },
    guard<typeof previewInput>("preview_destination_change", async ({ tenantId, action, destinationId, ...change }, extra) => {
      const scope = DESTINATIONS_MANAGE_SCOPE;
      const [read, catalog] = await reportsApiRequests<unknown>(extra.authInfo, [
        { path: `/destinations/${destinationId}`, query: { tenantId }, scope },
        { path: "/destinations/platforms", query: { tenantId }, scope },
      ]);
      const destination = read!.data as Destination;
      const { platforms } = catalog!.data as { platforms: Platform[] };
      const platform = platforms.find((candidate) => candidate.platform === destination.platform);

      const changes = requestedChanges(action, destination, platform, change);
      const { id, name, status, statusReason } = destination;
      const data = { action, destination: { id, name, platform: destination.platform, status, statusReason }, changes };
      const title = `${name} [${destination.platform}]`;
      if (!changes.length) {
        return envelope(`${title}: nothing would change. Status: ${status}${statusReason ? ` (${statusReason})` : ""}.`, catalogContext(), { ...data, warnings: [], changeToken: null, expiresAt: null });
      }

      const { changeToken, expiresAt } = sealChange(extra.authInfo, tenantId, {
        action, destinationId, configVersion: destination.configVersion, ...change,
      });
      const notes = warnings(destination, action, changes);
      const text = [
        `Preview for ${title}. Nothing has changed yet.`,
        ...changes.map(({ setting, current, proposed }) => `- ${setting}: ${shownValue(current)} -> ${shownValue(proposed)}`),
        ...notes.map((note) => `Warning: ${note}`),
        `Show this to the user. Only after they agree, call apply_destination_change with the changeToken. It works until ${expiresAt}.`,
      ].join("\n");
      return envelope(text, catalogContext(), { ...data, warnings: notes, changeToken, expiresAt });
    }),
  );
}
