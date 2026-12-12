//! Pure-local semantic classification and metadata derivation for clipboard payloads.

use crate::color::{ColorInfo, parse_color};
use crate::{ImageDimensions, Payload, PayloadKind};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::path::{Component, Path, PathBuf};

/// Semantic content type derived locally from a clipboard payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ContentType {
    /// General plain text.
    Text,
    /// Structured source code, shell commands, or configuration snippets.
    Code,
    /// Syntactically valid HTTP(S) URL.
    Link,
    /// CSS color literal.
    Color,
    /// Single symbol/character or short non-ASCII glyph/emoji cluster.
    Character,
    /// Raster image payload.
    Image,
    /// One or more local file URIs.
    Files,
}

/// Optional colored organization tag attached to a clipboard entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ClipboardTag {
    /// Red accent tag.
    Red,
    /// Orange accent tag.
    Orange,
    /// Yellow accent tag.
    Yellow,
    /// Green accent tag.
    Green,
    /// Teal accent tag.
    Teal,
    /// Blue accent tag.
    Blue,
    /// Purple accent tag.
    Purple,
    /// Pink accent tag.
    Pink,
    /// Slate neutral tag.
    Slate,
}

impl ClipboardTag {
    /// Encodes the tag into a compact persistent discriminant (`1..=9`).
    #[must_use]
    pub const fn to_wire(self) -> u8 {
        match self {
            Self::Red => 1,
            Self::Orange => 2,
            Self::Yellow => 3,
            Self::Green => 4,
            Self::Teal => 5,
            Self::Blue => 6,
            Self::Purple => 7,
            Self::Pink => 8,
            Self::Slate => 9,
        }
    }

    /// Decodes a persistent discriminant (`0` = none, `1..=9` = tag).
    ///
    /// # Errors
    ///
    /// Returns an error for unrecognized tag discriminants.
    pub fn from_wire(value: u8) -> Result<Option<Self>, String> {
        match value {
            0 => Ok(None),
            1 => Ok(Some(Self::Red)),
            2 => Ok(Some(Self::Orange)),
            3 => Ok(Some(Self::Yellow)),
            4 => Ok(Some(Self::Green)),
            5 => Ok(Some(Self::Teal)),
            6 => Ok(Some(Self::Blue)),
            7 => Ok(Some(Self::Purple)),
            8 => Ok(Some(Self::Pink)),
            9 => Ok(Some(Self::Slate)),
            _ => Err(format!("invalid clipboard tag discriminant: {value}")),
        }
    }
}

/// Original file-manager intent recorded when capturing a file list.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum FileOperation {
    /// Standard file copy.
    Copy,
    /// File cut (re-offered safely as `copy` when replayed from history).
    Cut,
}

/// Parsed file list extracted from `x-special/gnome-copied-files` or `text/uri-list`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedFileList {
    /// Original file-manager operation (`copy` or `cut`).
    pub operation: FileOperation,
    /// Validated `file://` URIs preserved verbatim for re-offering.
    pub uris: Vec<String>,
    /// Decoded absolute local paths corresponding 1:1 with `uris`.
    pub paths: Vec<PathBuf>,
}

/// Text metrics derived for general text entries.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TextInfo {
    /// Unicode scalar count.
    pub char_count: usize,
    /// Whitespace-separated word count.
    pub word_count: usize,
    /// Line count (`>= 1`).
    pub line_count: usize,
}

/// Lightweight code detection metadata.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CodeInfo {
    /// Coarse language hint when recognized (`rust`, `typescript`, `json`, `shell`, etc.).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language_hint: Option<String>,
    /// Unicode scalar count.
    pub char_count: usize,
    /// Line count (`>= 1`).
    pub line_count: usize,
}

/// Parsed HTTP(S) link metadata.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LinkInfo {
    /// `http` or `https`.
    pub scheme: String,
    /// Extracted host (and optional port).
    pub host: String,
    /// Normalized trimmed URL.
    pub url: String,
}

/// Short character / emoji inspection metadata.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CharacterInfo {
    /// Trimmed text content.
    pub text: String,
    /// Formatted Unicode codepoints (`U+XXXX`).
    pub codepoints: Vec<String>,
}

/// Image summary metadata.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ImageInfo {
    /// Image dimensions.
    pub dimensions: ImageDimensions,
    /// Short uppercase format name (`PNG`, `JPEG`, `WEBP`, ...).
    pub format: String,
}

