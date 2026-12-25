// No console window in a release build. Debug keeps one, because `cargo run`
// with nowhere to print is a miserable way to develop — and the attribute only
// has to be right in the artifact people actually install.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod about;
#[cfg(windows)]
mod assets;
#[cfg(windows)]
mod audio;
#[cfg(windows)]
mod auth;
mod autostart;
#[cfg(windows)]
mod callout;
#[cfg(windows)]
mod clipboard;
#[cfg(windows)]
mod config;
#[cfg(windows)]
mod history;
#[cfg(windows)]
mod lang;
#[cfg(windows)]
mod launcher;
#[cfg(windows)]
mod net;
#[cfg(windows)]
mod server;
#[cfg(windows)]
mod splash;
#[cfg(windows)]
mod supervisor;
#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod welcome;

/// What a bare `RemoteAudio.exe` does.
///
/// `supervise` and not `serve` since v0.2: with no console window, a
/// double-clicked exe that only starts a server puts *nothing* on screen. The
/// supervisor shows a notification-area icon, so the app is visibly running and
/// reachable from the first click.
const DEFAULT_COMMAND: &str = "supervise";

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(String::as_str).unwrap_or(DEFAULT_COMMAND);

    // Must happen before the first `println!`: a release build starts with no
    // console at all, and anything printed before the attach is gone for good.
    #[cfg(windows)]
    if reads_answers_from_a_terminal(cmd) {
        open_own_console();
    } else if prints_to_a_terminal(cmd) {
        attach_parent_console();
    }

    match cmd {
        "--help" | "-h" | "help" => banner(),
        "--install-autostart" => run_install_autostart(),
        "--uninstall-autostart" => run_uninstall_autostart(),
        // Internal: the elevated half of the two commands above. Deliberately
        // absent from the banner — `elevate_self` is the only caller.
        "--firewall-install" => run_firewall_helper(args.get(2).map(String::as_str)),
        "--firewall-uninstall" => run_firewall_helper_uninstall(),
        "serve" => {
            let no_open = args.iter().skip(2).any(|a| a == "--no-open");
            run_serve(no_open);
        }
        "supervise" => run_supervise(),
        "list" => run_list(),
        "set" => run_set(args.get(2).map(String::as_str)),
        "share" => run_share(),
        "token" => run_token(&args),
        "setup" | "--setup" => run_setup(),
        // `RemoteAudio.exe --no-open` still means "serve", the way it did in
        // v0.1. Only that flag: any other unknown `--flag` (a typo, `--version`)
        // used to start an unsupervised, windowless server that held the port
        // and printed nothing. It is an unknown subcommand now. A *bare*
        // `RemoteAudio.exe` does not land here — see `DEFAULT_COMMAND`.
        "--no-open" => run_serve(true),
        "" => {
            let no_open = args.iter().skip(1).any(|a| a == "--no-open");
            run_serve(no_open);
        }
        other => {
            eprintln!("unknown subcommand: {other}");
            eprintln!();
            banner();
            std::process::exit(2);
        }
    }
}

/// Whether `cmd` exists to print something at a person.
///
/// The exceptions matter more than the rule. `serve` and `supervise` outlive the
/// shell that started them, and a resident process writing into a prompt
/// somebody is still typing at is worse than staying quiet — `RemoteAudio share`
/// is how you get the URLs back afterwards. The firewall helpers run elevated on
/// another desktop with no console to borrow, and answer through their exit
/// code. Everything else, including a typo, gets a console: an error message
/// nobody can read is the same as no error at all.
#[cfg(windows)]
fn prints_to_a_terminal(cmd: &str) -> bool {
    match cmd {
        "serve" | "supervise" | "--firewall-install" | "--firewall-uninstall" => false,
        // The v0.1 spellings of `serve`, routed to the server in `main`.
        "--no-open" | "" => false,
        // Everything else prints: the help, the wizards, and every unknown
        // command or flag, whose error has to be readable.
        _ => true,
    }
}

/// Whether `cmd` asks questions and reads the answers typed at a console.
///
/// A release build is a GUI-subsystem program, so a shell that starts it from
/// its prompt does not wait for it: the shell goes straight back to reading the
/// same console input. Questions asked on the borrowed console would race the
/// shell for every keystroke — an answer could reach the shell, or land on the
/// next question, and `setup` would save what it got. Commands that read
/// answers therefore get a console window of their own
/// ([`open_own_console`]); the ones that only print keep borrowing the
/// parent's.
#[cfg(windows)]
fn reads_answers_from_a_terminal(cmd: &str) -> bool {
    matches!(cmd, "setup" | "--setup")
}

/// Set once [`open_own_console`] has created a console window for this
/// process. The window disappears with the process, so `setup` waits for Enter
/// before it ends (see [`end_setup`]).
#[cfg(windows)]
static OWN_CONSOLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Give this process a console window of its own and point the standard
/// handles at it, so nothing else reads the answers typed there.
///
/// A standard handle the launcher set to a file or a pipe (`setup < answers.txt`)
/// is kept: saved before the console is swapped and set back afterwards. A
/// handle onto the launcher's console is replaced: that console is
/// the one a shell may be reading from too. A debug build is a console program,
/// already has a console, and the shell waits for it, so nothing changes there.
#[cfg(windows)]
fn open_own_console() {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, GENERIC_READ, GENERIC_WRITE, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Console::{
        AllocConsole, AttachConsole, FreeConsole, GetConsoleMode, GetStdHandle, SetStdHandle,
        WriteConsoleW, ATTACH_PARENT_PROCESS, CONSOLE_MODE, STD_ERROR_HANDLE, STD_INPUT_HANDLE,
        STD_OUTPUT_HANDLE,
    };

    unsafe fn open_device(device: PCWSTR) -> Option<HANDLE> {
        CreateFileW(
            device,
            GENERIC_READ.0 | GENERIC_WRITE.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            HANDLE::default(),
        )
        .ok()
    }

    let slots = [
        (STD_INPUT_HANDLE, w!("CONIN$")),
        (STD_OUTPUT_HANDLE, w!("CONOUT$")),
        (STD_ERROR_HANDLE, w!("CONOUT$")),
    ];

    unsafe {
        // Attached to the launcher's console, a handle onto it answers
        // GetConsoleMode; a file or a pipe does not.
        let attached = AttachConsole(ATTACH_PARENT_PROCESS).is_ok();
        let keep = slots.map(|(id, _)| match GetStdHandle(id) {
            Ok(handle) if !handle.is_invalid() => {
                let mut mode = CONSOLE_MODE::default();
                GetConsoleMode(handle, &mut mode).is_err().then_some(handle)
            }
            _ => None,
        });
        if attached {
            // One line where the command was typed, so the person knows where
            // the questions went.
            if let Some(out) = open_device(w!("CONOUT$")) {
                let note: Vec<u16> = "\r\nRemoteAudio setup continues in a new window.\r\n"
                    .encode_utf16()
                    .collect();
                let _ = WriteConsoleW(out, &note, None, None);
                let _ = CloseHandle(out);
            }
            let _ = FreeConsole();
        }
        if AllocConsole().is_err() {
            // Already has a console: a debug (console-subsystem) build.
            return;
        }
        OWN_CONSOLE.store(true, std::sync::atomic::Ordering::Relaxed);
        for ((id, device), keep) in slots.into_iter().zip(keep) {
            // A redirected handle is put back explicitly rather than trusted
            // to survive AllocConsole untouched.
            if let Some(handle) = keep.or_else(|| open_device(device)) {
                let _ = SetStdHandle(id, handle);
            }
        }
    }
}

