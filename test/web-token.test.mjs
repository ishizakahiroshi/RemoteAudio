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

// ---------- The page as a guest uses it ----------
//
// app.js rendering into a small stand-in for the DOM, against a fake server.
// Timers are driven by hand, so nothing here waits for a poll interval.

const web = join(here, "..", "web");
const pack = (code) => JSON.parse(readFileSync(join(web, "lang", `${code}.json`), "utf8"));

class FakeNode {
  constructor(tag, text) {
    this.tag = tag;
    this.text = text;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.parent = null;
    this.className = "";
    this.disabled = false;
  }
  append(...nodes) {
    for (const node of nodes) {
      const child = node instanceof FakeNode ? node : new FakeNode("#text", String(node));
      if (child.tag === "#fragment") { this.append(...child.children); continue; }
      child.parent = this;
      this.children.push(child);
    }
  }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === "value") this.value = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  set innerHTML(_) { for (const c of this.children) c.parent = null; this.children = []; }
  get textContent() { return this.tag === "#text" ? this.text : this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.innerHTML = ""; this.append(String(v)); }
  get classList() { return { contains: (c) => this.className.split(" ").includes(c) }; }
  *all() { yield this; for (const c of this.children) yield* c.all(); }
  matches(selector) {
    if (selector === "[data-key]") return "data-key" in this.attrs;
    return selector.startsWith(".") && this.classList.contains(selector.slice(1));
  }
  querySelectorAll(selector) { return [...this.all()].filter((n) => n !== this && n.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  contains(node) { return [...this.all()].includes(node); }
  get root() { return this.parent ? this.parent.root : this; }
  focus() { if (!this.disabled) FakeNode.focused = this; }
  /** Fire an event here and let it bubble, as the browser would. */
  fire(type, init = {}) {
    let stopped = false;
    const event = { type, target: this, preventDefault() {}, stopPropagation() { stopped = true; }, ...init };
    for (let node = this; node && !stopped; node = node.parent) {
      for (const fn of node.listeners[type] ?? []) fn({ ...event, currentTarget: node });
    }
  }
}

const SPEAKERS = { id: "spk", name: "Speakers", state: "active", bluetooth: false };
const HEADSET = { id: "hs", name: "Headset", state: "active", bluetooth: false };
const withDefault = (id) => [SPEAKERS, HEADSET].map((d) => ({
  ...d,
  is_default_console: d.id === id,
  is_default_multimedia: d.id === id,
  is_default_communications: d.id === id,
}));

/** Let every settled promise run its callbacks. */
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };

