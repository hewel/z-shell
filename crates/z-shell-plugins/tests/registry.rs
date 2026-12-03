use flate2::{Compression, write::GzEncoder};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use tar::{Builder, Header};
use tempfile::tempdir;
use z_shell_config::{ConfigStore, PluginSourceKind, PluginSourceSettings, ShellPaths};
use z_shell_plugins::bundle::bundle_dir_for;
use z_shell_plugins::catalog::{CatalogStore, ResolvedCatalogRelease, catalog_cache_paths};
use z_shell_plugins::digest::content_digest;
use z_shell_plugins::registry::{
    OfflinePolicy, PluginError, PluginManager, RemoveSettingsPolicy, ResolvedFrom, StagedUpgrade,
    UpgradeApprovalMode,
};
use z_shell_protocol::PluginId;

struct Fx {
    paths: ShellPaths,
    mgr: PluginManager,
    cat: CatalogStore,
}

impl Fx {
    fn new(r: &Path) -> Self {
        let paths = ShellPaths::from_roots(
            r.join("config"),
            r.join("state"),
            r.join("run"),
            r.join("run/bus.sock"),
        )
        .with_cache_dir(r.join("cache"));
        Self {
            mgr: PluginManager::new(paths.clone()),
            cat: CatalogStore::new(paths.clone()),
            paths,
        }
    }
    fn resolve(
        &self,
        srcs: &[PluginSourceSettings],
        id: &PluginId,
        ver: Option<&str>,
        src: &str,
        pol: OfflinePolicy,
    ) -> ResolvedCatalogRelease {
        self.cat
            .resolve_install(srcs, id, ver, Some(src), pol)
            .unwrap()
    }
    fn commit(
        &self,
        stg: &StagedUpgrade,
        mode: UpgradeApprovalMode,
    ) -> Result<z_shell_plugins::registry::PluginSummary, PluginError> {
        self.mgr
            .commit_upgrade(stg, &stg.from_digest, &stg.to_digest, mode)
    }
}

fn write_v1(root: &Path, id: &str, commands: &str, extra: &str) {
    fs::create_dir_all(root).unwrap();
    fs::write(root.join("worker.ts"), "export default 0").unwrap();
    let toml = format!(
        "id='{id}'\nname='Hello'\nversion='1.0.0'\nplugin_api=1\n\
         [host_capabilities]\ncommands=[{commands}]\n[[service]]\nid='worker'\nentry='worker.ts'\n\
         [[setting]]\nkey='token'\ntype='string'\ndefault='not-for-the-bus'\nsecret=true\n{extra}\n"
    );
    fs::write(root.join("plugin.toml"), toml).unwrap();
}

struct V2Art {
    version: String,
    digest: String,
    archive: PathBuf,
    sha256: String,
    size: u64,
}

fn write_v2_bundle(dir: &Path, id: &str, version: &str, commands: &[&str]) -> String {
    fs::create_dir_all(dir.join("dist/entries")).unwrap();
    let svc = format!("export default {{ v: {version:?}, setup() {{}} }};\n");
    let bm = serde_json::to_vec(&json!({
        "schema_version": 1, "shared_runtime_abi": "1.0",
        "files": { "dist/entries/service.mjs": format!("sha256:{:x}", Sha256::digest(svc.as_bytes())) }
    }))
    .unwrap();
    let cmds = commands
        .iter()
        .map(|c| format!("{c:?}"))
        .collect::<Vec<_>>()
        .join(", ");
    let cap = if commands.is_empty() {
        String::new()
    } else {
        format!("[host_capabilities]\ncommands=[{cmds}]\n")
    };
    let toml = format!(
        "id='{id}'\nname='Demo'\nversion='{version}'\nplugin_api=2\n\
         [build]\nmanifest='dist/manifest.build.json'\nshared_runtime_abi='1.0'\n{cap}\
         [[service]]\nid='service'\nbundle='dist/entries/service.mjs'\n"
    );
    fs::write(dir.join("dist/entries/service.mjs"), &svc).unwrap();
    fs::write(dir.join("dist/manifest.build.json"), &bm).unwrap();
    fs::write(dir.join("plugin.toml"), &toml).unwrap();
    content_digest(dir).unwrap()
}

