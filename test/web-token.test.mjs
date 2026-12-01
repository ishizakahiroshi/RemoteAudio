// How the Web UI keeps the token it already has when a share link carries a
// different one. web/app.js is a classic browser script with no exports, so it
// runs here inside a vm context with just enough of a browser around it. The
// boot fetch is left pending on purpose: the tests drive `api()` themselves and
// keep `state.needsToken` set so nothing tries to render into the fake DOM.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "web", "app.js"), "utf8");

const TOKEN_KEY = "audioremote.token";

function fakeStorage(initial) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function response(status) {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: String(status),
    json: async () => ({}),
    text: async () => "",
  };
}

/**
 * Load app.js with `stored` in localStorage and `hash` in the address bar.
 * `valid` is the set of tokens the fake server accepts.
 */
function load({ stored, hash, valid }) {
  const storage = fakeStorage(stored ? { [TOKEN_KEY]: stored } : {});
  const element = () => ({ append() {}, addEventListener() {} });
  const sent = [];
  let booting = true;
  const context = {
    console,
    Headers,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    navigator: { language: "en", userAgent: "test" },
    localStorage: storage,
    location: { hash, pathname: "/", search: "" },
    history: { replaceState() {} },
    document: {
      getElementById: element,
      addEventListener() {},
      documentElement: {},
    },
    fetch: (_path, opts) => {
      // The boot sequence never settles, so it cannot race the test.
      if (booting) return new Promise(() => {});
      const auth = opts?.headers?.get("authorization") || "";
      const token = auth.replace(/^Bearer /, "");
      sent.push(token);
      return Promise.resolve(response(valid.includes(token) ? 200 : 401));
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  booting = false;
  vm.runInContext("state.needsToken = true;", context);
  return {
    storage,
    sent,
    token: () => vm.runInContext("state.token", context),
    api: (path) => vm.runInContext(`api(${JSON.stringify(path)})`, context),
    run: (code) => vm.runInContext(code, context),
  };
}

test("a stale token in a share link does not replace the stored one", async () => {
  const page = load({ stored: "tok_good", hash: "#t=tok_revoked", valid: ["tok_good"] });
  // Nothing is written until the server has accepted the link's token.
  assert.equal(page.storage.getItem(TOKEN_KEY), "tok_good");

  await page.api("/api/status");

  assert.equal(page.token(), "tok_good");
  assert.equal(page.storage.getItem(TOKEN_KEY), "tok_good");
  assert.deepEqual(page.sent, ["tok_revoked", "tok_good"]);
});

test("a working token from a share link is saved once the server accepts it", async () => {
  const page = load({ stored: "tok_old", hash: "#t=tok_new", valid: ["tok_new"] });
  assert.equal(page.storage.getItem(TOKEN_KEY), "tok_old");

  await page.api("/api/status");

  assert.equal(page.token(), "tok_new");
  assert.equal(page.storage.getItem(TOKEN_KEY), "tok_new");
});

test("a share link on a first visit still works", async () => {
  const page = load({ stored: "", hash: "#t=tok_new", valid: ["tok_new"] });
  await page.api("/api/status");
  assert.equal(page.storage.getItem(TOKEN_KEY), "tok_new");
});

test("a rejected link with nothing stored asks for a token", async () => {
  const page = load({ stored: "", hash: "#t=tok_revoked", valid: [] });
  await assert.rejects(page.api("/api/status"), /unauthorized/);
  assert.equal(page.token(), "");
  assert.equal(page.storage.getItem(TOKEN_KEY), null);
});

test("a late 401 for an old token does not erase the one saved since", async () => {
  const page = load({ stored: "tok_old", hash: "", valid: ["tok_typed"] });
  // A request that went out with the old token...
  const late = page.api("/api/devices");
  // ...and, before its answer is handled, the guest saves a new token.
  page.run(`state.token = "tok_typed"; localStorage.setItem("${TOKEN_KEY}", "tok_typed");`);
  await late;
  assert.equal(page.token(), "tok_typed");
  assert.equal(page.storage.getItem(TOKEN_KEY), "tok_typed");
});