/// Finish `setup` with `code`. In a console window of its own, wait for Enter
/// first: the window closes with the process, and the last lines (saved or
/// not, the firewall notice) would vanish before anyone could read them.
#[cfg(windows)]
fn end_setup(code: i32) -> ! {
    use std::io::Write;
    if OWN_CONSOLE.load(std::sync::atomic::Ordering::Relaxed) {
        println!();
        print!("Press Enter to close this window.");
        std::io::stdout().flush().ok();
        let _ = read_line();
    }
    std::process::exit(code);
}

/// Borrow the console of whoever launched us, if there is one.
///
/// Deliberately never `AllocConsole`: a window popping up would undo the very
/// thing `windows_subsystem = "windows"` is here for. Launched from Explorer,
/// this is a no-op and the command runs silently. The one exception is a
/// command that reads answers (see [`reads_answers_from_a_terminal`]).
#[cfg(windows)]
fn attach_parent_console() {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Console::{
        AttachConsole, GetStdHandle, SetStdHandle, ATTACH_PARENT_PROCESS, STD_ERROR_HANDLE,
        STD_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };

    /// Point one standard handle at the console — but only if it is still empty.
    ///
    /// `RemoteAudio list > out.txt` arrives with a real file handle already in
    /// place. Overwriting that would put the output on screen and leave the file
    /// empty, which is a worse regression than the one this whole function is
    /// fixing.
    unsafe fn bind(id: STD_HANDLE, device: PCWSTR) {
        if GetStdHandle(id).is_ok() {
            return;
        }
        let opened = CreateFileW(
            device,
            GENERIC_READ.0 | GENERIC_WRITE.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            HANDLE::default(),
        );
        if let Ok(handle) = opened {
            let _ = SetStdHandle(id, handle);
        }
    }

    unsafe {
        // Fails when there is no parent console, or when we somehow have one
        // already. Either way there is nothing left to do.
        if AttachConsole(ATTACH_PARENT_PROCESS).is_err() {
            return;
        }
        // Attaching gives us the console; it does not promise usable standard
        // handles, and a GUI-subsystem process starts without any.
        bind(STD_INPUT_HANDLE, w!("CONIN$"));
        bind(STD_OUTPUT_HANDLE, w!("CONOUT$"));
        bind(STD_ERROR_HANDLE, w!("CONOUT$"));
    }
}

fn banner() {
    println!(
        "Remote Audio v{} (Windows 11 host agent)",
        env!("CARGO_PKG_VERSION")
    );
    println!();
    println!("Subcommands:");
    println!(
        "  RemoteAudio               run in the notification area, keeping the server alive (default)"
    );
    println!("  RemoteAudio supervise     same as above (explicit)");
    println!("  RemoteAudio serve         run one server in the foreground, no tray icon");
    println!("  RemoteAudio serve --no-open   skip auto-opening the browser");
    println!(
        "  RemoteAudio setup         interactive config wizard (bind / token / sort / port / recovery)"
    );
    println!("  RemoteAudio list          list playback endpoints + current defaults");
    println!("  RemoteAudio set <id>      switch default (Console/Multimedia/Communications)");
    println!("  RemoteAudio share         print the LAN URLs with the token in full");
    println!(
        "  RemoteAudio token ...     manage LAN tokens (list [--show] / add <name> / revoke <name> / revoke --by-value <token>)"
    );
    println!("  RemoteAudio.exe --install-autostart     start server at logon (HKCU Run)");
    println!("  RemoteAudio.exe --uninstall-autostart  remove the Remote Audio logon entry");
    println!("  RemoteAudio.exe --help        show this help");
    println!();
    println!("Repository: {}", env!("CARGO_PKG_REPOSITORY"));
}

/// Register the logon entry, then ask once for the elevation the firewall rule
/// needs. The registry half never depends on the elevated half: declining UAC
/// costs the LAN rule, not the autostart.
#[cfg(windows)]
fn run_install_autostart() {
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(e) => {
            eprintln!("[fatal] cannot determine current executable: {e}");
            std::process::exit(1);
        }
    };
    let installed = match autostart::install(&exe) {
        Ok(installed) => installed,
        Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
            eprintln!("[unsupported] {e}");
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("[fatal] cannot install autostart: {e}");
            std::process::exit(1);
        }
    };

    // The same mark the welcome window's setup leaves, so the next welcome
    // offers "open" instead of asking to set up what this just set up.
    mark_setup_done();

    let port = configured_port();

    // The Store build shares no step with the portable one here: both halves are
    // declared in the package manifest and installed by Windows, so there is
    // nothing to do and no UAC prompt to raise. The one case left is a port that
    // the manifest's firewall rule does not cover.
    let command = match installed {
        autostart::Installed::PackagedStartupTask => {
            println!("Remote Audio is installed from the Microsoft Store.");
            println!("  autostart: already on — the package declares it, and Windows starts");
            println!("             Remote Audio at sign-in. Turn it off in Task Manager →");
            println!("             Startup apps → Remote Audio.");
            if port == autostart::PACKAGED_FIREWALL_PORT {
                println!("  firewall:  already open — the package declares inbound TCP {port} on");
                println!("             private and domain networks.");
            } else {
                // The manifest cannot read config.toml, so its rule is pinned to
                // the default port. Somebody who moved the port off it has a
                // server nothing can reach, and no way to guess why.
                println!("  firewall:  NOT open for this port. The package only declares TCP");
                println!(
                    "             {}, and `RemoteAudio setup` moved the server to {port}.",
                    autostart::PACKAGED_FIREWALL_PORT
                );
                println!("             Add the rule once from an elevated prompt:");
                println!(
                    "               {}",
                    autostart::firewall_command_hint(None, port)
                );
            }
            return;
        }
        autostart::Installed::RunValue(command) => command,
    };

    println!("Remote Audio autostart installed.");
    println!(r"  registry: HKCU\{}", autostart::RUN_KEY_PATH);
    println!("  value:    {}", autostart::VALUE_NAME);
    println!("  command:  {command}");

    match autostart::elevate_self(&["--firewall-install", &port.to_string()]) {
        autostart::Elevation::Done => {
            println!("  firewall: inbound TCP {port} allowed on private and domain networks.");
        }
        autostart::Elevation::Declined => {
            println!("  firewall: skipped — the elevation prompt was dismissed.");
            println!("            Other machines cannot reach this host until an inbound");
            println!("            rule exists. Add it later from an elevated prompt:");
            println!(
                "              {}",
                autostart::firewall_command_hint(Some(&exe), port)
            );
        }
        autostart::Elevation::Failed(reason) => {
            println!("  firewall: not added ({reason}).");
            println!("            Add it from an elevated prompt:");
            println!(
                "              {}",
                autostart::firewall_command_hint(Some(&exe), port)
            );
        }
    }

    println!("  note:     run this command again if the exe is moved.");
}

