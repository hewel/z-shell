use serde_json::{Map as JsonMap, Value as JsonValue, json};
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::symlink;
use tempfile::TempDir;
use z_shell_config::{
    BarPluginInstance, BarPluginSlot, BarPosition, BarStyle, ClipboardSettings,
    ClipboardShutdownPolicy, ConfigError, ConfigStore, DEFAULT_HISTORY_MAX_ENTRIES,
    HistoryPersistenceSettings, MAX_CLIPBOARD_EXCLUDED_APP_LEN, MAX_CLIPBOARD_EXCLUDED_APPS,
    MAX_CLIPBOARD_MAX_AGE_MINUTES, MAX_HISTORY_ENTRIES_LIMIT, MotionScheme, PathError,
    PublicSettingsSummary, ShellPaths, TrayDefaultAction, TrayItemRule, UserSettings,
    default_clipboard_excluded_apps,
};
use z_shell_protocol::PluginId;

fn test_store() -> (TempDir, ConfigStore) {
    let dir = TempDir::new().expect("tempdir");
    let r = dir.path();
    let paths = ShellPaths::from_roots(
        r.join("config"),
        r.join("state"),
        r.join("runtime"),
        r.join("runtime/bus.sock"),
    );
    (dir, ConfigStore::new(paths))
}

fn patch(store: &ConfigStore, v: JsonValue) -> Result<UserSettings, ConfigError> {
    let map: JsonMap<String, JsonValue> = serde_json::from_value(v).expect("json object");
    store.patch_settings(&map)
}

#[test]
fn theme_patch_validates_before_persisting_and_null_restores_builtin() {
    let (_dir, store) = test_store();
    for id in ["a", "0_-b", &"x".repeat(64)] {
        patch(&store, json!({"theme":{"user_theme":id}})).unwrap();
        assert_eq!(
            store.load_settings().unwrap().theme.user_theme.as_deref(),
            Some(id)
        );
    }
    for id in [
        "",
        "default",
        "builtin",
        "A",
        "-a",
        "b_",
        "../x",
        "é",
        &"a".repeat(65),
    ] {
        assert!(
            patch(&store, json!({"theme":{"user_theme":id}})).is_err(),
            "{id}"
        );
    }
    assert_eq!(
        store.load_settings().unwrap().theme.user_theme,
        Some("x".repeat(64))
    );
    patch(&store, json!({"theme":{"user_theme":null}})).unwrap();
    assert!(store.load_settings().unwrap().theme.user_theme.is_none());
}

#[test]
fn rejects_symlink_runtime_directory() {
    let dir = TempDir::new().unwrap();
    let real = dir.path().join("real");
    fs::create_dir_all(&real).unwrap();
    let link = dir.path().join("runtime-link");
    symlink(&real, &link).unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        link.clone(),
        link.join("bus.sock"),
    );
    assert!(matches!(
        paths.ensure_dirs(),
        Err(PathError::InsecureRuntimeDir { .. })
    ));
}

#[test]
fn rejects_invalid_settings_validation_cases() {
    let cases = [
        (
            "invalid seed_color",
            "[theme]\nseed_color = 'not-a-color'\n",
        ),
        ("bar.gaps out of range", "[bar]\ngaps = 999\n"),
        ("empty fallback_locker", "[idle]\nfallback_locker = []\n"),
        ("blank wallpaper dir", "[wallpaper]\ndirectories = [' ']\n"),
        (
            "slideshow_seconds > 86400",
            "[wallpaper]\nslideshow_seconds = 86401\n",
        ),
        (
            "duplicate idle rule names",
            "[[idle.rules]]\nname='a'\nenabled=true\ntimeout_seconds=300\naction='lock'\n\
             [[idle.rules]]\nname='a'\nenabled=true\ntimeout_seconds=360\naction='screen_off'\n",
        ),
        (
            "zero-timeout enabled idle rule",
            "[[idle.rules]]\nname='a'\nenabled=true\ntimeout_seconds=0\naction='lock'\n",
        ),
        (
            "clipboard max_entries = 0",
            "[clipboard]\nmax_entries = 0\n",
        ),
        (
            "clipboard max_entries = 501",
            "[clipboard]\nmax_entries = 501\n",
        ),
        (
            "notifications max_entries = 0",
            "[notifications]\nmax_entries = 0\n",
        ),
        (
            "notifications max_entries = 501",
            "[notifications]\nmax_entries = 501\n",
        ),
        ("blank tray rule key", "[bar.tray.rules]\n' ' = 'hide'\n"),
        (
            "duplicate plugin source ids",
            "[[plugins.sources]]\nid='d'\nname='A'\nkind='local_file'\nurl='/tmp/a.json'\n\
             [[plugins.sources]]\nid='d'\nname='B'\nkind='local_file'\nurl='/tmp/b.json'\n",
        ),
        (
            "invalid plugin source id",
            "[[plugins.sources]]\nid='Bad/Slug'\nname='B'\nkind='local_file'\nurl='/tmp/a.json'\n",
        ),
        (
            "git traversal index_path",
            "[[plugins.sources]]\nid='g'\nname='G'\nkind='git_json'\n\
             url='https://git.example.invalid/cat.git'\nindex_path='../escape.json'\n",
        ),
        (
            "invalid bar instance id",
            "[bar.plugins]\nright=[{entry='z-shell/ai-usage:bar-quota',instance='Bad/Inst'}]\n",
        ),
        (
            "duplicate bar instance across zones",
            "[bar.plugins]\n\
             left=[{entry='z-shell/ai-usage:bar-quota',instance='dup',output='DP-1'}]\n\
             right=[{entry='z-shell/ai-usage:bar-quota',instance='dup',output='DP-1'}]\n",
        ),
    ];
    for (label, raw) in cases {
        let parsed: UserSettings = toml::from_str(raw).unwrap_or_else(|e| panic!("{label}: {e}"));
        assert!(
            parsed.validate().is_err(),
            "expected validation error for {label}"
        );
    }
}

