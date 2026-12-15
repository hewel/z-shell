//! Declarative user settings stored in `$XDG_CONFIG_HOME/z-shell/settings.toml`.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use z_shell_protocol::{PluginEntryId, PluginId};

/// Default outer spacing in logical pixels between screen edges and shell islands.
pub const DEFAULT_GAPS_PX: u16 = 14;

/// Maximum configurable outer gap in logical pixels.
pub const MAX_GAPS_PX: u16 = 64;

/// Maximum configurable per-edge spacing override in logical pixels.
pub const MAX_EDGE_OVERRIDE_PX: u16 = 512;

/// Default pre-action fade warning duration in seconds before idle rules execute.
pub const DEFAULT_PRE_ACTION_FADE_SECONDS: u32 = 2;

/// Maximum number of declarative idle rules allowed in `settings.toml`.
pub const MAX_IDLE_RULES: usize = 64;

/// Maximum idle rule timeout in seconds (24 hours).
pub const MAX_IDLE_TIMEOUT_SECONDS: u32 = 86_400;

/// Maximum pre-action fade duration in seconds.
pub const MAX_PRE_ACTION_FADE_SECONDS: u32 = 60;

/// Maximum number of per-application system tray rules allowed in `[bar.tray]`.
pub const MAX_BAR_TRAY_RULES: usize = 256;

/// Default maximum retained entries for `[clipboard]` and `[notifications]`.
pub const DEFAULT_HISTORY_MAX_ENTRIES: usize = 100;

/// Maximum configurable `max_entries` for `[clipboard]` and `[notifications]`.
pub const MAX_HISTORY_ENTRIES_LIMIT: usize = 500;

/// Default clipboard retention age; zero disables age-based expiration.
pub const DEFAULT_CLIPBOARD_MAX_AGE_MINUTES: u32 = 0;
/// Maximum clipboard retention age in minutes (30 days).
pub const MAX_CLIPBOARD_MAX_AGE_MINUTES: u32 = 43_200;
/// Maximum number of application IDs excluded from clipboard history.
pub const MAX_CLIPBOARD_EXCLUDED_APPS: usize = 64;
/// Maximum byte length of an excluded clipboard application ID.
pub const MAX_CLIPBOARD_EXCLUDED_APP_LEN: usize = 128;

pub(crate) const DEFAULT_CLIPBOARD_EXCLUDED_APPS: [&str; 6] = [
    "org.keepassxc.KeePassXC",
    "KeePassXC",
    "Bitwarden",
    "1Password",
    "org.gnome.World.Secrets",
    "gcr-prompter",
];

/// Returns the default application IDs excluded from clipboard history.
#[must_use]
pub fn default_clipboard_excluded_apps() -> Vec<String> {
    DEFAULT_CLIPBOARD_EXCLUDED_APPS
        .into_iter()
        .map(str::to_owned)
        .collect()
}

/// Log verbosity for the shell daemon.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum LogLevel {
    /// Only errors.
    Error,
    /// Warnings and errors.
    Warn,
    /// Standard operational logs.
    #[default]
    Info,
    /// Detailed debug logs.
    Debug,
    /// Verbose trace logs.
    Trace,
}

/// Output edge occupied by the shell bar.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum BarPosition {
    /// Horizontal bar along the top edge.
    #[default]
    Top,
    /// Vertical bar along the left edge.
    Left,
    /// Vertical bar along the right edge.
    Right,
}

/// Visual chrome mode for the shell bar (`DESIGN.md` Floating Islands vs Docked Flush Bar).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum BarStyle {
    /// Separate floating pill islands with outer screen margins (`46px` top / `54px` vertical strut).
    Floating,
    /// Full-bleed edge-to-edge flush strip with an inner hairline (`38px` top / `44px` vertical strut).
    #[default]
    Docked,
}

/// How the top bar represents the workspaces on each display.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum WorkspaceStyle {
    /// Show one button per workspace.
    #[default]
    List,
    /// Show the active workspace beside a position indicator.
    Rail,
    /// Show the active workspace on a stack of cards.
    Stack,
}

const fn is_workspace_list(style: &WorkspaceStyle) -> bool {
    matches!(style, WorkspaceStyle::List)
}

/// Axis of workspace changes in the top bar's rail and stack.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum WorkspaceDirection {
    /// Later workspaces appear below the active one.
    #[default]
    Vertical,
    /// Later workspaces appear to the right of the active one.
    Horizontal,
}

const fn is_workspace_vertical(direction: &WorkspaceDirection) -> bool {
    matches!(direction, WorkspaceDirection::Vertical)
}

/// Light/dark scheduling mode for dynamic palettes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ThemeMode {
    /// Dark color scheme.
    #[default]
    Dark,
    /// Light color scheme.
    Light,
    /// Automatic light/dark switching based on local time.
    Auto,
}

/// Material 3 scheme variant.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ThemeVariant {
    /// Balanced Material 3 tonal spot scheme.
    #[default]
    Tonal,
    /// High-chroma vibrant accents.
    Vibrant,
    /// Expressive hue-shifted palette.
    Expressive,
    /// Closer adherence to source seed chroma.
    Fidelity,
    /// Low-chroma neutral surfaces.
    Neutral,
    /// Monochrome grayscale palette.
    Mono,
}

/// Palette generation backend.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ThemeBackend {
    /// Deterministic pure-Rust Material 3 HCT generator.
    #[default]
    Builtin,
    /// Optional external `matugen` CLI backend.
    Matugen,
}

/// Material Design 3 motion physics scheme (`[theme].motion_scheme`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum MotionScheme {
    /// Crisp high-damping springs for everyday desktop productivity.
    #[default]
    Standard,
    /// Livelier Material 3 Expressive spatial springs.
    Expressive,
    /// Accessibility reduced motion: zero spatial displacement, fast opacity fades (`WCAG 2.2 SC 2.3.3`).
    Reduced,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum MotionProfile {
    #[default]
    Expressive,
    Mechanical,
    Glass,
    Retro,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ShapeRecipe {
    #[default]
    Expressive,
    Circle,
    Pill,
    Squircle,
    Sharp,
}

/// General daemon-wide switches.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct GeneralSettings {
    /// Disables all outbound HTTP traffic (album art downloads, optional plugin feeds).
    pub offline_mode: bool,
    /// Daemon log verbosity.
    pub log_level: LogLevel,
}

/// Optional per-edge clearance overrides matching compositor struts or gaps (`0..=512` px).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct EdgeOverrides {
    /// Override for top edge clearance in logical pixels.
    pub top: Option<u16>,
    /// Override for right edge clearance in logical pixels.
    pub right: Option<u16>,
    /// Override for bottom edge clearance in logical pixels.
    pub bottom: Option<u16>,
    /// Override for left edge clearance in logical pixels.
    pub left: Option<u16>,
}

/// Explicit bar widget instance placement and optional per-instance setting overrides.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BarPluginInstance {
    /// Canonical `author/plugin:entry` identifier.
    pub entry: PluginEntryId,
    /// Unique instance slug within `(entry, output)`.
    pub instance: String,
    /// Optional Wayland output connector name (for example, `"DP-1"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    /// Optional per-instance setting overrides (redacted from public settings topics).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub settings: BTreeMap<String, toml::Value>,
}

/// One slot in `[bar.plugins]` (`left`, `center`, `right`, or `hidden`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BarPluginSlot {
    /// Shorthand `author/plugin:entry` mapping to implicit instance `"default"`.
    Entry(PluginEntryId),
    /// Explicit multi-instance and/or output-scoped placement.
    Instance(BarPluginInstance),
}

