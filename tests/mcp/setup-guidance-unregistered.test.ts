import { expect, it, spyOn } from "bun:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createMcpServer } from "../../src/mcp/server";

it("omits setup guidance from tools/list and rejects calls without outbound reads", async () => {
  const authInfo: AuthInfo = {
    token: "fixture-bearer", clientId: "fixture-client", expiresAt: Date.now() / 1000 + 60,
    scopes: ["reports:read"], extra: { userId: "fixture-user" },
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
    expect(names).not.toContain("get_setup_guidance");
    expect(names).toEqual(expect.arrayContaining([
      "get_context", "get_overview", "get_breakdown", "compare_periods", "get_events", "get_funnels",
    ]));
    expect(await client.callTool({ name: "get_setup_guidance", arguments: { workflow: "web" } })).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/get_setup_guidance.*not found/i) }],
    });
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    await client.close();
    await server.close();
  }
});

it("keeps the guidance handler outside the runtime source graph", async () => {
  const root = new URL("../../src/", import.meta.url);
  const handler = "tools/get-setup-guidance.ts";
  const importers = [];
  for (const path of new Bun.Glob("**/*").scanSync({ cwd: fileURLToPath(root), dot: true })) {
    if (path === handler) continue;
    const source = await Bun.file(new URL(path, root)).text();
    if (/["'`](?:[^"'`]*\/)?get-setup-guidance(?:\.[cm]?[jt]sx?)?["'`]/.test(source)) importers.push(path);
  }
  expect(importers).toEqual([]);
});