/// Local file list metadata derived without performing blocking disk `stat()` calls.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FilesInfo {
    /// Original copy or cut operation.
    pub operation: FileOperation,
    /// Number of files in the selection.
    pub count: usize,
    /// Common ancestor directory when all paths share one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub common_dir: Option<String>,
    /// Decoded path strings.
    pub paths: Vec<String>,
}

/// Derived per-entry classification and metadata computed purely locally.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DerivedMetadata {
    /// Derived semantic content type.
    pub content_type: ContentType,
    /// Optional parsed color details.
    pub color: Option<ColorInfo>,
    /// Optional parsed link details.
    pub link: Option<LinkInfo>,
    /// Optional code details.
    pub code: Option<CodeInfo>,
    /// Optional short character/emoji details.
    pub character: Option<CharacterInfo>,
    /// Optional plain text metrics.
    pub text: Option<TextInfo>,
    /// Optional image summary.
    pub image: Option<ImageInfo>,
    /// Optional file list metadata.
    pub files: Option<FilesInfo>,
}

/// Classifies a validated payload locally without network I/O or filesystem `stat()` calls.
#[must_use]
pub fn classify_payload(payload: &Payload) -> DerivedMetadata {
    match payload.kind() {
        PayloadKind::Image => {
            let dimensions = payload.dimensions().unwrap_or(ImageDimensions {
                width: 0,
                height: 0,
            });
            let format = payload
                .mime()
                .strip_prefix("image/")
                .unwrap_or(payload.mime())
                .to_ascii_uppercase();
            DerivedMetadata {
                content_type: ContentType::Image,
                color: None,
                link: None,
                code: None,
                character: None,
                text: None,
                image: Some(ImageInfo { dimensions, format }),
                files: None,
            }
        }
        PayloadKind::Files => {
            let parsed = parse_file_list(payload.mime(), payload.bytes());
            let files = parsed.map(|list| {
                let paths: Vec<String> = list
                    .paths
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                let common_dir = common_directory(&list.paths);
                FilesInfo {
                    operation: list.operation,
                    count: paths.len(),
                    common_dir,
                    paths,
                }
            });
            DerivedMetadata {
                content_type: ContentType::Files,
                color: None,
                link: None,
                code: None,
                character: None,
                text: None,
                image: None,
                files,
            }
        }
        PayloadKind::Text => classify_text(&payload.decode_text()),
    }
}

fn classify_text(raw: &str) -> DerivedMetadata {
    let trimmed = raw.trim();
    let char_count = raw.chars().count();
    let word_count = raw.split_whitespace().count();
    let line_count = raw.lines().count().max(1);

    if let Some(link) = parse_http_link(trimmed) {
        return DerivedMetadata {
            content_type: ContentType::Link,
            color: None,
            link: Some(link),
            code: None,
            character: None,
            text: Some(TextInfo {
                char_count,
                word_count,
                line_count,
            }),
            image: None,
            files: None,
        };
    }

    if let Some(color) = parse_color(trimmed) {
        return DerivedMetadata {
            content_type: ContentType::Color,
            color: Some(color),
            link: None,
            code: None,
            character: None,
            text: Some(TextInfo {
                char_count,
                word_count,
                line_count,
            }),
            image: None,
            files: None,
        };
    }

    if let Some(character) = detect_character(trimmed) {
        return DerivedMetadata {
            content_type: ContentType::Character,
            color: None,
            link: None,
            code: None,
            character: Some(character),
            text: Some(TextInfo {
                char_count,
                word_count,
                line_count,
            }),
            image: None,
            files: None,
        };
    }

    if let Some(code) = detect_code(trimmed, char_count, line_count) {
        return DerivedMetadata {
            content_type: ContentType::Code,
            color: None,
            link: None,
            code: Some(code),
            character: None,
            text: Some(TextInfo {
                char_count,
                word_count,
                line_count,
            }),
            image: None,
            files: None,
        };
    }

    DerivedMetadata {
        content_type: ContentType::Text,
        color: None,
        link: None,
        code: None,
        character: None,
        text: Some(TextInfo {
            char_count,
            word_count,
            line_count,
        }),
        image: None,
        files: None,
    }
}