fn pack_v2(root: &Path, id: &str, version: &str, commands: &[&str]) -> V2Art {
    let slug = id.replace('/', "_");
    let stage = root.join(format!("stage-{slug}-{version}"));
    let digest = write_v2_bundle(&stage, id, version, commands);
    let archive = root.join(format!("{slug}-{version}.tar.gz"));
    let mut b = Builder::new(GzEncoder::new(
        File::create(&archive).unwrap(),
        Compression::default(),
    ));
    for rel in [
        "plugin.toml",
        "dist/entries/service.mjs",
        "dist/manifest.build.json",
    ] {
        let data = fs::read(stage.join(rel)).unwrap();
        let mut h = Header::new_gnu();
        h.set_size(data.len() as u64);
        h.set_mode(0o644);
        h.set_cksum();
        b.append_data(&mut h, rel, data.as_slice()).unwrap();
    }
    b.into_inner().unwrap().finish().unwrap();
    let bytes = fs::read(&archive).unwrap();
    V2Art {
        version: version.into(),
        digest,
        sha256: format!("sha256:{:x}", Sha256::digest(&bytes)),
        size: bytes.len() as u64,
        archive,
    }
}

fn write_index(
    dest: &Path,
    source_id: &str,
    plugin_id: &str,
    art: &V2Art,
    url_override: Option<&str>,
) {
    let url = url_override
        .map(str::to_owned)
        .unwrap_or_else(|| art.archive.to_string_lossy().into());
    fs::create_dir_all(dest.parent().unwrap()).unwrap();
    let doc = json!({
        "schema_version": 1, "source_id": source_id, "updated_at": "2026-11-26T00:00:00Z",
        "plugins": [{
            "id": plugin_id, "name": "Demo", "author": "z-shell", "summary": "Demo",
            "category": "system", "tags": [], "latest_version": art.version,
            "releases": [{
                "version": art.version, "plugin_api": 2, "shared_runtime_abi": "1.0", "content_digest": art.digest,
                "artifact": { "kind": "archive", "url": url, "archive_sha256": art.sha256, "size_bytes": art.size }
            }]
        }]
    });
    fs::write(dest, serde_json::to_vec(&doc).unwrap()).unwrap();
}

fn src_cfg(
    id: &str,
    kind: PluginSourceKind,
    url: &str,
    seed: Option<PathBuf>,
    prio: u32,
) -> PluginSourceSettings {
    PluginSourceSettings {
        id: id.into(),
        name: id.into(),
        kind,
        url: url.into(),
        ref_name: None,
        index_path: None,
        local_seed_dir: seed,
        enabled: true,
        priority: prio,
    }
}

