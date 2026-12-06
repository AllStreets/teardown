import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

// The run helper shells out, so instead of touching the real machine we put fake `cp`, `ps`,
// `touch` and `osascript` first on PATH. They log every call; the copy can be made to fail.
// HOME and TEARDOWN_DATA point at a temp directory, so the Trash and the version store are fake too.
let root: string;
let home: string;
let apps: string;
let calls: string;
let oldEnv: Record<string, string | undefined>;
let v: typeof import("./versions.js");

const read = (p: string) => fs.readFile(p, "utf8");
const exists = (p: string) => fs.access(p).then(() => true, () => false);
const logged = async () => (await read(calls).catch(() => "")).split("\n").filter(Boolean);

async function makeApp(name: string, version: string) {
  const app = path.join(apps, `${name}.app`);
  await fs.rm(app, { recursive: true, force: true });
  await fs.mkdir(path.join(app, "Contents"), { recursive: true });
  await fs.writeFile(path.join(app, "Contents", "version.txt"), version);
  return app;
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "teardown-versions-"));
  home = path.join(root, "home");
  apps = path.join(root, "Applications");
  calls = path.join(root, "calls.log");
  const bin = path.join(root, "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(apps, { recursive: true });
  const script = (body: string) => `#!/bin/sh\n${body}\n`;
  await fs.writeFile(
    path.join(bin, "cp"),
    script(`echo "cp $*" >> "${calls}"\nif [ -e "${root}/fail-cp" ]; then echo "disk full" >&2; exit 1; fi\nexec /bin/cp -R -p "$4" "$5"`),
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(bin, "ps"), script(`cat "${root}/ps.out" 2>/dev/null; exit 0`), { mode: 0o755 });
  await fs.writeFile(path.join(bin, "touch"), script(`echo "touch $*" >> "${calls}"`), { mode: 0o755 });
  await fs.writeFile(path.join(bin, "osascript"), script(`echo "osascript $*" >> "${calls}"`), { mode: 0o755 });

  oldEnv = { HOME: process.env.HOME, PATH: process.env.PATH, TEARDOWN_DATA: process.env.TEARDOWN_DATA };
  process.env.HOME = home;
  process.env.TEARDOWN_DATA = path.join(root, "data");
  process.env.PATH = `${bin}:${process.env.PATH}`;
  v = await import("./versions.js");
});

after(async () => {
  for (const [k, val] of Object.entries(oldEnv)) {
    if (val === undefined) delete process.env[k];
    else process.env[k] = val;
  }
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await fs.rm(calls, { force: true });
  await fs.rm(path.join(root, "fail-cp"), { force: true });
  await fs.rm(path.join(root, "ps.out"), { force: true });
  await fs.rm(path.join(root, "data"), { recursive: true, force: true });
  await fs.rm(path.join(home, ".Trash"), { recursive: true, force: true });
});

test("saveVersion clones the app with cp -c and records it", async () => {
  const app = await makeApp("Alpha", "1.0");
  await v.saveVersion(app, "1.0", 100);
  const cp = (await logged()).filter((l) => l.startsWith("cp "));
  assert.equal(cp.length, 1);
  assert.match(cp[0], /^cp -c -R -p .*Alpha\.app .*\.teardownversion$/);
  const list = await v.listVersions(app);
  assert.equal(list.length, 1);
  assert.equal(list[0].version, "1.0");
  assert.equal(await read(path.join(list[0].path, "Contents", "version.txt")), "1.0");
});

test("saveVersion leaves nothing behind when the clone fails", async () => {
  const app = await makeApp("Beta", "1.0");
  await fs.writeFile(path.join(root, "fail-cp"), "");
  await v.saveVersion(app, "1.0", 100);
  assert.deepEqual(await v.listVersions(app), []);
});

test("rollback restores the clone and sends the newer app to the Trash", async () => {
  const app = await makeApp("Gamma", "1.0");
  await v.saveVersion(app, "1.0", 100);
  const [saved] = await v.listVersions(app);
  // The app updates in place.
  await fs.writeFile(path.join(app, "Contents", "version.txt"), "2.0");

  const result = await v.rollback(app, saved.savedAt);

  assert.equal(result.version, "1.0");
  assert.equal(await read(path.join(app, "Contents", "version.txt")), "1.0", "app is back on the saved version");
  const trashed = path.join(home, ".Trash", "Gamma.app");
  assert.equal(await read(path.join(trashed, "Contents", "version.txt")), "2.0", "newer version is in the Trash");
  assert.equal(await exists(path.join(apps, "Gamma (restoring).app")), false, "staging copy is gone");
  assert.equal(await exists(saved.path), true, "the saved clone is kept");

  const log = await logged();
  const restore = log.filter((l) => l.startsWith("cp ")).pop()!;
  assert.ok(restore.includes(saved.path) && restore.includes("Gamma (restoring).app"), restore);
  assert.ok(log.includes(`touch ${app}`));
});

test("rollback does not touch the app when the restore copy fails", async () => {
  const app = await makeApp("Delta", "1.0");
  await v.saveVersion(app, "1.0", 100);
  const [saved] = await v.listVersions(app);
  await fs.writeFile(path.join(app, "Contents", "version.txt"), "2.0");
  await fs.writeFile(path.join(root, "fail-cp"), "");

  await assert.rejects(v.rollback(app, saved.savedAt), /Couldn't restore the saved copy: disk full/);

  assert.equal(await read(path.join(app, "Contents", "version.txt")), "2.0");
  assert.equal(await exists(path.join(home, ".Trash", "Delta.app")), false);
});

test("rollback removes the staged copy and keeps the app when the Trash step fails", async () => {
  const app = await makeApp("Epsilon", "1.0");
  await v.saveVersion(app, "1.0", 100);
  const [saved] = await v.listVersions(app);
  await fs.writeFile(path.join(app, "Contents", "version.txt"), "2.0");
  // A file where the Trash folder should be makes the move fail with a non-permission error.
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(home, ".Trash"), "not a folder");

  await assert.rejects(v.rollback(app, saved.savedAt));

  assert.equal(await read(path.join(app, "Contents", "version.txt")), "2.0");
  assert.equal(await exists(path.join(apps, "Epsilon (restoring).app")), false);
});

test("rollback refuses when the app is running or the version is gone", async () => {
  const app = await makeApp("Zeta", "1.0");
  await v.saveVersion(app, "1.0", 100);
  const [saved] = await v.listVersions(app);

  await assert.rejects(v.rollback(app, saved.savedAt + 1), /isn't saved anymore/);

  await fs.writeFile(path.join(root, "ps.out"), `${app}/Contents/MacOS/Zeta\n`);
  await assert.rejects(v.rollback(app, saved.savedAt), /Quit the app first/);
  assert.equal(await exists(path.join(home, ".Trash", "Zeta.app")), false);
  assert.equal((await logged()).filter((l) => l.startsWith("cp ")).length, 1, "no restore copy was made");
});