/// Validates and parses an HTTP(S) URL suitable for display and safe opening.
#[must_use]
pub fn parse_http_link(trimmed: &str) -> Option<LinkInfo> {
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let (scheme, rest) = if let Some(rest) = trimmed.strip_prefix("https://") {
        ("https", rest)
    } else {
        ("http", trimmed.strip_prefix("http://")?)
    };
    if rest.is_empty() || trimmed.bytes().any(|b| b < 0x21 || b == 0x7f) {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host_only = if authority.starts_with('[') {
        let end = authority.find(']')?;
        &authority[1..end]
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host_only.is_empty()
        || (!host_only.contains('.')
            && !host_only.eq_ignore_ascii_case("localhost")
            && !host_only.contains(':'))
    {
        return None;
    }
    if !host_only
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'))
    {
        return None;
    }
    Some(LinkInfo {
        scheme: scheme.to_owned(),
        host: authority.to_owned(),
        url: trimmed.to_owned(),
    })
}

fn detect_character(trimmed: &str) -> Option<CharacterInfo> {
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return None;
    }
    let scalars: Vec<char> = trimmed.chars().collect();
    if scalars.len() > 16 {
        return None;
    }
    // Count base characters ignoring variation selectors, ZWJ, and combining marks.
    let base_count = scalars
        .iter()
        .filter(|&&c| {
            !matches!(
                c as u32,
                0x200D | 0xFE0E | 0xFE0F | 0x0300..=0x036F | 0x1F3FB..=0x1F3FF
            )
        })
        .count();
    let has_non_ascii = scalars.iter().any(|c| !c.is_ascii());
    let is_single_symbol = scalars.len() == 1 && !scalars[0].is_ascii_alphanumeric();
    if (has_non_ascii && (1..=4).contains(&base_count)) || is_single_symbol {
        let codepoints = scalars
            .iter()
            .map(|c| format!("U+{:04X}", *c as u32))
            .collect();
        return Some(CharacterInfo {
            text: trimmed.to_owned(),
            codepoints,
        });
    }
    None
}

fn detect_code(trimmed: &str, char_count: usize, line_count: usize) -> Option<CodeInfo> {
    if trimmed.len() < 8 {
        return None;
    }
    let sample = &trimmed[..floor_char_boundary(trimmed, 8192)];

    // Fast exact JSON object/array detection.
    if ((sample.starts_with('{') && sample.ends_with('}'))
        || (sample.starts_with('[') && sample.ends_with(']')))
        && sample.len() <= 256 * 1024
        && serde_json::from_str::<serde_json::Value>(trimmed).is_ok()
    {
        return Some(CodeInfo {
            language_hint: Some("json".to_owned()),
            char_count,
            line_count,
        });
    }

    // Shebang check.
    if let Some(first_line) = sample.lines().next()
        && first_line.starts_with("#!")
    {
        let lang = if first_line.contains("python") {
            "python"
        } else if first_line.contains("node") || first_line.contains("bun") {
            "javascript"
        } else {
            "shell"
        };
        return Some(CodeInfo {
            language_hint: Some(lang.to_owned()),
            char_count,
            line_count,
        });
    }

    let mut score = 0_i32;
    let mut lang: Option<&'static str> = None;

    let rust_hits = [
        "fn ",
        "pub fn ",
        "impl ",
        "let mut ",
        "match ",
        "use std::",
        "::",
    ]
    .iter()
    .filter(|pat| sample.contains(**pat))
    .count();
    if rust_hits >= 2 {
        score += 4;
        lang = Some("rust");
    }

    let ts_hits = [
        "import ",
        "export ",
        "const ",
        "interface ",
        "function ",
        "=>",
        "async ",
    ]
    .iter()
    .filter(|pat| sample.contains(**pat))
    .count();
    if ts_hits >= 2 {
        score += 4;
        if lang.is_none() {
            lang = Some(
                if sample.contains("interface ") || sample.contains(": string") {
                    "typescript"
                } else {
                    "javascript"
                },
            );
        }
    }

    let py_hits = ["def ", "import ", "from ", "class ", "elif ", "self."]
        .iter()
        .filter(|pat| sample.contains(**pat))
        .count();
    if py_hits >= 2 {
        score += 4;
        if lang.is_none() {
            lang = Some("python");
        }
    }

    let sql_upper = sample.to_ascii_uppercase();
    if (sql_upper.contains("SELECT ") && sql_upper.contains(" FROM "))
        || sql_upper.starts_with("INSERT INTO ")
        || sql_upper.starts_with("CREATE TABLE ")
        || sql_upper.starts_with("ALTER TABLE ")
    {
        score += 4;
        if lang.is_none() {
            lang = Some("sql");
        }
    }

    let shell_prefixes = [
        "sudo ",
        "cargo ",
        "git ",
        "bun ",
        "npm ",
        "docker ",
        "kubectl ",
        "systemctl ",
        "curl ",
        "export ",
    ];
    if shell_prefixes.iter().any(|p| sample.starts_with(p))
        && (sample.contains(" --") || sample.contains(" | ") || sample.contains(" && "))
    {
        score += 3;
        if lang.is_none() {
            lang = Some("shell");
        }
    }

    // Structural signals for general code blocks.
    let indented_lines = sample
        .lines()
        .filter(|l| l.starts_with("  ") || l.starts_with('\t'))
        .count();
    let semi_lines = sample
        .lines()
        .filter(|l| l.trim_end().ends_with(';'))
        .count();
    if line_count >= 2 && indented_lines >= 2 {
        score += 2;
    }
    if semi_lines >= 2 {
        score += 2;
    }
    if sample.contains('{') && sample.contains('}') && sample.contains('(') && sample.contains(')')
    {
        score += 2;
    }
    if sample.contains("==")
        || sample.contains("!=")
        || sample.contains("->")
        || sample.contains("=>")
    {
        score += 1;
    }

    if score >= 3 {
        Some(CodeInfo {
            language_hint: lang.map(str::to_owned),
            char_count,
            line_count,
        })
    } else {
        None
    }
}

/// Parses `x-special/gnome-copied-files` or `text/uri-list` bytes into validated local `file://` entries.
///
/// Rejects remote authorities (`file://host/...`), relative paths, NUL bytes, and `..` traversal
/// components. Returns `None` if no valid local file URIs are present.
#[must_use]
pub fn parse_file_list(mime: &str, bytes: &[u8]) -> Option<ParsedFileList> {
    let text = std::str::from_utf8(bytes).ok()?;
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());

    let (operation, uri_lines): (FileOperation, Vec<&str>) =
        if mime == "x-special/gnome-copied-files" {
            let first = lines.next()?;
            match first {
                "copy" => (FileOperation::Copy, lines.collect()),
                "cut" => (FileOperation::Cut, lines.collect()),
                other => (
                    FileOperation::Copy,
                    std::iter::once(other).chain(lines).collect(),
                ),
            }
        } else if mime == "text/uri-list" {
            (
                FileOperation::Copy,
                lines.filter(|line| !line.starts_with('#')).collect(),
            )
        } else {
            return None;
        };

    if uri_lines.is_empty() || uri_lines.len() > 2048 {
        return None;
    }

    let mut uris = Vec::with_capacity(uri_lines.len());
    let mut paths = Vec::with_capacity(uri_lines.len());
    for raw_uri in uri_lines {
        let path = decode_local_file_uri(raw_uri)?;
        uris.push(raw_uri.to_owned());
        paths.push(path);
    }

    Some(ParsedFileList {
        operation,
        uris,
        paths,
    })
}

