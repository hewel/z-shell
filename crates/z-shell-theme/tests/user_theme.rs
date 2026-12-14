use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use tempfile::TempDir;
use z_shell_config::{ThemeDirSource, ThemeMode, ThemeSearchDir, ThemeSettings, ThemeVariant};
use z_shell_theme::{
    ColorScheme, GtkLinker, ThemeEngine, discover_themes, parse_seed, validate_theme_dir,
};

#[test]
fn bundled_themes_validate() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../themes");
    let mut ids = Vec::new();
    for entry in fs::read_dir(root).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            let path = entry.path();
            let theme = validate_theme_dir(&path)
                .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            ids.push(theme.id);
        }
    }
    for expected in ["sharp-minimal", "catppuccin-mocha", "nothing-os"] {
        assert!(ids.iter().any(|id| id == expected), "missing {expected}");
    }
}

fn fixture() -> (TempDir, PathBuf) {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("sample");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("theme.css"), ".base {}").unwrap();
    (temp, root)
}

fn user(temp: &TempDir) -> ThemeSearchDir {
    ThemeSearchDir {
        path: temp.path().to_owned(),
        source: ThemeDirSource::User,
    }
}

#[test]
fn catalog_orders_caps_and_diagnoses_shadowing() {
    let (home, root) = fixture();
    let (system, _) = fixture();
    for name in ["Invalid", "default", "builtin", "bad-"] {
        fs::create_dir(home.path().join(name)).unwrap();
    }
    fs::write(root.join("theme.toml"), "schema_version=1\nname='User'").unwrap();
    for i in (0..260).rev() {
        fs::create_dir(system.path().join(format!("a{i:03}"))).unwrap();
    }
    let catalog = discover_themes(&[
        user(&home),
        ThemeSearchDir {
            path: system.path().into(),
            source: ThemeDirSource::System,
        },
    ]);
    assert_eq!(catalog.themes.len(), 256);
    assert_eq!(catalog.themes[0].id, "a000");
    assert!(!catalog.themes[0].valid && catalog.themes[0].error.is_some());
    assert_eq!(catalog.themes[254].id, "a254");
    let theme = &catalog.themes[255];
    assert!(theme.valid && theme.shadows_system);
    assert_eq!(theme.name, "User");
    assert_eq!(theme.source, ThemeDirSource::User);
    assert!((3..=5).contains(&theme.preview_colors.len()));
}

#[test]
fn strict_manifest_and_bounded_stylesheets() {
    let (_temp, root) = fixture();
    let manifest = root.join("theme.toml");
    for invalid in [
        "",
        "schema_version=2",
        "schema_version=1\nselector_api=2",
        "schema_version=1\nmodes=[]",
        "schema_version=1\nmodes=['auto']",
        "schema_version=1\nextra=2",
        "schema_version=1\n[palette.light]\nunknown='#001122'",
        "schema_version=1\n[palette]\nseed_color='black'",
        "schema_version=1\n[palette.dark]\nscrim='#fff'",
        "schema_version=1\n[stylesheets]\nbase='../escape'",
    ] {
        fs::write(&manifest, invalid).unwrap();
        assert!(validate_theme_dir(&root).is_err(), "{invalid}");
    }
    let valid = "schema_version=1\n[defaults]\nbackdrop_blur=true\n";
    fs::write(
        &manifest,
        format!("{valid}{}", " ".repeat(65536 - valid.len())),
    )
    .unwrap();
    assert_eq!(validate_theme_dir(&root).unwrap().backdrop_blur, Some(true));
    fs::write(
        &manifest,
        format!("{valid}{}", " ".repeat(65537 - valid.len())),
    )
    .unwrap();
    assert!(validate_theme_dir(&root).is_err());
    fs::remove_file(manifest).unwrap();
    let base = root.join("theme.css");
    fs::write(&base, " ".repeat(131073)).unwrap();
    assert!(validate_theme_dir(&root).is_err());
    fs::write(&base, " ".repeat(131072)).unwrap();
    validate_theme_dir(&root).unwrap();
    fs::write(root.join("light.css"), " ".repeat(131072)).unwrap();
    assert!(
        validate_theme_dir(&root)
            .unwrap_err()
            .to_string()
            .contains("assembled")
    );
}