#[test]
fn clipboard_defaults_are_omitted_from_settings_and_public_summary() {
    let defaults: UserSettings = toml::from_str("").unwrap();
    assert_eq!(
        defaults.clipboard.persistence_settings(),
        HistoryPersistenceSettings {
            persist_history: true,
            max_entries: DEFAULT_HISTORY_MAX_ENTRIES,
        }
    );
    assert_eq!(defaults.clipboard.max_age_minutes, 0);
    assert_eq!(
        defaults.clipboard.on_shutdown,
        ClipboardShutdownPolicy::KeepAll
    );
    assert_eq!(
        defaults.clipboard.excluded_apps,
        [
            "org.keepassxc.KeePassXC",
            "KeePassXC",
            "Bitwarden",
            "1Password",
            "org.gnome.World.Secrets",
            "gcr-prompter",
        ]
    );
    assert!(!toml::to_string(&defaults).unwrap().contains("[clipboard]"));
    let summary = serde_json::to_value(defaults.public_summary()).unwrap();
    assert!(summary.get("clipboard").is_none());
    let decoded: PublicSettingsSummary = serde_json::from_value(summary).unwrap();
    assert_eq!(decoded.clipboard, defaults.clipboard);

    let legacy: UserSettings = toml::from_str("[clipboard]\npersist_history = false\n").unwrap();
    let serialized: toml::Value = toml::from_str(&toml::to_string(&legacy).unwrap()).unwrap();
    let rolled_back: HistoryPersistenceSettings =
        serialized["clipboard"].clone().try_into().unwrap();
    assert!(!rolled_back.persist_history);
    assert_eq!(
        legacy.clipboard.excluded_apps,
        defaults.clipboard.excluded_apps
    );
}

#[test]
fn validates_clipboard_retention_and_app_id_boundaries() {
    let max_app = "é".repeat(MAX_CLIPBOARD_EXCLUDED_APP_LEN / "é".len());
    let mut settings = UserSettings {
        clipboard: ClipboardSettings {
            max_entries: MAX_HISTORY_ENTRIES_LIMIT,
            max_age_minutes: MAX_CLIPBOARD_MAX_AGE_MINUTES,
            excluded_apps: vec![max_app.clone(); MAX_CLIPBOARD_EXCLUDED_APPS],
            ..ClipboardSettings::default()
        },
        ..UserSettings::default()
    };
    settings.validate().unwrap();
    settings.clipboard.max_age_minutes += 1;
    assert!(
        settings
            .validate()
            .unwrap_err()
            .contains("clipboard.max_age_minutes")
    );
    settings.clipboard.max_age_minutes = 0;
    settings.clipboard.max_entries = 1;
    settings.validate().unwrap();

    settings.clipboard.excluded_apps.push(max_app.clone());
    assert!(
        settings
            .validate()
            .unwrap_err()
            .contains("clipboard.excluded_apps")
    );
    for invalid in [
        String::new(),
        " \u{2003} ".into(),
        "app\u{7f}id".into(),
        max_app + "x",
    ] {
        settings.clipboard.excluded_apps = vec![invalid];
        assert!(
            settings
                .validate()
                .unwrap_err()
                .contains("clipboard.excluded_apps")
        );
    }
}

