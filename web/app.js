// Remote Audio built-in Web UI.
// Vanilla JS, no framework. Poll every POLL_MS.
// i18n: language packs live under /lang/<code>.json. Adding a new language
// means dropping a new JSON with a `_lang: { code, name }` block; the server
// auto-discovers it via GET /api/languages.

const POLL_MS = 3000;
// How long to keep asking a Bluetooth speaker to connect (and to watch a
// disconnect) before telling the user it did not answer, and how often to ask
// again meanwhile. A busy Echo took 22 s on the host, so 45 s leaves room.
const BT_WAIT_MS = 45000;
const BT_RETRY_MS = 3000;
const VOLUME_DEBOUNCE_MS = 200;
// Longer than the server's own limit for an audio call (5 s), so a slow answer
// is still heard. Without a limit, a request to a PC that went to sleep hangs
// for as long as the network stack likes and nothing is ever reported.
const REQUEST_TIMEOUT_MS = 10000;
const TOKEN_KEY = "audioremote.token";
const LANG_KEY = "audioremote.lang";

const app = document.getElementById("app");
const toastEl = document.getElementById("toast");

/** A token that came in through the URL fragment and that the server has not
 *  accepted yet, plus the stored token it would replace. The fragment is not
 *  written to localStorage until a request with it succeeds: an old share link
 *  (or any page that navigates here with `#t=...`) must not be able to wipe out
 *  a token that still works. Declared before `state`, whose initialiser sets it. */
let unconfirmedToken = null;

let state = {
  token: readTokenFromHashOrStorage(),
  status: null,
  devices: null,
  volume: null,
  showSettings: false,
  showAbout: false,
  about: null,
  showInactive: false,
  pendingId: null,
  pendingDone: false,   // the server confirmed the switch to `pendingId`
  btPending: null,      // { id, action: "connect" | "disconnect", until } while a request is in flight
  pollTimer: null,
  needsToken: false,
  tokenRejected: false, // the server refused a token, as opposed to none being sent
  problem: null,        // why refreshing fails: { offline, msg }, or null while it works
  about_build: null,    // build_id the `about` payload was fetched for
  lang: null,           // active language code, e.g. "ja"
  strings: {},          // key -> translated string
  langs: [],            // available packs [{code, name}]
  langsListed: false,   // whether `langs` is the server's full list yet
};

// Kept outside render state so rebuilding the page during polling never loses
// an in-progress slider drag or reorders a newer volume request behind an old
// response.
const volumeControl = {
  active: false,
  draft: null,
  // Field names the user actually changed and the server has not confirmed yet.
  // Only these get posted: sending the whole object would write back a `muted`
  // we never touched and silently undo a change made in Windows or by another
  // client between two polls.
  dirty: new Set(),
  timer: null,
  sending: false,
  queued: false,
  revision: 0,
};

/** True while a modal sheet is open.
 *
 *  Polling must not re-render then. render() rebuilds #app from scratch, which
 *  recreates the sheet — and the sheet is the scroll container, so its scrollTop
 *  snaps back to 0 every POLL_MS. Scrolling down to the links at the bottom and
 *  having them yanked away (or replaced mid-click) is the same defect as the
 *  volume slider losing its drag to a poll: render() must not fire while the
 *  user is interacting. The content behind a modal is not visible anyway, and
 *  closing the sheet re-renders with fresh state. */
function sheetOpen() {
  return state.showAbout || state.showSettings;
}

/** True while a local volume interaction is still unresolved. Polling must not
 *  overwrite the panel (or re-render it out from under the pointer) until it is. */
function volumeInteractionInFlight() {
  return (
    volumeControl.active ||
    volumeControl.timer !== null ||
    volumeControl.sending ||
    volumeControl.queued ||
    volumeControl.dirty.size > 0
  );
}

// ---------- Token from hash ----------

function readTokenFromHashOrStorage() {
  const stored = localStorage.getItem(TOKEN_KEY) || "";
  const hash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  const params = new URLSearchParams(hash);
  const fromUrl = params.get("t");
  if (fromUrl && fromUrl.trim()) {
    const t = fromUrl.trim();
    if (t !== stored) unconfirmedToken = { token: t, previous: stored };
    const clean = location.pathname + location.search;
    history.replaceState(null, "", clean);
    return t;
  }
  return stored;
}

// ---------- i18n ----------

function pickInitialLang(available) {
  const stored = localStorage.getItem(LANG_KEY);
  if (stored && available.some((l) => l.code === stored)) return stored;
  const nav = (navigator.language || "en").toLowerCase();
  const base = nav.split("-")[0];
  const match = available.find((l) => l.code === base);
  if (match) return match.code;
  return available[0]?.code || "en";
}

/** Load a pack and switch to it. Returns whether it worked. The choice is only
 *  remembered by changeLang(): a pack picked on the guest's behalf must not look
 *  like one they picked. */
async function loadLang(code) {
  try {
    const res = await fetch("/lang/" + code + ".json");
    if (!res.ok) throw new Error("lang " + code + " HTTP " + res.status);
    state.strings = await res.json();
    state.lang = code;
    document.documentElement.lang = code;
    return true;
  } catch (e) {
    console.warn("lang load failed:", e);
    state.strings = state.strings || {};
    return false;
  }
}

/** Ask the server which packs exist. Refused until there is a valid token, so
 *  pollOnce() asks again once requests start succeeding. */
async function loadLangList() {
  try {
    state.langs = await api("/api/languages");
    state.langsListed = true;
  } catch (_) {
    // Not listed yet; see above.
  }
}

