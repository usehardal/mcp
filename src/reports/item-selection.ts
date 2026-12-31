import { createHash } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";
import { config } from "../config";
import { commerceFilterFields, commerceGroupFields } from "../tools/report-filters";
import type { ReportsQuery } from "./client";
import { seal, unseal } from "./sealing";

const selectionLifetimeMs = 15 * 60_000;
const purpose = "hardal-mcp:commerce-selection:v1";
const reportSettingsVersion = z.string().regex(/^[a-f0-9]{64}$/);

export const itemSelectionId = z.string().min(16).max(72_000).regex(/^[A-Za-z0-9_-]+$/);

const selectedItem = z.strictObject({
  key: z.string().min(1).max(8192),
  groupBy: commerceGroupFields.optional(),
  filterField: commerceFilterFields.optional(),
  filterValue: z.string().optional(),
  settingsVersion: reportSettingsVersion,
});
type SelectedItem = z.infer<typeof selectedItem>;

const selectionPayload = z.strictObject({
  scope: z.string(),
  expiresAt: z.number().int(),
  item: selectedItem,
});

function selectionKey() {
  const value = config.reports.selectionKey;
  if (!value) throw new Error("feature-unavailable: Commerce drill-down requires a configured report selection key.");
  return Buffer.from(value, "base64url");
}

export function requireReportSettingsVersion(meta: Record<string, unknown> | undefined): string {
  const parsed = reportSettingsVersion.safeParse(meta?.reportSettingsVersion);
  if (!parsed.success) {
    throw new Error("feature-unavailable: Beacon did not provide a Commerce report settings version.");
  }
  return parsed.data;
}

function selectionScope(authInfo: AuthInfo | undefined, query: ReportsQuery): string {
  const userId = authInfo?.extra?.userId;
  const tenantIds = authInfo?.extra?.tenantIds;
  if (!authInfo?.token || typeof userId !== "string" || !Array.isArray(tenantIds) || !tenantIds.includes(query.tenantId)) {
    throw new Error("access-denied: The selected tenant is unavailable.");
  }
  return createHash("sha256").update(JSON.stringify([
    userId, authInfo.clientId, authInfo.token, query.tenantId, query.sourceId ?? null,
    query.startDate, query.endDate, query.timezone,
  ])).digest("base64url");
}

export function sealItemSelection(authInfo: AuthInfo | undefined, query: ReportsQuery, item: SelectedItem): string {
  const scope = selectionScope(authInfo, query);
  return itemSelectionId.parse(seal(selectionKey(), purpose, { scope, expiresAt: Date.now() + selectionLifetimeMs, item }));
}

export function openItemSelection(authInfo: AuthInfo | undefined, query: ReportsQuery, selectionId: string): SelectedItem {
  const scope = selectionScope(authInfo, query);
  const key = selectionKey();
  try {
    const payload = selectionPayload.parse(unseal(key, purpose, selectionId));
    if (payload.scope !== scope || payload.expiresAt <= Date.now()) throw new Error();
    return payload.item;
  } catch {
    throw new Error("selection-expired: Select the Commerce item again with the same authorized report filters.");
  }
}
