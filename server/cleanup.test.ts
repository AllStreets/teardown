import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { deps, scanCleanup, trash } from "./cleanup.js";
import { DEFAULT_SETTINGS } from "./store.js";

// Nothing here touches the real machine: every dependency is replaced, and the
// fake fs has no way to delete anything.
const HOME = os.homedir();
const LIB = path.join(HOME, "Library");
const TRASH = path.join(HOME, ".Trash");
const AGENTS = path.join(LIB, "LaunchAgents");
const DAY = 86_400_000;
const NOW = Date.parse("2026-06-01T00:00:00Z");
const real = { ...deps };

let apps: { name: string; path: string; location: "applications" | "user" }[];
let lastOpened: Map<string, number>;
let processes: string[];
let existing: Set<string>;
let dirs: Map<string, string[]>;
let plists: Map<string, Record<string, unknown>>;
let moves: [string, string][];

const mdlsDate = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace(".000Z", " +0000");
const missing = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

beforeEach(() => {
  apps = [];
  lastOpened = new Map();
  processes = [];
  existing = new Set();
  dirs = new Map();
  plists = new Map();
  moves = [];
  mock.method(Date, "now", () => NOW);

  deps.fs = {
    access: async (p: string) => (existing.has(p) ? undefined : missing()),
    stat: missing,
    readdir: async (p: string) => dirs.get(p) ?? missing(),
    mkdir: async () => undefined,
    rename: async (from: string, to: string) => void moves.push([from, to]),
  } as unknown as typeof deps.fs;
  deps.run = async (cmd, args) => {
    const ok = (stdout: string) => ({ ok: true, stdout, stderr: "" });
    if (cmd === "ps") return ok(processes.join("\n"));
    if (cmd === "du") return ok(`100\t${args[1]}`);
    if (cmd === "mdls") {
      const used = lastOpened.get(args[args.length - 1]);
      return ok(used === undefined ? "(null)" : mdlsDate(used));
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
  deps.readPlist = async (p) => plists.get(p);
  deps.findApps = async () => apps;
  deps.getQuick = (async (p: string) => ({
    name: path.basename(p, ".app"),
    sizeBytes: 1000,
    archs: ["arm64"],
  })) as unknown as typeof deps.getQuick;
  deps.getSettings = async () => ({ ...DEFAULT_SETTINGS, staleDays: 180, hiddenApps: [] });
  deps.readJson = async <T>(_file: string, fallback: T) => fallback;
  deps.writeJson = async () => {};
});

afterEach(() => {
  Object.assign(deps, real);
  mock.restoreAll();
});

// An installed app that was last opened `daysAgo` days before NOW.
function addApp(appPath: string, daysAgo = 400) {
  apps.push({ name: path.basename(appPath, ".app"), path: appPath, location: "applications" });
  lastOpened.set(appPath, NOW - daysAgo * DAY);
  existing.add(appPath);
}

const userApp = (name: string) => path.join(HOME, "Applications", `${name}.app`);
const stalePaths = async () => (await scanCleanup()).items.filter((i) => i.category === "stale-apps").map((i) => i.path).sort();

async function trashOffered(appPath: string) {
  const item = (await scanCleanup()).items.find((i) => i.path === appPath);
  assert.ok(item, `scan should offer ${appPath}`);
  return (await trash([item.id]))[0];
}

test("scan leaves running apps out of the stale list", async () => {
  addApp(userApp("Open"));
  addApp(userApp("HelperOnly"));
  addApp(userApp("Closed"));
  processes = [
    `${userApp("Open")}/Contents/MacOS/Open`,
    `${userApp("HelperOnly")}/Contents/Frameworks/Helper.app/Contents/MacOS/Helper`,
    "/usr/sbin/cfprefsd",
  ];
  assert.deepEqual(await stalePaths(), [userApp("Closed")]);
});

test("trash refuses an app that was opened after the scan", async () => {
  addApp(userApp("Foo"));
  const [item] = (await scanCleanup()).items;
  processes = [`${userApp("Foo")}/Contents/MacOS/Foo`];
  const [r] = await trash([item.id]);
  assert.equal(r.ok, false);
  assert.equal(r.error, "Quit the app first.");
  assert.deepEqual(moves, []);
});

test("trash moves an offered app into the Trash", async () => {
  for (const p of [userApp("Foo"), "/Applications/Vendor/Bar.app"]) {
    addApp(p);
    assert.equal((await trashOffered(p)).ok, true);
    assert.deepEqual(moves.at(-1), [p, path.join(TRASH, path.basename(p))]);
  }
});

test("trash refuses paths outside the allowed roots, even if a scan offered them", async () => {
  const outside = [
    "/private/tmp/Evil.app",
    "/System/Applications/Utilities/Evil.app",
    "/Library/Application Support/Vendor/Evil.app",
    "/Applications/../private/tmp/Traversal.app",
    "/ApplicationsEvil/Vendor/Sibling.app",
    path.join(HOME, "ApplicationsEvil", "Sibling.app"),
    path.join(HOME, "LibraryEvil", "Sibling.app"),
    path.join(HOME, "Documents", "Mine.app"),
  ];
  for (const p of outside) {
    addApp(p);
    const r = await trashOffered(p);
    assert.equal(r.ok, false, p);
    assert.equal(r.error, "Teardown won't move this.", p);
  }
  assert.deepEqual(moves, []);
});

// Current behaviour, and probably a bug: the minimum-depth check in safePath also
// catches apps directly in /Applications, which the scan offers as removable.
test("trash currently refuses an app directly in /Applications", async () => {
  addApp("/Applications/Foo.app");
  const r = await trashOffered("/Applications/Foo.app");
  assert.equal(r.error, "Teardown won't move this.");
  assert.deepEqual(moves, []);
});

test("trash refuses ids the last scan did not offer", async () => {
  const [r] = await trash(["/etc/passwd"]);
  assert.equal(r.ok, false);
  assert.equal(r.error, "Scan again before cleaning up.");
  assert.deepEqual(moves, []);
});

test("only apps unused for longer than staleDays are stale", async () => {
  const second = 1000 / DAY;
  addApp(userApp("Older"), 180 + second);
  addApp(userApp("Exactly"), 180);
  addApp(userApp("Newer"), 180 - second);
  addApp(userApp("NoEvidence"));
  lastOpened.delete(userApp("NoEvidence"));
  assert.deepEqual(await stalePaths(), [userApp("Older")]);
});

test("login items are broken only when their absolute program is missing", async () => {
  const agent = (file: string, plist?: Record<string, unknown>) => {
    dirs.set(AGENTS, [...(dirs.get(AGENTS) ?? []), file]);
    if (plist) plists.set(path.join(AGENTS, file), plist);
  };
  existing.add("/opt/tool/present");
  agent("gone-program.plist", { Label: "gone.program", Program: "/opt/tool/gone" });
  agent("gone-args.plist", { ProgramArguments: ["/opt/tool/gone", "--daemon"] });
  agent("healthy.plist", { Program: "/opt/tool/present" });
  agent("healthy-args.plist", { ProgramArguments: ["/opt/tool/present"] });
  agent("relative.plist", { ProgramArguments: ["gone"] });
  agent("unreadable.plist");
  agent("not-a-plist.txt", { Program: "/opt/tool/gone" });

  const found = (await scanCleanup()).items.filter((i) => i.category === "broken-login-items");
  assert.deepEqual(found.map((i) => i.label).sort(), ["gone-args.plist", "gone.program"]);
});