async function bootI18n() {
  await loadLangList();
  if (state.langsListed) {
    await loadLang(pickInitialLang(state.langs));
    return;
  }
  // No list, typically because the token is still to be entered. The packs
  // themselves are plain files anyone can read, so try the wanted ones by name.
  const browser = (navigator.language || "en").toLowerCase().split("-")[0];
  for (const code of new Set([localStorage.getItem(LANG_KEY), browser, "en"])) {
    if (code && await loadLang(code)) break;
  }
  const name = state.strings._lang?.name || state.lang;
  state.langs = state.lang ? [{ code: state.lang, name }] : [];
}

/** Translate a key. params values are substituted into `{name}` placeholders. */
function t(key, params) {
  let s = state.strings[key];
  if (s == null) s = key; // fall back to the key so missing translations are visible
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      // A function replacer, not a string: a string replacement treats `$&`,
      // `$'` and friends specially, which would mangle a device name or an
      // error message that happens to contain them.
      const value = String(v);
      s = s.replaceAll("{" + k + "}", () => value);
    }
  }
  return s;
}

/** Like t(), but returns "" for a missing key instead of echoing the key.
 *  For optional prose — per-crate notes, where "no note" is a valid state and
 *  rendering "about.crate.ipnet" would be worse than rendering nothing. */
function tOptional(key) {
  const s = state.strings[key];
  return typeof s === "string" ? s : "";
}

// ---------- Networking ----------

async function api(path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  const sent = state.token;
  if (sent) headers.set("authorization", "Bearer " + sent);
  const signal = globalThis.AbortSignal?.timeout?.(REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(path, { signal, ...opts, headers });
  } catch (_) {
    // The browser's own words ("Failed to fetch") say nothing to a guest.
    throw Object.assign(new Error(t("problem.noAnswer")), { offline: true });
  }
  if (res.status === 401) {
    // The link's token was refused: fall back to the one that was stored.
    if (unconfirmedToken && sent === unconfirmedToken.token) {
      const previous = unconfirmedToken.previous;
      unconfirmedToken = null;
      if (state.token === sent) state.token = previous;
    }
    // The token changed while this request was in flight (a fallback above, a
    // parallel poll, or a token the guest just saved). This answer is about
    // the old one, so try again once with the current one instead.
    if (state.token && state.token !== sent) return api(path, opts);
    if (sent) {
      state.tokenRejected = true;
      state.token = "";
      // Only forget what was stored if it is the token that just failed.
      if (localStorage.getItem(TOKEN_KEY) === sent) localStorage.removeItem(TOKEN_KEY);
    }
    // Preserve what the guest has typed so far: re-rendering below rebuilds
    // the entry form from scratch.
    const typed = document.getElementById("tokenInput")?.value || "";
    const entering = !state.needsToken;
    state.needsToken = true;
    // A Bluetooth retry chain must not keep sending tokenless requests.
    state.btPending = null;
    // Polling has to stop here and stay stopped: every further cycle would
    // render() over the token box the guest is typing into. stopPolling is
    // idempotent, and the parallel requests inside one poll cycle can all
    // 401 in the same instant — hence the `entering` guard on render.
    stopPolling();
    if (entering) {
      render();
      if (typed) {
        const inp = document.getElementById("tokenInput");
        if (inp) inp.value = typed;
      }
    }
    throw new Error("unauthorized");
  }
  if (res.ok && unconfirmedToken && sent === unconfirmedToken.token) {
    unconfirmedToken = null;
    localStorage.setItem(TOKEN_KEY, sent);
  }
  if (!res.ok) {
    throw new Error(errorText(res, await res.text().catch(() => "")));
  }
  if (res.status === 204) return null;
  return res.json();
}

// Bumped whenever the guest replaces or clears the token, so a poll that was
// already on its way can tell that its answer belongs to the previous one.
let tokenEpoch = 0;

/** What to tell the guest about a refused request. The API answers errors as
 *  JSON; the guards in front of it answer a plain sentence. */
function errorText(res, text) {
  let said = text;
  try {
    const body = JSON.parse(text);
    said = [body.context, body.message].filter(Boolean).join(": ");
  } catch (_) {
    // Not JSON: use it as it is.
  }
  return (said.trim() || res.statusText) + " (" + res.status + ")";
}

let failedPolls = 0;
let pollSeq = 0;
let lastDevicesPoll = 0;

