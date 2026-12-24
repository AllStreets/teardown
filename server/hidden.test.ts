// README: "You can hide any app from Teardown entirely, and it will leave that app and its data
// alone on every page." Each test hides Secret and checks one page, with Demo as the control.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(os.tmpdir(), "teardown-hidden-"));
const home = path.join(root, "home");
const data = path.join(root, "data");
const bin = path.join(root, "bin");
const appsDir = path.join(home, "Applications");
const agents = path.join(home, "Library", "LaunchAgents");
const demo = path.join(appsDir, "Demo.app");
const secret = path.join(appsDir, "Secret.app");

const write = (file: string, content: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const fake = (name: string, body: string) => {
  write(path.join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(path.join(bin, name), 0o755);
};
const cacheKey = (p: string) => p.replace(/[^A-Za-z0-9]+/g, "_");

// Two installed apps, with their reports already cached so nothing on this Mac is analysed.
for (const [app, name, bundleId] of [[demo, "Demo", "com.democo.demo"], [secret, "Secret", "com.secretco.secret"]]) {
  const info = path.join(app, "Contents", "Info.plist");
  write(info, "");
  const stamp = Math.round(statSync(info).mtimeMs);
  const report = { name, bundleId, path: app, archs: ["x86_64"], sizeBytes: 1000, findings: [], verdict: [], domains: [] };
  for (const kind of ["quick", "full"]) {
    write(path.join(data, "reports", `${kind}-${cacheKey(app)}.json`), JSON.stringify({ stamp, data: report }));
  }
  // Data each app keeps, dated long ago so both apps count as unused.
  const cache = path.join(home, "Library", "Caches", bundleId);
  mkdirSync(cache, { recursive: true });
  utimesSync(cache, new Date("2020-01-01"), new Date("2020-01-01"));
}

// Login items are written as XML; the fake plutil just prints the file.
const agent = (label: string, args: string[]) =>
  write(
    path.join(agents, `${label}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${label}</string>` +
      `<key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join("")}</array></dict></plist>`,
  );
agent("com.democo.helper", [`${demo}/Contents/MacOS/gone`]); // broken, the control
agent("com.secretco.helper", [`${secret}/Contents/MacOS/gone`]); // broken, inside the hidden app
agent("com.secretco.updater", ["/bin/echo"]); // tied to Secret only by its vendor
agent("org.other.opener", ["/bin/echo", secret]); // tied to Secret only by an argument

const socket = (pid: number) => `p${pid}\ncx\nf1\nPTCP\nn10.0.0.5:5000->203.0.113.${pid}:443\nTST=ESTABLISHED\n`;
write(path.join(root, "lsof.txt"), socket(10) + socket(20));
write(path.join(root, "ps.txt"), `10 ${demo}/Contents/MacOS/Demo\n20 ${secret}/Contents/MacOS/Secret\n`);
fake("lsof", `cat '${path.join(root, "lsof.txt")}'`);
// The live view asks ps for process ids; cleanup asks only what is running, and here nothing is.
fake("ps", `case "$*" in *pid=*) cat '${path.join(root, "ps.txt")}';; esac`);
fake("plutil", `cat "$5"`);
fake("du", `printf '50000\\t%s\\n' "$2"`);
fake("mdls", "exit 1");
fake("launchctl", "exit 1");
fake("xattr", "echo '0081;5f5e1000;Safari;x'"); // every app: downloaded, never opened

write(path.join(data, "settings.json"), JSON.stringify({ hiddenApps: [secret], notifyArrivals: false }));
write(
  path.join(data, "changes.json"),
  JSON.stringify([demo, secret].map((p, i) => ({ id: `c${i}`, path: p, name: path.basename(p, ".app"), detectedAt: i, changes: [] }))),
);

process.env.HOME = home;
process.env.TEARDOWN_DATA = data;
process.env.PATH = `${bin}:${process.env.PATH}`;

// Imported after HOME and the data folder are set, since modules read them on load.
const { findApps, LOCATIONS } = await import("./apps.js");
const { visibleChanges } = await import("./history.js");
const { liveConnections } = await import("./network.js");
const { cachedScan } = await import("./cleanup.js");
const { deps, readGrants } = await import("./permissions.js");
const startup = await import("./startup.js");
const arriving = await import("./arrivals.js");
const { updateSettings } = await import("./store.js");

LOCATIONS.splice(0, LOCATIONS.length, [appsDir, "applications"]);
startup.PLACES.splice(0, startup.PLACES.length, [agents, "user"]);
arriving.PLACES.splice(0, arriving.PLACES.length, appsDir);

// Both apps have been granted the camera; Secret also has a grant recorded by file path.
const grant = (client: string, client_type: number) => ({ service: "kTCCServiceCamera", client, client_type, auth_value: 2, last_modified: 1 });
const rows = [grant("com.democo.demo", 0), grant("com.secretco.secret", 0), grant(`${secret}/Contents/MacOS/Secret`, 1)];
// The system database, under /Library, is empty; the user's holds the grants.
deps.run = async (_cmd, args) => ({ ok: true, stderr: "", stdout: args.some((a) => a.startsWith("/Library/")) ? "[]" : JSON.stringify(rows) });

// True when anything in a page's output points at the hidden app, by path, name or bundle id.
const mentionsSecret = (output: unknown) => /secret/i.test(JSON.stringify(output));

test("apps leaves out a hidden app", async () => {
  assert.deepEqual((await findApps()).map((a) => a.path), [demo]);
});

test("changes leaves out a hidden app", async () => {
  assert.deepEqual((await visibleChanges()).map((e) => e.path), [demo]);
});

test("live leaves out a hidden app", async () => {
  const snap = await liveConnections();
  assert.deepEqual(snap.apps.map((a) => a.path), [demo]);
  assert.equal(mentionsSecret(snap), false);
});

test("cleanup leaves out a hidden app, its data and its broken login items", async () => {
  const { items } = await cachedScan(true);
  // Intel-only apps are only reported on Apple silicon.
  const categories = ["caches", "stale-apps", "broken-login-items", ...(process.arch === "arm64" ? ["intel-only"] : [])];
  for (const category of categories) {
    assert.ok(items.some((i) => i.category === category && /demo/i.test(i.path)), `control: Demo in ${category}`);
  }
  assert.equal(mentionsSecret(items), false);
});

test("permissions leaves out a hidden app", async () => {
  const report = await readGrants();
  assert.deepEqual(report.grants.map((g) => g.app?.path), [demo]);
  assert.equal(mentionsSecret(report), false);
});

test("startup leaves out a hidden app's login items", async () => {
  const items = await startup.listStartup();
  assert.deepEqual(items.map((i) => i.label), ["com.democo.helper"]);
  assert.equal(mentionsSecret(items), false);
});

test("arrivals leaves out a hidden app", async () => {
  assert.deepEqual((await arriving.scanArrivals()).map((a) => a.path), [demo]);
  assert.deepEqual((await arriving.arrivals()).map((a) => a.path), [demo]);
});

test("hiding an app takes effect on results already cached", async () => {
  await updateSettings({ hiddenApps: [] });
  await arriving.scanArrivals();
  assert.ok(mentionsSecret((await cachedScan()).items), "control: Secret is in cleanup while visible");
  assert.ok(mentionsSecret(await arriving.arrivals()), "control: Secret is in arrivals while visible");

  await updateSettings({ hiddenApps: [secret] });
  assert.equal(mentionsSecret((await cachedScan()).items), false);
  assert.equal(mentionsSecret(await arriving.arrivals()), false);
  await assert.rejects(arriving.openArrival(secret), /isn't waiting/);
});
