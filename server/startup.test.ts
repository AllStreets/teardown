import { after, test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listStartup, toggleStartup, type StartupDeps } from "./startup.js";

// Nothing here touches launchctl or osascript: the runner is faked and the
// launch folders are temporary ones.
const UID = process.getuid?.() ?? 501;
const GUI = `gui/${UID}`;
const tmp: string[] = [];
after(() => Promise.all(tmp.map((d) => fs.rm(d, { recursive: true, force: true }))));

type Scope = "user" | "system-agent" | "system-daemon";
interface Fixture {
  scope: Scope;
  file: string;
  plist: Record<string, unknown>;
}

// A pretend Mac that remembers which labels are loaded and which are disabled.
async function fakeMac(fixtures: Fixture[], opts: { loaded?: string[]; disabled?: Record<string, string[]>; adminError?: string } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "teardown-startup-"));
  tmp.push(root);
  const places: [string, Scope][] = (["user", "system-agent", "system-daemon"] as const).map((s) => [path.join(root, s), s]);
  const plists = new Map<string, Record<string, unknown>>();
  for (const [dir] of places) await fs.mkdir(dir);
  for (const f of fixtures) {
    const file = path.join(root, f.scope, f.file);
    await fs.writeFile(file, "");
    plists.set(file, f.plist);
  }

  const loaded = new Set(opts.loaded ?? []);
  const disabled = new Map(Object.entries(opts.disabled ?? {}).map(([d, l]) => [d, new Set(l)]));
  const calls: { cmd: string; args: string[] }[] = [];
  const labelOf = (file: string) => String(plists.get(file)?.Label);
  const done = (ok = true, stdout = "", stderr = "") => ({ ok, stdout, stderr });

  const deps: StartupDeps = {
    places,
    findApps: async () => [],
    getQuick: async () => {
      throw new Error("no apps");
    },
    readPlist: async (file) => plists.get(file),
    run: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "osascript") return opts.adminError ? done(false, "", opts.adminError) : done();
      const [verb, target, file] = args;
      const [dom, label] = [target.slice(0, target.lastIndexOf("/")), target.slice(target.lastIndexOf("/") + 1)];
      if (verb === "print-disabled") return done(true, [...(disabled.get(target) ?? [])].map((l) => `\t"${l}" => disabled`).join("\n"));
      if (verb === "print") return done(loaded.has(label));
      if (verb === "disable") disabled.set(dom, (disabled.get(dom) ?? new Set()).add(label));
      if (verb === "enable") disabled.get(dom)?.delete(label);
      if (verb === "bootout") loaded.delete(labelOf(file));
      if (verb === "bootstrap") loaded.add(labelOf(file));
      return done();
    },
  };
  // The commands that change something, leaving out the read-only probes.
  const changes = () => calls.filter((c) => !c.args[0].startsWith("print"));
  const file = (scope: Scope, name: string) => path.join(root, scope, name);
  return { deps, calls, changes, file };
}

const agent = (scope: Scope, label: string, extra: Record<string, unknown> = {}): Fixture => ({
  scope,
  file: `${label}.plist`,
  plist: { Label: label, Program: process.execPath, ...extra },
});

test("lists all three launch folders, user items first, with running and keep-alive", async () => {
  const mac = await fakeMac(
    [
      agent("system-daemon", "com.acme.daemon", { KeepAlive: { SuccessfulExit: false } }),
      agent("system-agent", "com.acme.agent", { RunAtLoad: true }),
      agent("user", "com.zed.helper"),
      { scope: "user", file: "notes.txt", plist: {} },
      agent("user", "com.allstreets.teardown.launcher"),
    ],
    { loaded: ["com.acme.daemon"] },
  );
  const items = await listStartup(mac.deps);
  assert.deepEqual(
    items.map((i) => [i.label, i.scope, i.loaded, i.keepAlive, i.runAtLoad]),
    [
      ["com.zed.helper", "user", false, false, false],
      ["com.acme.agent", "system-agent", false, false, true],
      ["com.acme.daemon", "system-daemon", true, true, false],
    ],
  );
  const probes = mac.calls.filter((c) => c.args[0] === "print").map((c) => c.args[1]);
  assert.deepEqual(probes.sort(), [`${GUI}/com.acme.agent`, `${GUI}/com.zed.helper`, "system/com.acme.daemon"]);
});

test("names the owning app from the program's path", async () => {
  const mac = await fakeMac([agent("user", "org.example.updater", { Program: "/Applications/Example.app/Contents/MacOS/updater" })]);
  mac.deps.findApps = async () => [{ name: "Example", path: "/Applications/Example.app" }] as Awaited<ReturnType<StartupDeps["findApps"]>>;
  const [item] = await listStartup(mac.deps);
  assert.deepEqual(item.app, { name: "Example", path: "/Applications/Example.app" });
});

test("detects a missing program, from Program or ProgramArguments", async () => {
  const gone = path.join(os.tmpdir(), "teardown-no-such-program");
  const mac = await fakeMac([
    agent("user", "a.gone", { Program: gone }),
    agent("user", "b.gone-args", { Program: undefined, ProgramArguments: [gone, "--flag"] }),
    agent("user", "c.present"),
    agent("user", "d.on-path", { Program: "teardown-no-such-program" }),
    agent("user", "e.no-program", { Program: undefined }),
  ]);
  const items = await listStartup(mac.deps);
  assert.deepEqual(
    items.map((i) => [i.label, i.missing]),
    [
      ["a.gone", true],
      ["b.gone-args", true],
      ["c.present", false],
      // A bare name is looked up on PATH by launchd, so it isn't called missing.
      ["d.on-path", false],
      ["e.no-program", false],
    ],
  );
});