impl BarPluginSlot {
    fn redacted_for_public(&self) -> Self {
        match self {
            Self::Entry(entry) => Self::Entry(entry.clone()),
            Self::Instance(instance) => Self::Instance(BarPluginInstance {
                entry: instance.entry.clone(),
                instance: instance.instance.clone(),
                output: instance.output.clone(),
                settings: BTreeMap::new(),
            }),
        }
    }
}

/// Declarative bar plugin zone layout (`[bar.plugins]`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BarPluginsSettings {
    /// Left bar zone entries/instances.
    pub left: Vec<BarPluginSlot>,
    /// Center bar zone entries/instances.
    pub center: Vec<BarPluginSlot>,
    /// Right bar zone entries/instances.
    pub right: Vec<BarPluginSlot>,
    /// Explicitly hidden bar widget entries/instances.
    pub hidden: Vec<BarPluginSlot>,
}

impl BarPluginsSettings {
    fn redacted_for_public(&self) -> Self {
        Self {
            left: self
                .left
                .iter()
                .map(BarPluginSlot::redacted_for_public)
                .collect(),
            center: self
                .center
                .iter()
                .map(BarPluginSlot::redacted_for_public)
                .collect(),
            right: self
                .right
                .iter()
                .map(BarPluginSlot::redacted_for_public)
                .collect(),
            hidden: self
                .hidden
                .iter()
                .map(BarPluginSlot::redacted_for_public)
                .collect(),
        }
    }
}

/// A uniquely placeable built-in bar item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BarBuiltin {
    Launcher,
    Workspaces,
    ActiveWindow,
    Clock,
    Media,
    Sysmon,
    Tray,
    System,
    KeepAwake,
    Ime,
    Privacy,
    Clipboard,
}

/// Fixed blank space along the bar's main axis, in logical pixels.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u8", into = "u8")]
pub enum SpacerWidth {
    Px12,
    #[default]
    Px24,
    Px48,
}

impl TryFrom<u8> for SpacerWidth {
    type Error = &'static str;

    fn try_from(width: u8) -> Result<Self, Self::Error> {
        match width {
            12 => Ok(Self::Px12),
            24 => Ok(Self::Px24),
            48 => Ok(Self::Px48),
            _ => Err("spacer width must be 12, 24, or 48"),
        }
    }
}

impl From<SpacerWidth> for u8 {
    fn from(width: SpacerWidth) -> Self {
        match width {
            SpacerWidth::Px12 => 12,
            SpacerWidth::Px24 => 24,
            SpacerWidth::Px48 => 48,
        }
    }
}

/// Reference to an entry instance; its settings and membership belong to `[bar.plugins]`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BarLayoutPlugin {
    #[serde(rename = "plugin")]
    pub entry: PluginEntryId,
    pub instance: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum BarSpacerWire {
    BlankSpacer {
        #[serde(default)]
        width: SpacerWidth,
    },
}

/// One item in a visual bar zone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BarLayoutItem {
    Builtin(BarBuiltin),
    BlankSpacer(SpacerWidth),
    FlexSpacer,
    Separator,
    Plugin(BarLayoutPlugin),
}

impl Serialize for BarLayoutItem {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Builtin(builtin) => builtin.serialize(serializer),
            Self::BlankSpacer(width) => {
                BarSpacerWire::BlankSpacer { width: *width }.serialize(serializer)
            }
            Self::FlexSpacer => serializer.serialize_str("flex_spacer"),
            Self::Separator => serializer.serialize_str("separator"),
            Self::Plugin(plugin) => plugin.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for BarLayoutItem {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Wire {
            Builtin(BarBuiltin),
            Text(String),
            Spacer(BarSpacerWire),
            Plugin(BarLayoutPlugin),
        }
        match Wire::deserialize(deserializer)? {
            Wire::Builtin(builtin) => Ok(Self::Builtin(builtin)),
            Wire::Spacer(BarSpacerWire::BlankSpacer { width }) => Ok(Self::BlankSpacer(width)),
            Wire::Plugin(plugin) => Ok(Self::Plugin(plugin)),
            Wire::Text(text) => match text.as_str() {
                "blank_spacer" => Ok(Self::BlankSpacer(SpacerWidth::default())),
                "flex_spacer" => Ok(Self::FlexSpacer),
                "separator" => Ok(Self::Separator),
                _ => {
                    let entry = text
                        .strip_prefix("plugin:")
                        .ok_or_else(|| serde::de::Error::custom("unknown bar layout item"))?
                        .parse()
                        .map_err(serde::de::Error::custom)?;
                    Ok(Self::Plugin(BarLayoutPlugin {
                        entry,
                        instance: "default".into(),
                        output: None,
                    }))
                }
            },
        }
    }
}

/// Explicit bar zones. Empty zones are meaningful, and all three must be specified.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BarLayoutSettings {
    pub left: Vec<BarLayoutItem>,
    pub center: Vec<BarLayoutItem>,
    pub right: Vec<BarLayoutItem>,
}

/// Material applied to the desktop widget cards.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopWidgetMaterial {
    #[default]
    Tonal,
    Frosted,
    Minimal,
}

/// Built-in desktop widget identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopWidgetId {
    ClockWeather,
    NowPlaying,
    SystemTelemetry,
    AiQuota,
    KeepAwake,
    CalendarAgenda,
    QuickTasks,
}

impl DesktopWidgetId {
    /// Number of occupied columns in the two-column cluster.
    #[must_use]
    pub const fn column_span(self) -> u8 {
        match self {
            Self::AiQuota | Self::KeepAwake => 1,
            _ => 2,
        }
    }
}

/// Desktop widget cluster measured from the output's left or right edge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WidgetSide {
    Left,
    Right,
}

