import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { config } from "../config";
import { REPORTS_READ_SCOPE, type DESTINATIONS_MANAGE_SCOPE, type ReportsApiScope } from "../oauth/constants";
import { exchangeReportsApiToken } from "../oauth/exchange-cache";
import { changeConflict } from "../tools/destination-change";
import { ToolFailure, type ToolErrorCode } from "../tools/output/errors";
import { reserveReportRequests, reserveTenantReportRequests } from "./rate-limit";
import { awaitWithDeadline, deadlineFailure, toolCallContext } from "./tool-call";

export type ReportsApiResult<T> = {
  data: T;
  meta?: Record<string, unknown>;
};

type ReportsApiEnvelope<T> = {
  success: boolean;
  data?: T;
  meta?: Record<string, unknown>;
  error?: { code?: string };
};

export type ReportsQuery = Record<string, string | number | boolean | readonly string[] | undefined>;

type ReadOnlyPost = {
  method: "POST";
  path: "/reports/pages/time-series" | "/reports/commerce/items/details" | "/funnels/preview";
  body: object;
};

/**
 * The only requests that change data. `destinationId` in the path must be a validated UUID. With the
 * same `idempotencyKey`, Beacon answers with the destination it already created.
 */
type DestinationChange = {
  method: "PATCH" | "POST";
  path: "/destinations" | `/destinations/${string}`;
  idempotencyKey?: string;
  body: object;
  scope: typeof DESTINATIONS_MANAGE_SCOPE;
};

/** `scope` is the only permission the exchanged token carries. Defaults to reading reports. */
export type ReportRequest =
  | { path: string; query?: ReportsQuery; method?: "GET"; scope?: ReportsApiScope }
  | (ReadOnlyPost & { query?: ReportsQuery; scope?: undefined })
  | (DestinationChange & { query: ReportsQuery });

const deniedExchange = /invalid_grant|invalid_token|unauthorized_client|invalid_scope|invalid_target|access_denied/;

/** After one of these, Beacon may still have saved the change. */
const unconfirmedCodes: ReadonlySet<ToolErrorCode> = new Set([
  "deadline-exceeded", "upstream-unavailable", "response-too-large", "upstream-contract-mismatch",
]);

