//! Atomic, crash-safe TOML persistence for [`UserSettings`] and [`RuntimeState`].

use crate::paths::{PathError, ShellPaths};
use crate::settings::{
    DEFAULT_CLIPBOARD_EXCLUDED_APPS, DEFAULT_CLIPBOARD_MAX_AGE_MINUTES, UserSettings,
};
use crate::state::RuntimeState;
use rustix::fs::{FlockOperation, flock};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use thiserror::Error;
use toml_edit::{
    Array as TomlArray, ArrayOfTables, DocumentMut, InlineTable, Item as TomlItem,
    Table as TomlTable, TableLike, Value as TomlValue,
};
use z_shell_protocol::PluginId;

const ALLOWED_PATCH_SECTIONS: [&str; 13] = [
    "quick_settings",
    "lock",
    "general",
    "bar",
    "desktop_widgets",
    "theme",
    "ime",
    "polkit",
    "wallpaper",
    "clipboard",
    "notifications",
    "idle",
    "plugins",
];

const BAR_PLUGIN_ZONES: [&str; 4] = ["left", "center", "right", "hidden"];

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Error returned while reading, validating, or persisting configuration and state files.
#[derive(Debug, Error)]
pub enum ConfigError {
    /// XDG directory initialization or security verification failed.
    #[error(transparent)]
    Path(#[from] PathError),
    /// Filesystem read, lock, or atomic write failed.
    #[error("config I/O error at {path}: {source}")]
    Io {
        /// Affected file path.
        path: PathBuf,
        /// Underlying OS error.
        #[source]
        source: io::Error,
    },
    /// Parsing TOML failed.
    #[error("failed to parse TOML at {path}: {source}")]
    TomlRead {
        /// Affected file path.
        path: PathBuf,
        /// Underlying TOML parse error.
        #[source]
        source: toml::de::Error,
    },
    /// Durable state could not be parsed. Do not expose source lines from private tables.
    #[error("failed to parse TOML state at {path}")]
    StateRead {
        /// Affected state file.
        path: PathBuf,
    },
    /// Serializing TOML failed.
    #[error("failed to serialize TOML: {0}")]
    TomlWrite(#[from] toml::ser::Error),
    /// Lossless TOML document parsing failed while patching.
    #[error("failed to parse TOML document at {path}: {source}")]
    TomlEdit {
        /// Affected file path.
        path: PathBuf,
        /// Underlying `toml_edit` parse error (boxed to keep `ConfigError` small).
        #[source]
        source: Box<toml_edit::TomlError>,
    },
    /// Semantic validation of settings failed.
    #[error("invalid settings: {0}")]
    Validation(String),
}

/// Owns the filesystem paths and atomic TOML read/write operations for one daemon instance.
#[derive(Debug, Clone)]
pub struct ConfigStore {
    paths: ShellPaths,
}

impl ConfigStore {
    /// Creates a store backed by the given [`ShellPaths`].
    #[must_use]
    pub fn new(paths: ShellPaths) -> Self {
        Self { paths }
    }

    /// Returns the resolved [`ShellPaths`].
    #[must_use]
    pub fn paths(&self) -> &ShellPaths {
        &self.paths
    }

    /// Loads and validates `settings.toml`, returning [`UserSettings::default()`] when absent.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if the file exists but cannot be read, parsed, or validated.
    pub fn load_settings(&self) -> Result<UserSettings, ConfigError> {
        let path = self.paths.settings_file();
        let settings: UserSettings = match fs::read_to_string(&path) {
            Ok(raw) => toml::from_str(&raw).map_err(|source| ConfigError::TomlRead {
                path: path.clone(),
                source,
            })?,
            Err(err) if err.kind() == io::ErrorKind::NotFound => UserSettings::default(),
            Err(source) => return Err(ConfigError::Io { path, source }),
        };
        settings.validate().map_err(ConfigError::Validation)?;
        Ok(settings)
    }

    /// Validates and atomically writes `settings.toml` with `0600` temp file + parent dir fsync.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if validation, serialization, or atomic rename fails.
    pub fn save_settings(&self, settings: &UserSettings) -> Result<(), ConfigError> {
        settings.validate().map_err(ConfigError::Validation)?;
        self.paths.ensure_dirs()?;
        let body = toml::to_string_pretty(settings)?;
        atomic_write(&self.paths.settings_file(), body.as_bytes())
    }

    /// Merges a partial JSON patch into `settings.toml` while preserving user comments and key
    /// ordering via `toml_edit`, validating the full [`UserSettings`] before atomic commit.
    ///
    /// Only top-level core sections (`general`, `bar`, `theme`, `ime`, `polkit`, `wallpaper`,
    /// `idle`) are accepted; plugin overrides must go through [`Self::patch_plugin_settings`].
    ///
    /// Bar widget placements retain private instance settings when a patch omits them or sends an
    /// empty map. Removing a placement or replacing its settings with a non-empty map still applies.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if any section is unknown, parsing or validation fails, or atomic
    /// persistence fails. On error, `settings.toml` on disk is left untouched.
    pub fn patch_settings(
        &self,
        patch: &JsonMap<String, JsonValue>,
    ) -> Result<UserSettings, ConfigError> {
        let path = self.paths.settings_file();
        let mut doc = load_toml_document(&path)?;
        for (section, value) in patch {
            if !ALLOWED_PATCH_SECTIONS.contains(&section.as_str()) {
                return Err(ConfigError::Validation(format!(
                    "unsupported settings patch section {section:?}"
                )));
            }
            let Some(section_map) = value.as_object() else {
                return Err(ConfigError::Validation(format!(
                    "settings patch section {section:?} must be an object"
                )));
            };
            if section == "quick_settings" {
                validate_item_array_patch(section_map.get("tiles"))?;
            }
            if section == "desktop_widgets" {
                validate_item_array_patch(section_map.get("items"))?;
                validate_item_array_patch(section_map.get("bento_items"))?;
                if let Some(outputs) = section_map.get("outputs").and_then(JsonValue::as_object) {
                    for layout in outputs.values() {
                        validate_item_array_patch(layout.get("items"))?;
                        validate_item_array_patch(layout.get("bento_items"))?;
                    }
                }
                merge_json_field(doc.as_table_mut(), section, value)?;
                continue;
            }
            let table = ensure_table(doc.as_table_mut(), section, false)?;
            if section == "bar" {
                for (key, value) in section_map {
                    if key == "layout"
                        && let Some(layout) = value.as_object()
                    {
                        for zone in ["left", "center", "right"] {
                            validate_item_array_patch(layout.get(zone))?;
                        }
                    }
                    if key == "plugins"
                        && let Some(zones) = value.as_object()
                    {
                        let plugins = table
                            .entry(key)
                            .or_insert_with(|| TomlItem::Table(TomlTable::new()))
                            .as_table_like_mut()
                            .ok_or_else(|| {
                                ConfigError::Validation(format!("expected TOML table at {key:?}"))
                            })?;
                        patch_bar_plugin_zones(plugins, zones)?;
                    } else {
                        merge_json_field(table, key, value)?;
                    }
                }
            } else {
                merge_json_into_table(table, section_map)?;
                if section == "clipboard" {
                    prune_clipboard_defaults(table);
                    if table.is_empty() {
                        doc.remove(section);
                    }
                }
            }
        }
        self.commit_patched_document(&path, &doc)
    }

    /// Merges a partial JSON patch into `[plugin_settings."<plugin_id>"]` in `settings.toml` while
    /// preserving comments and unrelated sections, validating the full [`UserSettings`] before
    /// atomic commit.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if parsing, validation, or atomic persistence fails.
    pub fn patch_plugin_settings(
        &self,
        plugin_id: &PluginId,
        patch: &JsonMap<String, JsonValue>,
    ) -> Result<UserSettings, ConfigError> {
        let path = self.paths.settings_file();
        let mut doc = load_toml_document(&path)?;
        let plugins_table = ensure_table(doc.as_table_mut(), "plugin_settings", true)?;
        let plugin_table = ensure_table(plugins_table, plugin_id.as_str(), false)?;
        merge_json_into_table(plugin_table, patch)?;
        self.commit_patched_document(&path, &doc)
    }

    /// Removes `[plugin_settings."<plugin_id>"]` from `settings.toml` when present, returning
    /// whether an entry existed and was removed.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if parsing, validation, or atomic persistence fails.
    pub fn remove_plugin_settings(&self, plugin_id: &PluginId) -> Result<bool, ConfigError> {
        let path = self.paths.settings_file();
        let mut doc = load_toml_document(&path)?;
        let Some(plugins_table) = doc
            .as_table_mut()
            .get_mut("plugin_settings")
            .and_then(TomlItem::as_table_like_mut)
        else {
            return Ok(false);
        };
        let removed = plugins_table.remove(plugin_id.as_str()).is_some();
        if !removed {
            return Ok(false);
        }
        self.commit_patched_document(&path, &doc)?;
        Ok(true)
    }

    fn commit_patched_document(
        &self,
        path: &Path,
        doc: &DocumentMut,
    ) -> Result<UserSettings, ConfigError> {
        let rendered = doc.to_string();
        let validated: UserSettings =
            toml::from_str(&rendered).map_err(|source| ConfigError::TomlRead {
                path: path.to_path_buf(),
                source,
            })?;
        validated.validate().map_err(ConfigError::Validation)?;
        self.paths.ensure_dirs()?;
        atomic_write(path, rendered.as_bytes())?;
        Ok(validated)
    }

    /// Loads `state.toml`, returning [`RuntimeState::default()`] when absent.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if the file exists but cannot be read or parsed.
    pub fn load_state(&self) -> Result<RuntimeState, ConfigError> {
        let path = self.paths.state_file();
        match fs::read_to_string(&path) {
            Ok(raw) => toml::from_str(&raw).map_err(|_| ConfigError::StateRead { path }),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(RuntimeState::default()),
            Err(source) => Err(ConfigError::Io { path, source }),
        }
    }

    /// Atomically writes `state.toml` while holding the cross-display `state.lock` flock.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if locking, serialization, or atomic rename fails.
    pub fn save_state(&self, state: &RuntimeState) -> Result<(), ConfigError> {
        self.paths.ensure_dirs()?;
        let _lock = self.lock_state_file()?;
        let body = toml::to_string_pretty(state)?;
        atomic_write(&self.paths.state_file(), body.as_bytes())
    }

    /// Performs a cross-display locked read-modify-write on `state.toml`, returning the newly
    /// committed [`RuntimeState`] only after disk persistence succeeds.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] if locking, reading, mutating, or atomic persistence fails.
    pub fn update_state<F>(&self, mutate: F) -> Result<RuntimeState, ConfigError>
    where
        F: FnOnce(&mut RuntimeState) -> Result<(), ConfigError>,
    {
        self.paths.ensure_dirs()?;
        let _lock = self.lock_state_file()?;
        let mut candidate = self.load_state()?;
        mutate(&mut candidate)?;
        let body = toml::to_string_pretty(&candidate)?;
        atomic_write(&self.paths.state_file(), body.as_bytes())?;
        Ok(candidate)
    }

    fn lock_state_file(&self) -> Result<File, ConfigError> {
        let lock_path = self.paths.state_lock_file();
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .mode(0o600)
            .open(&lock_path)
            .map_err(|source| ConfigError::Io {
                path: lock_path.clone(),
                source,
            })?;
        flock(&file, FlockOperation::LockExclusive).map_err(|err| ConfigError::Io {
            path: lock_path,
            source: io::Error::from(err),
        })?;
        Ok(file)
    }
}

fn load_toml_document(path: &Path) -> Result<DocumentMut, ConfigError> {
    let raw = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == io::ErrorKind::NotFound => String::new(),
        Err(source) => {
            return Err(ConfigError::Io {
                path: path.to_path_buf(),
                source,
            });
        }
    };
    raw.parse::<DocumentMut>()
        .map_err(|source| ConfigError::TomlEdit {
            path: path.to_path_buf(),
            source: Box::new(source),
        })
}

fn ensure_table<'a>(
    parent: &'a mut TomlTable,
    key: &str,
    implicit: bool,
) -> Result<&'a mut TomlTable, ConfigError> {
    if !parent.contains_key(key) {
        let mut table = TomlTable::new();
        table.set_implicit(implicit);
        parent.insert(key, TomlItem::Table(table));
    }
    parent
        .get_mut(key)
        .and_then(TomlItem::as_table_mut)
        .ok_or_else(|| ConfigError::Validation(format!("expected TOML table at {key:?}")))
}