/// One widget's top-left cell within its two-column cluster.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WidgetPlacement {
    pub id: DesktopWidgetId,
    pub side: WidgetSide,
    pub row: u8,
    pub col: u8,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum DesktopWidgetsLayoutMode {
    #[default]
    Classic,
    Bento,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum BentoTileShape {
    #[default]
    Rounded,
    Circle,
    Pill,
    Squircle,
    Cutout,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum BentoTilePolarity {
    #[default]
    Auto,
    Paper,
    Ink,
    Signal,
    Glass,
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum BentoTileContent {
    Clock,
    Weather,
    ClockWeather,
    NowPlaying,
    SystemTelemetry,
    AiQuota,
    KeepAwake,
    CalendarAgenda,
    QuickTasks,
    Battery,
    Photo,
    Sticker,
}

/// One independently addressable tile in a 12×12 desktop grid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BentoTilePlacement {
    pub instance_id: String,
    pub content: BentoTileContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub face: Option<String>,
    pub x: u8,
    pub y: u8,
    pub w: u8,
    pub h: u8,
    #[serde(default)]
    pub shape: BentoTileShape,
    #[serde(default)]
    pub polarity: BentoTilePolarity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum QuickSettingsLayoutMode {
    #[default]
    Classic,
    Bento,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum QuickSettingsTileId {
    Wifi,
    Bluetooth,
    KeepAwake,
    PowerProfile,
    Wallpaper,
    Clipboard,
    Dnd,
    NightLight,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuickSettingsBentoTile {
    pub id: QuickSettingsTileId,
    pub x: u8,
    pub y: u8,
    pub w: u8,
    pub h: u8,
    #[serde(default)]
    pub shape: BentoTileShape,
    #[serde(default)]
    pub polarity: BentoTilePolarity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub face: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct QuickSettingsConfig {
    pub layout: QuickSettingsLayoutMode,
    /// Empty selects the active design system's layout.
    pub tiles: Vec<QuickSettingsBentoTile>,
}

impl QuickSettingsConfig {
    fn is_default(&self) -> bool {
        self.layout == QuickSettingsLayoutMode::Classic && self.tiles.is_empty()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum LockClockFace {
    #[default]
    Minimal,
    Modular,
    Serif,
    Dot,
    Analog,
    Stacked,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum LockClockAlign {
    #[default]
    Center,
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum LockClockWeight {
    #[default]
    Regular,
    Medium,
    Bold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum LockWidgetSlot {
    Date,
    Battery,
    Media,
    Weather,
}

/// Lock customization is limited to trusted, built-in faces and slots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LockScreenSettings {
    pub clock_face: LockClockFace,
    pub clock_align: LockClockAlign,
    pub clock_weight: LockClockWeight,
    pub widgets: Vec<LockWidgetSlot>,
}

impl LockScreenSettings {
    const WIDGETS: [LockWidgetSlot; 3] = [
        LockWidgetSlot::Date,
        LockWidgetSlot::Battery,
        LockWidgetSlot::Media,
    ];

    fn is_default(&self) -> bool {
        self.clock_face == LockClockFace::Minimal
            && self.clock_align == LockClockAlign::Center
            && self.clock_weight == LockClockWeight::Regular
            && self.widgets == Self::WIDGETS
    }
}

impl Default for LockScreenSettings {
    fn default() -> Self {
        Self {
            clock_face: LockClockFace::default(),
            clock_align: LockClockAlign::default(),
            clock_weight: LockClockWeight::default(),
            widgets: Self::WIDGETS.to_vec(),
        }
    }
}

/// Connector override; an empty list intentionally suppresses the inherited template.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "OutputLayoutWire")]
pub struct WidgetOutputLayout {
    pub items: Vec<WidgetPlacement>,
    /// Absent inherits the global grid; an explicit empty grid suppresses it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bento_items: Option<Vec<BentoTilePlacement>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OutputLayoutWire {
    items: Option<Vec<WidgetPlacement>>,
    bento_items: Option<Vec<BentoTilePlacement>>,
}

impl TryFrom<OutputLayoutWire> for WidgetOutputLayout {
    type Error = &'static str;

    fn try_from(layout: OutputLayoutWire) -> Result<Self, Self::Error> {
        if layout.items.is_none() && layout.bento_items.is_none() {
            return Err("output override requires items or bento_items");
        }
        Ok(Self {
            items: layout.items.unwrap_or_default(),
            bento_items: layout.bento_items,
        })
    }
}

/// Desktop widget template and per-connector overrides.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DesktopWidgetsSettings {
    pub enabled: bool,
    pub material: DesktopWidgetMaterial,
    pub items: Vec<WidgetPlacement>,
    pub outputs: BTreeMap<String, WidgetOutputLayout>,
    #[serde(default)]
    pub layout_mode: DesktopWidgetsLayoutMode,
    #[serde(default)]
    pub bento_items: Vec<BentoTilePlacement>,
}

const DEFAULT_WIDGET_PLACEMENTS: [WidgetPlacement; 7] = {
    use DesktopWidgetId::*;
    use WidgetSide::*;
    [
        WidgetPlacement {
            id: ClockWeather,
            side: Left,
            row: 0,
            col: 0,
        },
        WidgetPlacement {
            id: NowPlaying,
            side: Left,
            row: 1,
            col: 0,
        },
        WidgetPlacement {
            id: AiQuota,
            side: Left,
            row: 2,
            col: 0,
        },
        WidgetPlacement {
            id: KeepAwake,
            side: Left,
            row: 2,
            col: 1,
        },
        WidgetPlacement {
            id: SystemTelemetry,
            side: Right,
            row: 0,
            col: 0,
        },
        WidgetPlacement {
            id: CalendarAgenda,
            side: Right,
            row: 1,
            col: 0,
        },
        WidgetPlacement {
            id: QuickTasks,
            side: Right,
            row: 2,
            col: 0,
        },
    ]
};

impl Default for DesktopWidgetsSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            material: DesktopWidgetMaterial::Tonal,
            items: DEFAULT_WIDGET_PLACEMENTS.to_vec(),
            layout_mode: DesktopWidgetsLayoutMode::Classic,
            bento_items: Vec::new(),
            outputs: BTreeMap::new(),
        }
    }
}

impl DesktopWidgetsSettings {
    fn is_default(&self) -> bool {
        !self.enabled
            && self.material == DesktopWidgetMaterial::Tonal
            && self.items == DEFAULT_WIDGET_PLACEMENTS
            && self.layout_mode == DesktopWidgetsLayoutMode::Classic
            && self.bento_items.is_empty()
            && self.outputs.is_empty()
    }
}

/// Default visibility applied to newly appearing system tray items without an explicit rule.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum TrayDefaultAction {
    /// Display new tray items directly in the bar.
    #[default]
    Show,
    /// Collapse new tray items into the bar overflow popover (`09E`).
    Collapse,
}

/// Per-application visibility rule in `[bar.tray.rules]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum TrayItemRule {
    /// Display the item directly in the bar.
    Show,
    /// Collapse the item into the bar overflow popover (`09E`).
    Collapse,
    /// Hide the item from both the bar and the overflow popover.
    Hide,
}

/// Declarative system tray visibility and overflow preferences (`[bar.tray]`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BarTraySettings {
    /// Default action applied to tray items without an explicit entry in `rules`.
    pub default_action: TrayDefaultAction,
    /// Per-application rules keyed by stable non-transient identifier (SNI `app_id`, etc.).
    pub rules: BTreeMap<String, TrayItemRule>,
}

impl BarTraySettings {
    /// Returns true when both `default_action` and `rules` match the default configuration.
    ///
    /// Used with `#[serde(skip_serializing_if)]` so untouched configs remain rollback-compatible
    /// with older daemons that use `deny_unknown_fields` on `BarSettings`.
    #[must_use]
    pub fn is_default(&self) -> bool {
        self.default_action == TrayDefaultAction::Show && self.rules.is_empty()
    }
}

/// Bar, dock, launcher, and clock preferences.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BarSettings {
    /// Screen edge where the bar is anchored.
    pub position: BarPosition,
    /// Floating islands or flush docked strip.
    pub style: BarStyle,
    /// Shared gap spacing in logical pixels (`0..=64`).
    pub gaps: u16,
    /// Optional per-edge spacing overrides.
    pub edge_overrides: EdgeOverrides,
    /// Enables launcher entry points and commands.
    pub launcher_enabled: bool,
    /// Enables the auto-hiding bottom dock.
    pub dock_enabled: bool,
    /// Uses 24-hour clock format when true.
    pub clock_24h: bool,
    /// Displays seconds in the bar clock when true.
    pub clock_seconds: bool,
    /// Displays workspace numbers instead of custom workspace names in the bar pill when true.
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub workspace_numbers: bool,
    /// Top bar presentation; side bars always show a vertical list.
    #[serde(skip_serializing_if = "is_workspace_list")]
    pub workspace_style: WorkspaceStyle,
    /// Display direction of the rail and stack, independent of the bar edge.
    #[serde(skip_serializing_if = "is_workspace_vertical")]
    pub workspace_direction: WorkspaceDirection,
    /// Declarative left/center/right/hidden plugin widget placement (`[bar.plugins]`).
    pub plugins: BarPluginsSettings,
    /// Explicit positions among built-ins and spacers, or the legacy layout when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<BarLayoutSettings>,
    /// Declarative system tray visibility and overflow rules (`[bar.tray]`).
    #[serde(default, skip_serializing_if = "BarTraySettings::is_default")]
    pub tray: BarTraySettings,
}

impl BarSettings {
    fn redacted_for_public(&self) -> Self {
        Self {
            position: self.position,
            style: self.style,
            gaps: self.gaps,
            edge_overrides: self.edge_overrides.clone(),
            launcher_enabled: self.launcher_enabled,
            dock_enabled: self.dock_enabled,
            clock_24h: self.clock_24h,
            clock_seconds: self.clock_seconds,
            workspace_numbers: self.workspace_numbers,
            workspace_style: self.workspace_style,
            workspace_direction: self.workspace_direction,
            plugins: self.plugins.redacted_for_public(),
            layout: self.layout.clone(),
            tray: self.tray.clone(),
        }
    }
}

impl Default for BarSettings {
    fn default() -> Self {
        Self {
            position: BarPosition::Top,
            style: BarStyle::Docked,
            gaps: DEFAULT_GAPS_PX,
            edge_overrides: EdgeOverrides::default(),
            launcher_enabled: true,
            dock_enabled: true,
            clock_24h: true,
            clock_seconds: false,
            workspace_numbers: true,
            workspace_style: WorkspaceStyle::default(),
            workspace_direction: WorkspaceDirection::default(),
            plugins: BarPluginsSettings::default(),
            layout: None,
            tray: BarTraySettings::default(),
        }
    }
}

/// Theme IDs are single ASCII slugs; built-in selections have no directory.
pub fn valid_theme_id(id: &str) -> bool {
    let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (1..=64).contains(&id.len())
        && !matches!(id, "default" | "builtin")
        && alnum(id.as_bytes()[0])
        && alnum(id.as_bytes()[id.len() - 1])
        && id.bytes().all(|b| alnum(b) || matches!(b, b'-' | b'_'))
}

/// Dynamic palette and optional GTK linking preferences.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ThemeSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_pack: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion_profile: Option<MotionProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape_recipe: Option<ShapeRecipe>,
    /// Optional directory ID layered over the built-in theme.
    #[serde(default)]
    pub user_theme: Option<String>,
    /// Light, dark, or automatic theme mode.
    pub mode: ThemeMode,
    /// Material 3 scheme variant.
    pub variant: ThemeVariant,
    /// Optional `#rrggbb` seed color overriding wallpaper extraction.
    pub seed_color: Option<String>,
    /// Palette generator backend (`builtin` or `matugen`).
    pub backend: ThemeBackend,
    /// Material Design 3 motion physics scheme (`standard`, `expressive`, or `reduced`).
    pub motion_scheme: MotionScheme,
    /// Opt-in frosted-glass backdrop blur across eligible shell surfaces (off by default).
    pub backdrop_blur: bool,
    /// Reversible opt-in GTK 3/4 theme linking (off by default).
    pub gtk_linking: bool,
}

/// Declarative action executed when a named idle rule triggers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum IdleRuleAction {
    /// Request a host-verified compositor session lock.
    Lock,
    /// Power off outputs via `wlr-output-power`.
    ScreenOff,
    /// Request system suspend without an additional lock request.
    Suspend,
    /// Lock, await host acknowledgement, and then suspend.
    LockAndSuspend,
    /// Spawn an exact argv without shell interpolation.
    CustomCommand(Vec<String>),
}