#[test]
fn clipboard_patch_prunes_defaults_for_rollback_without_removing_legacy_keys() {
    let (_dir, store) = test_store();
    let initial = patch(
        &store,
        json!({
            "clipboard": {
                "persist_history": false,
                "max_entries": 250,
                "max_age_minutes": 60,
                "on_shutdown": "keep_pinned_and_tagged",
                "excluded_apps": [],
            }
        }),
    )
    .unwrap();
    assert_eq!(store.load_settings().unwrap().clipboard, initial.clipboard);
    assert!(initial.clipboard.excluded_apps.is_empty());
    assert_eq!(
        initial.clipboard.on_shutdown,
        ClipboardShutdownPolicy::KeepPinnedAndTagged
    );
    assert_eq!(initial.clipboard.max_age_minutes, 60);

    let reset = patch(
        &store,
        json!({
            "clipboard": {
                "max_age_minutes": 0,
                "on_shutdown": "keep_all",
                "excluded_apps": default_clipboard_excluded_apps(),
            },
        }),
    )
    .unwrap();
    assert_eq!(
        reset.clipboard,
        ClipboardSettings {
            persist_history: false,
            max_entries: 250,
            ..ClipboardSettings::default()
        }
    );
    let path = store.paths().settings_file();
    let disk: toml::Value = toml::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    let rolled_back: HistoryPersistenceSettings = disk["clipboard"].clone().try_into().unwrap();
    assert_eq!(rolled_back, reset.clipboard.persistence_settings());

    patch(
        &store,
        json!({
            "clipboard": { "persist_history": null, "max_entries": null, "on_shutdown": "keep_all" }
        }),
    )
    .unwrap();
    let disk: toml::Value = toml::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    assert!(disk.get("clipboard").is_none());
}

#[test]
fn patches_settings_preserving_comments_atomicity_redaction_and_idle_rule_semantics() {
    let (_dir, store) = test_store();
    store.paths().ensure_dirs().unwrap();
    let path = store.paths().settings_file();
    fs::write(
        &path,
        r##"# User top-level comment
[bar]
# Keep my bar comment
position = "top" # inline comment
gaps = 14
[bar.plugins]
right = [{ entry = "z-shell/ai-usage:bar-quota", instance = "primary", output = "DP-1", settings = { compact = true, api_token = "bar-secret" } }]
[theme]
mode = "dark"
seed_color = "#A6C8FF"
"##,
    )
    .unwrap();

    let committed = patch(
        &store,
        json!({
            "bar": { "style": "floating", "gaps": 10 },
            "theme": { "motion_scheme": "expressive", "backdrop_blur": true, "seed_color": null },
            "clipboard": { "persist_history": false, "max_entries": 250 },
            "idle": { "rules": [] }
        }),
    )
    .unwrap();
    assert_eq!(committed.bar.style, BarStyle::Floating);
    assert_eq!(committed.bar.gaps, 10);
    assert_eq!(committed.bar.position, BarPosition::Top);
    assert_eq!(committed.theme.motion_scheme, MotionScheme::Expressive);
    assert!(committed.theme.backdrop_blur && committed.theme.seed_color.is_none());
    assert!(!committed.clipboard.persist_history && committed.clipboard.max_entries == 250);
    assert_eq!(committed.idle.rules, Some(Vec::new()));
    assert_eq!(store.load_settings().unwrap().idle.rules, Some(Vec::new()));

    let on_disk = fs::read_to_string(&path).unwrap();
    for c in [
        "# User top-level comment",
        "# Keep my bar comment",
        "# inline comment",
    ] {
        assert!(on_disk.contains(c), "missing {c} in:\n{on_disk}");
    }
    assert!(!on_disk.contains("seed_color"));

    // idle.rules = null removes key and restores None (built-in presets).
    assert_eq!(
        patch(&store, json!({ "idle": { "rules": null } }))
            .unwrap()
            .idle
            .rules,
        None
    );
    let snapshot = fs::read_to_string(&path).unwrap();

    // Validation failures and direct plugin_settings writes fail atomically without mutating disk.
    for bad in [
        json!({ "bar": { "gaps": 999 } }),
        json!({ "plugin_settings": { "z-shell/ai-usage": { "token": "secret" } } }),
    ] {
        assert!(matches!(
            patch(&store, bad),
            Err(ConfigError::Validation(_))
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), snapshot);
    }

    let plugin_id = PluginId::try_new("z-shell/ai-usage").unwrap();
    let plugin_patch: JsonMap<String, JsonValue> = serde_json::from_value(json!({
        "refresh_seconds": 120,
        "secret_token": "do-not-broadcast"
    }))
    .unwrap();
    let with_plugin = store
        .patch_plugin_settings(&plugin_id, &plugin_patch)
        .unwrap();
    assert_eq!(
        with_plugin.plugin_settings[&plugin_id]["refresh_seconds"].as_integer(),
        Some(120)
    );
    assert!(
        fs::read_to_string(&path)
            .unwrap()
            .contains("# User top-level comment")
    );

    // Public summary redacts both plugin_settings and BarPluginInstance::settings.
    let summary = with_plugin.public_summary();
    assert_eq!(summary.configured_plugins, vec![plugin_id]);
    assert!(matches!(
        &summary.bar.plugins.right[0],
        BarPluginSlot::Instance(inst) if inst.settings.is_empty()
    ));
    let json_text = serde_json::to_string(&summary).unwrap();
    assert!(!json_text.contains("do-not-broadcast") && !json_text.contains("bar-secret"));
}

