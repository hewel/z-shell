//! Clipboard MIME selection, byte-preserving encoding policy, and admission validation.

use crate::classify::{
    encode_gnome_copied_files_copy, encode_uri_list, format_paths_plain_text, parse_file_list,
};
use image::ImageFormat;
use std::io::Cursor;
use std::sync::Arc;
use thiserror::Error;

/// Maximum admitted UTF-8, legacy text, Latin-1, or file-list payload size.
pub const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
/// Maximum admitted encoded image payload size.
pub const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
/// MIME marker used by password managers to identify sensitive offers.
pub const PASSWORD_MANAGER_HINT: &str = "x-kde-passwordManagerHint";
const MAX_FALLBACK_CANDIDATES: usize = 8;
const RESERVED_PER_FAMILY: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Encoding {
    GnomeCopiedFiles,
    UriList,
    Image(ImageFormat),
    Utf8,
    LegacyText,
    Latin1,
}

// Receive priority: Files -> Images -> Text.
// Never infer encoding from MIME aliases without checking this table.
const MIME_TYPES: &[(&str, Encoding)] = &[
    ("x-special/gnome-copied-files", Encoding::GnomeCopiedFiles),
    ("text/uri-list", Encoding::UriList),
    ("image/png", Encoding::Image(ImageFormat::Png)),
    ("image/webp", Encoding::Image(ImageFormat::WebP)),
    ("image/jpeg", Encoding::Image(ImageFormat::Jpeg)),
    ("image/gif", Encoding::Image(ImageFormat::Gif)),
    ("image/bmp", Encoding::Image(ImageFormat::Bmp)),
    ("image/tiff", Encoding::Image(ImageFormat::Tiff)),
    ("text/plain;charset=utf-8", Encoding::Utf8),
    ("text/plain; charset=utf-8", Encoding::Utf8),
    ("text/plain", Encoding::Utf8),
    ("UTF8_STRING", Encoding::Utf8),
    ("TEXT", Encoding::LegacyText),
    ("STRING", Encoding::Latin1),
];

/// Broad payload classification exposed in clipboard summaries.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum PayloadKind {
    /// UTF-8, legacy text, or Latin-1 bytes.
    Text,
    /// An encoded image in one of the supported formats.
    Image,
    /// Local file URI list (`x-special/gnome-copied-files` or `text/uri-list`).
    Files,
}

/// Validated encoded image dimensions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ImageDimensions {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
}

/// An immutable clipboard payload with its original MIME label and bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Payload {
    pub(crate) mime: String,
    pub(crate) bytes: Arc<[u8]>,
    dimensions: Option<ImageDimensions>,
}

/// Reasons a clipboard payload cannot enter history or be re-offered.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum PayloadError {
    /// The MIME type has no defined lossless clipboard policy.
    #[error("unsupported clipboard MIME type: {0}")]
    UnsupportedMime(String),
    /// The payload exceeds the limit for its MIME family.
    #[error("clipboard payload exceeds {maximum} bytes")]
    TooLarge {
        /// Applicable size limit.
        maximum: usize,
    },
    /// Empty or whitespace-only text is not useful history.
    #[error("clipboard text is empty or blank")]
    BlankText,
    /// UTF-8 and legacy text offers must contain valid UTF-8.
    #[error("clipboard text is not valid UTF-8")]
    InvalidUtf8,
    /// The encoded image failed bounded decoding.
    #[error("invalid or excessive clipboard image")]
    InvalidImage,
    /// The file list MIME contained no valid local `file://` URIs.
    #[error("clipboard file list contains no valid local file URIs")]
    InvalidFileList,
}

