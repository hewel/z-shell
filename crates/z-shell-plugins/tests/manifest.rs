use std::fs;
use std::os::unix::fs::symlink;

use tempfile::{TempDir, tempdir};
use toml::{Table, Value};
use z_shell_plugins::Manifest;
use z_shell_protocol::PluginEntryKind;

const HEADER: &str = r#"
id = "z-shell/example"
name = "Example"
version = "1.2.3"
plugin_api = 1
"#;

fn fixture(body: &str) -> TempDir {
    let root = tempdir().unwrap();
    fs::write(root.path().join("plugin.toml"), format!("{HEADER}\n{body}")).unwrap();
    fs::write(root.path().join("main.tsx"), "throw 'not executed';").unwrap();
    root
}

#[test]
fn reads_metadata_and_all_seven_entry_kinds_statically() {
    let root = fixture(
        r#"
author = "Example Author"
description = "A statically parsed plugin"
dependencies = ["tool"]

[host_capabilities]
commands = ["tool", "/usr/bin/other"]
image_prefixes = ["/", "/opt/example/images", "$XDG_RUNTIME_DIR/z-shell/media", "$XDG_DATA_HOME/icons"]
unix_sockets = ["/run/example.sock", "$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock", "$HOME/.cache/$WAYLAND_DISPLAY"]
named_sockets = ["niri", "hyprland_ipc-1"]
shell_surfaces = true
control_channel = true

[bus_permissions]
topics_read = ["settings"]
topics_publish = ["plugin.z-shell.example.state"]
commands_register = ["plugin.z-shell.example.ping"]
inhibitors = true

[[widget]]
id = "bar-clock"
entry = "main.tsx"

[[shortcut]]
id = "toggle"
entry = "main.tsx"

[[panel]]
id = "details"
entry = "main.tsx"

[[service]]
id = "worker"
entry = "main.tsx"
title = "Worker"
description = "An example worker"

[[launcher_provider]]
id = "search"
entry = "main.tsx"

[[settings_page]]
id = "appearance"
entry = "main.tsx"

[[layer]]
id = "surface"
entry = "main.tsx"
"#,
    );
    let manifest = Manifest::load(root.path()).unwrap();
    assert_eq!(manifest.id.as_str(), "z-shell/example");
    assert_eq!(manifest.version, "1.2.3");
    assert_eq!(manifest.plugin_api, 1);
    assert_eq!(manifest.author.as_deref(), Some("Example Author"));
    assert_eq!(manifest.license, "MIT");
    assert_eq!(
        manifest.description.as_deref(),
        Some("A statically parsed plugin")
    );
    assert_eq!(manifest.dependencies, ["tool"]);
    assert_eq!(manifest.entries.len(), 7);
    for (id, kind) in [
        ("bar-clock", PluginEntryKind::Widget),
        ("toggle", PluginEntryKind::Shortcut),
        ("details", PluginEntryKind::Panel),
        ("worker", PluginEntryKind::Service),
        ("search", PluginEntryKind::LauncherProvider),
        ("appearance", PluginEntryKind::SettingsPage),
        ("surface", PluginEntryKind::Layer),
    ] {
        let entry = manifest
            .entries
            .iter()
            .find(|entry| entry.id.entry() == id)
            .unwrap();
        assert_eq!(entry.id.plugin().as_str(), "z-shell/example");
        assert_eq!(entry.kind, kind);
        if id == "worker" {
            assert_eq!(entry.title.as_deref(), Some("Worker"));
            assert_eq!(entry.description.as_deref(), Some("An example worker"));
        }
    }
    assert!(manifest.capabilities.host.image_prefixes.contains("/"));
    assert!(
        manifest
            .capabilities
            .host
            .image_prefixes
            .contains("$XDG_RUNTIME_DIR/z-shell/media")
    );
    assert!(
        manifest
            .capabilities
            .host
            .unix_sockets
            .contains("$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock")
    );
    assert!(manifest.capabilities.host.named_sockets.contains("niri"));
    assert!(manifest.capabilities.host.shell_surfaces);
    assert!(manifest.capabilities.bus.inhibitors);
    assert!(manifest.capabilities.bus.topics_read.contains("settings"));
    assert!(
        manifest
            .capabilities
            .bus
            .commands_register
            .contains("plugin.z-shell.example.ping")
    );
}