test("detects disabled items from their own domain's list or the plist", async () => {
  const mac = await fakeMac(
    [
      agent("user", "a.user-off"),
      agent("user", "b.plist-off", { Disabled: true }),
      agent("user", "c.only-off-in-system"),
      agent("system-agent", "d.agent-off"),
      agent("system-daemon", "e.daemon-off"),
      agent("system-daemon", "f.only-off-in-gui"),
    ],
    {
      disabled: {
        [GUI]: ["a.user-off", "d.agent-off", "f.only-off-in-gui"],
        system: ["c.only-off-in-system", "e.daemon-off"],
      },
    },
  );
  const items = await listStartup(mac.deps);
  assert.deepEqual(
    items.filter((i) => i.disabled).map((i) => i.label),
    ["a.user-off", "b.plist-off", "d.agent-off", "e.daemon-off"],
  );
});

test("reads both spellings launchctl uses for a disabled item", async () => {
  const mac = await fakeMac([agent("user", "a.old"), agent("user", "b.new"), agent("user", "c.enabled")]);
  const fake = mac.deps.run;
  mac.deps.run = async (cmd, args, timeout) =>
    args[0] === "print-disabled"
      ? { ok: true, stderr: "", stdout: '"a.old" => true\n"b.new" => disabled\n"c.enabled" => enabled\n' }
      : fake(cmd, args, timeout);
  const items = await listStartup(mac.deps);
  assert.deepEqual(items.map((i) => i.disabled), [true, true, false]);
});

test("toggling a user item off and on runs reversing launchctl commands", async () => {
  const mac = await fakeMac([agent("user", "com.acme.helper")], { loaded: ["com.acme.helper"] });
  const file = mac.file("user", "com.acme.helper.plist");
  await listStartup(mac.deps);

  const off = await toggleStartup(file, false, mac.deps);
  assert.deepEqual(mac.changes(), [
    { cmd: "launchctl", args: ["bootout", GUI, file] },
    { cmd: "launchctl", args: ["disable", `${GUI}/com.acme.helper`] },
  ]);
  assert.deepEqual([off?.loaded, off?.disabled], [false, true]);

  mac.calls.length = 0;
  const on = await toggleStartup(file, true, mac.deps);
  assert.deepEqual(mac.changes(), [
    { cmd: "launchctl", args: ["enable", `${GUI}/com.acme.helper`] },
    { cmd: "launchctl", args: ["bootstrap", GUI, file] },
  ]);
  assert.deepEqual([on?.loaded, on?.disabled], [true, false]);
});

for (const [scope, dom] of [
  ["system-agent", GUI],
  ["system-daemon", "system"],
] as const) {
  test(`toggling a ${scope} item goes through the administrator prompt, both ways`, async () => {
    const mac = await fakeMac([agent(scope, "com.acme.svc")]);
    const file = mac.file(scope, "com.acme.svc.plist");
    await listStartup(mac.deps);
    const prompt = (script: string) => [
      { cmd: "osascript", args: ["-e", `do shell script ${JSON.stringify(script)} with administrator privileges`] },
    ];

    await toggleStartup(file, false, mac.deps);
    assert.deepEqual(mac.changes(), prompt(`/bin/launchctl 'bootout' '${dom}' '${file}'; /bin/launchctl 'disable' '${dom}/com.acme.svc'; true`));

    mac.calls.length = 0;
    await toggleStartup(file, true, mac.deps);
    assert.deepEqual(mac.changes(), prompt(`/bin/launchctl 'enable' '${dom}/com.acme.svc'; /bin/launchctl 'bootstrap' '${dom}' '${file}'; true`));
  });
}

test("a plist path with a quote in it stays one shell argument in the admin script", async () => {
  const mac = await fakeMac([{ scope: "system-daemon", file: "it's; here.plist", plist: { Label: "com.acme.quoted" } }]);
  const file = mac.file("system-daemon", "it's; here.plist");
  await listStartup(mac.deps);
  await toggleStartup(file, false, mac.deps);
  const script = mac.changes()[0].args[1];
  assert.ok(script.includes(JSON.stringify(`'${file.replace("'", "'\\''")}'`).slice(1, -1)), script);
});

test("a cancelled or refused password prompt is reported", async () => {
  for (const [stderr, message] of [
    ["execution error: User canceled. (-128)", "Cancelled."],
    ["execution error: not allowed\n", "execution error: not allowed"],
    ["", "macOS refused."],
  ]) {
    const mac = await fakeMac([agent("system-daemon", "com.acme.svc")]);
    const fake = mac.deps.run;
    mac.deps.run = async (cmd, args, timeout) => (cmd === "osascript" ? { ok: false, stdout: "", stderr } : fake(cmd, args, timeout));
    await listStartup(mac.deps);
    await assert.rejects(toggleStartup(mac.file("system-daemon", "com.acme.svc.plist"), false, mac.deps), { message });
  }
});

test("refuses paths that weren't listed and unusual names, running nothing", async () => {
  const mac = await fakeMac([agent("user", "bad name; rm")]);
  await listStartup(mac.deps);
  await assert.rejects(toggleStartup("/etc/passwd", false, mac.deps), /List startup items again/);
  await assert.rejects(toggleStartup(mac.file("user", "bad name; rm.plist"), false, mac.deps), /unusual name/);
  assert.deepEqual(mac.changes(), []);
});
