import { config } from "../config";

export type AuthorizationServerMetadata = {
  issuer: string;
  token_endpoint: string;
  introspection_endpoint: string;
  authorization_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint: string;
  scopes_supported: string[];
};

const DISCOVERY_PATH = "/.well-known/oauth-authorization-server";

let cached: AuthorizationServerMetadata | undefined;
let pending: Promise<AuthorizationServerMetadata> | undefined;

export async function discoverAuthorizationServer(): Promise<AuthorizationServerMetadata> {
  if (cached) return cached;
  if (pending) return pending;

  const url = `${config.oauth.beaconApiUrl}${DISCOVERY_PATH}`;
  const request = (async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(config.oauth.authTimeoutMs) });
    if (!response.ok) {
      throw new Error(`authorization server discovery failed (HTTP ${response.status})`);
    }

    const metadata = (await response.json()) as Partial<AuthorizationServerMetadata>;
    if (!metadata.token_endpoint || !metadata.introspection_endpoint || !metadata.issuer) {
      throw new Error("authorization server metadata is missing required endpoints");
    }

    cached = metadata as AuthorizationServerMetadata;
    return cached;
  })().finally(() => {
    if (pending === request) pending = undefined;
  });
  pending = request;
  return request;
}

export function resetDiscoveryCache() {
  cached = undefined;
  pending = undefined;
}
