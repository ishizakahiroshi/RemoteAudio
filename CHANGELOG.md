# Changelog

What changes for people who use Remote Audio. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-26

Remote Audio now lives in the notification area. It opens no console window, can
start at sign-in, brings its server back after a crash, and can be restarted from
the browser.

### Updating from 0.1.0

- Close the 0.1.0 console window first, update, then start the app once. If
  0.1.0 was set to start at sign-in, that entry is switched to the new version
  at this first start.
- Press **Finish setting up** in the welcome window. The program file has a new
  name, so Windows has to be asked again to let other devices on your network
  connect. The same button sets the app to start at sign-in and copies a share URL.
- If you use the zip, delete the old `audioremote.exe` once the new version runs.
- Your settings and tokens in `%APPDATA%\audioremote\config.toml` are kept, and
  share URLs you already opened or bookmarked keep working.

### Changed

- The program is now called **Remote Audio** and its file is `RemoteAudio.exe`
  (it was `audioremote.exe`). The npm package, the crate, the `audioremote`
  command of the npm package and the settings folder keep their names. Installed
  with `cargo install`, the command is now `RemoteAudio`.
- Started without a command, the app stays in the notification area instead of
  running a server in the terminal. `serve` still runs one server and opens the
  browser.
- Started with `audioremote` from the npm package, the app keeps running after
  the terminal is closed. The command says how to open and stop it, or why it
  could not start, and returns to the prompt. To stop the app, right-click its
  icon and choose **Quit**.
- A copy started with `npx audioremote` is not registered to start at sign-in,
  because npm may delete it. Install the app with `npm i -g audioremote` for that.
- `--install-autostart` also offers to add the firewall rule (Windows asks once),
  and `--uninstall-autostart` removes both.
- `token revoke` takes a name. To revoke by value, use
  `token revoke --by-value <token>`. Blank and duplicate token names are refused.
- An unknown option is an error. It used to start a server.
- `setup` asks its questions in a window of its own.
- The npm package needs Node.js 22 or later (it was 20).

### Added

- An icon in the notification area: open the app, copy the share URL, put a
  shortcut on the desktop, restart, stop and quit. A welcome window does the
  first setup in one click. English and Japanese.
- The server is started again after a crash, with growing pauses, and stops
  after repeated failures. `setup` can turn this off.
- Restart the server from the settings of the web page or with
  `POST /api/restart`.
- **Connect** and **Disconnect** for paired Bluetooth speakers in the device list.
- A test sound, played on the PC's current output.
- The web page can be used from the keyboard and names its controls for screen
  readers. It says when a token is refused or the PC does not answer, and the
  token box accepts a whole share URL.
- `loopback_bypass` in `config.toml`: set it to `false` to require the token on
  the PC itself too. Needed behind a reverse proxy.

### Fixed

- The web page opens in the browser's language on the first visit, also without
  a token.
- The device list could stay locked when something else changed the output right
  after a switch.
- Share URLs are offered only for addresses the server answers on, and an
  address the PC gets later (Wi-Fi, a new network) works without a restart.
- An old share link with a revoked token no longer replaces the working token
  the browser had saved.
- A damaged or unreadable `history.toml` is no longer overwritten.

### Security

- **If you run 0.1.0 behind a reverse proxy on the same PC, update and set
  `loopback_bypass = false`.** Requests relayed by the proxy were treated as the
  PC itself and could switch devices without a token.
- A token revoked while the server is starting is noticed. It could stay valid
  until the settings file changed again.
- A share URL copied from the app's icon or its windows stays out of the Windows
  clipboard history and off your other devices. The **Copy** button of the web
  page cannot do this and says so.
- Short tokens written by hand are hidden completely in `token list` and in the
  settings.
- Browsers are told not to store API responses, which can contain share URLs.
- Switching to a microphone or to an unplugged or disabled device is refused
  before anything is changed.

## [0.1.0] - 2026-07-31

First release: switch the default output device of a Windows 11 PC, its volume
and mute, from any browser on the LAN. On npm, crates.io and GitHub Releases.

[0.2.0]: https://github.com/ishizakahiroshi/RemoteAudio/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ishizakahiroshi/RemoteAudio/releases/tag/v0.1.0
