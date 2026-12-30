import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { config } from "../../src/config";
import { classifyResult } from "../../src/analytics/result-status";
import { resetDiscoveryCache } from "../../src/oauth/discovery";
import { resetExchangeCache } from "../../src/oauth/exchange-cache";
import { SCHEMA_VERSION } from "../../src/tools/output/errors";
// Saved from a local Beacon, with the event lists shortened.
import beacon from "../tools/destinations-fixture.json";
import { authorizationServerMetadata, sourceId, tenantId } from "./v1-fixtures";

let caller = { userId: "changes-user", clientId: "client-1", scopes: ["reports:read", "destinations:manage"] };
const otherTenantId = sourceId;
const shopSourceId = "dddddddd-0000-4000-8000-000000000001";
mock.module("../../src/oauth/introspection", () => ({
  introspectToken: async () => ({
    active: true, ...caller, tenantIds: [tenantId, otherTenantId], resource: config.oauth.mcpResource, expiresAt: null,
  }),
}));
const { mcpRoutes } = await import("../../src/modules/mcp/routes");

type Stored = Omit<(typeof beacon.destinations)[number], "statusReason" | "testMode" | "platformConfig"> & {
  statusReason: string | null; testMode: { endsAt: string } | null; platformConfig: Record<string, string>;
};
const active: Stored = { ...beacon.destinations[0]!, status: "active", statusReason: null, configVersion: 4 };
const destinationId = active.id;
const configuredKey = config.reports.selectionKey;
let stored: Stored;
let platforms: object[];
let writes: Array<{ method: string; path: string; query: object; body: Record<string, unknown>; bearer: string | null }> = [];
let listed: object[];
let created: Map<string, Stored>;
let answerWrite: (() => Response | Promise<Response>) | undefined;