#[cfg(windows)]
fn run_uninstall_autostart() {
    if autostart::packaged() {
        println!("Remote Audio is installed from the Microsoft Store.");
        println!("  autostart: this command cannot switch it off — Windows owns it.");
        println!("             Task Manager → Startup apps → Remote Audio → Disable.");
        println!("  firewall:  remove the inbound rule from an elevated prompt:");
        println!(
            "               netsh advfirewall firewall delete rule name=\"{}\"",
            autostart::FIREWALL_RULE_NAME
        );
        return;
    }

    match autostart::uninstall() {
        Ok(()) => println!("Remote Audio autostart removed (if it was registered)."),
        Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
            eprintln!("[unsupported] {e}");
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("[fatal] cannot uninstall autostart: {e}");
            std::process::exit(1);
        }
    }

    match autostart::elevate_self(&["--firewall-uninstall"]) {
        autostart::Elevation::Done => println!("  firewall: inbound rule removed."),
        autostart::Elevation::Declined | autostart::Elevation::Failed(_) => {
            println!("  firewall: the inbound rule is still there — removing it needs");
            println!("            elevation. From an elevated prompt:");
            println!(
                "              netsh advfirewall firewall delete rule name=\"{}\"",
                autostart::FIREWALL_RULE_NAME
            );
        }
    }
}

/// The port the resident server will actually listen on. Reading the config
/// here (rather than assuming the default) is what keeps the firewall rule and
/// the listener in agreement after someone runs `RemoteAudio setup`.
#[cfg(windows)]
fn configured_port() -> u16 {
    match config::load_or_init(&config::default_config_path()) {
        Ok((cfg, _)) => cfg.server.port,
        Err(_) => config::Config::default().server.port,
    }
}

/// Elevated half of `--install-autostart`. Started by `elevate_self`, never by
/// a person: the release build has no console, so the exit code is the only
/// channel back to the caller.
#[cfg(windows)]
fn run_firewall_helper(port: Option<&str>) {
    let Some(port) = port.and_then(|p| p.parse::<u16>().ok()) else {
        eprintln!("usage: RemoteAudio.exe --firewall-install <port>");
        std::process::exit(2);
    };
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(e) => {
            eprintln!("cannot determine current executable: {e}");
            std::process::exit(1);
        }
    };
    // `None` in a packaged build: the exe path under `%ProgramFiles%\
    // WindowsApps\` is stamped with the package version, so a program-scoped
    // rule would stop matching at the next Store update.
    let program = (!autostart::packaged()).then_some(exe.as_path());
    if let Err(e) = autostart::firewall_install(program, port) {
        eprintln!("cannot add the firewall rule: {e}");
        std::process::exit(1);
    }
    println!("firewall rule installed for TCP {port}");
}

/// Elevated half of `--uninstall-autostart`.
#[cfg(windows)]
fn run_firewall_helper_uninstall() {
    if let Err(e) = autostart::firewall_uninstall() {
        eprintln!("cannot remove the firewall rule: {e}");
        std::process::exit(1);
    }
    println!("firewall rule removed");
}

#[cfg(windows)]
fn run_serve(no_open: bool) {
    use std::sync::Arc;

    let config_path = config::default_config_path();
    let history_path = history::default_history_path();
    let shown_path = config_path.display().to_string();

    // The line on stderr is for whoever runs `serve` in a terminal. Under the
    // supervisor nobody reads it, so the reason also goes to the parent.
    let give_up = |reason: String| -> ! {
        if supervisor::is_supervised() {
            supervisor::tell_parent_start_failed(&reason);
        }
        std::process::exit(1)
    };

    let (cfg, generated) = match config::load_or_init(&config_path) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[fatal] cannot load config at {shown_path}: {e}");
            give_up(lang::Strings::load("auto").format(
                "tray.cannotStart.configBody",
                &[("path", &shown_path), ("detail", &e.to_string())],
            ));
        }
    };
    let strings = lang::Strings::load(&cfg.tray.ui_language);

    let (history_state, history_error) = history::load_or_keep(&history_path);
    if let Some(e) = history_error {
        eprintln!(
            "[warn] cannot load history at {}: {} (starting empty; the file is left \
             untouched until a later start can read it)",
            history_path.display(),
            e
        );
    }

    // Resolve bind + port before the runtime starts: a hand-edited `bind = "::1"`
    // or `port = 0` used to surface as an opaque parse failure (or, worse, an
    // ephemeral port the banner and share URLs then reported wrong).
    let addr = match cfg.socket_addr() {
        Ok(addr) => addr,
        Err(reason) => {
            eprintln!("[fatal] invalid [server] settings in {shown_path}: {reason}");
            give_up(strings.format(
                "launch.badServerSettings",
                &[("path", &shown_path), ("detail", &reason)],
            ));
        }
    };

    let host_url = net::build_host_url(&cfg);
    let share_entries = net::build_share_entries(&cfg, cfg.share_token());
    print_startup_banner(
        &cfg,
        &config_path,
        generated,
        &host_url,
        &share_entries,
        no_open,
    );

    // Auto-open the loopback URL in the default browser on every manual `serve`.
    // Suppress with `--no-open` (used by the autostart entry so logon doesn't
    // pop a browser tab).
    if !no_open {
        open_url(&host_url);
    }

    let allowed_hosts = {
        let cfg = cfg.clone();
        server::HostAllowlist::new(move || net::build_allowed_hosts(&cfg))
    };
    // Tokens are the one setting that must not be a startup snapshot: the CLI
    // edits config.toml from another process, and a revoke has to take effect
    // without a restart.
    let auth_state = auth::AuthState::new(config_path.clone(), cfg.auth.clone());
    let state = server::AppState {
        config: Arc::new(cfg),
        auth: Arc::new(auth_state),
        audio: server::AudioGate::new(),
        history: Arc::new(tokio::sync::Mutex::new(history_state)),
        history_path: Arc::new(history_path),
        allowed_hosts: Arc::new(allowed_hosts),
        supervised: supervisor::is_supervised(),
    };

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("[fatal] tokio runtime: {e}");
            give_up(strings.format(
                "tray.cannotStart.otherBody",
                &[("path", &shown_path), ("detail", &e.to_string())],
            ));
        }
    };

    if let Err(e) = rt.block_on(server::serve(state, addr)) {
        eprintln!("[fatal] server: {e}");
        give_up(launcher::listen_failure(
            &strings,
            &e,
            addr,
            &shown_path,
            started_with_npx(),
        ));
    }
}

/// How long the first server gets to open its port before a launcher is told
/// the start failed. It takes a fraction of a second; the rest is for a PC that
/// is busy, or a virus scanner reading a newly installed exe.
#[cfg(windows)]
const FIRST_START_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The reason to give for a first start that did not work, or `None` when it
/// did. `answer` is what waiting for it brought.
#[cfg(windows)]
fn first_start_problem(
    strings: &lang::Strings,
    config_path: &str,
    answer: Result<supervisor::FirstStart, std::sync::mpsc::RecvTimeoutError>,
) -> Option<String> {
    use std::sync::mpsc::RecvTimeoutError;
    use supervisor::FirstStart;

    let detail = match answer {
        Ok(FirstStart::Listening) => return None,
        Ok(FirstStart::Refused(reason)) => return Some(reason),
        Ok(FirstStart::Failed(detail)) => detail,
        Err(RecvTimeoutError::Timeout) => format!(
            "the server had not opened its port after {} seconds",
            FIRST_START_TIMEOUT.as_secs()
        ),
        Err(RecvTimeoutError::Disconnected) => "the server could not be watched".to_string(),
    };
    Some(strings.format(
        "tray.cannotStart.otherBody",
        &[("path", config_path), ("detail", &detail)],
    ))
}

/// Say why the resident app is not starting, and end it. In a window, because
/// the launch usually has no terminal; and in the terminal, when one is waiting.
#[cfg(windows)]
fn cannot_start(
    launcher: Option<launcher::Launcher>,
    strings: &lang::Strings,
    body_key: &str,
    config_path: &str,
    detail: &str,
) -> ! {
    if let Some(launcher) = launcher {
        let args = [("path", config_path), ("detail", detail)];
        launcher.failed(strings, &strings.format(body_key, &args));
    }
    welcome::cannot_start(strings, body_key, config_path, detail);
    std::process::exit(1);
}

