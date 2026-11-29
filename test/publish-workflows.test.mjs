// Guards on the publishing workflows. They ship code to npm, crates.io and the
// Microsoft Store, so the commit they check out has to be the release tag and
// nothing else that happens to share its name.
//
// Text-level checks on purpose: no YAML parser dependency, and the shapes being
// asserted are single lines that a refactor would have to touch deliberately.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workflows = join(here, "..", ".github", "workflows");

function read(name) {
  return readFileSync(join(workflows, name), "utf8").replace(/\r\n/g, "\n");
}

/** Split a workflow into `{ jobName: text }` using the two-space job indent. */
function jobs(text) {
  const body = text.slice(text.indexOf("\njobs:\n") + "\njobs:\n".length);
  const out = {};
  let current = null;
  for (const line of body.split("\n")) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      out[current] = "";
      continue;
    }
    if (current) out[current] += line + "\n";
  }
  return out;
}

/** Every `ref:` given to actions/checkout in a job. */
function checkoutRefs(jobText) {
  const refs = [];
  const lines = jobText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/uses:\s*actions\/checkout@/.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*- /.test(lines[j])) break;
      const m = /^\s*ref:\s*(.+?)\s*$/.exec(lines[j]);
      if (m) refs.push(m[1]);
    }
  }
  return refs;
}

const PUBLISH_JOBS = [
  ["release.yml", "npm-publish"],
  ["release.yml", "crates-publish"],
  ["msstore-publish.yml", "build-and-submit-msix"],
];

for (const [file, job] of PUBLISH_JOBS) {
  test(`${file} ${job} checks out the tag by its fully qualified ref`, () => {
    const text = jobs(read(file))[job];
    assert.ok(text, `${job} not found in ${file}`);
    const refs = checkoutRefs(text);
    assert.ok(refs.length > 0, `${job} must pin the checkout to the release tag`);
    for (const ref of refs) {
      // A bare name is resolved as a branch first when one exists.
      assert.match(ref, /^refs\/tags\//, `${job}: checkout ref ${ref} is not refs/tags/...`);
    }
  });

  test(`${file} ${job} verifies the checked-out commit is the tag commit`, () => {
    const text = jobs(read(file))[job];
    assert.match(
      text,
      /git rev-parse "refs\/tags\/\$(RELEASE_TAG|env:RELEASE_TAG)\^\{commit\}"/,
      `${job} must compare HEAD with the tag's commit before publishing`,
    );
  });

  test(`${file} ${job} does not leave the job token in .git/config`, () => {
    const text = jobs(read(file))[job];
    assert.match(text, /persist-credentials:\s*false/);
  });
}

test("crates-publish checks Cargo.toml's version against the tag", () => {
  const text = jobs(read("release.yml"))["crates-publish"];
  assert.match(text, /cargo metadata --no-deps/);
});
