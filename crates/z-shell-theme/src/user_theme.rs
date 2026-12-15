//! XDG theme discovery, offline validation and effective palette selection.
mod assets;
pub(crate) use assets::Asset;
mod css;

use crate::{
    ColorScheme, GenerationRequest,
    ThemeError::{self, UserTheme},
    parse_seed,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use z_shell_config::{
    BentoTilePlacement, DesktopWidgetsLayoutMode, LockClockAlign, LockClockFace, LockClockWeight,
    LockWidgetSlot, MotionProfile, QuickSettingsBentoTile, QuickSettingsLayoutMode, ShapeRecipe,
    ThemeDirSource, ThemeSearchDir, ThemeVariant, valid_design_slug, valid_theme_id,
    validate_bento_items, validate_lock_widgets, validate_quick_settings_tiles,
};
use z_shell_protocol::MediaRef;

const MAX_THEMES: usize = 256;
const MAX_MANIFEST_BYTES: usize = 64 * 1024;
const DEFAULT_SEED: &str = "#6750a4";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaletteMode {
    #[default]
    Adaptive,
    Seed,
    Static,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeModeChoice {
    Dark,
    Light,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveUserThemeSnapshot {
    pub id: String,
    pub name: String,
    pub source: ThemeDirSource,
    pub palette_mode: PaletteMode,
    pub mode_coerced: bool,
    pub revision: u64,
    pub css_sha256: String,
    pub css_bytes: usize,
    pub warnings: Vec<String>,
    #[serde(default)]
    pub typography: Option<ThemeTypography>,
    #[serde(default)]
    pub icon_pack: Option<String>,
    #[serde(default)]
    pub motion_profile: Option<MotionProfile>,
    #[serde(default)]
    pub shapes: Option<ThemeShapes>,
    #[serde(default)]
    pub defaults_backdrop_blur: Option<bool>,
    #[serde(default)]
    pub has_preset: bool,
    #[serde(default)]
    pub assets: BTreeMap<String, MediaRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeStylesheetPayload {
    pub id: String,
    pub revision: u64,
    pub css_sha256: String,
    pub css: String,
}

#[derive(Debug, Serialize)]
pub struct ThemeCatalog {
    pub themes: Vec<UserThemeSummary>,
    pub search_dirs: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct UserThemeSummary {
    #[serde(default)]
    pub has_preset: bool,
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub author: Option<String>,
    pub version: Option<String>,
    pub source: ThemeDirSource,
    pub shadows_system: bool,
    pub modes: Vec<ThemeModeChoice>,
    pub palette_mode: PaletteMode,
    pub preview_colors: Vec<String>,
    pub valid: bool,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    #[serde(default = "selector_api")]
    selector_api: u32,
    name: Option<String>,
    description: Option<String>,
    author: Option<String>,
    version: Option<String>,
    license: Option<String>,
    #[serde(default = "both_modes")]
    modes: Vec<ThemeModeChoice>,
    #[serde(default)]
    stylesheets: Stylesheets,
    #[serde(default)]
    palette: Palette,
    #[serde(default)]
    defaults: Defaults,
    typography: Option<ThemeTypography>,
    icons: Option<Icons>,
    motion: Option<Motion>,
    shapes: Option<ThemeShapes>,
    preset: Option<ThemePresetManifest>,
    assets: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ThemeTypography {
    pub sans: Option<String>,
    pub mono: Option<String>,
    pub display: Option<String>,
    pub display_numeric: Option<String>,
    pub dot: Option<String>,
    pub serif: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Icons {
    pack: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Motion {
    profile: Option<MotionProfile>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ThemeShapes {
    pub default: Option<ShapeRecipe>,
    pub avatar: Option<ShapeRecipe>,
}

/// Optional recommendations in `theme.toml` schema_version = 2. Never applied on selection.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ThemePresetManifest {
    pub backdrop_blur: Option<bool>,
    pub desktop_layout: Option<DesktopWidgetsLayoutMode>,
    pub desktop_bento_items: Option<Vec<BentoTilePlacement>>,
    pub quick_settings_layout: Option<QuickSettingsLayoutMode>,
    pub quick_settings_tiles: Option<Vec<QuickSettingsBentoTile>>,
    pub lock_clock_face: Option<LockClockFace>,
    pub lock_clock_align: Option<LockClockAlign>,
    pub lock_clock_weight: Option<LockClockWeight>,
    pub lock_widgets: Option<Vec<LockWidgetSlot>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemePresetPayload {
    pub id: String,
    pub name: String,
    pub preset: ThemePresetManifest,
}

impl Manifest {
    fn validate_design(&self) -> Result<(), ThemeError> {
        if !matches!(self.schema_version, 1 | 2) || self.selector_api != 1 {
            return Err(UserTheme(
                "theme.toml: expected schema_version 1 or 2 and selector_api 1".into(),
            ));
        }
        if self.schema_version == 1
            && (self.typography.is_some()
                || self.icons.is_some()
                || self.motion.is_some()
                || self.shapes.is_some()
                || self.preset.is_some()
                || self.assets.is_some())
        {
            return Err(UserTheme("theme.toml: typography, icons, motion, shapes, preset and assets require schema_version = 2".into()));
        }
        if let Some(t) = &self.typography {
            for font in [
                &t.sans,
                &t.mono,
                &t.display,
                &t.display_numeric,
                &t.dot,
                &t.serif,
            ]
            .into_iter()
            .flatten()
            {
                if font.len() > 128
                    || font.contains(['{', '}', ';'])
                    || font.chars().any(char::is_control)
                    || font
                        .as_bytes()
                        .windows(4)
                        .any(|s| s.eq_ignore_ascii_case(b"url("))
                {
                    return Err(UserTheme("theme.toml: invalid typography family".into()));
                }
            }
        }
        if let Some(Icons { pack: Some(pack) }) = &self.icons
            && !valid_design_slug(pack)
        {
            return Err(UserTheme("theme.toml: invalid icons.pack".into()));
        }
        if let Some(p) = &self.preset {
            let invalid = |e| UserTheme(format!("theme.toml: preset: {e}"));
            if let Some(items) = &p.desktop_bento_items {
                validate_bento_items(items).map_err(invalid)?;
            }
            if let Some(tiles) = &p.quick_settings_tiles {
                validate_quick_settings_tiles(tiles).map_err(invalid)?;
            }
            if let Some(slots) = &p.lock_widgets {
                validate_lock_widgets(slots).map_err(invalid)?;
            }
        }
        Ok(())
    }
}

fn selector_api() -> u32 {
    1
}
fn both_modes() -> Vec<ThemeModeChoice> {
    vec![ThemeModeChoice::Dark, ThemeModeChoice::Light]
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Defaults {
    backdrop_blur: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Stylesheets {
    base: PathBuf,
    dark: PathBuf,
    light: PathBuf,
}
impl Default for Stylesheets {
    fn default() -> Self {
        Self {
            base: "theme.css".into(),
            dark: "dark.css".into(),
            light: "light.css".into(),
        }
    }
}

macro_rules! partial_scheme {
    ($($role:ident),+ $(,)?) => {
        #[derive(Debug, Default, Deserialize)]
        #[serde(deny_unknown_fields)]
        struct PartialColorScheme { $($role: Option<String>,)+ }
        impl PartialColorScheme {
            fn validate(&self) -> Result<(), ThemeError> {
                $(if let Some(hex) = &self.$role { parse_seed(hex)?; })+
                Ok(())
            }
            fn overlay(&self, scheme: &mut ColorScheme) {
                $(if let Some(hex) = &self.$role { scheme.$role.clone_from(hex); })+
            }
        }
    };
}
partial_scheme!(
    primary,
    on_primary,
    primary_container,
    on_primary_container,
    secondary,
    on_secondary,
    secondary_container,
    on_secondary_container,
    tertiary,
    on_tertiary,
    tertiary_container,
    on_tertiary_container,
    error,
    on_error,
    error_container,
    on_error_container,
    surface,
    surface_dim,
    surface_bright,
    surface_container_lowest,
    surface_container_low,
    surface_container,
    surface_container_high,
    surface_container_highest,
    on_surface,
    on_surface_variant,
    inverse_surface,
    inverse_on_surface,
    outline,
    outline_variant,
    scrim
);

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Palette {
    mode: PaletteMode,
    seed_color: Option<String>,
    variant: Option<ThemeVariant>,
    allow_wallpaper_override: bool,
    dark: PartialColorScheme,
    light: PartialColorScheme,
}

impl Palette {
    fn generate(&self, dark: bool, variant: ThemeVariant) -> Result<ColorScheme, ThemeError> {
        let overrides = if dark { &self.dark } else { &self.light };
        let seed = match self.mode {
            PaletteMode::Adaptive => None,
            PaletteMode::Seed => self.seed_color.as_deref(),
            PaletteMode::Static => self.seed_color.as_deref().or(overrides.primary.as_deref()),
        }
        .unwrap_or(DEFAULT_SEED);
        let mut scheme = ColorScheme::generate(parse_seed(seed)?, variant, dark);
        if self.mode == PaletteMode::Static {
            overrides.overlay(&mut scheme);
        }
        Ok(scheme)
    }
}

/// Metadata returned by offline validation. Compiled sheets stay off the wire.
#[derive(Debug, Serialize)]
pub struct ValidatedUserTheme {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub author: Option<String>,
    pub version: Option<String>,
    pub license: Option<String>,
    pub modes: Vec<ThemeModeChoice>,
    pub palette_mode: PaletteMode,
    pub backdrop_blur: Option<bool>,
    pub typography: Option<ThemeTypography>,
    pub icon_pack: Option<String>,
    pub motion_profile: Option<MotionProfile>,
    pub shapes: Option<ThemeShapes>,
    #[serde(skip)]
    pub preset: Option<ThemePresetManifest>,
    #[serde(skip)]
    pub(crate) assets: BTreeMap<String, Asset>,
    #[serde(skip)]
    palette: Palette,
    #[serde(skip)]
    css: [String; 3],
}

impl ValidatedUserTheme {
    pub(super) fn effective_dark(&self, requested: bool) -> bool {
        !self.modes.contains(&ThemeModeChoice::Light)
            || requested && self.modes.contains(&ThemeModeChoice::Dark)
    }

    pub(super) fn scheme(
        &self,
        request: &mut GenerationRequest,
        dark: bool,
        explicit_source: bool,
    ) -> Result<Option<ColorScheme>, ThemeError> {
        let variant = match self.palette_mode {
            PaletteMode::Adaptive => return Ok(None),
            PaletteMode::Seed if self.palette.allow_wallpaper_override && explicit_source => {
                return Ok(None);
            }
            PaletteMode::Seed => self.palette.variant.unwrap_or(request.variant),
            PaletteMode::Static => self.palette.variant.unwrap_or(ThemeVariant::Tonal),
        };
        request.variant = variant;
        request.backend = z_shell_config::ThemeBackend::Builtin;
        Ok(Some(self.palette.generate(dark, variant)?))
    }

    pub(super) fn stylesheet(self, dark: bool, revision: u64) -> ThemeStylesheetPayload {
        let [mut css, dark_css, light_css] = self.css;
        css.push_str(if dark { &dark_css } else { &light_css });
        ThemeStylesheetPayload {
            id: self.id,
            revision,
            css_sha256: format!("{:x}", Sha256::digest(css.as_bytes())),
            css,
        }
    }
}

/// Validates all mode stylesheets, imports and palette overrides without requiring a daemon.
///
/// # Errors
/// Returns a diagnostic for invalid directory IDs, manifests, paths or CSS.
pub fn validate_theme_dir(path: &Path) -> Result<ValidatedUserTheme, ThemeError> {
    let path = path.canonicalize().map_err(|source| ThemeError::Io {
        operation: "resolve theme",
        path: path.to_owned(),
        source,
    })?;
    let id = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default();
    validate(&path, id, &mut BTreeSet::new())
}

fn validate(
    path: &Path,
    id: &str,
    watched: &mut BTreeSet<PathBuf>,
) -> Result<ValidatedUserTheme, ThemeError> {
    if !valid_theme_id(id) {
        return Err(UserTheme(format!("invalid theme ID {id:?}")));
    }
    let mut compiler = css::Compiler::new(path, watched)?;
    let manifest = compiler.read(Path::new("theme.toml"), MAX_MANIFEST_BYTES)?;
    let mut m: Manifest = toml::from_str(
        manifest
            .as_ref()
            .map_or("schema_version = 1", |(_, text)| text),
    )
    .map_err(|e| UserTheme(format!("theme.toml: {e}")))?;
    m.validate_design()?;
    if m.modes.is_empty() {
        return Err(UserTheme("theme.toml: modes cannot be empty".into()));
    }
    m.modes.dedup();
    m.modes.truncate(2);
    if let Some(seed) = &m.palette.seed_color {
        parse_seed(seed)?;
    }
    m.palette.dark.validate()?;
    m.palette.light.validate()?;
    let css = compiler.assemble(m.stylesheets, manifest.is_none())?;
    let assets = assets::validate(&mut compiler, m.assets.unwrap_or_default())?;
    Ok(ValidatedUserTheme {
        id: id.into(),
        name: m.name.unwrap_or_else(|| id.into()),
        description: m.description,
        author: m.author,
        version: m.version,
        license: m.license,
        modes: m.modes,
        palette_mode: m.palette.mode,
        palette: m.palette,
        backdrop_blur: m.defaults.backdrop_blur,
        typography: m.typography,
        icon_pack: m.icons.and_then(|icons| icons.pack),
        motion_profile: m.motion.and_then(|motion| motion.profile),
        shapes: m.shapes,
        preset: m.preset,
        assets,
        css,
    })
}

struct Entry {
    path: PathBuf,
    source: ThemeDirSource,
    shadows_system: bool,
}

fn index(dirs: &[ThemeSearchDir]) -> BTreeMap<String, Entry> {
    let mut entries = BTreeMap::<String, Entry>::new();
    for dir in dirs {
        let Ok(children) = fs::read_dir(&dir.path) else {
            continue;
        };
        let mut candidates = BTreeSet::new();
        for child in children.flatten() {
            let Ok(id) = child.file_name().into_string() else {
                continue;
            };
            if !valid_theme_id(&id) || !child.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            if let Some(entry) = entries.get_mut(&id) {
                entry.shadows_system |= dir.source == ThemeDirSource::System;
            } else {
                candidates.insert(id);
                if candidates.len() + entries.len() > MAX_THEMES {
                    candidates.pop_last();
                }
            }
        }
        for id in candidates {
            let path = dir.path.join(&id);
            entries.insert(
                id,
                Entry {
                    path,
                    source: dir.source,
                    shadows_system: false,
                },
            );
        }
    }
    entries
}

pub(super) fn load(
    dirs: &[ThemeSearchDir],
    id: &str,
    watched: &mut BTreeSet<PathBuf>,
) -> Result<(ThemeDirSource, ValidatedUserTheme), ThemeError> {
    let entry = index(dirs)
        .remove(id)
        .ok_or_else(|| UserTheme(format!("theme {id:?} not found")))?;
    Ok((entry.source, validate(&entry.path, id, watched)?))
}

// Bound catalog strings independently of the file budget: 256 summaries share one bus frame.
pub(super) fn compact(mut text: String) -> String {
    text.retain(|c| !c.is_control() || c == '\n');
    if let Some((end, _)) = text.char_indices().find(|(i, _)| *i >= 320) {
        text.truncate(end);
    }
    text
}

/// Scans roots in precedence order, including diagnostics for broken themes.
pub fn discover_themes(dirs: &[ThemeSearchDir]) -> ThemeCatalog {
    let themes = index(dirs)
        .into_iter()
        .map(|(id, entry)| {
            let mut summary = UserThemeSummary {
                name: id.clone(),
                description: None,
                author: None,
                version: None,
                source: entry.source,
                shadows_system: entry.shadows_system,
                modes: vec![],
                palette_mode: PaletteMode::Adaptive,
                preview_colors: vec![],
                valid: false,
                has_preset: false,
                error: None,
                id,
            };
            match validate(&entry.path, &summary.id, &mut BTreeSet::new()) {
                Ok(theme) => {
                    let scheme = theme
                        .palette
                        .generate(
                            theme.effective_dark(true),
                            theme.palette.variant.unwrap_or(ThemeVariant::Tonal),
                        )
                        .expect("palette colors validated");
                    summary.preview_colors = vec![
                        scheme.primary,
                        scheme.secondary,
                        scheme.tertiary,
                        scheme.surface,
                        scheme.on_surface,
                    ];
                    summary.name = compact(theme.name);
                    summary.description = theme.description.map(compact);
                    summary.author = theme.author.map(compact);
                    summary.version = theme.version.map(compact);
                    summary.modes = theme.modes;
                    summary.palette_mode = theme.palette_mode;
                    summary.valid = true;
                    summary.has_preset = theme.preset.is_some();
                }
                Err(error) => summary.error = Some(compact(error.to_string())),
            }
            summary
        })
        .collect();
    ThemeCatalog {
        themes,
        search_dirs: dirs
            .iter()
            .map(|dir| dir.path.display().to_string())
            .collect(),
    }
}
