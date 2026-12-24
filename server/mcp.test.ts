import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Runs the real MCP server over stdio, pointed at a fake engine that records every request.
// Nothing on the real machine is read or changed.
const APP = { name: "Slack", path: "/Applications/Slack.app" };
const FIXTURES: Record<string, unknown> = {
  "/api/apps": [APP],
  "/api/permissions": { readable: true, grants: [{ allowed: true, app: APP, label: "Microphone", service: "Microphone", client: "com.example.slack" }] },
  "/api/versions": [{ current: true, savedAt: 2 }, { current: false, savedAt: 1 }],
  "/api/permissions/revoke": { ok: true },
  "/api/rollback": { version: "1.0" },
};

let engine: Server;
let client: Client;
let requests: { method: string; path: string; body: string }[] = [];

const posts = () => requests.filter((r) => r.method === "POST");

before(async () => {
  engine = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const path = new URL(req.url!, "http://engine").pathname;
      requests.push({ method: req.method!, path, body });
      res.writeHead(path in FIXTURES ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(FIXTURES[path] ?? {}));
    });
  });
  await new Promise<void>((done) => engine.listen(0, "127.0.0.1", done));

  client = new Client({ name: "mcp-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("./mcp.ts", import.meta.url))],
    // The SDK's default environment drops TMPDIR, which tsx needs for its cache.
    env: { ...(process.env as Record<string, string>), TEARDOWN_PORT: String((engine.address() as AddressInfo).port) },
  }));
});

after(async () => {
  await client?.close();
  engine?.closeAllConnections();
  engine?.close();
});

beforeEach(() => { requests = []; });

test("all nine tools are registered", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "cleanup_summary",
    "get_app",
    "granted_permissions",
    "list_apps",
    "live_connections",
    "not_yet_opened",
    "recent_changes",
    "revoke_permission",
    "rollback_app",
  ]);
});

const MUTATING = [
  { name: "revoke_permission", args: { app: "Slack", permission: "Microphone" }, endpoint: "/api/permissions/revoke", sent: { service: "Microphone", client: "com.example.slack" } },
  { name: "rollback_app", args: { app: "Slack" }, endpoint: "/api/rollback", sent: { path: APP.path, savedAt: 1 } },
];

for (const tool of MUTATING) {
  test(`${tool.name} makes no POST without confirm: true`, async () => {
    for (const extra of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }, { confirm: null }]) {
      const res = await client.callTool({ name: tool.name, arguments: { ...tool.args, ...extra } });
      assert.equal(res.isError, true, `${JSON.stringify(extra)} should be refused`);
      assert.match(JSON.stringify(res.content), /confirm/);
      assert.deepEqual(posts(), [], `${JSON.stringify(extra)} must not reach the engine`);
    }
  });

  // Shows the fake engine would have seen a POST, so the refusals above mean something.
  test(`${tool.name} POSTs once with confirm: true`, async () => {
    const res = await client.callTool({ name: tool.name, arguments: { ...tool.args, confirm: true } });
    assert.notEqual(res.isError, true, JSON.stringify(res.content));
    assert.deepEqual(posts().map((r) => [r.path, JSON.parse(r.body)]), [[tool.endpoint, tool.sent]]);
  });
}
