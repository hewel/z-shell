use super::css::Compiler;
use crate::ThemeError::{self, UserTheme};
use image::{ImageFormat, ImageReader};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::Cursor;
use std::path::{Component, PathBuf};
use std::sync::Arc;
use z_shell_config::valid_design_slug;
use z_shell_protocol::MediaRef;

// Leave one byte for the binary image frame kind.
const MAX_BYTES: usize = 8 * 1024 * 1024 - 1;

#[derive(Debug, Clone)]
pub(crate) struct Asset {
    root: Arc<File>,
    path: PathBuf,
    pub token: String,
    mime: &'static str,
    byte_len: u64,
}

impl Asset {
    pub fn media_ref(&self) -> MediaRef {
        MediaRef::BlobHandle {
            token: self.token.clone(),
            mime: self.mime.into(),
            byte_len: self.byte_len,
        }
    }

    // Never interpret a client token as a path or serve new bytes under an old token.
    pub fn fetch(self) -> Option<(Vec<u8>, &'static str)> {
        let bytes = Compiler::read_bytes(&self.root, &self.path, MAX_BYTES).ok()?;
        (format!("{:x}", Sha256::digest(&bytes)) == self.token).then_some((bytes, self.mime))
    }
}

pub(super) fn validate(
    compiler: &mut Compiler<'_>,
    paths: BTreeMap<String, String>,
) -> Result<BTreeMap<String, Asset>, ThemeError> {
    let mut assets = BTreeMap::new();
    if paths.is_empty() {
        return Ok(assets);
    }
    if paths.len() > 32 {
        return Err(UserTheme(
            "theme.toml: at most 32 assets are allowed".into(),
        ));
    }
    let root = Arc::new(compiler.asset_root()?);
    for (id, name) in paths {
        let path = PathBuf::from(&name);
        if !valid_design_slug(&id)
            || name.is_empty()
            || name.contains([':', '\\'])
            || name.chars().any(char::is_control)
            || path
                .components()
                .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return Err(UserTheme(format!(
                "theme.toml: invalid asset ID or path for {id:?}"
            )));
        }
        let bytes = Compiler::read_bytes(&root, &path, MAX_BYTES)?;
        compiler.watch_asset(&path);
        let invalid = || {
            UserTheme(format!(
                "{name}: expected PNG, JPEG or WebP up to 4096×4096"
            ))
        };
        let format = image::guess_format(&bytes).map_err(|_| invalid())?;
        if !matches!(
            format,
            ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
        ) {
            return Err(invalid());
        }
        let (w, h) = ImageReader::with_format(Cursor::new(&bytes), format)
            .into_dimensions()
            .map_err(|_| invalid())?;
        if !(1..=4096).contains(&w) || !(1..=4096).contains(&h) {
            return Err(invalid());
        }
        assets.insert(
            id,
            Asset {
                root: root.clone(),
                path,
                token: format!("{:x}", Sha256::digest(&bytes)),
                mime: format.to_mime_type(),
                byte_len: bytes.len() as u64,
            },
        );
    }
    Ok(assets)
}
