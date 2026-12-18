import { describe, expect, it } from "bun:test";
import { createWellKnownRoutes } from "../../src/modules/well-known/routes";

const metadataPath = "/.well-known/oauth-protected-resource";
const issuer = "https://api.test";

function metadataFor(resource: string) {
  return {
    resource,
    authorization_servers: [issuer],
    scopes_supported: ["reports:read"],
    bearer_methods_supported: ["header"],
  };
}

function get(resource: string, path: string) {
  return createWellKnownRoutes({ resource, issuer, metadataPath }).handle(
    new Request(`http://localhost${path}`),
  );
}

describe("protected-resource metadata", () => {
  it("is served at the root well-known path used by the 401 challenge", async () => {
    const response = await get("https://mcp.test", metadataPath);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(metadataFor("https://mcp.test"));
  });

  it("serves no path-aware well-known URL for a root resource", async () => {
    const response = await get("https://mcp.test", `${metadataPath}/mcp`);
    expect(response.status).toBe(404);
  });

  it("is also served at the path-aware well-known URL of a resource that has a path", async () => {
    const response = await get("https://mcp.test/mcp", `${metadataPath}/mcp`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(metadataFor("https://mcp.test/mcp"));
  });

  it("does not answer for a path that is not the resource", async () => {
    const response = await get("https://mcp.test/mcp", `${metadataPath}/other`);
    expect(response.status).toBe(404);
  });
});

describe("OpenAI apps domain challenge", () => {
  const challengePath = "/.well-known/openai-apps-challenge";

  it("returns the configured token as plain text", async () => {
    const response = await createWellKnownRoutes({
      resource: "https://mcp.test",
      issuer,
      metadataPath,
      openaiAppsChallengeToken: "challenge-token",
    }).handle(new Request(`http://localhost${challengePath}`));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/plain");
    expect(await response.text()).toBe("challenge-token");
  });

  it("is not served when no token is configured", async () => {
    const response = await get("https://mcp.test", challengePath);
    expect(response.status).toBe(404);
  });
});

describe("Meta Muse domain challenge", () => {
  const token = "muse-token";

  it("returns muse-challenge=<token> as plain text at the token's path", async () => {
    const response = await createWellKnownRoutes({
      resource: "https://mcp.test",
      issuer,
      metadataPath,
      museChallengeToken: token,
    }).handle(new Request(`http://localhost/.well-known/muse-challenge/${token}`));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/plain");
    expect(await response.text()).toBe(`muse-challenge=${token}`);
  });

  it("does not answer for another token", async () => {
    const response = await createWellKnownRoutes({
      resource: "https://mcp.test",
      issuer,
      metadataPath,
      museChallengeToken: token,
    }).handle(new Request("http://localhost/.well-known/muse-challenge/other"));
    expect(response.status).toBe(404);
  });

  it("is not served when no token is configured", async () => {
    const response = await get("https://mcp.test", `/.well-known/muse-challenge/${token}`);
    expect(response.status).toBe(404);
  });
});