async function pollOnce() {
  const seq = ++pollSeq;
  const epoch = tokenEpoch;
  const switchAtStart = switchSeq;
  const btAtStart = btSeq;
  const switchDone = state.pendingDone;
  try {
    const results = await Promise.allSettled([
      api("/api/status"),
      api("/api/devices"),
      api("/api/volume"),
    ]);
    // A snapshot from before a device action cannot confirm or cancel it.
    if (epoch !== tokenEpoch || switchAtStart !== switchSeq || btAtStart !== btSeq) return;
    // A newer refresh may have finished first. Use its list for Bluetooth retries.
    if (seq < lastDevicesPoll) return state.devices;
    const [statusResult, devicesResult, volumeResult] = results;
    if (statusResult.status === "rejected" || devicesResult.status === "rejected") {
      const failure = statusResult.status === "rejected" ? statusResult.reason : devicesResult.reason;
      if (failure?.message === "unauthorized") return;
      throw failure;
    }

    const status = statusResult.value;
    const devicesResp = devicesResult.value;
    state.status = status;
    state.devices = devicesResp.devices || [];
    lastDevicesPoll = seq;
    if (volumeResult.status === "fulfilled") {
      if (!volumeInteractionInFlight()) {
        state.volume = volumeResult.value;
      }
    } else if (volumeResult.reason?.message !== "unauthorized") {
      console.warn("volume poll failed:", volumeResult.reason);
    }
    state.needsToken = false;
    failedPolls = 0;
    state.problem = null;
    if (!state.langsListed) void loadLangList();
    if (state.pendingId) {
      const d = state.devices.find((x) => x.id === state.pendingId);
      // Clear when the switch landed — or when it provably cannot land
      // anymore: the device vanished from the list or went inactive mid-switch.
      // Without those two, one unplugged headset locks the picker forever. So
      // does a switch that landed and was changed again (by Windows or another
      // guest) before this poll: once the server has confirmed it, there is
      // nothing left to wait for, whatever the default is by now.
      if (switchDone || !d || d.state !== "active" || d.is_default_multimedia) {
        state.pendingId = null;
        state.pendingDone = false;
      }
    }
    settleBluetoothRequest();
    // Skip the full re-render while the user is interacting with something that
    // render() would destroy: a mid-drag volume slider (implicit pointer capture
    // is released when the element is removed) or an open sheet (whose scroll
    // position and in-flight clicks live in nodes innerHTML="" throws away).
    if (!volumeInteractionInFlight() && !sheetOpen()) {
      render();
    }
    return state.devices;
  } catch (e) {
    if (e.message === "unauthorized" || epoch !== tokenEpoch) return;
    console.warn("poll failed:", e);
    // A single miss is a hiccup (or the server restarting). From the second on,
    // say so: what is on the page is no longer what the host is doing.
    failedPolls += 1;
    if (failedPolls < 2) return;
    state.problem = { offline: !!e.offline, msg: e.message };
    if (!state.needsToken && !volumeInteractionInFlight() && !sheetOpen()) render();
  }
}

function startPolling() {
  stopPolling();
  pollOnce();
  state.pollTimer = setInterval(pollOnce, POLL_MS);
}
function stopPolling() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
}

// ---------- Actions ----------

// Each switch gets its own number, so a late answer to an earlier one (or a poll
// from its time) can tell that it says nothing about the switch now under way.
let switchSeq = 0;

async function setDefault(deviceId) {
  const seq = ++switchSeq;
  state.pendingId = deviceId;
  state.pendingDone = false;
  render();
  try {
    await api("/api/devices/" + encodeURIComponent(deviceId) + "/default", {
      method: "POST",
    });
    if (seq === switchSeq) state.pendingDone = true;
    // Not while the token form is up: on the host itself a poll succeeds without
    // a token and would replace the form with a list that no longer refreshes.
    setTimeout(() => { if (!state.needsToken) pollOnce(); }, 400);
  } catch (e) {
    if (seq === switchSeq) state.pendingId = null;
    // The token form is up (a 401 or "Re-enter token"); a toast and a render
    // here would wipe what the guest is typing.
    if (e.message === "unauthorized" || state.needsToken) return;
    toast(t("toast.switchFailed", { msg: e.message }), "err");
    render();
    pollOnce();
  }
}

/* Ask the host to connect (or let go of) a paired Bluetooth speaker. The server
   answers once Windows has the request; whether the speaker went along with it
   only shows in the device list, so the outcome is read from polling — see
   settleBluetoothRequest. */
// Each request gets its own number, so a retry chain left over from an earlier
// request for the same speaker can tell it is no longer the live one.
let btSeq = 0;

async function requestBluetooth(deviceId, action) {
  if (state.btPending) return;
  const seq = ++btSeq;
  state.btPending = { seq, id: deviceId, action, until: Date.now() + BT_WAIT_MS };
  render();
  if (!(await sendBluetoothRequest(seq))) return;
  // A speaker busy with something else (an Echo playing an Alexa group, for
  // one) ignores a single connect request but answers a repeated one: on the
  // host it took 8 requests, 3 s apart, and 22 s. So keep asking — and keep
  // looking sooner than the regular poll — until it answers or the wait runs
  // out. A disconnect is only watched, not repeated.
  const tick = async () => {
    if (!btLive(seq)) return;
    // Lost the token (a 401 or "Re-enter token"): the entry form owns the
    // screen now, so stop without polling or rendering over it.
    if (state.needsToken) { state.btPending = null; return; }
    const devices = await pollOnce();
    if (!btLive(seq)) return;
    // The deadline is checked here too: pollOnce only settles the request
    // when the device list actually arrived.
    if (Date.now() >= state.btPending.until) { expireBluetoothRequest(); return; }
    // Wait out a failed refresh or a speaker temporarily missing from the list.
    const device = devices?.find((d) => d.id === deviceId);
    if (action === "connect" && device?.bluetooth && device.state === "unplugged") {
      if (!(await sendBluetoothRequest(seq))) return;
    }
    setTimeout(tick, BT_RETRY_MS);
  };
  // Look early for an answer, but give the speaker the full retry interval.
  setTimeout(() => { if (btLive(seq)) pollOnce(); }, 1000);
  setTimeout(tick, BT_RETRY_MS);
}

function btLive(seq) {
  return !!state.btPending && state.btPending.seq === seq;
}

async function sendBluetoothRequest(seq) {
  const p = state.btPending;
  try {
    await api("/api/devices/" + encodeURIComponent(p.id) + "/" + p.action, {
      method: "POST",
    });
    return btLive(seq);
  } catch (e) {
    if (!btLive(seq)) return false;
    state.btPending = null;
    // A 401 has already switched to the token form; a toast and a render
    // here would wipe what the guest is typing.
    if (e.message === "unauthorized") return false;
    toast(t("toast.btFailed", { msg: e.message }), "err");
    render();
    return false;
  }
}

