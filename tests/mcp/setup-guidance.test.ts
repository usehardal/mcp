import { expect, it, spyOn } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createMcpServer } from "../../src/mcp/server";

it("lists read-only setup guidance and denies ungranted calls without outbound reads", async () => {
  const authInfo: AuthInfo = {
    token: "fixture-bearer", clientId: "fixture-client", expiresAt: Date.now() / 1000 + 60,
    scopes: [], extra: { userId: "fixture-user" },
  };
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo });
  const client = new Client({ name: "hardal-mcp-test", version: "0.0.0" });
  const request = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    expect(tools.find(tool => tool.name === "get_setup_guidance")).toMatchObject({
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      inputSchema: { type: "object", properties: { workflow: { type: "string" } }, additionalProperties: false },
    });
    expect(names).toEqual(expect.arrayContaining([
      "get_context", "get_overview", "get_breakdown", "compare_periods", "get_events", "get_funnels",
    ]));
    expect(await client.callTool({ name: "get_setup_guidance", arguments: { workflow: "web" } })).toMatchObject({
      structuredContent: { data: {} },
      content: expect.arrayContaining([{ type: "text", text: "No setup guidance is available for this request." }]),
    });
    authInfo.scopes = ["reports:read"];
    for (const args of [{ workflow: "../web" }, { workflow: "web", url: "https://example.invalid" }]) {
      expect(await client.callTool({ name: "get_setup_guidance", arguments: args })).toMatchObject({ isError: true });
    }
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    await client.close();
    await server.close();
  }
});

it("reads only the official release for authorized discovery and fails closed on outage", async () => {
  const authInfo = {
    token: "fixture-bearer", clientId: "fixture-client", expiresAt: Date.now() / 1000 + 60,
    scopes: ["reports:read"], extra: { userId: "fixture-user" },
  };
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo });
  const client = new Client({ name: "hardal-mcp-test", version: "0.0.0" });
  const request = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: "get_setup_guidance", arguments: {} });
    expect(result.structuredContent).toEqual(expect.objectContaining({ data: {} }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("https://api.github.com/repos/usehardal/hardal-skills/releases/latest", {
      credentials: "omit", redirect: "error", signal: expect.any(AbortSignal),
    });
  } finally {
    request.mockRestore();
    await client.close();
    await server.close();
  }
});