#[test]
fn omits_default_bar_and_notification_sections_for_rollback_and_persists_non_defaults() {
    let (_dir, store) = test_store();

    let defaults = UserSettings::default();
    let toml_text = toml::to_string_pretty(&defaults).unwrap();
    assert!(!toml_text.contains("tray") && !toml_text.contains("workspace_numbers"));
    let def_json = serde_json::to_value(defaults.public_summary()).unwrap();
    assert!(def_json["bar"].get("tray").is_none());
    assert!(def_json["bar"].get("workspace_numbers").is_none());
    assert!(!toml_text.contains("workspace_style"));
    assert!(def_json["bar"].get("workspace_style").is_none());
    assert!(!toml_text.contains("workspace_direction"));
    assert!(def_json["bar"].get("workspace_direction").is_none());

    // Non-default bar.tray, bar.workspace_numbers, and notification toast fields survive save/reload
    // even when notification history stays at defaults (skip_serializing_if guard).
    let patched = patch(
        &store,
        json!({
            "bar": {
                "workspace_numbers": false,
                "tray": { "default_action": "collapse", "rules": { "discord": "hide", "nm-applet": "show" } }
            },
            "notifications": { "output": "DP-9", "show_over_fullscreen": "all", "position": "top-right" }
        }),
    )
    .unwrap();
    store.save_settings(&patched).unwrap();

    let reloaded = store.load_settings().unwrap();
    assert!(!reloaded.bar.workspace_numbers);
    assert_eq!(
        reloaded.bar.tray.default_action,
        TrayDefaultAction::Collapse
    );
    assert_eq!(
        reloaded.bar.tray.rules.get("discord"),
        Some(&TrayItemRule::Hide)
    );
    assert_eq!(
        reloaded.bar.tray.rules.get("nm-applet"),
        Some(&TrayItemRule::Show)
    );
    let summary = reloaded.public_summary();
    assert_eq!(
        json!(summary.notifications),
        json!({
            "persist_history": true,
            "max_entries": 100,
            "output": "DP-9",
            "show_over_fullscreen": "all",
            "position": "top-right"
        })
    );
    assert_eq!(
        serde_json::to_value(&summary).unwrap()["bar"]["workspace_numbers"],
        json!(false)
    );

    let reset = patch(
        &store,
        json!({
            "bar": {
                "workspace_numbers": true,
                "tray": { "default_action": "show", "rules": { "discord": null, "nm-applet": null } }
            }
        }),
    )
    .unwrap();
    assert!(reset.bar.tray.is_default());
    let reset_json = serde_json::to_value(reset.public_summary()).unwrap();
    assert!(reset_json["bar"].get("tray").is_none());
    assert!(reset_json["bar"].get("workspace_numbers").is_none());
}

#[test]
fn workspace_style_survives_edge_changes_and_resets_to_the_legacy_list() {
    let (_dir, store) = test_store();
    patch(
        &store,
        json!({ "bar": { "workspace_direction": "horizontal" } }),
    )
    .unwrap();
    for style in ["rail", "stack"] {
        patch(&store, json!({ "bar": { "workspace_style": style } })).unwrap();
        patch(&store, json!({ "bar": { "position": "left" } })).unwrap();
        assert!(patch(&store, json!({ "bar": { "workspace_style": "grid" } })).is_err());
        let settings = store.load_settings().unwrap();
        assert_eq!(
            json!(settings.public_summary())["bar"]["workspace_style"],
            style
        );
        assert_eq!(
            json!(settings.public_summary())["bar"]["workspace_direction"],
            "horizontal"
        );
        patch(&store, json!({ "bar": { "position": "top" } })).unwrap();
    }
    patch(&store, json!({ "bar": { "workspace_style": null } })).unwrap();
    let settings = store.load_settings().unwrap();
    assert_eq!(
        settings.bar.workspace_style,
        z_shell_config::WorkspaceStyle::List
    );
    assert_eq!(
        settings.bar.workspace_direction,
        z_shell_config::WorkspaceDirection::Horizontal
    );
    patch(&store, json!({ "bar": { "workspace_direction": null } })).unwrap();
    assert_eq!(
        store.load_settings().unwrap().bar.workspace_direction,
        z_shell_config::WorkspaceDirection::Vertical
    );
    assert!(
        !fs::read_to_string(store.paths().settings_file())
            .unwrap()
            .contains("workspace_style")
    );
}

