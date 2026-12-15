use crate::ThemeError::{self, UserTheme};
use rustix::fs::{Mode, OFlags, ResolveFlags, openat2};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::os::fd::AsRawFd;
use std::path::{Component, Path, PathBuf};

const MAX_SINGLE_CSS_BYTES: usize = 128 * 1024;
const MAX_ASSEMBLED_CSS_BYTES: usize = 256 * 1024;
const MAX_IMPORT_DEPTH: usize = 8;
const MAX_IMPORT_FILES: usize = 32;

pub(super) struct Compiler<'a> {
    root: PathBuf,
    dir: File,
    watched: &'a mut BTreeSet<PathBuf>,
    stack: Vec<PathBuf>,
    imports: usize,
}

impl<'a> Compiler<'a> {
    pub fn new(path: &Path, watched: &'a mut BTreeSet<PathBuf>) -> Result<Self, ThemeError> {
        let io_error = |source| ThemeError::Io {
            operation: "open theme directory",
            path: path.to_owned(),
            source,
        };
        let root = path.canonicalize().map_err(io_error)?;
        if !root.is_dir() {
            return Err(UserTheme("expected a theme directory".into()));
        }
        let dir = File::open(&root).map_err(io_error)?;
        watched.insert(root.clone());
        Ok(Self {
            root,
            dir,
            watched,
            stack: Vec::new(),
            imports: 0,
        })
    }

    pub fn read(
        &mut self,
        path: &Path,
        limit: usize,
    ) -> Result<Option<(PathBuf, String)>, ThemeError> {
        let name = path.to_string_lossy();
        if name.is_empty()
            || name.contains([':', '\\'])
            || name.contains("*/")
            || name.chars().any(char::is_control)
            || path
                .components()
                .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
        {
            return Err(UserTheme(format!("unsafe relative path: {name}")));
        }
        let io_error = |source| ThemeError::Io {
            operation: "read theme file",
            path: path.to_owned(),
            source,
        };
        let absolute = self.root.join(path);
        for parent in absolute.ancestors().skip(1).take_while(|p| *p != self.root) {
            if let Ok(dir) = parent.canonicalize() {
                if !dir.starts_with(&self.root) {
                    return Err(UserTheme(format!("{name}: outside theme root")));
                }
                self.watched.insert(dir);
            }
        }
        let target = match absolute.canonicalize() {
            Ok(target) => target,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !absolute.is_symlink() => {
                return Ok(None);
            }
            Err(e) => return Err(io_error(e)),
        };
        let relative = target
            .strip_prefix(&self.root)
            .map_err(|_| UserTheme(format!("{name}: outside theme root")))?;
        self.watched.extend(
            target
                .ancestors()
                .skip(1)
                .take_while(|p| p.starts_with(&self.root))
                .map(Path::to_owned),
        );
        let bytes = Self::read_bytes(&self.dir, relative, limit)?;
        let text = String::from_utf8(bytes).map_err(|e| {
            let line = line_number(&e.as_bytes()[..e.utf8_error().valid_up_to()]);
            UserTheme(format!("{name}:{line}: invalid UTF-8"))
        })?;
        if let Some(i) = text
            .bytes()
            .position(|b| b < 32 && !matches!(b, b'\t' | b'\n' | b'\r'))
        {
            return Err(UserTheme(format!(
                "{name}:{}: invalid control character",
                line_number(&text.as_bytes()[..i])
            )));
        }
        Ok(Some((target, text)))
    }

    pub(super) fn asset_root(&self) -> Result<File, ThemeError> {
        self.dir.try_clone().map_err(|source| ThemeError::Io {
            operation: "pin asset directory",
            path: self.root.clone(),
            source,
        })
    }

    pub(super) fn watch_asset(&mut self, path: &Path) {
        self.watched
            .extend(path.ancestors().skip(1).map(|dir| self.root.join(dir)));
    }

