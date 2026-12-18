//! The Web UI, embedded into the exe at build time.
//!
//! Shared rather than kept private to the HTTP server: the language packs under
//! `web/lang/` are also the single source of truth for the *host* side strings
//! (the tray). One embed, one set of translation files — the alternative is two
//! copies of the same Japanese that drift apart.

use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "web/"]
pub struct WebAssets;

/// The `.ico` already shipped for the browser tab and the exe resource.
///
/// `include_bytes!` rather than through [`WebAssets`]: the tray needs it before
/// the HTTP server exists, and a decoding path that cannot fail at runtime is
/// worth more here than the shared lookup.
const ICON_BYTES: &[u8] = include_bytes!("../web/icons/favicon.ico");

/// One image listed in an `.ico` file's directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct IcoEntry {
    /// Pixels; the file stores 256 as 0.
    size: u32,
    bit_count: u16,
    offset: usize,
    len: usize,
}

/// Read an `.ico` file's directory: a 6-byte `ICONDIR` followed by 16-byte
/// `ICONDIRENTRY` records, each giving its image's size and file offset.
/// Entries that point outside the file are dropped.
fn ico_entries(bytes: &[u8]) -> Vec<IcoEntry> {
    let u16_at = |i: usize| {
        bytes
            .get(i..i + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
    };
    let u32_at = |i: usize| {
        bytes
            .get(i..i + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    // Reserved = 0, type = 1 (icon).
    if u16_at(0) != Some(0) || u16_at(2) != Some(1) {
        return Vec::new();
    }
    let count = u16_at(4).unwrap_or(0) as usize;
    (0..count)
        .filter_map(|i| {
            let at = 6 + i * 16;
            let width = *bytes.get(at)?;
            let bit_count = u16_at(at + 6)?;
            let len = u32_at(at + 8)? as usize;
            let offset = u32_at(at + 12)? as usize;
            (offset.checked_add(len)? <= bytes.len()).then_some(IcoEntry {
                size: if width == 0 { 256 } else { u32::from(width) },
                bit_count,
                offset,
                len,
            })
        })
        .collect()
}

/// The image to draw at `want` pixels: the smallest one at least that big (so
/// it is scaled down, never blown up), or the biggest there is when none is.
/// More colours win a tie.
fn pick_entry(entries: &[IcoEntry], want: u32) -> Option<IcoEntry> {
    let rank = |e: &IcoEntry| (e.size, std::cmp::Reverse(e.bit_count));
    entries
        .iter()
        .filter(|e| e.size >= want)
        .min_by_key(|e| rank(e))
        .or_else(|| entries.iter().max_by_key(|e| (e.size, e.bit_count)))
        .copied()
}

/// Decode the embedded icon at a specific pixel size.
///
/// An `.ico` is a directory of images, so the right entry has to be picked
/// first. Not with `LookupIconIdFromDirectoryEx`: that reads the *resource*
/// form of the directory (14-byte entries ending in a resource id), and fed a
/// file's 16-byte entries it returned the 16px image for every size up to
/// 88px and garbage or nothing above — a blurry tray icon at 125% scaling and
/// none at all in the welcome window at 300%.
///
/// Returns an invalid handle rather than an error — every caller's fallback is
/// "carry on without an icon", and none of them can do anything more useful.
#[cfg(windows)]
pub fn load_icon(cx: i32, cy: i32) -> windows::Win32::UI::WindowsAndMessaging::HICON {
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateIconFromResourceEx, HICON, LR_DEFAULTCOLOR,
    };

    let want = cx.max(cy).max(1) as u32;
    let Some(entry) = pick_entry(&ico_entries(ICON_BYTES), want) else {
        return HICON::default();
    };
    let image = &ICON_BYTES[entry.offset..entry.offset + entry.len];
    unsafe {
        // 0x00030000 is the icon resource format version every .ico uses. The
        // image may be a BMP-style DIB or a PNG; both are accepted.
        CreateIconFromResourceEx(image, true, 0x0003_0000, cx, cy, LR_DEFAULTCOLOR)
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::{ico_entries, pick_entry, ICON_BYTES};

    #[test]
    fn the_shipped_icon_directory_is_read_whole() {
        let entries = ico_entries(ICON_BYTES);
        let sizes: Vec<u32> = entries.iter().map(|e| e.size).collect();
        assert!(sizes.contains(&16), "{sizes:?}");
        assert!(sizes.contains(&32), "{sizes:?}");
        assert!(sizes.contains(&256), "{sizes:?}");
        for e in &entries {
            assert!(e.offset + e.len <= ICON_BYTES.len());
        }
    }

    #[test]
    fn each_scale_gets_an_image_at_least_its_size() {
        let entries = ico_entries(ICON_BYTES);
        let pick = |want| pick_entry(&entries, want).expect("an entry").size;
        assert_eq!(pick(16), 16);
        // 125% / 150% tray (20, 24 px) and the 100% welcome icon (32 px): the
        // 32px image, not the 16px one blown up.
        assert_eq!(pick(20), 32);
        assert_eq!(pick(24), 32);
        assert_eq!(pick(32), 32);
        // Large welcome icons at high scaling come from the biggest image.
        assert_eq!(pick(96), 256);
        assert_eq!(pick(300), 256);
    }

    #[cfg(windows)]
    #[test]
    fn windows_decodes_the_icon_at_every_common_size() {
        use windows::Win32::UI::WindowsAndMessaging::DestroyIcon;
        // 128 and up used to come back empty.
        for size in [16, 20, 24, 32, 48, 64, 96, 128, 256] {
            let icon = super::load_icon(size, size);
            assert!(!icon.is_invalid(), "no icon at {size}px");
            unsafe {
                let _ = DestroyIcon(icon);
            }
        }
    }

    #[test]
    fn a_malformed_directory_yields_nothing() {
        assert!(ico_entries(&[]).is_empty());
        assert!(
            ico_entries(&[0, 0, 2, 0, 1, 0]).is_empty(),
            "type 2 is a cursor"
        );
        // One entry whose image would run past the end of the file.
        let mut bytes = vec![0, 0, 1, 0, 1, 0];
        bytes.extend_from_slice(&[16, 16, 0, 0, 1, 0, 32, 0]);
        bytes.extend_from_slice(&1000u32.to_le_bytes());
        bytes.extend_from_slice(&22u32.to_le_bytes());
        assert!(ico_entries(&bytes).is_empty());
    }
}