fn prune_clipboard_defaults(table: &mut TomlTable) {
    // Older versions reject these keys even when they contain only defaults.
    if table.get("max_age_minutes").and_then(TomlItem::as_integer)
        == Some(i64::from(DEFAULT_CLIPBOARD_MAX_AGE_MINUTES))
    {
        table.remove("max_age_minutes");
    }
    if table.get("on_shutdown").and_then(TomlItem::as_str) == Some("keep_all") {
        table.remove("on_shutdown");
    }
    if table
        .get("excluded_apps")
        .and_then(TomlItem::as_array)
        .is_some_and(|apps| {
            apps.iter()
                .map(TomlValue::as_str)
                .eq(DEFAULT_CLIPBOARD_EXCLUDED_APPS.into_iter().map(Some))
        })
    {
        table.remove("excluded_apps");
    }
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct BarPluginIdentity<'a> {
    entry: &'a str,
    instance: &'a str,
    output: Option<&'a str>,
}

fn bar_plugin_identity(slot: &dyn TableLike) -> Option<BarPluginIdentity<'_>> {
    Some(BarPluginIdentity {
        entry: slot.get("entry")?.as_str()?,
        instance: slot.get("instance")?.as_str()?,
        output: slot.get("output").and_then(TomlItem::as_str),
    })
}

