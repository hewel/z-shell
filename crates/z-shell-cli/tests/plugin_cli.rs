use flate2::{Compression, write::GzEncoder};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread::JoinHandle;
use tar::{Builder, Header};
use tempfile::{TempDir, tempdir};
use z_shell_bus::{BusHub, BusServer, ShutdownHandle, UpdateKind};
use z_shell_protocol::{PluginId, TopicName};

struct CliFixture {
    dir: TempDir,
    cfg: PathBuf,
    state: PathBuf,
    cache: PathBuf,
}

impl CliFixture {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let (cfg, state, cache) = (
            dir.path().join("config"),
            dir.path().join("state"),
            dir.path().join("cache"),
        );
        fs::create_dir_all(&cfg).unwrap();
        Self {
            dir,
            cfg,
            state,
            cache,
        }
    }

    fn root(&self) -> &Path {
        self.dir.path()
    }

    fn run_opts(&self, args: &[&str], bus: Option<&Path>, stdin_input: Option<&str>) -> Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_z-shell"));
        cmd.args([
            "--config-dir",
            self.cfg.to_str().unwrap(),
            "--state-dir",
            self.state.to_str().unwrap(),
            "--cache-dir",
            self.cache.to_str().unwrap(),
            "--json",
        ])
        .args(args)
        .env_remove("Z_SHELL_BUS_SOCKET")
        .env_remove("WAYLAND_DISPLAY");
        if let Some(sock) = bus {
            cmd.env("Z_SHELL_BUS_SOCKET", sock);
        }
        if let Some(input) = stdin_input {
            let mut child = cmd
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .as_mut()
                .unwrap()
                .write_all(input.as_bytes())
                .unwrap();
            child.wait_with_output().unwrap()
        } else {
            cmd.stdin(Stdio::null()).output().unwrap()
        }
    }

    fn ok(&self, args: &[&str]) -> Value {
        self.ok_bus(args, None)
    }

    fn ok_bus(&self, args: &[&str], bus: Option<&Path>) -> Value {
        let out = self.run_opts(args, bus, None);
        assert!(
            out.status.success(),
            "z-shell {args:?} failed:\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }
}

struct MockBus {
    sock: PathBuf,
    shutdown: ShutdownHandle,
    thread: Option<JoinHandle<()>>,
}

impl MockBus {
    fn spawn(root: &Path, name: &str, plugins_topic: Value) -> Self {
        let sock = root.join(format!("{name}-bus.sock"));
        let host = root.join(format!("{name}-host.sock"));
        let lock = root.join(format!("{name}-daemon.lock"));
        let hub = BusHub::new(name, root.join(format!("{name}-media")));
        hub.publish_core_topic(
            TopicName::try_new("plugins").unwrap(),
            plugins_topic,
            UpdateKind::SourceBaseline,
        );
        let (tx, rx) = std::sync::mpsc::channel();
        let bind = sock.clone();
        let thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let _g = rt.enter();
            let srv = BusServer::bind(bind, host, lock, hub).unwrap();
            tx.send(srv.shutdown_handle()).unwrap();
            let _ = rt.block_on(srv.serve());
        });
        Self {
            sock,
            shutdown: rx.recv().unwrap(),
            thread: Some(thread),
        }
    }
}

