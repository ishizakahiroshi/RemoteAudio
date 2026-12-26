// Guards on the publishing workflows. They ship code to npm, crates.io and the
// Microsoft Store, so the commit they check out has to be the release tag and
// nothing else that happens to share its name.
//
// Text-level checks on purpose: no YAML parser dependency, and the shapes being
// asserted are single lines that a refactor would have to touch deliberately.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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

/** The script bodies of every `run: |` block in a job. */
function runBlocks(jobText) {
  const blocks = [];
  const lines = jobText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)run:\s*\|\s*$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() !== "" && line.length - line.trimStart().length <= indent) break;
      body.push(line);
    }
    blocks.push(body.join("\n"));
  }
  return blocks;
}

test("msstore-publish never pastes the tag input into a script", () => {
  // The value reaches scripts through the environment only, after the
  // pattern check, so no input can become script text.
  const text = jobs(read("msstore-publish.yml"))["build-and-submit-msix"];
  const blocks = runBlocks(text);
  assert.ok(blocks.length > 0);
  for (const block of blocks) {
    assert.doesNotMatch(block, /\$\{\{\s*inputs\./, block);
  }
});

test("npm-publish leaves the latest dist-tag to npm for normal releases", () => {
  // An explicit `--tag latest` skips npm's own refusal to move `latest` back
  // to an older version, which a recovery dispatch for an old tag would do.
  const text = jobs(read("release.yml"))["npm-publish"];
  assert.doesNotMatch(text, /dist_tag=latest/);
  assert.doesNotMatch(text, /--tag\s+"?latest/);
  assert.match(text, /tag_args=\(--tag next\)/);
});

test("winget-submit stops when the zip no longer holds the file the manifest runs", () => {
  const text = jobs(read("release.yml"))["winget-submit"];
  const check = text.indexOf("RelativeFilePath");
  const submit = text.indexOf("wingetcreate.exe update");
  assert.ok(check >= 0, "winget-submit must compare the zip with the manifest");
  assert.ok(check < submit, "the comparison has to come before the submission");
  assert.match(text, /steps\.layout\.outputs\.matches == 'true'/);
});

test("the manifests, the workflow and the guides use one winget identifier", () => {
  // winget treats another identifier as another package, and one that has been
  // published cannot be renamed.
  const id = "ishizakahiroshi.RemoteAudio";
  const root = join(here, "..");
  const file = (...parts) => readFileSync(join(root, ...parts), "utf8");
  const manifests = readdirSync(join(root, "packaging", "winget")).filter((name) => name.endsWith(".yaml"));
  assert.deepEqual(manifests.sort(), [`${id}.installer.yaml`, `${id}.locale.en-US.yaml`, `${id}.yaml`]);
  for (const name of manifests) {
    assert.match(file("packaging", "winget", name), new RegExp(`^PackageIdentifier: ${id}$`, "m"), name);
  }
  const submit = jobs(read("release.yml"))["winget-submit"];
  assert.ok(submit.includes(`wingetcreate.exe update ${id} `));
  assert.ok(submit.includes(`manifests/i/${id.replace(".", "/")}'`));
  assert.ok(submit.includes(`/${id}.installer.yaml`));
  assert.ok(file("README.md").includes(`winget install ${id}\n`) || file("README.md").includes(`winget install ${id}\r\n`));
  assert.ok(file("packaging", "winget", "SUBMITTING.md").includes(`manifests/i/${id.replace(".", "/")}/<version>/`));
});

test("crates-publish checks Cargo.toml's version against the tag", () => {
  const text = jobs(read("release.yml"))["crates-publish"];
  assert.match(text, /cargo metadata --no-deps/);
});

test("the GitHub Release opens with the CHANGELOG section of its version", () => {
  const file = (...parts) => readFileSync(join(here, "..", ...parts), "utf8").replace(/\r\n/g, "\n");
  const { version } = JSON.parse(file("package.json"));
  const section = file("CHANGELOG.md").split(/^(?=## \[)/m).find((part) => part.startsWith(`## [${version}] - `));
  assert.ok(section, `CHANGELOG.md has no section for ${version}`);
  assert.ok(section.split("\n").slice(1).join("\n").trim() !== "", `the section for ${version} is empty`);
  const workflow = jobs(read("release.yml"));
  // Checked before anything is built, and handed to the release.
  assert.ok(workflow.preflight.includes('grep -qF "## [$version]" CHANGELOG.md'));
  assert.match(workflow["github-release"], /CHANGELOG\.md > changes\.md/);
  assert.match(workflow["github-release"], /gh release create .*--notes-file changes\.md/);
});
