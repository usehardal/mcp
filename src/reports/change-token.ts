import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";
import { config } from "../config";
import { destinationChange, type DestinationChange } from "../tools/destination-change";
import { ToolFailure } from "../tools/output/errors";
import { seal, unseal } from "./sealing";

export const tokenLifetimeMs = 10 * 60_000;

export const changeTokenInput = z.string().min(16).max(72_000).regex(/^[A-Za-z0-9_-]+$/);

const tokenPayload = z.strictObject({ expiresAt: z.number().int(), change: destinationChange });

function sealingKey(): Buffer {
  const value = config.reports.selectionKey;
  if (!value) throw new ToolFailure("feature-unavailable", "Changing destinations is not configured on this server.");
  return Buffer.from(value, "base64url");
}

export function previewExpired(): ToolFailure {
  return new ToolFailure("change-expired", "This preview is no longer valid. Nothing was changed. Make a new preview and show it to the user again.");
}

/** The token opens only for the user, app and tenant it was made for. */
function purpose(authInfo: AuthInfo | undefined, tenantId: string): string {
  const userId = authInfo?.extra?.userId;
  if (!authInfo || typeof userId !== "string" || !userId) {
    throw new ToolFailure("access-denied", "Missing authenticated Hardal user.");
  }
  return JSON.stringify(["hardal-mcp:destination-change:v1", userId, authInfo.clientId, tenantId]);
}

export function sealChange(authInfo: AuthInfo | undefined, tenantId: string, change: DestinationChange) {
  const expiresAt = Date.now() + tokenLifetimeMs;
  return {
    changeToken: changeTokenInput.parse(seal(sealingKey(), purpose(authInfo, tenantId), { expiresAt, change })),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export function openChange(authInfo: AuthInfo | undefined, tenantId: string, changeToken: string): DestinationChange {
  const key = sealingKey();
  const tokenPurpose = purpose(authInfo, tenantId);
  try {
    const { expiresAt, change } = tokenPayload.parse(unseal(key, tokenPurpose, changeToken));
    if (expiresAt > Date.now()) return change;
  } catch {
    // An altered token and one made for someone else get the same answer as an expired one.
  }
  throw previewExpired();
}