#[test]
fn imports_are_confined_and_lexed_with_file_line_diagnostics() {
    let (temp, root) = fixture();
    let base = root.join("theme.css");
    let part = root.join("part.css");
    fs::write(
        &base,
        r#"/* @font-face { */ @import /* hi */ 'part.css'; .a { content: "} \"url(x)"; }"#,
    )
    .unwrap();
    for css in [
        "url(x)",
        "URL /*gap*/ (x)",
        "image-set(x)",
        "-webkit-image-set(x)",
        "@font-face {}",
        "@container {}",
        "@property --x {}",
        "@media (prefers-reduced-motion: reduce) {}",
        "}",
        "a {",
        "/*",
        "'broken",
        "u\\72l(x)",
    ] {
        fs::write(&part, format!("/* safe */\n{css}")).unwrap();
        let diagnostic = validate_theme_dir(&root).unwrap_err().to_string();
        assert!(diagnostic.contains("part.css:2"), "{css}: {diagnostic}");
    }
    fs::write(&part, [0xff]).unwrap();
    assert!(
        validate_theme_dir(&root)
            .unwrap_err()
            .to_string()
            .contains("UTF-8")
    );
    fs::write(&part, "@import 'theme.css';").unwrap();
    assert!(
        validate_theme_dir(&root)
            .unwrap_err()
            .to_string()
            .contains("cycle")
    );
    fs::write(temp.path().join("outside"), "a {}").unwrap();
    fs::remove_file(&part).unwrap();
    symlink("../outside", &part).unwrap();
    assert!(validate_theme_dir(&root).is_err());
    fs::remove_file(&part).unwrap();
    rustix::fs::mkfifoat(rustix::fs::CWD, &part, rustix::fs::Mode::RUSR).unwrap();
    assert!(
        validate_theme_dir(&root)
            .unwrap_err()
            .to_string()
            .contains("regular file")
    );
    for import in [
        "../outside",
        "/dev/null",
        "https://example.org",
        "file:///etc/passwd",
        "missing.css",
    ] {
        fs::write(&base, format!("@import '{import}';")).unwrap();
        assert!(validate_theme_dir(&root).is_err());
    }
    fs::write(&base, "a {content:'url() }';} /* @import 'bad'; */").unwrap();
    validate_theme_dir(&root).unwrap();
    symlink("../outside", root.join("theme.toml")).unwrap();
    assert!(
        validate_theme_dir(&root)
            .unwrap_err()
            .to_string()
            .contains("outside theme root")
    );
}

#[test]
fn import_limits_bound_fanout_and_chains() {
    let (_temp, root) = fixture();
    let base = root.join("theme.css");
    fs::write(&base, "@import '1.css';").unwrap();
    for i in 1..=8 {
        fs::write(
            root.join(format!("{i}.css")),
            format!("@import '{}.css';", i + 1),
        )
        .unwrap();
    }
    fs::write(root.join("9.css"), "").unwrap();
    assert!(
        validate_theme_dir(&root)
            .unwrap_err()
            .to_string()
            .contains("depth")
    );
    fs::write(root.join("8.css"), "").unwrap();
    validate_theme_dir(&root).unwrap();
    for count in [32, 33] {
        fs::write(&base, "@import '8.css';".repeat(count)).unwrap();
        assert_eq!(validate_theme_dir(&root).is_ok(), count == 32);
    }
}

#[tokio::test]
async fn manifest_rename_publishes_live_metadata_with_unchanged_css_and_colors() {
    use serde_json::{Value, json};
    use std::time::Duration;
    use z_shell_bus::BusHub;
    use z_shell_protocol::{ClientMessage, ClientRole, PROTOCOL_VERSION, RequestId};

    let (temp, root) = fixture();
    let manifest = root.join("theme.toml");
    fs::write(&manifest, "schema_version=1\nname='Original'").unwrap();
    let engine = ThemeEngine::with_theme_search_dirs(
        GtkLinker::new(temp.path().join("cfg"), temp.path().join("state")),
        vec![user(&temp)],
    );
    let settings = ThemeSettings {
        user_theme: Some("sample".into()),
        mode: ThemeMode::Dark,
        ..Default::default()
    };
    engine.apply_settings(&settings, None).await.unwrap();
    let hub = BusHub::new("test", temp.path().join("media"));
    engine.register_bus(&hub).await;
    let (id, outbound) = hub.register_client(ClientRole::Public).unwrap();
    let next_frame = || async {
        let line = tokio::time::timeout(Duration::from_secs(2), outbound.next_line())
            .await
            .expect("expected theme bus frame")
            .unwrap();
        serde_json::from_str::<Value>(&line).unwrap()
    };
    hub.handle_inline_message(
        id,
        ClientMessage::request(
            RequestId::Number(1),
            "bus.hello",
            Some(json!({"protocol_version": PROTOCOL_VERSION})),
        ),
    );
    assert!(next_frame().await.get("result").is_some());
    hub.handle_inline_message(
        id,
        ClientMessage::request(
            RequestId::Number(2),
            "topic.subscribe",
            Some(json!({"topic": "theme"})),
        ),
    );
    let before = &next_frame().await["result"]["data"];
    assert_eq!(before["user_theme"]["name"], "Original");

    fs::write(manifest, "schema_version=1\nname='Renamed'").unwrap();
    engine.rescan_and_reload().await.unwrap();
    let frame = next_frame().await;
    assert_eq!(frame["method"], "topic.update");
    assert_eq!(frame["params"]["source_baseline"], false);
    let after = &frame["params"]["data"];
    assert_eq!(after["scheme"], before["scheme"]);
    let meta = &after["user_theme"];
    assert_eq!(meta["name"], "Renamed");
    assert_eq!(meta["css_sha256"], before["user_theme"]["css_sha256"]);
    let payload = engine.stylesheet(None).await.unwrap().unwrap();
    assert_eq!(meta["revision"], payload.revision);
    assert!(payload.revision > before["user_theme"]["revision"].as_u64().unwrap());
}