fn collect_bar_plugin_settings<'a>(
    saved: &mut BTreeMap<BarPluginIdentity<'a>, &'a TomlItem>,
    slot: &'a dyn TableLike,
) {
    if let Some(identity) = bar_plugin_identity(slot)
        && let Some(settings) = slot.get("settings")
        && settings
            .as_table_like()
            .is_some_and(|table| !table.is_empty())
    {
        saved.insert(identity, settings);
    }
}

fn patch_bar_plugin_zones(
    table: &mut dyn TableLike,
    patch: &JsonMap<String, JsonValue>,
) -> Result<(), ConfigError> {
    let mut saved = BTreeMap::new();
    for zone in BAR_PLUGIN_ZONES {
        let Some(slots) = table.get(zone) else {
            continue;
        };
        if let Some(slots) = slots.as_array() {
            for slot in slots.iter().filter_map(TomlValue::as_inline_table) {
                collect_bar_plugin_settings(&mut saved, slot);
            }
        } else if let Some(slots) = slots.as_array_of_tables() {
            for slot in slots {
                collect_bar_plugin_settings(&mut saved, slot);
            }
        }
    }

    // Resolve all replacements against the original layout, including slots moving out of a
    // zone cleared by the same patch. Keep settings in TOML so TOML-only values stay intact.
    let mut arrays = [const { None }; BAR_PLUGIN_ZONES.len()];
    for (zone, replacement) in BAR_PLUGIN_ZONES.into_iter().zip(&mut arrays) {
        let Some(slots) = patch.get(zone).and_then(JsonValue::as_array) else {
            continue;
        };
        let mut array = TomlArray::new();
        for slot in slots {
            let mut value = json_to_toml_value(slot, zone)?;
            let identity = match &value {
                TomlValue::InlineTable(slot)
                    if slot.get("settings").is_none_or(|settings| {
                        settings
                            .as_inline_table()
                            .is_some_and(InlineTable::is_empty)
                    }) =>
                {
                    bar_plugin_identity(slot)
                }
                TomlValue::String(entry) => Some(BarPluginIdentity {
                    entry: entry.value(),
                    instance: "default",
                    output: None,
                }),
                _ => None,
            };
            if let Some(settings) = identity.and_then(|identity| saved.get(&identity)) {
                let settings = (*settings)
                    .clone()
                    .into_value()
                    .expect("saved widget settings are a TOML table");
                if let TomlValue::InlineTable(slot) = &mut value {
                    slot.insert("settings", settings);
                } else {
                    let mut slot = InlineTable::new();
                    slot.insert("entry", value);
                    slot.insert("instance", TomlValue::from("default"));
                    slot.insert("settings", settings);
                    value = TomlValue::InlineTable(slot);
                }
            }
            array.push(value);
        }
        *replacement = Some(TomlValue::Array(array));
    }
    for (zone, value) in BAR_PLUGIN_ZONES.into_iter().zip(arrays) {
        if let Some(value) = value {
            set_preserving_decor(table, zone, value);
        }
    }
    for (key, value) in patch {
        if BAR_PLUGIN_ZONES.contains(&key.as_str()) && value.is_array() {
            continue;
        }
        if value.is_null() {
            table.remove(key);
        } else {
            set_preserving_decor(table, key, json_to_toml_value(value, key)?);
        }
    }
    Ok(())
}
fn validate_item_array_patch(value: Option<&JsonValue>) -> Result<(), ConfigError> {
    // Generic TOML conversion omits null object fields. Layout items have strict wire shapes.
    if let Some(items) = value.and_then(JsonValue::as_array)
        && items.iter().any(|item| {
            item.as_object()
                .is_some_and(|item| item.values().any(JsonValue::is_null))
        })
    {
        return Err(ConfigError::Validation(
            "null is not allowed in layout items".into(),
        ));
    }
    Ok(())
}

