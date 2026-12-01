//! Strictly separated TOML user settings (`settings.toml`) and durable state (`state.toml`).

pub mod encrypted;
pub mod paths;
pub mod settings;
pub mod state;
pub mod store;

pub use paths::{PathError, ShellPaths};
pub use settings::{
    BarPluginInstance, BarPluginSlot, BarPluginsSettings, BarPosition, BarSettings, BarStyle,
    BarTraySettings, CandidateLayout, DEFAULT_HISTORY_MAX_ENTRIES, EdgeOverrides, GeneralSettings,
    HistoryPersistenceSettings, IdleRuleAction, IdleRuleSettings, IdleSettings, ImeMode,
    ImeSettings, LogLevel, MAX_HISTORY_ENTRIES_LIMIT, MotionScheme, NotificationFullscreenPolicy,
    NotificationPosition, NotificationSettings, PluginSourceKind, PluginSourceSettings,
    PluginsSettings, PolkitSettings, PublicSettingsSummary, ThemeBackend, ThemeMode, ThemeSettings,
    ThemeVariant, TrayDefaultAction, TrayItemRule, UserSettings, WallpaperFit, WallpaperSettings,
};
pub use state::{
    KeepAwakeLease, KeepAwakePreset, PublicStateSummary, RuntimeState, read_kernel_boot_id,
};
pub use store::{ConfigError, ConfigStore};