#[test]
fn bar_plugin_layout_patches_preserve_private_settings_for_regular_and_inline_tables() {
    let (_dir, store) = test_store();
    store.paths().ensure_dirs().unwrap();
    let path = store.paths().settings_file();
    let entry = "acme/weather:widget";
    fs::write(
        &path,
        r#"# My shell settings
[bar]
gaps = 12 # Keep this spacing

# Widget placements
[bar.plugins]
left = [] # Leading zone
right = [
  { entry = "acme/weather:widget", instance = "work", output = "DP-1", settings = { api_token = "secret-token", units = "metric" } },
  { entry = "acme/weather:widget", instance = "default", settings = { units = "imperial" } }
]
"#,
    )
    .unwrap();

    let patch_plugins = |p: JsonValue| patch(&store, json!({ "bar": { "plugins": p } })).unwrap();
    let mut work_rule = json!({ "entry": entry, "instance": "work", "output": "DP-1" });
    let moved =
        patch_plugins(json!({ "left": [work_rule], "center": [], "right": [entry], "hidden": [] }));
    let raw = fs::read_to_string(&path).unwrap();
    for c in [
        "# My shell settings",
        "# Keep this spacing",
        "# Widget placements",
        "# Leading zone",
    ] {
        assert!(raw.contains(c), "missing {c}");
    }

    let mut work = BarPluginInstance {
        entry: entry.parse().unwrap(),
        instance: "work".into(),
        output: Some("DP-1".into()),
        settings: BTreeMap::from([
            ("api_token".into(), toml::Value::from("secret-token")),
            ("units".into(), toml::Value::from("metric")),
        ]),
    };
    let default_slot = BarPluginSlot::Instance(BarPluginInstance {
        entry: entry.parse().unwrap(),
        instance: "default".into(),
        output: None,
        settings: BTreeMap::from([("units".into(), toml::Value::from("imperial"))]),
    });
    assert_eq!(
        moved.bar.plugins.left,
        [BarPluginSlot::Instance(work.clone())]
    );
    assert_eq!(moved.bar.plugins.right, std::slice::from_ref(&default_slot));

    // Empty settings object from redacted client preserves private settings; non-empty replaces; null clears.
    work_rule["settings"] = json!({});
    let hidden = patch_plugins(json!({ "left": [], "hidden": [work_rule] }));
    assert!(hidden.bar.plugins.left.is_empty());
    assert_eq!(
        hidden.bar.plugins.hidden,
        [BarPluginSlot::Instance(work.clone())]
    );

    work_rule["settings"] = json!({ "units": "customary" });
    work.settings = BTreeMap::from([("units".into(), toml::Value::from("customary"))]);
    assert_eq!(
        patch_plugins(json!({ "hidden": [work_rule] }))
            .bar
            .plugins
            .hidden,
        [BarPluginSlot::Instance(work)]
    );

    patch_plugins(JsonValue::Null);
    assert_eq!(
        store.load_settings().unwrap().bar.plugins,
        Default::default()
    );
    assert!(
        fs::read_to_string(&path)
            .unwrap()
            .contains("# Keep this spacing")
    );

    // Inline `[bar] plugins = { ... }` tables also preserve private settings and comments.
    fs::write(
        &path,
        "[bar]\nplugins = { center = [\"acme/clock:widget\"], right = [{ entry = \"acme/weather:widget\", instance = \"default\", output = \"DP-1\", settings = { api_token = \"secret-token\" } }] } # Keep widget placements\n",
    )
    .unwrap();
    patch_plugins(
        json!({ "right": [], "hidden": [{ "entry": entry, "instance": "default", "output": "DP-1" }] }),
    );
    let layout = store.load_settings().unwrap().bar.plugins;
    assert!(layout.right.is_empty());
    assert_eq!(
        layout.center,
        [BarPluginSlot::Entry("acme/clock:widget".parse().unwrap())]
    );
    assert_eq!(
        layout.hidden,
        [BarPluginSlot::Instance(BarPluginInstance {
            entry: entry.parse().unwrap(),
            instance: "default".into(),
            output: Some("DP-1".into()),
            settings: BTreeMap::from([("api_token".into(), toml::Value::from("secret-token"))]),
        })]
    );
    assert!(
        fs::read_to_string(&path)
            .unwrap()
            .contains("# Keep widget placements")
    );
}

