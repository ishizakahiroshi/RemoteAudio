// Tests for the npm launcher (bin/audioremote.js) — the primary install channel.
//
// The end-to-end cases use `process.execPath` (node itself) as a stand-in native
// binary via AUDIOREMOTE_BINARY_PATH, so they need no fixtures and run on any
// platform, including a Linux CI runner where the real .exe cannot execute.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MissingNativePackage,
  PLATFORM_PACKAGES,
  UnsupportedPlatform,
  launchResident,
  parseReport,
  platformKey,
  resolveBinary,
  startsResidentApp,
} from "../bin/audioremote.js";

const here = dirname(fileURLToPath(import.meta.url));
const launcher = join(here, "..", "bin", "audioremote.js");

/** Run the launcher itself, with a fake native binary. */
function runLauncher(args, binaryPath) {
  return spawnSync(process.execPath, [launcher, ...args], {
    encoding: "utf8",
    env: { ...process.env, AUDIOREMOTE_BINARY_PATH: binaryPath },
  });
}

test("the platform map matches the published package names", () => {
  assert.deepEqual(Object.keys(PLATFORM_PACKAGES), ["win32-x64"]);
  assert.deepEqual(PLATFORM_PACKAGES["win32-x64"], [
    "@ishizakahiroshi/audioremote-win32-x64",
    "RemoteAudio.exe",
  ]);
});

test("the root package pins every platform package at its own version", () => {
  // An exact pin left one version behind installs the old binary — since v0.2
  // renamed it, one the launcher cannot even find.
  const root = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
  for (const [key, [name]] of Object.entries(PLATFORM_PACKAGES)) {
    assert.equal(root.optionalDependencies?.[name], root.version, `${name} pin`);
    const platform = JSON.parse(
      readFileSync(join(here, "..", "npm", "platforms", key, "package.json"), "utf8"),
    );
    assert.equal(platform.name, name);
    assert.equal(platform.version, root.version, `${name} version`);
  }
});

test("both command names the docs use are installed", () => {
  // README, the tray and the welcome text all say `RemoteAudio …`; npm only
  // links the root package's bins, not the platform package's.
  const root = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
  assert.equal(root.bin.audioremote, "bin/audioremote.js");
  assert.equal(root.bin.RemoteAudio, "bin/audioremote.js");
});

test("the native binary is not started hidden", () => {
  // SW_HIDE on a GUI-subsystem exe hides its first window: the welcome
  // dialog, or the console `setup` asks its questions in.
  const source = readFileSync(launcher, "utf8");
  assert.doesNotMatch(source, /windowsHide\s*:\s*true/);
});

test("platformKey joins platform and arch the way the map is keyed", () => {
  assert.equal(platformKey("win32", "x64"), "win32-x64");
  assert.equal(platformKey("linux", "arm64"), "linux-arm64");
});

test("a supported platform resolves to <package>/bin/<exe>", () => {
  const resolved = resolveBinary("win32-x64", {
    env: {},
    resolve: (id) => {
      assert.equal(id, "@ishizakahiroshi/audioremote-win32-x64/package.json");
      return join("C:", "node_modules", "@ishizakahiroshi", "audioremote-win32-x64", "package.json");
    },
  });
  assert.equal(
    resolved,
    join("C:", "node_modules", "@ishizakahiroshi", "audioremote-win32-x64", "bin", "RemoteAudio.exe"),
  );
});

test("an unsupported platform is refused by name", () => {
  assert.throws(
    () => resolveBinary("linux-x64", { env: {}, resolve: () => "unused" }),
    (error) => {
      assert.ok(error instanceof UnsupportedPlatform);
      assert.match(error.message, /unsupported platform linux-x64/);
      return true;
    },
  );
});

test("a missing optional package tells the user how to fix it", () => {
  assert.throws(
    () =>
      resolveBinary("win32-x64", {
        env: {},
        resolve: () => {
          throw new Error("Cannot find module");
        },
      }),
    (error) => {
      assert.ok(error instanceof MissingNativePackage);
      assert.match(error.message, /@ishizakahiroshi\/audioremote-win32-x64 is missing/);
      assert.match(error.message, /--no-optional/);
      return true;
    },
  );
});