impl Drop for MockBus {
    fn drop(&mut self) {
        self.shutdown.shutdown();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn write_tar_gz(dest: &Path, files: &[(&str, &[u8])]) -> String {
    let mut b = Builder::new(GzEncoder::new(
        File::create(dest).unwrap(),
        Compression::default(),
    ));
    for (rel, data) in files {
        let mut h = Header::new_gnu();
        h.set_size(data.len() as u64);
        h.set_mode(0o644);
        h.set_cksum();
        b.append_data(&mut h, rel, *data).unwrap();
    }
    b.into_inner().unwrap().finish().unwrap();
    format!("sha256:{:x}", Sha256::digest(fs::read(dest).unwrap()))
}

fn build_v2_release(root: &Path, version: &str, commands: &[&str]) -> Value {
    let svc = format!("export default {{ v: {version:?}, setup() {{}} }};\n");
    let bm = serde_json::to_vec(&json!({
        "schema_version": 1,
        "shared_runtime_abi": "1.0",
        "files": { "dist/entries/service.mjs": format!("sha256:{:x}", Sha256::digest(svc.as_bytes())) }
    }))
    .unwrap();
    let cmds = commands
        .iter()
        .map(|c| format!("{c:?}"))
        .collect::<Vec<_>>()
        .join(", ");
    let toml = format!(
        "id = \"z-shell/store-demo\"\nname = \"Store Demo\"\nversion = \"{version}\"\nplugin_api = 2\n\
         [build]\nmanifest = \"dist/manifest.build.json\"\nshared_runtime_abi = \"1.0\"\n\
         [host_capabilities]\ncommands = [{cmds}]\n[[service]]\nid = \"svc\"\nbundle = \"dist/entries/service.mjs\"\n"
    );
    let files = [
        ("plugin.toml", toml.as_bytes()),
        ("dist/entries/service.mjs", svc.as_bytes()),
        ("dist/manifest.build.json", bm.as_slice()),
    ];
    let tmp = tempdir().unwrap();
    for (rel, data) in &files {
        let p = tmp.path().join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, data).unwrap();
    }
    let archive = root.join(format!("store-{version}.tar.gz"));
    let sha = write_tar_gz(&archive, &files);
    json!({
        "version": version,
        "plugin_api": 2,
        "shared_runtime_abi": "1.0",
        "content_digest": z_shell_plugins::digest::content_digest(tmp.path()).unwrap(),
        "artifact": {
            "kind": "archive",
            "url": archive.to_str().unwrap(),
            "archive_sha256": sha,
            "size_bytes": fs::metadata(&archive).unwrap().len()
        }
    })
}

#[test]
fn rejects_host_and_socket_flags_on_plugin_subcommands() {
    let fx = CliFixture::new();
    for args in [
        vec!["--host", "plugin", "list"],
        vec!["--socket", "/tmp/forbidden.sock", "plugin", "list"],
    ] {
        assert_eq!(fx.run_opts(&args, None, None).status.code(), Some(2));
    }
}

#[test]
fn plugin_cli_lifecycle_archive_catalog_upgrade_remove_doctor_and_public_bus_convergence() {
    let fx = CliFixture::new();

    // 1. Archive install + offline pending_apply + safe remove --purge-settings.
    let arch_path = fx.root().join("arch.tar.gz");
    let arch_sha = write_tar_gz(
        &arch_path,
        &[
            ("plugin.toml", b"id='acme/arch'\nname='Archive'\nversion='1.0.0'\nplugin_api=1\n[[service]]\nid='worker'\nentry='worker.ts'\n"),
            ("worker.ts", b"export default { setup() {} };\n"),
        ],
    );
    fx.ok(&[
        "plugin",
        "add",
        "--archive",
        arch_path.to_str().unwrap(),
        "--sha256",
        &arch_sha,
    ]);
    fx.ok(&["plugin", "approve", "acme/arch"]);
    let en = fx.ok(&["plugin", "enable", "acme/arch"]);
    assert_eq!(en["convergence"]["apply_status"], "pending_apply");
    assert!(en["convergence"]["note"].as_str().is_some());

    let cfg_store = z_shell_config::ConfigStore::new(
        z_shell_config::ShellPaths::for_local_state(Some(fx.cfg.clone()), Some(fx.state.clone()))
            .unwrap(),
    );
    let arch_id: PluginId = "acme/arch".parse().unwrap();
    let patch = serde_json::Map::from_iter([("token".into(), json!("secret"))]);
    cfg_store.patch_plugin_settings(&arch_id, &patch).unwrap();
    assert_eq!(
        fx.ok(&["plugin", "remove", "acme/arch", "--purge-settings"])["settings_purged"],
        true
    );
    assert!(
        !cfg_store
            .load_settings()
            .unwrap()
            .plugin_settings
            .contains_key(&arch_id)
    );

    // 2. LocalFile catalog + install + upgrade confirmation + live public-bus convergence.
    let rel1 = build_v2_release(fx.root(), "0.1.0", &["tool-a"]);
    let rel2 = build_v2_release(fx.root(), "0.2.0", &["tool-a", "tool-b"]);
    let catalog_path = fx.root().join("catalog-v1.json");
    let write_cat = |rels: Vec<Value>| {
        let latest = rels.last().unwrap()["version"].clone();
        fs::write(
            &catalog_path,
            serde_json::to_vec(&json!({
                "schema_version": 1,
                "source_id": "local-test",
                "updated_at": "2026-11-25T00:00:00Z",
                "plugins": [{
                    "id": "z-shell/store-demo",
                    "name": "Store Demo",
                    "author": "z-shell",
                    "summary": "Demo store plugin",
                    "category": "system",
                    "tags": ["demo"],
                    "latest_version": latest,
                    "releases": rels
                }]
            }))
            .unwrap(),
        )
        .unwrap();
    };
    write_cat(vec![rel1.clone()]);
    fs::write(
        fx.cfg.join("settings.toml"),
        format!("[[plugins.sources]]\nid='local-test'\nname='Local'\nkind='local_file'\nurl='{}'\nenabled=true\npriority=10\n", catalog_path.display()),
    )
    .unwrap();

    fx.ok(&["plugin", "sources", "list"]);
    fx.ok(&["plugin", "sources", "refresh"]);
    assert_eq!(
        fx.ok(&["plugin", "search", "demo"])[0]["id"],
        "z-shell/store-demo"
    );
    fx.ok(&["plugin", "info", "z-shell/store-demo"]);

    assert_eq!(
        fx.run_opts(
            &[
                "plugin",
                "install",
                "z-shell/store-demo@0.1.0",
                "--source",
                "local-test",
                "--enable"
            ],
            None,
            None
        )
        .status
        .code(),
        Some(2)
    );
    fx.ok(&[
        "plugin",
        "install",
        "z-shell/store-demo@0.1.0",
        "--source",
        "local-test",
        "--approve",
        "--enable",
    ]);

    // v0.2.0 expands capabilities: missing --approve-capabilities or "n\n" aborts safely.
    write_cat(vec![rel1, rel2]);
    assert!(
        !fx.run_opts(
            &["plugin", "upgrade", "z-shell/store-demo", "--yes"],
            None,
            None
        )
        .status
        .success()
    );
    assert!(
        !fx.run_opts(
            &[
                "plugin",
                "upgrade",
                "z-shell/store-demo",
                "--approve-capabilities"
            ],
            None,
            Some("n\n")
        )
        .status
        .success()
    );

    let active_bus = MockBus::spawn(
        fx.root(),
        "active",
        json!({ "desired_revision": 100, "applied_desired_revision": 100, "plugins": [{ "id": "z-shell/store-demo", "runtime_state": "active" }] }),
    );
    let up = fx.ok_bus(
        &[
            "plugin",
            "upgrade",
            "--all",
            "--approve-capabilities",
            "--yes",
        ],
        Some(&active_bus.sock),
    );
    assert_eq!(up["upgraded"][0]["version"], "0.2.0");
    assert_eq!(up["convergence"]["apply_status"], "active");
    assert_eq!(up["convergence"]["applied_desired_revision"], 100);
    fx.ok(&["plugin", "doctor"]);
    drop(active_bus);

    // Static build daemon must report pending_apply with a non-empty guidance note.
    let static_bus = MockBus::spawn(
        fx.root(),
        "static",
        json!({ "desired_revision": 200, "applied_desired_revision": null, "runtime_overlay_supported": false, "plugins": [{ "id": "z-shell/store-demo", "runtime_state": "unknown" }] }),
    );
    let dis = fx.ok_bus(
        &["plugin", "disable", "z-shell/store-demo"],
        Some(&static_bus.sock),
    );
    assert_eq!(dis["convergence"]["apply_status"], "pending_apply");
    assert!(dis["convergence"]["applied_desired_revision"].is_null());
    assert!(
        !dis["convergence"]["note"]
            .as_str()
            .unwrap_or("")
            .trim()
            .is_empty()
    );
}