/// Run the resident supervisor: one `serve --no-open` child, restarted on a
/// bounded backoff. This is what the logon entry points at from v0.2 on.
#[cfg(windows)]
fn run_supervise() {
    // First of all: it takes over stdout, which must not be printed to before.
    let launcher = launcher::Launcher::take();

    let config_path = config::default_config_path();
    let shown_path = config_path.display().to_string();
    let cfg = match config::load_or_init(&config_path) {
        Ok((cfg, _)) => cfg,
        Err(e) => {
            eprintln!("[fatal] cannot load config: {e}");
            cannot_start(
                launcher,
                &lang::Strings::load("auto"),
                "tray.cannotStart.configBody",
                &shown_path,
                &e.to_string(),
            );
        }
    };
    let strings = lang::Strings::load(&cfg.tray.ui_language);
    let host_url = net::build_host_url(&cfg);

    // Before the tray icon exists. Only one process can bind the port, so a
    // second supervisor's child dies on every attempt until the restart budget
    // runs out — leaving a dead notification-area icon beside the working one
    // and no clue why.
    let _instance = match supervisor::acquire_instance_lock() {
        Some(lock) => lock,
        None => {
            if let Some(launcher) = launcher {
                launcher.already_running(&strings, &host_url);
            }
            welcome::already_running(&strings);
            return;
        }
    };

    // An update from v0.1 left a logon entry for an executable that was
    // renamed. Only the instance that won the lock above does this.
    if let Ok(exe) = std::env::current_exe() {
        match autostart::migrate_stale_run_value(&exe) {
            Ok(true) => println!("[autostart] updated the logon entry to this executable"),
            Ok(false) => {}
            Err(e) => eprintln!("[warn] could not check the logon entry: {e}"),
        }
    }

    let (handle, first_start, joiner) = match supervisor::start(cfg.tray.auto_restart) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[fatal] cannot start the supervisor: {e}");
            cannot_start(
                launcher,
                &strings,
                "tray.cannotStart.otherBody",
                &shown_path,
                &e.to_string(),
            );
        }
    };
    supervisor::install_console_ctrl_handler();

    // Somebody is looking at a terminal, waiting to hear whether this worked.
    // A start that did not is over right here, before there is an icon: the
    // command they typed has failed, and one that failed leaves nothing behind
    // that keeps trying. Started any other way (sign-in, a double-click), the
    // app stays and retries, and its icon shows the state.
    if let Some(launcher) = launcher {
        let answer = first_start.recv_timeout(FIRST_START_TIMEOUT);
        if let Some(problem) = first_start_problem(&strings, &shown_path, answer) {
            handle.send(supervisor::Request::Quit);
            let _ = joiner.join();
            launcher.failed(&strings, &problem);
            std::process::exit(1);
        }
        launcher.started(&strings, &host_url, started_with_npx());
    }
    println!("RemoteAudio supervisor running. Ctrl+C stops it and the server together.");

    // The tray owns the main thread from here: Windows delivers its messages
    // only to the thread that created the window. Losing the icon is not worth
    // losing the supervision, so a failure here degrades to a headless run that
    // Ctrl+C still ends.
    if let Err(e) = tray::run(handle.clone()) {
        eprintln!("[warn] no notification-area icon ({e}); running without a tray.");
    } else {
        handle.send(supervisor::Request::Quit);
    }

    // `handle` stays in scope for the whole join: dropping the last handle is
    // the monitor's signal that nobody can send it requests any more.
    let _ = joiner.join();
}

/// Whether this copy lives where npx keeps what it runs.
#[cfg(windows)]
fn started_with_npx() -> bool {
    std::env::current_exe().is_ok_and(|exe| {
        autostart::throwaway_location(&exe) == Some(autostart::Throwaway::NpxCache)
    })
}

#[cfg(windows)]
fn print_startup_banner(
    cfg: &config::Config,
    config_path: &std::path::Path,
    generated: bool,
    host_url: &str,
    share_entries: &[net::ShareEntry],
    no_open: bool,
) {
    // Splash art (ANSI colored). Silently downgrades to plain when NO_COLOR is set.
    print!("{}", splash::render());
    println!();
    println!("  config      {}", config_path.display());
    println!("  bind        {}:{}", cfg.server.bind, cfg.server.port);
    if generated {
        if let Some(tok) = cfg.share_token() {
            println!("  token       {tok}   <-- first-run token (saved; not shown again)");
        }
    } else {
        let active = cfg.auth.active_count();
        println!("  token       {active} active   (RemoteAudio token list to view/manage)");
    }
    println!(
        "  device_sort {}",
        match cfg.audio.device_sort {
            config::SortPolicy::State => "state",
            config::SortPolicy::Name => "name",
            config::SortPolicy::Recent => "recent",
        }
    );

    let invalid_networks = cfg.invalid_networks();
    if !invalid_networks.is_empty() {
        println!();
        println!("  [WARNING] allowed_networks contains entries that are not valid networks:");
        for entry in &invalid_networks {
            println!("              {entry:?}");
        }
        println!("            They match nothing, so every LAN client outside the remaining");
        println!("            entries is refused. Use CIDR (\"203.0.113.0/24\") or a bare");
        println!("            address (\"203.0.113.20\").");
    }

    if cfg.lan_exposed() {
        if !cfg.auth.require_token {
            println!();
            println!("  [WARNING] require_token = false while bound to the LAN — the API is");
            println!("            OPEN to every machine that can reach this host. Set");
            println!("            require_token = true (or bind = 127.0.0.1) unless intentional.");
        }
        if net::ipv6_wildcard_bind(cfg) {
            println!();
            println!("  [WARNING] bind = \"::\" answers over IPv6 only on Windows, so machines");
            println!("            using this host's IPv4 address cannot connect, and no share URL");
            println!("            is offered. Use bind = \"0.0.0.0\" for LAN access.");
        }
        if generated {
            println!();
            println!("  [firewall] Windows may prompt to allow Remote Audio on the LAN — pick");
            println!("             \"Private networks\" the first time.");
        }
    } else {
        println!();
        println!(
            "  [note] LAN is DISABLED (bind = {}). This host will not answer other",
            cfg.server.bind
        );
        println!("         machines. Run `RemoteAudio setup` to re-enable LAN.");
    }

    println!();
    println!("  Open on this host           :");
    println!("    {host_url}");

    if !share_entries.is_empty() {
        println!();
        println!("  Open on your other machine (guest Win11 / phone / VM) - token embedded:");
        for e in share_entries {
            let tag = if e.virtual_iface {
                "  [virtual switch]"
            } else {
                ""
            };
            // The token is masked on every start except the very first one. This
            // console is long-lived: it survives in scrollback, screen shares,
            // recordings and redirected logs, and it is re-printed at every logon
            // by the autostart entry. `RemoteAudio share` prints it in full when
            // it is actually needed.
            let url = if generated {
                e.url.clone()
            } else {
                mask_share_url(&e.url)
            };
            println!("    {}   ({}){}", url, e.interface, tag);
        }
        if !generated {
            println!();
            println!("    (token masked - run `RemoteAudio share` for the full URLs)");
        }
    }

    if !no_open {
        println!();
        println!("  (Opening the host URL in your browser now …)");
    }

    println!();
    println!("  Ctrl+C to stop.");
    println!();
}

