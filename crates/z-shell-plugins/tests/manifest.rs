use sha2::{Digest, Sha256};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::Path;
use tempfile::{TempDir, tempdir};
use toml::{Table, Value};
use z_shell_plugins::{BarZone, Manifest, PanelWidthTier, SharedRuntimeAbi, StoreCategory};

const HEADER: &str =
    "id = 'z-shell/example'\nname = 'Example'\nversion = '1.2.3'\nplugin_api = 1\n";

fn fixture(body: &str) -> TempDir {
    let root = tempdir().unwrap();
    fs::write(root.path().join("plugin.toml"), format!("{HEADER}{body}")).unwrap();
    fs::write(root.path().join("main.tsx"), "throw 'not executed';").unwrap();
    root
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn write_v2_bundle(root: &Path, with_css: bool, toml_src: &str) {
    for d in ["src", "dist/entries", "assets"] {
        fs::create_dir_all(root.join(d)).unwrap();
    }
    fs::write(root.join("src/service.ts"), "export default {};").unwrap();
    fs::write(root.join("src/widget.tsx"), "export default () => null;").unwrap();
    let svc = b"export default { setup() {} };\n";
    let wdg = b"export default function Widget() { return null; }\n";
    fs::write(root.join("dist/entries/poller.mjs"), svc).unwrap();
    fs::write(root.join("dist/entries/bar-temp.mjs"), wdg).unwrap();
    fs::write(root.join("assets/icon.svg"), "<svg/>").unwrap();
    let mut files = serde_json::Map::from_iter([
        (
            "dist/entries/poller.mjs".into(),
            serde_json::json!(sha256_hex(svc)),
        ),
        (
            "dist/entries/bar-temp.mjs".into(),
            serde_json::json!(sha256_hex(wdg)),
        ),
    ]);
    if with_css {
        fs::create_dir_all(root.join("dist/styles")).unwrap();
        let css = b".abc_badge { color: var(--color-primary); }\n";
        fs::write(root.join("dist/styles/plugin.css"), css).unwrap();
        files.insert(
            "dist/styles/plugin.css".into(),
            serde_json::json!(sha256_hex(css)),
        );
    }
    let bm =
        serde_json::json!({ "schema_version": 1, "shared_runtime_abi": "1.0", "files": files });
    fs::write(
        root.join("dist/manifest.build.json"),
        serde_json::to_vec(&bm).unwrap(),
    )
    .unwrap();
    fs::write(root.join("plugin.toml"), toml_src).unwrap();
}

#[test]
fn rejects_security_violations_invalid_manifests_and_escaping_symlinks() {
    // 1. Forbidden session_lock keys & invalid settings must fail without disclosing source values.
    for (body, expected) in [
        (
            "[host_capabilities]\nsession_lock = 'private-value'",
            "session_lock",
        ),
        (
            "[host_capabilities]\nsessionLock = 'private-value'",
            "sessionLock",
        ),
    ] {
        let err = Manifest::load(fixture(body).path()).unwrap_err();
        assert!(
            err.to_string().contains(expected) && !format!("{err}{err:?}").contains("private-")
        );
    }
    for (fields, expected) in [
        (
            "type='integer'\ndefault='private-val'\nsecret=true",
            "integer",
        ),
        ("type='number'\ndefault=nan", "finite"),
        ("type='string'\ndefault='private-val'\nmin=0", "numeric"),
        ("type='integer'\ndefault=5\nmin=10\nmax=0", "minimum"),
        (
            "type='integer'\ndefault=9007199254740993\nmax=9007199254740992.0",
            "maximum",
        ),
        (
            "type='string'\ndefault='private-val'\nmisspelled=true",
            "misspelled",
        ),
        (
            "type='string'\ndefault='private-val'\nsecret='private-flag'",
            "plugin.toml",
        ),
    ] {
        let root = fixture(&format!("[[setting]]\nkey='t'\n{fields}"));
        let err = Manifest::load(root.path()).unwrap_err().to_string();
        assert!(
            err.contains(expected) && !err.contains("private-"),
            "{fields} => {err}"
        );
    }

    // 2. Entry identity, path containment, symlinks, and width_tier constraints.
    for (body, expected) in [
        ("[[widget]]\nid='bad/slug'\nentry='main.tsx'", "id"),
        (
            "[[widget]]\nid='same'\nentry='main.tsx'\n[[service]]\nid='same'\nentry='main.tsx'",
            "duplicate",
        ),
        ("[[service]]\nid='ex'\nentry='../main.tsx'", "relative"),
        ("[[service]]\nid='ex'\nentry='/main.tsx'", "relative"),
        ("[[service]]\nid='ex'\nentry='missing.tsx'", "entry"),
        ("[[service]]\nid='ex'\nentry='subdir'", "regular file"),
        ("[[service]]\nid='ex'\nentry='main.tsx'\ntypo=true", "typo"),
        (
            "[[misspelled_kind]]\nid='ex'\nentry='main.tsx'",
            "misspelled_kind",
        ),
        (
            "[[widget]]\nid='w'\nentry='main.tsx'\nwidth_tier='compact'",
            "width_tier",
        ),
        (
            "[[panel]]\nid='p'\nentry='main.tsx'\nwidth_tier='wide'",
            "plugin.toml",
        ),
    ] {
        let root = fixture(body);
        fs::create_dir(root.path().join("subdir")).unwrap();
        let err = Manifest::load(root.path()).unwrap_err().to_string();
        assert!(err.contains(expected), "{body} => {err}");
    }

    let ok_link = fixture("[[service]]\nid='ex'\nentry='link.tsx'");
    symlink("main.tsx", ok_link.path().join("link.tsx")).unwrap();
    assert!(Manifest::load(ok_link.path()).is_ok());

    let esc = fixture("[[service]]\nid='ex'\nentry='link.tsx'");
    let out = fixture("");
    symlink(out.path().join("main.tsx"), esc.path().join("link.tsx")).unwrap();
    assert!(
        Manifest::load(esc.path())
            .unwrap_err()
            .to_string()
            .contains("strictly inside")
    );

    // 3. Header metadata, capability traversal, env-var allowlist, and bus hijack rejections.
    let hdr = fixture("");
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
            hdr.path().join("plugin.toml"),
            HEADER.replace(valid, invalid),
        )
        .unwrap();
        assert!(
            Manifest::load(hdr.path())
                .unwrap_err()
                .to_string()
                .contains(expected)
        );
    }

    for (sec, field, val) in [
        ("host_capabilities", "commands", "[' ']"),
        ("host_capabilities", "image_prefixes", "['//var']"),
        ("host_capabilities", "image_prefixes", "['/var/../tmp']"),
        ("host_capabilities", "image_prefixes", "['/var/.']"),
        ("host_capabilities", "image_prefixes", "['/var/']"),
        (
            "host_capabilities",
            "image_prefixes",
            "['$XDG_RUNTIME_DIR/']",
        ),
        ("host_capabilities", "unix_sockets", "['relative.sock']"),
        ("host_capabilities", "unix_sockets", "['/run/file\\name']"),
        (
            "host_capabilities",
            "unix_sockets",
            "['$OTHER_VAR/z-shell.sock']",
        ),
        (
            "host_capabilities",
            "unix_sockets",
            "['$XDG_RUNTIME_DIR/../escape.sock']",
        ),
        (
            "host_capabilities",
            "unix_sockets",
            "['$XDG_RUNTIME_DIR/foo$BAR.sock']",
        ),
        ("host_capabilities", "named_sockets", "['1bad']"),
        ("host_capabilities", "named_sockets", "['bad name']"),
        ("bus_permissions", "topics_publish", "['settings']"),
        ("bus_permissions", "commands_register", "['other.example']"),
        ("bus_permissions", "kdl_read", "['']"),
        ("bus_permissions", "kdl_manage", "['Niri']"),
        ("bus_permissions", "kdl_manage", "['../niri']"),
        (
            "bus_permissions",
            "launcher_providers",
            "['someone/else:search']",
        ),
        (
            "bus_permissions",
            "launcher_providers",
            "['z-shell/example:search']",
        ),
        ("bus_permissions", "launcher_providers", "['search']"),
    ] {
        let body = format!("[{sec}]\n{field} = {val}\n[[service]]\nid='search'\nentry='main.tsx'");
        let err = Manifest::load(fixture(&body).path())
            .unwrap_err()
            .to_string();
        assert!(err.contains(field), "{field}={val} => {err}");
    }
}