function settleBluetoothRequest() {
  const p = state.btPending;
  if (!p) return;
  // A speaker can drop out of the list for a moment while Windows rebuilds
  // its endpoint; only the deadline ends the wait, not a missing entry.
  const d = state.devices.find((x) => x.id === p.id);
  const done = d && (p.action === "connect" ? d.state === "active" : d.state !== "active");
  if (done) {
    state.btPending = null;
    toast(t(p.action === "connect" ? "toast.btConnected" : "toast.btDisconnected", { name: d.name }));
  } else if (Date.now() >= p.until) {
    expireBluetoothRequest();
  }
}

function expireBluetoothRequest() {
  const p = state.btPending;
  if (!p) return;
  state.btPending = null;
  toast(t(p.action === "connect" ? "toast.btConnectTimeout" : "toast.btDisconnectTimeout"), "err");
  render();
}

/* Ask the host to restart its server. The reply arrives before the process dies
   (the supervisor does the killing, not the server itself), so a 202 means the
   request landed — not that the server is back. Polling picks that up on its
   own; there is nothing here to await. */
async function restartServer() {
  try {
    await api("/api/restart", { method: "POST" });
    toast(t("toast.restartRequested"));
  } catch (e) {
    toast(t("toast.restartFailed", { msg: e.message }), "err");
  }
}

function saveToken(tok) {
  tokenEpoch += 1;
  unconfirmedToken = null;
  state.tokenRejected = false;
  failedPolls = 0;
  state.problem = null;
  // The share URL is what people have at hand, so take the token out of it.
  const fragment = /#(.*)$/.exec(tok.trim())?.[1];
  const fromUrl = fragment ? new URLSearchParams(fragment).get("t") : null;
  state.token = (fromUrl || tok).trim();
  localStorage.setItem(TOKEN_KEY, state.token);
  state.needsToken = false;
  render();
  startPolling();
}

function clearToken() {
  tokenEpoch += 1;
  unconfirmedToken = null;
  state.tokenRejected = false;
  state.token = "";
  localStorage.removeItem(TOKEN_KEY);
  state.status = null;
  state.devices = null;
  state.volume = null;
  state.showSettings = false;
  state.about = null;
  state.about_build = null;
  state.pendingId = null;
  // Ends any Bluetooth retry chain: without this its next tick would poll
  // with no token, succeed on loopback and drop the user back on the device
  // list with regular polling still stopped.
  state.btPending = null;
  state.needsToken = true;
  stopPolling();
  render();
}

async function changeLang(code) {
  if (await loadLang(code)) localStorage.setItem(LANG_KEY, code);
  render();
}

// ---------- Master volume ---------------------------------------------------

function volumePercent(level) {
  return Math.round(Math.max(0, Math.min(1, Number(level))) * 100);
}

function volumeButtonText(muted) {
  return (muted ? "🔇 " : "🔊 ") + t(muted ? "volume.unmute" : "volume.mute");
}

function volumeButtonLabel(muted) {
  return t(muted ? "volume.unmuteLabel" : "volume.muteLabel");
}

let testSoundPlaying = false;

function updateTestSoundButton() {
  const button = document.getElementById("volumeTestButton");
  if (!button) return;
  button.disabled = testSoundPlaying;
  button.textContent = testSoundPlaying ? t("volume.testing") : "▶ " + t("volume.test");
  button.setAttribute("aria-label", t("volume.testLabel"));
}

async function playTestSound() {
  if (testSoundPlaying) return;
  testSoundPlaying = true;
  updateTestSoundButton();
  try {
    await api("/api/test-sound", { method: "POST" });
    toast(t("toast.testSoundPlayed"), "ok");
  } catch (e) {
    if (e.message !== "unauthorized") toast(t("toast.testSoundFailed", { msg: e.message }), "err");
  } finally {
    testSoundPlaying = false;
    updateTestSoundButton();
  }
}

function updateVolumeDom(volume) {
  if (!volume) return;
  const percent = volumePercent(volume.level);
  const slider = document.getElementById("volumeSlider");
  const output = document.getElementById("volumeLevel");
  const muteButton = document.getElementById("volumeMuteButton");
  if (slider) slider.value = String(percent);
  if (output) output.textContent = percent + "%";
  if (muteButton) {
    muteButton.textContent = volumeButtonText(volume.muted);
    muteButton.setAttribute("aria-label", volumeButtonLabel(volume.muted));
    muteButton.setAttribute("aria-pressed", String(volume.muted));
  }
}

/** Body for the next POST: the dirty fields only, never the whole state.
 *  Returns null when there is nothing left to send. */
function nextVolumeRequest() {
  const source = volumeControl.draft || state.volume;
  if (!source) return null;
  const body = {};
  for (const key of volumeControl.dirty) {
    if (source[key] !== undefined) body[key] = source[key];
  }
  if (!Object.keys(body).length) return null;
  return { revision: volumeControl.revision, body };
}

function scheduleVolumePost() {
  if (volumeControl.timer) clearTimeout(volumeControl.timer);
  volumeControl.timer = setTimeout(() => {
    volumeControl.timer = null;
    // Rebuild the body when the in-flight request finishes rather than queueing a
    // snapshot: edits made while it was in flight have to be included too.
    if (volumeControl.sending) {
      volumeControl.queued = true;
      return;
    }
    const request = nextVolumeRequest();
    if (request) void sendVolume(request);
  }, VOLUME_DEBOUNCE_MS);
}

function updateVolumeDraft(patch) {
  const current = volumeControl.draft || state.volume;
  if (!current) return;
  volumeControl.draft = { ...current, ...patch };
  for (const key of Object.keys(patch)) volumeControl.dirty.add(key);
  volumeControl.revision += 1;
  volumeControl.active = true;
  state.volume = { ...state.volume, ...patch };
  updateVolumeDom(state.volume);
  scheduleVolumePost();
}

