import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Finding, Permission, Report, Sdk } from "../shared/types.js";

// Data and HOME point at a temp directory, set before the modules load because they read both once.
// Fake `xattr` and `mdls` go first on PATH: only apps under the fake home look quarantined, so the
// real apps the arrival scan walks past in /Applications are skipped.
let root: string;
let home: string;
let oldEnv: Record<string, string | undefined>;
let n: typeof import("./notices.js");
let history: typeof import("./history.js");
let arrivals: typeof import("./arrivals.js");
let store: typeof import("./store.js");
let apps: typeof import("./apps.js");
let paths: typeof import("./paths.js");

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "teardown-notices-"));
  home = path.join(root, "home");
  const bin = path.join(root, "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(path.join(home, "Downloads"), { recursive: true });
  await fs.writeFile(
    path.join(bin, "xattr"),
    `#!/bin/sh\ncase "$3" in "${home}"/*) echo "0081;5f5e1000;Safari;ABC";; *) exit 1;; esac\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(bin, "mdls"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  oldEnv = { HOME: process.env.HOME, PATH: process.env.PATH, TEARDOWN_DATA: process.env.TEARDOWN_DATA };
  process.env.HOME = home;
  process.env.TEARDOWN_DATA = path.join(root, "data");
  process.env.PATH = `${bin}:${process.env.PATH}`;
  n = await import("./notices.js");
  history = await import("./history.js");
  arrivals = await import("./arrivals.js");
  store = await import("./store.js");
  apps = await import("./apps.js");
  paths = await import("./paths.js");
});

after(async () => {
  for (const [k, val] of Object.entries(oldEnv)) {
    if (val === undefined) delete process.env[k];
    else process.env[k] = val;
  }
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await store.updateSettings({ keepVersions: false, notifyUpdates: "notable", notifyArrivals: true });
});

// Notices raised while `act` runs, oldest first.
async function raised(act: () => Promise<unknown>) {
  const start = await n.latestNoticeId();
  await act();
  return n.noticesSince(start);
}

function report(app: string, over: Partial<Report> = {}): Report {
  return {
    path: app,
    name: path.basename(app, ".app"),
    version: "1.0",
    stack: "native" as Report["stack"],
    stackLabel: "Swift",
    archs: ["arm64"],
    sizeBytes: 100_000_000,
    sandboxed: true,
    signing: { hardenedRuntime: true } as Report["signing"],
    sdks: [],
    permissions: [],
    entitlements: [],
    frameworks: [],
    domains: [],
    findings: [],
    verdict: [],
    tree: {} as Report["tree"],
    ...over,
  } as Report;
}

async function makeApp(dir: string, name: string) {
  const app = path.join(dir, `${name}.app`);
  await fs.mkdir(path.join(app, "Contents"), { recursive: true });
  await fs.writeFile(path.join(app, "Contents", "Info.plist"), "");
  return app;
}

// Records a baseline, then updates the app on disk and observes it again.
async function update(name: string, next: Partial<Report>) {
  const app = await makeApp(path.join(root, "Applications"), name);
  await history.observe(report(app));
  const later = new Date(Date.now() + 60_000);
  await fs.utimes(path.join(app, "Contents", "Info.plist"), later, later);
  return raised(() => history.observe(report(app, { version: "2.0", ...next })));
}

const camera = { permissions: [{ label: "Camera", reason: "To scan things" }] as Permission[] };

test("an update with a notable diff produces a notice that opens on that change", async () => {
  const out = await update("Alpha", camera);
  assert.equal(out.length, 1);
  const [change] = await history.readChanges();
  assert.equal(out[0].kind, "update");
  assert.equal(out[0].title, "Alpha updated to 2.0");
  assert.equal(out[0].body, "Can now ask for camera.");
  assert.equal(out[0].severity, "notable");
  assert.equal(out[0].target, `#/change/${change.id}`);
});

test("a first sighting of an app produces no notice", async () => {
  const app = await makeApp(path.join(root, "Applications"), "Baseline");
  assert.deepEqual(await raised(() => history.observe(report(app, camera))), []);
});

test("an update with nothing notable is quiet unless every update is wanted", async () => {
  assert.deepEqual(await update("Beta", {}), []);

  await store.updateSettings({ notifyUpdates: "all" });
  const out = await update("Gamma", {});
  assert.equal(out.length, 1);
  assert.equal(out[0].severity, "info");
  assert.equal(out[0].body, "Nothing risky changed underneath.");
});

test("turning update notifications off silences a notable diff", async () => {
  await store.updateSettings({ notifyUpdates: "off" });
  assert.deepEqual(await update("Delta", { sdks: [{ name: "Mixpanel", category: "analytics" } as Sdk] }), []);
});

// An unopened download, with its report already cached so the scan doesn't analyse it.
async function arrive(name: string, findings: Finding[] = []) {
  const app = await makeApp(path.join(home, "Downloads"), name);
  await store.writeJson(path.join(paths.REPORT_DIR, `full-${apps.cacheKey(app)}.json`), {
    stamp: await apps.stamp(app),
    data: report(app, { findings }),
  });
}

test("a new unopened app produces one notice, and only once", async () => {
  await arrive("Fresh", [{ severity: "notable", title: "Records your screen" } as Finding]);
  const out = await raised(() => arrivals.scanArrivals());
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, "arrival");
  assert.equal(out[0].title, "Fresh hasn't been opened yet");
  assert.equal(out[0].body, "Teardown read it first: records your screen.");
  assert.equal(out[0].severity, "notable");
  assert.equal(out[0].target, "#/changes");

  assert.deepEqual(await raised(() => arrivals.scanArrivals()), []);
});

test("turning arrival notifications off silences a new app", async () => {
  await store.updateSettings({ notifyArrivals: false });
  await arrive("Silent");
  assert.deepEqual(await raised(() => arrivals.scanArrivals()), []);
});

const note = (title: string) => ({ kind: "update" as const, title, body: "", target: "#/changes", severity: "info" as const });

test("noticesSince returns only notices newer than the id, oldest first", async () => {
  const start = await n.latestNoticeId();
  const t0 = Date.now();
  for (const title of ["one", "two", "three"]) await n.notify(note(title));

  const all = await n.noticesSince(start);
  assert.deepEqual(all.map((x) => x.title), ["one", "two", "three"]);
  assert.deepEqual(all.map((x) => x.id), [start + 1, start + 2, start + 3]);
  assert.ok(all.every((x, i) => x.at >= (all[i - 1]?.at ?? t0)), "times follow id order");

  assert.deepEqual((await n.noticesSince(start + 2)).map((x) => x.title), ["three"]);
  assert.deepEqual(await n.noticesSince(start + 3), []);
  assert.equal(await n.latestNoticeId(), start + 3);
});

test("notices are saved to disk, and only the newest 200 are kept", async () => {
  for (let i = 0; i < 205; i++) await n.notify(note(`n${i}`));
  const saved = await store.readJson<{ id: number }[]>(paths.NOTICES_FILE, []);
  const latest = await n.latestNoticeId();
  assert.equal(saved.length, 200);
  assert.equal(saved[0].id, latest);
  assert.equal(saved[199].id, latest - 199);
  assert.equal((await n.noticesSince(0)).length, 200);
});