impl Payload {
    /// Validates and preserves an offered payload without transcoding it.
    ///
    /// # Errors
    ///
    /// Returns [`PayloadError`] for unsupported types, excess size, blank or invalid text,
    /// invalid file lists, and images that fail decoding under the 16384×16384 / 128 MiB limits.
    pub fn new(mime: impl Into<String>, bytes: impl Into<Arc<[u8]>>) -> Result<Self, PayloadError> {
        let mime = mime.into();
        let bytes = bytes.into();
        let encoding =
            encoding(&mime).ok_or_else(|| PayloadError::UnsupportedMime(mime.clone()))?;
        let maximum = match encoding {
            Encoding::Image(_) => MAX_IMAGE_BYTES,
            _ => MAX_TEXT_BYTES,
        };
        if bytes.len() > maximum {
            return Err(PayloadError::TooLarge { maximum });
        }
        let dimensions = match encoding {
            Encoding::GnomeCopiedFiles | Encoding::UriList => {
                if parse_file_list(&mime, &bytes).is_none() {
                    return Err(PayloadError::InvalidFileList);
                }
                None
            }
            Encoding::Latin1 => {
                if !bytes.iter().any(|byte| !char::from(*byte).is_whitespace()) {
                    return Err(PayloadError::BlankText);
                }
                None
            }
            Encoding::Utf8 | Encoding::LegacyText => {
                let text = std::str::from_utf8(&bytes).map_err(|_| PayloadError::InvalidUtf8)?;
                if text.trim().is_empty() {
                    return Err(PayloadError::BlankText);
                }
                None
            }
            Encoding::Image(format) => {
                if bytes.is_empty() {
                    return Err(PayloadError::InvalidImage);
                }
                let mut reader = image::ImageReader::with_format(Cursor::new(&bytes), format);
                let mut limits = image::Limits::default();
                limits.max_image_width = Some(16_384);
                limits.max_image_height = Some(16_384);
                limits.max_alloc = Some(128 * 1024 * 1024);
                reader.limits(limits);
                let image = reader.decode().map_err(|_| PayloadError::InvalidImage)?;
                let (width, height) = (image.width(), image.height());
                if width == 0 || height == 0 {
                    return Err(PayloadError::InvalidImage);
                }
                Some(ImageDimensions { width, height })
            }
        };
        Ok(Self {
            mime,
            bytes,
            dimensions,
        })
    }

    /// Returns the original advertised MIME type.
    #[must_use]
    pub fn mime(&self) -> &str {
        &self.mime
    }

    /// Returns the original bytes, never a transcoded representation.
    #[must_use]
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Returns whether this payload is text, an image, or a local file list.
    #[must_use]
    pub fn kind(&self) -> PayloadKind {
        match encoding(&self.mime) {
            Some(Encoding::Image(_)) => PayloadKind::Image,
            Some(Encoding::GnomeCopiedFiles | Encoding::UriList) => PayloadKind::Files,
            _ => PayloadKind::Text,
        }
    }

    /// Returns dimensions established during bounded image validation.
    #[must_use]
    pub fn dimensions(&self) -> Option<ImageDimensions> {
        self.dimensions
    }

    /// Returns compatible MIME aliases that can serve this payload when replayed to Wayland.
    #[must_use]
    pub fn copy_mimes(&self) -> Vec<String> {
        let Some(source) = encoding(&self.mime) else {
            return vec![self.mime.clone()];
        };
        match source {
            Encoding::Image(_) => vec![self.mime.clone()],
            Encoding::GnomeCopiedFiles | Encoding::UriList => vec![
                "x-special/gnome-copied-files".to_owned(),
                "text/uri-list".to_owned(),
                "text/plain;charset=utf-8".to_owned(),
                "text/plain".to_owned(),
            ],
            Encoding::Utf8 | Encoding::LegacyText | Encoding::Latin1 => {
                let mut mimes = vec![self.mime.clone()];
                let ascii = self.bytes.is_ascii();
                let utf8 = source == Encoding::Utf8;
                mimes.extend(
                    MIME_TYPES
                        .iter()
                        .filter(|(mime, target)| {
                            **mime != self.mime
                                && matches!(
                                    target,
                                    Encoding::Utf8 | Encoding::LegacyText | Encoding::Latin1
                                )
                                && (ascii || (utf8 && *target == Encoding::Utf8))
                        })
                        .map(|(mime, _)| (*mime).to_owned()),
                );
                mimes
            }
        }
    }

    /// Resolves the exact wire bytes to send for a requested MIME type during history replay.
    ///
    /// Text and image payloads serve verbatim original bytes; file lists format `copy` records
    /// for `x-special/gnome-copied-files`, `CRLF` lines for `text/uri-list`, and newline paths
    /// for `text/plain` aliases so replaying an older `cut` entry never moves or deletes files.
    #[must_use]
    pub fn send_bytes_for_mime(&self, requested_mime: &str) -> Option<Arc<[u8]>> {
        self.send_bytes_with_mode(requested_mime, true)
    }

    /// Resolves wire bytes for automatic orphan takeover when a live source app exits,
    /// preserving the original `cut` vs `copy` intent of a live file selection.
    #[must_use]
    pub fn send_bytes_for_orphan(&self, requested_mime: &str) -> Option<Arc<[u8]>> {
        self.send_bytes_with_mode(requested_mime, false)
    }