fn merge_json_into_table(
    table: &mut TomlTable,
    patch: &JsonMap<String, JsonValue>,
) -> Result<(), ConfigError> {
    for (key, value) in patch {
        merge_json_field(table, key, value)?;
    }
    Ok(())
}

fn merge_json_field(
    table: &mut TomlTable,
    key: &str,
    value: &JsonValue,
) -> Result<(), ConfigError> {
    match value {
        JsonValue::Null => {
            table.remove(key);
        }
        JsonValue::Object(nested) => {
            if let Some(inline) = table.get_mut(key).and_then(TomlItem::as_inline_table_mut) {
                merge_json_into_inline(inline, nested)?;
            } else {
                let subtable = ensure_table(table, key, false)?;
                merge_json_into_table(subtable, nested)?;
            }
        }
        JsonValue::Array(items) if !items.is_empty() && items.iter().all(JsonValue::is_object) => {
            let mut aot = ArrayOfTables::new();
            for item in items {
                let obj = item
                    .as_object()
                    .expect("array of objects element is an object");
                aot.push(json_object_to_table(obj)?);
            }
            table.insert(key, TomlItem::ArrayOfTables(aot));
        }
        JsonValue::Array(items) if items.is_empty() => {
            // Keep empty arrays as `key = []` (also clears prior [[array.of.tables]] cleanly).
            set_preserving_decor(table, key, TomlValue::Array(TomlArray::new()));
        }
        _ => {
            let toml_value = json_to_toml_value(value, key)?;
            set_preserving_decor(table, key, toml_value);
        }
    }
    Ok(())
}