/// Decodes a `file://` URI into an absolute local [`PathBuf`], rejecting remote authorities,
/// percent-encoded NUL bytes, and parent-directory (`..`) components.
#[must_use]
pub fn decode_local_file_uri(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let path_part = if let Some(after_localhost) = rest.strip_prefix("localhost/") {
        format!("/{after_localhost}")
    } else if rest.starts_with('/') {
        rest.to_owned()
    } else {
        // Reject remote hosts such as `file://example.com/share`.
        return None;
    };

    // Strip any query or fragment if present, though local file URIs rarely carry them.
    let path_only = path_part.split(['?', '#']).next()?;
    let decoded_bytes = percent_decode(path_only.as_bytes())?;
    if decoded_bytes.is_empty() || decoded_bytes.contains(&0) {
        return None;
    }
    // Construct a Unix PathBuf directly from decoded bytes so valid non-UTF-8 filenames do not
    // cause the entire selection to be dropped; lossy UTF-8 conversion is used only for display.
    let path = PathBuf::from(OsString::from_vec(decoded_bytes));
    if !path.is_absolute() {
        return None;
    }
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return None;
        }
    }
    Some(path)
}

fn percent_decode(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn common_directory(paths: &[PathBuf]) -> Option<String> {
    let first_parent = paths.first()?.parent()?;
    let mut common: Vec<Component<'_>> = first_parent.components().collect();
    for path in &paths[1..] {
        let parent = path.parent()?;
        let components: Vec<Component<'_>> = parent.components().collect();
        let shared = common
            .iter()
            .zip(components.iter())
            .take_while(|(a, b)| a == b)
            .count();
        common.truncate(shared);
        if common.is_empty() {
            return None;
        }
    }
    let dir: PathBuf = common.into_iter().collect();
    Some(dir.to_string_lossy().into_owned())
}

/// Renders a validated file list as a newline-joined path string for `Copy Path(s)` and fallback dedup.
#[must_use]
pub fn format_paths_plain_text(paths: &[PathBuf]) -> String {
    paths
        .iter()
        .map(|p| p.to_string_lossy())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Formats `x-special/gnome-copied-files` replay bytes using safe `copy` semantics.
#[must_use]
pub fn encode_gnome_copied_files_copy(uris: &[String]) -> Vec<u8> {
    let mut out = String::from("copy");
    for uri in uris {
        out.push('\n');
        out.push_str(uri);
    }
    out.into_bytes()
}

/// Formats RFC 2483 `text/uri-list` replay bytes (`CRLF`-terminated lines).
#[must_use]
pub fn encode_uri_list(uris: &[String]) -> Vec<u8> {
    let mut out = String::new();
    for uri in uris {
        out.push_str(uri);
        out.push_str("\r\n");
    }
    out.into_bytes()
}

/// Returns `true` when `path` is a safe normalized local file path without parent traversal.
#[must_use]
pub fn is_safe_local_path(path: &Path) -> bool {
    path.is_absolute()
        && !path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
}

/// MSRV-compatible (`1.88`) UTF-8 char-boundary truncation helper.
pub(crate) fn floor_char_boundary(text: &str, max_bytes: usize) -> usize {
    let mut end = text.len().min(max_bytes);
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_links_colors_characters_code_and_text() {
        let link = classify_payload(
            &Payload::new(
                "text/plain;charset=utf-8",
                b"https://github.com/hewel/z-shell".to_vec(),
            )
            .unwrap(),
        );
        assert_eq!(link.content_type, ContentType::Link);
        assert_eq!(link.link.as_ref().unwrap().host, "github.com");

        let color = classify_payload(
            &Payload::new("text/plain;charset=utf-8", b"#2f81f7".to_vec()).unwrap(),
        );
        assert_eq!(color.content_type, ContentType::Color);
        assert_eq!(color.color.as_ref().unwrap().hex, "#2f81f7");

        let emoji = classify_payload(
            &Payload::new("text/plain;charset=utf-8", "🚀".as_bytes().to_vec()).unwrap(),
        );
        assert_eq!(emoji.content_type, ContentType::Character);
        assert_eq!(
            emoji.character.as_ref().unwrap().codepoints,
            vec!["U+1F680"]
        );

        let short_word =
            classify_payload(&Payload::new("text/plain;charset=utf-8", b"ls".to_vec()).unwrap());
        assert_eq!(short_word.content_type, ContentType::Text);

        let code = classify_payload(
            &Payload::new(
                "text/plain;charset=utf-8",
                b"pub fn hello(x: u32) -> u32 {\n    let mut y = x;\n    y + 1\n}".to_vec(),
            )
            .unwrap(),
        );
        assert_eq!(code.content_type, ContentType::Code);
        assert_eq!(
            code.code.as_ref().unwrap().language_hint.as_deref(),
            Some("rust")
        );
    }

    #[test]
    fn parses_file_uris_and_rejects_remote_or_traversal() {
        let gnome = parse_file_list(
            "x-special/gnome-copied-files",
            b"cut\nfile:///home/hewel/my%20doc.txt\nfile://localhost/home/hewel/b.txt\n",
        )
        .expect("gnome copied files parse");
        assert_eq!(gnome.operation, FileOperation::Cut);
        assert_eq!(gnome.paths.len(), 2);
        assert_eq!(gnome.paths[0], PathBuf::from("/home/hewel/my doc.txt"));

        assert!(decode_local_file_uri("file://evil.example/etc/passwd").is_none());
        assert!(decode_local_file_uri("file:///home/hewel/../etc/passwd").is_none());
        assert!(decode_local_file_uri("file:///home/hewel/a%00b").is_none());
        assert!(decode_local_file_uri("https://example.com/a").is_none());
    }
}