#[test]
fn bar_layout_round_trips_empty_mixed_and_object_arrays_without_exposing_private_rules() {
    let (_dir, store) = test_store();
    store.paths().ensure_dirs().unwrap();
    let path = store.paths().settings_file();
    let legacy = r#"# Keep my setup
[bar]
gaps = 10 # Keep this comment
[bar.plugins]
right = [{entry = "acme/weather:widget", instance = "default", settings = { api_token = "private-token", reset_at = 12:34:56 }}]
"#;
    fs::write(&path, legacy).unwrap();
    let initial = store.load_settings().unwrap();
    assert!(initial.bar.layout.is_none());
    assert!(!initial.desktop_widgets.enabled);
    assert_eq!(fs::read_to_string(&path).unwrap(), legacy);
    let initial_summary = serde_json::to_value(initial.public_summary()).unwrap();
    assert!(initial_summary["bar"].get("layout").is_none());
    assert!(initial_summary.get("desktop_widgets").is_none());

    let layout = patch(&store, json!({"bar": {
        "plugins": { "left": ["acme/weather:widget"], "right": [] },
        "layout": {
            "left": ["launcher", "plugin:acme/weather:widget", "blank_spacer", {"kind": "blank_spacer", "width": 12}],
            "center": [],
            "right": [{"kind": "blank_spacer", "width": 48}, {"kind": "blank_spacer"}]
        }
    }})).unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.contains("# Keep my setup") && raw.contains("# Keep this comment"));
    assert!(raw.contains("[[bar.layout.right]]") && raw.contains("center = []"));
    assert_eq!(store.load_settings().unwrap(), layout);
    assert_eq!(initial.bar.plugins.right, layout.bar.plugins.left);
    let public = serde_json::to_value(layout.public_summary()).unwrap();
    assert_eq!(public["bar"]["layout"]["left"][2]["width"], 24);
    assert!(!public.to_string().contains("private-token"));
    assert!(!public.to_string().contains("reset_at"));

    store.save_settings(&layout).unwrap();
    assert_eq!(store.load_settings().unwrap(), layout);
    let reset = patch(&store, json!({"bar": {"layout": null}})).unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("bar.layout") && !raw.contains("desktop_widgets"));
    assert_eq!(reset.bar.plugins, layout.bar.plugins);
}

#[test]
fn invalid_bar_layout_does_not_overwrite_the_committed_file() {
    let (_dir, store) = test_store();
    patch(
        &store,
        json!({"bar": {"layout": {"left": [], "center": [], "right": []}}}),
    )
    .unwrap();
    assert!(
        store
            .load_settings()
            .unwrap()
            .bar
            .layout
            .unwrap()
            .left
            .is_empty()
    );
    let path = store.paths().settings_file();
    let before = fs::read_to_string(&path).unwrap();
    for invalid in [
        json!({"left": ["clock"], "center": ["clock"]}),
        json!({"left": ["plugin:acme/weather:widget"], "center": [{"plugin": "acme/weather:widget", "instance": "default"}]}),
        json!({"left": [{"plugin": "acme/weather:widget", "instance": "-work"}]}),
        json!({"left": [{"plugin": "acme/weather:widget", "instance": "work", "output": "DP/1"}]}),
        json!({"left": [{"plugin": "acme/weather:widget", "instance": "work", "settings": null}]}),
        json!({"left": [{"plugin": "acme/weather:widget", "instance": "work", "settings": {"token": "private"}}]}),
        json!({"left": ["plugin:malformed"]}),
        json!({"left": ["unknown"]}),
        json!({"left": [{"kind": "separator", "width": 24}]}),
        json!({"left": [{"kind": "blank_spacer", "width": "24"}]}),
        json!({"left": [{"kind": "blank_spacer", "width": 24.0}]}),
        json!({"left": [{"kind": "blank_spacer", "width": 18}]}),
        json!({"left": null}),
        json!({"hidden": []}),
    ] {
        assert!(
            patch(&store, json!({"bar": {"layout": invalid}})).is_err(),
            "{invalid}"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), before);
    }
}

