import { z } from "zod";
import { ToolFailure } from "./output/errors";

const maxNameLength = 120;
const maxEventRules = 100;
const maxEventNameLength = 200;
const maxSettingLength = 2000;

export type EventRule = { event: string; platformEvent: string; enabled: boolean };

export type Platform = {
  platform: string;
  name: string;
  createdOnlyInBeacon: boolean;
  settings: { key: string; name: string; help: string; pattern: string; required: boolean }[];
  /** Empty when the customer names the events. */
  events: string[];
};

export type Destination = {
  id: string;
  platform: string;
  name: string;
  status: string;
  statusReason: string | null;
  platformConfig: Record<string, string>;
  eventRules: EventRule[];
  consentedOnly: boolean;
  configVersion: number;
  testMode: { endsAt: string } | null;
};

const conflicts = new Map([
  ["destination-changed", "The destination is not as it was in the preview, or this change was already applied. Nothing was changed now. Read the destination, then make a new preview if the change is still needed."],
  ["test-mode-on", "Test mode is on, and changing the platform settings would end the test. Nothing was changed. The user can turn test mode off in the Hardal dashboard first."],
  ["credential-missing", "The destination has no access token yet, so it cannot send. Nothing was changed. The user can enter the token in the Hardal dashboard."],
  ["auth-broken", "The platform rejected the access token. Nothing was changed. The user can enter a new token in the Hardal dashboard."],
  ["source-inactive", "The source is not active, so the destination cannot send. Nothing was changed."],
]);

/** Why the state of the destination doesn't allow the change, from Beacon's error code. */
export function changeConflict(code: unknown): ToolFailure | undefined {
  const message = typeof code === "string" ? conflicts.get(code) : undefined;
  return message ? new ToolFailure("change-conflict", message) : undefined;
}

const eventName = z.string().trim().min(1).max(maxEventNameLength);

/** What the user wants to change. Events and settings that are not named stay as they are. */
export const settingsInput = {
  name: z.string().trim().min(1).max(maxNameLength).optional().describe("New name of the destination."),
  settings: z
    .record(z.string().max(maxEventNameLength), z.string().trim().max(maxSettingLength))
    .optional()
    .describe("Platform settings to change, by the key that get_destinations mode platforms returns, such as a pixel ID. Never an access token or secret."),
  events: z
    .array(z.strictObject({
      event: eventName.describe("Hardal event name, such as page_view."),
      platformEvent: eventName.optional().describe("Platform event it is sent as, from get_destinations mode platforms. Required for an event the destination has no rule for."),
      enabled: z.boolean().optional().describe("false stops sending the event. true sends it."),
    }))
    .min(1)
    .max(maxEventRules)
    .optional()
    .describe("Only the events to change. The others stay as they are."),
};
const settingsChange = z.strictObject(settingsInput);
export type SettingsChange = z.infer<typeof settingsChange>;

export const destinationActions = ["update", "pause", "resume"] as const;

/** The change a preview seals: what the user asked for and the version of the destination it was shown for. */
export const destinationChange = settingsChange.extend({
  action: z.enum(destinationActions),
  destinationId: z.uuid(),
  configVersion: z.number().int(),
});
export type DestinationChange = z.infer<typeof destinationChange>;

type ShownValue = string | EventRule | null;
export type ShownChange = { setting: string; current: ShownValue; proposed: ShownValue };

function mergeEvents(rules: readonly EventRule[], changes: NonNullable<SettingsChange["events"]>): EventRule[] {
  const merged = new Map(rules.map((rule) => [rule.event, rule]));
  for (const { event, platformEvent, enabled } of changes) {
    const current = merged.get(event);
    const target = platformEvent ?? current?.platformEvent;
    if (!target) {
      throw new ToolFailure("invalid-arguments", "The destination has no rule for one of the events yet. Give its platformEvent too.", { fields: ["events"] });
    }
    merged.set(event, { event, platformEvent: target, enabled: enabled ?? current?.enabled ?? true });
  }
  return [...merged.values()];
}

