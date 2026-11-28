//! Recoverable durable state stored in `$XDG_STATE_HOME/z-shell/state.toml`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

/// Durable Keep awake duration preset stored in `state.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum KeepAwakePreset {
    /// Automatically expire Keep awake after `seconds` (`1..=86400`).
    Timed {
        /// Duration in seconds.
        seconds: u32,
    },
    /// Keep awake indefinitely until manually disabled or daemon exit.
    Indefinite,
}

impl KeepAwakePreset {
    /// Converts this preset into the optional seconds representation (`None` = indefinite).
    #[must_use]
    pub const fn duration_seconds(self) -> Option<u32> {
        match self {
            Self::Timed { seconds } => Some(seconds),
            Self::Indefinite => None,
        }
    }

    /// Constructs a [`KeepAwakePreset`] from optional duration seconds (`None` = indefinite).
    #[must_use]
    pub const fn from_duration_seconds(duration_seconds: Option<u32>) -> Self {
        match duration_seconds {
            Some(seconds) => Self::Timed { seconds },
            None => Self::Indefinite,
        }
    }
}

/// Boot-scoped active timed Keep awake lease stored in `state.toml` (`ADR-0009`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeepAwakeLease {
    /// Kernel boot identifier (`/proc/sys/kernel/random/boot_id`) when the lease was armed.
    pub boot_id: String,
    /// Unix epoch timestamp in milliseconds when the timed lease expires.
    pub expires_at_ms: u64,
}

/// Reads the current Linux kernel `boot_id` from `/proc/sys/kernel/random/boot_id`.
#[must_use]
pub fn read_kernel_boot_id() -> Option<String> {
    let raw = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Public non-secret summary published on the `state` topic (omits arbitrary owner tables).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicStateSummary {
    /// Desktop IDs of applications pinned in the dock.
    pub pinned_apps: Vec<String>,
    /// Path to the most recently applied global wallpaper image.
    pub last_wallpaper: Option<PathBuf>,
    /// Optional per-output wallpaper overrides keyed by stable connector/monitor name.
    pub output_wallpapers: BTreeMap<String, PathBuf>,
    /// Whether Do Not Disturb mode is currently active.
    pub dnd_enabled: bool,
    /// Persisted Keep awake duration preset, if customized.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_awake_preset: Option<KeepAwakePreset>,
    /// Active boot-scoped timed Keep awake lease, if armed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_awake_lease: Option<KeepAwakeLease>,
    /// Sorted list of persisted owner-scoped table keys.
    pub table_keys: Vec<String>,
}

/// Root schema for `$XDG_STATE_HOME/z-shell/state.toml`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct RuntimeState {
    /// Desktop IDs of applications pinned in the dock.
    pub pinned_apps: Vec<String>,
    /// Path to the most recently applied global wallpaper image.
    pub last_wallpaper: Option<PathBuf>,
    /// Optional per-output wallpaper overrides keyed by stable connector/monitor name.
    pub output_wallpapers: BTreeMap<String, PathBuf>,
    /// Whether Do Not Disturb mode is currently active.
    pub dnd_enabled: bool,
    /// Persisted Keep awake duration preset (`30m` / `1h` / `2h` / `Forever`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_awake_preset: Option<KeepAwakePreset>,
    /// Active boot-scoped timed Keep awake lease (`ADR-0009`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_awake_lease: Option<KeepAwakeLease>,
    /// Owner-scoped state tables (for example, `wallpaper_panel` or plugin state keys).
    pub tables: BTreeMap<String, toml::Value>,
}

impl RuntimeState {
    /// Projects a compact public view without broadcasting all owner-scoped table contents.
    #[must_use]
    pub fn public_summary(&self) -> PublicStateSummary {
        PublicStateSummary {
            pinned_apps: self.pinned_apps.clone(),
            last_wallpaper: self.last_wallpaper.clone(),
            output_wallpapers: self.output_wallpapers.clone(),
            dnd_enabled: self.dnd_enabled,
            keep_awake_preset: self.keep_awake_preset,
            keep_awake_lease: self.keep_awake_lease.clone(),
            table_keys: self.tables.keys().cloned().collect(),
        }
    }
}
