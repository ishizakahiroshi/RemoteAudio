// Tests for the npm launcher (bin/audioremote.js) — the primary install channel.
//
// The end-to-end cases use `process.execPath` (node itself) as a stand-in native
// binary via AUDIOREMOTE_BINARY_PATH, so they need no fixtures and run on any
// platform, including a Linux CI runner where the real .exe cannot execute.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MissingNativePackage,
  PLATFORM_PACKAGES,
  UnsupportedPlatform,
  platformKey,
  resolveBinary,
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
