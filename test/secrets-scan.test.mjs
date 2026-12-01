// The pre-commit gate (`scripts/secrets-scan.mjs --staged`) has to look at what
// is about to be committed — the index — not at the working tree, and has to
// include renamed files. Each case builds a throwaway repository, stages a file
// and runs the scanner there with only the structural patterns (no kb lists).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scanner = join(here, "..", "scripts", "secrets-scan.mjs");

// A private address, assembled at run time so this file itself stays clean.
const PRIVATE_IP = ["10", "20", "30", "40"].join(".");
const FILLER = Array.from({ length: 20 }, (_, i) => `line ${i} of an ordinary note`).join("\n");

// Same for the throwaway commit identity: not an address anyone owns.
const IDENTITY = ["test", "example.invalid"].join("@");

const env = {
  ...process.env,
  KB_ROOT: "",
  FAMILY_ROOT: "",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: IDENTITY,
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: IDENTITY,
};

function withRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), "audioremote-scan-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
  try {
    git("init", "-q");
    fn({ dir, git, write: (name, text) => writeFileSync(join(dir, name), text) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Record the index as HEAD with plumbing only, so no hook of any kind runs. */
function commitIndex(git) {
  const tree = git("write-tree").trim();
  const commit = git("commit-tree", tree, "-m", "base").trim();
  git("update-ref", "HEAD", commit);
}

function scanStaged(dir) {
  return spawnSync(process.execPath, [scanner, "--staged", "--block"], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
}

test("the staged content is scanned, not the working tree copy", () => {
  withRepo(({ dir, git, write }) => {
    write("note.md", `${FILLER}\nhost ${PRIVATE_IP}\n`);
    git("add", "note.md");
    // Cleaned up in the working tree only; the index still holds the address.
    write("note.md", `${FILLER}\nhost example\n`);
    const result = scanStaged(dir);
    assert.equal(result.status, 1, result.stdout + result.stderr);
  });
});

test("a renamed file is scanned", () => {
  withRepo(({ dir, git, write }) => {
    write("a.md", `${FILLER}\n`);
    git("add", "a.md");
    commitIndex(git);
    git("mv", "a.md", "b.md");
    write("b.md", `${FILLER}\nhost ${PRIVATE_IP}\n`);
    git("add", "b.md");
    assert.match(git("diff", "--cached", "--name-status"), /^R/m, "the change must be a rename");
    const result = scanStaged(dir);
    assert.equal(result.status, 1, result.stdout + result.stderr);
  });
});

test("a file whose type changed (symlink to regular file) is scanned", () => {
  withRepo(({ dir, git }) => {
    // Plumbing only, so this also runs where the checkout cannot make symlinks.
    const blob = (text) =>
      execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, env, encoding: "utf8", input: text }).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${blob("target.md")},link.md`);
    commitIndex(git);
    git("update-index", "--cacheinfo", `100644,${blob(`${FILLER}\nhost ${PRIVATE_IP}\n`)},link.md`);
    assert.match(git("diff", "--cached", "--name-status"), /^T\s+link\.md$/m, "the change must be a type change");
    const result = scanStaged(dir);
    assert.equal(result.status, 1, result.stdout + result.stderr);
  });
});

test("a clean staged file passes even when the working tree copy is not clean", () => {
  withRepo(({ dir, git, write }) => {
    write("note.md", `${FILLER}\n`);
    git("add", "note.md");
    write("note.md", `${FILLER}\nhost ${PRIVATE_IP}\n`);
    const result = scanStaged(dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});