#[test]
fn path_lifecycle_pins_content_tracks_grants_and_never_restores_revoked_approval() {
    let work = tempdir().unwrap();
    let fx = Fx::new(work.path());
    let mgr = &fx.mgr;

    // 1. Empty capabilities still require explicit initial approval before enabling.
    let empty_root = work.path().join("empty-cap");
    write_v1(&empty_root, "demo/empty", "", "");
    let empty_id = mgr.add_path(&empty_root).unwrap().id;
    assert!(
        !mgr.audit(&empty_id).unwrap().diff.requires_approval() && mgr.enable(&empty_id).is_err()
    );
    mgr.approve(&empty_id).unwrap();
    assert!(mgr.enable(&empty_id).unwrap().enabled);

    // 2. Display-power grant epoch increments across external enable cycles & clears on reduction.
    let dp_root = work.path().join("dp-plugin");
    write_v1(
        &dp_root,
        "demo/dp",
        "",
        "[bus_permissions]\ndisplay_power = true",
    );
    let dp = mgr.add_path(&dp_root).unwrap();
    mgr.approve(&dp.id).unwrap();
    mgr.enable(&dp.id).unwrap();
    let epoch = mgr
        .display_power_grant_epoch(&dp.id, &dp.content_digest)
        .unwrap()
        .unwrap();
    let ext = PluginManager::new(fx.paths.clone());
    ext.disable(&dp.id).unwrap();
    ext.enable(&dp.id).unwrap();
    assert!(
        mgr.display_power_grant_epoch(&dp.id, &dp.content_digest)
            .unwrap()
            .unwrap()
            > epoch
    );

    write_v1(&dp_root, "demo/dp", "", "");
    let dp_sync = mgr.sync(&dp.id, OfflinePolicy::Offline).unwrap();
    let perms = mgr
        .approved_bus_permissions(&dp.id, &dp_sync.content_digest)
        .unwrap()
        .unwrap();
    assert!(dp_sync.enabled && !perms.display_power);
    assert_eq!(
        mgr.display_power_grant_epoch(&dp.id, &dp_sync.content_digest)
            .unwrap(),
        None
    );

    // 3. Content pinning, drift rejection, revocation, capability expansion/reduction, and 0600 registry.
    let root = work.path().join("main-plugin");
    write_v1(&root, "demo/hello", r#""tool", "tool""#, "");
    let added = mgr.add_path(&root).unwrap();
    let id = &added.id;
    assert!(!added.enabled && mgr.enable(id).is_err());
    let audit = mgr.audit(id).unwrap();
    assert!(audit.digest_matches && audit.diff.requires_approval());
    assert_eq!(
        audit.diff.added.host.commands.iter().collect::<Vec<_>>(),
        &["tool"]
    );

    mgr.approve(id).unwrap();
    assert!(mgr.enable(id).unwrap().enabled);
    mgr.disable(id).unwrap();
    assert!(
        mgr.enable(id).unwrap().enabled,
        "disable preserves approval"
    );

    fs::write(root.join("worker.ts"), "export default 1").unwrap();
    assert!(!mgr.audit(id).unwrap().digest_matches && mgr.enable(id).is_err());

    mgr.revoke(id).unwrap();
    let synced = mgr.sync(id, OfflinePolicy::Offline).unwrap();
    assert!(!synced.enabled && synced.revoked && mgr.enable(id).is_err());
    assert!(mgr.audit(id).unwrap().diff.requires_approval());
    assert!(
        !serde_json::to_string(&mgr.list().unwrap())
            .unwrap()
            .contains("not-for-the-bus")
    );

    let reg = fx.paths.plugins_registry_file();
    assert_eq!(
        fs::metadata(&reg).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let disk: Value = serde_json::from_slice(&fs::read(reg).unwrap()).unwrap();
    assert!(disk["schema_version"] == 2 && disk["desired_revision"].as_u64().unwrap() >= 1);
    let rec = &disk["plugins"][id.as_str()];
    assert!(
        rec.get("quarantine").is_none()
            && rec.get("accepted_build_id").is_none()
            && rec["approval"].is_null()
    );
    assert_eq!(rec["source"]["root"], root.to_str().unwrap());
    assert!(
        rec["source"]["bundle_path"]
            .as_str()
            .unwrap()
            .contains("/plugins/bundles/demo__hello/")
    );

    // Capability expansion disables & requires re-approval; reduction is covered by existing approval.
    mgr.approve(id).unwrap();
    assert!(mgr.enable(id).unwrap().enabled);
    write_v1(&root, "demo/hello", r#""tool", "other""#, "");
    assert!(!mgr.sync(id, OfflinePolicy::Offline).unwrap().enabled && mgr.enable(id).is_err());
    assert_eq!(
        mgr.audit(id).unwrap().diff.added.host.commands,
        BTreeSet::from(["other".into()])
    );
    write_v1(&root, "demo/hello", "", "");
    mgr.sync(id, OfflinePolicy::Offline).unwrap();
    assert!(!mgr.audit(id).unwrap().diff.requires_approval() && mgr.enable(id).unwrap().enabled);
}

#[test]
fn v1_to_v2_migration_never_escalates_privileges_and_preserves_local_source() {
    let work = tempdir().unwrap();
    let fx = Fx::new(work.path());
    let src_dir = work.path().join("legacy-plugin");
    write_v1(&src_dir, "demo/hello", r#""legacy-tool""#, "");
    let digest = content_digest(&src_dir).unwrap();

    let plugins_dir = fx
        .paths
        .plugins_registry_file()
        .parent()
        .unwrap()
        .to_path_buf();
    fs::create_dir_all(&plugins_dir).unwrap();
    let caps = json!({
        "host": { "commands": ["legacy-tool"], "imagePrefixes": [], "unixSockets": [], "namedSockets": [], "shellSurfaces": false, "controlChannel": false },
        "bus": { "topicsRead": [], "topicsPublish": [], "commandsRegister": [], "inhibitors": false }
    });
    let legacy = json!({
        "schema_version": 1,
        "plugins": { "demo/hello": {
            "id": "demo/hello", "name": "Hello", "version": "1.0.0", "plugin_api": 1,
            "source": { "kind": "path", "root": src_dir }, "content_digest": digest,
            "enabled": true, "revoked": false,
            "requested_capabilities": caps, "approved_capabilities": caps, "accepted_build_id": "legacy-build"
        }}
    });
    fs::write(
        plugins_dir.join("registry.json"),
        serde_json::to_vec(&legacy).unwrap(),
    )
    .unwrap();

    let list = fx.mgr.list().unwrap();
    assert_eq!(list.len(), 1);
    let item = &list[0];
    assert!(!item.enabled && !item.approved && item.migration_reapproval_required);
    assert!(
        plugins_dir.join("registry.v1.bak.json").is_file() && src_dir.join("worker.ts").is_file()
    );
    assert!(fx.mgr.enable(&item.id).is_err());
    assert!(
        fx.mgr
            .doctor()
            .unwrap()
            .iter()
            .any(|f| f.code == "migration_reapproval_required")
    );
}

#[test]
fn cross_source_conflict_safe_remove_bundled_upgrade_offline_cache_and_toctou_upgrade() {
    let work = tempdir().unwrap();
    let root = work.path();
    let fx = Fx::new(root);
    let id: PluginId = "z-shell/sample-keep".parse().unwrap();

    // 1. Offline install from bundled official seed v0.1.0.
    let seed = root.join("bundled-plugins");
    write_v2_bundle(
        &seed.join("sample-keep"),
        id.as_str(),
        "0.1.0",
        &["caffeinate"],
    );
    let sources = vec![src_cfg(
        "official",
        PluginSourceKind::HttpsJson,
        "https://plugins.z-shell.org/catalog-v1.json",
        Some(seed),
        100,
    )];
    let res_seed = fx.resolve(&sources, &id, None, "official", OfflinePolicy::Offline);
    let out = fx
        .mgr
        .install_from_catalog(&res_seed, OfflinePolicy::Offline)
        .unwrap();
    assert_eq!(out.resolved_from, ResolvedFrom::BundledOfficialSeed);
    fx.mgr.approve(&id).unwrap();
    fx.mgr.enable(&id).unwrap();

    // 2. Cross-source takeover via --path fails with SourceConflict.
    let rogue = root.join("rogue-nosleep");
    write_v1(&rogue, id.as_str(), "", "");
    assert!(matches!(
        fx.mgr.add_path(&rogue).unwrap_err(),
        PluginError::SourceConflict { .. }
    ));

    // 3. Same-capability upgrade v0.1.0 -> v0.2.0: TOCTOU mismatch fails; matching commit succeeds & cleans old bundle.
    let v2 = pack_v2(root, id.as_str(), "0.2.0", &["caffeinate"]);
    let cache = catalog_cache_paths(&fx.paths, &sources[0]).0;
    write_index(&cache, "official", id.as_str(), &v2, None);
    let res_v2 = fx.resolve(
        &sources,
        &id,
        Some("0.2.0"),
        "official",
        OfflinePolicy::Online,
    );
    let stg = fx
        .mgr
        .stage_upgrade(&id, &res_v2, OfflinePolicy::Online)
        .unwrap();
    assert!(!stg.requires_reapproval);
    let bad_dig = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
    assert!(matches!(
        fx.mgr.commit_upgrade(
            &stg,
            bad_dig,
            &stg.to_digest,
            UpgradeApprovalMode::KeepExistingOnly
        ),
        Err(PluginError::ToctouMismatch)
    ));
    let up = fx
        .commit(&stg, UpgradeApprovalMode::KeepExistingOnly)
        .unwrap();
    assert!(up.version == "0.2.0" && up.enabled);
    assert!(
        !bundle_dir_for(
            &fx.paths.plugins_bundles_dir(),
            &id,
            &out.summary.content_digest
        )
        .exists()
    );

    // 4. Offline remote install: missing bundle -> OfflineModeBlocked; cached bundle -> LocalVerifiedCache.
    fx.mgr
        .remove(&id, RemoveSettingsPolicy::KeepSettings)
        .unwrap();
    let rem_srcs = vec![src_cfg(
        "remote-test",
        PluginSourceKind::HttpsJson,
        "https://plugins.z-shell.org/remote-test.json",
        None,
        200,
    )];
    let missing = V2Art {
        version: "0.3.0".into(),
        digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into(),
        archive: PathBuf::new(),
        sha256: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
        size: 100,
    };
    write_index(
        &catalog_cache_paths(&fx.paths, &rem_srcs[0]).0,
        "remote-test",
        id.as_str(),
        &missing,
        Some("https://plugins.z-shell.org/missing.tar.gz"),
    );
    let res_miss = fx.resolve(
        &rem_srcs,
        &id,
        Some("0.3.0"),
        "remote-test",
        OfflinePolicy::Offline,
    );
    assert!(matches!(
        fx.mgr
            .install_from_catalog(&res_miss, OfflinePolicy::Offline),
        Err(PluginError::OfflineModeBlocked)
    ));

    fx.mgr
        .install_from_catalog(&res_seed, OfflinePolicy::Offline)
        .unwrap();
    let _pre = fx
        .mgr
        .stage_upgrade(&id, &res_v2, OfflinePolicy::Online)
        .unwrap();
    fx.mgr
        .remove(&id, RemoveSettingsPolicy::KeepSettings)
        .unwrap();
    write_index(
        &cache,
        "official",
        id.as_str(),
        &v2,
        Some("https://plugins.z-shell.org/cached-0.2.0.tar.gz"),
    );
    let res_cached = fx.resolve(
        &sources,
        &id,
        Some("0.2.0"),
        "official",
        OfflinePolicy::Offline,
    );
    assert_eq!(
        fx.mgr
            .install_from_catalog(&res_cached, OfflinePolicy::Offline)
            .unwrap()
            .resolved_from,
        ResolvedFrom::LocalVerifiedCache
    );
    fx.mgr.approve(&id).unwrap();
    fx.mgr.enable(&id).unwrap();

    // 5. Capability-expanding upgrade fails under KeepExistingOnly, succeeds under ApproveExpanded.
    let v3 = pack_v2(
        root,
        id.as_str(),
        "0.3.0",
        &["caffeinate", "systemd-inhibit"],
    );
    write_index(&cache, "official", id.as_str(), &v3, None);
    let res_v3 = fx.resolve(
        &sources,
        &id,
        Some("0.3.0"),
        "official",
        OfflinePolicy::Online,
    );
    let stg3 = fx
        .mgr
        .stage_upgrade(&id, &res_v3, OfflinePolicy::Online)
        .unwrap();
    assert!(stg3.requires_reapproval);
    assert!(matches!(
        fx.commit(&stg3, UpgradeApprovalMode::KeepExistingOnly),
        Err(PluginError::CapabilityExpansionRequiresApproval(_))
    ));
    let up3 = fx
        .commit(&stg3, UpgradeApprovalMode::ApproveExpanded)
        .unwrap();
    assert!(up3.version == "0.3.0" && up3.approved && up3.enabled);

    // 6. Safe remove for --path preserves source, honors PurgeSettings, and audit computes net_added.
    let dev_src = root.join("dev-plugin");
    write_v1(&dev_src, "demo/hello", r#""dev-cmd""#, "");
    let dev = fx.mgr.add_path(&dev_src).unwrap();
    let cfg = ConfigStore::new(fx.paths);
    let patch = serde_json::Map::from_iter([("token".into(), json!("dev-secret"))]);
    cfg.patch_plugin_settings(&dev.id, &patch).unwrap();
    assert_eq!(
        fx.mgr
            .audit(&dev.id)
            .unwrap()
            .net_added_host_capabilities
            .commands,
        BTreeSet::from(["dev-cmd".into()])
    );
    fx.mgr
        .remove(&dev.id, RemoveSettingsPolicy::PurgeSettings)
        .unwrap();
    assert!(
        dev_src.join("worker.ts").is_file()
            && !cfg
                .load_settings()
                .unwrap()
                .plugin_settings
                .contains_key(&dev.id)
    );
}

#[test]
fn revocation_between_preview_and_confirmation_fails_without_mutating_registry_and_redacts_paths() {
    let work = tempdir().unwrap();
    let root = work.path();
    let fx = Fx::new(root);

    let local = root.join("secret-local-plugin");
    write_v1(&local, "demo/hello", r#""local-tool""#, "");
    let stg = fx.mgr.stage_install_path(&local).unwrap();
    let out = fx
        .mgr
        .commit_install(
            &stg,
            &stg.source_identity,
            &stg.content_digest,
            &stg.requested_capabilities,
            false,
        )
        .unwrap();
    assert!(
        !out.summary
            .redacted_for_public()
            .source_identity
            .contains("secret-local-plugin")
    );

    // Concurrent revocation before approve_reviewed fails without mutating registry.json.
    let (prev, caps) = fx.mgr.plugin_capabilities(&out.summary.id).unwrap();
    fx.mgr.revoke(&out.summary.id).unwrap();
    let reg_before = fs::read(fx.paths.plugins_registry_file()).unwrap();
    let err = fx
        .mgr
        .approve_reviewed(
            &prev.id,
            &prev.source_identity,
            &prev.content_digest,
            &caps,
            false,
        )
        .unwrap_err();
    assert!(
        matches!(err, PluginError::Revoked(_))
            && fs::read(fx.paths.plugins_registry_file()).unwrap() == reg_before
    );

    // Concurrent revocation between stage_upgrade and commit_upgrade_reviewed also fails cleanly.
    let seed = root.join("seed");
    write_v2_bundle(&seed.join("demo"), "acme/demo", "0.1.0", &[]);
    let v2 = pack_v2(root, "acme/demo", "0.2.0", &[]);
    let idx = root.join("catalog-v1.json");
    write_index(&idx, "official", "acme/demo", &v2, None);
    let srcs = vec![src_cfg(
        "official",
        PluginSourceKind::LocalFile,
        idx.to_str().unwrap(),
        Some(seed),
        100,
    )];
    let demo_id: PluginId = "acme/demo".parse().unwrap();

    let r1 = fx.resolve(
        &srcs,
        &demo_id,
        Some("0.1.0"),
        "official",
        OfflinePolicy::Offline,
    );
    fx.mgr
        .install_from_catalog(&r1, OfflinePolicy::Offline)
        .unwrap();
    fx.mgr.approve(&demo_id).unwrap();
    let r2 = fx.resolve(
        &srcs,
        &demo_id,
        Some("0.2.0"),
        "official",
        OfflinePolicy::Offline,
    );
    let stg_up = fx
        .mgr
        .stage_upgrade(&demo_id, &r2, OfflinePolicy::Offline)
        .unwrap();

    fx.mgr.revoke(&demo_id).unwrap();
    let reg_rev = fs::read(fx.paths.plugins_registry_file()).unwrap();
    let u_err = fx
        .mgr
        .commit_upgrade_reviewed(
            &stg_up,
            &stg_up.from_digest,
            &stg_up.to_digest,
            stg_up.requested_capabilities(),
            UpgradeApprovalMode::ApproveExpanded,
            true,
        )
        .unwrap_err();
    assert!(
        matches!(u_err, PluginError::Revoked(_))
            && fs::read(fx.paths.plugins_registry_file()).unwrap() == reg_rev
    );

    // Missing Source::Path root is reported by doctor() with redacted public message.
    fs::remove_dir_all(&local).unwrap();
    let findings = fx.mgr.doctor().unwrap();
    let finding = findings
        .iter()
        .find(|f| f.code == "path_source_unreadable")
        .unwrap();
    assert!(
        !finding
            .redacted_for_public()
            .message
            .contains("secret-local-plugin")
    );
}