#[test]
fn settings_overrides_are_scoped_redacted_bounded_and_drop_legacy_niri_key() {
    let root = fixture(
        "[[setting]]\nkey='interval'\ntype='integer'\ndefault=60\nmin=30\nmax=300\n\
         [[setting]]\nkey='token'\ntype='string'\ndefault='private-default'\nsecret=true\n\
         [[widget]]\nid='clock'\nentry='main.tsx'\n\
         [[widget.setting]]\nkey='interval'\ntype='number'\ndefault=1\nmin=0.5\nmax=2.5\n\
         [[widget.setting]]\nkey='compact'\ntype='boolean'\ndefault=false\n\
         [[widget.setting]]\nkey='password'\ntype='string'\ndefault='entry-private-default'\nsecret=true\n",
    );
    let manifest = Manifest::load(root.path()).unwrap();
    let entry = &manifest.entries[0];
    let ov: Table = toml::from_str("interval=30\ntoken='private-override'").unwrap();
    assert_eq!(
        manifest.public_settings(&ov).unwrap(),
        Table::from_iter([("interval".into(), Value::Integer(30))])
    );
    let eov: Table = toml::from_str("interval=2.5\npassword='entry-private-override'").unwrap();
    let pub_e = entry.public_settings(&eov).unwrap();
    assert!(
        pub_e.len() == 2
            && pub_e["compact"] == Value::Boolean(false)
            && pub_e["interval"] == Value::Float(2.5)
    );
    assert!(!format!("{manifest:?}").contains("private-default"));

    for (raw, expected) in [
        ("compact = true", "undeclared"),
        ("interval = 29", "minimum"),
        ("interval = 301", "maximum"),
        ("interval = 60.0", "integer"),
        ("token = ['private-invalid-override']", "string"),
        ("enable_chrome_blur = false", "undeclared"),
    ] {
        let err = manifest
            .public_settings(&toml::from_str(raw).unwrap())
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("plugin")
                && err.contains(expected)
                && !err.contains("private-invalid-override"),
            "{err}"
        );
    }
    let e_err = entry
        .public_settings(&toml::from_str("token='private-val'").unwrap())
        .unwrap_err()
        .to_string();
    assert!(
        e_err.contains("undeclared") && e_err.contains(":clock") && !e_err.contains("private-val")
    );

    // Legacy z-shell/niri compat shim silently drops deprecated enable_chrome_blur only for z-shell/niri.
    let niri = tempdir().unwrap();
    fs::write(niri.path().join("main.tsx"), "export default {};").unwrap();
    fs::write(
        niri.path().join("plugin.toml"),
        "id='z-shell/niri'\nname='Niri'\nversion='0.1.0'\nplugin_api=1\n\
         [[service]]\nid='s'\nentry='main.tsx'\n[[setting]]\nkey='disable_chrome_xray'\ntype='boolean'\ndefault=false\n",
    )
    .unwrap();
    let nm = Manifest::load(niri.path()).unwrap();
    let np = nm
        .public_settings(&toml::from_str("enable_chrome_blur=true").unwrap())
        .unwrap();
    assert!(
        np["disable_chrome_xray"] == Value::Boolean(false)
            && !np.contains_key("enable_chrome_blur")
    );
    assert!(
        nm.public_settings(&toml::from_str("enable_chrome_blur=true\nunknown=1").unwrap())
            .is_err()
    );
}