fn merge_json_into_inline(
    table: &mut InlineTable,
    patch: &JsonMap<String, JsonValue>,
) -> Result<(), ConfigError> {
    for (key, value) in patch {
        if value.is_null() {
            table.remove(key);
        } else if let Some(nested) = value.as_object()
            && let Some(inline) = table.get_mut(key).and_then(TomlValue::as_inline_table_mut)
        {
            merge_json_into_inline(inline, nested)?;
        } else {
            set_preserving_decor(table, key, json_to_toml_value(value, key)?);
        }
    }
    Ok(())
}

fn set_preserving_decor(table: &mut dyn TableLike, key: &str, mut value: TomlValue) {
    if let Some(existing) = table.get(key).and_then(TomlItem::as_value) {
        *value.decor_mut() = existing.decor().clone();
    }
    table.insert(key, TomlItem::Value(value));
}

fn json_object_to_table(obj: &JsonMap<String, JsonValue>) -> Result<TomlTable, ConfigError> {
    let mut table = TomlTable::new();
    for (key, value) in obj {
        if value.is_null() {
            continue;
        }
        let toml_value = json_to_toml_value(value, key)?;
        table.insert(key, TomlItem::Value(toml_value));
    }
    Ok(table)
}

fn json_to_toml_value(value: &JsonValue, context: &str) -> Result<TomlValue, ConfigError> {
    match value {
        JsonValue::Null => Err(ConfigError::Validation(format!(
            "null is not allowed inside array/inline table at {context:?}"
        ))),
        JsonValue::Bool(b) => Ok(TomlValue::from(*b)),
        JsonValue::Number(num) => {
            if let Some(i) = num.as_i64() {
                Ok(TomlValue::from(i))
            } else if let Some(u) = num.as_u64() {
                i64::try_from(u).map(TomlValue::from).map_err(|_| {
                    ConfigError::Validation(format!(
                        "integer out of TOML range at {context:?}: {u}"
                    ))
                })
            } else if let Some(f) = num.as_f64().filter(|f| f.is_finite()) {
                Ok(TomlValue::from(f))
            } else {
                Err(ConfigError::Validation(format!(
                    "non-finite number at {context:?}"
                )))
            }
        }
        JsonValue::String(s) => Ok(TomlValue::from(s.as_str())),
        JsonValue::Array(items) => {
            let mut arr = TomlArray::new();
            for item in items {
                arr.push(json_to_toml_value(item, context)?);
            }
            Ok(TomlValue::Array(arr))
        }
        JsonValue::Object(map) => {
            let mut inline = InlineTable::new();
            for (k, v) in map {
                if v.is_null() {
                    continue;
                }
                inline.insert(k, json_to_toml_value(v, k)?);
            }
            Ok(TomlValue::InlineTable(inline))
        }
    }
}

fn atomic_write(target: &Path, bytes: &[u8]) -> Result<(), ConfigError> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let file_name = target.file_name().and_then(|n| n.to_str()).unwrap_or("tmp");
    let pid = std::process::id();
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));

    let write_res = (|| -> Result<(), ConfigError> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|source| ConfigError::Io {
                path: tmp_path.clone(),
                source,
            })?;
        file.write_all(bytes).map_err(|source| ConfigError::Io {
            path: tmp_path.clone(),
            source,
        })?;
        file.sync_all().map_err(|source| ConfigError::Io {
            path: tmp_path.clone(),
            source,
        })?;
        drop(file);

        fs::rename(&tmp_path, target).map_err(|source| ConfigError::Io {
            path: target.to_path_buf(),
            source,
        })?;

        if let Ok(dir_handle) = File::open(parent) {
            let _ = dir_handle.sync_all();
        }
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}
