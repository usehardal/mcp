import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { usageAnalytics, type UsageAnalytics } from "../analytics/usage-analytics";
import { DESTINATIONS_MANAGE_SCOPE } from "../oauth/constants";
import { ToolFailure, errorResult, maxErrorMessageLength } from "../tools/output/errors";
import { registerApplyDestinationChangeTool } from "../tools/apply-destination-change";
import { registerComparePeriodsTool } from "../tools/compare-periods";
import { registerGetBreakdownTool } from "../tools/get-breakdown";
import { registerGetContextTool } from "../tools/get-context";
import { registerGetDestinationsTool } from "../tools/get-destinations";
import { registerGetEventsTool } from "../tools/get-events";
import { registerGetFunnelsTool } from "../tools/get-funnels";
import { registerGetOverviewTool } from "../tools/get-overview";
import { registerGetSetupGuidanceTool } from "../tools/get-setup-guidance";
import { registerPreviewDestinationChangeTool } from "../tools/preview-destination-change";
import { registerSearchDocsTool } from "../tools/search-docs";
import { answerPolicy } from "./answer-policy";

const inputValidationMessage = /^(?:MCP error -?\d+: )?(?:Input validation error: )?Invalid arguments for tool /;

type ToolErrorFactory = { createToolError: (message: string) => CallToolResult };

function envelopeToolErrors(server: McpServer) {
  const sdk = server as unknown as ToolErrorFactory;
  const fallback = sdk.createToolError.bind(server);
  sdk.createToolError = (message) => inputValidationMessage.test(message)
    ? errorResult(new ToolFailure("invalid-arguments", message.replace(/^(?:MCP error -?\d+: )?(?:Input validation error: )?/, "").slice(0, maxErrorMessageLength)))
    : fallback(message);
}

/** `scopes` are the ones the user granted this connection; tools it cannot use are not listed. */
export function createMcpServer(analytics: UsageAnalytics = usageAnalytics, scopes: readonly string[] = []) {
  const server = new McpServer({ name: "Hardal MCP", version: "1.0.0" }, { instructions: answerPolicy });
  analytics.instrument(server);
  envelopeToolErrors(server);
  registerGetContextTool(server);
  registerGetOverviewTool(server);
  registerGetBreakdownTool(server);
  registerComparePeriodsTool(server);
  registerGetEventsTool(server);
  registerGetFunnelsTool(server);
  registerSearchDocsTool(server);
  registerGetSetupGuidanceTool(server);
  if (scopes.includes(DESTINATIONS_MANAGE_SCOPE)) {
    registerGetDestinationsTool(server);
    registerPreviewDestinationChangeTool(server);
    registerApplyDestinationChangeTool(server);
  }
  return server;
}
