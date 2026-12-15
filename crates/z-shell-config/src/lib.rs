//! Strictly separated TOML user settings (`settings.toml`) and durable state (`state.toml`).

pub mod encrypted;
pub mod paths;
pub mod settings;
pub mod state;
pub mod store;

pub use paths::{PathError, ShellPaths, ThemeDirSource, ThemeSearchDir, xdg_theme_search_dirs};
pub use settings::{
    BarBuiltin, BarLayoutItem, BarLayoutPlugin, BarLayoutSettings, BarPluginInstance,
    BarPluginSlot, BarPluginsSettings, BarPosition, BarSettings, BarStyle, BarTraySettings,
    BentoTileContent, BentoTilePlacement, BentoTilePolarity, BentoTileShape, CandidateLayout,
    ClipboardSettings, ClipboardShutdownPolicy, DEFAULT_CLIPBOARD_MAX_AGE_MINUTES,
    DEFAULT_HISTORY_MAX_ENTRIES, DesktopWidgetId, DesktopWidgetMaterial, DesktopWidgetsLayoutMode,
    DesktopWidgetsSettings, EdgeOverrides, GeneralSettings, HistoryPersistenceSettings,
    IdleRuleAction, IdleRuleSettings, IdleSettings, ImeMode, ImeSettings, LockClockAlign,
    LockClockFace, LockClockWeight, LockScreenSettings, LockWidgetSlot, LogLevel,
    MAX_CLIPBOARD_EXCLUDED_APP_LEN, MAX_CLIPBOARD_EXCLUDED_APPS, MAX_CLIPBOARD_MAX_AGE_MINUTES,
    MAX_HISTORY_ENTRIES_LIMIT, MotionProfile, MotionScheme, NotificationFullscreenPolicy,
    NotificationPosition, NotificationSettings, PluginSourceKind, PluginSourceSettings,
    PluginsSettings, PolkitSettings, PublicSettingsSummary, QuickSettingsBentoTile,
    QuickSettingsConfig, QuickSettingsLayoutMode, QuickSettingsTileId, ShapeRecipe, SpacerWidth,
    ThemeBackend, ThemeMode, ThemeSettings, ThemeVariant, TrayDefaultAction, TrayItemRule,
    UserSettings, WallpaperFit, WallpaperSettings, WidgetOutputLayout, WidgetPlacement, WidgetSide,
    WorkspaceDirection, WorkspaceStyle, default_clipboard_excluded_apps, valid_design_slug,
    valid_theme_id, validate_bento_items, validate_lock_widgets, validate_quick_settings_tiles,
};
pub use state::{
    KeepAwakeLease, KeepAwakePreset, PublicStateSummary, RuntimeState, read_kernel_boot_id,
};
pub use store::{ConfigError, ConfigStore};