/// One declarative idle rule entry in `[[idle.rules]]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct IdleRuleSettings {
    /// Unique human-readable rule name (1..=128 bytes, no control chars or surrounding whitespace).
    pub name: String,
    /// Whether this rule is active (disabled by default).
    pub enabled: bool,
    /// Inactivity timeout in seconds while unlocked (`1..=86400` when enabled).
    pub timeout_seconds: u32,
    /// Optional alternate inactivity timeout in seconds while locked (`1..=86400`).
    pub locked_timeout_seconds: Option<u32>,
    /// Action executed after timeout and warning fade.
    pub action: IdleRuleAction,
    /// Optional exact argv executed when user activity resumes after this action.
    pub resume_command: Option<Vec<String>>,
    /// Optional per-rule warning fade duration in seconds (defaults to `idle.pre_action_fade_seconds`).
    pub pre_action_fade_seconds: Option<u32>,
}

impl Default for IdleRuleSettings {
    fn default() -> Self {
        Self {
            name: String::new(),
            enabled: false,
            timeout_seconds: 0,
            locked_timeout_seconds: None,
            action: IdleRuleAction::Lock,
            resume_command: None,
            pre_action_fade_seconds: None,
        }
    }
}

/// Idle and lock coordination preferences.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct IdleSettings {
    /// Default warning fade duration in seconds before idle rules fire (`0..=60`).
    pub pre_action_fade_seconds: u32,
    /// Optional fallback locker argv used only when no `zgui-js` UI host is connected.
    pub fallback_locker: Option<Vec<String>>,
    /// Optional declarative named idle rules (`[[idle.rules]]`).
    ///
    /// `None` (key omitted) uses built-in disabled presets; `Some(vec![])` (`rules = []`) keeps an
    /// explicitly empty rule list across restarts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<IdleRuleSettings>>,
}

impl Default for IdleSettings {
    fn default() -> Self {
        Self {
            pre_action_fade_seconds: DEFAULT_PRE_ACTION_FADE_SECONDS,
            fallback_locker: None,
            rules: None,
        }
    }
}

/// Encrypted history persistence and retention settings, without toast presentation policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct HistoryPersistenceSettings {
    /// Enables Secret Service + ChaCha20-Poly1305 encrypted history persistence on disk.
    pub persist_history: bool,
    /// Maximum number of retained entries (`1..=500`).
    pub max_entries: usize,
}

impl HistoryPersistenceSettings {
    /// Returns true when both fields match the default configuration.
    #[must_use]
    pub const fn is_default(&self) -> bool {
        self.persist_history && self.max_entries == DEFAULT_HISTORY_MAX_ENTRIES
    }
}

impl Default for HistoryPersistenceSettings {
    fn default() -> Self {
        Self {
            persist_history: true,
            max_entries: DEFAULT_HISTORY_MAX_ENTRIES,
        }
    }
}

/// Which clipboard history entries are retained on a normal shutdown.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ClipboardShutdownPolicy {
    /// Keep all retained entries.
    #[default]
    KeepAll,
    /// Keep only pinned or tagged entries.
    KeepPinnedAndTagged,
    /// Clear all entries.
    Clear,
}

impl ClipboardShutdownPolicy {
    /// Returns whether the policy is the default.
    #[must_use]
    pub const fn is_default(self) -> bool {
        matches!(self, Self::KeepAll)
    }
}

const fn is_default_shutdown_policy(policy: &ClipboardShutdownPolicy) -> bool {
    policy.is_default()
}

const fn is_zero_u32(value: &u32) -> bool {
    *value == 0
}

fn is_default_clipboard_excluded_apps(apps: &[String]) -> bool {
    apps == DEFAULT_CLIPBOARD_EXCLUDED_APPS
}

/// Clipboard history persistence, retention, and application exclusions (`[clipboard]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ClipboardSettings {
    /// Enables encrypted clipboard history persistence on disk.
    pub persist_history: bool,
    /// Maximum number of retained entries (`1..=500`).
    pub max_entries: usize,
    /// Maximum age of clipboard history in minutes; zero disables age-based expiration.
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub max_age_minutes: u32,
    /// Which entries to retain on shutdown.
    #[serde(default, skip_serializing_if = "is_default_shutdown_policy")]
    pub on_shutdown: ClipboardShutdownPolicy,
    /// Compositor application IDs excluded from clipboard history.
    #[serde(
        default = "default_clipboard_excluded_apps",
        skip_serializing_if = "is_default_clipboard_excluded_apps"
    )]
    pub excluded_apps: Vec<String>,
}