    pub(super) fn read_bytes(
        dir: &File,
        relative: &Path,
        limit: usize,
    ) -> Result<Vec<u8>, ThemeError> {
        let name = relative.display();
        let io_error = |source| ThemeError::Io {
            operation: "read theme file",
            path: relative.to_owned(),
            source,
        };
        // Pin the resolved inode before checking its type. Never open a device or block on a FIFO,
        // even if an editor replaces a path between canonicalization and the read.
        let fd = openat2(
            dir,
            relative,
            OFlags::PATH | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS,
        )
        .map_err(|e| io_error(e.into()))?;
        let pinned = File::from(fd);
        let meta = pinned.metadata().map_err(io_error)?;
        if !meta.is_file() {
            return Err(UserTheme(format!("{name}: expected a regular file")));
        }
        let too_large = || UserTheme(format!("{name}: exceeds {limit} bytes"));
        if meta.len() > limit as u64 {
            return Err(too_large());
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        File::open(format!("/proc/self/fd/{}", pinned.as_raw_fd()))
            .map_err(io_error)?
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        if bytes.len() > limit {
            return Err(too_large());
        }
        Ok(bytes)
    }

    pub fn assemble(
        &mut self,
        sheets: super::Stylesheets,
        bare: bool,
    ) -> Result<[String; 3], ThemeError> {
        let mut base = String::new();
        let has_base = self.expand(&sheets.base, &mut base, 0)?;
        if bare && !has_base {
            return Err(UserTheme("missing theme.css".into()));
        }
        let base_imports = self.imports;
        let mut dark = String::new();
        let has_dark = self.expand(&sheets.dark, &mut dark, base.len())?;
        self.imports = base_imports;
        let mut light = String::new();
        let has_light = self.expand(&sheets.light, &mut light, base.len())?;
        if !(has_base || has_dark || has_light) {
            return Err(UserTheme("no stylesheet found".into()));
        }
        Ok([base, dark, light])
    }

    fn expand(
        &mut self,
        path: &Path,
        output: &mut String,
        prefix: usize,
    ) -> Result<bool, ThemeError> {
        if self.stack.len() > MAX_IMPORT_DEPTH {
            return Err(UserTheme("import depth exceeds 8".into()));
        }
        let Some((target, text)) = self.read(path, MAX_SINGLE_CSS_BYTES)? else {
            return Ok(false);
        };
        if self.stack.contains(&target) {
            return Err(UserTheme(format!("{}: import cycle", path.display())));
        }
        self.stack.push(target);
        let name = path.display();
        let append = |out: &mut String, fragment: &str| {
            if prefix + out.len() + fragment.len() > MAX_ASSEMBLED_CSS_BYTES {
                return Err(UserTheme(format!(
                    "{name}: assembled CSS exceeds {MAX_ASSEMBLED_CSS_BYTES} bytes"
                )));
            }
            out.push_str(fragment);
            Ok(())
        };
        append(output, &format!("/* @source {name} */\n"))?;
        let mut start = 0;
        let mut scanner = Scanner {
            text: &text,
            pos: 0,
            path,
        };
        while let Some((at, import)) = scanner.next_import()? {
            self.imports += 1;
            if self.imports > MAX_IMPORT_FILES {
                return Err(scanner.error(at, "more than 32 imports"));
            }
            append(output, &text[start..at])?;
            let child = path.parent().unwrap_or(Path::new("")).join(import);
            if !self
                .expand(&child, output, prefix)
                .map_err(|e| scanner.error(at, &e.to_string()))?
            {
                return Err(scanner.error(at, &format!("missing import {import}")));
            }
            start = scanner.pos;
        }
        append(output, &text[start..])?;
        append(output, "\n")?;
        self.stack.pop();
        Ok(true)
    }
}

fn line_number(bytes: &[u8]) -> usize {
    1 + bytes.iter().filter(|&&b| b == b'\n').count()
}

struct Scanner<'a> {
    text: &'a str,
    pos: usize,
    path: &'a Path,
}

impl<'a> Scanner<'a> {
    fn error(&self, pos: usize, reason: &str) -> ThemeError {
        UserTheme(format!(
            "{}:{}: {reason}",
            self.path.display(),
            line_number(&self.text.as_bytes()[..pos])
        ))
    }

    fn trivia(&mut self) -> Result<(), ThemeError> {
        loop {
            let rest = self.text[self.pos..].trim_start_matches(|c: char| c.is_ascii_whitespace());
            self.pos = self.text.len() - rest.len();
            let Some(comment) = rest.strip_prefix("/*") else {
                return Ok(());
            };
            self.pos += comment
                .find("*/")
                .ok_or_else(|| self.error(self.pos, "unterminated comment"))?
                + 4;
        }
    }

