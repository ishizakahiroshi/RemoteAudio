import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const boot = source.indexOf("// ---------- Boot ----------");
assert.ok(boot > 0);

function makeApp() {
  const requests = [];
  const timers = [];
  const context = vm.createContext({
    document: { getElementById: () => ({}) },
    location: { hash: "" },
    localStorage: { getItem: () => "sample", setItem() {}, removeItem() {} },
    URLSearchParams, Headers,
    setInterval: () => 1, clearInterval() {}, clearTimeout() {},
    setTimeout: (fn) => timers.push(fn),
    fetch: (path) => new Promise((resolve) => requests.push({
      path, reply: (data, status = 200) => resolve({
        ok: status < 400, status, json: async () => data, text: async () => "",
      }),
    })),
  });
  const ui = vm.runInContext(source.slice(0, boot) +
    "\nrender = () => {}; toast = () => {}; ({ state, pollOnce, setDefault, saveToken, clearToken })", context);
  function nextPoll() {
    const group = requests.splice(0, 3);
    assert.deepEqual(group.map(x => x.path), ["/api/status", "/api/devices", "/api/volume"]);
    return (id, status = 200) => {
      group[0].reply({ id }, status);
      group[1].reply({ devices: [{ id, is_default_multimedia: true }] });
      group[2].reply({ id });
    };
  }
  return { ...ui, nextPoll, requests, timers };
}

test("late answers do not replace a newer device list, volume or status", async () => {
  const ui = makeApp();
  const old = ui.pollOnce(), finishOld = ui.nextPoll();
  const fresh = ui.pollOnce();
  ui.nextPoll()("new");
  await fresh;
  finishOld("old");
  await old;
  assert.equal(ui.state.devices[0].id, "new");
  assert.equal(ui.state.status.id, "new");
  assert.equal(ui.state.volume.id, "new");
});

test("a failed refresh does not discard the last usable answer", async () => {
  const ui = makeApp();
  const old = ui.pollOnce(), finishOld = ui.nextPoll();
  const failed = ui.pollOnce();
  ui.nextPoll()("invalid", 503);
  await failed;
  finishOld("usable");
  await old;
  assert.equal(ui.state.devices[0].id, "usable");
});

test("a poll started before or during a switch cannot confirm the change", async () => {
  const ui = makeApp();
  const first = ui.pollOnce(), before = ui.nextPoll();
  const change = ui.setDefault("speaker");
  const action = ui.requests.shift();
  before("speaker");
  await first;
  assert.equal(ui.state.pendingId, "speaker");
  const early = ui.pollOnce();
  ui.nextPoll()("speaker");
  await early;
  assert.equal(ui.state.pendingId, "speaker");
  const second = ui.pollOnce(), during = ui.nextPoll();
  action.reply(null, 204);
  await change;
  const current = ui.timers.shift()();
  ui.nextPoll()("speaker");
  await current;
  during("old");
  await second;
  assert.equal(ui.state.devices[0].id, "speaker");
  assert.equal(ui.state.pendingId, null);
});

test("an earlier switch failure cannot cancel a newer switch", async () => {
  const ui = makeApp();
  const first = ui.setDefault("one"), old = ui.requests.shift();
  const next = ui.setDefault("two"), current = ui.requests.shift();
  old.reply(null, 500);
  await first;
  assert.equal(ui.state.pendingId, "two");
  assert.equal(ui.requests.length, 0);
  current.reply(null, 204);
  await next;
});

test("clearing the token invalidates outstanding polls and delayed switches", async () => {
  const ui = makeApp();
  const change = ui.setDefault("speaker");
  ui.requests.shift().reply(null, 204);
  await change;
  const poll = ui.pollOnce(), finish = ui.nextPoll();
  ui.clearToken();
  finish("old");
  await poll;
  ui.timers.shift()();
  assert.equal(ui.requests.length, 0);
  assert.equal(ui.state.devices, null);
  assert.equal(ui.state.pendingId, null);
  assert.equal(ui.state.needsToken, true);
});

test("a late unauthorized response from the previous session leaves the new session alone", async () => {
  const ui = makeApp();
  const old = ui.pollOnce(), finishOld = ui.nextPoll();
  ui.saveToken("new");
  ui.nextPoll()("current");
  await new Promise(resolve => setImmediate(resolve));
  finishOld("old", 401);
  await old;
  assert.equal(ui.state.token, "new");
  assert.equal(ui.state.needsToken, false);
  assert.equal(ui.state.devices[0].id, "current");
});

test("an unauthorized response for this session still requests sign-in", async () => {
  const ui = makeApp();
  const failed = ui.pollOnce();
  ui.nextPoll()("invalid", 401);
  await failed;
  assert.equal(ui.state.needsToken, true);
  assert.equal(ui.state.token, "");
  assert.equal(ui.state.devices, null);
});