impl ClipboardSettings {
    /// Returns true when all fields match the default configuration.
    #[must_use]
    pub fn is_default(&self) -> bool {
        self.persistence_settings().is_default()
            && is_zero_u32(&self.max_age_minutes)
            && self.on_shutdown.is_default()
            && is_default_clipboard_excluded_apps(&self.excluded_apps)
    }

    /// Projects the shared encrypted history persistence settings.
    #[must_use]
    pub const fn persistence_settings(&self) -> HistoryPersistenceSettings {
        HistoryPersistenceSettings {
            persist_history: self.persist_history,
            max_entries: self.max_entries,
        }
    }
}

impl Default for ClipboardSettings {
    fn default() -> Self {
        let HistoryPersistenceSettings {
            persist_history,
            max_entries,
        } = HistoryPersistenceSettings::default();
        Self {
            persist_history,
            max_entries,
            max_age_minutes: DEFAULT_CLIPBOARD_MAX_AGE_MINUTES,
            on_shutdown: ClipboardShutdownPolicy::default(),
            excluded_apps: default_clipboard_excluded_apps(),
        }
    }
}

const DEFAULT_NOTIFICATION_OUTPUT: &str = "active";

/// Controls whether notification toasts can appear above fullscreen windows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum NotificationFullscreenPolicy {
    /// Do not show toasts over fullscreen windows.
    #[default]
    None,
    /// Show only critical toasts over fullscreen windows.
    Critical,
    /// Show all eligible toasts over fullscreen windows.
    All,
}

/// Placement of notification toasts on the selected output.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum NotificationPosition {
    /// Anchor to the bar clock.
    #[default]
    Clock,
    /// Anchor to the top-left corner of the output.
    TopLeft,
    /// Anchor to the center of the output's top edge.
    TopCenter,
    /// Anchor to the top-right corner of the output.
    TopRight,
    /// Anchor to the bottom-left corner of the output.
    BottomLeft,
    /// Anchor to the center of the output's bottom edge.
    BottomCenter,
    /// Anchor to the bottom-right corner of the output.
    BottomRight,
}

/// Notification toast and encrypted history preferences (`[notifications]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct NotificationSettings {
    /// Enables Secret Service + ChaCha20-Poly1305 encrypted history persistence on disk.
    pub persist_history: bool,
    /// Maximum number of retained entries (`1..=500`).
    pub max_entries: usize,
    /// Target output for toasts: `"active"` or an exact connector name.
    pub output: String,
    /// Which toasts may appear over fullscreen windows.
    pub show_over_fullscreen: NotificationFullscreenPolicy,
    /// Toast placement, shared by all outputs.
    pub position: NotificationPosition,
}

impl NotificationSettings {
    /// Projects only the settings used by the daemon's notification history.
    #[must_use]
    pub const fn history_persistence(&self) -> HistoryPersistenceSettings {
        HistoryPersistenceSettings {
            persist_history: self.persist_history,
            max_entries: self.max_entries,
        }
    }

    fn is_default(&self) -> bool {
        self.history_persistence().is_default()
            && self.output == DEFAULT_NOTIFICATION_OUTPUT
            && self.show_over_fullscreen == NotificationFullscreenPolicy::default()
            && self.position == NotificationPosition::default()
    }
}

impl Default for NotificationSettings {
    fn default() -> Self {
        let HistoryPersistenceSettings {
            persist_history,
            max_entries,
        } = HistoryPersistenceSettings::default();
        Self {
            persist_history,
            max_entries,
            output: DEFAULT_NOTIFICATION_OUTPUT.to_owned(),
            show_over_fullscreen: NotificationFullscreenPolicy::default(),
            position: NotificationPosition::default(),
        }
    }
}

/// Runtime mode for Fcitx5 input method integration.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ImeMode {
    /// Observe Fcitx5 via SNI + Controller1 without claiming `org.kde.impanel`.
    #[default]
    IndicatorOnly,
    /// Claim `org.kde.impanel` (`DoNotQueue`) to render themed candidate panels and indicators.
    Kimpanel,
    /// Disable Fcitx5 input method integration completely.
    Disabled,
}

/// Preferred layout direction for `kimpanel` candidate lists.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum CandidateLayout {
    /// Follow the input method engine's layout hint (`SetLookupTable`).
    #[default]
    Auto,
    /// Always arrange candidates horizontally.
    Horizontal,
    /// Always arrange candidates vertically.
    Vertical,
}

/// Input method display and protocol preferences (`[ime]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ImeSettings {
    /// Integration mode (`indicator_only`, `kimpanel`, or `disabled`).
    pub mode: ImeMode,
    /// Candidate list layout preference for `kimpanel` mode.
    pub candidate_layout: CandidateLayout,
    /// Whether live input method switches should emit transient OSD hints.
    pub switch_osd: bool,
}

impl Default for ImeSettings {
    fn default() -> Self {
        Self {
            mode: ImeMode::IndicatorOnly,
            candidate_layout: CandidateLayout::Auto,
            switch_osd: true,
        }
    }
}

/// Polkit authentication agent preferences (`[polkit]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PolkitSettings {
    /// Registers `z-shelld` as the session Polkit authentication agent when true.
    pub enabled: bool,
}

impl Default for PolkitSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

/// Image scaling strategy for desktop wallpaper surfaces.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum WallpaperFit {
    /// Scale uniformly to fill the output, cropping overflow.
    #[default]
    Cover,
    /// Scale uniformly to fit inside the output without cropping.
    Contain,
    /// Stretch non-uniformly to fill the exact output bounds.
    Fill,
    /// Render at native dimensions centered on the output.
    Center,
}

/// Maximum number of configured wallpaper scan directories.
pub const MAX_WALLPAPER_DIRECTORIES: usize = 32;

/// Maximum slideshow interval in seconds (24 hours).
pub const MAX_WALLPAPER_SLIDESHOW_SECONDS: u32 = 86_400;

/// Desktop wallpaper catalog, fit, theme linkage, and slideshow preferences (`[wallpaper]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct WallpaperSettings {
    /// Directories scanned for PNG, JPEG, and WebP wallpapers (`~/` is expanded at runtime).
    pub directories: Vec<String>,
    /// Default scaling strategy for wallpaper background surfaces.
    pub fit: WallpaperFit,
    /// Automatically re-derives the Material 3 theme palette from the active wallpaper when `theme.seed_color` is unset.
    pub sync_theme: bool,
    /// Optional slideshow rotation interval in seconds (`0` disables automatic rotation).
    pub slideshow_seconds: u32,
}

impl Default for WallpaperSettings {
    fn default() -> Self {
        Self {
            directories: vec!["~/Pictures/wallpapers".to_owned()],
            fit: WallpaperFit::Cover,
            sync_theme: true,
            slideshow_seconds: 0,
        }
    }
}

/// Transport kind for a declarative plugin catalog source.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum PluginSourceKind {
    /// Static `catalog-v1.json` served over HTTPS.
    HttpsJson,
    /// Git repository containing a static `catalog-v1.json` index.
    GitJson,
    /// Local static `catalog-v1.json` file.
    LocalFile,
}

const fn default_true() -> bool {
    true
}

#[allow(clippy::trivially_copy_pass_by_ref)]
const fn is_true(value: &bool) -> bool {
    *value
}

const fn default_source_priority() -> u32 {
    100
}

