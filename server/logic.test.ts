import { test } from "node:test";
import assert from "node:assert/strict";
import type { Fingerprint } from "../shared/types.js";
import { diff } from "./history.js";
import { appOf } from "./network.js";
import { cacheKey } from "./apps.js";
import { parsePlistXml, pool } from "./run.js";

function fp(over: Partial<Fingerprint> = {}): Fingerprint {
  return {
    path: "/Applications/Demo.app",
    name: "Demo",
    stamp: 1,
    takenAt: 1,
    stack: "native" as Fingerprint["stack"],
    stackLabel: "Swift",
    archs: ["arm64"],
    sizeBytes: 100_000_000,
    sandboxed: true,
    hardenedRuntime: true,
    sdks: [],
    permissions: [],
    entitlements: [],
    frameworks: [],
    npm: [],
    domains: [],
    ...over,
  };
}

test("diff reports nothing for identical fingerprints", () => {
  assert.deepEqual(diff(fp(), fp()), []);
});

test("diff flags a changed signing team as notable", () => {
  const out = diff(fp({ teamId: "AAA" }), fp({ teamId: "BBB" }));
  assert.equal(out.length, 1);
  assert.equal(out[0].severity, "notable");
  assert.match(out[0].title, /different developer/);
});

test("diff treats a new tracking SDK as notable and a removed one as good", () => {
  const sdk = { name: "Segment", category: "analytics" as const };
  const added = diff(fp(), fp({ sdks: [sdk] }));
  assert.equal(added[0].severity, "notable");
  assert.equal(added[0].title, "Added Segment");
  const removed = diff(fp({ sdks: [sdk] }), fp());
  assert.equal(removed[0].severity, "good");
  assert.equal(removed[0].title, "Removed Segment");
});

test("diff detects leaving the sandbox and sorts notable changes first", () => {
  const out = diff(fp({ sandboxed: true, archs: ["x86_64"] }), fp({ sandboxed: false, archs: ["arm64"] }));
  assert.deepEqual(out.map((c) => c.severity), ["notable", "good"]);
  assert.equal(out[0].title, "Left the App Sandbox");
});

test("diff ignores small size changes and reports large ones", () => {
  assert.deepEqual(diff(fp({ sizeBytes: 100_000_000 }), fp({ sizeBytes: 101_000_000 })), []);
  const out = diff(fp({ sizeBytes: 100_000_000 }), fp({ sizeBytes: 150_000_000 }));
  assert.equal(out[0].title, "50 MB bigger");
});

test("diff summarises long lists of new npm packages", () => {
  const npm = ["a", "b", "c", "d", "e", "f"].map((name) => ({ name, version: "1.0.0" }));
  const out = diff(fp(), fp({ npm }));
  assert.equal(out[0].title, "6 new npm packages");
  assert.equal(out[0].detail, "a, b, c, d and 2 more");
});

test("appOf attributes helper processes to the outermost app", () => {
  assert.equal(appOf("/Applications/Foo.app/Contents/Frameworks/Foo Helper.app/Contents/MacOS/Foo Helper"), "/Applications/Foo.app");
  assert.equal(appOf("/Applications/Foo.app"), "/Applications/Foo.app");
  assert.equal(appOf("/usr/bin/curl"), undefined);
});

test("cacheKey collapses non-alphanumeric runs into underscores", () => {
  assert.equal(cacheKey("/Applications/My App.app"), "_Applications_My_App_app");
});

test("parsePlistXml skips leading noise and returns undefined for bad input", () => {
  const xml = `junk\n<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleName</key><string>Demo</string></dict></plist>`;
  assert.deepEqual(parsePlistXml(xml), { CFBundleName: "Demo" });
  assert.equal(parsePlistXml("no xml here"), undefined);
});

test("pool preserves order and respects the concurrency limit", async () => {
  let active = 0;
  let peak = 0;
  const out = await pool([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.ok(peak <= 2);
});
