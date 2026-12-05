import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { deps, readGrants, revoke } from "./permissions.js";

type Res = { ok: boolean; stdout: string; stderr: string };
const ok = (stdout: string): Res => ({ ok: true, stdout, stderr: "" });
const fail = (stderr: string): Res => ({ ok: false, stdout: "", stderr });

const calls: { cmd: string; args: string[] }[] = [];
let userRows: unknown[] = [];
let tccutil: Res = ok("");
let sqliteUser: Res | undefined;
let sqliteSystem: Res = ok("[]");

function install() {
  calls.length = 0;
  deps.findApps = (async () => [{ path: "/Applications/Demo.app", name: "Demo" }]) as unknown as typeof deps.findApps;
  deps.getQuick = (async () => ({ name: "Demo", bundleId: "com.example.demo" })) as unknown as typeof deps.getQuick;
  deps.lastUsed = (async () => 123) as unknown as typeof deps.lastUsed;
  deps.run = (async (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (cmd === "tccutil") return tccutil;
    // The user database path contains the home directory; the system one starts at /Library.
    return args.some((a) => a.startsWith("/Library/")) ? sqliteSystem : (sqliteUser ?? ok(JSON.stringify(userRows)));
  }) as unknown as typeof deps.run;
}

beforeEach(() => {
  userRows = [];
  tccutil = ok("");
  sqliteUser = undefined;
  sqliteSystem = ok("[]");
  install();
});

const row = (over: Record<string, unknown> = {}) => ({
  service: "kTCCServiceCamera",
  client: "com.example.demo",
  client_type: 0,
  auth_value: 2,
  last_modified: 1_700_000_000,
  ...over,
});

test("readGrants parses rows into labelled grants", async () => {
  userRows = [
    row(),
    row({ service: "kTCCServiceSystemPolicyAllFiles", auth_value: 0 }),
    row({ service: "kTCCServiceLiverpool" }), // internal plumbing, hidden
    row({ client: "com.unknown.app" }), // not an installed app, hidden
    row({ service: "kTCCServiceFocusStatus", client: "/Applications/Demo.app/Contents/MacOS/Demo", client_type: 1 }),
    row({ service: "kTCCServiceSomethingNew" }),
  ];
  const r = await readGrants();
  assert.equal(r.readable, true);
  assert.equal(r.reason, undefined);
  const by = (s: string) => r.grants.find((g) => g.service === s);
  assert.equal(by("Camera")?.label, "Camera");
  assert.equal(by("Camera")?.allowed, true);
  assert.equal(by("Camera")?.since, 1_700_000_000_000);
  assert.equal(by("Camera")?.scope, "user");
  assert.equal(by("Camera")?.lastUsed, 123);
  assert.equal(by("SystemPolicyAllFiles")?.allowed, false);
  assert.equal(by("Liverpool"), undefined);
  assert.equal(by("FocusStatus")?.app?.path, "/Applications/Demo.app");
  assert.equal(by("SomethingNew")?.label, "Something New");
  assert.equal(r.grants.some((g) => g.client === "com.unknown.app"), false);
});

test("readGrants treats auth_value 3 as allowed and 2 as allowed, others not", async () => {
  userRows = [row({ auth_value: 3 }), row({ service: "kTCCServiceMicrophone", auth_value: 1 })];
  const r = await readGrants();
  assert.equal(r.grants.find((g) => g.service === "Camera")?.allowed, true);
  assert.equal(r.grants.find((g) => g.service === "Microphone")?.allowed, false);
});

test("readGrants survives empty and malformed sqlite output", async () => {
  sqliteUser = ok("   ");
  assert.deepEqual((await readGrants()).grants, []);
  sqliteUser = ok("not json");
  const r = await readGrants();
  assert.equal(r.readable, true);
  assert.deepEqual(r.grants, []);
});

test("readGrants explains a Full Disk Access block", async () => {
  sqliteUser = fail("Error: unable to open database file\n");
  sqliteSystem = fail("Error: authorization denied\n");
  const r = await readGrants();
  assert.equal(r.readable, false);
  assert.match(r.reason ?? "", /Full Disk Access/);
  assert.match(r.reason ?? "", /authorization denied/);
});

test("revoke passes service and bundle id to tccutil reset", async () => {
  userRows = [row()];
  tccutil = ok("Successfully reset Camera");
  userRowsAfterReset();
  const r = await revoke("Camera", "com.example.demo");
  const call = calls.find((c) => c.cmd === "tccutil");
  assert.deepEqual(call?.args, ["reset", "Camera", "com.example.demo"]);
  assert.equal(r.ok, true);
  assert.equal(r.stillGranted, false);
});

// After tccutil runs, the database no longer lists the grant.
function userRowsAfterReset() {
  const inner = deps.run;
  deps.run = (async (cmd: string, args: string[], t?: number) => {
    const res = await inner(cmd, args, t);
    if (cmd === "tccutil") userRows = [];
    return res;
  }) as typeof deps.run;
}

test("revoke reports when macOS kept the grant", async () => {
  userRows = [row()];
  const r = await revoke("Camera", "com.example.demo");
  assert.equal(r.ok, false);
  assert.equal(r.stillGranted, true);
  assert.match(r.note ?? "", /System Settings/);
});

test("revoke surfaces tccutil's own error", async () => {
  userRows = [row()];
  tccutil = fail("tccutil: Failed to reset Camera\n");
  await assert.rejects(revoke("Camera", "com.example.demo"), /Failed to reset Camera/);
});

test("revoke falls back to a plain message when tccutil is silent", async () => {
  userRows = [row()];
  tccutil = fail("");
  await assert.rejects(revoke("Camera", "com.example.demo"), /tccutil couldn't reset it/);
});

test("revoke rejects bad arguments without running tccutil", async () => {
  userRows = [row(), row({ client: "/Applications/Demo.app/Contents/MacOS/Demo", client_type: 1 })];
  await assert.rejects(revoke("Camera; rm", "com.example.demo"), /Unknown permission/);
  await assert.rejects(revoke("Microphone", "com.example.demo"), /isn't granted/);
  await assert.rejects(revoke("Camera", "/Applications/Demo.app/Contents/MacOS/Demo"), /isn't granted|bundle identifier/);
  assert.equal(calls.some((c) => c.cmd === "tccutil"), false);
});

test("revoke refuses path clients that are not bundle identifiers", async () => {
  const path = "/Applications/Demo.app/Contents/MacOS/Demo";
  userRows = [row({ client: path, client_type: 1 })];
  await assert.rejects(revoke("Camera", path), /bundle identifier/);
  assert.equal(calls.some((c) => c.cmd === "tccutil"), false);
});