async function refreshVolumeAfterFailure(revision) {
  try {
    const volume = await api("/api/volume");
    if (revision !== volumeControl.revision) return;
    state.volume = volume;
    volumeControl.draft = null;
    volumeControl.dirty.clear();
    updateVolumeDom(volume);
    // render() rebuilds open sheets (scroll position and all); the DOM patch
    // above is everything that is needed while one is up. The token form would
    // lose what the guest is typing.
    if (!sheetOpen() && !state.needsToken) render();
  } catch (e) {
    if (e.message !== "unauthorized") console.warn("volume refresh failed:", e);
  }
}

async function sendVolume(request) {
  volumeControl.sending = true;
  try {
    const volume = await api("/api/volume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.body),
    });
    if (request.revision === volumeControl.revision) {
      state.volume = volume;
      volumeControl.draft = volume;
      // Confirmed by the server, so these fields are no longer pending. A newer
      // revision means the user kept going: keep them dirty for the next post.
      volumeControl.dirty.clear();
      updateVolumeDom(volume);
    }
  } catch (e) {
    if (request.revision === volumeControl.revision) {
      volumeControl.active = false;
      volumeControl.dirty.clear();
      if (e.message !== "unauthorized") {
        toast(t("toast.volumeFailed", { msg: e.message }), "err");
        await refreshVolumeAfterFailure(request.revision);
      }
    }
  } finally {
    volumeControl.sending = false;
    const queued = volumeControl.queued;
    volumeControl.queued = false;
    const next = queued ? nextVolumeRequest() : null;
    if (next) {
      void sendVolume(next);
    } else if (request.revision === volumeControl.revision) {
      volumeControl.active = false;
      volumeControl.draft = null;
    }
  }
}

// ---------- Rendering ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "onclick") el.addEventListener("click", v);
    else if (k === "oninput") el.addEventListener("input", v);
    else if (k === "onchange") el.addEventListener("change", v);
    else if (k === "onkeydown") el.addEventListener("keydown", v);
    else if (k === "class") el.className = v;
    else if (k === "html") el.innerHTML = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** The keyed control that has the keyboard focus, and its text selection.
 *
 *  render() throws every node away, and polling renders every POLL_MS. Without
 *  putting the focus back, a keyboard user is sent to the top of the page every
 *  three seconds. Controls opt in with a `data-key` that is stable across
 *  renders. */
function rememberFocus() {
  const el = document.activeElement;
  const key = el?.getAttribute?.("data-key");
  return key ? { key, start: el.selectionStart, end: el.selectionEnd } : null;
}

function restoreFocus(saved) {
  if (!saved) return;
  const el = [...app.querySelectorAll("[data-key]")]
    .find((node) => node.getAttribute("data-key") === saved.key);
  if (!el) return;
  el.focus({ preventScroll: true });
  // Null for anything but a text field, where setSelectionRange would throw.
  if (saved.start != null && el.setSelectionRange) el.setSelectionRange(saved.start, saved.end);
}

function closeSheet() {
  state.showSettings = false;
  state.showAbout = false;
  render();
  // Back to the button that opened it, not to the top of the page.
  restoreFocus({ key: "settings" });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && sheetOpen()) closeSheet();
});

function render() {
  const focused = rememberFocus();
  app.innerHTML = "";
  app.className = "app";
  if (state.needsToken) return renderTokenEntry();
  if (!state.status || !state.devices) return renderLoading();
  renderMain();
  if (state.showSettings) renderSettingsSheet();
  if (state.showAbout) renderAboutSheet();
  restoreFocus(focused);
  // Keep the keyboard inside an open sheet instead of on the page behind it.
  const sheet = sheetOpen() ? app.querySelector(".sheet") : null;
  if (sheet && !sheet.contains(document.activeElement)) sheet.focus();
}

function renderLoading() {
  app.append(h("div", { class: "loading" }, t("connecting")), renderProblem());
}

function renderProblem() {
  if (!state.problem) return document.createDocumentFragment();
  return h("div", { class: "notice" },
    state.problem.offline ? t("problem.offline") : t("problem.error", { msg: state.problem.msg }));
}

function renderTokenEntry() {
  app.append(
    h("div", { class: "center" },
      h("h1", {}, t("brand.name")),
      h("p", {}, t("tokenEntry.hint")),
      state.tokenRejected ? h("div", { class: "notice", role: "alert" }, t("tokenEntry.rejected")) : null,
      h("input", {
        id: "tokenInput", class: "field", type: "text",
        "aria-label": t("settings.token"),
        placeholder: "ar_live_…", autocomplete: "off",
      }),
      h("br"),
      h("button", {
        class: "btn",
        onclick: () => {
          const v = document.getElementById("tokenInput").value;
          if (v.trim()) saveToken(v);
        },
      }, t("tokenEntry.button")),
    )
  );
  const inp = document.getElementById("tokenInput");
  if (inp) {
    inp.focus();
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.value.trim()) saveToken(e.target.value);
    });
  }
}