    fn quoted(&mut self) -> Result<&'a str, ThemeError> {
        let start = self.pos;
        let bytes = self.text.as_bytes();
        if !matches!(bytes.get(start), Some(b'\'' | b'"')) {
            return Err(self.error(start, "expected quoted relative import"));
        }
        self.pos += 1;
        while let Some(&b) = bytes.get(self.pos) {
            self.pos += 1;
            if b == bytes[start] {
                return Ok(&self.text[start + 1..self.pos - 1]);
            }
            if matches!(b, b'\r' | b'\n' | 12) {
                break;
            }
            if b == b'\\' {
                if bytes.get(self.pos..self.pos + 2) == Some(b"\r\n") {
                    self.pos += 1;
                }
                self.pos += 1;
            }
        }
        Err(self.error(start, "unterminated string"))
    }

    fn check_selector(&self, at: usize, value: &str, attribute: bool) -> Result<(), ThemeError> {
        const PROTECTED: [&str; 7] = [
            "zs-polkit-dialog",
            "zs-lock-auth",
            "zs-lock-input",
            "zs-lock-capsule",
            "zs-lock-status",
            "zs-lock-dot",
            "zs-lock-power",
        ];
        if attribute && value.contains('\\') {
            return Err(self.error(at, "escaped CSS attribute selectors are unsupported"));
        }
        for name in PROTECTED {
            let forbidden = if attribute {
                value
                    .as_bytes()
                    .windows(name.len())
                    .any(|w| w.eq_ignore_ascii_case(name.as_bytes()))
            } else {
                value == name
            };
            if forbidden {
                return Err(self.error(
                    at,
                    &format!("protected auth selector \".{name}\" is not allowed in user themes"),
                ));
            }
        }
        Ok(())
    }

    fn next_import(&mut self) -> Result<Option<(usize, &'a str)>, ThemeError> {
        let mut braces = Vec::new();
        let mut media = false;
        let mut brackets = 0_usize;
        let bytes = self.text.as_bytes();
        loop {
            self.trivia()?;
            let at = self.pos;
            let Some(&b) = bytes.get(at) else { break };
            if matches!(b, b'\'' | b'"') {
                let value = self.quoted()?;
                if brackets > 0 {
                    self.check_selector(at, value, true)?;
                }
                continue;
            }
            self.pos += 1;
            match b {
                b'{' => {
                    braces.push(at);
                    media = false;
                }
                b'}' => {
                    braces.pop().ok_or_else(|| self.error(at, "unexpected }"))?;
                    media = false;
                }
                b'[' => brackets += 1,
                b']' => brackets = brackets.saturating_sub(1),
                b';' => media = false,
                b'\\' => return Err(self.error(at, "escaped CSS identifiers are unsupported")),
                b'@' | b'-' | b'_' | b'a'..=b'z' | b'A'..=b'Z' | 128..=255 => {
                    while bytes.get(self.pos).is_some_and(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_') || !b.is_ascii()
                    }) {
                        self.pos += 1;
                    }
                    let word = &self.text[at..self.pos];
                    if brackets > 0 || at > 0 && bytes[at - 1] == b'.' {
                        self.check_selector(at, word, brackets > 0)?;
                    }
                    self.trivia()?;
                    if word.eq_ignore_ascii_case("@import") {
                        if !braces.is_empty() || media {
                            return Err(self.error(at, "imports must be top-level"));
                        }
                        let path = self.quoted()?;
                        self.trivia()?;
                        if bytes.get(self.pos) != Some(&b';') {
                            return Err(self.error(at, "expected ; after import"));
                        }
                        self.pos += 1;
                        return Ok(Some((at, path)));
                    }
                    if word.eq_ignore_ascii_case("@media") {
                        media = true;
                    }
                    if ["@font-face", "@container", "@property"]
                        .iter()
                        .any(|s| word.eq_ignore_ascii_case(s))
                        || media && word.eq_ignore_ascii_case("prefers-reduced-motion")
                        || bytes.get(self.pos) == Some(&b'(')
                            && ["url", "image-set", "-webkit-image-set"]
                                .iter()
                                .any(|s| word.eq_ignore_ascii_case(s))
                    {
                        return Err(self.error(at, &format!("unsupported CSS: {word}")));
                    }
                }
                _ => {}
            }
        }
        if let Some(at) = braces.pop() {
            return Err(self.error(at, "unclosed {"));
        }
        Ok(None)
    }
}