/** Boot the page. `server` is mutable: tests change what the host answers. */
async function open({ language = "en", storage = {}, hash = "", server = {}, origin = "http://192.0.2.10:17650" } = {}) {
  Object.assign(server, { tokens: ["tok_good"], devices: withDefault("spk"), ...server });
  FakeNode.focused = null;
  const app = new FakeNode("div");
  const toast = new FakeNode("div");
  const body = new FakeNode("body");
  body.append(app, toast);
  const stored = new Map(Object.entries(storage));
  const timers = [];
  const docListeners = {};
  const held = [];
  const heldPosts = [];

  const answer = (status, value, text = JSON.stringify(value)) => ({
    status, ok: status < 300, statusText: `status ${status}`,
    json: async () => JSON.parse(text), text: async () => text,
  });
  const route = (path, opts) => {
    const lang = /^\/lang\/(.+)\.json$/.exec(path);
    if (server.down && !lang) throw new TypeError("Failed to fetch");
    // An unknown static path answers 200 with the HTML shell, like the server.
    if (lang) return ["en", "ja"].includes(lang[1]) ? answer(200, pack(lang[1])) : answer(200, null, "<!doctype html>");
    const token = (opts?.headers?.get("authorization") ?? "").replace(/^Bearer /, "");
    if (!server.loopback && !server.tokens.includes(token)) return answer(401, null, "unauthorized");
    if (server.failing) return answer(500, server.failing);
    if (path === "/api/languages") return answer(200, [{ code: "en", name: "English" }, { code: "ja", name: "日本語" }]);
    if (path === "/api/status") return answer(200, { bind: "0.0.0.0", port: 17650, device_sort: "state", share_urls: [], ...server.status });
    if (path === "/api/devices") return answer(200, { devices: server.devices });
    if (path === "/api/volume") return answer(200, { device_id: "spk", level: 0.5, muted: false });
    if (opts?.method === "POST") { (server.posts ??= []).push(path); return answer(204, null); }
    return answer(404, {});
  };
  const context = {
    console: { warn() {}, log() {} }, Headers, URLSearchParams, Node: FakeNode,
    setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {},
    setInterval: () => 1, clearInterval() {},
    confirm: () => true,
    navigator: { language, userAgent: "test" },
    localStorage: {
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => stored.set(k, String(v)),
      removeItem: (k) => stored.delete(k),
    },
    location: { hash, pathname: "/", search: "", origin },
    history: { replaceState() {} },
    document: {
      documentElement: {},
      createElement: (tag) => new FakeNode(tag),
      createTextNode: (text) => new FakeNode("#text", text),
      createDocumentFragment: () => new FakeNode("#fragment"),
      getElementById: (id) => (id === "app" ? app : id === "toast" ? toast : [...app.all()].find((n) => n.attrs.id === id) ?? null),
      addEventListener: (type, fn) => { docListeners[type] = fn; },
      // A focused element that was removed from the page is focused no more.
      get activeElement() { return FakeNode.focused && FakeNode.focused.root === body ? FakeNode.focused : body; },
    },
    fetch: async (path, opts) => {
      if (server.hold) await new Promise((release) => held.push(release));
      if (server.holdPosts && opts?.method === "POST") await new Promise((release) => heldPosts.push(release));
      const reply = route(path, opts);
      if (server.holdReplies) await new Promise((release) => held.push(release));
      return reply;
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  await settle();
  return {
    app, toast, stored, server, timers,
    run: (code) => vm.runInContext(code, context),
    poll: async () => { const done = vm.runInContext("pollOnce()", context); await settle(); return done; },
    release: async () => { server.hold = false; held.splice(0).forEach((r) => r()); await settle(); },
    releasePosts: async () => { server.holdPosts = false; heldPosts.splice(0).forEach((r) => r()); await settle(); },
    /** Run the timers set so far for `ms`, once each. */
    elapse: async (ms) => {
      const due = timers.filter((timer) => timer.ms === ms);
      for (const timer of due) timers.splice(timers.indexOf(timer), 1);
      for (const timer of due) { timer.fn(); await settle(); }
    },
    key: (init) => docListeners.keydown?.({ preventDefault() {}, ...init }),
    active: () => context.document.activeElement,
    find: (test) => [...app.all()].find(test),
    byText: (text) => [...app.all()].filter((n) => n.tag !== "#text" && n.textContent === text).at(-1),
  };
}

const TOKEN = { "audioremote.token": "tok_good" };

// ---------- Language ----------

test("a first visit without a token is shown in the browser's language", async () => {
  // /api/languages needs a token, so the list is refused here. That used to
  // mean English, saved as if the guest had picked it.
  const page = await open({ language: "ja-JP" });
  assert.equal(page.run("state.lang"), "ja");
  assert.match(page.app.textContent, /トークン/);
  assert.equal(page.stored.get("audioremote.lang"), undefined, "nobody chose a language yet");
});

test("losing the token does not overwrite the language the guest picked", async () => {
  const page = await open({ language: "en-US", storage: { "audioremote.lang": "ja", "audioremote.token": "tok_revoked" } });
  assert.equal(page.run("state.lang"), "ja");
  assert.equal(page.stored.get("audioremote.lang"), "ja");
});

test("a browser language with no pack falls back to English", async () => {
  const page = await open({ language: "fr-FR" });
  assert.equal(page.run("state.lang"), "en");
});

test("the language list is complete once the token is accepted", async () => {
  const page = await open({ language: "ja" });
  page.run('saveToken("tok_good")');
  await settle();
  assert.deepEqual([...page.run("state.langs")].map((l) => l.code), ["en", "ja"]);
  await page.run('changeLang("en")');
  assert.equal(page.stored.get("audioremote.lang"), "en", "an explicit choice is remembered");
});

// ---------- Switching ----------

const cardOf = (page, name) => page.find((n) => n.classList.contains("card") && n.textContent.includes(name));

test("the device list unlocks when something else changes the output right after a switch", async () => {
  const page = await open({ storage: TOKEN });
  cardOf(page, "Headset").fire("click");
  await settle();
  assert.deepEqual(page.server.posts, ["/api/devices/hs/default"]);
  assert.equal(page.run("state.pendingId"), "hs");

  // The switch went through, and then Windows or another guest moved the
  // default back before this page looked again.
  await page.poll();
  assert.equal(page.run("state.pendingId"), null);
  cardOf(page, "Headset").fire("click");
  await settle();
  assert.equal(page.server.posts.length, 2, "the list must accept another tap");
});

test("a switch refused for its token leaves the token form alone", async () => {
  const page = await open({ storage: TOKEN });
  page.server.tokens = [];
  cardOf(page, "Headset").fire("click");
  await settle();
  assert.equal(page.run("state.needsToken"), true);
  assert.equal(page.toast.textContent, "", "no error message on top of the token form");
});

test("an answer that was on its way does not undo 'Re-enter token'", async () => {
  const page = await open({ storage: TOKEN });
  page.server.hold = true;
  const polling = page.poll();
  page.run("clearToken()");
  await page.release();
  await polling;
  assert.equal(page.run("state.needsToken"), true);
  assert.ok(page.find((n) => n.attrs.id === "tokenInput"), "the token form is still up");
});

const tokenInput = (page) => page.find((n) => n.attrs.id === "tokenInput");

for (const next of ["Speakers", "Headset"]) {
  test(`a refresh from before the last switch does not end a new one to ${next}`, async () => {
    const page = await open({ storage: TOKEN });
    cardOf(page, "Headset").fire("click");
    await settle();
    page.server.hold = true;
    const late = page.poll();
    await settle();
    page.server.hold = false;
    // Another refresh overtakes it and unlocks the list. Windows has moved the
    // default to neither device by then, so either can be picked again.
    page.server.devices = withDefault("other");
    await page.poll();
    assert.equal(page.run("state.pendingId"), null);

    page.server.holdPosts = true;
    cardOf(page, next).fire("click");
    await settle();
    const pending = page.run("state.pendingId");
    assert.ok(pending);
    await page.release();
    await late;
    assert.equal(page.run("state.pendingId"), pending, "the new switch is still under way");
    await page.releasePosts();
    await page.poll();
    assert.equal(page.run("state.pendingId"), null);
  });
}

for (const failing of [null, { context: "playback device is not active" }]) {
  test(`the late answer to a switch does not end a newer one (${failing ? "refused" : "done"})`, async () => {
    const page = await open({ storage: TOKEN });
    page.server.holdPosts = true;
    cardOf(page, "Headset").fire("click");
    await settle();
    // Windows reports the new default before the switch itself is answered.
    page.server.devices = withDefault("hs");
    await page.poll();
    assert.equal(page.run("state.pendingId"), null);

    page.server.holdPosts = false;
    page.server.hold = true;
    cardOf(page, "Speakers").fire("click");
    await settle();
    page.server.failing = failing;
    await page.releasePosts();
    assert.equal(page.run("state.pendingId"), "spk");
    assert.equal(page.run("state.pendingDone"), false);
  });
}

test("a switch answered after 'Re-enter token' does not bring the list back", async () => {
  // On the host itself requests pass without a token, so a refresh would work.
  const page = await open({ storage: TOKEN, server: { loopback: true } });
  page.server.holdPosts = true;
  cardOf(page, "Headset").fire("click");
  await settle();
  page.run("clearToken()");
  await page.releasePosts();
  await page.elapse(400);
  assert.equal(page.run("state.needsToken"), true);
  assert.ok(tokenInput(page));
});

test("'Re-enter token' right after a switch does not bring the list back", async () => {
  const page = await open({ storage: TOKEN, server: { loopback: true } });
  cardOf(page, "Headset").fire("click");
  await settle();
  page.run("clearToken()");
  await page.elapse(400);
  assert.equal(page.run("state.needsToken"), true);
});

test("a switch that fails after 'Re-enter token' keeps what is typed", async () => {
  const page = await open({ storage: TOKEN, server: { loopback: true } });
  page.server.holdPosts = true;
  cardOf(page, "Headset").fire("click");
  await settle();
  page.run("clearToken()");
  const form = tokenInput(page);
  page.server.failing = { context: "playback device is not active" };
  await page.releasePosts();
  assert.equal(tokenInput(page), form, "the form was not rebuilt");
});

test("a volume change that fails after 'Re-enter token' keeps what is typed", async () => {
  const page = await open({ storage: TOKEN, server: { loopback: true } });
  page.server.holdPosts = true;
  page.run("updateVolumeDraft({ level: 0.2 })");
  await page.elapse(200);
  page.run("clearToken()");
  const form = tokenInput(page);
  page.server.failing = { context: "volume" };
  page.server.hold = true;
  await page.releasePosts();
  // The change was refused; reading the volume back works.
  page.server.failing = null;
  await page.release();
  assert.equal(tokenInput(page), form, "the form was not rebuilt");
});

test("a switch that fails after a new token was saved unlocks the list", async () => {
  const page = await open({ storage: TOKEN });
  page.server.holdPosts = true;
  cardOf(page, "Headset").fire("click");
  await settle();
  page.server.tokens = ["tok_new"];
  await page.poll();
  assert.ok(tokenInput(page), "the old token was refused");
  page.run('saveToken("tok_new")');
  await settle();
  assert.equal(page.run("state.pendingId"), "hs");
  page.server.failing = { context: "playback device is not active" };
  await page.releasePosts();
  assert.equal(page.run("state.pendingId"), null);
});

// Capture the old answers now, but let a later refresh finish first.
function delayRefresh(page) {
  page.server.holdReplies = true;
  const pending = page.poll();
  page.server.holdReplies = false;
  return async () => { await page.release(); await pending; };
}

test("a delayed refresh cannot restore the previous output after a test sound", async () => {
  const page = await open({ storage: TOKEN });
  const button = () => page.find((n) => n.attrs["data-key"] === "test");
  page.server.holdPosts = true;
  button().fire("click");
  const deliver = delayRefresh(page);
  page.server.devices = withDefault("hs");
  await page.poll();
  assert.ok(button().disabled);
  assert.ok(cardOf(page, "Headset").classList.contains("selected"));

  await page.releasePosts();
  await deliver();
  assert.ok(!button().disabled);
  assert.ok(cardOf(page, "Headset").classList.contains("selected"));
  assert.deepEqual(page.server.posts, ["/api/test-sound"]);
});

const paired = (state, id = "spk") => withDefault(id).map((d) =>
  d.id === "hs" ? { ...d, bluetooth: true, state } : d);
async function pressBluetooth(page) {
  cardOf(page, "Headset").querySelector(".bt-action").fire("click");
  await settle();
}

test("a late refresh cannot undo a disconnect or finish the next connection", async () => {
  const page = await open({ storage: TOKEN, server: { devices: paired("active", "hs") } });
  const deliver = delayRefresh(page);

  await pressBluetooth(page);
  page.server.devices = paired("unplugged");
  await page.poll();
  await pressBluetooth(page);
  await deliver();
  assert.ok(cardOf(page, "Speakers").classList.contains("selected"));
  assert.equal(page.run("state.btPending?.action"), "connect");

  await page.elapse(1000);
  // The regular refresh overtakes the retry's own check.
  page.server.holdReplies = true;
  await page.elapse(3000);
  page.server.holdReplies = false;
  await page.poll();
  await page.release();
  page.server.devices = paired("active");
  await page.poll();
  await page.elapse(3000);
  assert.equal(page.run("state.btPending"), null);
  assert.ok(cardOf(page, "Speakers").classList.contains("selected"));
  assert.deepEqual(page.server.posts, [
    "/api/devices/hs/disconnect", "/api/devices/hs/connect", "/api/devices/hs/connect",
  ]);
});

test("a list from before a switch cannot cancel it when the device comes back", async () => {
  const page = await open({ storage: TOKEN });
  page.server.devices = [withDefault("spk")[0]];
  const deliver = delayRefresh(page);

  page.server.devices = withDefault("spk");
  page.server.holdPosts = true;
  cardOf(page, "Headset").fire("click");
  await deliver();
  assert.equal(page.run("state.pendingId"), "hs");
  await page.releasePosts();
  page.server.devices = withDefault("hs");
  await page.elapse(400);
  assert.equal(page.run("state.pendingId"), null);
  assert.ok(cardOf(page, "Headset").classList.contains("selected"));
});

for (const gap of ["missing device", "offline host"]) {
  test(`Connect waits for a fresh list before retrying (${gap})`, async () => {
    const page = await open({ storage: TOKEN, server: { devices: paired("unplugged") } });
    await pressBluetooth(page);
    if (gap === "missing device") page.server.devices = [withDefault("spk")[0]];
    else page.server.down = true;
    await page.elapse(1000);
    await page.elapse(3000);
    assert.equal(page.server.posts.length, 1);
    assert.equal(page.run("state.btPending?.action"), "connect");

    page.server.down = false;
    page.server.devices = paired("unplugged");
    await page.elapse(3000);
    assert.deepEqual(page.server.posts, ["/api/devices/hs/connect", "/api/devices/hs/connect"]);
  });
}

test("Connect retries every three seconds and stops at 45 seconds", async () => {
  const page = await open({ storage: TOKEN, server: { devices: paired("unplugged") } });
  page.run("let now = 0; Date.now = () => now");
  await pressBluetooth(page);
  page.run("now = 1000");
  await page.elapse(1000);
  for (let attempt = 1; attempt <= 15; attempt++) {
    assert.equal(page.server.posts.length, attempt);
    page.run(`now = ${attempt * 3000}`);
    await page.elapse(3000);
  }
  assert.equal(page.server.posts.length, 15);
  assert.equal(page.run("state.btPending"), null);
  assert.equal(page.toast.textContent, pack("en")["toast.btConnectTimeout"]);
});

// ---------- Keyboard and screen readers ----------

test("a device can be chosen with the keyboard", async () => {
  const page = await open({ storage: TOKEN });
  const target = cardOf(page, "Headset").querySelectorAll("[data-key]")[0];
  assert.equal(target?.attrs.role, "button");
  assert.equal(target.attrs.tabindex, "0");
  assert.equal(target.attrs["aria-pressed"], "false");
  target.fire("keydown", { key: "a" });
  await settle();
  assert.equal(page.server.posts, undefined, "other keys do nothing");
  target.fire("keydown", { key: "Enter" });
  await settle();
  assert.deepEqual(page.server.posts, ["/api/devices/hs/default"]);
});

test("the refresh does not take the keyboard focus away", async () => {
  const page = await open({ storage: TOKEN });
  for (const key of ["device:hs", "volume", "mute", "settings"]) {
    page.find((n) => n.attrs["data-key"] === key).focus();
    await page.poll();
    assert.equal(page.active().attrs["data-key"], key);
  }
});

test("Escape closes the settings and returns to the button that opened them", async () => {
  const page = await open({ storage: TOKEN });
  page.find((n) => n.attrs["data-key"] === "settings").fire("click");
  assert.equal(page.active().attrs.role, "dialog");
  page.key({ key: "Escape" });
  assert.equal(page.run("state.showSettings"), false);
  assert.equal(page.active().attrs["data-key"], "settings");
});

test("controls without visible words have a name", async () => {
  const page = await open({ storage: TOKEN });
  assert.equal(page.find((n) => n.attrs["data-key"] === "settings").attrs["aria-label"], "Settings");
  page.run("clearToken()");
  assert.equal(page.find((n) => n.attrs.id === "tokenInput").attrs["aria-label"], "Token");
});

// ---------- When something is wrong ----------

test("a refused token is explained instead of showing the empty form again", async () => {
  const page = await open();
  const refused = pack("en")["tokenEntry.rejected"];
  assert.ok(!page.app.textContent.includes(refused), "nothing was refused yet");
  page.run('saveToken("tok_typo")');
  await settle();
  assert.ok(page.app.textContent.includes(refused));
  page.run('saveToken("tok_good")');
  await settle();
  assert.equal(page.run("state.needsToken"), false);
});

test("pasting the whole share URL into the token box works", async () => {
  const page = await open();
  page.run('saveToken(" http://192.0.2.10:17650/#t=tok_good ")');
  await settle();
  assert.equal(page.stored.get("audioremote.token"), "tok_good");
  assert.equal(page.run("state.needsToken"), false);
});

test("a host that stops answering is reported, and cleared when it is back", async () => {
  const page = await open({ storage: TOKEN });
  const offline = pack("en")["problem.offline"];
  page.server.down = true;
  await page.poll();
  assert.ok(!page.app.textContent.includes(offline), "one missed refresh is not worth a word");
  await page.poll();
  assert.ok(page.app.textContent.includes(offline));
  page.server.down = false;
  await page.poll();
  assert.ok(!page.app.textContent.includes(offline));
});

test("a host that never answers does not leave 'Connecting…' alone on the page", async () => {
  const page = await open({ storage: TOKEN, server: { down: true } });
  await page.poll();
  assert.ok(page.app.textContent.includes(pack("en")["problem.offline"]));
});

test("errors from the host are shown as words, not as raw JSON", async () => {
  const page = await open({ storage: TOKEN });
  page.server.failing = { error: "audio", context: "playback device is not active", message: "Invalid", hresult: "0x80070057" };
  cardOf(page, "Headset").fire("click");
  await settle();
  assert.match(page.toast.textContent, /playback device is not active/);
  assert.doesNotMatch(page.toast.textContent, /[{}"]/);
});

test("the language packs hold the same strings", () => {
  assert.deepEqual(Object.keys(pack("ja")).sort(), Object.keys(pack("en")).sort());
});

test("the settings hide a short token and name the sort order in words", async () => {
  // Same rule as `RemoteAudio token list`: the ends are shown only when at
  // least 32 characters stay hidden. Someone may be sharing this screen.
  const page = await open({ storage: { "audioremote.token": "handmadetoken" }, server: { tokens: ["handmadetoken"] } });
  page.run("state.showSettings = true; render();");
  assert.ok(!page.app.textContent.includes("handmade"), page.app.textContent);
  assert.ok(page.app.textContent.includes(pack("en")["sort.state"] + "Token"));
});

// ---------- Copying a share URL ----------

test("the copy button says that the URL can stay in the clipboard history", async () => {
  // A page cannot keep a copy out of the history; the app's own icon can.
  const share_urls = [{ url: "http://192.0.2.10:17650/#t=tok_example", interface: "Ethernet", virtual_iface: false }];
  for (const language of ["en", "ja"]) {
    const words = pack(language);
    const menuItem = words["tray.menu.copyShare"];
    const openHost = (supervised) => open({
      language, origin: "http://127.0.0.1:17650",
      server: { loopback: true, status: { share_urls, supervised } },
    });

    const resident = await openHost(true);
    assert.match(resident.app.textContent, /Win\+V/);
    assert.ok(resident.app.textContent.includes(menuItem), "the way around it is not named");

    // `RemoteAudio serve` has no icon to point at.
    const direct = await openHost(false);
    assert.match(direct.app.textContent, /Win\+V/);
    assert.ok(!direct.app.textContent.includes(menuItem), direct.app.textContent);
  }
});