#[test]
fn design_patch_round_trips_legacy_overrides_and_undo() {
    let (_dir, store) = test_store();
    let legacy = patch(
        &store,
        json!({"desktop_widgets":{"outputs":{"DP-1":{"items":[]}}}}),
    )
    .unwrap();
    assert_eq!(
        legacy.desktop_widgets.layout_mode,
        z_shell_config::DesktopWidgetsLayoutMode::Classic
    );
    assert_eq!(legacy.desktop_widgets.outputs["DP-1"].bento_items, None);
    let tile = json!({"instance_id":"dial","content":"clock","face":"nothing:analog","x":8,"y":8,"w":4,"h":4});
    let design = json!({
        "theme":{"icon_pack":"nothing","shape_recipe":"circle","motion_profile":"mechanical"},
        "desktop_widgets":{"layout_mode":"bento","bento_items":[tile],"outputs":{"DP-2":{"bento_items":[]}}},
        "quick_settings":{"layout":"bento","tiles":[{"id":"keep-awake","x":0,"y":6,"w":4,"h":2}]},
        "lock":{"clock_face":"analog","widgets":["weather","media","date","battery"]}
    });
    let applied = patch(&store, design.clone()).unwrap();
    assert_eq!(store.load_settings().unwrap(), applied);
    let summary = serde_json::to_value(applied.public_summary()).unwrap();
    assert_eq!(
        summary["desktop_widgets"]["outputs"]["DP-2"]["bento_items"],
        json!([])
    );
    assert_eq!(
        summary["desktop_widgets"]["bento_items"][0]["face"],
        "nothing:analog"
    );
    assert_eq!(summary["quick_settings"]["tiles"][0]["id"], "keep-awake");
    assert_eq!(summary["lock"]["clock_face"], "analog");
    assert_eq!(summary["theme"]["motion_profile"], "mechanical");
    let mut invalid = design;
    invalid["theme"]["icon_pack"] = json!("tabler");
    invalid["lock"]["widgets"] = json!(["date", "date"]);
    assert!(patch(&store, invalid).is_err());
    assert_eq!(store.load_settings().unwrap(), applied);
    let restored = patch(
        &store,
        json!({
            "theme":{"icon_pack":null,"shape_recipe":null,"motion_profile":null},
            "desktop_widgets":{"layout_mode":null,"bento_items":null,"outputs":{"DP-2":null}},
            "quick_settings":{"layout":null,"tiles":null},
            "lock":{"clock_face":null,"widgets":null}
        }),
    )
    .unwrap();
    assert_eq!(restored, legacy);
    let summary = serde_json::to_value(restored.public_summary()).unwrap();
    assert!(summary.get("lock").is_none() && summary.get("quick_settings").is_none());
}

#[test]
fn invalid_grids_are_rejected_even_when_inactive() {
    let (_dir, store) = test_store();
    let tile = |id: &str, x, y| json!({"instance_id":id,"content":"clock","x":x,"y":y,"w":2,"h":2});
    let quick = |id: &str, x, y| json!({"id":id,"x":x,"y":y,"w":2,"h":2});
    for items in [
        json!([tile("a", 0, 0), tile("b", 1, 1)]),
        json!([tile("a", 0, 0), tile("a", 2, 0)]),
        json!([tile("a", 255, 0)]),
        json!([tile("a", 0, 11)]),
        json!([tile("A", 0, 0)]),
    ] {
        assert!(patch(&store, json!({"desktop_widgets":{"bento_items":items}})).is_err());
        assert!(
            patch(
                &store,
                json!({"desktop_widgets":{"outputs":{"DP-1":{"items":[],"bento_items":items}}}})
            )
            .is_err()
        );
    }
    let mut items: Vec<_> = (0..49).map(|i| json!({"instance_id":i.to_string(),"content":"battery","x":i%12,"y":i/12,"w":1,"h":1})).collect();
    assert!(patch(&store, json!({"desktop_widgets":{"bento_items":items}})).is_err());
    items.pop();
    patch(&store, json!({"desktop_widgets":{"bento_items":items}})).unwrap();
    for (key, value) in [
        ("asset", json!("../file")),
        ("face", json!("bad face")),
        ("face", JsonValue::Null),
        ("w", json!(0)),
        ("h", json!(5)),
    ] {
        let mut item = tile("a", 0, 0);
        item[key] = value;
        assert!(patch(&store, json!({"desktop_widgets":{"bento_items":[item]}})).is_err());
    }
    for tiles in [
        json!([quick("wifi", 0, 0), quick("dnd", 1, 1)]),
        json!([quick("wifi", 0, 0), quick("wifi", 2, 0)]),
        json!([quick("wifi", 3, 0)]),
        json!([quick("wifi", 0, 7)]),
        json!([{"id":"wifi","x":0,"y":0,"w":1,"h":3}]),
        json!([{"id":"wifi","x":0,"y":0,"w":1,"h":1,"face":null}]),
    ] {
        assert!(patch(&store, json!({"quick_settings":{"tiles":tiles}})).is_err());
    }
    assert!(patch(&store, json!({"theme":{"icon_pack":"Upper"}})).is_err());
    assert!(patch(&store, json!({"lock":{"clock_face":"plugin:clock"}})).is_err());
    assert!(
        patch(
            &store,
            json!({"lock":{"widgets":["date","battery","media","weather","date"]}})
        )
        .is_err()
    );
}