/// Shorten a token for display: `ar_live_1a2b…9f8e`. Enough to tell two entries
/// apart in `token list`, not enough to authenticate with.
#[cfg(windows)]
fn mask_token(token: &str) -> String {
    // The ends shown take 16 characters. A token is only shortened this way when
    // at least 32 characters stay hidden; a generated one (56) always qualifies.
    const SHOWN: usize = 12 + 4;
    const MIN_HIDDEN: usize = 32;
    let chars: Vec<char> = token.chars().collect();
    if chars.len() < SHOWN + MIN_HIDDEN {
        // Too short to reveal a prefix and a suffix without giving away too much
        // of it — a hand-added token can be any length.
        return "…".to_string();
    }
    let head: String = chars[..12].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

/// Mask the `#t=<token>` fragment of a share URL, leaving the address readable.
#[cfg(windows)]
fn mask_share_url(url: &str) -> String {
    match url.split_once("#t=") {
        Some((base, token)) => format!("{base}#t={}", mask_token(token)),
        None => url.to_string(),
    }
}

/// Print the LAN URLs with the token in full. Explicit command = explicit
/// consent to put the token on screen, which the startup banner no longer does.
#[cfg(windows)]
fn run_share() {
    let path = config::default_config_path();
    let (cfg, _) = match config::load_or_init(&path) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("cannot load config: {e}");
            std::process::exit(1);
        }
    };

    if !cfg.lan_exposed() {
        println!(
            "LAN is disabled (bind = {}). Run `RemoteAudio setup` to enable it.",
            cfg.server.bind
        );
        return;
    }
    if net::ipv6_wildcard_bind(&cfg) {
        println!("bind = \"::\" answers over IPv6 only on Windows, so there is no IPv4 URL to");
        println!("share. Set bind = \"0.0.0.0\" in config.toml for LAN access.");
        return;
    }
    let entries = net::build_share_entries(&cfg, cfg.share_token());
    if entries.is_empty() {
        println!("No LAN address found on this host, so there is nothing to share yet.");
        return;
    }

    println!("Open on your other machine (guest Win11 / phone / VM).");
    println!("These URLs contain a live token - treat them like a password:");
    println!();
    for e in entries {
        let tag = if e.virtual_iface {
            "  [virtual switch]"
        } else {
            ""
        };
        println!("  {}   ({}){}", e.url, e.interface, tag);
    }
}

/// Fire-and-forget open of `url` in the default browser (Windows only).
#[cfg(windows)]
fn open_url(url: &str) {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    // Strip trailing "  (label)" the printer adds for readability.
    let clean = url.split_whitespace().next().unwrap_or(url);
    // The shell's own "open" verb, which hands an http:// URL to the default
    // browser. Not `cmd /C start`: the tray and the release `serve` have no
    // console, so every cmd.exe they started flashed a fresh console window
    // on screen before the browser appeared.
    let file: Vec<u16> = clean.encode_utf16().chain(std::iter::once(0)).collect();
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        // The process may exit right after this call (the welcome dialog's
        // Open, a short-lived CLI); NOASYNC finishes the hand-off first.
        fMask: SEE_MASK_NOASYNC,
        lpVerb: w!("open"),
        lpFile: PCWSTR(file.as_ptr()),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    if let Err(e) = unsafe { ShellExecuteExW(&mut info) } {
        eprintln!("[warn] could not open {clean} in the browser: {e}");
    }
}

#[cfg(windows)]
fn run_setup() {
    use std::io::Write;

    let path = config::default_config_path();
    // Read for the questions only. What gets saved is a fresh read with the
    // answers applied (see `SetupChoices`): the questions can sit on screen
    // for minutes while `token revoke` runs elsewhere or the tray records
    // something, and saving this snapshot whole would undo all of it.
    let (cfg, _) = match config::load_or_init(&path) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("cannot load config: {e}");
            end_setup(1);
        }
    };
    let mut choices = SetupChoices::default();

    println!("RemoteAudio setup — current config: {}", path.display());
    println!();

    // 1. LAN mode
    let currently_lan = cfg.lan_exposed();
    println!(
        "1) Network mode  (currently: {})",
        if currently_lan {
            "LAN exposed (0.0.0.0)"
        } else {
            "host-only (127.0.0.1)"
        }
    );
    print!(
        "   Switch to {}? [y/N]: ",
        if currently_lan {
            "host-only"
        } else {
            "LAN exposed"
        }
    );
    std::io::stdout().flush().ok();
    if yes() {
        let bind = if currently_lan {
            "127.0.0.1"
        } else {
            "0.0.0.0"
        };
        println!("   -> bind = {bind}");
        choices.bind = Some(bind.to_string());
    }
    println!();

    // 2. Reissue token (revokes ALL current tokens, issues one fresh "default")
    println!("2) Reissue auth token? (revokes ALL current tokens)");
    print!("   Old clients will need the new URL. [y/N]: ");
    std::io::stdout().flush().ok();
    if yes() {
        choices.reissue_token = true;
        println!("   -> a new token is issued when the answers are saved");
    }
    println!();

    // 3. Sort policy
    println!("3) Device sort");
    println!("   1) state (active first)      2) name          3) recent (most recently used)");
    print!(
        "   Choose [current: {}] (enter to keep): ",
        match cfg.audio.device_sort {
            config::SortPolicy::State => "1) state",
            config::SortPolicy::Name => "2) name",
            config::SortPolicy::Recent => "3) recent",
        }
    );
    std::io::stdout().flush().ok();
    let line = read_line();
    choices.device_sort = match line.trim() {
        "1" => Some(config::SortPolicy::State),
        "2" => Some(config::SortPolicy::Name),
        "3" => Some(config::SortPolicy::Recent),
        _ => None,
    };
    println!(
        "   -> device_sort = {:?}",
        choices.device_sort.unwrap_or(cfg.audio.device_sort)
    );
    println!();

    // Port
    println!("4) Port  (currently: {})", cfg.server.port);
    print!("   Change? [y/N]: ");
    std::io::stdout().flush().ok();
    if yes() {
        print!("   New port (1024–65535): ");
        std::io::stdout().flush().ok();
        match parse_port_answer(&read_line()) {
            Ok(n) => {
                choices.port = Some(n);
                println!("   -> port = {n}");
            }
            Err(reason) => println!("   {reason}; keeping {}", cfg.server.port),
        }
    }
    println!();

    // 5. Crash recovery
    println!(
        "5) Automatic server recovery (currently: {})",
        if cfg.tray.auto_restart { "on" } else { "off" }
    );
    print!(
        "   Turn automatic recovery {}? [y/N]: ",
        if cfg.tray.auto_restart { "off" } else { "on" }
    );
    std::io::stdout().flush().ok();
    if yes() {
        let on = !cfg.tray.auto_restart;
        choices.auto_restart = Some(on);
        println!(
            "   -> automatic recovery = {}",
            if on { "on" } else { "off" }
        );
    }
    println!();

    // Re-read right before writing, so only the answers above change.
    let (mut latest, _) = match config::load_or_init(&path) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("cannot re-read config before saving: {e}");
            end_setup(1);
        }
    };
    let old_port = latest.server.port;
    let new_token = choices.apply(&mut latest);
    if let Err(e) = config::save(&path, &latest) {
        eprintln!("failed to save config: {e}");
        end_setup(1);
    }
    println!("Saved. Restart RemoteAudio for changes to take effect.");
    if let Some(token) = new_token {
        println!("New token: {token}");
    }

    let exe = std::env::current_exe().unwrap_or_else(|_| "RemoteAudio.exe".into());
    let notice = port_change_firewall_notice(old_port, &latest, autostart::packaged(), &exe);
    if !notice.is_empty() {
        println!();
        for line in notice {
            println!("{line}");
        }
    }
    end_setup(0);
}