async function rpc(method: string, params: object = {}) {
  const response = await mcpRoutes.handle(new Request("http://localhost/", {
    method: "POST",
    headers: {
      authorization: "Bearer mcp-token", "content-type": "application/json", accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  expect(response.status).toBe(200);
  return (await response.json() as { result: any }).result;
}

const call = (name: string, args: object) => rpc("tools/call", { name, arguments: { tenantId, ...args } });
const preview = (args: object) => call("preview_destination_change", { destinationId, ...args });
const previewCreate = (args: object = {}) => call("preview_destination_change", {
  action: "create", sourceId: shopSourceId, platform: "meta", settings: { pixelId: "9876543210" }, ...args,
});
const apply = (changeToken: string, args: object = {}) => call("apply_destination_change", { changeToken, ...args });
const ok = (data: object) => Response.json({ success: true, data });
const refused = (status: number, code: string) => Response.json({ success: false, error: { code } }, { status });

async function previewed(args: object, request = preview) {
  const result = await request(args);
  expect(result.isError).toBeUndefined();
  return { text: result.content[0].text as string, ...result.structuredContent.data };
}

/** Beacon's version check and the way it saves a change. */
function save(path: string, body: Record<string, unknown>, key: string | null) {
  if (path.endsWith("/destinations")) {
    const existing = created.get(key!);
    const destination = existing ?? { ...active, ...body, id: crypto.randomUUID(), status: "paused", statusReason: "credential-missing", configVersion: 1 };
    created.set(key!, destination);
    return ok(destination);
  }
  if (body.expectedConfigVersion !== stored.configVersion) return refused(409, "destination-changed");
  const { expectedConfigVersion: _, ...settings } = body;
  if (path.endsWith("/pause")) Object.assign(settings, { status: "paused", statusReason: "paused-by-customer" });
  if (path.endsWith("/resume")) Object.assign(settings, { status: "active", statusReason: null });
  stored = { ...stored, ...settings, configVersion: stored.configVersion + 1 };
  return ok(stored);
}

beforeEach(() => {
  caller = { userId: "changes-user", clientId: "client-1", scopes: ["reports:read", "destinations:manage"] };
  config.reports.selectionKey = Buffer.alloc(32, 73).toString("base64url");
  stored = structuredClone(active);
  platforms = beacon.platforms;
  listed = [];
  created = new Map();
  writes = [];
  answerWrite = undefined;
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/oauth-authorization-server")) return Response.json(authorizationServerMetadata());
    if (url.pathname === "/oauth/token") {
      const scope = new URLSearchParams(String(init?.body)).get("scope")!;
      return Response.json({ access_token: `token for ${scope}`, expires_in: 300, scope });
    }
    if (!init?.method) {
      return url.pathname.endsWith("/platforms") ? ok({ platforms })
        : url.pathname.endsWith("/destinations") ? ok({ destinations: listed }) : ok(stored);
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    writes.push({
      method: init.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body,
      bearer: new Headers(init.headers).get("authorization"),
    });
    return answerWrite ? answerWrite() : save(url.pathname, body, new Headers(init.headers).get("idempotency-key"));
  }) as typeof fetch);
});

afterEach(() => {
  config.reports.selectionKey = configuredKey;
  resetDiscoveryCache();
  resetExchangeCache();
  setSystemTime();
  mock.restore();
});

describe("destination changes", () => {
  it("lists one write tool, and none without the permission", async () => {
    const annotations = async () => Object.fromEntries((await rpc("tools/list")).tools
      .map((tool: { name: string; annotations: object }) => [tool.name, tool.annotations]));
    const allowed = await annotations();
    expect(Object.keys(allowed).filter((name) => !allowed[name].readOnlyHint)).toEqual(["apply_destination_change"]);
    expect(allowed.apply_destination_change).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    caller.scopes = ["reports:read"];
    expect(Object.keys(await annotations()).filter((name) => name.includes("destination"))).toEqual([]);
    expect((await preview({ action: "pause" })).isError).toBe(true);
    expect((await apply("a".repeat(40))).isError).toBe(true);
    expect(writes).toEqual([]);
  });

  it("previews an event change without saving, then applies exactly that and keeps the other events", async () => {
    const shown = await previewed({ action: "update", events: [{ event: "page_view", enabled: false }, { event: "add_to_cart", platformEvent: "AddToCart" }] });
    expect(writes).toEqual([]);
    expect(shown.changes).toEqual([
      {
        setting: "events.page_view",
        current: { event: "page_view", platformEvent: "PageView", enabled: true },
        proposed: { event: "page_view", platformEvent: "PageView", enabled: false },
      },
      { setting: "events.add_to_cart", current: null, proposed: { event: "add_to_cart", platformEvent: "AddToCart", enabled: true } },
    ]);
    expect(shown.text).toContain("Nothing has changed yet.");
    expect(shown.text).toContain("- events.page_view: sent as PageView -> not sent (PageView)");
    expect(shown.text).toContain("- events.add_to_cart: not sent -> sent as AddToCart");
    expect(shown.warnings).toEqual([expect.stringContaining("counted twice")]);

    const applied = await apply(shown.changeToken);
    expect(applied.isError).toBeUndefined();
    expect(writes).toEqual([{
      method: "PATCH", path: `/v1/destinations/${destinationId}`, query: { tenantId }, bearer: "Bearer token for destinations:manage",
      body: {
        expectedConfigVersion: 4,
        eventRules: [
          { event: "page_view", platformEvent: "PageView", enabled: false },
          ...active.eventRules.slice(1),
          { event: "add_to_cart", platformEvent: "AddToCart", enabled: true },
        ],
      },
    }]);
    expect(applied.structuredContent.data).toEqual({ action: "update", destination: stored });
  });

  it("changes the name and a platform setting", async () => {
    const shown = await previewed({ action: "update", name: "  Shop ", settings: { pixelId: "9876543210" } });
    expect(shown.changes).toEqual([
      { setting: "name", current: "Meta", proposed: "Shop" },
      { setting: "settings.pixelId", current: "1234567890", proposed: "9876543210" },
    ]);
    await apply(shown.changeToken);
    expect(writes[0]!.body).toEqual({ expectedConfigVersion: 4, name: "Shop", platformConfig: { pixelId: "9876543210" } });
  });

  it("pauses and resumes, and returns the state after each", async () => {
    const pause = await previewed({ action: "pause" });
    expect(pause.changes).toEqual([{ setting: "status", current: "active", proposed: "paused" }]);
    expect(pause.warnings).toEqual(["Events collected while it is paused are not sent later."]);
    const paused = await apply(pause.changeToken);
    expect(paused.content[0].text).toContain("paused (paused by the user)");
    const resume = await previewed({ action: "resume" });
    const resumed = await apply(resume.changeToken);
    expect(resumed.structuredContent.data.destination).toMatchObject({ status: "active", configVersion: 6 });
    expect(writes.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", `/v1/destinations/${destinationId}/pause`, { expectedConfigVersion: 4 }],
      ["POST", `/v1/destinations/${destinationId}/resume`, { expectedConfigVersion: 5 }],
    ]);
  });

  it.each([{ action: "update", name: "Shop" }, { action: "pause" }])("changes nothing when the destination changed after the preview or the token was used: %j", async (args) => {
    const stale = await previewed(args);
    stored.configVersion += 1;
    const outdated = await apply(stale.changeToken);
    expect(outdated.content[0].text).toStartWith("change-conflict: The destination is not as it was in the preview");
    const fresh = await previewed(args);
    expect((await apply(fresh.changeToken)).isError).toBeUndefined();
    const saved = structuredClone(stored);
    expect((await apply(fresh.changeToken)).content[0].text).toStartWith("change-conflict");
    expect(stored).toEqual(saved);
  });

  it("refuses a token that is expired, altered or made for another user, app or tenant", async () => {
    const { changeToken, expiresAt } = await previewed({ action: "pause" });
    const refusal = async (token: string, args?: object) => {
      const result = await apply(token, args);
      expect(result.content[0].text).toStartWith("change-expired: ");
      expect(JSON.parse(result.content[1].text).error.retryable).toBe(false);
    };
    await refusal(`${changeToken.slice(0, -2)}${changeToken.endsWith("AA") ? "BB" : "AA"}`);
    await refusal(changeToken, { tenantId: otherTenantId });
    const owner = caller;
    caller = { ...owner, userId: "someone-else" };
    await refusal(changeToken);
    caller = { ...owner, clientId: "client-2" };
    await refusal(changeToken);
    caller = owner;
    setSystemTime(new Date(expiresAt));
    await refusal(changeToken);
    expect(writes).toEqual([]);
  });

  it("has no input for a token or secret, and refuses one sent as a setting without repeating it", async () => {
    const { tools } = await rpc("tools/list");
    const inputs = Object.fromEntries(tools.map((tool: { name: string; inputSchema: { properties: object } }) =>
      [tool.name, Object.keys(tool.inputSchema.properties)]));
    expect(inputs.preview_destination_change).toEqual(["tenantId", "action", "destinationId", "sourceId", "platform", "name", "settings", "events"]);
    expect(inputs.apply_destination_change).toEqual(["tenantId", "changeToken"]);
    const result = await preview({ action: "update", settings: { accessToken: "private-token" } });
    expect(result.content[0].text).toStartWith("invalid-arguments: Meta has only these settings: pixelId.");
    expect(JSON.stringify(result)).not.toContain("private-token");
  });

  it.each([
    [{ action: "update" }, "Give the name, settings or events"],
    [{ action: "pause", name: "Shop" }, "takes only destinationId"],
    [{ action: "update", settings: { pixelId: "abc" } }, "Pixel ID is not in the right format."],
    [{ action: "update", events: [{ event: "page_view", platformEvent: "Nope" }] }, "Meta has only these events: PageView"],
    [{ action: "update", events: [{ event: "new_event" }] }, "Give its platformEvent too"],
    [{ action: "update", events: [{ event: "page_view", enabled: false }, { event: "page_view" }] }, "Name each event once"],
    [{ action: "update", events: [{ event: "page_view", remove: true }] }, "events"],
    [{ action: "delete" }, "action"],
    [{ action: "pause", destinationId: "../reports" }, "destinationId"],
  ])("refuses %j", async (args, message) => {
    const result = await preview(args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toStartWith("invalid-arguments: ");
    expect(result.content[0].text).toContain(message);
  });

  it("refuses more than 100 event rules in total", async () => {
    const events = Array.from({ length: 98 }, (_, index) => ({ event: `event_${index}`, platformEvent: "PageView" }));
    expect((await preview({ action: "update", events })).content[0].text).toContain("at most 100 event rules");
  });

  it.each([
    [{ action: "pause" }, { status: "paused", statusReason: "paused-by-customer" }],
    [{ action: "pause" }, { status: "auth_broken", statusReason: "credential-rejected" }],
    [{ action: "resume" }, {}],
    [{ action: "update", name: "Meta", events: [{ event: "page_view", enabled: true }] }, {}],
  ])("gives no token when %j changes nothing", async (args, state) => {
    Object.assign(stored, state);
    expect(await previewed(args)).toMatchObject({ changes: [], changeToken: null, text: expect.stringContaining("nothing would change") });
  });

  it.each([
    [{ status: "paused", statusReason: "credential-missing" }, "no access token yet"],
    [{ status: "auth_broken", statusReason: "credential-rejected" }, "rejected the access token"],
    [{ status: "paused", statusReason: "source-inactive" }, "source is not active"],
  ])("explains why %j can't be resumed", async (state, message) => {
    Object.assign(stored, state);
    const result = await preview({ action: "resume" });
    expect(result.content[0].text).toStartWith("change-conflict: ");
    expect(result.content[0].text).toContain(message);
  });

  it("keeps a destination paused when its source starts again", async () => {
    Object.assign(stored, { status: "paused", statusReason: "source-inactive" });
    expect((await previewed({ action: "pause" })).changeToken).toBeString();
  });

  it("allows only the name, pause and resume for a webhook", async () => {
    Object.assign(stored, { platform: "webhook", platformConfig: { url: "https://shop.example" }, status: "auth_broken", statusReason: "credential-rejected" });
    for (const change of [{ settings: { url: "https://other.example" } }, { events: [{ event: "page_view", enabled: false }] }]) {
      expect((await preview({ action: "update", ...change })).content[0].text).toContain("Only the name of a Webhook destination");
    }
    await apply((await previewed({ action: "update", name: "Orders" })).changeToken);
    expect(writes[0]!.body).toEqual({ expectedConfigVersion: 4, name: "Orders" });
    expect((await previewed({ action: "resume" })).changeToken).toBeString();
  });

  it("only pauses a destination on a platform that is not open", async () => {
    stored.platform = "closed";
    for (const args of [{ action: "update", name: "Shop" }, { action: "resume" }]) {
      expect((await preview(args)).content[0].text).toStartWith("feature-unavailable: ");
    }
    expect((await previewed({ action: "pause" })).changeToken).toBeString();
  });

  it("changes a platform this server has never seen with Beacon's definition of it", async () => {
    platforms = [{ ...beacon.platforms[0]!, platform: "made_up", name: "Made Up Ads", settings: [{ key: "tagId", name: "Tag ID", help: "In your account.", pattern: "^T[0-9]+$", required: true }] }];
    Object.assign(stored, { platform: "made_up", platformConfig: { tagId: "T1" } });
    expect((await preview({ action: "update", settings: { tagId: "1" } })).content[0].text).toContain("Tag ID is not in the right format. In your account.");
    await apply((await previewed({ action: "update", settings: { tagId: "T2" } })).changeToken);
    expect(writes[0]!.body.platformConfig).toEqual({ tagId: "T2" });
  });

  it("refuses a platform setting while test mode is on, and warns about test mode for the rest", async () => {
    stored.testMode = { endsAt: "2026-12-31T16:00:00.000Z" };
    expect((await preview({ action: "update", settings: { pixelId: "9876543210" } })).content[0].text).toStartWith("change-conflict: Test mode is on");
    expect((await previewed({ action: "update", events: [{ event: "page_view", enabled: false }] })).warnings)
      .toEqual([expect.stringContaining("Test mode is on until 2026-12-31T16:00:00.000Z")]);
  });

  it("warns that new settings start a broken destination again", async () => {
    Object.assign(stored, { status: "auth_broken", statusReason: "credential-rejected" });
    expect((await previewed({ action: "update", settings: { pixelId: "9876543210" } })).warnings)
      .toEqual([expect.stringContaining("starts sending again with that token")]);
  });

  it.each([
    [() => refused(503, "unavailable")],
    [() => new Response("<html>")],
    // Beacon answers this when the app was disconnected while it saved the change.
    [() => refused(401, "credential-revoked")],
    [() => Promise.reject(new Error("private network detail"))],
  ])("does not say to try again when a change is not confirmed %#", async (respond) => {
    const { changeToken } = await previewed({ action: "pause" });
    answerWrite = respond;
    const result = await apply(changeToken);
    expect(result.content[0].text).toStartWith("change-unconfirmed: ");
    expect(result.content[0].text).toContain("Do not send it again");
    expect(JSON.parse(result.content[1].text).error.retryable).toBe(false);
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("does not say to try again when the call runs out of time during the change", async () => {
    const { changeToken } = await previewed({ action: "pause" });
    const deadline = config.reports.toolDeadlineMs;
    config.reports.toolDeadlineMs = 50;
    answerWrite = () => new Promise((_, reject) => setTimeout(() => reject(new Error("aborted")), 80));
    try {
      expect((await apply(changeToken)).content[0].text).toStartWith("change-unconfirmed: ");
    } finally {
      config.reports.toolDeadlineMs = deadline;
    }
  });

  it.each([
    [409, "test-mode-on", "change-conflict: Test mode is on"],
    [409, "source-inactive", "change-conflict: The source is not active"],
    [403, "role-not-allowed", "access-denied: This needs the admin role"],
    [404, "destination-not-found", "resource-not-found: This tenant has no such destination"],
  ])("explains a Beacon %s %s", async (status, code, message) => {
    const { changeToken } = await previewed({ action: "pause" });
    answerWrite = () => refused(status, code);
    expect((await apply(changeToken)).content[0].text).toStartWith(message);
  });

  it("offers no change when the server has no sealing key", async () => {
    config.reports.selectionKey = undefined;
    expect((await preview({ action: "pause" })).content[0].text).toStartWith("feature-unavailable: ");
  });

  it("previews a new destination, creates it once and sends the user to the dashboard for the token", async () => {
    const shown = await previewed({ events: [{ event: "view_item", enabled: false }] }, previewCreate);
    expect(writes).toEqual([]);
    expect(shown.destination).toEqual({ name: "Meta", platform: "meta", sourceId: shopSourceId });
    expect(shown.text).toStartWith([
      "Preview for a new Meta destination. Nothing has changed yet.",
      "- name: Meta",
      "- settings.pixelId: 9876543210",
      "- events.page_view: sent as PageView",
      "- events.view_item: not sent (ViewContent)",
      "- events.view_item_list: sent as ViewContent",
      "Warning: It does not send until the user connects the account in the Hardal dashboard.",
    ].join("\n"));

    const applied = await apply(shown.changeToken);
    expect(applied.isError).toBeUndefined();
    expect(applied.content[0].text).toContain("paused (no access token yet)");
    expect(applied.content[0].text).toContain(`${config.oauth.beaconWebUrl}/destinations`);
    expect(applied.structuredContent.data).toMatchObject({ action: "create", destination: { name: "Meta", statusReason: "credential-missing" } });
    expect(writes).toEqual([{
      method: "POST", path: "/v1/destinations", query: { tenantId, sourceId: shopSourceId }, bearer: "Bearer token for destinations:manage",
      body: {
        platform: "meta", name: "Meta", platformConfig: { pixelId: "9876543210" },
        eventRules: [active.eventRules[0], { ...active.eventRules[1], enabled: false }, active.eventRules[2]],
      },
    }]);
    // Beacon forgets the request when the destination is deleted.
    created.clear();
    expect((await apply(shown.changeToken)).content[0].text).toStartWith("change-conflict: This preview was already used");
    expect(created.size).toBe(0);
  });

  it("creates one destination when the same preview is applied twice at once", async () => {
    const { changeToken } = await previewed({}, previewCreate);
    await Promise.all([apply(changeToken), apply(changeToken)]);
    expect(created.size).toBe(1);
  });

  it("does not create again after a create that was not confirmed, but can after one Beacon refused", async () => {
    const unclear = await previewed({}, previewCreate);
    answerWrite = () => refused(503, "unavailable");
    expect((await apply(unclear.changeToken)).content[0].text).toStartWith("change-unconfirmed: ");
    answerWrite = undefined;
    expect((await apply(unclear.changeToken)).content[0].text).toStartWith("change-conflict: ");
    const limited = await previewed({}, previewCreate);
    answerWrite = () => refused(429, "rate-limited");
    expect((await apply(limited.changeToken)).content[0].text).toStartWith("quota-exceeded: ");
    answerWrite = undefined;
    expect((await apply(limited.changeToken)).isError).toBeUndefined();
  });

  it("creates nothing when the platform's default events changed after the preview", async () => {
    const { changeToken } = await previewed({}, previewCreate);
    platforms = [{ ...beacon.platforms[0]!, defaultEventRules: [] }];
    expect((await apply(changeToken)).content[0].text).toStartWith("change-expired: ");
    platforms = [];
    expect((await apply(changeToken)).content[0].text).toStartWith("change-expired: ");
    expect(writes).toEqual([]);
  });

  it("sets up a platform this server has never seen", async () => {
    platforms = [{ ...beacon.platforms[0]!, platform: "made_up", name: "Made Up Ads", settings: [{ key: "tagId", name: "Tag ID", help: "In your account.", pattern: "^T[0-9]+$", required: true }] }];
    await apply((await previewed({ platform: "made_up", settings: { tagId: "T2" } }, previewCreate)).changeToken);
    expect(writes[0]!.body).toMatchObject({ platform: "made_up", name: "Made Up Ads", platformConfig: { tagId: "T2" } });
  });

  it("warns when the source already has the same destination", async () => {
    listed = [{ ...active, platformConfig: { pixelId: "9876543210" } }];
    expect((await previewed({}, previewCreate)).warnings).toContainEqual(expect.stringContaining("sends every event twice"));
    listed = [active];
    expect((await previewed({}, previewCreate)).warnings).not.toContainEqual(expect.stringContaining("sends every event twice"));
  });

  it.each([
    [{ sourceId: undefined }, "takes sourceId and platform"],
    [{ destinationId }, "no destinationId"],
    [{ settings: undefined }, "Ask the user for these settings. pixelId (Pixel ID): The number shown"],
    [{ settings: { pixelId: "abc" } }, "Pixel ID is not in the right format."],
    [{ settings: { pixelId: "9876543210", accessToken: "private-token" } }, "Meta has only these settings"],
    [{ platform: "closed" }, "Platforms that can be connected now: meta, webhook."],
    [{ platform: "webhook", settings: { url: "https://shop.example" } }, "can be created only in the Hardal dashboard"],
  ])("refuses to create with %j", async (args, message) => {
    const result = await previewCreate(args);
    expect(result.content[0].text).toStartWith("invalid-arguments: ");
    expect(result.content[0].text).toContain(message);
    expect(JSON.stringify(result)).not.toContain("private-token");
  });

  it("refuses a source or platform for a change to an existing destination", async () => {
    expect((await preview({ action: "pause", platform: "meta" })).content[0].text).toContain("takes a destinationId");
    expect((await call("preview_destination_change", { action: "pause" })).content[0].text).toContain("takes a destinationId");
  });

  it("measures the action and platform, and nothing about the settings", async () => {
    const { text: _, ...data } = await previewed({ action: "update", name: "Private name" });
    expect(classifyResult({
      $mcp_tool_name: "apply_destination_change",
      $mcp_response: { structuredContent: { schemaVersion: SCHEMA_VERSION, ok: true, data } },
    })).toEqual({ mcp_result_status: "not_applicable", mcp_destination_action: "update", mcp_destination_platform: "meta" });
  });
});