function renderMain() {
  const s = state.status;
  const lanBadge = s.lan_exposed
    ? h("span", { class: "badge badge-warn" }, t("header.lanExposed"))
    : null;

  const header = h("div", { class: "header" },
    h("div", { class: "brand" },
      h("img", { src: "/icons/favicon.svg", class: "brand-icon", alt: "" }),
      h("h1", {}, t("brand.name")),
    ),
    h("div", { class: "actions" },
      lanBadge,
      h("button", {
        class: "icon-btn", title: t("header.settingsTitle"),
        "aria-label": t("header.settingsTitle"), "data-key": "settings",
        onclick: () => { state.showSettings = true; render(); },
      }, "⚙"),
    ),
  );

  const sortName = t("sort." + s.device_sort);

  const meta = h("div", { class: "meta" },
    t("meta.line", { bind: s.bind, port: s.port, sort: sortName }),
  );

  const share = renderSharePanel(s.share_urls || [], s.supervised);
  const volume = renderVolumePanel();

  // A paired Bluetooth speaker that is not connected stays in the main list:
  // it is one tap ("Connect") away from being usable, unlike a dead jack.
  const shownByDefault = (d) => d.state === "active" || (d.bluetooth && d.state === "unplugged");
  const activeDevices = state.devices.filter(shownByDefault);
  const hiddenCount = state.devices.length - activeDevices.length;
  const visible = state.showInactive ? state.devices : activeDevices;
  const cards = visible.map((d) => renderDeviceCard(d));

  app.append(header, renderProblem(), meta, share, volume, h("div", {}, ...cards));

  if (hiddenCount > 0) {
    app.append(h("button", {
      class: "show-all", "data-key": "inactive",
      onclick: () => { state.showInactive = !state.showInactive; render(); },
    }, state.showInactive
      ? t("devices.hideInactive")
      : t("devices.showInactive", { count: hiddenCount })));
  }

  app.append(
    h("div", { class: "footer-note" }, t("devices.footerNote")),
  );
}

function renderVolumePanel() {
  const v = state.volume;
  if (!v) return document.createDocumentFragment();
  const percent = volumePercent(v.level);
  const slider = h("input", {
    id: "volumeSlider",
    "data-key": "volume",
    class: "volume-slider",
    type: "range",
    min: "0",
    max: "100",
    step: "1",
    value: String(percent),
    "aria-label": t("volume.sliderLabel"),
    oninput: (e) => updateVolumeDraft({ level: Number(e.target.value) / 100 }),
    onchange: () => { volumeControl.active = false; },
  });
  const muteButton = h("button", {
    id: "volumeMuteButton",
    "data-key": "mute",
    class: "btn volume-mute",
    type: "button",
    "aria-label": volumeButtonLabel(v.muted),
    "aria-pressed": String(v.muted),
    onclick: () => updateVolumeDraft({ muted: !((volumeControl.draft || state.volume).muted) }),
  }, volumeButtonText(v.muted));
  const testButton = h("button", {
    id: "volumeTestButton",
    "data-key": "test",
    class: "btn volume-test",
    type: "button",
    "aria-label": t("volume.testLabel"),
    onclick: () => { void playTestSound(); },
  }, testSoundPlaying ? t("volume.testing") : "▶ " + t("volume.test"));
  testButton.disabled = testSoundPlaying;

  return h("section", { class: "volume-panel", "aria-labelledby": "volumeTitle" },
    h("div", { class: "volume-head" },
      h("div", {},
        h("h2", { id: "volumeTitle" }, t("volume.title")),
        h("div", { class: "volume-hint" }, t("volume.hint")),
      ),
      h("output", { id: "volumeLevel", class: "volume-level", for: "volumeSlider" }, percent + "%"),
    ),
    slider,
    h("div", { class: "volume-actions" }, muteButton, testButton),
  );
}

function renderSharePanel(entries, supervised) {
  const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(location.origin);
  if (!isLoopback) return document.createDocumentFragment();
  if (!entries.length) return document.createDocumentFragment();

  const wrap = h("div", { class: "share" },
    h("div", { class: "share-title" }, t("share.title")),
    h("div", { class: "share-meta" }, t("share.hint")),
  );
  entries.forEach((e, i) => {
    const url = e.url;
    const iface = e.interface || "";
    const isVirtual = !!e.virtual_iface;

    const urlInput = h("input", { class: "share-url", type: "text", readonly: "readonly", value: url,
      "aria-label": t("share.title") + " " + iface, "data-key": "url:" + i });
    const row = h("div", { class: "share-row" },
      urlInput,
      h("button", {
        class: "btn small", "data-key": "copy:" + i,
        onclick: (evt) => {
          // Capture the button synchronously: currentTarget is nulled once
          // event dispatch ends, and the promise callback below runs long
          // after that.
          const btn = evt.currentTarget;
          navigator.clipboard.writeText(url).then(
            () => {
              const orig = btn.textContent;
              // Green flash + bounce on the button, plus a soft highlight on the
              // URL input so the user sees "this is what got copied".
              btn.textContent = "✓ " + t("share.copied");
              btn.classList.add("copied");
              urlInput.classList.remove("copied-flash");
              // Re-trigger animation by forcing reflow.
              void urlInput.offsetWidth;
              urlInput.classList.add("copied-flash");
              setTimeout(() => {
                btn.textContent = orig;
                btn.classList.remove("copied");
              }, 1600);
            },
            () => { toast(t("share.copyFailed"), "err"); }
          );
        },
      }, t("share.copy")),
    );

    const label = h("div", { class: "share-iface" + (isVirtual ? " virtual" : "") },
      iface + (isVirtual ? t("share.virtualSwitch") : ""),
    );

    wrap.append(row, label);
  });
  // The app's own icon marks what it copies so that Windows keeps it out of the
  // clipboard history. A web page has no way to do that, so the page says so.
  // Without a supervisor there is no icon to point at.
  wrap.append(h("div", { class: "share-meta share-note" },
    t("share.historyNote") + (supervised ? " " + t("share.historyNoteTray", { item: t("tray.menu.copyShare") }) : ""),
  ));
  return wrap;
}

