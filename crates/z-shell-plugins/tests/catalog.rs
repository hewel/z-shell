use image::{ImageFormat, Rgba, RgbaImage};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use tempfile::tempdir;
use z_shell_config::{PluginSourceKind, PluginSourceSettings, ShellPaths};
use z_shell_plugins::catalog::{CatalogError, CatalogStore, catalog_cache_paths};
use z_shell_plugins::catalog_media::{
    CatalogMediaError, MAX_PREVIEW_HEIGHT, MAX_PREVIEW_PNG_BYTES, MAX_PREVIEW_WIDTH,
    load_or_fetch_preview_png, preview_cache_path,
};
use z_shell_plugins::digest::content_digest;
use z_shell_plugins::net::CancelToken;
use z_shell_plugins::registry::OfflinePolicy;

fn sha256_bytes(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn test_paths(r: &Path) -> ShellPaths {
    ShellPaths::from_roots(
        r.join("config"),
        r.join("state"),
        r.join("runtime"),
        r.join("runtime/bus.sock"),
    )
    .with_cache_dir(r.join("cache"))
}

fn src(
    id: &str,
    kind: PluginSourceKind,
    url: String,
    seed: Option<PathBuf>,
    prio: u32,
) -> PluginSourceSettings {
    PluginSourceSettings {
        id: id.into(),
        name: id.into(),
        kind,
        url,
        ref_name: None,
        index_path: None,
        local_seed_dir: seed,
        enabled: true,
        priority: prio,
    }
}

fn index_payload(
    source_id: &str,
    plugin_id: &str,
    summary: &str,
    version: &str,
    ch: char,
) -> Vec<u8> {
    let d = format!("sha256:{}", std::iter::repeat_n(ch, 64).collect::<String>());
    let doc = json!({
        "schema_version": 1, "source_id": source_id, "updated_at": "2026-11-26T00:00:00Z",
        "plugins": [{
            "id": plugin_id, "name": summary, "author": "acme", "summary": summary,
            "category": "widgets", "tags": ["weather"], "latest_version": version,
            "releases": [{
                "version": version, "plugin_api": 2, "shared_runtime_abi": "1.0", "content_digest": d,
                "artifact": { "kind": "archive", "url": format!("https://plugins.z-shell.org/{version}.tar.zst"), "archive_sha256": d, "size_bytes": 1024 }
            }]
        }]
    });
    serde_json::to_vec(&doc).unwrap()
}

fn serve_once(body: Vec<u8>, etag: Option<&'static str>) -> (SocketAddr, JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = thread::spawn(move || {
        let mut req_str = String::new();
        if let Ok((mut s, _)) = listener.accept() {
            let mut req = [0u8; 2048];
            let n = s.read(&mut req).unwrap_or(0);
            req_str = String::from_utf8_lossy(&req[..n]).into_owned();
            let et = etag
                .map(|e| format!("ETag: \"{e}\"\r\n"))
                .unwrap_or_default();
            let hdr = format!(
                "HTTP/1.1 200 OK\r\n{et}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = s.write_all(hdr.as_bytes());
            let _ = s.write_all(&body);
        }
        req_str
    });
    (addr, handle)
}

fn write_bundled_plugin(seed_root: &Path, name: &str, version: &str) -> String {
    let dir = seed_root.join(name);
    fs::create_dir_all(dir.join("dist/entries")).unwrap();
    let svc = format!("export default {{ version: {version:?}, setup() {{}} }};\n");
    fs::write(dir.join("dist/entries/service.mjs"), &svc).unwrap();
    let bm = json!({ "schema_version": 1, "shared_runtime_abi": "1.0", "files": { "dist/entries/service.mjs": sha256_bytes(svc.as_bytes()) } });
    fs::write(
        dir.join("dist/manifest.build.json"),
        serde_json::to_vec(&bm).unwrap(),
    )
    .unwrap();
    let toml = format!(
        "id='z-shell/sample-keep'\nname='SampleKeep'\nversion='{version}'\nplugin_api=2\n\
         [store]\ncategory='system'\ntags=['power']\n\
         [build]\nmanifest='dist/manifest.build.json'\nshared_runtime_abi='1.0'\n\
         [[service]]\nid='service'\nbundle='dist/entries/service.mjs'\n"
    );
    fs::write(dir.join("plugin.toml"), toml).unwrap();
    content_digest(&dir).unwrap()
}