#[test]
fn rejects_session_lock_without_disclosing_the_manifest_source() {
    for key in ["session_lock", "sessionLock"] {
        let root = fixture(&format!("[host_capabilities]\n{key} = 'private-value'"));
        let error = Manifest::load(root.path()).unwrap_err();
        assert!(error.to_string().contains(key), "{error}");
        assert!(!error.to_string().contains("private-value"), "{error}");
        assert!(!format!("{error:?}").contains("private-value"), "{error:?}");
    }
}

#[test]
fn settings_overrides_are_scoped_validated_and_redacted() {
    let root = fixture(
        r#"
[[setting]]
key = "interval"
type = "integer"
default = 60
min = 30
max = 300

[[setting]]
key = "token"
type = "string"
default = "private-default"
secret = true

[[widget]]
id = "clock"
entry = "main.tsx"

[[widget.setting]]
key = "interval"
type = "number"
default = 1
min = 0.5
max = 2.5

[[widget.setting]]
key = "compact"
type = "boolean"
default = false

[[widget.setting]]
key = "password"
type = "string"
default = "entry-private-default"
secret = true
"#,
    );
    let manifest = Manifest::load(root.path()).unwrap();
    let entry = &manifest.entries[0];
    let overrides: Table = toml::from_str("interval = 30\ntoken = 'private-override'").unwrap();
    assert_eq!(
        manifest.public_settings(&overrides).unwrap(),
        Table::from_iter([("interval".to_owned(), Value::Integer(30))]),
    );
    let overrides: Table =
        toml::from_str("interval = 2.5\npassword = 'entry-private-override'").unwrap();
    let public = entry.public_settings(&overrides).unwrap();
    assert_eq!(public.len(), 2);
    assert_eq!(public["compact"], Value::Boolean(false));
    assert_eq!(public["interval"], Value::Float(2.5));
    assert!(!format!("{manifest:?}").contains("private-default"));

    for (overrides, expected) in [
        ("compact = true", "undeclared"),
        ("interval = 29", "minimum"),
        ("interval = 301", "maximum"),
        ("interval = 60.0", "integer"),
        ("token = ['private-invalid-override']", "string"),
    ] {
        let error = manifest
            .public_settings(&toml::from_str(overrides).unwrap())
            .unwrap_err()
            .to_string();
        assert!(error.contains("plugin"), "{error}");
        assert!(error.contains(expected), "{error}");
        assert!(!error.contains("private-invalid-override"), "{error}");
    }
    let error = entry
        .public_settings(&toml::from_str("token = 'private-value'").unwrap())
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("undeclared") && error.contains("token") && error.contains(":clock"),
        "{error}"
    );
    assert!(!error.contains("private-value"), "{error}");
}

#[test]
fn deprecated_niri_enable_chrome_blur_setting_is_dropped_while_other_undeclared_keys_fail() {
    let niri = tempdir().unwrap();
    fs::write(
        niri.path().join("plugin.toml"),
        r#"
id = "z-shell/niri"
name = "Niri"
version = "0.1.0"
plugin_api = 1

[[service]]
id = "service"
entry = "main.tsx"
title = "Niri"

[[setting]]
key = "disable_chrome_xray"
type = "boolean"
default = false
"#,
    )
    .unwrap();
    fs::write(niri.path().join("main.tsx"), "throw 'not executed';").unwrap();
    let niri_manifest = Manifest::load(niri.path()).unwrap();
    for raw in ["enable_chrome_blur = true", "enable_chrome_blur = false"] {
        let public = niri_manifest
            .public_settings(&toml::from_str(raw).unwrap())
            .expect("legacy enable_chrome_blur should be dropped cleanly for z-shell/niri");
        assert_eq!(public["disable_chrome_xray"], Value::Boolean(false));
        assert!(!public.contains_key("enable_chrome_blur"));
    }
    let err = niri_manifest
        .public_settings(&toml::from_str("enable_chrome_blur = true\nunknown_key = 1").unwrap())
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("undeclared") && err.contains("unknown_key"),
        "{err}"
    );

    let other = fixture(
        r#"
[[service]]
id = "service"
entry = "main.tsx"
title = "Other"
"#,
    );
    let other_manifest = Manifest::load(other.path()).unwrap();
    let other_err = other_manifest
        .public_settings(&toml::from_str("enable_chrome_blur = false").unwrap())
        .unwrap_err()
        .to_string();
    assert!(other_err.contains("undeclared"), "{other_err}");
}