function renderDeviceCard(d) {
  const switching = !!state.pendingId;
  const optimisticSelected = state.pendingId
    ? d.id === state.pendingId
    : d.is_default_multimedia;
  const btLinkable = d.bluetooth && (d.state === "active" || d.state === "unplugged");
  const cls = [
    "card",
    optimisticSelected ? "selected" : "",
    // A disconnected Bluetooth speaker is faded but keeps its Connect button
    // usable, so it gets its own class instead of the all-inert "dim".
    d.state !== "active" ? (btLinkable ? "bt-off" : "dim") : "",
    state.pendingId === d.id ? "busy" : "",
    // Every other card is locked while a switch is in flight — see the onclick.
    switching && state.pendingId !== d.id ? "locked" : "",
  ].filter(Boolean).join(" ");

  const stateLabel = t("deviceState." + d.state);

  const roleNames = [];
  if (d.is_default_console) roleNames.push(t("roles.console"));
  if (d.is_default_multimedia) roleNames.push(t("roles.multimedia"));
  if (d.is_default_communications) roleNames.push(t("roles.communications"));

  const sub = roleNames.length
    ? stateLabel + " / " + t("roles.default_prefix") + roleNames.join(", ")
    : stateLabel;

  let btButton = null;
  if (btLinkable) {
    const action = d.state === "active" ? "disconnect" : "connect";
    const mine = state.btPending && state.btPending.id === d.id;
    const label = mine
      ? t(state.btPending.action === "connect" ? "devices.btConnecting" : "devices.btDisconnecting")
      : t(action === "connect" ? "devices.btConnect" : "devices.btDisconnect");
    btButton = h("button", {
      class: "btn small ghost bt-action",
      type: "button",
      "data-key": "bt:" + d.id,
      "aria-label": t(action === "connect" ? "devices.btConnectLabel" : "devices.btDisconnectLabel", { name: d.name || "(unnamed)" }),
      onclick: (e) => {
        // The card itself switches the output; this button must not.
        e.stopPropagation();
        requestBluetooth(d.id, action);
      },
    }, label);
    btButton.disabled = !!state.btPending;
  }

  const choose = () => {
    // One switch at a time. The server changes Console / Multimedia /
    // Communications one role at a time, so a second request that overlaps
    // the first can leave the three roles pointing at different devices —
    // exactly what this app exists to prevent. The server serializes and
    // verifies too; this just avoids provoking a guaranteed 409.
    if (switching) return;
    if (d.state !== "active") return;
    if (optimisticSelected && roleNames.length === 3) return;
    setDefault(d.id);
  };
  // The name is what the keyboard and screen readers get as a button. Not the
  // whole card: a Bluetooth card holds a button of its own, and a button inside
  // a button is announced as neither.
  const asButton = d.state !== "active" ? {} : {
    role: "button",
    tabindex: "0",
    "aria-pressed": String(optimisticSelected),
    "data-key": "device:" + d.id,
    onkeydown: (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      choose();
    },
  };

  return h(
    "div",
    { class: cls, onclick: choose },
    h("div", { class: "dot" + (optimisticSelected ? " on" : "") }),
    h("div", { class: "info", ...asButton },
      h("div", { class: "name" }, d.name || "(unnamed)"),
      h("div", { class: "sub" }, sub),
    ),
    state.pendingId === d.id
      ? h("div", { class: "status meta" }, t("devices.applying"))
      : null,
    btButton,
  );
}

function renderSettingsSheet() {
  const s = state.status || {};
  // The ends of a generated token (56 characters) tell two of them apart. A
  // short hand-written one would be given away by them, so it is hidden whole.
  const tokenPreview = state.token.length >= 48
    ? state.token.slice(0, 12) + "…" + state.token.slice(-4)
    : state.token && "…";

  const langSelect = h("select", {
    class: "field small", "aria-label": t("settings.language"), "data-key": "lang",
    onchange: (e) => { changeLang(e.target.value); },
  },
    ...state.langs.map((l) =>
      h("option", { value: l.code, ...(l.code === state.lang ? { selected: "selected" } : {}) },
        l.name),
    ),
  );

  const sheet = h("div", { class: "sheet-bg", onclick: (e) => {
    if (e.target.classList.contains("sheet-bg")) closeSheet();
  }},
    h("div", { class: "sheet", role: "dialog", "aria-modal": "true", tabindex: "-1", "aria-label": t("settings.title") },
      h("h2", {}, t("settings.title")),
      h("div", { class: "row" },
        h("div", { class: "label" }, t("settings.server")),
        h("div", { class: "val" }, (s.bind || "?") + ":" + (s.port || "?")),
      ),
      h("div", { class: "row" },
        h("div", { class: "label" }, t("settings.version")),
        h("div", { class: "val" }, s.version ? s.version + (s.build_id ? " (" + s.build_id + ")" : "") : "?"),
      ),
      h("div", { class: "row" },
        h("div", { class: "label" }, t("settings.sort")),
        h("div", { class: "val" }, s.device_sort ? t("sort." + s.device_sort) : "?"),
      ),
      h("div", { class: "row" },
        h("div", { class: "label" }, t("settings.token")),
        h("div", { class: "val" }, tokenPreview || t("settings.tokenEmpty")),
      ),
      h("div", { class: "row" },
        h("div", { class: "label" }, t("settings.lanExposed")),
        h("div", { class: "val" }, s.lan_exposed ? t("settings.lanExposed.yes") : t("settings.lanExposed.no")),
      ),
      h("div", { class: "row" },
        h("div", { class: "label" }, t("settings.language")),
        h("div", { class: "val" }, langSelect),
      ),
      h("div", { class: "row" },
        h("div", { class: "label" }, t("settings.about")),
        h("button", { class: "btn ghost small",
          onclick: () => {
            state.showSettings = false;
            state.showAbout = true;
            render();
            loadAbout();
          },
        }, t("settings.aboutOpen")),
      ),
      /* Only when a supervisor is there to start it again. Without one the
         endpoint answers 501, and a button that always fails is worse than no
         button. */
      s.supervised
        ? h("div", { class: "row" },
            h("div", { class: "label" }, t("settings.restart")),
            h("button", { class: "btn ghost small",
              onclick: () => {
                if (confirm(t("settings.restartConfirm"))) {
                  state.showSettings = false;
                  render();
                  restartServer();
                }
              },
            }, t("settings.restartButton")),
          )
        : null,
      // Classes, not inline `style` attributes: the server sends a strict
      // Content-Security-Policy without 'unsafe-inline'.
      h("div", { class: "sheet-actions" },
        h("button", { class: "btn ghost small spaced",
          onclick: closeSheet,
        }, t("settings.close")),
        h("button", { class: "btn small",
          onclick: () => {
            if (confirm(t("settings.reissueConfirm"))) {
              clearToken();
            }
          },
        }, t("settings.reissueToken")),
      ),
    ),
  );
  app.append(sheet);
}

