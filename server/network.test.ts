import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Canned `lsof -F pcPnT` and `ps` output, served by fake binaries placed first on PATH.
const LSOF = [
  "p100",
  "cMain",
  "f10",
  "PTCP",
  "n10.0.0.5:50000->203.0.113.10:443",
  "TST=ESTABLISHED",
  "f11",
  "PTCP",
  "n10.0.0.5:50001->203.0.113.10:443", // same endpoint: collapses into one row
  "TST=ESTABLISHED",
  "f12",
  "PTCP",
  "n10.0.0.5:50002->203.0.113.99:443", // not in the app's code
  "TST=ESTABLISHED",
  "f13",
  "PTCP",
  "n127.0.0.1:50003->127.0.0.1:8080", // loopback: skipped
  "TST=ESTABLISHED",
  "f14",
  "PTCP",
  "n*:7000",
  "TST=LISTEN",
  "p101", // helper inside the same bundle
  "cHelper",
  "f20",
  "PTCP",
  "n10.0.0.5:50010->203.0.113.10:8443",
  "TST=ESTABLISHED",
  "p200", // hidden app
  "cSecret",
  "f30",
  "PTCP",
  "n10.0.0.5:50020->203.0.113.50:443",
  "TST=ESTABLISHED",
  "p300", // not inside any .app
  "cdaemon",
  "f40",
  "PTCP",
  "n10.0.0.5:50030->203.0.113.60:443",
  "TST=ESTABLISHED",
  "",
].join("\n");

const PS = [
  "  100 /Applications/Demo.app/Contents/MacOS/Demo",
  "  101 /Applications/Demo.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper",
  "  200 /Applications/Secret.app/Contents/MacOS/Secret",
  "  300 /usr/sbin/daemon",
  "",
].join("\n");

const root = mkdtempSync(path.join(os.tmpdir(), "teardown-net-"));
const bin = path.join(root, "bin");
const data = path.join(root, "data");
mkdirSync(bin);
mkdirSync(path.join(data, "reports"), { recursive: true });
writeFileSync(path.join(root, "lsof.txt"), LSOF);
writeFileSync(path.join(root, "ps.txt"), PS);
for (const [name, file] of [["lsof", "lsof.txt"], ["ps", "ps.txt"]]) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\ncat '${path.join(root, file)}'\n`);
  chmodSync(path.join(bin, name), 0o755);
}
writeFileSync(path.join(data, "settings.json"), JSON.stringify({ hiddenApps: ["/Applications/Secret.app"] }));

// Demo's code mentions 203.0.113.10 (IP literals resolve to themselves, so no network is needed).
const cacheKey = (app: string) => app.replace(/[^A-Za-z0-9]+/g, "_");
writeFileSync(
  path.join(data, "reports", `full-${cacheKey("/Applications/Demo.app")}.json`),
  JSON.stringify({ data: { name: "Demo", domains: [{ host: "203.0.113.10" }] } }),
);

process.env.TEARDOWN_DATA = data;
process.env.PATH = `${bin}:${process.env.PATH}`;

test("live view maps sockets to apps and classifies announced vs unannounced", async () => {
  const { liveConnections } = await import("./network.js");
  const snap = await liveConnections();

  // Hidden app and non-app process are dropped; helper is folded into Demo.
  assert.deepEqual(snap.apps.map((a) => a.path), ["/Applications/Demo.app"]);
  const demo = snap.apps[0];
  assert.equal(demo.name, "Demo");
  assert.deepEqual(demo.pids.sort(), [100, 101]);
  assert.deepEqual(demo.listening, ["TCP port 7000"]);
  assert.equal(demo.mentionedTotal, 1);

  // Loopback skipped; duplicate sockets collapsed: 3 distinct remote endpoints.
  const byKey = new Map(demo.connections.map((c) => [`${c.remote}:${c.port}`, c]));
  assert.equal(demo.connections.length, 3);
  assert.ok(!byKey.has("127.0.0.1:8080"));

  // Announced: address resolves from a domain in the app's own code.
  assert.equal(byKey.get("203.0.113.10:443")?.mentioned, true);
  assert.equal(byKey.get("203.0.113.10:443")?.host, "203.0.113.10");
  assert.equal(byKey.get("203.0.113.10:8443")?.mentioned, true);
  assert.equal(byKey.get("203.0.113.10:8443")?.process, "Helper");

  // Unannounced: not in the app's code.
  assert.equal(byKey.get("203.0.113.99:443")?.mentioned, false);
});
