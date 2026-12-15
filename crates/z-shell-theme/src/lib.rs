//! Pure-Rust Material 3 HCT palettes, optional Matugen, and reversible GTK linking.

mod engine;
mod error;
mod gtk;
mod hct;
mod palette;
mod service;
mod user_theme;
mod wallpaper;

pub use engine::{GenerationOutcome, GenerationRequest, ThemeEngine, ThemeSnapshot, ThemeSource};

pub use error::ThemeError;
pub use gtk::{GtkLinkStatus, GtkLinker};
pub use hct::{Hct, Rgb};
pub use palette::{ColorScheme, TonalPalette, TonalScale, is_dark_at, parse_seed};
pub use user_theme::{
    ActiveUserThemeSnapshot, PaletteMode, ThemeCatalog, ThemeModeChoice, ThemePresetManifest,
    ThemePresetPayload, ThemeShapes, ThemeStylesheetPayload, ThemeTypography, UserThemeSummary,
    ValidatedUserTheme, discover_themes, validate_theme_dir,
};
pub use wallpaper::{dominant_color, dominant_color_from_path};
