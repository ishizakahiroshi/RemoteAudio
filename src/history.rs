//! Device usage history for `device_sort = "recent"`. Kept in a separate TOML
//! file from `config.toml` so hand-edits to config don't clobber timestamps,
//! and vice versa.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct History {
    /// device_id -> unix seconds when last set as default.
    #[serde(default)]
    pub last_used: HashMap<String, u64>,
    /// Set when `history.toml` exists but could not be read at startup. The
    /// in-memory history still works for this run; [`save`] refuses to write, so
    /// the timestamps in the file survive until a later start can read them.
    #[serde(skip)]
    pub unreadable_on_disk: bool,
}

impl History {
    pub fn touch(&mut self, device_id: &str) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.last_used.insert(device_id.to_string(), now);
    }

    pub fn last_used_at(&self, device_id: &str) -> Option<u64> {
        self.last_used.get(device_id).copied()
    }
}

pub fn load(path: &Path) -> std::io::Result<History> {
    match fs::read_to_string(path) {
        Ok(s) => toml::from_str(&s).map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("history parse: {e}"),
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(History::default()),
        Err(e) => Err(e),
    }
}

/// [`load`] for the server: never fails. A missing file is an empty history, as
/// in `load`. A file that is there but cannot be read (locked by another
/// program, damaged) also starts empty, but is marked so the first device
/// switch does not replace it — the error is returned for the caller to report.
pub fn load_or_keep(path: &Path) -> (History, Option<std::io::Error>) {
    match load(path) {
        Ok(history) => (history, None),
        // Read fine but is not valid TOML: damaged, and it will be just as
        // damaged at the next start. Keeping it "untouched until the next
        // start" therefore kept it forever, and recent-order sorting never
        // worked again. Move it aside (kept for inspection) and start over.
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            let aside = path.with_extension("toml.bad");
            match fs::rename(path, &aside) {
                Ok(()) => (
                    History::default(),
                    Some(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!("{e}; moved it to {} and started a new one", aside.display()),
                    )),
                ),
                Err(_) => (
                    History {
                        unreadable_on_disk: true,
                        ..History::default()
                    },
                    Some(e),
                ),
            }
        }
        // Locked by another program, or similar: likely gone by the next
        // start, so leave the file alone rather than overwrite what may be
        // perfectly good.
        Err(e) => (
            History {
                unreadable_on_disk: true,
                ..History::default()
            },
            Some(e),
        ),
    }
}

pub fn save(path: &Path, history: &History) -> std::io::Result<()> {
    if history.unreadable_on_disk {
        return Err(std::io::Error::other(
            "it could not be read at startup, so it is left untouched until the next start",
        ));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let text = toml::to_string_pretty(history).map_err(|e| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("history write: {e}"),
        )
    })?;
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "history.toml".to_string());
    let tmp = path.with_file_name(format!("{file_name}.{}.tmp", std::process::id()));

    let written = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = fs::File::create(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

pub fn default_history_path() -> PathBuf {
    crate::config::data_dir().join("history.toml")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static SEQ: AtomicU32 = AtomicU32::new(0);

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let mut dir = std::env::temp_dir();
            dir.push(format!(
                "audioremote-history-test-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&dir).expect("create scratch directory");
            Self(dir)
        }

        fn path(&self) -> PathBuf {
            self.0.join("history.toml")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn save_is_atomic_and_leaves_no_temp_files() {
        let scratch = Scratch::new();
        let path = scratch.path();
        let mut history = History::default();
        history.touch("device-1");

        save(&path, &history).expect("save history");
        let loaded = load(&path).expect("load history");
        assert_eq!(
            loaded.last_used_at("device-1"),
            history.last_used_at("device-1")
        );

        let leftovers: Vec<_> = fs::read_dir(&scratch.0)
            .expect("read scratch directory")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp files left behind: {leftovers:?}"
        );
    }

    #[test]
    fn a_damaged_history_file_is_set_aside_and_replaced() {
        let scratch = Scratch::new();
        let path = scratch.path();
        let original = "last_used = [not toml";
        fs::write(&path, original).expect("write damaged history");

        let (mut history, error) = load_or_keep(&path);
        assert!(error.is_some(), "the damage has to be reported");
        assert!(history.last_used.is_empty());

        // Its contents are kept, beside it, rather than overwritten.
        let aside = path.with_extension("toml.bad");
        assert_eq!(
            fs::read_to_string(&aside).expect("read the set-aside copy"),
            original
        );

        // And history works again from the first switch — it used to stay
        // unwritable for as long as the damaged file existed.
        history.touch("device-1");
        save(&path, &history).expect("save the fresh history");
        assert!(load(&path)
            .expect("load")
            .last_used_at("device-1")
            .is_some());
    }

    #[test]
    fn a_missing_history_file_starts_empty_and_can_be_written() {
        let scratch = Scratch::new();
        let path = scratch.path();
        let (mut history, error) = load_or_keep(&path);
        assert!(error.is_none());
        history.touch("device-1");
        save(&path, &history).expect("save a fresh history");
        assert!(load(&path)
            .expect("load")
            .last_used_at("device-1")
            .is_some());
    }
}
