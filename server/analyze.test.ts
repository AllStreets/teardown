import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectStack, parsePermissions, parseSigning, type Basics } from "./analyze.js";
import { parsePlistXml } from "./run.js";

// Fake .app bundles built on disk. detectStack only reads the bundle layout and the
// link list, so no real Mach-O is needed.
let root: string;

async function makeApp(name: string, dirs: string[], files: string[] = []): Promise<string> {
  const app = path.join(root, `${name}.app`);
  for (const d of dirs) await fs.mkdir(path.join(app, "Contents", d), { recursive: true });
  for (const f of files) {
    await fs.mkdir(path.dirname(path.join(app, "Contents", f)), { recursive: true });
    await fs.writeFile(path.join(app, "Contents", f), "");
  }
  return app;
}

async function basicsFor(app: string, over: Partial<Basics> = {}): Promise<Basics> {
  const frameworks = await fs.readdir(path.join(app, "Contents", "Frameworks")).catch(() => [] as string[]);
  return {
    app, contents: path.join(app, "Contents"), name: path.basename(app, ".app"),
    info: {}, frameworks, links: [], archs: [], markers: new Set(), ...over,
  };
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "teardown-fixtures-"));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test("Electron: framework and app.asar give the Electron stack with JavaScript", async () => {
  const app = await makeApp("ElectronDemo", ["Frameworks/Electron Framework.framework"], ["Resources/app.asar"]);
  const r = await detectStack(await basicsFor(app));
  assert.equal(r.stack, "electron");
  assert.equal(r.detections[0].label, "Electron");
  assert.deepEqual(r.detections[0].evidence, ["Contents/Frameworks/Electron Framework.framework", "Contents/Resources/app.asar"]);
  assert.ok(r.languages.some((l) => l.label === "JavaScript"));
  assert.equal(r.engineDir, path.join(app, "Contents", "Frameworks", "Electron Framework.framework"));
});

test("Flutter: FlutterMacOS.framework gives the Flutter stack with Dart", async () => {
  const app = await makeApp("FlutterDemo", ["Frameworks/FlutterMacOS.framework", "Frameworks/App.framework"]);
  const r = await detectStack(await basicsFor(app));
  assert.equal(r.stack, "flutter");
  assert.equal(r.detections[0].label, "Flutter");
  assert.deepEqual(r.detections[0].evidence, ["Contents/Frameworks/FlutterMacOS.framework"]);
  assert.ok(r.languages.some((l) => l.label === "Dart"));
});

test("Native Swift: SwiftUI and Swift runtime links give the swiftui stack", async () => {
  const app = await makeApp("SwiftDemo", ["MacOS"]);
  const links = [
    "/System/Library/Frameworks/SwiftUI.framework/Versions/A/SwiftUI",
    "/usr/lib/swift/libswiftCore.dylib",
    "/usr/lib/libobjc.A.dylib",
  ];
  const r = await detectStack(await basicsFor(app, { links }));
  assert.equal(r.stack, "swiftui");
  assert.deepEqual(r.languages.map((l) => l.label), ["Swift", "Objective-C"]);
});

test("Native AppKit without Swift is objc; nothing recognisable is unknown", async () => {
  const appkit = await makeApp("AppKitDemo", ["MacOS"]);
  const a = await detectStack(await basicsFor(appkit, { links: ["/System/Library/Frameworks/AppKit.framework/Versions/C/AppKit"] }));
  assert.equal(a.stack, "objc");
  const empty = await makeApp("EmptyDemo", ["MacOS"]);
  assert.equal((await detectStack(await basicsFor(empty))).stack, "unknown");
});

test("Go and Rust markers with WebKit give a web view stack", async () => {
  const app = await makeApp("WebViewDemo", ["MacOS"]);
  const links = ["/System/Library/Frameworks/WebKit.framework/Versions/A/WebKit"];
  const rust = await detectStack(await basicsFor(app, { links, markers: new Set(["rust"]) }));
  assert.equal(rust.stack, "webview");
  assert.ok(rust.languages.some((l) => l.label === "Rust"));
  const go = await detectStack(await basicsFor(app, { links, markers: new Set(["go"]) }));
  assert.equal(go.stack, "webview");
  assert.ok(go.languages.some((l) => l.label === "Go"));
});

test("parseSigning reads hardened runtime from the codesign flags", () => {
  const hardened = parseSigning([
    "Identifier=com.example.demo",
    "CodeDirectory v=20500 size=1000 flags=0x10000(runtime) hashes=30+7 location=embedded",
    "Authority=Developer ID Application: Example (ABCDE12345)",
    "Timestamp=Jan 2, 2026 at 10:00:00",
    "TeamIdentifier=ABCDE12345",
  ].join("\n"));
  assert.equal(hardened.signed, true);
  assert.equal(hardened.hardenedRuntime, true);
  assert.equal(hardened.adhoc, false);
  assert.equal(hardened.teamId, "ABCDE12345");
  assert.equal(hardened.authority, "Developer ID Application: Example (ABCDE12345)");

  const plain = parseSigning("Identifier=com.example.demo\nCodeDirectory v=20400 size=900 flags=0x0(none) hashes=30+7\nTeamIdentifier=ABCDE12345");
  assert.equal(plain.signed, true);
  assert.equal(plain.hardenedRuntime, false);

  const adhoc = parseSigning("Identifier=a\nCodeDirectory v=20400 flags=0x20002(adhoc,linker-signed)\nSignature=adhoc\nTeamIdentifier=not set");
  assert.equal(adhoc.adhoc, true);
  assert.equal(adhoc.hardenedRuntime, false);
  assert.equal(adhoc.teamId, undefined);

  const unsigned = parseSigning("/tmp/Demo.app: code object is not signed at all");
  assert.equal(unsigned.signed, false);
  assert.equal(unsigned.hardenedRuntime, false);
});

test("parsePermissions turns usage descriptions from an Info.plist into ordered prompts", () => {
  const info = parsePlistXml(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Demo</string>
  <key>NSLocationUsageDescription</key><string>To show nearby places.</string>
  <key>NSMicrophoneUsageDescription</key><string>To record voice notes.</string>
  <key>NSCameraUsageDescription</key><string>To scan documents.</string>
  <key>NSFakeThingUsageDescription</key><integer>3</integer>
</dict></plist>`)!;
  const perms = parsePermissions(info);
  assert.deepEqual(perms.map((p) => p.key), ["NSCameraUsageDescription", "NSMicrophoneUsageDescription", "NSLocationUsageDescription"]);
  assert.equal(perms[0].label, "Camera");
  assert.equal(perms[0].reason, "To scan documents.");
  assert.equal(perms[1].label, "Microphone");
  assert.deepEqual(parsePermissions({ CFBundleName: "Quiet" }), []);
});
