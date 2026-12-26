//! Put a share URL on the clipboard without it staying behind there.
//!
//! Windows can keep a history of what was copied (Win+V) and synchronize it to
//! the user's other devices. A share URL carries a live connection token, so
//! the copy is marked with the clipboard formats Windows documents for leaving
//! an item out of both ("Cloud Clipboard and Clipboard History Formats").
//! Pasting is not affected. The marks are a request: Windows honours them, a
//! third-party clipboard manager may not.

use windows::core::PCWSTR;
use windows::Win32::Foundation::{GlobalFree, HANDLE, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

/// Spelled out rather than imported: windows-rs only exports the constant from
/// `Win32_System_Ole`, and pulling that whole feature in for one number that
/// has been 13 since Windows NT is not a trade worth making.
const CF_UNICODETEXT: u32 = 13;

/// The formats that keep a copy out of the history and off other devices. The
/// first covers both and accepts any data; the other two say the same one by
/// one and want a DWORD of zero, so zero is what all three get.
const KEEP_OUT_OF_HISTORY: [&str; 3] = [
    "ExcludeClipboardContentFromMonitorProcessing",
    "CanIncludeInClipboardHistory",
    "CanUploadToCloudClipboard",
];

/// The clipboard calls a copy makes, so a test can watch them without touching
/// the clipboard of whoever is running it.
trait Clipboard {
    fn empty(&mut self) -> bool;
    /// The number Windows gives the format called `name`.
    fn register(&mut self, name: &str) -> Option<u32>;
    fn set(&mut self, format: u32, data: &[u8]) -> bool;
}

/// Put `text` on the clipboard, for pasting only. Returns whether it got there.
pub fn copy_private(owner: HWND, text: &str) -> bool {
    unsafe {
        if OpenClipboard(owner).is_err() {
            return false;
        }
        let copied = write_private(&mut SystemClipboard, text);
        let _ = CloseClipboard();
        copied
    }
}

/// The marks go first. If one cannot be placed, the copy fails with nothing on
/// the clipboard, rather than leaving a token in a history it was promised to
/// stay out of.
fn write_private(clipboard: &mut impl Clipboard, text: &str) -> bool {
    let text: Vec<u8> = text
        .encode_utf16()
        .chain(std::iter::once(0))
        .flat_map(u16::to_le_bytes)
        .collect();
    clipboard.empty()
        && KEEP_OUT_OF_HISTORY.iter().all(|name| {
            clipboard
                .register(name)
                .is_some_and(|format| clipboard.set(format, &0u32.to_le_bytes()))
        })
        && clipboard.set(CF_UNICODETEXT, &text)
}

/// The real thing. Only valid between `OpenClipboard` and `CloseClipboard`.
struct SystemClipboard;

impl Clipboard for SystemClipboard {
    fn empty(&mut self) -> bool {
        unsafe { EmptyClipboard() }.is_ok()
    }

    fn register(&mut self, name: &str) -> Option<u32> {
        let name: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        match unsafe { RegisterClipboardFormatW(PCWSTR(name.as_ptr())) } {
            0 => None,
            format => Some(format),
        }
    }

    fn set(&mut self, format: u32, data: &[u8]) -> bool {
        unsafe {
            let Ok(handle) = GlobalAlloc(GMEM_MOVEABLE, data.len()) else {
                return false;
            };
            let target = GlobalLock(handle);
            if target.is_null() {
                let _ = GlobalFree(handle);
                return false;
            }
            std::ptr::copy_nonoverlapping(data.as_ptr(), target.cast::<u8>(), data.len());
            let _ = GlobalUnlock(handle);

            // Ownership transfers on success, so the block is only ours to free
            // when the handover failed. Freeing it after a successful call would
            // be a use-after-free the moment anything pasted.
            if SetClipboardData(format, HANDLE(handle.0)).is_ok() {
                true
            } else {
                let _ = GlobalFree(handle);
                false
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "http://192.0.2.10:17650/#t=ar_live_example";

    /// Records what a copy does, and fails the call named in `fails`.
    #[derive(Default)]
    struct FakeClipboard {
        calls: Vec<String>,
        names: Vec<String>,
        contents: Vec<(String, Vec<u8>)>,
        fails: Option<&'static str>,
    }

    impl FakeClipboard {
        fn failing(call: &'static str) -> Self {
            Self {
                fails: Some(call),
                ..Self::default()
            }
        }

        fn call(&mut self, call: String) -> bool {
            let ok = self.fails != Some(call.as_str());
            self.calls.push(call);
            ok
        }
    }

    impl Clipboard for FakeClipboard {
        fn empty(&mut self) -> bool {
            self.contents.clear();
            self.call("empty".to_string())
        }

        fn register(&mut self, name: &str) -> Option<u32> {
            if !self.call(format!("register {name}")) {
                return None;
            }
            self.names.push(name.to_string());
            Some(0xC000 + self.names.len() as u32 - 1)
        }

        fn set(&mut self, format: u32, data: &[u8]) -> bool {
            let name = match format {
                CF_UNICODETEXT => "text".to_string(),
                other => self.names[(other - 0xC000) as usize].clone(),
            };
            let ok = self.call(format!("set {name}"));
            if ok {
                self.contents.push((name, data.to_vec()));
            }
            ok
        }
    }

    #[test]
    fn a_copied_url_is_marked_before_it_is_there() {
        let mut clipboard = FakeClipboard::default();
        assert!(write_private(&mut clipboard, URL));

        assert_eq!(clipboard.calls.first().map(String::as_str), Some("empty"));
        assert_eq!(clipboard.calls.last().map(String::as_str), Some("set text"));
        let zero = 0u32.to_le_bytes().to_vec();
        for name in [
            "ExcludeClipboardContentFromMonitorProcessing",
            "CanIncludeInClipboardHistory",
            "CanUploadToCloudClipboard",
        ] {
            assert!(
                clipboard
                    .contents
                    .contains(&(name.to_string(), zero.clone())),
                "{name} is missing: {:?}",
                clipboard.calls
            );
        }
    }

    #[test]
    fn a_copied_url_pastes_as_ordinary_text() {
        let mut clipboard = FakeClipboard::default();
        assert!(write_private(&mut clipboard, URL));

        let (_, bytes) = clipboard
            .contents
            .iter()
            .find(|(name, _)| name == "text")
            .expect("no text on the clipboard");
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        let (end, text) = units.split_last().expect("no terminator");
        assert_eq!(*end, 0, "CF_UNICODETEXT has to end in a NUL");
        assert_eq!(String::from_utf16_lossy(text), URL);
    }

    #[test]
    fn a_url_that_cannot_be_marked_is_not_copied() {
        // Reported as a failed copy. Copying it anyway would leave the token in
        // the history of somebody who was told it does not stay there.
        for name in KEEP_OUT_OF_HISTORY {
            for step in ["register", "set"] {
                let call: &'static str = format!("{step} {name}").leak();
                let mut clipboard = FakeClipboard::failing(call);
                assert!(!write_private(&mut clipboard, URL), "{call}");
                assert!(
                    clipboard.contents.iter().all(|(name, _)| name != "text"),
                    "{call}: {:?}",
                    clipboard.calls
                );
            }
        }
    }

    #[test]
    fn a_failed_copy_is_reported() {
        for call in ["empty", "set text"] {
            assert!(
                !write_private(&mut FakeClipboard::failing(call), URL),
                "{call}"
            );
        }
    }
}
