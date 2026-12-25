//! Answering the npm launcher that started this process.
//!
//! `audioremote` typed in a terminal starts the resident app apart from that
//! terminal, so that closing the window does not end the app. The price is that
//! nothing the app prints can be read there any more — and a start that fails
//! would look exactly like one that worked. So the launcher keeps hold of one
//! thing, the app's stdout, waits for a single report on it, prints that, and
//! leaves with a matching exit code. The other end is `bin/audioremote.js`.

use std::fs::File;
use std::io::{self, Write};
use std::net::SocketAddr;

use crate::lang::Strings;

/// Set by the launcher on the process it wants a report from.
const LAUNCHER_ENV: &str = "AUDIOREMOTE_LAUNCHER";

/// What the report line starts with; JSON follows. A marker, because a stdout
/// anything can print to needs a way to tell the report from everything else.
const REPORT_MARKER: &str = "__audioremote_launch__";

/// A launcher that is waiting to hear how the start went. Consumed by the one
/// report it reads.
pub struct Launcher {
    pipe: File,
}

impl Launcher {
    /// The launcher waiting for this process, if one started it.
    ///
    /// Takes stdout away from the rest of the program: the launcher leaves after
    /// the report, and a `println!` into a pipe nobody reads panics, which would
    /// end the app minutes or days after a perfectly good start. Without a
    /// stdout, printing does nothing — as when Explorer starts the app.
    pub fn take() -> Option<Self> {
        use std::os::windows::io::FromRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Console::{GetStdHandle, SetStdHandle, STD_OUTPUT_HANDLE};

        let asked = std::env::var_os(LAUNCHER_ENV).is_some_and(|value| value == "1");
        // The request is for this process, not for anything it starts.
        std::env::remove_var(LAUNCHER_ENV);
        if !asked {
            return None;
        }
        let inherited = unsafe {
            let handle = GetStdHandle(STD_OUTPUT_HANDLE).ok()?;
            SetStdHandle(STD_OUTPUT_HANDLE, HANDLE::default()).ok()?;
            File::from_raw_handle(handle.0)
        };
        // The handle we were given is inheritable, so the server started next
        // would hold the pipe open as well. A clone is not.
        let pipe = inherited.try_clone().ok()?;
        Some(Self { pipe })
    }

    /// The app is up: say so, and how to open and stop it. `from_npx` adds that
    /// this copy cannot be started at sign-in.
    pub fn started(self, strings: &Strings, url: &str, from_npx: bool) {
        self.report(true, &started_text(strings, url, from_npx));
    }

    /// The app was up already, so there was nothing to start.
    pub fn already_running(self, strings: &Strings, url: &str) {
        self.report(true, &already_running_text(strings, url));
    }

    /// The app is not running, for the reason in `body`.
    pub fn failed(self, strings: &Strings, body: &str) {
        self.report(false, &failed_text(strings, body));
    }

    /// Best effort: the terminal may have been closed while the app was
    /// starting, which is no reason not to go on.
    fn report(mut self, ok: bool, message: &str) {
        let _ = writeln!(self.pipe, "{}", report_line(ok, message));
        let _ = self.pipe.flush();
    }
}

/// One line whatever the message holds: JSON escapes the line breaks.
fn report_line(ok: bool, message: &str) -> String {
    let report = serde_json::json!({ "ok": ok, "message": message });
    format!("{REPORT_MARKER} {report}")
}

fn started_text(strings: &Strings, url: &str, from_npx: bool) -> String {
    let mut text = format!(
        "{}\n\n{}",
        strings.get("launch.started"),
        how_to_text(strings, url)
    );
    if from_npx {
        text.push_str("\n\n");
        text.push_str(&strings.get("launch.npxNote"));
    }
    text
}

fn already_running_text(strings: &Strings, url: &str) -> String {
    format!(
        "{}\n\n{}",
        strings.get("tray.alreadyRunning.title"),
        how_to_text(strings, url)
    )
}

/// How to open the app, and how to stop it: Ctrl+C no longer reaches it.
fn how_to_text(strings: &Strings, url: &str) -> String {
    let quit = strings.get("tray.menu.quit");
    strings.format("launch.howTo", &[("url", url), ("quit", &quit)])
}

fn failed_text(strings: &Strings, body: &str) -> String {
    format!("{}\n\n{body}", strings.get("tray.cannotStart.title"))
}