    fn send_bytes_with_mode(&self, requested_mime: &str, force_copy: bool) -> Option<Arc<[u8]>> {
        let source = encoding(&self.mime)?;
        match source {
            Encoding::GnomeCopiedFiles | Encoding::UriList => {
                let parsed = parse_file_list(&self.mime, &self.bytes)?;
                match requested_mime {
                    "x-special/gnome-copied-files" => {
                        if !force_copy && self.mime == "x-special/gnome-copied-files" {
                            Some(Arc::clone(&self.bytes))
                        } else {
                            Some(Arc::from(encode_gnome_copied_files_copy(&parsed.uris)))
                        }
                    }
                    "text/uri-list" => Some(Arc::from(encode_uri_list(&parsed.uris))),
                    "text/plain;charset=utf-8" | "text/plain" => Some(Arc::from(
                        format_paths_plain_text(&parsed.paths).into_bytes(),
                    )),
                    _ => None,
                }
            }
            Encoding::Image(_) | Encoding::Utf8 | Encoding::LegacyText | Encoding::Latin1 => self
                .copy_mimes()
                .iter()
                .any(|advertised| advertised == requested_mime)
                .then(|| Arc::clone(&self.bytes)),
        }
    }

    /// Decodes the full text payload, interpreting `STRING` as Latin-1.
    #[must_use]
    pub fn decode_text(&self) -> String {
        if encoding(&self.mime) == Some(Encoding::Latin1) {
            self.bytes.iter().map(|byte| char::from(*byte)).collect()
        } else {
            String::from_utf8_lossy(&self.bytes).into_owned()
        }
    }

    /// Returns a character-bounded preview string, decoding `STRING` as Latin-1 and formatting
    /// local file lists concisely.
    #[must_use]
    pub fn text_preview(&self, characters: usize) -> String {
        match self.kind() {
            PayloadKind::Image => String::new(),
            PayloadKind::Files => {
                let Some(parsed) = parse_file_list(&self.mime, &self.bytes) else {
                    return String::new();
                };
                let summary = if parsed.paths.len() == 1 {
                    parsed.paths[0]
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| parsed.paths[0].to_string_lossy().into_owned())
                } else {
                    let first = parsed.paths[0]
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| parsed.paths[0].to_string_lossy().into_owned());
                    format!("{} files · {first}", parsed.paths.len())
                };
                summary.chars().take(characters).collect()
            }
            PayloadKind::Text => {
                if encoding(&self.mime) == Some(Encoding::Latin1) {
                    self.bytes
                        .iter()
                        .take(characters)
                        .map(|byte| char::from(*byte))
                        .collect()
                } else {
                    String::from_utf8_lossy(&self.bytes)
                        .chars()
                        .take(characters)
                        .collect()
                }
            }
        }
    }

    /// Tests case-insensitive text, file-path, MIME, and image-format search terms.
    #[must_use]
    pub fn matches_query(&self, query: &str) -> bool {
        let query = query.to_lowercase();
        if query.is_empty() || self.mime.to_lowercase().contains(&query) {
            return true;
        }
        match self.kind() {
            PayloadKind::Image => {
                query == "image"
                    || self
                        .mime
                        .strip_prefix("image/")
                        .is_some_and(|format| format.contains(&query))
            }
            PayloadKind::Files => {
                if query == "file" || query == "files" {
                    return true;
                }
                parse_file_list(&self.mime, &self.bytes).is_some_and(|list| {
                    list.paths
                        .iter()
                        .any(|path| path.to_string_lossy().to_lowercase().contains(&query))
                })
            }
            PayloadKind::Text => self.search_text().contains(&query),
        }
    }

    pub(crate) fn same_content(&self, other: &Self) -> bool {
        if self.kind() == PayloadKind::Files && other.kind() == PayloadKind::Files {
            return match (
                parse_file_list(&self.mime, &self.bytes),
                parse_file_list(&other.mime, &other.bytes),
            ) {
                (Some(a), Some(b)) => a.paths == b.paths,
                _ => self.bytes == other.bytes,
            };
        }
        self.bytes == other.bytes && mime_family(&self.mime) == mime_family(&other.mime)
    }

    fn search_text(&self) -> String {
        if encoding(&self.mime) == Some(Encoding::Latin1) {
            self.bytes
                .iter()
                .flat_map(|byte| char::from(*byte).to_lowercase())
                .collect()
        } else {
            String::from_utf8_lossy(&self.bytes).to_lowercase()
        }
    }
}

