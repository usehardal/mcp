import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { instrument, type MCPAnalyticsOptions } from "@posthog/mcp";
import { PostHog } from "posthog-node";
import { logger } from "../common/logger";
import { config } from "../config";
import { toolErrorCodes } from "../tools/output/errors";
import { aiClientFromName } from "./ai-client";
import { requestShape } from "./request-shape";
import { classifyResult } from "./result-status";

export type UsageAnalytics = {
  instrument(server: McpServer): void;
  shutdown(): Promise<void>;
};

type UsageAnalyticsOptions = {
  enabled: boolean;
  projectToken: string | undefined;
  host: string;
};

type Caller = {
  userId: string;
  tenantIds: string[];
  tenantOrganizations: Record<string, string>;
  isInternal: boolean;
  clientName: string | null;
  productAnalyticsConsent: boolean;
};

const codedErrorMessage = /^([a-z]+(?:-[a-z]+)*): /;

const createPostHogClient = (projectToken: string, host: string) =>
  new PostHog(projectToken, { host, enableExceptionAutocapture: false });

/** The signed-in caller, from the auth info the MCP route builds from Beacon's introspection. */
function caller(extra: unknown): Caller | undefined {
  const auth = (extra as { authInfo?: AuthInfo } | undefined)?.authInfo?.extra;
  if (typeof auth?.userId !== "string") return undefined;
  return {
    userId: auth.userId,
    tenantIds: Array.isArray(auth.tenantIds) ? auth.tenantIds : [],
    tenantOrganizations: (auth.tenantOrganizations ?? {}) as Record<string, string>,
    isInternal: auth.isInternal === true,
    clientName: typeof auth.clientName === "string" ? auth.clientName : null,
    productAnalyticsConsent: auth.productAnalyticsConsent === true,
  };
}

function requestGroups(who: Caller, tenantId: unknown): Record<string, string> {
  if (tenantId !== undefined) {
    if (typeof tenantId !== "string" || !who.tenantIds.includes(tenantId)) return {};
    const organization = who.tenantOrganizations[tenantId];
    return { tenant: tenantId, ...(organization ? { organization } : {}) };
  }

  const tenants = new Set(who.tenantIds);
  const organizations = new Set(who.tenantIds.map((id) => who.tenantOrganizations[id]));
  const [organization] = organizations;
  if (organizations.size !== 1 || !organization) return {};

  const [tenant] = tenants;
  return { organization, ...(tenants.size === 1 && tenant ? { tenant } : {}) };
}

/** Our tool error code from a failed call's message, never the message itself. */
function errorType(message: string) {
  const code = codedErrorMessage.exec(message)?.[1];
  return code && (toolErrorCodes as readonly string[]).includes(code) ? code : "unknown";
}

const instrumentOptions: MCPAnalyticsOptions = {
  context: false,
  captureModel: false,
  enableConversationId: false,
  enableExceptionAutocapture: false,
  identify: async (request, extra) => {
    const who = caller(extra);
    if (!who) return null;
    // An empty object clears the SDK's cached groups for this session.
    return { distinctId: who.userId, groups: requestGroups(who, request.params?.arguments?.tenantId) };
  },
  eventProperties: (_request, extra) => {
    const who = caller(extra);
    return {
      app: "hardal-mcp",
      environment: config.nodeEnv,
      ai_client: aiClientFromName(who?.clientName ?? null),
      is_internal: who?.isInternal ?? false,
      product_analytics_consent: who?.productAnalyticsConsent === true,
    };
  },
  beforeSend: (event) => {
    const properties = event.properties;
    // Carry the request's consent to this hook, which only receives the event.
    const consent = properties.product_analytics_consent === true;
    delete properties.product_analytics_consent;
    if (!consent) return null;
    const groups = properties.$groups as Record<string, string> | undefined;
    if (groups?.organization) properties.organization_id = groups.organization;
    if (groups?.tenant) properties.tenant_id = groups.tenant;
    if (event.event === "$mcp_tool_call") {
      delete properties.mcp_returned_rows;
      try {
        Object.assign(properties, classifyResult(properties));
      } catch {
        properties.mcp_result_status = "unknown";
      }
      try {
        Object.assign(properties, requestShape(properties.$mcp_tool_name, properties.$mcp_parameters));
      } catch {
        // An unreadable SDK capture should not drop the event.
      }
    }
    delete properties.$mcp_parameters;
    delete properties.$mcp_response;
    delete properties.$mcp_intent;
    delete properties.$mcp_intent_source;
    delete properties.$mcp_conversation_id;
    if (typeof properties.$mcp_error_message === "string") {
      properties.$mcp_error_type = errorType(properties.$mcp_error_message);
    }
    delete properties.$mcp_error_message;
    return event;
  },
};

/**
 * Tool-call usage analytics in PostHog includes allowlisted request categories,
 * duration, result status and row count, error code, user, tenant and AI client.
 * Raw arguments, report data and error text are never sent.
 * Off unless enabled with a project token; analytics never fails a request.
 */
export function createUsageAnalytics(
  options: UsageAnalyticsOptions,
  createClient = createPostHogClient,
): UsageAnalytics {
  if (!options.enabled || !options.projectToken) {
    return { instrument: () => {}, shutdown: async () => {} };
  }
  const posthog = createClient(options.projectToken, options.host);
  return {
    instrument(server) {
      try {
        instrument(server, posthog, instrumentOptions);
      } catch (error) {
        logger.warn("Usage analytics unavailable", { message: error instanceof Error ? error.message : String(error) });
      }
    },
    async shutdown() {
      try {
        await posthog.shutdown();
      } catch {
        // Analytics is best effort.
      }
    },
  };
}

export const usageAnalytics = createUsageAnalytics(config.analytics);