/// Why the server is not listening on `addr`, in words that name what to do.
/// `from_npx`: there is no `audioremote` command to send the user to.
pub fn listen_failure(
    strings: &Strings,
    error: &io::Error,
    addr: SocketAddr,
    config_path: &str,
    from_npx: bool,
) -> String {
    let key = match error.kind() {
        io::ErrorKind::AddrInUse => "launch.portInUse",
        // Not about rights: Windows answers this for a port another program
        // holds exclusively, and for one it has reserved.
        io::ErrorKind::PermissionDenied => "launch.portRefused",
        io::ErrorKind::AddrNotAvailable => "launch.noSuchAddress",
        _ => "tray.cannotStart.otherBody",
    };
    let setup = if from_npx {
        "npx audioremote setup"
    } else {
        "audioremote setup"
    };
    strings.format(
        key,
        &[
            ("setup", setup),
            ("address", &addr.ip().to_string()),
            ("port", &addr.port().to_string()),
            ("path", config_path),
            ("detail", &error.to_string()),
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "http://127.0.0.1:17650/";

    #[test]
    fn a_report_is_one_line_the_launcher_can_read() {
        let line = report_line(false, "first\nsecond \"quoted\"");
        assert!(!line.contains('\n'), "{line}");
        let json = line
            .strip_prefix("__audioremote_launch__ ")
            .expect("the marker bin/audioremote.js looks for");
        let report: serde_json::Value = serde_json::from_str(json).expect("JSON");
        assert_eq!(report["ok"], false);
        assert_eq!(report["message"], "first\nsecond \"quoted\"");
    }

    #[test]
    fn a_start_says_how_to_open_and_stop_the_app() {
        for language in ["en", "ja"] {
            let strings = Strings::load(language);
            for text in [
                started_text(&strings, URL, false),
                already_running_text(&strings, URL),
            ] {
                assert!(text.contains(URL), "{text}");
                // The words on the icon's menu, not a paraphrase of them.
                assert!(text.contains(&strings.get("tray.menu.quit")), "{text}");
                assert!(!text.contains('{'), "{text}");
                assert!(!text.contains("npm i -g"), "{text}");
            }
        }
    }

    #[test]
    fn a_start_through_npx_says_how_to_install() {
        for language in ["en", "ja"] {
            let text = started_text(&Strings::load(language), URL, true);
            assert!(text.contains("npm i -g audioremote"), "{text}");
        }
    }

    #[test]
    fn a_port_problem_names_the_port_and_the_way_out() {
        let addr: SocketAddr = "0.0.0.0:17650".parse().unwrap();
        for language in ["en", "ja"] {
            let strings = Strings::load(language);
            for kind in [io::ErrorKind::AddrInUse, io::ErrorKind::PermissionDenied] {
                let error = io::Error::from(kind);
                for from_npx in [false, true] {
                    let text = listen_failure(&strings, &error, addr, r"X:\config.toml", from_npx);
                    assert!(text.contains("17650"), "{text}");
                    assert!(text.contains("audioremote setup"), "{text}");
                    // npx puts no `audioremote` on the PATH.
                    assert_eq!(text.contains("npx audioremote setup"), from_npx, "{text}");
                    assert!(!text.contains('{'), "{text}");
                }
            }
        }
    }

    #[test]
    fn an_address_this_pc_does_not_have_names_the_setting() {
        let addr: SocketAddr = "192.0.2.10:17650".parse().unwrap();
        let error = io::Error::from(io::ErrorKind::AddrNotAvailable);
        for language in ["en", "ja"] {
            let text = listen_failure(
                &Strings::load(language),
                &error,
                addr,
                r"X:\config.toml",
                false,
            );
            assert!(text.contains("192.0.2.10"), "{text}");
            assert!(text.contains("bind"), "{text}");
            assert!(text.contains(r"X:\config.toml"), "{text}");
            assert!(!text.contains('{'), "{text}");
        }
    }

    #[test]
    fn any_other_problem_keeps_what_windows_said() {
        let addr: SocketAddr = "0.0.0.0:17650".parse().unwrap();
        let error = io::Error::other("something else entirely");
        let text = listen_failure(&Strings::load("en"), &error, addr, r"X:\config.toml", false);
        assert!(text.contains("something else entirely"), "{text}");
    }
}
