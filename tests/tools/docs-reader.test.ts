import { expect, test } from "bun:test";
import { searchPublicTopic } from "../../src/tools/docs-reader";

function mockReader(enabled: boolean) {
  const methods: string[] = [];
  const request = async (url: string, init: RequestInit) => {
    expect(url).toBe("https://docs.usehardal.com/_mcp");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    const headers = new Headers(init.headers);
    expect(headers.has("authorization") || headers.has("cookie")).toBe(false);
    const { method, id, params } = JSON.parse(String(init.body));
    methods.push(method);
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Docs", version: "1" },
    });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") return reply({ tools: [
      { name: "submit_feedback", inputSchema: { type: "object" } },
      { name: "search_documentation", annotations: { readOnlyHint: enabled },
        inputSchema: { type: "object", properties: { version: { type: "string", enum: ["Current", "Legacy"] } } } },
    ] });
    expect(method).toBe("tools/call");
    expect(params.name).toBe("search_documentation");
    expect(params.arguments).toEqual({ query: "test topic", limit: 3, version: "Current" });
    const hit = { url: "https://docs.usehardal.com/setup/web", parent_url: "https://docs.usehardal.com/setup/web", content: "Guide" };
    return reply({ content: [], structuredContent: { results: [
      { ...hit, version: "Legacy" }, { ...hit, version: "Current" },
    ] } });
  };
  return { request, methods };
}

test("discovers read-only search and requests only current public content", async () => {
  const { request, methods } = mockReader(true);
  const result = await searchPublicTopic("test topic", request);
  expect(result.map(hit => hit.version)).toEqual(["Current"]);
  expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
});

test("does not invoke a tool when read-only search is unavailable", async () => {
  const { request, methods } = mockReader(false);
  expect(await searchPublicTopic("test topic", request)).toEqual([]);
  expect(methods).not.toContain("tools/call");
});

test("limits streamed reader responses before decoding JSON", async () => {
  const { request } = mockReader(true);
  await expect(searchPublicTopic("test topic", async (url, init) => {
    const response = await request(url, init);
    if (JSON.parse(String(init.body)).method !== "tools/list") return response;
    return new Response(" ".repeat(300000) + await response.text(), { headers: response.headers });
  })).rejects.toThrow();
});

test("a cancelled tool stops the Reader handshake", async () => {
  const stop = new AbortController();
  const { request, methods } = mockReader(true);
  await expect(searchPublicTopic("test topic", async (url, init) => {
    const response = await request(url, init);
    stop.abort();
    expect(init.signal?.aborted).toBe(true);
    return response;
  }, stop.signal)).rejects.toThrow();
  expect(methods).toEqual(["initialize"]);
});