/** The fields Beacon saves. It replaces the settings and the event list as a whole, so both are sent complete. */
export function updateBody(destination: Destination, { name, settings, events }: SettingsChange) {
  return {
    ...(name === undefined ? {} : { name }),
    ...(settings ? { platformConfig: { ...destination.platformConfig, ...settings } } : {}),
    ...(events ? { eventRules: mergeEvents(destination.eventRules, events) } : {}),
  };
}

function checkSettings(platform: Platform, settings: Record<string, string>): void {
  for (const [key, value] of Object.entries(settings)) {
    const setting = platform.settings.find((candidate) => candidate.key === key);
    if (!setting) {
      const keys = platform.settings.map((candidate) => candidate.key).join(", ");
      throw new ToolFailure("invalid-arguments", `${platform.name} has only these settings: ${keys}. An access token or secret is entered only in the Hardal dashboard.`, { fields: ["settings"] });
    }
    if (!value && !setting.required) continue;
    if (!new RegExp(setting.pattern).test(value)) {
      throw new ToolFailure("invalid-arguments", `${setting.name} is not in the right format. ${setting.help}`, { fields: [`settings.${key}`] });
    }
  }
}

function checkEvents(platform: Platform, rules: readonly EventRule[], changes: NonNullable<SettingsChange["events"]>): void {
  if (new Set(changes.map(({ event }) => event)).size !== changes.length) {
    throw new ToolFailure("invalid-arguments", "Name each event once.", { fields: ["events"] });
  }
  if (platform.events.length && changes.some(({ platformEvent }) => platformEvent && !platform.events.includes(platformEvent))) {
    throw new ToolFailure("invalid-arguments", `${platform.name} has only these events: ${platform.events.join(", ")}.`, { fields: ["events"] });
  }
  if (mergeEvents(rules, changes).length > maxEventRules) {
    throw new ToolFailure("invalid-arguments", `A destination can have at most ${maxEventRules} event rules.`, { fields: ["events"] });
  }
}

function sameRule(a: EventRule | null, b: EventRule): boolean {
  return a?.platformEvent === b.platformEvent && a.enabled === b.enabled;
}

/** Checks an update before the user sees it, and returns what would really change. */
export function updateChanges(destination: Destination, platform: Platform, change: SettingsChange): ShownChange[] {
  const { name, settings, events } = change;
  if (platform.createdOnlyInBeacon && (settings || events)) {
    throw new ToolFailure("invalid-arguments", `Only the name of a ${platform.name} destination can be changed here. The rest is changed in the Hardal dashboard.`, { fields: ["settings", "events"] });
  }
  if (settings) checkSettings(platform, settings);
  if (events) checkEvents(platform, destination.eventRules, events);

  const body = updateBody(destination, change);
  const shown: ShownChange[] = [];
  if (name !== undefined && name !== destination.name) shown.push({ setting: "name", current: destination.name, proposed: name });
  for (const key of Object.keys(settings ?? {})) {
    const current = destination.platformConfig[key] ?? "";
    const proposed = body.platformConfig![key]!;
    if (current !== proposed) shown.push({ setting: `settings.${key}`, current, proposed });
  }
  const currentRules = new Map(destination.eventRules.map((rule) => [rule.event, rule]));
  for (const proposed of body.eventRules ?? []) {
    const current = currentRules.get(proposed.event) ?? null;
    if (!sameRule(current, proposed)) shown.push({ setting: `events.${proposed.event}`, current, proposed });
  }
  return shown;
}

/** What a pause or resume would change. Empty when nothing would. Throws when the destination can't be resumed. */
export function statusChanges(destination: Destination, action: "pause" | "resume", createdOnlyInBeacon: boolean): ShownChange[] {
  const { status, statusReason } = destination;
  if (action === "pause") {
    // One that waits for its source would start again with it. The user's pause keeps it paused.
    const canPause = status === "active" || statusReason === "source-inactive";
    return canPause ? [{ setting: "status", current: status, proposed: "paused" }] : [];
  }
  if (status === "active") return [];
  // Only the customer knows when their own server accepts events again, so Beacon lets a webhook try.
  const reason = status === "auth_broken" && !createdOnlyInBeacon ? "auth-broken" : statusReason;
  if (reason === "auth-broken" || reason === "credential-missing" || reason === "source-inactive") throw changeConflict(reason)!;
  return [{ setting: "status", current: status, proposed: "active" }];
}