/// Record `[tray] setup_done = true`. Best effort: the autostart it follows
/// already worked, and a config that cannot be written only means the welcome
/// window offers the setup once more.
#[cfg(windows)]
fn mark_setup_done() {
    let path = config::default_config_path();
    let Ok((mut cfg, _)) = config::load_or_init(&path) else {
        return;
    };
    if cfg.tray.setup_done {
        return;
    }
    cfg.tray.setup_done = true;
    if let Err(e) = config::save(&path, &cfg) {
        eprintln!(
            "[warn] could not record setup_done in {}: {e}",
            path.display()
        );
    }
}

/// The answers given in `setup`, applied to whatever the file holds at save
/// time. Only what was answered changes; everything else — tokens added or
/// revoked meanwhile, flags the tray wrote — is left as it is on disk.
#[derive(Debug, Default)]
struct SetupChoices {
    bind: Option<String>,
    reissue_token: bool,
    device_sort: Option<config::SortPolicy>,
    port: Option<u16>,
    auto_restart: Option<bool>,
}

impl SetupChoices {
    /// Apply the answers. Returns the new token when one was reissued.
    fn apply(&self, cfg: &mut config::Config) -> Option<String> {
        if let Some(bind) = &self.bind {
            cfg.server.bind = bind.clone();
        }
        if let Some(sort) = self.device_sort {
            cfg.audio.device_sort = sort;
        }
        if let Some(port) = self.port {
            cfg.server.port = port;
        }
        if let Some(on) = self.auto_restart {
            cfg.tray.auto_restart = on;
        }
        if !self.reissue_token {
            return None;
        }
        // Revokes every token present *now*, including any added while the
        // wizard was open: "reissue" means one fresh token and nothing else.
        for t in &mut cfg.auth.tokens {
            t.revoked = true;
        }
        Some(
            config::add_named_token(cfg, "default")
                .expect("every other token was just revoked, so the name is free"),
        )
    }
}

/// What `setup` adds after saving when it moved the port of a server other
/// machines are meant to reach. The inbound firewall rule names a port, so the
/// one added earlier (by `--install-autostart`, or the Store package's own) no
/// longer covers the new one and the LAN goes quiet with no visible reason.
/// Empty when nothing needs doing.
#[cfg(windows)]
fn port_change_firewall_notice(
    old_port: u16,
    cfg: &config::Config,
    packaged: bool,
    exe: &std::path::Path,
) -> Vec<String> {
    let port = cfg.server.port;
    if port == old_port || !cfg.lan_exposed() {
        return Vec::new();
    }
    if packaged {
        if port == autostart::PACKAGED_FIREWALL_PORT {
            return Vec::new();
        }
        return vec![
            format!(
                "Firewall: the package only opens TCP {}. Other machines cannot reach port {port}",
                autostart::PACKAGED_FIREWALL_PORT
            ),
            "until this rule is added once from an elevated prompt:".to_string(),
            format!("  {}", autostart::firewall_command_hint(None, port)),
        ];
    }
    vec![
        format!("Firewall: an inbound rule added for port {old_port} does not cover port {port}."),
        "Run `RemoteAudio --install-autostart` again to move it, or add the rule".to_string(),
        "from an elevated prompt:".to_string(),
        format!("  {}", autostart::firewall_command_hint(Some(exe), port)),
    ]
}

/// The port typed at the wizard, or why it cannot be used. Said out loud either
/// way: `70000` or a stray letter used to be dropped without a word, and
/// "Saved." right after it read as if the port had changed.
#[cfg(windows)]
fn parse_port_answer(answer: &str) -> Result<u16, String> {
    let answer = answer.trim();
    match answer.parse::<u16>() {
        Ok(n) if n >= 1024 => Ok(n),
        _ => Err(format!("{answer:?} is not a port between 1024 and 65535")),
    }
}

/// Unix seconds as `YYYY-MM-DD` (UTC), for the `created` column of `token list`.
#[cfg(windows)]
fn utc_date(unix: u64) -> String {
    // Days to a civil date, counting years from March so that the leap day is
    // the last one: http://howardhinnant.github.io/date_algorithms.html
    let days = unix / 86_400 + 719_468;
    let era = days / 146_097;
    let day_of_era = days % 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = era * 400 + year_of_era + u64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(windows)]
fn yes() -> bool {
    matches!(
        read_line().trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    )
}

#[cfg(windows)]
fn read_line() -> String {
    let mut s = String::new();
    let _ = std::io::stdin().read_line(&mut s);
    s
}

#[cfg(windows)]
fn run_list() {
    match audio::list_devices() {
        Ok(devs) => {
            println!("{:<3} {:<9} {:<3} {:<40} id", "#", "state", "def", "name");
            println!("{}", "-".repeat(120));
            for (i, d) in devs.iter().enumerate() {
                let def = default_marker(d);
                println!(
                    "{:<3} {:<9} {:<3} {:<40} {}",
                    i,
                    d.state.as_str(),
                    def,
                    truncate(&sanitize_terminal_text(&d.name), 40),
                    sanitize_terminal_text(&d.id)
                );
            }
        }
        Err(e) => {
            eprintln!("list failed: {e}");
            std::process::exit(1);
        }
    }
}

