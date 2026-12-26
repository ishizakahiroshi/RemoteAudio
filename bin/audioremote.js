#!/usr/bin/env node

// npm entry point. The published `audioremote` package carries no native code:
// it depends on a per-platform package (`optionalDependencies`) that ships the
// Rust executable, resolves it here, and hands over stdio and the exit code.
//
// The one command that is not handed the terminal is the resident app itself
// (no command, or `supervise`). It is meant to stay when the terminal is
// closed, so it is started apart from it, and this process only waits to hear
// whether the start worked.
//
// The resolution steps are exported so `test/launcher.test.mjs` can exercise
// them directly — this file is the primary install channel, and a typo in a
// package name or a swallowed exit code would otherwise only be discovered by
// users after publish.

import { spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

/** Platform key -> [npm package, executable name inside its `bin/` folder]. */
export const PLATFORM_PACKAGES = {
  "win32-x64": ["@ishizakahiroshi/audioremote-win32-x64", "RemoteAudio.exe"],
};

export function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export class UnsupportedPlatform extends Error {
  constructor(key) {
    super(`unsupported platform ${key} (Windows 11 x64 only)`);
    this.name = "UnsupportedPlatform";
  }
}

export class MissingNativePackage extends Error {
  constructor(packageName) {
    super(
      `native package ${packageName} is missing. Reinstall audioremote without --no-optional.`,
    );
    this.name = "MissingNativePackage";
  }
}

/** Absolute path of the native executable for `key`.
 *
 *  `AUDIOREMOTE_BINARY_PATH` wins over everything, including the platform check:
 *  it exists so a local `cargo build --release` can be driven through the real
 *  launcher, and an explicit override should not be second-guessed. */
export function resolveBinary(key, options = {}) {
  const env = options.env ?? process.env;
  const resolve = options.resolve ?? ((id) => require.resolve(id));

  const override = env.AUDIOREMOTE_BINARY_PATH;
  if (override) return override;

  const selected = PLATFORM_PACKAGES[key];
  if (!selected) throw new UnsupportedPlatform(key);

  const [packageName, binaryName] = selected;
  try {
    const manifest = resolve(`${packageName}/package.json`);
    return join(dirname(manifest), "bin", binaryName);
  } catch {
    throw new MissingNativePackage(packageName);
  }
}

/** Whether `argv` starts the app that stays in the notification area. */
export function startsResidentApp(argv) {
  return argv.length === 0 || argv[0] === "supervise";
}

/** Tells the native app that a launcher is reading its stdout for one report.
 *  Both names are shared with `src/launcher.rs`. */
const LAUNCHER_ENV = "AUDIOREMOTE_LAUNCHER";
const REPORT_MARKER = "__audioremote_launch__ ";

/** How long to wait for that report. The app gives its server 30 seconds and
 *  reports the timeout itself, so this only ends a start that is stuck. */
const REPORT_TIMEOUT_MS = 60_000;

/** `{ ok, message }` if `line` is the app's report, otherwise null. */
export function parseReport(line) {
  if (!line.startsWith(REPORT_MARKER)) return null;
  try {
    const report = JSON.parse(line.slice(REPORT_MARKER.length));
    return typeof report?.ok === "boolean" ? { ok: report.ok, message: String(report.message ?? "") } : null;
  } catch {
    return null;
  }
}

/** Write `text` and wait until it is out, so exiting right after loses nothing. */
const sayTo = (stream, text) => new Promise((done) => stream.write(text, () => done()));

/** Start the resident app apart from this terminal, wait until it reports how
 *  the start went, pass that on, and return the exit code. */
export async function launchResident(binary, argv, options = {}) {
  const { env = process.env, timeoutMs = REPORT_TIMEOUT_MS, say = sayTo } = options;
  const cannotRun = async (error) => {
    await say(process.stderr, `audioremote: failed to start native binary: ${error.message}\n`);
    return 2;
  };
  // `detached` does two things here: the app gets no share in this console, and
  // Node leaves it out of the job object that ends its other children with it.
  let child;
  try {
    child = spawn(resolvePath(binary), argv, {
      detached: true,
      // Windows does not let anyone rename or delete a folder that is some
      // process's working directory. So neither the terminal's folder nor the
      // app's own, which npm moves aside to update the package.
      cwd: process.env.SystemRoot,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...env, [LAUNCHER_ENV]: "1" },
    });
  } catch (error) {
    // Only some failures come as an event; a file that is there but is no
    // program is thrown.
    return cannotRun(error);
  }

  let timer;
  let onInterrupt;
  const outcome = await new Promise((settle) => {
    timer = setTimeout(() => settle({ timedOut: true }), timeoutMs);
    onInterrupt = () => settle({ interrupted: true });
    process.once("SIGINT", onInterrupt);
    child.once("error", (error) => settle({ error }));
    // `close`, not `exit`: it comes after everything the app printed was read.
    child.once("close", (code) => settle({ ended: code }));
    createInterface({ input: child.stdout }).on("line", (line) => {
      const report = parseReport(line);
      if (report) settle({ report });
    });
  });
  clearTimeout(timer);
  process.removeListener("SIGINT", onInterrupt);

  // Let go of the app: from here on nothing of it keeps this process waiting.
  child.stdout?.destroy();
  child.unref();

  if (outcome.report) {
    const { ok, message } = outcome.report;
    await say(ok ? process.stdout : process.stderr, `${message}\n`);
    return ok ? 0 : 1;
  }
  if (outcome.error) return cannotRun(outcome.error);
  if (outcome.interrupted) {
    child.kill();
    return 130;
  }
  if (outcome.timedOut) {
    child.kill();
    await say(
      process.stderr,
      `audioremote: Remote Audio did not finish starting within ${timeoutMs / 1000} seconds and was stopped.\n`,
    );
    return 1;
  }
  await say(
    process.stderr,
    `audioremote: Remote Audio ended before it had started (exit code ${outcome.ended}).\n`,
  );
  return outcome.ended || 1;
}

/** Run the native binary and return the exit code this process should use. */
export async function main(argv = process.argv.slice(2)) {
  let binary;
  try {
    binary = resolveBinary(platformKey());
  } catch (error) {
    process.stderr.write(`audioremote: ${error.message}\n`);
    return 2;
  }

  // No `windowsHide`, here or for the resident app: it starts the child with
  // SW_HIDE, and the native exe is a GUI-subsystem program whose first window
  // is the one that matters — the welcome dialog, the "already running" notice,
  // or the console `setup` opens for its questions. Hidden, those waited on
  // input nobody could see. stdio is inherited below, so no extra console
  // window appears for the printing commands.
  if (startsResidentApp(argv)) return launchResident(binary, argv);

  const result = spawnSync(binary, argv, { stdio: "inherit" });
  if (result.error) {
    process.stderr.write(
      `audioremote: failed to start native binary: ${result.error.message}\n`,
    );
    return 2;
  }
  if (result.signal) {
    // Re-raise the signal so wrappers see the real cause of death, not an exit code.
    process.kill(process.pid, result.signal);
    return 0;
  }
  return result.status ?? 2;
}

/** Whether node was started on this file, rather than it being imported.
 *
 *  Compared by real path: Node resolves the main module through symlinks and
 *  junctions, so `import.meta.url` names the real file while `argv[1]` keeps
 *  the linked path that `npm link` or a junction-based node_modules hands it. */
function invokedDirectly() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (invokedDirectly()) {
  process.exit(await main());
}
