import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { config } from "../../src/config";
import { resetDiscoveryCache } from "../../src/oauth/discovery";
import { mcpRoutes } from "../../src/modules/mcp/routes";

const DISCOVERY_URL = `${config.oauth.beaconApiUrl}/.well-known/oauth-authorization-server`;
const INTROSPECTION_URL = `${config.oauth.beaconApiUrl}/oauth/introspect`;

let discoveryCalls = 0;
let introspectionCalls = 0;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

function postWithToken(token: string): Promise<Response> {
  return mcpRoutes.handle(
    new Request("http://localhost/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "preauth-bounds", version: "0" },
        },
      }),
    }),
  );
}

describe("POST / pre-auth bounds", () => {
  beforeEach(() => {
    resetDiscoveryCache();
    discoveryCalls = 0;
    introspectionCalls = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === DISCOVERY_URL) {
        discoveryCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return Response.json({
          issuer: config.oauth.beaconApiUrl,
          token_endpoint: `${config.oauth.beaconApiUrl}/oauth/token`,
          introspection_endpoint: INTROSPECTION_URL,
          authorization_endpoint: `${config.oauth.beaconApiUrl}/oauth/authorize`,
          registration_endpoint: `${config.oauth.beaconApiUrl}/oauth/register`,
          revocation_endpoint: `${config.oauth.beaconApiUrl}/oauth/revoke`,
          scopes_supported: ["reports:read"],
        });
      }
      if (url === INTROSPECTION_URL) {
        introspectionCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return Response.json({ active: false });
      }
      throw new Error(`unexpected outbound fetch: ${url}`);
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    resetDiscoveryCache();
  });

  it("bounds outbound discovery and introspection under unique-token burst and fails excess fast with 503", async () => {
    const statuses = await Promise.all(
      Array.from({ length: 40 }, (_, i) => postWithToken(`fake-bearer-token-${i}`).then((r) => r.status)),
    );

    expect(discoveryCalls).toBe(1);
    expect(introspectionCalls).toBeLessThanOrEqual(10);
    expect(introspectionCalls).toBe(8);
    expect(statuses.filter((s) => s === 503)).toHaveLength(40 - introspectionCalls);
    expect(statuses.filter((s) => s === 401)).toHaveLength(introspectionCalls);
    expect(statuses.every((s) => s === 401 || s === 503)).toBe(true);
  });

  it("coalesces one discovery and one introspection for concurrent requests with the same token", async () => {
    const statuses = await Promise.all(
      Array.from({ length: 40 }, () => postWithToken("same-fake-bearer-token").then((r) => r.status)),
    );

    expect(discoveryCalls).toBe(1);
    expect(introspectionCalls).toBe(1);
    expect(statuses).toEqual(Array.from({ length: 40 }, () => 401));
  });
});