#[test]
fn invalid_settings_declarations_are_rejected_without_leaking_values() {
    for (setting, expected) in [
        (
            "type = 'integer'\ndefault = 'private-default'\nsecret = true",
            "integer",
        ),
        ("type = 'number'\ndefault = nan", "finite"),
        (
            "type = 'string'\ndefault = 'private-default'\nmin = 0",
            "numeric",
        ),
        (
            "type = 'integer'\ndefault = 5\nmin = 10\nmax = 0",
            "minimum",
        ),
        (
            "type = 'integer'\ndefault = 9007199254740993\nmax = 9007199254740992.0",
            "maximum",
        ),
        (
            "type = 'string'\ndefault = 'private-default'\nmisspelled = true",
            "misspelled",
        ),
        (
            "type = 'string'\ndefault = 'private-default'\nsecret = 'private-flag'",
            "plugin.toml",
        ),
    ] {
        let root = fixture(&format!("[[setting]]\nkey = 'test'\n{setting}"));
        let error = Manifest::load(root.path()).unwrap_err().to_string();
        assert!(error.contains(expected), "{error}");
        assert!(!error.contains("private-"), "{error}");
    }
}

#[test]
fn validates_entry_identity_path_and_regular_file() {
    for (body, expected) in [
        ("[[widget]]\nid = 'bad/slug'\nentry = 'main.tsx'", "id"),
        (
            "[[widget]]\nid = 'same'\nentry = 'main.tsx'\n[[service]]\nid = 'same'\nentry = 'main.tsx'",
            "duplicate",
        ),
        (
            "[[service]]\nid = 'example'\nentry = '../main.tsx'",
            "relative",
        ),
        (
            "[[service]]\nid = 'example'\nentry = '/main.tsx'",
            "relative",
        ),
        (
            "[[service]]\nid = 'example'\nentry = 'missing.tsx'",
            "entry",
        ),
        (
            "[[service]]\nid = 'example'\nentry = 'subdir'",
            "regular file",
        ),
        (
            "[[service]]\nid = 'example'\nentry = 'main.tsx'\ntypo = true",
            "typo",
        ),
        (
            "[[misspelled_kind]]\nid = 'example'\nentry = 'main.tsx'",
            "misspelled_kind",
        ),
    ] {
        let root = fixture(body);
        fs::create_dir(root.path().join("subdir")).unwrap();
        let error = Manifest::load(root.path()).unwrap_err().to_string();
        assert!(error.contains(expected), "{error}");
    }
    let root = fixture("[[service]]\nid = 'example'\nentry = 'link.tsx'");
    symlink("main.tsx", root.path().join("link.tsx")).unwrap();
    assert!(Manifest::load(root.path()).is_ok());
}

#[test]
fn rejects_entry_symlinks_that_escape_the_canonical_root() {
    let root = fixture("[[service]]\nid = 'example'\nentry = 'link.tsx'");
    let outside = fixture("");
    symlink(
        outside.path().join("main.tsx"),
        root.path().join("link.tsx"),
    )
    .unwrap();
    let error = Manifest::load(root.path()).unwrap_err().to_string();
    assert!(error.contains("strictly inside"), "{error}");
}