#[tokio::test]
async fn palette_layers_restore_user_input_and_failed_reloads_preserve_both_commits() {
    let (temp, root) = fixture();
    let engine = ThemeEngine::with_theme_search_dirs(
        GtkLinker::new(temp.path().join("cfg"), temp.path().join("state")),
        vec![user(&temp)],
    );
    let mut settings = ThemeSettings {
        user_theme: Some("sample".into()),
        mode: ThemeMode::Dark,
        seed_color: Some("#cc3333".into()),
        ..Default::default()
    };
    let manifest = root.join("theme.toml");
    fs::create_dir(root.join("parts")).unwrap();
    fs::write(root.join("theme.css"), "@import \"parts/a.css\"; .base {}").unwrap();
    fs::write(root.join("parts/a.css"), "@import 'b.css';").unwrap();
    fs::write(root.join("parts/b.css"), ".nested {}").unwrap();
    fs::write(root.join("light.css"), ".light {}").unwrap();
    fs::write(root.join("dark.css"), ".dark {}").unwrap();
    engine.apply_settings(&settings, None).await.unwrap();
    let adaptive = engine.snapshot().await;
    assert_eq!(
        adaptive.scheme,
        ColorScheme::generate(parse_seed("#cc3333").unwrap(), ThemeVariant::Tonal, true)
    );
    let seed = "schema_version=1\n[palette]\nmode='seed'\nseed_color='#0000ff'\nvariant='mono'\n";
    fs::write(&manifest, seed).unwrap();
    engine.rescan_and_reload().await.unwrap();
    let seeded = ColorScheme::generate(parse_seed("#0000ff").unwrap(), ThemeVariant::Mono, true);
    assert_eq!(engine.snapshot().await.scheme, seeded);
    fs::write(&manifest, format!("{seed}allow_wallpaper_override=true")).unwrap();
    engine.rescan_and_reload().await.unwrap();
    assert_eq!(engine.snapshot().await.scheme, adaptive.scheme);
    settings.seed_color = None;
    engine.apply_settings(&settings, None).await.unwrap();
    assert_eq!(engine.snapshot().await.scheme, seeded);
    fs::write(&manifest, "schema_version=1\nmodes=['light']\n[palette]\nmode='static'\n[palette.light]\nprimary='#010203'\nscrim='#ff0000'").unwrap();
    engine.rescan_and_reload().await.unwrap();
    let committed = engine.snapshot().await;
    let mut expected =
        ColorScheme::generate(parse_seed("#010203").unwrap(), ThemeVariant::Tonal, false);
    expected.primary = "#010203".into();
    expected.scrim = "#ff0000".into();
    assert_eq!(committed.scheme, expected);
    let payload = engine.stylesheet(None).await.unwrap().unwrap();
    let css = &payload.css;
    assert!(css.contains("/* @source parts/b.css */"));
    assert!(css.find(".nested").unwrap() < css.find(".base").unwrap());
    assert!(css.find(".base").unwrap() < css.find(".light").unwrap());
    assert!(!css.contains(".dark"));
    for bad in ["[broken", &" ".repeat(65537)] {
        fs::write(&manifest, bad).unwrap();
        assert!(engine.rescan_and_reload().await.is_err());
        assert_eq!(engine.snapshot().await.scheme, committed.scheme);
        assert_eq!(
            engine.stylesheet(None).await.unwrap().as_ref(),
            Some(&payload)
        );
    }
    fs::remove_dir_all(root).unwrap();
    assert!(engine.rescan_and_reload().await.is_err());
    assert_eq!(engine.snapshot().await.scheme, committed.scheme);
    assert_eq!(engine.stylesheet(None).await.unwrap(), Some(payload));
    settings.user_theme = None;
    engine.apply_settings(&settings, None).await.unwrap();
    assert!(engine.snapshot().await.dark);
    assert!(engine.stylesheet(None).await.unwrap().is_none());
}