#[cfg(windows)]
fn default_marker(d: &audio::AudioDevice) -> String {
    let mut s = String::new();
    if d.is_default_console {
        s.push('C');
    }
    if d.is_default_multimedia {
        s.push('M');
    }
    if d.is_default_communications {
        s.push('X');
    }
    if s.is_empty() {
        s.push('-');
    }
    s
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(n.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

/// Keep device names, token labels and child output from changing terminal
/// state or injecting additional lines. The visible replacement also makes
/// hand-edited control characters obvious instead of silently joining words.
pub(crate) fn sanitize_terminal_text(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() { '�' } else { c })
        .collect()
}

#[cfg(windows)]
fn run_set(id: Option<&str>) {
    let Some(id) = id else {
        eprintln!("usage: RemoteAudio set <device_id>");
        std::process::exit(2);
    };
    match audio::set_default(id) {
        Ok(()) => println!("OK: default endpoint switched to {id}"),
        Err(e) => {
            eprintln!("set failed: {e}");
            std::process::exit(1);
        }
    }
}

#[cfg(windows)]
fn run_token(args: &[String]) {
    let sub = args.get(2).map(String::as_str).unwrap_or("list");
    let path = config::default_config_path();
    let (mut cfg, _) = match config::load_or_init(&path) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("cannot load config: {e}");
            std::process::exit(1);
        }
    };

    match sub {
        "list" => {
            // Masked by default: this listing is the one command people run over
            // a shared screen, and the values are long-lived credentials.
            let reveal = args.iter().skip(3).any(|a| a == "--show");
            println!("{:<20} {:<8} {:<12} token", "name", "state", "created");
            println!("{}", "-".repeat(96));
            for t in &cfg.auth.tokens {
                let st = if t.revoked { "revoked" } else { "active" };
                let created = if t.created_at == 0 {
                    "-".to_string()
                } else {
                    utc_date(t.created_at)
                };
                let shown = if reveal {
                    t.token.clone()
                } else {
                    mask_token(&t.token)
                };
                println!(
                    "{:<20} {:<8} {:<12} {}",
                    truncate(&sanitize_terminal_text(&t.name), 20),
                    st,
                    created,
                    sanitize_terminal_text(&shown)
                );
            }
            if !reveal {
                println!();
                println!("tokens are masked - `RemoteAudio token list --show` prints them in full");
            }
        }
        "add" => {
            let Some(name) = args.get(3) else {
                eprintln!("usage: RemoteAudio token add <name>");
                std::process::exit(2);
            };
            let token = match config::add_named_token(&mut cfg, name) {
                Ok(token) => token,
                Err(e) => {
                    eprintln!("cannot add token: {e}");
                    std::process::exit(2);
                }
            };
            if let Err(e) = config::save(&path, &cfg) {
                eprintln!("failed to save config: {e}");
                std::process::exit(1);
            }
            println!("added token '{}':", sanitize_terminal_text(name.trim()));
            println!("  {token}");
            println!();
            println!("A running server picks this up within a second - no restart needed.");
        }
        "revoke" => {
            let Some(raw_target) = args.get(3) else {
                eprintln!("usage: RemoteAudio token revoke <name> | --by-value <token>");
                std::process::exit(2);
            };
            let (target, by_value) = if raw_target == "--by-value" {
                let Some(value) = args.get(4) else {
                    eprintln!("usage: RemoteAudio token revoke --by-value <token>");
                    std::process::exit(2);
                };
                (value.as_str(), true)
            } else {
                if raw_target.starts_with("ar_live_") {
                    eprintln!(
                        "token values require the explicit form: RemoteAudio token revoke --by-value <token>"
                    );
                    std::process::exit(2);
                }
                (raw_target.trim(), false)
            };
            if !by_value && target.is_empty() {
                eprintln!("token name must not be empty");
                std::process::exit(2);
            }
            let n = if by_value {
                config::revoke_token_value(&mut cfg, target)
            } else {
                config::revoke_named_token(&mut cfg, target)
            };
            if n == 0 {
                if by_value {
                    eprintln!("no active token matched the supplied value");
                } else {
                    eprintln!(
                        "no active token matched name '{}'",
                        sanitize_terminal_text(target)
                    );
                }
                std::process::exit(1);
            }
            // Never leave the server with zero usable tokens: reissue if the
            // last active token was just revoked.
            let reissued = if !cfg.auth.tokens.iter().any(|t| !t.revoked) {
                Some(
                    config::add_named_token(&mut cfg, "default")
                        .expect("the built-in default token name is valid"),
                )
            } else {
                None
            };
            // Report only after the write succeeds: "revoked" printed ahead of a
            // failed save is exactly the lie that makes a leaked token look dead.
            if let Err(e) = config::save(&path, &cfg) {
                eprintln!("failed to save config: {e}");
                eprintln!("nothing was revoked - the token(s) are still valid");
                std::process::exit(1);
            }
            match reissued {
                Some(token) => {
                    println!(
                        "revoked {n}; that was the last active token — issued a new 'default':"
                    );
                    println!("  {token}");
                }
                None if by_value => println!("revoked {n} token(s) by explicit value"),
                None => println!(
                    "revoked {n} token(s) named '{}'",
                    sanitize_terminal_text(target)
                ),
            }
            println!();
            println!("A running server stops accepting them within a second - no restart needed.");
        }
        other => {
            eprintln!("unknown token subcommand: {other}");
            eprintln!(
                "usage: RemoteAudio token [list [--show] | add <name> | revoke <name> | revoke --by-value <token>]"
            );
            std::process::exit(2);
        }
    }
}

// Non-Windows stubs. Signatures must match the calls in `main` exactly — the
// build for these targets is not covered by CI, so a mismatch here is only
// discovered by whoever tries to `cargo check` on macOS or Linux.
#[cfg(not(windows))]
fn run_serve(_no_open: bool) {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(1);
}
#[cfg(not(windows))]
fn run_supervise() {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(1);
}
#[cfg(not(windows))]
fn run_install_autostart() {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(2);
}
#[cfg(not(windows))]
fn run_uninstall_autostart() {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(2);
}
#[cfg(not(windows))]
fn run_firewall_helper(_port: Option<&str>) {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(2);
}
#[cfg(not(windows))]
fn run_firewall_helper_uninstall() {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(2);
}
#[cfg(not(windows))]
fn run_list() {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(1);
}
#[cfg(not(windows))]
fn run_share() {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(1);
}
#[cfg(not(windows))]
fn run_set(_: Option<&str>) {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(1);
}
#[cfg(not(windows))]
fn run_setup() {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(1);
}
#[cfg(not(windows))]
fn run_token(_: &[String]) {
    eprintln!("RemoteAudio only runs on Windows.");
    std::process::exit(1);
}

#[cfg(all(test, windows))]
mod tests {
    use super::{
        mask_share_url, mask_token, port_change_firewall_notice, prints_to_a_terminal,
        reads_answers_from_a_terminal, sanitize_terminal_text, truncate, DEFAULT_COMMAND,
    };
    use crate::config::Config;
    use std::path::Path;

    fn cfg(bind: &str, port: u16) -> Config {
        let mut c = Config::default();
        c.server.bind = bind.to_string();
        c.server.port = port;
        c
    }

    #[test]
    fn setup_says_nothing_about_the_firewall_when_the_port_stays() {
        let exe = Path::new(r"C:\Tools\RemoteAudio.exe");
        assert!(port_change_firewall_notice(17650, &cfg("0.0.0.0", 17650), false, exe).is_empty());
        // Host-only: nothing on the LAN needs the inbound rule.
        assert!(
            port_change_firewall_notice(17650, &cfg("127.0.0.1", 18000), false, exe).is_empty()
        );
        // The Store package's own rule covers the default port.
        assert!(port_change_firewall_notice(18000, &cfg("0.0.0.0", 17650), true, exe).is_empty());
    }