#[test]
fn rejects_invalid_package_versions_api_levels_and_capability_declarations() {
    let root = fixture("");
    for (valid, invalid, expected) in [
        ("1.2.3", "1.2", "version"),
        ("1.2.3", "01.2.3", "version"),
        ("1.2.3", "1.2.3-rc.1", "version"),
        ("1.2.3", "1.2.3+build", "version"),
        ("plugin_api = 1", "plugin_api = 0", "plugin_api"),
        ("plugin_api = 1", "plugin_api = 3", "plugin_api"),
        ("z-shell/example", "Z-shell/example", "id"),
        ("Example", " ", "name"),
    ] {
        fs::write(
            root.path().join("plugin.toml"),
            HEADER.replace(valid, invalid),
        )
        .unwrap();
        let error = Manifest::load(root.path()).unwrap_err().to_string();
        assert!(error.contains(expected), "{error}");
    }
    for (body, expected) in [
        ("[host_capabilities]\ncommands = [' ']", "commands"),
        (
            "[host_capabilities]\nimage_prefixes = ['//var']",
            "image_prefixes",
        ),
        (
            "[host_capabilities]\nimage_prefixes = ['/var/../tmp']",
            "image_prefixes",
        ),
        (
            "[host_capabilities]\nimage_prefixes = ['/var/.']",
            "image_prefixes",
        ),
        (
            "[host_capabilities]\nimage_prefixes = ['/var/']",
            "image_prefixes",
        ),
        (
            "[host_capabilities]\nunix_sockets = ['relative.sock']",
            "unix_sockets",
        ),
        (
            "[host_capabilities]\nunix_sockets = ['/run/file\\name']",
            "unix_sockets",
        ),
        (
            "[host_capabilities]\nunix_sockets = ['$OTHER_VAR/z-shell.sock']",
            "unix_sockets",
        ),
        (
            "[host_capabilities]\nunix_sockets = ['$XDG_RUNTIME_DIR/../escape.sock']",
            "unix_sockets",
        ),
        (
            "[host_capabilities]\nunix_sockets = ['$XDG_RUNTIME_DIR/foo$BAR.sock']",
            "unix_sockets",
        ),
        (
            "[host_capabilities]\nimage_prefixes = ['$XDG_RUNTIME_DIR/']",
            "image_prefixes",
        ),
        (
            "[host_capabilities]\nnamed_sockets = ['1bad']",
            "named_sockets",
        ),
        (
            "[host_capabilities]\nnamed_sockets = ['bad name']",
            "named_sockets",
        ),
        (
            "[bus_permissions]\ntopics_publish = ['settings']",
            "topics_publish",
        ),
        (
            "[bus_permissions]\ncommands_register = ['other.example']",
            "commands_register",
        ),
    ] {
        let root = fixture(body);
        let error = Manifest::load(root.path()).unwrap_err().to_string();
        assert!(error.contains(expected), "{error}");
    }
}

#[test]
fn rejects_positional_tables_and_non_string_setting_types() {
    for body in [
        "host_capabilities = [[], [], [], false, false]",
        "bus_permissions = [[], [], [], false]",
        "widget = [['clock', 'main.tsx', 'Clock', 'Description', []]]",
        "setting = [['token', 'string', 'private-default', 1, 2, true]]",
        "[[setting]]\nkey = 'token'\ntype = { string = {} }\ndefault = 'private-default'",
        "[[setting]]\nkey = 'token'\ntype = 'private-unknown-type'\ndefault = 'private-default'",
    ] {
        let root = fixture(body);
        let error = Manifest::load(root.path()).unwrap_err();
        assert!(!error.to_string().contains("private-"), "{error}");
    }
}