#[test]
fn loads_v2_prebuilt_manifest_enforces_abi_compatibility_and_ignores_min_shell_version() {
    let v1_0: SharedRuntimeAbi = "1.0".parse().unwrap();
    let v1_1: SharedRuntimeAbi = "1.1".parse().unwrap();
    let v2_0: SharedRuntimeAbi = "2.0".parse().unwrap();
    assert!(v1_0.is_compatible_with_host(v1_0) && v1_0.is_compatible_with_host(v1_1));
    assert!(
        !v1_1.is_compatible_with_host(v1_0)
            && !v1_0.is_compatible_with_host(v2_0)
            && !v2_0.is_compatible_with_host(v1_0)
    );
    for bad in ["", "1", "01.0", "1.0.0", "1.a"] {
        assert!(bad.parse::<SharedRuntimeAbi>().is_err(), "{bad:?}");
    }

    for with_css in [false, true] {
        let root = tempdir().unwrap();
        let styles = if with_css {
            "styles=['dist/styles/plugin.css']"
        } else {
            ""
        };
        write_v2_bundle(
            root.path(),
            with_css,
            &format!(
                "id='acme/weather'\nname='Weather'\nversion='1.2.0'\nplugin_api=2\nmin_shell_version='99.0.0'\n\
                 [store]\ncategory='widgets'\ntags=['weather']\nicon='assets/icon.svg'\n\
                 [build]\nmanifest='dist/manifest.build.json'\nshared_runtime_abi='1.0'\n\
                 [host_capabilities]\nclipboard={{read_outside_gesture=false}}\nsqlite={{databases=['weather']}}\n\
                 files={{directories=['$XDG_DATA_HOME/weather']}}\n\
                 [[host_capabilities.network_origins]]\norigin='https://api.open-meteo.com'\nallow_insecure_http=false\nallow_private_networks=false\n\
                 [[service]]\nid='poller'\nentry='src/service.ts'\nbundle='dist/entries/poller.mjs'\n\
                 [[widget]]\nid='bar-temp'\nentry='src/widget.tsx'\nbundle='dist/entries/bar-temp.mjs'\n{styles}\ndefault_zone='right'\n\
                 [[panel]]\nid='compact-panel'\nbundle='dist/entries/bar-temp.mjs'\nwidth_tier='compact'\n"
            ),
        );
        let m = Manifest::load(root.path()).unwrap();
        assert_eq!(m.plugin_api, 2);
        assert_eq!(
            m.store.as_ref().map(|s| s.category),
            Some(StoreCategory::Widgets)
        );
        assert_eq!(m.build.as_ref().map(|b| b.shared_runtime_abi), Some(v1_0));
        let w = m
            .entries
            .iter()
            .find(|e| e.id.entry() == "bar-temp")
            .unwrap();
        assert!(w.default_zone == Some(BarZone::Right) && w.styles.is_empty() == !with_css);
        let p = m
            .entries
            .iter()
            .find(|e| e.id.entry() == "compact-panel")
            .unwrap();
        assert_eq!(p.width_tier, Some(PanelWidthTier::Compact));
        m.check_runtime_compatibility(v1_0).unwrap();
    }
}