#[test]
fn desktop_widget_overrides_replace_inherited_cells_and_invalid_patches_are_atomic() {
    let (_dir, store) = test_store();
    let left = |id: &str, row, col| json!({"id": id, "side": "left", "row": row, "col": col});
    let settings = patch(
        &store,
        json!({"desktop_widgets": {
            "enabled": true, "material": "frosted",
            "items": [left("quick-tasks", 31, 0), left("ai-quota", 0, 0), left("keep-awake", 0, 1)],
            "outputs": {"DP-2": {"items": []}, "DP-3": {"items": [left("quick-tasks", 0, 0)]}}
        }}),
    )
    .unwrap();
    assert_eq!(settings, store.load_settings().unwrap());
    assert!(settings.desktop_widgets.outputs["DP-2"].items.is_empty());
    assert_eq!(settings.desktop_widgets.outputs["DP-3"].items[0].row, 0);
    let path = store.paths().settings_file();
    let before = fs::read_to_string(&path).unwrap();
    for invalid in [
        json!({"items": [left("quick-tasks", 0, 0), left("keep-awake", 0, 1)]}),
        json!({"items": [left("ai-quota", 0, 0), left("ai-quota", 1, 1)]}),
        json!({"items": [left("quick-tasks", 1, 1)]}),
        json!({"items": [left("keep-awake", 32, 0)]}),
        json!({"items": [left("keep-awake", -1, 0)]}),
        json!({"items": [left("keep-awake", 2, 2)]}),
        json!({"material": "opaque"}),
        json!({"outputs": {"": {"items": []}}}),
        json!({"outputs": {"DP/3": {"items": []}}}),
        json!({"outputs": {"DP-4": {}}}),
        json!({"outputs": {"DP-3": {"items": [left("unknown", 0, 0)]}}}),
    ] {
        assert!(
            patch(&store, json!({"desktop_widgets": invalid})).is_err(),
            "{invalid}"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), before);
    }
    let inherited = patch(
        &store,
        json!({"desktop_widgets": {"outputs": {"DP-2": null}}}),
    )
    .unwrap();
    assert!(!inherited.desktop_widgets.outputs.contains_key("DP-2"));
    assert_eq!(
        inherited.desktop_widgets.items,
        settings.desktop_widgets.items
    );
    assert_eq!(
        inherited.desktop_widgets.outputs["DP-3"],
        settings.desktop_widgets.outputs["DP-3"]
    );
}

#[test]
fn edits_inline_layout_tables_without_discarding_sibling_zones_or_comments() {
    let (_dir, store) = test_store();
    store.paths().ensure_dirs().unwrap();
    let path = store.paths().settings_file();
    fs::write(&path, "desktop_widgets = { enabled = true, outputs = { DP-2 = { items = [] } } } # widgets\n[bar]\nlayout = { left = [\"launcher\"], center = [\"clock\"], right = [] } # layout\n").unwrap();
    let edited = patch(
        &store,
        json!({
            "bar": {"layout": {"right": [{"kind": "blank_spacer", "width": 48}]}},
            "desktop_widgets": {"outputs": {"DP-2": null, "DP-3": {"items": []}}}
        }),
    )
    .unwrap();
    assert_eq!(edited, store.load_settings().unwrap());
    let layout = edited.bar.layout.unwrap();
    assert_eq!(
        layout.center,
        [z_shell_config::BarLayoutItem::Builtin(
            z_shell_config::BarBuiltin::Clock
        )]
    );
    assert_eq!(
        layout.right,
        [z_shell_config::BarLayoutItem::BlankSpacer(
            z_shell_config::SpacerWidth::Px48
        )]
    );
    assert!(edited.desktop_widgets.outputs["DP-3"].items.is_empty());
    assert!(!edited.desktop_widgets.outputs.contains_key("DP-2"));
    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.contains("# widgets") && raw.contains("# layout"));
}
