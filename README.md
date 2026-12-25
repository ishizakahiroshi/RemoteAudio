# Remote Audio

Switch your **Windows 11 host's default audio output device** from any browser on the LAN.
No more walking back to the host to change the output from Nest Hub Max to wired earphones
during a meeting — do it from a Hyper-V guest, WSL2, your phone, or another PC.

> Status: **v0.1.0 released** (2026-07-31) on npm, crates.io and GitHub Releases.
> The v0.2 resident UX is being prepared on `develop`; the Microsoft Store name
> **Remote Audio** is reserved (Product ID `9PC6L3B67FV9`) and its first submission
> is pending. Scoop is intentionally not a supported v0.2 channel.

---

## How it works

```
Browser / phone / other PC
        ↓ HTTP(S)
Remote Audio server (Rust, runs as your logon user on the Windows 11 host)
        ↓ windows crate (COM)
Windows Core Audio (IMMDeviceEnumerator / IPolicyConfig)
        ↓
Physical devices (Nest Hub Max / wired earphones / headphones / …)
```

- The server runs in **your physical console session** (not as a SYSTEM service, and not inside an RDP session — audio endpoints belong to the interactive user's physical session; from an RDP session you only see the virtual "Remote Audio" endpoint).
- Default bind is **`0.0.0.0:17650`** — exposed to the LAN out of the box, because controlling the host from another machine is the whole point. Non-loopback clients require a bearer token; loopback (the host itself) is bypassed. Lock it down to `127.0.0.1` with `RemoteAudio setup` if you don't need remote control.
- Console / Multimedia / Communications default endpoints are always **switched together** (otherwise meeting apps still route to the old device via the Communications default).
- The Web UI controls the **master volume and mute state** of the current default Multimedia output. Volume is per output device, so it follows the selected endpoint after a device switch.
- Switching is done by **device ID**, not display name (display names change on reconnect).

## Supported platforms

| Side | Support |
|---|---|
| Server (host) | **Windows 11 only.** Windows 10 is not officially supported. macOS / Linux are out of scope. |
| Client (browser) | Any modern browser on any OS. The built-in Web UI is served by the host binary. |

## Install

**npm** (primary — no Rust toolchain needed):

```powershell
npm i -g audioremote
# or try it without installing (this copy cannot be set to start at sign-in):
npx audioremote
```

The platform-specific Rust binary ships via `optionalDependencies` (esbuild / Biome style), so
`npm i` pulls the right executable for your machine. Package-manager installs skip Mark of the Web,
so SmartScreen warnings are avoided.

**GitHub Releases** (Node-free): download `audioremote-win32-x64.zip` from the
[latest release](https://github.com/ishizakahiroshi/RemoteAudio/releases/latest), verify it against
the published `SHA256SUMS.txt`, and run the extracted `RemoteAudio.exe`.

The package and crate namespace remains `audioremote` for compatibility; the
native executable distributed by v0.2 and later is `RemoteAudio.exe`.

**winget** (v0.2; available after the first manifest submission):

```powershell
winget install ishizakahiroshi.RemoteAudio
```

**Microsoft Store**: **Remote Audio** is reserved and the MSIX identity is now
`ishizakahiroshi.RemoteAudio`. The first submission is still pending. The Store
edition will be installed and updated by Microsoft, carries Microsoft's signature,
and targets Windows 11 (build 22000 or later); it is not a portable download.

**Scoop** is not a supported v0.2 install path. The manifest under
`packaging/scoop/` is retained as a learning/reference artifact; use the Store or
winget for supported package-manager installs.

**crates.io** (builds from source, needs Rust 1.85+):

```powershell
cargo install audioremote
```

npm, GitHub Releases and crates.io have been live since v0.1.0. The winget manifest is prepared
for v0.2, but its first external publication is still pending. Once available, the supported
package-manager path will unpack the same zip attached to the GitHub release and check it against
the same `SHA256SUMS.txt`, so there is no separate build to distrust. The binary is **unsigned**
— see Security posture for the warning and verification details.

## Getting started, end to end

Only the **host** installs anything. The guest opens a URL and that's it — a phone, a Linux box, or
another Windows machine all work the same way.

**On the host, once:**

1. Install it (see above).
2. Run `RemoteAudio.exe`, or `audioremote` if you installed it with npm. It stays in the
   notification area and shows a welcome window.
3. Press **Finish setting up** once. It registers autostart, asks once for the LAN firewall
   permission, and copies a share URL containing a connection token. The same actions are
   available from the tray later; `RemoteAudio share` prints all share URLs explicitly.

Installed with npm, every `RemoteAudio …` command in this document is also available as
`audioremote …` (for example `audioremote share`). `audioremote` on its own starts the app apart
from the terminal: the command waits until the app is up, prints how to open and stop it, and
returns to the prompt, and the app keeps running after the window is closed. To stop it, right-click
its icon and choose **Quit**; Ctrl+C in the terminal does not reach it. If the app cannot start —
the port is taken, or `config.toml` has a mistake — the command prints the reason and exits with a
non-zero code, and the app does not stay. Every other command stays in the terminal as usual.

`npx audioremote` runs a copy that npm keeps in a temporary place and may delete, so it is not
registered to start at sign-in: **Finish setting up** and `--install-autostart` say so and change
nothing. Quit that copy and install the app with `npm i -g audioremote` to use it every day.

**On the guest, once:**

1. Paste that URL into a browser and open it. The token rides in the URL fragment (`#t=…`), which
   browsers never send to the server; the page reads it and keeps it in `localStorage`.
2. Bookmark the page. From then on the bare URL is enough — there is no token to type in.

**Every day:** open the bookmark and press the device you want. Console, Multimedia, and
Communications switch together, so nothing is left routed to the old endpoint.

## Build from source (developer)

```powershell
# On Windows 11 with Rust 1.85 or newer (see `rust-version` in Cargo.toml)
cargo build            # dev build
cargo run              # starts the resident supervisor
cargo test
cargo clippy --all-targets --all-features -- -D warnings
cargo fmt --all
npm test               # npm launcher, Web UI and publish workflows
```

`cargo build --release` produces `target/release/RemoteAudio.exe`.

## Command line

```text
RemoteAudio                     run the resident supervisor (default)
RemoteAudio serve               run one server directly and open the browser
RemoteAudio serve --no-open     run one server directly without opening a browser
RemoteAudio setup               interactive config wizard (bind / token / sort / port / recovery)
RemoteAudio list                list playback endpoints + current defaults
RemoteAudio set <id>            switch the default output device
RemoteAudio share               print the LAN URLs with the token in full
RemoteAudio token list          list tokens (masked)
RemoteAudio token list --show   list tokens in full
RemoteAudio token add <name>    issue a new named token
RemoteAudio token revoke <name>
RemoteAudio token revoke --by-value <token>
```

`RemoteAudio setup` asks its questions in a console window of its own, which
closes after you press Enter at the end. The installed `RemoteAudio.exe` has no
console of its own, so the shell you type the command into goes straight back
to its prompt; a separate window keeps your answers from reaching the shell
instead of the wizard.

`token add` and `token revoke` take effect on a **running** server within a
second — no restart. Everything else in `config.toml` (bind, port,
`allowed_networks`, `device_sort`, and resident crash recovery) is read once at
startup. Token names are trimmed, blank names are rejected, and duplicate active
names are rejected. Revoking by token value requires the explicit
`--by-value` form. Resident mode retries an unexpectedly stopped server with increasing
waits, then stops after repeated failures; run `RemoteAudio setup` to turn that
recovery off.

## Volume and mute

Open the built-in Web UI from the host or a LAN client. The master-volume control
uses the current default **Multimedia** render endpoint and provides a 0–100%
slider plus mute/unmute. Changes made in Windows are picked up by the Web UI's
three-second refresh, and switching the output device refreshes the control for
the new endpoint.

The same state is available through the authenticated HTTP API:

```text
GET  /api/volume
POST /api/volume   {"level": 0.5}
POST /api/volume   {"muted": true}
```

`level` is a finite scalar from `0.0` to `1.0`; invalid requests return HTTP
400. Only the fields present in the body are applied, so a mute-only request
cannot clobber a level someone changed in Windows a moment earlier. The
bearer-token, Host-header, allowlist and same-origin checks all apply.

## Bluetooth speakers

A paired Bluetooth speaker stays in the device list even while it is not
connected. Its card has a **Connect** button that asks Windows to connect to it
(the same request as the Settings app's Connect); a connected one has
**Disconnect**, which lets the speaker go back to its other sources. Connecting
does not change the default output — tap the card afterwards to switch to it.

A speaker that is busy with another source (for example an Echo playing an
Alexa multi-room group) may ignore the first request, so Connect asks again
every 3 seconds for up to 45 seconds. On such a speaker, connecting and then
playing from the PC takes the speaker over, which stops what it was playing.

```text
POST /api/devices/<id>/connect
POST /api/devices/<id>/disconnect
```

Both answer `204` once Windows has the request; whether the speaker accepted
shows up as the device's `state` in `GET /api/devices`, which also reports
`"bluetooth": true` for these endpoints. Whether the volume slider changes the
speaker's own volume depends on the speaker: Windows passes it on only when the
speaker supports AVRCP Absolute Volume, and otherwise only lowers what the PC
sends.

## HTTP API

What the Web UI uses, for scripts and shortcuts. LAN clients send
`Authorization: Bearer <token>`. A refused token (`401`) or address (`403`) is answered in plain
text, any other error as JSON with a `message`.

| Request | What it does |
|---|---|
| `GET /api/status` | version, bind address, current default device per role |
| `GET /api/devices` | playback devices with `id`, `name`, `state` and default flags |
| `POST /api/devices/<id>/default` | switch all three roles to a device. `204` when done; `400` when it is not an active playback device, `500` when Windows does not know the ID |
| `POST /api/devices/<id>/connect`, `…/disconnect` | see Bluetooth speakers |
| `GET /api/volume`, `POST /api/volume` | see Volume and mute |
| `POST /api/test-sound` | play a short tone on the host's current default output |
| `POST /api/restart` | restart the server. `202` when accepted; `501` when it was started with `RemoteAudio serve`, where nothing would start it again |

A device ID contains `{`, `}` and `.`, so percent-encode it in the URL:

```powershell
$h = @{ Authorization = "Bearer <token>" }
$base = "http://<host>:17650"
$d = (Invoke-RestMethod "$base/api/devices" -Headers $h).devices | Where-Object name -like "Headphones*"
Invoke-RestMethod "$base/api/devices/$([uri]::EscapeDataString($d.id))/default" -Method Post -Headers $h
```

## Start at logon

Register the current executable in the per-user HKCU Run key:

```powershell
.\target\release\RemoteAudio.exe --install-autostart
```

Remove only Remote Audio's own Run value with:

```powershell
.\target\release\RemoteAudio.exe --uninstall-autostart
```

The registered command is the quoted absolute exe path followed by `supervise`,
so signing in puts an icon in the notification area and keeps the server alive
behind it. No console window appears, at logon or otherwise.

Installing also offers to add an inbound firewall rule for the configured port
on private and domain networks, which needs **one** UAC prompt. Declining costs
you the rule, not the logon entry — the command reports what to run later from
an elevated prompt. Uninstalling removes both, and asks for elevation again for
the firewall half.

If the exe is moved, run the install command again. A copy running from a
temporary folder, or fetched by `npx`, is not registered: the entry would stop
working as soon as that folder is cleaned up. The command says what to do instead.

## Roadmap

- **v0.1** — Host server + HTTP API + built-in Web UI, including device switching,
  master volume/mute, and minimal per-user autostart (released 2026-07-31).
- **v0.2** — Host-side resident UX: tray icon, no console window, full autostart
  (firewall rule, restart and crash recovery), remote restart, plus winget /
  Microsoft Store distribution. **Nothing new to install on the guest.**
- **v0.3+** — Automatic HTTPS provisioning, and a PWA entry point on top of it
  (a PWA needs a secure context, which plain `http://` on a LAN address is not).
  Per-app volume (the Windows volume mixer, from the guest) also sits here: it
  only earns its keep when two apps play at once, which this host does not do.

Guests stay on the browser. Open the share URL once and the token is kept in
`localStorage`, so a bookmark is all you need afterwards. Shipping a native guest
app is a non-goal (see below). The core architecture (host-resident server + HTTP
API) does not change between versions.

## Configuration

Config lives at `%APPDATA%\audioremote\config.toml` (created automatically on first run). It looks like this:

```toml
[server]
bind = "0.0.0.0"     # LAN-exposed by default; "127.0.0.1" to lock to this host
port = 17650
allowed_networks = []   # optional allowlist: ["203.0.113.0/24", "198.51.100.5"]; empty = any
loopback_bypass = true  # false when a reverse proxy on this host forwards to the server

[auth]
require_token = true

# One or more named bearer tokens (first run generates a "default").
# Manage with `RemoteAudio token add|revoke|list`.
[[auth.tokens]]
name = "default"
token = "ar_live_..."   # auto-generated on first run
revoked = false

[audio]
device_sort = "state"   # "state" | "name" | "recent"

[tray]
auto_restart = true       # resident mode retries a crashed server; setup can turn it off
```

Notes on hand-editing:

- `bind` accepts an IPv4/IPv6 literal or `localhost`; host names are not
  resolved and `port = 0` is refused. An unusable value is reported at startup
  with the reason instead of failing obscurely.
- `allowed_networks` accepts CIDR (`"203.0.113.0/24"`) or a bare address
  (`"203.0.113.20"`, treated as a single host). Entries that parse as neither
  match nothing — the startup banner names them so a typo does not read as "the
  server ignores my LAN".
- `loopback_bypass` (default `true`) lets the host's own browser skip the token
  and `allowed_networks`. Set it to `false` when a reverse proxy runs on the
  same machine (see "Plain HTTP, and what that costs"): every loopback request
  then needs the token and is checked against `allowed_networks` like any LAN
  client, and the Web UI on the host asks for the token once. The Web UI on the
  host also stops listing the "Open on another machine" share URLs; use
  `RemoteAudio share` to print them instead.
- Console / Multimedia / Communications are **always** switched together; there
  is no setting for it (see Non-goals).
- `tray.auto_restart` applies only to the resident supervisor. Direct
  `RemoteAudio serve` runs one server and never starts a replacement child.

Device usage history (for `device_sort = "recent"`) is stored separately in `%APPDATA%\audioremote\history.toml` so editing config by hand does not clobber it.

## Security posture

- **Exposed to the LAN by default** (`bind = "0.0.0.0"`). The Windows Firewall prompt on first run is the outer gate; the bearer token is the inner gate. Lock down with `RemoteAudio setup` (bind `127.0.0.1`) if you don't want remote control.
- Bearer token authentication required for every **non-loopback** client on all API endpoints; loopback (the host itself) is bypassed. A loopback request that a reverse proxy relayed (it carries a forwarding header such as `X-Forwarded-For`) is not the host itself and needs the token too, and with `loopback_bypass = false` every loopback request does. Tokens are named and individually revocable — `RemoteAudio token add|revoke|list`.
- **Revocation is immediate.** The running server re-reads the token set when `config.toml` changes (checked at most once a second), so `token revoke` stops a leaked token without a restart. Writes are atomic, so the server never reads a half-saved file.
- **DNS-rebinding guard**: a request is accepted only when its `Host` header matches loopback or a current LAN IP, so a malicious page whose DNS re-resolves to `127.0.0.1` cannot reach the API. Applies to the Web UI assets as well, not just the API.
- Optional **allowlist** (`allowed_networks`) refuses source IPs outside the listed networks before token checking. Loopback (the host itself) is exempt unless `loopback_bypass = false`, which subjects loopback requests to the list as well.
- **Cross-origin writes are refused.** Because loopback skips the token, any web page could otherwise `fetch()` a device switch at `127.0.0.1` while you browse. When a browser sends `Sec-Fetch-Site`, a state-changing request must say `same-origin` or `none`; from a browser too old to send it, the `Origin` must match the request's `Host`. Non-browser clients (curl, scripts) send neither header and are unaffected. No CORS handler is installed, so cross-origin **reads** stay blocked by the browser.
- **Framing is refused** (`Content-Security-Policy: frame-ancestors 'none'` + `X-Frame-Options: DENY`), so the token-free loopback UI cannot be used for clickjacking. Every response also carries `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- **Tokens are masked in console output.** Resident mode does not print share URLs. Direct `serve` masks existing tokens on startup; only a newly generated first-run token is shown there, while the explicit `RemoteAudio share` command prints full URLs on demand. `token list` masks by default (`--show` to reveal). This keeps live credentials out of scrollback, screen shares and redirected logs.
- The resident welcome screen does **not** copy a live share URL silently at launch. It explains that the URL contains a connection token and copies it only after the user presses the setup button or the tray copy action; the completion dialog says what was copied.
- **A share URL copied from the app's icon or its windows stays out of the Windows clipboard history (Win+V) and is not synchronized to your other devices.** It pastes as usual; the copy is marked with the clipboard formats Windows provides for this, which other clipboard managers may or may not respect. If the mark cannot be set, the copy fails and says so. **This does not cover a URL copied anywhere else**: a web page cannot set those marks, so the **Copy** button in the Web UI on the host leaves the URL, token included, in the history when you have it turned on, and so does copying the output of `RemoteAudio share` from a terminal. Use the icon's menu, or remove the entry in Win+V afterwards.
- The tray can also create an Internet Shortcut (`.url`) on the Desktop for a selected LAN address. This is an explicit, confirmed action because the file stores the live connection token; treat the shortcut like a password.
- When bound to LAN, the guest UI shows a **"LAN exposed"** badge as a reminder.
- No unsigned exe direct-download flow is recommended for end users; use the npm channel to avoid SmartScreen prompts.

### Plain HTTP, and what that costs

v0.1 speaks **HTTP, not HTTPS**. On a LAN segment you control that is a
considered trade, not an oversight — but be clear about it: the bearer token
travels in a header in the clear, so anyone able to sniff the segment (an
untrusted Wi-Fi AP, an ARP-spoofing device) can capture and replay it until you
revoke it. Accordingly:

- Run it on a **trusted private LAN** only. Choose "Private networks" at the
  Windows Firewall prompt, never "Public".
- Narrow the reachable set with `allowed_networks`, and issue **one token per
  device** so a single leak can be revoked without disturbing the others.
- If you need transport encryption, put a TLS reverse proxy in front and take the
  server off the LAN entirely: `RemoteAudio setup` → bind `127.0.0.1`, then have
  the proxy (Caddy, nginx, IIS ARR) terminate TLS on the same machine and forward
  to `http://127.0.0.1:17650`. Send the **upstream** authority as `Host` —
  `proxy_set_header Host 127.0.0.1:17650;` in nginx, `header_up Host {upstream_hostport}`
  in Caddy — because the rebinding guard only accepts loopback and this host's own
  LAN IPs, not your proxy's hostname. Writes still work: modern browsers send
  `Sec-Fetch-Site: same-origin`, which is checked instead of comparing `Origin` to
  `Host`. A browser old enough to omit that header would need `Origin` rewritten to
  match as well; a first-class "trusted hostname" setting remains deferred and is
  not scheduled for a specific milestone.
- **Turn the loopback exemption off: set `loopback_bypass = false` under
  `[server]` in `config.toml` and restart.** Every client behind the proxy reaches
  the server from `127.0.0.1`, the same address as the host's own browser. With the
  setting off, every request needs the bearer token whatever the proxy sends: open
  `https://<proxy>/#t=<token>` once on each device (`RemoteAudio token list --show`
  prints the token), including the browser on the host itself. Required for any
  proxy setup; without it, LAN clients behind a proxy that adds no forwarding
  header can switch devices and change the volume without a token.
- **Also have the proxy mark what it relays.** Caddy's `reverse_proxy` adds
  `X-Forwarded-For` on its own; in nginx add
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. A request carrying
  `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`,
  `X-Real-IP` or `Via` is always treated as a LAN client (token required, no share
  URLs), even with `loopback_bypass = true` — a second line of defence, not a
  substitute for the setting.
- Behind a proxy the server only sees the proxy's address, so restrict sources at
  the proxy and leave `allowed_networks` empty: when it is set, relayed requests
  (and, with `loopback_bypass = false`, every request from the proxy) are refused
  like any other address outside the list.
- Automatic HTTPS provisioning (mkcert, self-signed helpers) stays out of scope;
  see Non-goals.

## Non-goals and deferred work

- Global hotkeys. **Dropped for good** — this product is operated from the guest,
  so a host-side hotkey contradicts the premise.
- A native guest client (Tauri / iOS / Android). **Dropped for good** — guests
  already work with nothing but a browser, so shipping an executable would only
  add an install step and give up phone / Linux / any-device reach.
- Per-role (Console / Multimedia / Communications) individual switching UI.
- Per-app volume control. Deferred to v0.3+ because it only earns its keep when
  two applications are playing at once; v0.2 keeps the master-volume control.
- macOS / Linux server implementations.
- Windows 10 official support.
- Automatic HTTPS provisioning, mkcert integration, and self-signed helpers.
- Code signing for direct-download executables. The Microsoft Store re-signs its
  package; direct downloads remain unsigned and are accompanied by SHA256 checksums.

## Project layout

```
audioremote/
├── src/                        Rust sources (binary crate)
├── web/                        embedded Web UI (vanilla JS, no build step)
├── bin/audioremote.js          npm launcher (resolves + runs the native binary)
├── npm/platforms/              per-platform npm packages carrying the .exe
├── test/                       node:test suite (npm launcher, Web UI, publish workflows)
├── tests/                      cargo integration tests (how the real exe reports its start)
├── packaging/                  winget / MSIX / Scoop sources and the exe manifest
├── assets/                     icon source and MSIX logos
├── Cargo.toml                  package definition
├── CLAUDE.md / AGENTS.md       AI entry points
├── LICENSE                     MIT
├── scripts/                    secrets-scan + hook installer
├── .githooks/                  layer 2 pre-commit
├── .github/workflows/          CI (validate.yml) + release + secrets-scan
└── docs/
    └── local/                  plan / recap / bugfix / mockup (gitignored — local-only)
```

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Hiroshi Ishizaka (ishizakahiroshi).
