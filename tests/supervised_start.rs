//! What a supervised server tells its parent about its start, checked on the
//! real executable: the app in the notification area repeats it to whoever
//! typed `audioremote` in a terminal.
//!
//! Every run has a settings folder of its own and listens on 127.0.0.1 only, so
//! nothing here touches the settings, the LAN or the firewall of the machine it
//! runs on.
#![cfg(windows)]

use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

const LISTENING: &str = "__audioremote_listening__";
const FAILED: &str = "__audioremote_start_failed__ ";

/// A supervised `serve` with `server` as its `[server]` settings. Ended, and its
/// folder removed, when dropped.
struct Server {
    child: Child,
    dir: PathBuf,
}

impl Server {
    fn start(name: &str, server: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("audioremote-start-{name}-{}", std::process::id()));
        let settings = dir.join("audioremote");
        std::fs::create_dir_all(&settings).expect("create the settings folder");
        std::fs::write(
            settings.join("config.toml"),
            format!("[server]\nbind = \"127.0.0.1\"\n{server}\n[tray]\nui_language = \"en\"\n"),
        )
        .expect("write the settings");
        let child = Command::new(env!("CARGO_BIN_EXE_RemoteAudio"))
            .args(["serve", "--no-open"])
            .env("APPDATA", &dir)
            .env("AUDIOREMOTE_SUPERVISED", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("start the server");
        Self { child, dir }
    }

    /// The first thing it says about its start.
    fn answer(&mut self) -> String {
        let stdout = self.child.stdout.take().expect("stdout is piped");
        BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
            .find(|line| line == LISTENING || line.starts_with(FAILED))
            .expect("the server ended without a word")
    }

    /// The reason it gives for not starting; it must also exit as a failure.
    fn reason(&mut self) -> String {
        let answer = self.answer();
        let json = answer.strip_prefix(FAILED).expect("it started");
        let code = self.child.wait().expect("wait for the server").code();
        assert_eq!(code, Some(1));
        serde_json::from_str(json).expect("the reason is a JSON string")
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn a_taken_port_is_named_together_with_the_way_out() {
    let taken = TcpListener::bind("127.0.0.1:0").expect("take a port");
    let port = taken.local_addr().expect("its number").port();

    let reason = Server::start("taken", &format!("port = {port}")).reason();
    assert!(
        reason.contains(&format!("Port {port} is in use")),
        "{reason}"
    );
    assert!(reason.contains("audioremote setup"), "{reason}");
}

#[test]
fn settings_that_cannot_work_are_quoted_with_their_file() {
    let reason = Server::start("settings", "port = 0").reason();
    assert!(reason.contains("port must be 1-65535"), "{reason}");
    assert!(reason.contains("config.toml"), "{reason}");
}

#[test]
fn an_open_port_is_announced() {
    // Taken and let go again: a number nothing else is using right now.
    let free = TcpListener::bind("127.0.0.1:0").expect("find a port");
    let port = free.local_addr().expect("its number").port();
    drop(free);

    let mut server = Server::start("open", &format!("port = {port}"));
    assert_eq!(server.answer(), LISTENING);
    std::net::TcpStream::connect(("127.0.0.1", port)).expect("the port is open");
}