test("AUDIOREMOTE_BINARY_PATH overrides resolution entirely", () => {
  const resolved = resolveBinary("linux-x64", {
    env: { AUDIOREMOTE_BINARY_PATH: "/tmp/audioremote" },
    resolve: () => {
      throw new Error("resolve must not be consulted when the override is set");
    },
  });
  assert.equal(resolved, "/tmp/audioremote");
});

test("a non-zero exit code from the native binary is propagated", () => {
  const result = runLauncher(["-e", "process.exit(7)"], process.execPath);
  assert.equal(result.status, 7);
});

test("a successful run exits 0", () => {
  const result = runLauncher(["-e", "process.exit(0)"], process.execPath);
  assert.equal(result.status, 0);
});

test("arguments are forwarded to the native binary verbatim", () => {
  const result = runLauncher(
    ["-e", "process.stdout.write(process.argv.slice(1).join('|'))", "serve", "--no-open"],
    process.execPath,
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "serve|--no-open");
});

test("the launcher runs when reached through a linked folder", () => {
  // `npm link`, a global install from a local folder, and package managers
  // that lay out node_modules with junctions all start the launcher from a
  // path that is not its real one.
  const scratch = mkdtempSync(join(tmpdir(), "audioremote-launcher-"));
  const linked = join(scratch, "bin");
  symlinkSync(dirname(launcher), linked, "junction");
  try {
    const result = spawnSync(process.execPath, [join(linked, "audioremote.js"), "-e", "process.exit(7)"], {
      encoding: "utf8",
      env: { ...process.env, AUDIOREMOTE_BINARY_PATH: process.execPath },
    });
    assert.equal(result.status, 7, result.stderr);
  } finally {
    // Remove the link itself, never what it points at.
    unlinkSync(linked);
    rmdirSync(scratch);
  }
});

test("a binary that cannot be started exits 2 with an explanation", () => {
  const result = runLauncher([], join(here, "definitely-not-a-real-binary"));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /failed to start native binary/);
});

// ---------- Starting the resident app ----------
//
// `audioremote` without a command starts the app that stays in the notification
// area. The stand-in for it is node again, given its behaviour by a preload
// script: that is the one way to run code in a program started with no
// arguments. The preload does nothing in the launcher itself, which is the
// process that does not carry AUDIOREMOTE_LAUNCHER.