/// One configured catalog source in `[[plugins.sources]]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginSourceSettings {
    /// Unique lowercase slug identifier (for example, `"official"`).
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Transport kind.
    pub kind: PluginSourceKind,
    /// Index URL (for `https_json` / `git_json`) or local file path (for `local_file`).
    pub url: String,
    /// Optional Git ref for `git_json` sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_name: Option<String>,
    /// Optional relative path to `catalog-v1.json` inside a `git_json` repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_path: Option<String>,
    /// Optional read-only local bundled plugin seed directory (for example, `/usr/share/z-shell/bundled-plugins`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_seed_dir: Option<PathBuf>,
    /// Whether this source participates in catalog refresh and search.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Display priority (lower numbers take precedence).
    #[serde(default = "default_source_priority")]
    pub priority: u32,
}

/// Plugin store and catalog source preferences (`[plugins]`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PluginsSettings {
    /// Configured static catalog sources (`[[plugins.sources]]`).
    pub sources: Vec<PluginSourceSettings>,
}

/// Public non-secret settings view broadcast on the `settings` topic (excludes plugin settings tables).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicSettingsSummary {
    /// General daemon settings.
    pub general: GeneralSettings,
    /// Bar and layout preferences (with per-instance plugin settings redacted).
    pub bar: BarSettings,
    /// Desktop widget settings, omitted when unchanged from the disabled default.
    #[serde(default, skip_serializing_if = "DesktopWidgetsSettings::is_default")]
    pub desktop_widgets: DesktopWidgetsSettings,
    #[serde(default, skip_serializing_if = "QuickSettingsConfig::is_default")]
    pub quick_settings: QuickSettingsConfig,
    #[serde(default, skip_serializing_if = "LockScreenSettings::is_default")]
    pub lock: LockScreenSettings,
    /// Dynamic theme preferences.
    pub theme: ThemeSettings,
    /// Input method display preferences.
    pub ime: ImeSettings,
    /// Polkit authentication agent preferences.
    pub polkit: PolkitSettings,
    /// Wallpaper catalog and slideshow preferences.
    pub wallpaper: WallpaperSettings,
    /// Clipboard history preferences, omitted when unchanged from defaults.
    #[serde(default, skip_serializing_if = "ClipboardSettings::is_default")]
    pub clipboard: ClipboardSettings,
    /// Notification toast and encrypted history preferences.
    pub notifications: NotificationSettings,
    /// Idle warning duration (omits host-only fallback argv).
    pub pre_action_fade_seconds: u32,
    /// Sorted list of plugin IDs that have configuration overrides in `settings.toml`.
    pub configured_plugins: Vec<PluginId>,
}

/// Root schema for `$XDG_CONFIG_HOME/z-shell/settings.toml`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct UserSettings {
    /// General daemon behavior.
    pub general: GeneralSettings,
    /// Bar, dock, launcher, and clock preferences.
    pub bar: BarSettings,
    /// Desktop widget layout and material.
    #[serde(default, skip_serializing_if = "DesktopWidgetsSettings::is_default")]
    pub desktop_widgets: DesktopWidgetsSettings,
    #[serde(default, skip_serializing_if = "QuickSettingsConfig::is_default")]
    pub quick_settings: QuickSettingsConfig,
    #[serde(default, skip_serializing_if = "LockScreenSettings::is_default")]
    pub lock: LockScreenSettings,
    /// Dynamic theme preferences.
    pub theme: ThemeSettings,
    /// Input method integration preferences.
    pub ime: ImeSettings,
    /// Polkit authentication agent preferences.
    pub polkit: PolkitSettings,
    /// Desktop wallpaper preferences.
    pub wallpaper: WallpaperSettings,
    /// Clipboard history preferences (`[clipboard]`).
    #[serde(default, skip_serializing_if = "ClipboardSettings::is_default")]
    pub clipboard: ClipboardSettings,
    /// Notification toast and encrypted history preferences (`[notifications]`).
    #[serde(default, skip_serializing_if = "NotificationSettings::is_default")]
    pub notifications: NotificationSettings,
    /// Idle and lock preferences.
    pub idle: IdleSettings,
    /// Plugin store catalog sources (`[[plugins.sources]]`).
    pub plugins: PluginsSettings,
    /// Per-plugin configuration overrides keyed by canonical `author/plugin` ID.
    pub plugin_settings: BTreeMap<PluginId, toml::Value>,
}

impl UserSettings {
    /// Projects a non-secret public view safe for broadcasting on the `settings` bus topic.
    #[must_use]
    pub fn public_summary(&self) -> PublicSettingsSummary {
        PublicSettingsSummary {
            general: self.general.clone(),
            bar: self.bar.redacted_for_public(),
            desktop_widgets: self.desktop_widgets.clone(),
            quick_settings: self.quick_settings.clone(),
            lock: self.lock.clone(),
            theme: self.theme.clone(),
            ime: self.ime.clone(),
            polkit: self.polkit.clone(),
            wallpaper: self.wallpaper.clone(),
            clipboard: self.clipboard.clone(),
            notifications: self.notifications.clone(),
            pre_action_fade_seconds: self.idle.pre_action_fade_seconds,
            configured_plugins: self.plugin_settings.keys().cloned().collect(),
        }
    }

