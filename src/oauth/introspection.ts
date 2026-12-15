import { createHash } from "node:crypto";
import { config } from "../config";
import { CLIENT_ASSERTION_TYPE_JWT_BEARER } from "./constants";
import { discoverAuthorizationServer } from "./discovery";
import { createServiceAssertion } from "./service-assertion";

export type IntrospectionResult =
  | { active: false }
  | {
      active: true;
      userId: string;
      clientId: string | null;
      scopes: string[];
      tenantIds: string[];
      tenantOrganizations: Record<string, string>;
      isInternal: boolean;
      clientName: string | null;
      resource: string | null;
      expiresAt: number | null;
    };

type IntrospectionResponse = {
  active: boolean;
  scope?: string;
  sub?: string;
  client_id?: string | null;
  aud?: string | null;
  exp?: number | null;
  tenant_ids?: string[];
  tenant_organizations?: Record<string, string>;
  is_internal?: boolean;
  client_name?: string | null;
};

const inFlight = new Map<string, Promise<IntrospectionResult>>();
let admitted = 0;

export async function introspectToken(token: string): Promise<IntrospectionResult> {
  const key = createHash("sha256").update(token).digest("base64");
  const pending = inFlight.get(key);
  if (pending) return pending;

  if (admitted >= config.oauth.preAuthMaxInFlight) {
    throw new Error("pre-auth introspection capacity reached");
  }
  admitted += 1;

  const request = introspectUncached(token).finally(() => {
    inFlight.delete(key);
    admitted -= 1;
  });
  inFlight.set(key, request);
  return request;
}

async function introspectUncached(token: string): Promise<IntrospectionResult> {
  const metadata = await discoverAuthorizationServer();
  const assertion = await createServiceAssertion(metadata.introspection_endpoint);

  const response = await fetch(metadata.introspection_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(config.oauth.authTimeoutMs),
    body: new URLSearchParams({
      token,
      client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
      client_assertion: assertion,
    }),
  });

  if (!response.ok) {
    throw new Error(`introspection failed (HTTP ${response.status})`);
  }

  const body = (await response.json()) as IntrospectionResponse;
  if (!body.active || !body.sub) {
    return { active: false };
  }

  return {
    active: true,
    userId: body.sub,
    clientId: body.client_id ?? null,
    scopes: body.scope ? body.scope.split(" ").filter((scope) => scope.length > 0) : [],
    tenantIds: body.tenant_ids ?? [],
    tenantOrganizations: body.tenant_organizations ?? {},
    isInternal: body.is_internal === true,
    clientName: body.client_name ?? null,
    resource: body.aud ?? null,
    expiresAt: body.exp ?? null,
  };
}
