import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

// Bound JSON, error and streaming responses before the SDK parses them, as for public pages.
const maxReaderBytes = 256 * 1024;
const endpoint = "https://docs.usehardal.com/_mcp";
const result = z.object({
  results: z.array(z.object({
    version: z.string(),
    url: z.string(),
    parent_url: z.string(),
    content: z.string(),
  })),
});

// Allow eight seconds for discovery and one search within the 20 s overall tool budget.
// The caller must supply only a public documentation topic, never tenant or conversation data.
export async function searchPublicTopic(
  topic: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  deadline?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(8000);
  const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
  signal.throwIfAborted();
  const client = new Client({ name: "hardal-docs-reader", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: async (url, init) => {
      if (String(url) !== endpoint || init?.method !== "POST") throw new Error("Unexpected docs request");
      signal.throwIfAborted();
      const headers = new Headers(init.headers);
      headers.delete("authorization");
      headers.delete("cookie");
      const response = await request(endpoint, { ...init, headers, credentials: "omit", redirect: "error", signal });
      if (!response.body) return response;
      let bytes = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > maxReaderBytes) throw new Error("Documentation response too large");
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: response.status, headers: response.headers });
    },
  });
  try {
    await client.connect(transport, { signal });
    const { tools } = await client.listTools({}, { signal });
    const search = tools.find(tool => tool.name === "search_documentation" && tool.annotations?.readOnlyHint);
    const version = z.object({ enum: z.array(z.string()) }).safeParse(search?.inputSchema.properties?.version);
    if (!search || !version.success || !version.data.enum.includes("Current")) return [];
    const response = await client.callTool({
      name: search.name, arguments: { query: topic, version: "Current", limit: 3 },
    }, undefined, { signal });
    if (response.isError) return [];
    const parsed = result.safeParse(response.structuredContent);
    return parsed.success ? parsed.data.results.filter(hit => hit.version === "Current") : [];
  } finally {
    await client.close();
  }
}
