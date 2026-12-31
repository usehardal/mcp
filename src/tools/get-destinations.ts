import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DESTINATIONS_MANAGE_SCOPE } from "../oauth/constants";
import { reportsApiRequest, type ReportsQuery } from "../reports/client";
import { catalogContext } from "./output/context";
import { ToolFailure } from "./output/errors";
import { envelope, guard } from "./output/result";
import { catalogOutput } from "./output/tool-outputs";
import { tenantIdInput } from "./shared";

type Platform = { platform: string; name: string; createdOnlyInBeacon: boolean };

type Destination = {
  id: string;
  platform: string;
  name: string;
  status: string;
  statusReason: string | null;
  consentedOnly: boolean;
  testMode: { endsAt: string } | null;
};

const destinationsInput = {
  tenantId: tenantIdInput,
  mode: z
    .enum(["list", "destination", "platforms"])
    .describe("list: a source's destinations (needs sourceId). destination: one destination (needs destinationId). platforms: what can be connected, with each platform's settings and events."),
  sourceId: z.uuid().optional().describe("Source whose destinations to list. Get it from get_context."),
  destinationId: z.uuid().optional().describe("Destination to read. Get it from mode list."),
};

const reasons: Record<string, string> = {
  "credential-missing": "no access token yet",
  "credential-rejected": "the platform rejected the access token",
  "paused-by-customer": "paused by the user",
  "source-inactive": "the source is not active",
};

function destinationLine(destination: Destination): string {
  const { id, name, platform, status, statusReason, consentedOnly, testMode } = destination;
  const reason = statusReason ? ` (${reasons[statusReason] ?? statusReason})` : "";
  const consent = consentedOnly ? "consented events only" : "events with and without consent";
  const test = testMode ? `, test mode until ${testMode.endsAt}: every event carries the platform's test code` : "";
  return `- ${name} [${platform}]: ${status}${reason}, ${consent}${test}. destinationId: ${id}`;
}

function platformLine({ platform, name, createdOnlyInBeacon }: Platform): string {
  return `- ${name} [${platform}]${createdOnlyInBeacon ? ": can be created only in the Hardal dashboard" : ""}`;
}

export function registerGetDestinationsTool(server: McpServer) {
  server.registerTool(
    "get_destinations",
    {
      title: "Read Hardal destinations",
      description:
        "See where a source sends its events (advertising platforms and webhooks): each destination's status, settings and event rules, and which platforms can be connected. Use the platforms this tool returns, not platform names you know. Read-only: it cannot create, change, pause or delete a destination, and it never returns access tokens. Never ask the user for a platform access token or secret.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: destinationsInput,
      outputSchema: catalogOutput,
    },
    guard<typeof destinationsInput>("get_destinations", async ({ tenantId, mode, sourceId, destinationId }, extra) => {
      const read = async <T>(path: string, query: ReportsQuery) => {
        const { data } = await reportsApiRequest<T>(extra.authInfo, { path, query, scope: DESTINATIONS_MANAGE_SCOPE });
        return data;
      };

      if (mode === "platforms") {
        const { platforms } = await read<{ platforms: Platform[] }>("/destinations/platforms", { tenantId });
        const text = `Platforms that can be connected (${platforms.length}):\n${platforms.map(platformLine).join("\n")}`;
        return envelope(text, catalogContext(), { platforms });
      }

      if (mode === "destination") {
        if (!destinationId) {
          throw new ToolFailure("invalid-arguments", "Provide destinationId for mode destination.", { fields: ["destinationId"] });
        }
        const destination = await read<Destination>(`/destinations/${destinationId}`, { tenantId });
        return envelope(destinationLine(destination), catalogContext(), { destination });
      }

      if (!sourceId) {
        throw new ToolFailure("invalid-arguments", "Provide sourceId for mode list. Get it from get_context.", { fields: ["sourceId"] });
      }
      const { destinations } = await read<{ destinations: Destination[] }>("/destinations", { tenantId, sourceId });
      const text = destinations.length
        ? `Destinations of this source (${destinations.length}):\n${destinations.map(destinationLine).join("\n")}`
        : "This source has no destinations yet.";
      return envelope(text, catalogContext(), { destinations });
    }),
  );
}