#[test]
fn panel_width_tier_is_accepted_on_panel_and_rejected_elsewhere() {
    let root = fixture(
        r#"
[[panel]]
id = "compact-panel"
entry = "main.tsx"
width_tier = "compact"

[[panel]]
id = "standard-panel"
entry = "main.tsx"
"#,
    );
    let manifest = Manifest::load(root.path()).unwrap();
    let compact = manifest
        .entries
        .iter()
        .find(|entry| entry.id.entry() == "compact-panel")
        .unwrap();
    let standard = manifest
        .entries
        .iter()
        .find(|entry| entry.id.entry() == "standard-panel")
        .unwrap();
    assert_eq!(
        compact.width_tier,
        Some(z_shell_plugins::PanelWidthTier::Compact)
    );
    assert_eq!(standard.width_tier, None);

    for bad in [
        "[[widget]]\nid = 'w'\nentry = 'main.tsx'\nwidth_tier = 'compact'",
        "[[panel]]\nid = 'p'\nentry = 'main.tsx'\nwidth_tier = 'wide'",
    ] {
        let invalid = fixture(bad);
        assert!(
            Manifest::load(invalid.path()).is_err(),
            "expected error for:\n{bad}"
        );
    }
}

#[test]
fn shared_runtime_abi_enforces_major_exact_and_minor_upward_compatibility() {
    use z_shell_plugins::SharedRuntimeAbi;

    let v1_0: SharedRuntimeAbi = "1.0".parse().unwrap();
    let v1_1: SharedRuntimeAbi = "1.1".parse().unwrap();
    let v2_0: SharedRuntimeAbi = "2.0".parse().unwrap();

    assert!(v1_0.is_compatible_with_host(v1_0));
    assert!(v1_0.is_compatible_with_host(v1_1));
    assert!(!v1_1.is_compatible_with_host(v1_0));
    assert!(!v1_0.is_compatible_with_host(v2_0));
    assert!(!v2_0.is_compatible_with_host(v1_0));

    for bad in ["", "1", "01.0", "1.0.0", "1.a"] {
        assert!(
            bad.parse::<SharedRuntimeAbi>().is_err(),
            "expected ABI parse failure for {bad:?}"
        );
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn write_v2_bundle_files(root: &std::path::Path, with_css: bool) {
    fs::create_dir_all(root.join("src")).unwrap();
    fs::create_dir_all(root.join("dist/entries")).unwrap();
    fs::create_dir_all(root.join("assets")).unwrap();
    fs::write(root.join("src/service.ts"), "export default {};").unwrap();
    fs::write(root.join("src/widget.tsx"), "export default () => null;").unwrap();
    let svc = b"export default { setup() {} };\n";
    let wdg = b"export default function Widget() { return null; }\n";
    fs::write(root.join("dist/entries/poller.mjs"), svc).unwrap();
    fs::write(root.join("dist/entries/bar-temp.mjs"), wdg).unwrap();
    fs::write(root.join("assets/icon.svg"), "<svg/>").unwrap();
    let mut files = serde_json::Map::new();
    files.insert(
        "dist/entries/poller.mjs".to_owned(),
        serde_json::Value::String(sha256_hex(svc)),
    );
    files.insert(
        "dist/entries/bar-temp.mjs".to_owned(),
        serde_json::Value::String(sha256_hex(wdg)),
    );
    if with_css {
        fs::create_dir_all(root.join("dist/styles")).unwrap();
        let css = b".abc_badge { color: var(--color-primary); }\n";
        fs::write(root.join("dist/styles/plugin.css"), css).unwrap();
        files.insert(
            "dist/styles/plugin.css".to_owned(),
            serde_json::Value::String(sha256_hex(css)),
        );
    }
    let build_manifest = serde_json::json!({
        "schema_version": 1,
        "shared_runtime_abi": "1.0",
        "files": files
    });
    fs::write(
        root.join("dist/manifest.build.json"),
        serde_json::to_vec_pretty(&build_manifest).unwrap(),
    )
    .unwrap();
}

#[test]
fn loads_v2_prebuilt_manifest_with_optional_css_and_extended_capabilities() {
    use z_shell_plugins::{BarZone, SharedRuntimeAbi, StoreCategory};

    for with_css in [false, true] {
        let root = tempdir().unwrap();
        write_v2_bundle_files(root.path(), with_css);
        let styles_line = if with_css {
            r#"styles = ["dist/styles/plugin.css"]"#
        } else {
            ""
        };
        fs::write(
            root.path().join("plugin.toml"),
            format!(
                r#"
id = "acme/weather"
name = "Weather"
version = "1.2.0"
plugin_api = 2
min_shell_version = "99.0.0"

[store]
category = "widgets"
tags = ["weather"]
icon = "assets/icon.svg"

[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"

[host_capabilities]
clipboard = {{ read_outside_gesture = false }}
sqlite = {{ databases = ["weather"] }}
files = {{ directories = ["$XDG_DATA_HOME/weather"] }}

  [[host_capabilities.network_origins]]
  origin = "https://api.open-meteo.com"
  allow_insecure_http = false
  allow_private_networks = false

[[service]]
id = "poller"
entry = "src/service.ts"
bundle = "dist/entries/poller.mjs"
title = "Poller"

[[widget]]
id = "bar-temp"
entry = "src/widget.tsx"
bundle = "dist/entries/bar-temp.mjs"
{styles_line}
default_zone = "right"
title = "Temp"
"#
            ),
        )
        .unwrap();

        let manifest = Manifest::load(root.path()).unwrap();
        assert_eq!(manifest.plugin_api, 2);
        assert_eq!(
            manifest.store.as_ref().map(|s| s.category),
            Some(StoreCategory::Widgets)
        );
        assert_eq!(
            manifest.build.as_ref().map(|b| b.shared_runtime_abi),
            Some("1.0".parse::<SharedRuntimeAbi>().unwrap())
        );
        let widget = manifest
            .entries
            .iter()
            .find(|e| e.id.entry() == "bar-temp")
            .unwrap();
        assert_eq!(widget.default_zone, Some(BarZone::Right));
        assert_eq!(widget.styles.is_empty(), !with_css);
        // min_shell_version is informational only and must not fail compatibility checks.
        manifest
            .check_runtime_compatibility("1.0".parse().unwrap())
            .unwrap();
    }
}

#[test]
fn rejects_invalid_v2_manifests_qjsb_artifacts_and_deferred_external_process() {
    // 1. Missing [build] on plugin_api = 2
    let root = tempdir().unwrap();
    write_v2_bundle_files(root.path(), false);
    fs::write(
        root.path().join("plugin.toml"),
        r#"
id = "acme/weather"
name = "Weather"
version = "1.0.0"
plugin_api = 2
[[service]]
id = "poller"
entry = "src/service.ts"
bundle = "dist/entries/poller.mjs"
"#,
    )
    .unwrap();
    assert!(Manifest::load(root.path()).is_err());

    // 2. Any .qjsb file anywhere in plugin tree is rejected
    let qjsb_root = tempdir().unwrap();
    write_v2_bundle_files(qjsb_root.path(), false);
    fs::write(qjsb_root.path().join("dist/entries/evil.qjsb"), b"ZSQB").unwrap();
    fs::write(
        qjsb_root.path().join("plugin.toml"),
        r#"
id = "acme/weather"
name = "Weather"
version = "1.0.0"
plugin_api = 2
[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"
[[service]]
id = "poller"
entry = "src/service.ts"
bundle = "dist/entries/poller.mjs"
"#,
    )
    .unwrap();
    assert!(Manifest::load(qjsb_root.path()).is_err());

    // 3. Tampered dist/entries/poller.mjs fails build manifest digest verification
    let tampered = tempdir().unwrap();
    write_v2_bundle_files(tampered.path(), false);
    fs::write(tampered.path().join("dist/entries/poller.mjs"), b"tampered").unwrap();
    fs::write(
        tampered.path().join("plugin.toml"),
        r#"
id = "acme/weather"
name = "Weather"
version = "1.0.0"
plugin_api = 2
[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"
[[service]]
id = "poller"
entry = "src/service.ts"
bundle = "dist/entries/poller.mjs"
"#,
    )
    .unwrap();
    assert!(Manifest::load(tampered.path()).is_err());

    // 4. Deferred external_process fields and http:// without allow_insecure_http are rejected
    for extra in [
        "execution = 'external_process'\nexecutable = 'bin/srv'",
        "default_zone = 'left'",
    ] {
        let bad = tempdir().unwrap();
        write_v2_bundle_files(bad.path(), false);
        fs::write(
            bad.path().join("plugin.toml"),
            format!(
                r#"
id = "acme/weather"
name = "Weather"
version = "1.0.0"
plugin_api = 2
[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"
[[service]]
id = "poller"
entry = "src/service.ts"
bundle = "dist/entries/poller.mjs"
{extra}
"#
            ),
        )
        .unwrap();
        assert!(
            Manifest::load(bad.path()).is_err(),
            "expected err for {extra}"
        );
    }

    let bad_http = tempdir().unwrap();
    write_v2_bundle_files(bad_http.path(), false);
    fs::write(
        bad_http.path().join("plugin.toml"),
        r#"
id = "acme/weather"
name = "Weather"
version = "1.0.0"
plugin_api = 2
[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"
[[host_capabilities.network_origins]]
origin = "http://api.example.com"
allow_insecure_http = false
[[service]]
id = "poller"
entry = "src/service.ts"
bundle = "dist/entries/poller.mjs"
"#,
    )
    .unwrap();
    assert!(Manifest::load(bad_http.path()).is_err());
}

#[test]
fn bus_extensions_round_trip_and_require_independent_approval() {
    let base = Manifest::load(fixture("").path()).unwrap().capabilities;
    assert_eq!(
        serde_json::to_value(&base.bus).unwrap(),
        serde_json::json!({
            "topicsRead": [], "topicsPublish": [], "commandsRegister": [], "inhibitors": false
        })
    );
    let read = Manifest::load(fixture("[bus_permissions]\nkdl_read = [\"niri\"]").path())
        .unwrap()
        .capabilities;
    let requested = Manifest::load(
        fixture(
            r#"
[bus_permissions]
kdl_read = ["niri"]
kdl_manage = ["niri"]
launcher_providers = ["z-shell/example:search"]
[[launcher_provider]]
id = "search"
entry = "main.tsx"
"#,
        )
        .path(),
    )
    .unwrap()
    .capabilities;
    let expected = serde_json::json!({
        "topicsRead": [], "topicsPublish": [], "commandsRegister": [], "inhibitors": false,
        "kdlRead": ["niri"], "kdlManage": ["niri"], "launcherProviders": ["z-shell/example:search"]
    });
    assert_eq!(serde_json::to_value(&requested.bus).unwrap(), expected);
    assert_eq!(
        serde_json::from_value::<z_shell_plugins::capabilities::BusPermissions>(expected).unwrap(),
        requested.bus
    );
    assert!(!requested.is_covered_by(&read));
    assert!(read.is_covered_by(&requested));
    let diff = requested.diff(Some(&read));
    assert!(diff.requires_approval());
    assert_eq!(
        serde_json::to_value(diff.added.bus).unwrap(),
        serde_json::json!({
            "topicsRead": [], "topicsPublish": [], "commandsRegister": [], "inhibitors": false,
            "kdlManage": ["niri"], "launcherProviders": ["z-shell/example:search"]
        })
    );

    for (field, value) in [
        ("kdl_read", ""),
        ("kdl_manage", "Niri"),
        ("kdl_manage", "../niri"),
        ("launcher_providers", "someone/else:search"),
        ("launcher_providers", "z-shell/example:search"),
        ("launcher_providers", "search"),
    ] {
        let root = fixture(&format!(
            "[bus_permissions]\n{field} = [{value:?}]\n[[service]]\nid = \"search\"\nentry = \"main.tsx\""
        ));
        let error = Manifest::load(root.path()).unwrap_err();
        assert!(error.to_string().contains(field), "{error}");
    }
}
