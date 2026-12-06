import { test } from "node:test";
import assert from "node:assert/strict";
import type { Fingerprint } from "../shared/types.js";
import { diff } from "./history.js";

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

test("diff reports a new analytics SDK as notable", () => {
  const sdk = { name: "Mixpanel", category: "analytics" } as Fingerprint["sdks"][number];
  const out = diff(fp(), fp({ sdks: [sdk] }));
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Added Mixpanel");
  assert.equal(out[0].severity, "notable");
});

for (const label of ["Camera", "Microphone", "Location"]) {
  test(`diff reports a new ${label.toLowerCase()} permission as notable`, () => {
    const out = diff(fp(), fp({ permissions: [{ label, reason: "To do things" }] as Fingerprint["permissions"] }));
    assert.equal(out.length, 1);
    assert.equal(out[0].title, `Can now ask for ${label.toLowerCase()}`);
    assert.equal(out[0].severity, "notable");
  });
}

test("diff reports a signer change as notable", () => {
  const out = diff(fp({ teamId: "AAA111" }), fp({ teamId: "BBB222" }));
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Signed by a different developer");
  assert.equal(out[0].severity, "notable");
  assert.match(out[0].detail ?? "", /AAA111.*BBB222/);
});

test("diff reports a dropped sandbox as notable", () => {
  const out = diff(fp({ sandboxed: true }), fp({ sandboxed: false }));
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Left the App Sandbox");
  assert.equal(out[0].severity, "notable");
});

test("diff reports hardened runtime being switched off as notable", () => {
  const out = diff(fp({ hardenedRuntime: true }), fp({ hardenedRuntime: false }));
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Hardened runtime switched off");
  assert.equal(out[0].severity, "notable");
});