async function loadAbout() {
  // Cache per host build: after a restart or a staged update the previous
  // About content (versions, OSS list) is wrong, not merely stale-looking.
  // status.build_id changes across both, so it is the invalidation key.
  const build = state.status ? state.status.build_id : null;
  if (state.about && state.about_build === build) return;
  try {
    state.about = await api("/api/about");
    state.about_build = build;
    if (state.showAbout) render();
  } catch (e) {
    console.warn("about fetch failed:", e);
  }
}

function renderAboutSheet() {
  const bg = h("div", {
    class: "sheet-bg",
    onclick: (e) => {
      if (e.target.classList.contains("sheet-bg")) closeSheet();
    },
  });

  const sheet = h("div", {
    class: "sheet about", role: "dialog", "aria-modal": "true", tabindex: "-1", "aria-label": t("about.title"),
  });

  sheet.append(
    h("div", { class: "about-head" },
      h("h2", {}, t("about.title")),
      h("button", { class: "icon-btn", title: t("settings.close"), "aria-label": t("settings.close"),
        onclick: closeSheet,
      }, "×"),
    ),
  );

  if (!state.about) {
    sheet.append(h("div", { class: "loading" }, t("loading")));
    bg.append(sheet); app.append(bg); return;
  }

  const a = state.about.app || {};

  sheet.append(
    h("div", { class: "about-block" },
      h("div", { class: "about-name" }, a.name || "Remote Audio"),
      h("div", { class: "meta" }, t("about.versionRow", { version: a.version || "?" })),
      // Prefer the localized copy: `description` comes from Cargo.toml, which
      // stays English because crates.io shows it.
      h("p", {}, tOptional("about.description") || a.description || ""),
    ),
  );

  sheet.append(
    h("div", { class: "about-block" },
      h("div", { class: "about-h" }, t("about.licenseSection")),
      h("div", {}, t("about.licenseBody", {
        name: a.name || "Remote Audio",
        license: a.license || "MIT",
        copyright: a.copyright || "",
      })),
    ),
  );

  sheet.append(
    h("div", { class: "about-block" },
      h("div", { class: "about-h" }, t("about.frontendSection")),
      h("div", {}, t("about.frontendBody")),
    ),
  );

  const oss = state.about.oss || [];
  const listBox = h("div", { class: "about-block" },
    h("div", { class: "about-h" }, t("about.ossSection", { count: oss.length })),
  );
  oss.forEach((o) => {
    // Facts (name / version / license) come from the server; the "why we use it"
    // note is UI prose and therefore comes from the language pack.
    const purpose = tOptional("about.crate." + o.name);
    listBox.append(
      h("div", { class: "oss-row" },
        h("div", { class: "oss-name" }, o.name + " " + o.version),
        h("div", { class: "oss-meta" },
          o.license + (purpose ? " · " + purpose : "")),
      ),
    );
  });
  sheet.append(listBox);
  sheet.append(renderAboutLinks(a));

  bg.append(sheet);
  app.append(bg);
}

/** Build the GitHub "new issue" URL with a pre-filled body.
 *
 *  Only four values are ever collected: app version, build id, host OS, and
 *  the browser UA. Device names are deliberately left out — Bluetooth
 *  endpoints are routinely named after their owner — and so are tokens and
 *  LAN addresses. */
function buildIssueUrl(a) {
  const body = t("report.template", {
    version: a.version || "?",
    build: a.build_id || "?",
    os: a.os || "?",
    ua: (navigator.userAgent || "?").slice(0, 200),
  });
  return a.issues_new + "?body=" + encodeURIComponent(body);
}

function renderAboutLinks(a) {
  const box = h("div", { class: "about-block" },
    h("div", { class: "about-h" }, t("about.linksSection")),
  );

  const links = [];
  if (a.repository) links.push([a.repository, t("about.linkRepo")]);
  if (a.author_site) links.push([a.author_site, t("about.linkSite")]);
  if (a.issues_new) links.push([buildIssueUrl(a), t("about.linkReport")]);

  links.forEach(([href, label]) => {
    box.append(h("a", {
      class: "about-link", href, target: "_blank", rel: "noopener noreferrer",
    }, label));
  });

  if (a.issues_new) {
    box.append(h("div", { class: "about-note" }, t("about.reportNote")));
  }
  return box;
}

// ---------- Toast ----------

let toastTimer = null;
function toast(msg, kind = "") {
  // Shown first: a live region that is still hidden is not read out.
  toastEl.hidden = false;
  toastEl.className = "toast" + (kind ? " " + kind : "");
  toastEl.textContent = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2400);
}

// ---------- Boot ----------

(async function boot() {
  await bootI18n();
  render();
  startPolling();
})();

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopPolling();
  else startPolling();
});