/** Run `use({ env, dir })` with a stand-in resident app that runs `body`. */
async function withResidentApp(body, use) {
  const dir = mkdtempSync(join(tmpdir(), "audioremote-resident-"));
  const preload = join(dir, "resident.cjs").replaceAll("\\", "/");
  writeFileSync(
    preload,
    `if (process.env.AUDIOREMOTE_LAUNCHER) {
      const say = (line) => require("node:fs").writeSync(1, line + "\\n");
      const report = (ok, message) => say("__audioremote_launch__ " + JSON.stringify({ ok, message }));
      ${body}
    }`,
  );
  const env = {
    ...process.env,
    AUDIOREMOTE_BINARY_PATH: process.execPath,
    NODE_OPTIONS: `--require "${preload}"`,
  };
  try {
    return await use({ env, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const start = (args, env) =>
  spawnSync(process.execPath, [launcher, ...args], { encoding: "utf8", env, timeout: 30_000 });

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("only the resident app is started apart from the terminal", () => {
  assert.equal(startsResidentApp([]), true);
  assert.equal(startsResidentApp(["supervise"]), true);
  for (const attached of ["serve", "setup", "list", "set", "share", "token", "--help", "--no-open", "--install-autostart"]) {
    assert.equal(startsResidentApp([attached]), false, attached);
  }
});

for (const args of [[], ["supervise"]]) {
  test(`the resident app outlives the launcher (${args.join(" ") || "no command"})`, async () => {
    await withResidentApp(
      // Blocks where it is: node would go on to look for a script "supervise".
      `say("not a report");
       report(true, "running as " + process.pid + "\\nstop: use the icon");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);`,
      ({ env }) => {
        const result = start(args, env);
        const pid = Number(/running as (\d+)/.exec(result.stdout)?.[1]);
        try {
          assert.equal(result.status, 0, result.stderr);
          // Its message reaches the terminal, line breaks included; the rest
          // of what it prints does not.
          assert.match(result.stdout, /^running as \d+\nstop: use the icon\n$/);
          assert.ok(isAlive(pid), "the app ended together with the launcher");
        } finally {
          if (pid) process.kill(pid);
        }
      },
    );
  });
}

test("the resident app does not hold on to the folders it was started from", async () => {
  // Windows refuses to rename or delete a folder that is some process's working
  // directory. In the app's own folder that would be npm, which moves the
  // package aside to update it, and the update would fail.
  await withResidentApp(
    `report(true, "in " + process.cwd()); process.exit(0);`,
    ({ env, dir }) => {
      const result = spawnSync(process.execPath, [launcher], { encoding: "utf8", env, cwd: dir, timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr);
      const cwd = /^in (.+)$/m.exec(result.stdout)?.[1];
      for (const held of [dir, dirname(process.execPath)]) {
        assert.ok(relative(cwd, realpathSync(held)) !== "", `it stays in ${held}`);
      }
    },
  );
});

test("a damaged native binary is explained, not thrown", () => {
  // Node reports a missing file through an event but throws for a file that is
  // there and is no program: a broken download, or one a policy blocks.
  const dir = mkdtempSync(join(tmpdir(), "audioremote-damaged-"));
  try {
    const damaged = join(dir, "RemoteAudio.exe");
    writeFileSync(damaged, "not a program");
    const result = runLauncher([], damaged);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /^audioremote: failed to start native binary: .+\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a resident app that could not start is a failed command that says why", async () => {
  await withResidentApp(
    `report(false, "port 17650 is taken"); process.exit(1);`,
    ({ env }) => {
      const result = start([], env);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /port 17650 is taken/);
      assert.equal(result.stdout, "");
    },
  );
});

test("a resident app that ends without a word is a failure too", async () => {
  for (const [code, expected] of [[3, 3], [0, 1]]) {
    await withResidentApp(`process.exit(${code});`, ({ env }) => {
      const result = start([], env);
      assert.equal(result.status, expected, result.stderr);
      assert.match(result.stderr, new RegExp(`ended before it had started \\(exit code ${code}\\)`));
    });
  }
});

test("a resident app that never reports is stopped and reported as a failure", async () => {
  await withResidentApp(
    `require("node:fs").writeFileSync(require("node:path").join(__dirname, "pid"), String(process.pid));
     setInterval(() => {}, 1000);`,
    async ({ env, dir }) => {
      let said = "";
      const code = await launchResident(process.execPath, [], {
        env,
        timeoutMs: 3000,
        say: (_stream, text) => { said += text; },
      });
      assert.equal(code, 1);
      assert.match(said, /did not finish starting within 3 seconds/);
      const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
      for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(!isAlive(pid), "the app was left running");
    },
  );
});

test("Ctrl+C while the app is starting stops the app as well", async () => {
  await withResidentApp(
    `require("node:fs").writeFileSync(require("node:path").join(__dirname, "pid"), String(process.pid));
     setInterval(() => {}, 1000);`,
    async ({ env, dir }) => {
      const pidOf = () => { try { return Number(readFileSync(join(dir, "pid"), "utf8")); } catch { return 0; } };
      const launched = launchResident(process.execPath, [], { env, say() {} });
      for (let i = 0; i < 100 && !pidOf(); i++) await new Promise((r) => setTimeout(r, 100));
      process.emit("SIGINT");
      assert.equal(await launched, 130);
      for (let i = 0; i < 50 && isAlive(pidOf()); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(!isAlive(pidOf()), "the app was left running");
    },
  );
});

test("only a whole, well-formed report counts", () => {
  assert.deepEqual(parseReport('__audioremote_launch__ {"ok":true,"message":"hi"}'), { ok: true, message: "hi" });
  assert.equal(parseReport("[listening] http://127.0.0.1:17650/"), null);
  assert.equal(parseReport("__audioremote_launch__ {"), null);
  assert.equal(parseReport("__audioremote_launch__ null"), null);
});