    #[test]
    fn setup_tells_a_portable_install_how_to_move_the_firewall_rule() {
        let exe = Path::new(r"C:\Tools\RemoteAudio.exe");
        let text =
            port_change_firewall_notice(17650, &cfg("0.0.0.0", 18000), false, exe).join("\n");
        assert!(text.contains("--install-autostart"), "{text}");
        assert!(text.contains("localport=18000"), "{text}");
        assert!(
            text.contains(r#"program="C:\Tools\RemoteAudio.exe""#),
            "{text}"
        );
    }

    #[test]
    fn setup_tells_a_store_install_which_rule_to_add() {
        let exe = Path::new(r"C:\Tools\RemoteAudio.exe");
        let text = port_change_firewall_notice(17650, &cfg("0.0.0.0", 18000), true, exe).join("\n");
        assert!(text.contains("localport=18000"), "{text}");
        assert!(!text.contains("program="), "{text}");
        assert!(!text.contains("--install-autostart"), "{text}");
    }

    #[test]
    fn a_bare_launch_starts_the_resident_supervisor() {
        // The pairing that makes a double-clicked exe visible: the default lands
        // on the tray, and the tray never borrows a console.
        assert_eq!(DEFAULT_COMMAND, "supervise");
        assert!(!prints_to_a_terminal(DEFAULT_COMMAND));
    }

    #[test]
    fn only_an_open_port_counts_as_started() {
        use super::first_start_problem;
        use crate::supervisor::FirstStart;
        use std::sync::mpsc::RecvTimeoutError;

        let strings = crate::lang::Strings::load("en");
        let problem = |answer| first_start_problem(&strings, r"X:\config.toml", answer);

        assert_eq!(problem(Ok(FirstStart::Listening)), None);
        // The server's own words are passed on as they are.
        let reason = "Port 17650 is in use by another program.";
        assert_eq!(
            problem(Ok(FirstStart::Refused(reason.to_string()))).as_deref(),
            Some(reason)
        );
        for (answer, detail) in [
            (Ok(FirstStart::Failed("it ended".to_string())), "it ended"),
            (Err(RecvTimeoutError::Timeout), "30 seconds"),
            (Err(RecvTimeoutError::Disconnected), "could not be watched"),
        ] {
            let text = problem(answer).expect(detail);
            assert!(text.contains(detail), "{text}");
            assert!(text.contains(r"X:\config.toml"), "{text}");
        }
    }

    #[test]
    fn setup_says_why_a_port_was_not_accepted() {
        assert_eq!(super::parse_port_answer(" 18000\r\n"), Ok(18000));
        assert_eq!(super::parse_port_answer("1024"), Ok(1024));
        assert_eq!(super::parse_port_answer("65535"), Ok(65535));
        for bad in ["80", "0", "70000", "-1", "18000x", "", "http"] {
            let reason = super::parse_port_answer(bad).expect_err(bad);
            assert!(reason.contains("1024"), "{bad:?}: {reason:?}");
            assert!(reason.contains("65535"), "{bad:?}: {reason:?}");
        }
    }

    #[test]
    fn token_dates_are_readable() {
        for (unix, date) in [
            (0, "1970-01-01"),
            (86_399, "1970-01-01"),
            (951_782_400, "2000-02-29"),
            (1_798_675_199, "2026-12-30"),
            (1_798_675_200, "2026-12-31"),
            (4_107_542_400, "2100-03-01"),
        ] {
            assert_eq!(super::utc_date(unix), date, "{unix}");
        }
    }

    #[test]
    fn setup_answers_leave_changes_made_meanwhile_alone() {
        // The wizard read the file with token "phone" active; while its
        // questions were open, `token revoke phone` ran and the tray turned
        // the welcome window off. Saving the answers must keep both.
        let mut snapshot = crate::config::Config::default();
        let phone = crate::config::add_named_token(&mut snapshot, "phone").expect("add phone");

        let mut on_disk = snapshot.clone();
        crate::config::revoke_token_value(&mut on_disk, &phone);
        on_disk.tray.show_welcome = false;

        let choices = super::SetupChoices {
            device_sort: Some(crate::config::SortPolicy::Name),
            ..Default::default()
        };
        assert_eq!(choices.apply(&mut on_disk), None);

        assert!(!on_disk.auth.matches(&phone), "the revoke must survive");
        assert!(!on_disk.tray.show_welcome);
        assert_eq!(on_disk.audio.device_sort, crate::config::SortPolicy::Name);
        assert_eq!(on_disk.server.bind, snapshot.server.bind);
    }

    #[test]
    fn setup_reissue_leaves_exactly_one_active_token() {
        let mut cfg = crate::config::Config::default();
        let a = crate::config::add_named_token(&mut cfg, "a").expect("add a");
        let b = crate::config::add_named_token(&mut cfg, "default").expect("add default");
        let choices = super::SetupChoices {
            reissue_token: true,
            ..Default::default()
        };
        let fresh = choices.apply(&mut cfg).expect("a token was reissued");
        assert_eq!(cfg.auth.active_count(), 1);
        assert!(cfg.auth.matches(&fresh));
        assert!(!cfg.auth.matches(&a));
        assert!(!cfg.auth.matches(&b));
    }

    #[test]
    fn only_the_printing_subcommands_borrow_a_console() {
        for cmd in [
            "--help",
            "-h",
            "help",
            "list",
            "set",
            "share",
            "token",
            "setup",
            "--setup",
            "--install-autostart",
            "--uninstall-autostart",
            // A typo has to be readable, or the user just sees nothing happen.
            "sevre",
            // So does an unknown flag. It used to start a hidden server.
            "--version",
            "--no-opne",
        ] {
            assert!(prints_to_a_terminal(cmd), "{cmd} should reach a terminal");
        }

        for cmd in [
            "serve",
            "supervise",
            "--no-open",
            "--firewall-install",
            "--firewall-uninstall",
            "",
        ] {
            assert!(!prints_to_a_terminal(cmd), "{cmd:?} should stay quiet");
        }
    }

    #[test]
    fn only_setup_gets_a_console_window_of_its_own() {
        // setup reads answers. The shell that started a release (GUI-subsystem)
        // build does not wait for it and reads the same console input, so the
        // answers have to come from a console nobody else reads.
        for cmd in ["setup", "--setup"] {
            assert!(reads_answers_from_a_terminal(cmd), "{cmd}");
            assert!(prints_to_a_terminal(cmd), "{cmd}");
        }
        // The printing commands keep the parent's console: they only write.
        for cmd in [
            "--help",
            "help",
            "list",
            "set",
            "share",
            "token",
            "--install-autostart",
            "--uninstall-autostart",
            "sevre",
            "serve",
            "supervise",
            "--firewall-install",
            "",
        ] {
            assert!(!reads_answers_from_a_terminal(cmd), "{cmd:?}");
        }
    }

    #[test]
    fn mask_token_keeps_the_prefix_and_hides_the_secret() {
        let token = "ar_live_0123456789abcdef0123456789abcdef0123456789abcdef";
        let masked = mask_token(token);
        assert_eq!(masked, "ar_live_0123…cdef");
        assert!(!masked.contains("456789abcdef0123"));
        assert!(masked.len() < token.len());
    }

    #[test]
    fn mask_token_refuses_to_reveal_short_values() {
        for short in ["", "ar_live_", "ar_live_abcd", "0123456789abcdef"] {
            assert_eq!(mask_token(short), "…", "{short:?}");
        }
    }

    #[test]
    fn mask_token_hides_hand_written_tokens_that_are_not_long_enough() {
        // Showing 16 characters of a 17–47 character token leaves too little
        // hidden. Only a token with at least 32 hidden characters shows its ends.
        for len in [17, 20, 28, 40, 47] {
            let token: String = "0123456789abcdef".chars().cycle().take(len).collect();
            assert_eq!(mask_token(&token), "…", "length {len}");
        }
        let token: String = "0123456789abcdef".chars().cycle().take(48).collect();
        assert_eq!(mask_token(&token), "0123456789ab…cdef");
    }

    #[test]
    fn mask_share_url_hides_only_the_fragment() {
        let url =
            "http://203.0.113.5:17650/#t=ar_live_0123456789abcdef0123456789abcdef0123456789abcdef";
        let masked = mask_share_url(url);
        assert!(masked.starts_with("http://203.0.113.5:17650/#t=ar_live_0123…"));
        assert!(!masked.contains("89abcdef0123456789"));
        // A URL without a token fragment is passed through untouched.
        assert_eq!(
            mask_share_url("http://203.0.113.5:17650/"),
            "http://203.0.113.5:17650/"
        );
    }

    #[test]
    fn truncate_counts_characters_not_bytes() {
        assert_eq!(truncate("スピーカー", 40), "スピーカー");
        assert_eq!(truncate("スピーカー", 3), "スピ…");
        assert_eq!(truncate("abc", 3), "abc");
    }

    #[test]
    fn terminal_control_characters_are_replaced() {
        assert_eq!(
            sanitize_terminal_text("name\x1b[31m\nnext\tpart"),
            "name�[31m�next�part"
        );
    }
}