fn encoding(mime: &str) -> Option<Encoding> {
    MIME_TYPES
        .iter()
        .find_map(|(name, encoding)| (*name == mime).then_some(*encoding))
}

fn mime_family(mime: &str) -> Option<Encoding> {
    match encoding(mime) {
        // TEXT has no independent byte encoding once admitted as valid UTF-8.
        Some(Encoding::LegacyText) => Some(Encoding::Utf8),
        Some(Encoding::GnomeCopiedFiles | Encoding::UriList) => Some(Encoding::UriList),
        other => other,
    }
}

/// Returns bounded, priority-ordered MIME candidates for receiving an offer.
///
/// Uses `Files -> Images -> Text`, except when an offer advertises spreadsheet / rich-document
/// markers alongside plain text (e.g. LibreOffice Calc cell copies that also include a bitmap
/// snapshot), where `Text` is preferred over `Images`.
#[must_use]
pub fn candidate_mimes(mimes: &[String]) -> Vec<String> {
    if offer_is_sensitive(mimes) {
        return Vec::new();
    }
    let prefer_text_over_image = mimes.iter().any(|mime| {
        mime.starts_with("application/x-libreoffice-")
            || mime == "text/rtf"
            || mime == "application/rtf"
    }) && mimes
        .iter()
        .any(|mime| mime.starts_with("text/plain") || mime == "UTF8_STRING");

    let collect_family = |predicate: fn(Encoding) -> bool| -> Vec<String> {
        let mut family = Vec::new();
        for (wanted, enc) in MIME_TYPES {
            if !predicate(*enc) {
                continue;
            }
            if let Some(found) = mimes.iter().find(|mime| mime.as_str() == *wanted)
                && !family.iter().any(|existing: &String| existing == found)
            {
                family.push(found.clone());
            }
        }
        family
    };

    let files = collect_family(|e| matches!(e, Encoding::GnomeCopiedFiles | Encoding::UriList));
    let images = collect_family(|e| matches!(e, Encoding::Image(_)));
    let text =
        collect_family(|e| matches!(e, Encoding::Utf8 | Encoding::LegacyText | Encoding::Latin1));

    let ordered_families: [&[String]; 3] = if prefer_text_over_image {
        [&files, &text, &images]
    } else {
        [&files, &images, &text]
    };

    // Reserve up to RESERVED_PER_FAMILY candidates per offered family first so a single family
    // advertising many formats (e.g. 6 image encodings) can never crowd out a text fallback.
    let mut out = Vec::new();
    for family in ordered_families {
        for mime in family.iter().take(RESERVED_PER_FAMILY) {
            if out.len() < MAX_FALLBACK_CANDIDATES && !out.contains(mime) {
                out.push(mime.clone());
            }
        }
    }
    for family in ordered_families {
        for mime in family.iter().skip(RESERVED_PER_FAMILY) {
            if out.len() < MAX_FALLBACK_CANDIDATES && !out.contains(mime) {
                out.push(mime.clone());
            }
        }
    }
    out
}

/// Chooses the highest-priority supported MIME from an offer.
#[must_use]
pub fn choose_mime(mimes: &[String]) -> Option<String> {
    candidate_mimes(mimes).into_iter().next()
}

/// Returns whether any offered MIME marks the complete selection as sensitive.
#[must_use]
pub fn offer_is_sensitive(mimes: &[String]) -> bool {
    mimes.iter().any(|mime| mime == PASSWORD_MANAGER_HINT)
}

/// Checks image terminators before a complete transfer enters history or backup ownership.
pub(crate) fn looks_complete(mime: &str, bytes: &[u8]) -> bool {
    match encoding(mime) {
        Some(Encoding::Image(ImageFormat::Png)) => {
            bytes.ends_with(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82])
        }
        Some(Encoding::Image(ImageFormat::Jpeg)) => bytes.ends_with(&[0xff, 0xd9]),
        Some(Encoding::Image(ImageFormat::Gif)) => bytes.ends_with(&[0x3b]),
        Some(Encoding::Image(ImageFormat::WebP)) if bytes.len() >= 12 && &bytes[..4] == b"RIFF" => {
            u32::from_le_bytes(bytes[4..8].try_into().expect("four-byte RIFF length")) as usize
                == bytes.len() - 8
        }
        Some(Encoding::Image(ImageFormat::Bmp)) if bytes.len() >= 6 && &bytes[..2] == b"BM" => {
            u32::from_le_bytes(bytes[2..6].try_into().expect("four-byte BMP length")) as usize
                == bytes.len()
        }
        _ => true,
    }
}