    /// Validates cross-field and numeric range constraints.
    ///
    /// # Errors
    ///
    /// Returns a descriptive validation error message if any field is out of range.
    pub fn validate(&self) -> Result<(), String> {
        if self.bar.gaps > MAX_GAPS_PX {
            return Err(format!(
                "bar.gaps must be <= {MAX_GAPS_PX}, got {}",
                self.bar.gaps
            ));
        }
        for (edge, value) in [
            ("top", self.bar.edge_overrides.top),
            ("right", self.bar.edge_overrides.right),
            ("bottom", self.bar.edge_overrides.bottom),
            ("left", self.bar.edge_overrides.left),
        ] {
            if let Some(px) = value
                && px > MAX_EDGE_OVERRIDE_PX
            {
                return Err(format!(
                    "bar.edge_overrides.{edge} must be <= {MAX_EDGE_OVERRIDE_PX}, got {px}"
                ));
            }
        }
        if let Some(id) = &self.theme.user_theme
            && !valid_theme_id(id)
        {
            return Err(format!(
                "theme.user_theme must be a non-reserved lowercase theme ID (1–64 characters), got {id:?}"
            ));
        }
        if let Some(seed) = &self.theme.seed_color {
            let hex = seed.strip_prefix('#').unwrap_or("");
            if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(format!(
                    "theme.seed_color must be a #rrggbb hex string, got {seed:?}"
                ));
            }
        }
        if self.wallpaper.directories.len() > MAX_WALLPAPER_DIRECTORIES {
            return Err(format!(
                "wallpaper.directories supports at most {MAX_WALLPAPER_DIRECTORIES} entries, got {}",
                self.wallpaper.directories.len()
            ));
        }
        if self
            .wallpaper
            .directories
            .iter()
            .any(|dir| dir.trim().is_empty() || dir.chars().any(char::is_control))
        {
            return Err(
                "wallpaper.directories entries must be non-empty paths without control characters"
                    .to_owned(),
            );
        }
        if self.wallpaper.slideshow_seconds > MAX_WALLPAPER_SLIDESHOW_SECONDS {
            return Err(format!(
                "wallpaper.slideshow_seconds must be <= {MAX_WALLPAPER_SLIDESHOW_SECONDS}, got {}",
                self.wallpaper.slideshow_seconds
            ));
        }
        if self.idle.pre_action_fade_seconds > MAX_PRE_ACTION_FADE_SECONDS {
            return Err(format!(
                "idle.pre_action_fade_seconds must be <= {MAX_PRE_ACTION_FADE_SECONDS}, got {}",
                self.idle.pre_action_fade_seconds
            ));
        }
        if let Some(argv) = &self.idle.fallback_locker
            && argv.first().is_none_or(|arg| arg.trim().is_empty())
        {
            return Err(
                "idle.fallback_locker must be a non-empty argv with a non-empty executable"
                    .to_owned(),
            );
        }
        for (section, max_entries) in [
            ("clipboard", self.clipboard.max_entries),
            ("notifications", self.notifications.max_entries),
        ] {
            if !(1..=MAX_HISTORY_ENTRIES_LIMIT).contains(&max_entries) {
                return Err(format!(
                    "{section}.max_entries must be within 1..={MAX_HISTORY_ENTRIES_LIMIT}, got {max_entries}"
                ));
            }
        }
        if self.clipboard.max_age_minutes > MAX_CLIPBOARD_MAX_AGE_MINUTES {
            return Err(format!(
                "clipboard.max_age_minutes must be <= {MAX_CLIPBOARD_MAX_AGE_MINUTES}, got {}",
                self.clipboard.max_age_minutes
            ));
        }
        let excluded_apps = &self.clipboard.excluded_apps;
        if excluded_apps.len() > MAX_CLIPBOARD_EXCLUDED_APPS {
            return Err(format!(
                "clipboard.excluded_apps supports at most {MAX_CLIPBOARD_EXCLUDED_APPS} entries, got {}",
                excluded_apps.len()
            ));
        }
        if excluded_apps.iter().any(|app| {
            app.trim().is_empty()
                || app.len() > MAX_CLIPBOARD_EXCLUDED_APP_LEN
                || app.bytes().any(|byte| byte.is_ascii_control())
        }) {
            return Err(format!(
                "clipboard.excluded_apps entries must be non-empty, at most {MAX_CLIPBOARD_EXCLUDED_APP_LEN} bytes, and contain no ASCII control characters"
            ));
        }
        let output = &self.notifications.output;
        if output.trim().is_empty() || output.chars().any(char::is_control) {
            return Err(
                "notifications.output must be \"active\" or a non-empty connector name without control characters"
                    .to_owned(),
            );
        }
        if let Some(rules) = &self.idle.rules {
            if rules.len() > MAX_IDLE_RULES {
                return Err(format!(
                    "idle.rules supports at most {MAX_IDLE_RULES} rules, got {}",
                    rules.len()
                ));
            }
            let mut seen_rule_names = BTreeSet::new();
            for rule in rules {
                let trimmed = rule.name.trim();
                if trimmed.is_empty()
                    || rule.name.len() > 128
                    || rule.name.chars().any(char::is_control)
                    || trimmed != rule.name
                {
                    return Err(format!(
                        "idle.rules entry has invalid name {:?} (1..=128 bytes, no controls or outer whitespace)",
                        rule.name
                    ));
                }
                if !seen_rule_names.insert(rule.name.as_str()) {
                    return Err(format!("duplicate idle rule name {:?}", rule.name));
                }
                if rule.timeout_seconds > MAX_IDLE_TIMEOUT_SECONDS
                    || rule
                        .locked_timeout_seconds
                        .is_some_and(|t| t == 0 || t > MAX_IDLE_TIMEOUT_SECONDS)
                {
                    return Err(format!(
                        "idle rule {:?} timeouts must be within 1..={MAX_IDLE_TIMEOUT_SECONDS} seconds",
                        rule.name
                    ));
                }
                if rule.enabled && rule.timeout_seconds == 0 {
                    return Err(format!(
                        "enabled idle rule {:?} requires a non-zero timeout_seconds",
                        rule.name
                    ));
                }
                if rule
                    .pre_action_fade_seconds
                    .is_some_and(|fade| fade > MAX_PRE_ACTION_FADE_SECONDS)
                {
                    return Err(format!(
                        "idle rule {:?} pre_action_fade_seconds must be <= {MAX_PRE_ACTION_FADE_SECONDS}",
                        rule.name
                    ));
                }
                if let IdleRuleAction::CustomCommand(argv) = &rule.action
                    && argv.first().is_none_or(|arg| arg.trim().is_empty())
                {
                    return Err(format!(
                        "idle rule {:?} custom_command must be a non-empty argv",
                        rule.name
                    ));
                }
                if let Some(argv) = &rule.resume_command
                    && argv.first().is_none_or(|arg| arg.trim().is_empty())
                {
                    return Err(format!(
                        "idle rule {:?} resume_command must be a non-empty argv",
                        rule.name
                    ));
                }
            }
        }
        validate_bar_plugins(&self.bar.plugins)?;
        if let Some(layout) = &self.bar.layout {
            validate_bar_layout(layout)?;
        }
        validate_widget_placements("desktop_widgets.items", &self.desktop_widgets.items)?;
        if self
            .theme
            .icon_pack
            .as_deref()
            .is_some_and(|s| !valid_design_slug(s))
        {
            return Err("theme.icon_pack must be a lowercase slug (1–64 characters)".into());
        }
        validate_quick_settings_tiles(&self.quick_settings.tiles)?;
        validate_lock_widgets(&self.lock.widgets)?;
        validate_bento_items(&self.desktop_widgets.bento_items)?;
        for (output, layout) in &self.desktop_widgets.outputs {
            if !is_valid_output_selector(output) || output.trim() != output {
                return Err(format!(
                    "desktop_widgets.outputs has invalid connector {output:?}"
                ));
            }
            validate_widget_placements(
                &format!("desktop_widgets.outputs.{output}.items"),
                &layout.items,
            )?;
            if let Some(items) = &layout.bento_items {
                validate_bento_items(items).map_err(|e| format!("output {output}: {e}"))?;
            }
        }
        validate_bar_tray(&self.bar.tray)?;
        validate_plugin_sources(&self.plugins.sources)?;
        Ok(())
    }
}

fn slug_byte(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_')
}

/// Shared identifier syntax for design system assets, icon packs and instances.
pub fn valid_design_slug(slug: &str) -> bool {
    (1..=64).contains(&slug.len()) && slug.bytes().all(slug_byte)
}

fn is_valid_slug(slug: &str) -> bool {
    valid_design_slug(slug) && !slug.starts_with('-') && !slug.ends_with('-')
}

fn place_tile<const ROWS: usize>(
    rows: &mut [u16; ROWS],
    columns: u8,
    max_height: u8,
    [x, y, w, h]: [u8; 4],
    face: Option<&str>,
) -> Result<(), &'static str> {
    if !(1..=4).contains(&w)
        || !(1..=max_height).contains(&h)
        || x.saturating_add(w) > columns
        || usize::from(y.saturating_add(h)) > ROWS
    {
        return Err("invalid span or out of bounds");
    }
    if let Some(face) = face
        && (!(1..=96).contains(&face.len())
            || !face
                .bytes()
                .all(|b| slug_byte(b) || matches!(b, b':' | b'/')))
    {
        return Err("invalid face ID");
    }
    let mask = ((1_u16 << w) - 1) << x;
    for row in &mut rows[usize::from(y)..usize::from(y + h)] {
        if *row & mask != 0 {
            return Err("overlapping tiles");
        }
        *row |= mask;
    }
    Ok(())
}