#[test]
fn multi_source_aggregates_bundled_seed_and_requires_explicit_source_on_conflict() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let seed = root.join("bundled-plugins");
    let seed_digest = write_bundled_plugin(&seed, "sample-keep", "0.1.0");
    let community_path = root.join("community-catalog.json");
    fs::write(
        &community_path,
        index_payload("community", "acme/weather", "Weather Fork", "2.0.0", '3'),
    )
    .unwrap();

    let (addr, server) = serve_once(
        index_payload("official", "acme/weather", "Weather Official", "1.2.0", '1'),
        None,
    );
    let official_url = format!("http://{addr}/catalog-v1.json");
    let sources = vec![
        src(
            "community",
            PluginSourceKind::LocalFile,
            community_path.to_string_lossy().into(),
            None,
            50,
        ),
        src(
            "official",
            PluginSourceKind::HttpsJson,
            official_url.clone(),
            Some(seed),
            100,
        ),
    ];
    let store = CatalogStore::new(test_paths(root));

    // Bundled official seed works offline before any network refresh and shares official source_identity.
    let seeded_id = "z-shell/sample-keep".parse().unwrap();
    let res_seed = store
        .resolve_install(&sources, &seeded_id, None, None, OfflinePolicy::Offline)
        .unwrap();
    assert_eq!(res_seed.source_id, "official");
    assert_eq!(res_seed.release.content_digest, seed_digest);
    assert_eq!(
        res_seed.source_identity,
        format!("catalog:official|{official_url}|")
    );

    let refreshed = store.refresh(&sources, OfflinePolicy::Online).unwrap();
    server.join().unwrap();
    assert!(refreshed.len() == 2 && refreshed.iter().all(|r| !r.stale));
    let off = store.refresh(&sources, OfflinePolicy::Offline).unwrap();
    assert!(
        off.iter()
            .any(|r| r.source_id == "official" && r.cached && r.stale)
    );

    // Search aggregates both offerings without shadowing; ambiguous install requires explicit --source.
    let found = store
        .search(&sources, "weather", None, None, OfflinePolicy::Offline)
        .unwrap();
    assert!(
        found.len() == 1
            && found[0].preferred_source_id == "community"
            && found[0].available_sources.len() == 2
    );
    let weather_id = "acme/weather".parse().unwrap();
    assert!(matches!(
        store.resolve_install(&sources, &weather_id, None, None, OfflinePolicy::Offline),
        Err(CatalogError::AmbiguousPluginSource { .. })
    ));
    let explicit = store
        .resolve_install(
            &sources,
            &weather_id,
            None,
            Some("official"),
            OfflinePolicy::Offline,
        )
        .unwrap();
    assert!(explicit.source_id == "official" && explicit.release.version == "1.2.0");
}

#[test]
fn source_url_edit_invalidates_stale_cache_and_etag() {
    let dir = tempdir().unwrap();
    let paths = test_paths(dir.path());
    let store = CatalogStore::new(paths.clone());

    let (addr1, srv1) = serve_once(
        index_payload("official", "acme/demo", "from-url-1", "1.0.0", '1'),
        Some("v1"),
    );
    let s1 = src(
        "official",
        PluginSourceKind::HttpsJson,
        format!("http://{addr1}/catalog-v1.json"),
        None,
        100,
    );
    store
        .refresh(std::slice::from_ref(&s1), OfflinePolicy::Online)
        .unwrap();
    srv1.join().unwrap();
    let (c1, e1) = catalog_cache_paths(&paths, &s1);
    assert!(c1.is_file() && e1.is_file());

    let (addr2, srv2) = serve_once(
        index_payload("official", "acme/demo", "from-url-2", "1.0.0", '2'),
        Some("v2"),
    );
    let mut s2 = s1;
    s2.url = format!("http://{addr2}/catalog-v1.json");
    assert!(
        store
            .search_cached(std::slice::from_ref(&s2), "", None, None)
            .unwrap()
            .is_empty()
    );
    store
        .refresh(std::slice::from_ref(&s2), OfflinePolicy::Online)
        .unwrap();
    assert!(!srv2.join().unwrap().contains("If-None-Match"));
    let found = store.search_cached(&[s2], "", None, None).unwrap();
    assert!(found.len() == 1 && found[0].summary == "from-url-2");
}

#[test]
fn catalog_media_enforces_sha256_root_containment_permissions_and_budget() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let paths = test_paths(root);
    let seed = root.join("seed");
    fs::create_dir_all(&seed).unwrap();

    let outside = root.join("secret.png");
    RgbaImage::from_pixel(1200, 900, Rgba([10, 120, 200, 255]))
        .save(&outside)
        .unwrap();
    let inside = seed.join("preview.png");
    fs::copy(&outside, &inside).unwrap();
    let sha = sha256_bytes(&fs::read(&inside).unwrap());
    let source = src(
        "official",
        PluginSourceKind::HttpsJson,
        "https://plugins.z-shell.org/catalog-v1.json".into(),
        Some(seed.clone()),
        100,
    );
    let fetch = |url: &str, digest: &str, pol: OfflinePolicy, cancel: Option<&Arc<CancelToken>>| {
        load_or_fetch_preview_png(&paths, &source, url, digest, pol, cancel)
    };

    let png = fetch(inside.to_str().unwrap(), &sha, OfflinePolicy::Offline, None).unwrap();
    let dec = image::load_from_memory(&png).unwrap();
    assert!(
        png.len() <= MAX_PREVIEW_PNG_BYTES
            && image::guess_format(&png).unwrap() == ImageFormat::Png
    );
    assert!(dec.width() <= MAX_PREVIEW_WIDTH && dec.height() <= MAX_PREVIEW_HEIGHT);
    let cached = preview_cache_path(&paths, &source, inside.to_str().unwrap(), &sha);
    assert_eq!(
        fs::metadata(&cached).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let esc = seed.join("escape.png");
    symlink(&outside, &esc).unwrap();
    assert!(matches!(
        fetch(esc.to_str().unwrap(), &sha, OfflinePolicy::Offline, None),
        Err(CatalogMediaError::PathEscapesRoot(_))
    ));
    let bad_sha = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
    assert!(matches!(
        fetch(
            inside.to_str().unwrap(),
            bad_sha,
            OfflinePolicy::Offline,
            None
        ),
        Err(CatalogMediaError::DigestMismatch { .. })
    ));

    let cancel = Arc::new(CancelToken::new());
    cancel.cancel();
    assert!(matches!(
        fetch(
            "https://plugins.z-shell.org/preview.png",
            &sha,
            OfflinePolicy::Online,
            Some(&cancel)
        ),
        Err(CatalogMediaError::Cancelled)
    ));
}