function buildUrl(path: string, query?: ReportsQuery) {
  const url = new URL(`${config.oauth.reportsApiResource}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (typeof value === "object") {
        for (const entry of value) url.searchParams.append(key, entry);
      } else if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url;
}

function authorizeReportRequests(authInfo: AuthInfo | undefined, requestCount: number): string {
  const userId = authInfo?.extra?.userId;
  if (!authInfo?.token || typeof userId !== "string" || !userId) {
    throw new ToolFailure("access-denied", "Missing authenticated Hardal user.");
  }

  reserveReportRequests(userId, requestCount);
  const tenantId = toolCallContext()?.tenantId;
  if (tenantId) reserveTenantReportRequests(tenantId, requestCount);
  return authInfo.token;
}

function exchangeFailure(error: unknown): ToolFailure {
  if (error instanceof ToolFailure) return error;
  const message = error instanceof Error ? error.message : "";
  return deniedExchange.test(message)
    ? new ToolFailure("access-denied", "The Hardal sign-in no longer authorizes report requests. Sign in again.")
    : new ToolFailure("upstream-unavailable", "Hardal could not authorize the report request. Try again shortly.");
}

function retryAfterSeconds(response: Response): number | undefined {
  const value = Number(response.headers.get("retry-after"));
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function upstreamFailure(response: Response, code: unknown): ToolFailure {
  const reason = typeof code === "string" && /^[a-z0-9-]{1,64}$/.test(code) ? ` (${code})` : "";
  if (response.ok) return new ToolFailure("upstream-contract-mismatch", `Beacon returned an unexpected report envelope${reason}.`);
  if (typeof code === "string" && code.endsWith("currency-unavailable")) {
    return new ToolFailure("currency-unavailable", "This selection needs a reporting currency the tenant does not have. Sort or group by a non-monetary field.");
  }
  if (code === "feature-not-enabled") {
    return new ToolFailure("feature-unavailable", "This feature is not switched on for the tenant's organization (feature-not-enabled). The user can ask Hardal to switch it on.");
  }
  if (code === "role-not-allowed") {
    return new ToolFailure("access-denied", "This needs the admin role in the tenant's organization (role-not-allowed).");
  }
  if (response.status === 401 || response.status === 403) {
    return new ToolFailure("access-denied", `Beacon declined the report request${reason}.`);
  }
  if (code === "destination-not-found") {
    return new ToolFailure("resource-not-found", "This tenant has no such destination (destination-not-found). List the source's destinations first.");
  }
  const conflict = response.status === 409 ? changeConflict(code) : undefined;
  if (conflict) return conflict;
  if (response.status === 404) return new ToolFailure("resource-not-found", `Beacon has no such report or funnel${reason}.`);
  if (response.status === 429) {
    return new ToolFailure("quota-exceeded", `Beacon rate limited the report request${reason}.`, {
      retryAfterSeconds: retryAfterSeconds(response),
    });
  }
  if (response.status >= 500) return new ToolFailure("upstream-unavailable", `Beacon answered HTTP ${response.status}${reason}.`);
  return new ToolFailure("invalid-arguments", `Beacon rejected the report request${reason}.`);
}

function bodyTooLarge(): ToolFailure {
  return new ToolFailure("response-too-large", "The report response is too large. Narrow the date range or reduce the number of rows.");
}

function unreachable(signal: AbortSignal | undefined): ToolFailure {
  return signal?.aborted
    ? deadlineFailure()
    : new ToolFailure("upstream-unavailable", "Beacon is unreachable. Try again shortly.");
}

async function readEnvelope<T>(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<ReportsApiEnvelope<T> | null> {
  const limit = config.reports.upstreamBodyLimitBytes;
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > limit) throw bodyTooLarge();
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      throw unreachable(signal);
    });
    if (done || !value) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw bodyTooLarge();
    }
    chunks.push(value);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString()) as ReportsApiEnvelope<T>;
  } catch {
    return null;
  }
}

function changeFailure(error: unknown, status: number | undefined): unknown {
  // Beacon also checks the connection after it saved, so a 401 doesn't tell whether it did.
  return status === 401 || (error instanceof ToolFailure && unconfirmedCodes.has(error.code))
    ? new ToolFailure("change-unconfirmed", "Hardal did not confirm the change, so it may or may not be saved. Do not send it again. Read the destination with get_destinations and tell the user what it shows.")
    : error;
}

async function readAnswer<T>(url: URL, init: RequestInit, changesData: boolean): Promise<ReportsApiResult<T>> {
  const signal = toolCallContext()?.signal;
  let status: number | undefined;
  try {
    const response = await fetch(url, init).catch(() => {
      throw unreachable(signal);
    });
    status = response.status;

    const body = await readEnvelope<T>(response, signal);
    if (!response.ok || body?.success !== true || body.data === undefined) {
      throw upstreamFailure(response, body?.error?.code);
    }

    return { data: body.data, meta: body.meta };
  } catch (error) {
    throw changesData ? changeFailure(error, status) : error;
  }
}

async function fetchReport<T>(
  subjectToken: string,
  request: ReportRequest,
): Promise<ReportsApiResult<T>> {
  const delegated = await awaitWithDeadline(exchangeReportsApiToken(subjectToken, request.scope ?? REPORTS_READ_SCOPE)).catch((error: unknown) => {
    throw exchangeFailure(error);
  });
  const context = toolCallContext();
  if (context) context.upstreamRequests += 1;
  const headers = new Headers({ Authorization: `Bearer ${delegated.accessToken}` });
  const init: RequestInit = { headers, signal: context?.signal };
  if (request.method === "POST" || request.method === "PATCH") {
    headers.set("Content-Type", "application/json");
    init.method = request.method;
    init.body = JSON.stringify(request.body);
    if (request.scope && request.idempotencyKey) headers.set("Idempotency-Key", request.idempotencyKey);
  }
  const changesData = request.method !== undefined && request.method !== "GET" && request.scope !== undefined;
  return readAnswer<T>(buildUrl(request.path, request.query), init, changesData);
}

export async function reportsApiRequest<T>(
  authInfo: AuthInfo | undefined,
  path: string | ReportRequest,
  query?: ReportsQuery,
): Promise<ReportsApiResult<T>> {
  const subjectToken = authorizeReportRequests(authInfo, 1);
  return fetchReport<T>(subjectToken, typeof path === "string" ? { path, query } : path);
}

export async function reportsApiRequests<T>(
  authInfo: AuthInfo | undefined,
  requests: readonly ReportRequest[],
): Promise<ReportsApiResult<T>[]> {
  const subjectToken = authorizeReportRequests(authInfo, requests.length);
  return Promise.all(requests.map((request) => fetchReport<T>(subjectToken, request)));
}