/// Validates a complete desktop grid, including inactive templates and preset grids.
pub fn validate_bento_items(items: &[BentoTilePlacement]) -> Result<(), String> {
    if items.len() > 48 {
        return Err("desktop_widgets.bento_items supports at most 48 tiles".into());
    }
    let mut rows = [0; 12];
    let mut ids = BTreeSet::new();
    for (i, tile) in items.iter().enumerate() {
        if !valid_design_slug(&tile.instance_id) || !ids.insert(&tile.instance_id) {
            return Err(format!(
                "desktop_widgets.bento_items[{i}]: invalid or duplicate instance_id"
            ));
        }
        if tile.asset.as_deref().is_some_and(|s| !valid_design_slug(s)) {
            return Err(format!(
                "desktop_widgets.bento_items[{i}]: invalid asset ID"
            ));
        }
        place_tile(
            &mut rows,
            12,
            4,
            [tile.x, tile.y, tile.w, tile.h],
            tile.face.as_deref(),
        )
        .map_err(|e| format!("desktop_widgets.bento_items[{i}]: {e}"))?;
    }
    Ok(())
}

/// Validates a 4×8 Quick Settings grid.
pub fn validate_quick_settings_tiles(tiles: &[QuickSettingsBentoTile]) -> Result<(), String> {
    let mut rows = [0; 8];
    for (i, tile) in tiles.iter().enumerate() {
        if tiles[..i].iter().any(|other| other.id == tile.id) {
            return Err(format!("quick_settings.tiles[{i}]: duplicate id"));
        }
        place_tile(
            &mut rows,
            4,
            2,
            [tile.x, tile.y, tile.w, tile.h],
            tile.face.as_deref(),
        )
        .map_err(|e| format!("quick_settings.tiles[{i}]: {e}"))?;
    }
    Ok(())
}

/// Lock widgets may occupy at most four distinct slots.
pub fn validate_lock_widgets(widgets: &[LockWidgetSlot]) -> Result<(), String> {
    if widgets.len() > 4
        || widgets
            .iter()
            .enumerate()
            .any(|(i, slot)| widgets[..i].contains(slot))
    {
        return Err("lock.widgets requires at most four unique slots".into());
    }
    Ok(())
}

fn is_valid_output_selector(output: &str) -> bool {
    !output.trim().is_empty() && !output.contains('/') && !output.chars().any(char::is_control)
}

fn validate_bar_layout(layout: &BarLayoutSettings) -> Result<(), String> {
    let mut builtins = BTreeSet::new();
    let mut plugins = BTreeSet::new();
    for item in layout
        .left
        .iter()
        .chain(&layout.center)
        .chain(&layout.right)
    {
        match item {
            BarLayoutItem::Builtin(builtin) if !builtins.insert(*builtin) => {
                return Err(format!("duplicate bar.layout built-in {builtin:?}"));
            }
            BarLayoutItem::Plugin(plugin) => {
                if !is_valid_slug(&plugin.instance)
                    || plugin
                        .output
                        .as_deref()
                        .is_some_and(|output| !is_valid_output_selector(output))
                {
                    return Err(format!("bar.layout has invalid plugin selector {plugin:?}"));
                }
                if !plugins.insert(plugin) {
                    return Err(format!("duplicate bar.layout plugin reference {plugin:?}"));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_widget_placements(section: &str, items: &[WidgetPlacement]) -> Result<(), String> {
    let mut ids = BTreeSet::new();
    let mut cells = BTreeSet::new();
    for &WidgetPlacement { id, side, row, col } in items {
        let span = id.column_span();
        if row > 31 || col > 2 - span {
            return Err(format!("{section} has an out-of-bounds cell for {id:?}"));
        }
        if !ids.insert(id) {
            return Err(format!("{section} has duplicate widget {id:?}"));
        }
        for occupied in col..col + span {
            if !cells.insert((side, row, occupied)) {
                return Err(format!(
                    "{section} has overlapping widgets at {side:?}/{row}/{occupied}"
                ));
            }
        }
    }
    Ok(())
}

fn validate_bar_plugins(plugins: &BarPluginsSettings) -> Result<(), String> {
    let mut seen = BTreeSet::new();
    for (zone, slots) in [
        ("left", &plugins.left),
        ("center", &plugins.center),
        ("right", &plugins.right),
        ("hidden", &plugins.hidden),
    ] {
        for slot in slots {
            let (entry, instance, output) = match slot {
                BarPluginSlot::Entry(entry) => (entry, "default", None),
                BarPluginSlot::Instance(inst) => {
                    if !is_valid_slug(&inst.instance) {
                        return Err(format!(
                            "bar.plugins.{zone} has invalid instance slug {:?}",
                            inst.instance
                        ));
                    }
                    if let Some(output) = &inst.output
                        && !is_valid_output_selector(output)
                    {
                        return Err(format!(
                            "bar.plugins.{zone} has invalid output selector {output:?}"
                        ));
                    }
                    (&inst.entry, inst.instance.as_str(), inst.output.as_deref())
                }
            };
            if !seen.insert((entry, instance, output)) {
                return Err(format!(
                    "duplicate bar plugin instance ({entry}, {instance:?}, {output:?})"
                ));
            }
        }
    }
    Ok(())
}

fn validate_bar_tray(tray: &BarTraySettings) -> Result<(), String> {
    if tray.rules.len() > MAX_BAR_TRAY_RULES {
        return Err(format!(
            "bar.tray.rules supports at most {MAX_BAR_TRAY_RULES} entries, got {}",
            tray.rules.len()
        ));
    }
    for key in tray.rules.keys() {
        let trimmed = key.trim();
        if trimmed.is_empty()
            || trimmed != key
            || key.len() > 256
            || key.chars().any(char::is_control)
        {
            return Err(format!(
                "bar.tray.rules contains invalid key {key:?} (1..=256 bytes, no control chars or outer whitespace)"
            ));
        }
    }
    Ok(())
}

fn validate_plugin_sources(sources: &[PluginSourceSettings]) -> Result<(), String> {
    let mut seen_ids = BTreeSet::new();
    for source in sources {
        if !is_valid_slug(&source.id) {
            return Err(format!(
                "plugins.sources has invalid source id {:?}",
                source.id
            ));
        }
        if !seen_ids.insert(source.id.as_str()) {
            return Err(format!(
                "duplicate plugin catalog source id {:?}",
                source.id
            ));
        }
        if source.name.trim().is_empty() || source.name.chars().any(char::is_control) {
            return Err(format!(
                "plugins.sources[{:?}] name must be non-empty without control characters",
                source.id
            ));
        }
        if source.url.trim().is_empty() || source.url.chars().any(char::is_control) {
            return Err(format!(
                "plugins.sources[{:?}] url must be non-empty without control characters",
                source.id
            ));
        }
        if source.kind == PluginSourceKind::HttpsJson
            && !source.url.starts_with("https://")
            && !source.url.starts_with("http://127.0.0.1")
            && !source.url.starts_with("http://[::1]")
            && !source.url.starts_with("http://localhost")
        {
            return Err(format!(
                "plugins.sources[{:?}] https_json url must use https://",
                source.id
            ));
        }
        if let Some(ref_name) = &source.ref_name
            && (ref_name.trim().is_empty() || ref_name.chars().any(char::is_control))
        {
            return Err(format!(
                "plugins.sources[{:?}] ref_name must be non-empty without control characters",
                source.id
            ));
        }
        if let Some(index_path) = &source.index_path {
            let invalid = index_path.is_empty()
                || index_path.starts_with('/')
                || index_path.contains('\\')
                || index_path.chars().any(char::is_control)
                || index_path
                    .split('/')
                    .any(|seg| seg.is_empty() || seg == "." || seg == "..");
            if invalid {
                return Err(format!(
                    "plugins.sources[{:?}] index_path must be a safe relative path, got {index_path:?}",
                    source.id
                ));
            }
        }
    }
    Ok(())
}