#[test]
fn rejects_invalid_v2_manifests_qjsb_artifacts_and_deferred_external_process() {
    let build = "[build]\nmanifest='dist/manifest.build.json'\nshared_runtime_abi='1.0'";
    let v2 = |top: &str, svc: &str| {
        format!(
            "id='acme/weather'\nname='Weather'\nversion='1.0.0'\nplugin_api=2\n{top}\n\
             [[service]]\nid='poller'\nentry='src/service.ts'\nbundle='dist/entries/poller.mjs'\n{svc}\n"
        )
    };
    let bad_http = format!(
        "{build}\n[[host_capabilities.network_origins]]\norigin='http://api.example.com'\nallow_insecure_http=false"
    );
    let cases = [
        ("missing [build]", v2("", ""), None),
        (
            ".ibc artifact",
            v2(build, ""),
            Some(("dist/entries/evil.ibc", b"ZGIB".as_slice())),
        ),
        (
            ".qjsb artifact",
            v2(build, ""),
            Some(("dist/entries/evil.qjsb", b"ZSQB".as_slice())),
        ),
        (
            ".v8bc artifact",
            v2(build, ""),
            Some(("dist/entries/evil.v8bc", b"ZGV8".as_slice())),
        ),
        (
            ".zv8r runtime cache artifact",
            v2(build, ""),
            Some(("dist/entries/evil.zv8r", b"ZGV8".as_slice())),
        ),
        (
            "tampered bundle",
            v2(build, ""),
            Some(("dist/entries/poller.mjs", b"tampered".as_slice())),
        ),
        (
            "deferred external_process",
            v2(build, "execution='external_process'\nexecutable='bin/srv'"),
            None,
        ),
        (
            "default_zone on service",
            v2(build, "default_zone='left'"),
            None,
        ),
        ("insecure http origin", v2(&bad_http, ""), None),
    ];
    for (label, toml_src, mutation) in cases {
        let root = tempdir().unwrap();
        write_v2_bundle(root.path(), false, &toml_src);
        if let Some((rel, bytes)) = mutation {
            fs::write(root.path().join(rel), bytes).unwrap();
        }
        assert!(
            Manifest::load(root.path()).is_err(),
            "expected err for {label}"
        );
    }
}
