//! End-to-end tests for `z-shelld` trust boundaries, atomic state persistence, reload deduplication,
//! cross-domain lock/PAM/logind/KDL/DPMS/plugin wiring, and graceful shutdown.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::Path;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tempfile::TempDir;
use tokio::task::JoinHandle;
use tokio::time::{Duration, timeout};
use z_shell_bus::{BusClient, ClientError, ShutdownHandle};
use z_shell_config::{ConfigStore, ShellPaths, ThemeMode, UserSettings, WallpaperFit};
use z_shell_plugins::{catalog_media, registry::PluginManager};
use z_shell_protocol::{
    CommandInvokeParams, CommandInvokeResult, CommandName, ErrorCode, PluginId, RpcError,
    ServerMessage, TopicName, TopicUpdate, methods,
};
use z_shelld::{DaemonApp, DaemonBus, DaemonOptions};

fn isolated_paths(r: &Path) -> ShellPaths {
    let p = ShellPaths::from_roots(
        r.join("config"),
        r.join("state"),
        r.join("runtime"),
        r.join("runtime/bus.sock"),
    );
    p.ensure_dirs().unwrap();
    p
}

struct TestDaemon {
    paths: ShellPaths,
    shutdown: ShutdownHandle,
    task: JoinHandle<anyhow::Result<()>>,
}

impl TestDaemon {
    fn boot(paths: ShellPaths) -> Self {
        let app = DaemonApp::bootstrap(paths.clone()).unwrap();
        let shutdown = app.shutdown_handle();
        Self {
            paths,
            shutdown,
            task: tokio::spawn(app.run()),
        }
    }
    fn boot_with(paths: ShellPaths, options: DaemonOptions) -> Self {
        let app = DaemonApp::bootstrap_with_options(paths.clone(), options).unwrap();
        let shutdown = app.shutdown_handle();
        Self {
            paths,
            shutdown,
            task: tokio::spawn(app.run()),
        }
    }
    async fn public(&self) -> BusClient {
        BusClient::connect(self.paths.socket_path()).await.unwrap()
    }
    async fn host(&self) -> BusClient {
        BusClient::connect(self.paths.host_socket_path())
            .await
            .unwrap()
    }
    async fn quit(self, host: &BusClient) -> CommandInvokeResult {
        let res = call(host, "quit", Vec::new(), None).await.unwrap();
        timeout(Duration::from_secs(3), self.task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        res
    }
    async fn stop(self) {
        self.shutdown.shutdown();
        timeout(Duration::from_secs(3), self.task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

async fn call(
    c: &BusClient,
    name: &str,
    args: Vec<String>,
    payload: Option<Value>,
) -> Result<CommandInvokeResult, ClientError> {
    c.invoke_command(CommandInvokeParams {
        name: CommandName::try_new(name).unwrap(),
        args,
        payload,
    })
    .await
}
async fn invoke(c: &BusClient, name: &str, payload: Value) -> Result<Value, ClientError> {
    call(c, name, Vec::new(), (!payload.is_null()).then_some(payload))
        .await
        .map(|r| r.data.unwrap_or(Value::Null))
}
async fn ok(c: &BusClient, name: &str, payload: Value) -> Value {
    invoke(c, name, payload).await.unwrap()
}
async fn ok_args(c: &BusClient, name: &str, args: &[&str]) -> Value {
    call(
        c,
        name,
        args.iter().map(|s| (*s).to_owned()).collect(),
        None,
    )
    .await
    .unwrap()
    .data
    .unwrap_or(Value::Null)
}
fn rpc_err<T: std::fmt::Debug>(res: Result<T, ClientError>) -> RpcError {
    match res.unwrap_err() {
        ClientError::Rpc(err) => err,
        other => panic!("expected Bus RPC error, got {other:?}"),
    }
}
async fn err(c: &BusClient, name: &str, payload: Value) -> ErrorCode {
    rpc_err(invoke(c, name, payload).await).code
}
fn topic(name: &str) -> TopicName {
    TopicName::try_new(name).unwrap()
}
async fn sub(c: &BusClient, name: &str) -> Value {
    c.subscribe(topic(name)).await.unwrap().data
}

async fn wait_topic(c: &mut BusClient, name: &str, pred: impl Fn(&Value) -> bool) -> TopicUpdate {
    timeout(Duration::from_secs(5), async {
        loop {
            let Some(ServerMessage::Notification { method, params }) = c.next_notification().await
            else {
                panic!("expected topic.update for {name}");
            };
            if method == methods::TOPIC_UPDATE {
                let upd: TopicUpdate = serde_json::from_value(params).unwrap();
                if upd.topic.as_str() == name && pred(&upd.data) {
                    break upd;
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {name}"))
}

async fn sub_until(c: &mut BusClient, name: &str, pred: impl Fn(&Value) -> bool) -> Value {
    let snap = sub(c, name).await;
    if pred(&snap) {
        snap
    } else {
        wait_topic(c, name, pred).await.data
    }
}

struct TestDbus {
    child: std::process::Child,
    address: String,
}
impl TestDbus {
    fn spawn() -> Self {
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};
        let mut child = Command::new("dbus-daemon")
            .args(["--session", "--nofork", "--nosyslog", "--print-address=1"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut address = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut address)
            .unwrap();
        let address = address.trim().to_owned();
        assert!(!address.is_empty());
        Self { child, address }
    }
    fn address(&self) -> &str {
        &self.address
    }
}
impl Drop for TestDbus {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn add_v2_plugin(root: &Path, mgr: &PluginManager, id: &str, perms: &str) -> Value {
    let b = root.join(format!("bundle-{}", id.replace('/', "_")));
    fs::create_dir_all(b.join("dist")).unwrap();
    let js = b"export default () => {};\n";
    fs::write(b.join("dist/service.mjs"), js).unwrap();
    let bm = json!({"schema_version": 1, "shared_runtime_abi": "1.0", "files": {"dist/service.mjs": format!("sha256:{:x}", Sha256::digest(js))}});
    fs::write(b.join("dist/manifest.build.json"), bm.to_string()).unwrap();
    let toml = format!(
        "id='{id}'\nname='Fixture'\nversion='0.1.0'\nplugin_api=2\n\
         [build]\nmanifest='dist/manifest.build.json'\nshared_runtime_abi='1.0'\n\
         [bus_permissions]\n{perms}\n[[service]]\nid='worker'\nbundle='dist/service.mjs'\n"
    );
    fs::write(b.join("plugin.toml"), toml).unwrap();
    let inst = mgr.add_path(b).unwrap();
    json!({"plugin_id": inst.id, "content_digest": inst.content_digest, "target": "niri"})
}

fn merge_obj(base: &Value, extra: Value) -> Value {
    let mut m = base.as_object().unwrap().clone();
    m.extend(extra.as_object().unwrap().clone());
    m.into()
}

async fn wait_until(mut cond: impl FnMut() -> bool) {
    timeout(Duration::from_secs(3), async {
        while !cond() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
}

async fn lock_session(
    public: &BusClient,
    host: &BusClient,
    generation: u64,
    register: bool,
) -> u64 {
    if register {
        ok(
            host,
            "host.session-register",
            json!({"ui_session_generation": generation}),
        )
        .await;
    }
    let lid = ok(public, "lock.request", Value::Null).await[0]["data"]["lock_id"]
        .as_u64()
        .unwrap();
    ok(
        host,
        "host.lock-ack",
        json!({"lock_id": lid, "ui_session_generation": generation}),
    )
    .await;
    lid
}

async fn wait_backend(public: &mut BusClient, expected: &str) -> TopicUpdate {
    wait_topic(public, "session.idle", |d| {
        d["screen_off_backend"] == expected
    })
    .await
}

#[tokio::test]
async fn user_theme_watches_missing_roots_imports_and_atomic_replacements() {
    use z_shell_config::{ThemeDirSource, ThemeSearchDir};
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("data/z-shell/themes");
    fs::create_dir_all(root.parent().unwrap()).unwrap();
    let paths = isolated_paths(temp.path()).with_theme_search_dirs(vec![ThemeSearchDir {
        source: ThemeDirSource::User,
        path: root.clone(),
    }]);
    fs::write(
        paths.settings_file(),
        "[theme]\nmode = 'light'\nuser_theme = 'night'\n",
    )
    .unwrap();
    let daemon = TestDaemon::boot(paths);
    let mut public = daemon.public().await;
    let host = daemon.host().await;
    sub_until(&mut public, "theme", |v| v["last_error"].is_string()).await;
    let theme = root.join("night");
    fs::create_dir_all(theme.join("parts")).unwrap();
    fs::write(theme.join("theme.toml"), "schema_version=1\nmodes=['dark']\n[palette]\nmode='static'\n[palette.dark]\nprimary='#112233'").unwrap();
    fs::write(theme.join("parts/bar.css"), ".first {}").unwrap();
    fs::write(theme.join("theme.css"), "@import 'parts/bar.css';").unwrap();
    let loaded = wait_topic(&mut public, "theme", |v| {
        v["scheme"]["primary"] == "#112233"
    })
    .await;
    assert_eq!(loaded.data["user_theme"]["mode_coerced"], true);
    assert!(loaded.data["user_theme"].get("css").is_none());
    let css = ok(&public, "theme.stylesheet", json!({})).await;
    assert!(css["css"].as_str().unwrap().contains(".first"));
    assert_eq!(css["css_sha256"], loaded.data["user_theme"]["css_sha256"]);
    fs::write(theme.join("parts/bar.css"), "a {").unwrap();
    let failed = wait_topic(&mut public, "theme", |v| v["last_error"].is_string()).await;
    assert_eq!(failed.data["scheme"], loaded.data["scheme"]);
    assert_eq!(ok(&public, "theme.stylesheet", json!({})).await, css);
    fs::write(theme.join("parts/tmp"), ".second {}").unwrap();
    fs::rename(theme.join("parts/tmp"), theme.join("parts/bar.css")).unwrap();
    let fixed = wait_topic(&mut public, "theme", |v| v["last_error"].is_null()).await;
    assert_ne!(fixed.data["user_theme"]["css_sha256"], css["css_sha256"]);
    let catalog = ok(&public, "theme.rescan", json!({})).await;
    assert_eq!(catalog, ok(&public, "theme.list", json!({})).await);
    assert_eq!(catalog["themes"][0]["valid"], true);
    let observer = daemon.public().await;
    assert_eq!(
        observer.subscribe(topic("theme")).await.unwrap().revision,
        fixed.revision
    );
    ok(
        &host,
        "settings.patch",
        json!({"theme":{"user_theme":null}}),
    )
    .await;
    let reset = ok(&public, "theme.get", json!({})).await;
    assert_eq!(reset["dark"], false);
    assert!(ok(&public, "theme.stylesheet", json!({})).await.is_null());
    let preview = ok(&public, "theme.stylesheet", json!({"id":"night"})).await;
    assert!(preview["css"].as_str().unwrap().contains(".second"));
    ok(&public, "theme.set", json!({"user_theme":"night"})).await;
    let kept = ok(&public, "theme.set", json!({"mode":"light"})).await;
    assert_eq!(kept["user_theme"]["id"], "night");
    let cleared = ok(&public, "theme.set", json!({"user_theme":null})).await;
    assert!(cleared["user_theme"].is_null());
    ok(
        &host,
        "settings.patch",
        json!({"theme":{"user_theme":"night"}}),
    )
    .await;
    assert_eq!(ok(&public, "theme.get", json!({})).await["dark"], true);
    daemon.stop().await;
}

// 1. Host trust, atomic state persistence, settings.patch / patch-plugin, and deduped settings reload.
#[tokio::test]
async fn enforces_host_trust_atomic_state_settings_patch_and_deduped_reload() {
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    fs::write(
        paths.settings_file(),
        "# Keep user comment\n[bar]\nposition = \"top\"\ngaps = 14\n",
    )
    .unwrap();

    let daemon = TestDaemon::boot(paths.clone());
    let mut public = daemon.public().await;
    let host = daemon.host().await;

    for (cmd, p) in [
        ("quit", Value::Null),
        ("state.set-table", json!({"key": "k", "value": 1})),
        ("settings.patch", json!({"bar": {"gaps": 8}})),
        (
            "settings.patch-plugin",
            json!({"plugin_id": "z-shell/example", "settings": {"a": 1}}),
        ),
    ] {
        assert_eq!(
            err(&public, cmd, p).await,
            ErrorCode::PermissionDenied,
            "{cmd}"
        );
    }

    assert_eq!(
        public.subscribe(topic("settings")).await.unwrap().revision,
        1
    );
    assert_eq!(
        call(&public, "settings.reload", vec![], None)
            .await
            .unwrap()
            .message
            .as_deref(),
        Some("settings unchanged")
    );
    assert!(
        timeout(Duration::from_millis(100), public.next_notification())
            .await
            .is_err()
    );

    fs::write(
        paths.settings_file(),
        "# Keep user comment\n[general]\noffline_mode=true\n[bar]\nposition='left'\ngaps=10\n",
    )
    .unwrap();
    ok(&public, "settings.reload", Value::Null).await;
    let upd = wait_topic(&mut public, "settings", |d| {
        d["general"]["offline_mode"] == true
    })
    .await;
    assert!(!upd.source_baseline && upd.revision == 2);

    let patched = ok(
        &host,
        "settings.patch",
        json!({
            "bar": {"style": "floating", "gaps": 8},
            "theme": {"motion_scheme": "expressive", "backdrop_blur": true, "seed_color": "#7C4DFF"}
        }),
    )
    .await;
    assert!(
        patched["bar"]["style"] == "floating" && patched["theme"]["motion_scheme"] == "expressive"
    );
    assert!(
        fs::read_to_string(paths.settings_file())
            .unwrap()
            .contains("# Keep user comment")
    );
    assert_eq!(
        wait_topic(&mut public, "settings", |d| d["bar"]["style"] == "floating")
            .await
            .data["theme"]["backdrop_blur"],
        true
    );
    assert_eq!(
        sub(&public, "theme").await["source"],
        json!({"kind": "seed", "value": "#7C4DFF"})
    );

    ok(
        &host,
        "settings.patch",
        json!({"theme": {"seed_color": null}}),
    )
    .await;
    assert_eq!(
        sub(&public, "theme").await["source"],
        json!({"kind": "seed", "value": "#6750a4"})
    );

    let pp = ok(&host, "settings.patch-plugin", json!({"plugin_id": "z-shell/sample-plugin", "settings": {"inhibit_scope": "idle", "poll_interval_ms": 5000}})).await;
    assert_eq!(pp["settings"]["poll_interval_ms"], 5000);
    assert_eq!(
        ok_args(&host, "settings.get-plugin", &["z-shell/sample-plugin"]).await["settings"]["inhibit_scope"],
        "idle"
    );

    let (r1, r2) = tokio::join!(
        invoke(
            &host,
            "state.set-table",
            json!({"key": "alpha", "value": {"v": 1}})
        ),
        invoke(
            &host,
            "state.set-table",
            json!({"key": "beta", "value": {"v": 2}})
        ),
    );
    r1.unwrap();
    r2.unwrap();
    assert_eq!(
        ok_args(&host, "state.get-table", &["alpha"]).await["value"]["v"],
        1
    );
    assert_eq!(
        ok_args(&host, "state.get-table", &["beta"]).await["value"]["v"],
        2
    );

    async fn state_rev(c: &BusClient) -> u64 {
        c.list_topics()
            .await
            .unwrap()
            .into_iter()
            .find(|t| t.topic.as_str() == "state")
            .unwrap()
            .revision
    }
    let rev0 = state_rev(&host).await;
    fs::set_permissions(paths.state_dir(), fs::Permissions::from_mode(0o500)).unwrap();
    let fail = invoke(
        &host,
        "state.set-table",
        json!({"key": "gamma", "value": {"v": 3}}),
    )
    .await;
    fs::set_permissions(paths.state_dir(), fs::Permissions::from_mode(0o700)).unwrap();
    assert!(fail.is_err());
    assert_eq!(
        ok_args(&host, "state.get-table", &["gamma"]).await["value"],
        Value::Null
    );
    assert_eq!(rev0, state_rev(&host).await);

    assert_eq!(
        daemon.quit(&host).await.message.as_deref(),
        Some("shutting down")
    );
    assert!(!paths.socket_path().exists() && !paths.host_socket_path().exists());
}

#[tokio::test]
async fn quick_tasks_transactions_share_disk_without_leaking_to_public_clients() {
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    let second = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("second"),
        dir.path().join("second/bus.sock"),
    );
    let opts = || {
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled)
    };
    let daemon = TestDaemon::boot_with(paths.clone(), opts());
    let other = TestDaemon::boot_with(second, opts());
    let host = daemon.host().await;
    let other_host = other.host().await;
    let mut public = daemon.public().await;
    let fresh = json!({"key": "quick_tasks", "fresh": true});
    let add = |text: &str| json!({"op": "add", "text": text});
    let private = "private-checklist-entry";
    for (command, payload) in [
        ("quick-tasks.apply", add(private)),
        ("state.get-table", fresh.clone()),
    ] {
        assert_eq!(
            err(&public, command, payload).await,
            ErrorCode::PermissionDenied
        );
    }
    assert_eq!(
        ok(&host, "state.get-table", fresh.clone()).await["value"],
        Value::Null
    );
    public.subscribe(topic("state")).await.unwrap();

    let (left, right) = tokio::join!(
        ok(&host, "quick-tasks.apply", add(&format!("  {private}  "))),
        ok(&other_host, "quick-tasks.apply", add("other display")),
    );
    let mut acknowledged = [
        left["next_id"].as_u64().unwrap(),
        right["next_id"].as_u64().unwrap(),
    ];
    acknowledged.sort_unstable();
    assert_eq!(acknowledged, [2, 3]);
    let stale_host = if left["next_id"] == 2 {
        &host
    } else {
        &other_host
    };
    assert_eq!(
        ok_args(stale_host, "state.get-table", &["quick_tasks"]).await["value"]["next_id"],
        2
    );
    let committed = ok(stale_host, "state.get-table", fresh.clone()).await["value"].clone();
    let tasks = committed["items"].as_array().unwrap();
    assert_eq!(committed["version"], 1);
    assert_eq!(committed["next_id"], 3);
    assert_eq!(
        tasks
            .iter()
            .map(|task| task["id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [1, 2]
    );
    let item = tasks.iter().find(|task| task["text"] == private).unwrap();
    assert!(tasks.iter().any(|task| task["text"] == "other display"));
    assert_eq!(item["done"], false);
    let set_done = json!({"op": "set_done", "id": item["id"], "done": true});
    let first = ok(&host, "quick-tasks.apply", set_done.clone()).await;
    assert_eq!(ok(&host, "quick-tasks.apply", set_done).await, first);
    assert!(
        first["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|task| task["id"] == item["id"] && task["done"] == true)
    );

    let update = wait_topic(&mut public, "state", |data| {
        data["table_keys"] == json!(["quick_tasks"])
    })
    .await;
    assert!(!update.data.to_string().contains(private));
    let snapshot = public.subscribe(topic("state")).await.unwrap();
    assert!(!snapshot.data.to_string().contains(private));
    assert!(
        !ok(&public, "state.get", Value::Null)
            .await
            .to_string()
            .contains(private)
    );
    let old_revision = snapshot.revision;

    for bad in [
        add(" \t "),
        add(&"é".repeat(257)),
        json!({"op": "set_done", "id": 999, "done": true}),
        json!({"op": "add", "text": private, "done": false}),
    ] {
        let denied = rpc_err(invoke(&host, "quick-tasks.apply", bad).await);
        assert_eq!(denied.code, ErrorCode::InvalidParams);
        assert!(!denied.message.contains(private));
    }
    assert_eq!(
        err(
            &host,
            "state.set-table",
            json!({"key": "quick_tasks", "value": {}})
        )
        .await,
        ErrorCode::InvalidParams
    );
    assert_eq!(
        err(
            &host,
            "state.get-table",
            json!({"key": "quick_tasks", "fresh": "true"})
        )
        .await,
        ErrorCode::InvalidParams
    );

    // Block the lock file itself to force a write failure without relying on UID permissions.
    let lock = paths.state_lock_file();
    fs::remove_file(&lock).unwrap();
    fs::create_dir(&lock).unwrap();
    assert_eq!(
        err(&host, "quick-tasks.apply", add("not committed")).await,
        ErrorCode::Internal
    );
    fs::remove_dir(&lock).unwrap();
    assert_eq!(
        ok(&host, "state.get-table", fresh.clone()).await["value"],
        first
    );
    assert_eq!(
        public.subscribe(topic("state")).await.unwrap().revision,
        old_revision
    );

    let store = ConfigStore::new(paths.clone());
    let boundary = "é".repeat(256);
    let seed = json!({
        "version": 1, "next_id": 200,
        "items": (1..200).map(|id| json!({"id": id, "text": "task", "done": false})).collect::<Vec<_>>()
    });
    store
        .update_state(|state| {
            state
                .tables
                .insert("quick_tasks".into(), serde_json::from_value(seed).unwrap());
            Ok(())
        })
        .unwrap();
    let full = ok(&host, "quick-tasks.apply", add(&boundary)).await;
    assert_eq!(
        full["items"][199],
        json!({"id": 200, "text": boundary, "done": false})
    );
    assert_eq!(
        err(&host, "quick-tasks.apply", add("one too many")).await,
        ErrorCode::InvalidParams
    );

    store
        .update_state(|state| {
            state
                .tables
                .get_mut("quick_tasks")
                .unwrap()
                .as_table_mut()
                .unwrap()
                .insert("version".into(), 2.into());
            Ok(())
        })
        .unwrap();
    assert_eq!(
        err(&host, "quick-tasks.apply", add("future table")).await,
        ErrorCode::InvalidParams
    );
    assert_eq!(
        ok(&host, "state.get-table", fresh.clone()).await["value"]["version"],
        2
    );

    fs::write(
        paths.state_file(),
        format!("[tables.quick_tasks]\ntext = \"{private}"),
    )
    .unwrap();
    let denied = rpc_err(invoke(&host, "quick-tasks.apply", add(private)).await);
    assert_eq!(denied.code, ErrorCode::Internal);
    assert!(!denied.message.contains(private));
    let failed_read = rpc_err(invoke(&host, "state.get-table", fresh).await);
    assert_eq!(failed_read.code, ErrorCode::Internal);
    assert!(!failed_read.message.contains(private));
    daemon.quit(&host).await;
    other.quit(&other_host).await;
}

// 2. Cross-domain lock protection across apps, notifications, clipboard, IME, polkit, PAM helper trust, and fail-closed host disconnect.
#[tokio::test]
async fn protects_cross_domain_state_on_session_lock_and_authenticates_with_trusted_pam_helper() {
    let dir = TempDir::new().unwrap();
    let bus = TestDbus::spawn();

    // Part A: Default bootstrap without a sibling PAM helper fails closed.
    {
        let untrusted = isolated_paths(&dir.path().join("untrusted"));
        let opts = DaemonOptions::new()
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled);
        let d = TestDaemon::boot_with(untrusted, opts);
        let (public, host) = (d.public().await, d.host().await);
        let lid = lock_session(&public, &host, 1, true).await;
        assert_eq!(
            err(
                &host,
                "host.lock-authenticate",
                json!({"password": "secret", "lock_id": lid, "ui_session_generation": 1})
            )
            .await,
            ErrorCode::Internal
        );
        d.quit(&host).await;
    }

    // Part B: Full cross-domain lock lifecycle with mock PAM helper, live D-Bus notifications, apps, IME, clipboard, and polkit.
    let paths = isolated_paths(dir.path());
    fs::write(paths.settings_file(), "[ime]\nmode = \"disabled\"\n").unwrap();
    let data_dir = dir.path().join("xdg-data");
    fs::create_dir_all(data_dir.join("applications")).unwrap();
    let marker = dir.path().join("launched.txt");
    let script = dir.path().join("launch-probe.sh");
    fs::write(
        &script,
        format!("#!/bin/sh\nprintf 'launched' > '{}'\n", marker.display()),
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(
        data_dir.join("applications/probe.desktop"),
        format!(
            "[Desktop Entry]\nType=Application\nName=Probe\nExec={}\n",
            script.display()
        ),
    )
    .unwrap();

    let pam = dir.path().join("mock-pam-helper.sh");
    fs::write(&pam, "#!/bin/sh\npayload=\"$(cat)\"\ncase \"$payload\" in\n *'\"password\":\"correct-password\"'*) printf '{\"status\":\"authenticated\"}\\n';;\n *) printf '{\"status\":\"denied\",\"message\":\"Invalid\"}\\n';;\nesac\n").unwrap();
    fs::set_permissions(&pam, fs::Permissions::from_mode(0o755)).unwrap();

    let daemon = TestDaemon::boot_with(
        paths.clone(),
        DaemonOptions::new()
            .with_pam_helper_path(&pam)
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Address(bus.address().into()))
            .with_xdg_data_dirs(vec![data_dir]),
    );
    let mut public = daemon.public().await;
    let mut host = daemon.host().await;

    assert_eq!(sub(&public, "desktop.ime").await["mode"], "disabled");
    fs::write(
        paths.settings_file(),
        "[ime]\nmode='indicator_only'\ncandidate_layout='vertical'\nswitch_osd=false\n[polkit]\nenabled=false\n\
         [idle]\npre_action_fade_seconds=3\n[[idle.rules]]\nname='quick-screen-off'\nenabled=true\ntimeout_seconds=45\naction='screen_off'\n",
    ).unwrap();
    ok(&public, "settings.reload", Value::Null).await;
    let ime_upd = wait_topic(&mut public, "desktop.ime", |d| {
        d["mode"] == "indicator_only"
    })
    .await;
    assert!(ime_upd.source_baseline && ime_upd.data["switch_osd"] == false);
    assert_eq!(sub(&public, "session.polkit").await["enabled"], false);
    let rules = ok(&public, "idle.status", Value::Null).await["rules"]
        .as_array()
        .unwrap()
        .clone();
    assert!(
        rules.len() == 1
            && rules[0]["name"] == "quick-screen-off"
            && rules[0]["timeout_seconds"] == 45
    );
    public.unsubscribe(topic("desktop.ime")).await.unwrap();
    public.unsubscribe(topic("session.polkit")).await.unwrap();

    for (cmd, p) in [
        (
            "host.lock-ack",
            json!({"lock_id": 1, "ui_session_generation": 1}),
        ),
        (
            "host.polkit-respond",
            json!({"request_id": 1, "response": "bad"}),
        ),
    ] {
        assert_eq!(err(&public, cmd, p).await, ErrorCode::PermissionDenied);
    }

    sub_until(&mut public, "desktop.apps", |d| d["available"] == true).await;
    sub_until(&mut public, "desktop.notifications", |d| {
        d["available"] == true
    })
    .await;
    ok(&public, "apps.launch", json!({"id": "probe.desktop"})).await;
    wait_until(|| marker.exists()).await;

    let dbus_conn = zbus::connection::Builder::address(bus.address())
        .unwrap()
        .build()
        .await
        .unwrap();
    let send_notif = |summary: &'static str| {
        let c = dbus_conn.clone();
        async move {
            c.call_method(
                Some("org.freedesktop.Notifications"),
                "/org/freedesktop/Notifications",
                Some("org.freedesktop.Notifications"),
                "Notify",
                &(
                    "ChatApp",
                    0u32,
                    "",
                    summary,
                    "Lock test",
                    vec!["open", "Open"],
                    std::collections::HashMap::<&str, zbus::zvariant::Value<'_>>::new(),
                    0i32,
                ),
            )
            .await
            .unwrap()
            .body()
            .deserialize::<u32>()
            .unwrap()
        }
    };
    let nid = send_notif("Secret DM").await;
    wait_topic(&mut public, "desktop.notifications", |d| {
        d["popups"].as_array().is_some_and(|p| p.len() == 1)
    })
    .await;

    // Engaging lock immediately hides popups, redacts history, suppresses polkit, and denies public actions.
    assert_eq!(sub(&host, "clipboard").await["locked"], "unlocked");
    ok(
        &host,
        "host.session-register",
        json!({"ui_session_generation": 3}),
    )
    .await;
    let lid = ok(&public, "lock.request", Value::Null).await[0]["data"]["lock_id"]
        .as_u64()
        .unwrap();
    let eng = sub(&public, "desktop.notifications").await;
    assert!(
        eng["popups"] == json!([])
            && eng["locked"] == "locked"
            && eng["history"] == json!([])
            && eng["history_count"] == 1
    );
    assert_eq!(
        sub(&public, "session.polkit").await["locked_suppressed"],
        true
    );
    public.unsubscribe(topic("session.polkit")).await.unwrap();

    for (cmd, p) in [
        ("apps.launch", json!({"id": "probe.desktop"})),
        (
            "notifications.invoke-action",
            json!({"id": nid, "action_key": "open"}),
        ),
        ("ime.toggle", Value::Null),
    ] {
        assert_eq!(
            err(&public, cmd, p).await,
            ErrorCode::PermissionDenied,
            "{cmd}"
        );
    }

    // Incoming notification while locked increments history_count without leaking popups or history.
    let _ = send_notif("Incoming while locked").await;
    let locked_n = wait_topic(&mut public, "desktop.notifications", |d| {
        d["history_count"] == 2
    })
    .await
    .data;
    assert!(locked_n["popups"] == json!([]) && locked_n["history"] == json!([]));

    ok(
        &host,
        "host.lock-ack",
        json!({"lock_id": lid, "ui_session_generation": 3}),
    )
    .await;
    wait_topic(&mut host, "clipboard", |d| d["locked"] == "locked").await;
    assert_eq!(
        err(&public, "clipboard.list", Value::Null).await,
        ErrorCode::PermissionDenied
    );

    // Mismatched username denied; omitted username with valid password unlocks and unredacts both notifications.
    assert_eq!(err(&host, "host.lock-authenticate", json!({"username": "not-this-uid", "password": "correct-password", "lock_id": lid, "ui_session_generation": 3})).await, ErrorCode::PermissionDenied);
    let approval = ok(
        &host,
        "host.lock-authenticate",
        json!({"password": "correct-password", "lock_id": lid, "ui_session_generation": 3}),
    )
    .await;
    ok(
        &host,
        "host.lock-consume-unlock",
        json!({"token": approval["token"], "lock_id": lid, "ui_session_generation": 3}),
    )
    .await;
    let unlocking = sub(&public, "desktop.notifications").await;
    assert!(unlocking["locked"] == "locked" && unlocking["history"] == json!([]));

    ok(
        &host,
        "host.lock-unlock-complete",
        json!({"lock_id": lid, "ui_session_generation": 3}),
    )
    .await;
    let unlocked = sub(&public, "desktop.notifications").await;
    assert!(unlocked["locked"] == "unlocked" && unlocked["history"].as_array().unwrap().len() == 2);
    fs::remove_file(&marker).unwrap();
    ok(&public, "apps.launch", json!({"id": "probe.desktop"})).await;
    wait_until(|| marker.exists()).await;

    // Host disconnect while locked stays fail-closed in phase="locked" with host_connected=false.
    let _ = lock_session(&public, &host, 3, false).await;
    let ls = sub(&public, "session.lock").await;
    assert!(ls["host_connected"] == true && ls["phase"] == "locked");
    drop(host);
    assert_eq!(
        wait_topic(&mut public, "session.lock", |d| d["host_connected"]
            == false)
        .await
        .data["phase"],
        "locked"
    );

    let shutdown_host = daemon.host().await;
    daemon.quit(&shutdown_host).await;
}

// 3. Wallpaper staging, durable state, theme synchronization, reload, and session lock gating.
#[tokio::test]
async fn wires_wallpaper_to_durable_state_theme_reload_and_session_lock() {
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    let store = ConfigStore::new(paths.clone());
    let mut settings = UserSettings::default();
    settings.wallpaper.directories = vec![dir.path().to_str().unwrap().into()];
    settings.theme.mode = ThemeMode::Light;
    store.save_settings(&settings).unwrap();
    let image = dir.path().join("desktop.png");
    image::RgbImage::from_pixel(40, 30, image::Rgb([28, 172, 80]))
        .save(&image)
        .unwrap();

    let daemon = TestDaemon::boot(paths.clone());
    let mut public = daemon.public().await;
    let host = daemon.host().await;
    let ready = sub_until(&mut public, "wallpaper", |d| d["available"] == true).await;
    assert!(ready["catalog_count"] == 1 && ready["current"].is_null());
    sub(&public, "theme").await;
    sub(&public, "state").await;

    let applied = ok(&public, "wallpaper.set", json!({"path": image})).await;
    let staged = Path::new(applied["current"]["media"]["path"].as_str().unwrap());
    assert!(
        staged.parent().unwrap() == paths.media_dir().join("wallpapers")
            && fs::symlink_metadata(staged).unwrap().is_file()
    );
    assert!(
        fs::read(staged).unwrap() == fs::read(&image).unwrap()
            && store.load_state().unwrap().last_wallpaper.as_ref() == Some(&image)
    );

    let mut updated = BTreeMap::new();
    timeout(Duration::from_secs(5), async {
        while updated.len() < 3 {
            if let Some(ServerMessage::Notification { method, params }) =
                public.next_notification().await
                && method == methods::TOPIC_UPDATE
            {
                let upd: TopicUpdate = serde_json::from_value(params).unwrap();
                assert!(!upd.source_baseline);
                updated.insert(upd.topic.as_str().to_owned(), upd.data);
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(updated["wallpaper"]["current"]["source_path"], json!(image));
    assert_eq!(updated["state"]["last_wallpaper"], json!(image));
    assert_eq!(
        updated["theme"]["source"],
        json!({"kind": "wallpaper_path", "value": image})
    );
    assert_eq!(updated["theme"]["dark"], false);

    settings.wallpaper.fit = WallpaperFit::Contain;
    settings.wallpaper.sync_theme = false;
    store.save_settings(&settings).unwrap();
    assert_eq!(
        ok(&public, "settings.reload", Value::Null).await["wallpaper"]["fit"],
        "contain"
    );
    let eff = sub(&public, "wallpaper").await;
    assert!(eff["sync_theme"] == false && eff["current"]["fit"] == "contain");

    let _ = lock_session(&public, &host, 1, true).await;
    assert_eq!(
        err(&public, "wallpaper.set", json!({"path": image})).await,
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        sub(&public, "wallpaper").await["current"]["source_path"],
        json!(image)
    );
    daemon.stop().await;
}

// 4. Plugin store trust, path redaction, preview blobs, external revocation watcher, and offline mode.
#[tokio::test]
async fn plugin_store_trust_redaction_blobs_revocation_watcher_and_offline() {
    use image::{ImageBuffer, ImageFormat, Rgba};
    use std::io::Cursor;

    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    let seed = dir.path().join("seed");
    let bundle = seed.join("sample-plugin");
    fs::create_dir_all(bundle.join("dist/entries")).unwrap();
    let js = b"export default () => {};\n";
    fs::write(bundle.join("dist/entries/service.mjs"), js).unwrap();
    let bm = json!({"schema_version": 1, "shared_runtime_abi": "1.0", "files": {"dist/entries/service.mjs": format!("sha256:{:x}", Sha256::digest(js))}});
    fs::write(
        bundle.join("dist/manifest.build.json"),
        serde_json::to_vec(&bm).unwrap(),
    )
    .unwrap();
    fs::write(bundle.join("plugin.toml"), "id='z-shell/sample-plugin'\nname='Sample'\nversion='0.1.0'\nplugin_api=2\n[build]\nmanifest='dist/manifest.build.json'\nshared_runtime_abi='1.0'\n[host_capabilities]\ncommands=['sample.ping']\n[[service]]\nid='svc'\nbundle='dist/entries/service.mjs'\n").unwrap();

    let mut png_bytes = Vec::new();
    ImageBuffer::from_pixel(16, 16, Rgba([103u8, 80, 164, 255]))
        .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .unwrap();
    fs::write(seed.join("icon.png"), &png_bytes).unwrap();
    let cat_path = dir.path().join("catalog.json");
    let digest = z_shell_plugins::digest::content_digest(&bundle).unwrap();
    let cat = json!({
        "schema_version": 1, "source_id": "local-seed", "updated_at": "2026-11-26T00:00:00Z",
        "plugins": [{
            "id": "z-shell/sample-plugin", "name": "Sample", "author": "z-shell", "summary": "Local seed",
            "category": "system", "tags": ["sample"], "icon_url": "icon.png",
            "icon_sha256": format!("sha256:{:x}", Sha256::digest(&png_bytes)), "latest_version": "0.1.0",
            "releases": [{"version": "0.1.0", "plugin_api": 2, "shared_runtime_abi": "1.0", "content_digest": digest,
                "artifact": {"kind": "local_seed", "bundle_dir": bundle.to_str().unwrap()}}]
        }]
    });
    fs::write(&cat_path, serde_json::to_vec(&cat).unwrap()).unwrap();
    fs::write(paths.settings_file(), format!("[[plugins.sources]]\nid='local-seed'\nname='Local'\nkind='local_file'\nurl='{}'\nlocal_seed_dir='{}'\nenabled=true\npriority=10\n", cat_path.display(), seed.display())).unwrap();

    let daemon = TestDaemon::boot(paths.clone());
    let mut public = daemon.public().await;
    let host = daemon.host().await;

    let init = sub(&public, "plugins").await;
    assert!(
        init["runtime_overlay_supported"] == false && init["applied_desired_revision"].is_null()
    );
    assert!(
        init["sources"][0]["url"]
            .as_str()
            .unwrap()
            .starts_with("local:sha256:")
    );

    for (cmd, p) in [
        ("plugins.sources.list", Value::Null),
        ("plugins.catalog.refresh", json!({})),
        ("plugins.catalog.fetch-blob", json!({"token": "abc"})),
        (
            "plugins.stage-install",
            json!({"kind": "catalog", "id": "z-shell/sample-plugin"}),
        ),
        ("plugins.enable", json!({"id": "z-shell/sample-plugin"})),
        ("plugins.revoke", json!({"id": "z-shell/sample-plugin"})),
        ("plugins.remove", json!({"id": "z-shell/sample-plugin"})),
    ] {
        assert_eq!(
            err(&public, cmd, p).await,
            ErrorCode::PermissionDenied,
            "{cmd}"
        );
    }

    ok(
        &host,
        "plugins.catalog.refresh",
        json!({"source_id": "local-seed"}),
    )
    .await;
    let list = ok(
        &public,
        "plugins.catalog.list",
        json!({"query": "sample", "limit": 10}),
    )
    .await;
    assert!(list["total"] == 1 && list["items"][0]["id"] == "z-shell/sample-plugin");

    let detail = ok_args(
        &public,
        "plugins.catalog.detail",
        &["z-shell/sample-plugin"],
    )
    .await;
    let off = &detail["offerings"][0];
    assert!(
        off["source_identity"]
            .as_str()
            .unwrap()
            .contains("local:sha256:")
    );
    let blob = ok(
        &host,
        "plugins.catalog.fetch-blob",
        json!({"token": off["icon"]["token"]}),
    )
    .await;
    let fetched: Vec<u8> = serde_json::from_value(blob["bytes"].clone()).unwrap();
    assert!(
        blob["mime"] == "image/png"
            && fetched.len() <= catalog_media::MAX_PREVIEW_PNG_BYTES
            && &fetched[..4] == b"\x89PNG"
    );

    let stg = ok(
        &host,
        "plugins.stage-install",
        json!({"kind": "catalog", "id": "z-shell/sample-plugin"}),
    )
    .await;
    let so = &stg["staged"];
    ok(&host, "plugins.commit-install", json!({
        "stage_token": stg["stage_token"], "expected_source_identity": so["source_identity"],
        "expected_content_digest": so["content_digest"], "expected_capabilities": so["requested_capabilities"], "approve_on_commit": false
    })).await;

    let mgr = PluginManager::new(paths.clone());
    let sid = PluginId::try_new("z-shell/sample-plugin").unwrap();
    let audit = mgr.audit(&sid).unwrap();
    mgr.revoke(&sid).unwrap();
    wait_topic(&mut public, "plugins", |d| {
        d["plugins"][0]["revoked"] == true
    })
    .await;

    assert_eq!(err(&host, "plugins.approve", json!({
        "id": "z-shell/sample-plugin", "expected_source_identity": audit.plugin.source_identity,
        "expected_content_digest": audit.current_content_digest, "expected_capabilities": so["requested_capabilities"], "allow_unrevoke": false
    })).await, ErrorCode::InvalidParams);

    ok(
        &host,
        "settings.patch",
        json!({"general": {"offline_mode": true}}),
    )
    .await;
    assert_eq!(
        err(&host, "plugins.catalog.refresh", json!({})).await,
        ErrorCode::Disabled
    );
    daemon.quit(&host).await;
}

// 5. Logind supervision: ServiceUnknown backoff, restart re-acquisition of delay+block inhibitors, Session.Lock, and Suspend gate.
#[tokio::test]
async fn supervises_logind_restart_inhibitors_session_lock_and_power_suspend() {
    use zbus::{
        Connection,
        connection::Builder,
        object_server::SignalEmitter,
        zvariant::{OwnedFd, OwnedObjectPath},
    };

    struct MockLogindManager {
        session_path: String,
        delay: Arc<AtomicUsize>,
        block: Arc<AtomicUsize>,
        suspends: Arc<AtomicUsize>,
    }
    #[zbus::interface(name = "org.freedesktop.login1.Manager")]
    impl MockLogindManager {
        #[zbus(name = "Inhibit")]
        fn inhibit(
            &self,
            _w: &str,
            _who: &str,
            _why: &str,
            mode: &str,
        ) -> zbus::fdo::Result<OwnedFd> {
            match mode {
                "delay" => {
                    self.delay.fetch_add(1, Ordering::SeqCst);
                }
                "block" => {
                    self.block.fetch_add(1, Ordering::SeqCst);
                }
                _ => {}
            }
            let (r, _) = std::os::unix::net::UnixStream::pair()
                .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
            Ok(OwnedFd::from(std::os::fd::OwnedFd::from(r)))
        }
        #[zbus(name = "GetSessionByPID")]
        fn get_session_by_pid(&self, _pid: u32) -> zbus::fdo::Result<OwnedObjectPath> {
            Ok(OwnedObjectPath::try_from(self.session_path.as_str()).unwrap())
        }
        #[zbus(name = "Suspend")]
        fn suspend(&self, _i: bool) -> zbus::fdo::Result<()> {
            self.suspends.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }
    struct MockLogindSession;
    #[zbus::interface(name = "org.freedesktop.login1.Session")]
    impl MockLogindSession {
        #[zbus(signal, name = "Lock")]
        async fn lock(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;
    }

    async fn serve_logind(
        addr: &str,
        path: &str,
    ) -> (
        Connection,
        Arc<AtomicUsize>,
        Arc<AtomicUsize>,
        Arc<AtomicUsize>,
    ) {
        let (delay, block, suspends) = (
            Arc::new(AtomicUsize::new(0)),
            Arc::new(AtomicUsize::new(0)),
            Arc::new(AtomicUsize::new(0)),
        );
        let mgr = MockLogindManager {
            session_path: path.into(),
            delay: Arc::clone(&delay),
            block: Arc::clone(&block),
            suspends: Arc::clone(&suspends),
        };
        let conn = Builder::address(addr)
            .unwrap()
            .name("org.freedesktop.login1")
            .unwrap()
            .serve_at("/org/freedesktop/login1", mgr)
            .unwrap()
            .serve_at(path, MockLogindSession)
            .unwrap()
            .build()
            .await
            .unwrap();
        (conn, delay, block, suspends)
    }

    let (dir, bus) = (TempDir::new().unwrap(), TestDbus::spawn());
    let paths = isolated_paths(dir.path());
    let mon = Builder::address(bus.address())
        .unwrap()
        .build()
        .await
        .unwrap();
    let mut mstream = zbus::MessageStream::from(&mon);
    mon.call_method(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        Some("org.freedesktop.DBus.Monitoring"),
        "BecomeMonitor",
        &(Vec::<&str>::new(), 0u32),
    )
    .await
    .unwrap();

    let daemon = TestDaemon::boot_with(
        paths,
        DaemonOptions::new()
            .with_logind_bus(DaemonBus::Address(bus.address().into()))
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled),
    );
    let mut public = daemon.public().await;
    let host = daemon.host().await;

    timeout(Duration::from_secs(3), async {
        use zbus::export::futures_core::Stream;
        let mut serial = None;
        loop {
            let item = std::future::poll_fn(|cx| std::pin::Pin::new(&mut mstream).poll_next(cx))
                .await
                .unwrap()
                .unwrap();
            match item.message_type() {
                zbus::message::Type::MethodCall
                    if item.header().member().map(|m| m.as_str()) == Some("Inhibit") =>
                {
                    serial = Some(item.primary_header().serial_num());
                }
                zbus::message::Type::Error
                    if serial.is_some() && item.header().reply_serial() == serial =>
                {
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    drop((mstream, mon));

    let (l1, d1, b1, _) = serve_logind(bus.address(), "/org/freedesktop/login1/session/s1").await;
    wait_until(|| d1.load(Ordering::SeqCst) > 0).await;

    let caff = ok(&public, "idle.caffeine", json!({"enabled": true})).await;
    assert!(caff["sleep_block_status"]["status"] == "held" && b1.load(Ordering::SeqCst) == 1);

    assert!(l1.release_name("org.freedesktop.login1").await.unwrap());
    drop(l1);
    let (l2, d2, b2, s2) = serve_logind(bus.address(), "/org/freedesktop/login1/session/s2").await;
    wait_until(|| d2.load(Ordering::SeqCst) > 0 && b2.load(Ordering::SeqCst) > 0).await;

    ok(
        &host,
        "host.session-register",
        json!({"ui_session_generation": 9}),
    )
    .await;
    assert_eq!(sub(&public, "session.lock").await["phase"], "unlocked");
    let sess2 = l2
        .object_server()
        .interface::<_, MockLogindSession>("/org/freedesktop/login1/session/s2")
        .await
        .unwrap();
    let lid = timeout(Duration::from_secs(3), async {
        loop {
            MockLogindSession::lock(sess2.signal_emitter())
                .await
                .unwrap();
            if let Ok(Some(ServerMessage::Notification { method, params })) =
                timeout(Duration::from_millis(120), public.next_notification()).await
                && method == methods::TOPIC_UPDATE
            {
                let upd: TopicUpdate = serde_json::from_value(params).unwrap();
                if upd.topic.as_str() == "session.lock" && upd.data["phase"] == "engaging" {
                    break upd.data["lock_id"].as_u64().unwrap();
                }
            }
        }
    })
    .await
    .unwrap();

    ok(
        &host,
        "host.lock-failed",
        json!({"lock_id": lid, "reason": "reset"}),
    )
    .await;
    ok(&public, "idle.caffeine", json!({"enabled": false})).await;
    ok(&host, "power.suspend", Value::Null).await;
    assert_eq!(s2.load(Ordering::SeqCst), 0);
    let eng = sub(&public, "session.lock").await;
    assert!(eng["phase"] == "engaging" && eng["sleep_hold"] == true);
    ok(
        &host,
        "host.lock-ack",
        json!({"lock_id": eng["lock_id"], "ui_session_generation": 9}),
    )
    .await;
    assert_eq!(s2.load(Ordering::SeqCst), 1);
    daemon.quit(&host).await;
}

async fn next_power_dispatch(host: &mut BusClient) -> Value {
    let Some(ServerMessage::Notification { method, params }) =
        timeout(Duration::from_secs(2), host.next_notification())
            .await
            .unwrap()
    else {
        panic!("expected display power dispatch");
    };
    assert_eq!(method, "host.display-power.dispatch");
    params
}

// 6. Display power provider auth, dispatch, error/timeout handling, lease lifecycle, and revocation.
#[tokio::test]
async fn display_power_provider_enforces_approval_dispatches_all_outputs_and_tracks_lease_lifetime()
{
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    let mgr = PluginManager::new(paths.clone());

    let unperm = add_v2_plugin(dir.path(), &mgr, "test/unpermitted", "");
    let unperm_id = PluginId::try_new("test/unpermitted").unwrap();
    mgr.approve(&unperm_id).unwrap();
    mgr.enable(&unperm_id).unwrap();

    let scope = add_v2_plugin(dir.path(), &mgr, "test/dpms", "display_power = true");
    let dpms_id = PluginId::try_new("test/dpms").unwrap();
    mgr.approve(&dpms_id).unwrap();
    mgr.enable(&dpms_id).unwrap();

    let opts = DaemonOptions::new()
        .without_wayland_outputs()
        .with_logind_bus(DaemonBus::Disabled)
        .with_polkit_bus(DaemonBus::Disabled)
        .with_session_bus(DaemonBus::Disabled);
    let daemon = TestDaemon::boot_with(paths.clone(), opts);
    let (mut public, mut host, other) = (
        daemon.public().await,
        daemon.host().await,
        daemon.host().await,
    );

    let dp_scope =
        json!({"plugin_id": scope["plugin_id"], "content_digest": scope["content_digest"]});
    let off = json!({"output_instance_id": "all", "mode": "off"});

    for s in ["register", "unregister", "reply"] {
        assert_eq!(
            err(
                &public,
                &format!("host.display-power.{s}"),
                json!("malformed")
            )
            .await,
            ErrorCode::PermissionDenied
        );
    }
    assert_eq!(
        err(
            &host,
            "host.display-power.register",
            json!({"plugin_id": unperm["plugin_id"], "content_digest": unperm["content_digest"]})
        )
        .await,
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        err(
            &host,
            "host.display-power.register",
            json!({"plugin_id": dpms_id, "content_digest": "stale"})
        )
        .await,
        ErrorCode::PermissionDenied
    );

    assert_eq!(
        sub(&public, "session.idle").await["screen_off_backend"],
        "unavailable"
    );
    assert_eq!(
        err(&public, "wayland.display_power.set", off.clone()).await,
        ErrorCode::Disabled
    );

    let lease = ok(&host, "host.display-power.register", dp_scope.clone()).await;
    assert!(!wait_backend(&mut public, "plugin").await.source_baseline);
    assert_eq!(
        ok(&public, "idle.status", Value::Null).await["screen_off_backend"],
        "plugin"
    );
    assert_eq!(
        err(&other, "host.display-power.register", dp_scope.clone()).await,
        ErrorCode::AlreadyExists
    );
    assert_eq!(
        err(&other, "host.display-power.unregister", lease.clone()).await,
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        err(
            &public,
            "wayland.display_power.set",
            json!({"output_instance_id": 42, "mode": "off"})
        )
        .await,
        ErrorCode::Disabled
    );

    // Corrupted registry fails closed and restores when repaired.
    let reg = paths.plugins_registry_file();
    let intact = fs::read(&reg).unwrap();
    fs::write(&reg, b"{").unwrap();
    assert_eq!(
        err(&other, "host.display-power.register", dp_scope.clone()).await,
        ErrorCode::Internal
    );
    assert_eq!(
        err(&public, "wayland.display_power.set", off.clone()).await,
        ErrorCode::Internal
    );
    wait_backend(&mut public, "unavailable").await;
    fs::write(&reg, intact).unwrap();
    wait_backend(&mut public, "plugin").await;

    for is_ok in [true, false] {
        let (res, ()) = tokio::join!(
            invoke(&public, "wayland.display_power.set", off.clone()),
            async {
                let mut d = next_power_dispatch(&mut host).await;
                assert!(d["lease_id"] == lease["lease_id"] && d["mode"] == "off");
                d.as_object_mut().unwrap().remove("mode");
                d["ok"] = json!(is_ok);
                if !is_ok {
                    d["error"] = json!("compositor rejected power change");
                }
                assert_eq!(
                    err(&other, "host.display-power.reply", d.clone()).await,
                    ErrorCode::PermissionDenied
                );
                ok(&host, "host.display-power.reply", d).await;
            }
        );
        if is_ok {
            res.unwrap();
        } else {
            let e = rpc_err(res);
            assert!(
                e.code == ErrorCode::Internal && e.message == "compositor rejected power change"
            );
        }
    }

    let (res, ev) = tokio::join!(
        timeout(
            Duration::from_secs(8),
            invoke(&public, "wayland.display_power.set", off.clone())
        ),
        next_power_dispatch(&mut host)
    );
    assert_eq!(rpc_err(res.unwrap()).code, ErrorCode::Timeout);
    assert_eq!(
        err(
            &host,
            "host.display-power.reply",
            json!({"lease_id": lease["lease_id"], "request_id": ev["request_id"], "ok": true})
        )
        .await,
        ErrorCode::NotFound
    );

    let (res, ()) = tokio::join!(
        invoke(&public, "wayland.display_power.set", off.clone()),
        async {
            assert_eq!(
                next_power_dispatch(&mut host).await["lease_id"],
                lease["lease_id"]
            );
            ok(&host, "host.display-power.unregister", lease.clone()).await;
        }
    );
    assert_eq!(rpc_err(res).code, ErrorCode::Disabled);
    wait_backend(&mut public, "unavailable").await;

    let renewed = ok(&host, "host.display-power.register", dp_scope.clone()).await;
    assert!(renewed["lease_id"].as_u64().unwrap() > lease["lease_id"].as_u64().unwrap());
    wait_backend(&mut public, "plugin").await;
    let (res, ()) = tokio::join!(
        invoke(&public, "wayland.display_power.set", off.clone()),
        async {
            assert_eq!(
                next_power_dispatch(&mut host).await["lease_id"],
                renewed["lease_id"]
            );
            drop(host);
        }
    );
    assert_eq!(rpc_err(res).code, ErrorCode::Disabled);
    wait_backend(&mut public, "unavailable").await;

    let old_l = ok(&other, "host.display-power.register", dp_scope.clone()).await;
    wait_backend(&mut public, "plugin").await;
    mgr.disable(&dpms_id).unwrap();
    mgr.enable(&dpms_id).unwrap();
    let rev_l = ok(&other, "host.display-power.register", dp_scope).await;
    assert_ne!(rev_l, old_l);
    assert_eq!(
        err(&other, "host.display-power.unregister", old_l).await,
        ErrorCode::NotFound
    );

    mgr.revoke(&dpms_id).unwrap();
    wait_backend(&mut public, "unavailable").await;
    assert_eq!(
        err(&public, "wayland.display_power.set", off).await,
        ErrorCode::Disabled
    );
    assert_eq!(
        err(&other, "host.display-power.unregister", rev_l).await,
        ErrorCode::NotFound
    );
    daemon.stop().await;
}

// 7. KDL live digest-bound authorization, ordered user graph reading, invalidations, and parser/include limits.
#[tokio::test]
async fn kdl_enforces_approval_reads_ordered_user_graph_and_publishes_only_invalidations() {
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    let mgr = PluginManager::new(paths.clone());
    let scope = add_v2_plugin(dir.path(), &mgr, "test/kdl", r#"kdl_read = ["niri"]"#);
    let kdl_id = PluginId::try_new("test/kdl").unwrap();

    let cfg = dir.path().join("niri");
    let root = cfg.join("custom.kdl");
    fs::create_dir_all(cfg.join("sub")).unwrap();
    fs::create_dir(cfg.join("z-shell")).unwrap();
    let leaf = cfg.join("sub/leaf.kdl");
    fs::write(&root, "(t)first (units)9_007_199_254_740_993 original=\"keep\" /- ignored=true /- \"discard\" enabled=true nothing=null\n/- ignored \"node\"\nblock /- { ignored; }\ninclude \"sub/left.kdl\"\ninclude \"sub/right.kdl\"\ninclude optional=true \"sub/missing.kdl\"\ninclude optional=true \"z-shell.kdl\"\nlast\n").unwrap();
    fs::write(cfg.join("sub/left.kdl"), "left\ninclude \"leaf.kdl\"\n").unwrap();
    fs::write(
        cfg.join("sub/right.kdl"),
        "right #true\ninclude \"leaf.kdl\"\n",
    )
    .unwrap();
    fs::write(&leaf, "leaf 0.00000000000000000001\n").unwrap();
    fs::write(
        cfg.join("z-shell.kdl"),
        "include optional=true \"z-shell/theme.kdl\"\n",
    )
    .unwrap();
    fs::write(cfg.join("z-shell/theme.kdl"), "generated\n").unwrap();

    let daemon = TestDaemon::boot_with(
        paths,
        DaemonOptions::new().with_kdl_target("niri", &root, "/bin/true"),
    );
    let (mut public, host) = (daemon.public().await, daemon.host().await);
    let read = || invoke(&host, "kdl.read", scope.clone());

    for cmd in [
        "kdl.read",
        "kdl.dropin.stage",
        "kdl.dropin.commit",
        "kdl.dropin.rollback",
    ] {
        assert_eq!(
            err(&public, cmd, json!("malformed")).await,
            ErrorCode::PermissionDenied
        );
    }
    assert_eq!(rpc_err(read().await).code, ErrorCode::PermissionDenied);
    mgr.approve(&kdl_id).unwrap();
    assert_eq!(rpc_err(read().await).code, ErrorCode::PermissionDenied);
    mgr.enable(&kdl_id).unwrap();

    for (f, v) in [
        ("content_digest", json!("stale")),
        ("plugin_id", json!("test/other")),
        ("target", json!("other")),
    ] {
        let mut bad = scope.clone();
        bad[f] = v;
        assert_eq!(
            err(&host, "kdl.read", bad).await,
            ErrorCode::PermissionDenied
        );
    }
    for cmd in [
        "kdl.dropin.stage",
        "kdl.dropin.commit",
        "kdl.dropin.rollback",
    ] {
        assert_eq!(
            err(&host, cmd, scope.clone()).await,
            ErrorCode::PermissionDenied
        );
    }

    let base = read().await.unwrap();
    assert!(base["root"] == "custom.kdl" && base["exists"] == true && base["valid"] == true);
    assert_eq!(
        sub(&public, "kdl.niri.changed").await,
        json!({"revision": base["revision"], "valid": true})
    );
    let nodes = base["user_nodes"].as_array().unwrap();
    assert_eq!(
        nodes
            .iter()
            .map(|n| n["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["first", "block", "left", "leaf", "right", "leaf", "last"]
    );
    assert_eq!(nodes[0]["ty"], "t");
    assert_eq!(
        nodes[0]["entries"],
        json!([
            {"name": null, "ty": "units", "value": {"kind": "number", "raw": "9_007_199_254_740_993"}},
            {"name": "original", "ty": null, "value": "keep"},
            {"name": "enabled", "ty": null, "value": true},
            {"name": "nothing", "ty": null, "value": null}
        ])
    );
    assert!(
        nodes[1]["children"].is_null()
            && nodes[3]["entries"][0]["value"]["raw"] == "0.00000000000000000001"
    );
    assert!(
        base["documents"][3]["dialect"] == "v2"
            && base["documents"][4]["managed"] == true
            && base["includes"][4]["status"] == "optional_missing"
    );

    // Atomic save, newly appearing optional include, ignored validation temp, and managed-only edit.
    let tmp = cfg.join("sub/.editor-temp");
    fs::write(&tmp, "replaced\n").unwrap();
    fs::rename(&tmp, &leaf).unwrap();
    let upd = wait_topic(&mut public, "kdl.niri.changed", |_| true).await;
    let fresh = read().await.unwrap();
    assert!(
        !upd.source_baseline
            && fresh["user_nodes"][3]["name"] == "replaced"
            && fresh["user_nodes"][5]["name"] == "replaced"
    );
    assert!(
        fresh["user_revision"].as_u64() > base["user_revision"].as_u64()
            && upd.data == json!({"revision": fresh["revision"], "valid": true})
    );

    fs::write(cfg.join("sub/missing.kdl"), "now_present\n").unwrap();
    let upd2 = wait_topic(&mut public, "kdl.niri.changed", |_| true).await;
    let fresh2 = read().await.unwrap();
    assert!(
        upd2.data == json!({"revision": fresh2["revision"], "valid": true})
            && fresh2["includes"][4]["status"] == "loaded"
            && fresh2["user_nodes"][6]["name"] == "now_present"
    );

    fs::write(cfg.join("sub/.z-shell-validation-artifact"), "not config").unwrap();
    assert!(
        timeout(Duration::from_millis(300), public.next_notification())
            .await
            .is_err()
    );

    fs::write(
        cfg.join("z-shell/theme.kdl"),
        "// Managed-only\nreplacement\n",
    )
    .unwrap();
    let m_upd = read().await.unwrap();
    assert!(
        m_upd["revision"].as_u64() > fresh2["revision"].as_u64()
            && m_upd["user_revision"] == fresh2["user_revision"]
    );

    // Parse errors, include cycles, escapes, internal symlink aliases, nesting/include/size limits, absent root, and revoke.
    fs::write(&leaf, "broken {\n").unwrap();
    let inv = read().await.unwrap();
    assert!(inv["valid"] == false && inv["error"].as_str().is_some());

    symlink(dir.path().join("missing-outside"), cfg.join("escape.kdl")).unwrap();
    fs::create_dir(cfg.join("folder.kdl")).unwrap();
    for (src, reason) in [
        ("include \"sub/left.kdl\"\n", "include_cycle"),
        ("include optional=true \"../outside.kdl\"\n", "path_escape"),
        (
            "include optional=true \"/not-a-config.kdl\"\n",
            "path_escape",
        ),
        ("include optional=true \"escape.kdl\"\n", "path_escape"),
        ("include optional=true \"folder.kdl\"\n", "invalid_include"),
        ("include \"absent.kdl\"\n", "invalid_include"),
    ] {
        fs::write(&root, src).unwrap();
        fs::write(&leaf, "include \"left.kdl\"\n").unwrap();
        let e = rpc_err(read().await);
        assert!(
            e.code == ErrorCode::InvalidParams && e.data.unwrap()["reason"] == reason,
            "{src}"
        );
    }

    fs::write(&leaf, "leaf #true\n").unwrap();
    symlink(&leaf, cfg.join("inside.kdl")).unwrap();
    symlink(
        cfg.join("sub/not-present.kdl"),
        cfg.join("missing-alias.kdl"),
    )
    .unwrap();
    fs::write(
        &root,
        "include optional=#true \"inside.kdl\"\ninclude optional=#true \"missing-alias.kdl\"\n",
    )
    .unwrap();
    let al = read().await.unwrap();
    assert!(
        al["documents"][0]["dialect"] == "v2"
            && al["user_nodes"][0]["name"] == "leaf"
            && al["includes"][1]["status"] == "optional_missing"
    );

    fs::write(
        &root,
        format!("{}end;\n{}\n", "outer { ".repeat(49), "}; ".repeat(49)),
    )
    .unwrap();
    let nest = read().await.unwrap();
    assert!(nest["valid"] == false && nest["error"].as_str().unwrap().contains("nesting"));

    let assert_lim = |r: Result<Value, ClientError>| {
        let e = rpc_err(r);
        assert!(e.code == ErrorCode::InvalidParams && e.data.unwrap()["reason"] == "include_limit");
    };
    fs::write(&root, "include \"0.kdl\"\n").unwrap();
    for i in 0..16 {
        fs::write(
            cfg.join(format!("{i}.kdl")),
            format!("include \"{}.kdl\"\n", i + 1),
        )
        .unwrap();
    }
    fs::write(cfg.join("16.kdl"), "leaf\n").unwrap();
    assert_lim(read().await);

    let mut inc = String::new();
    for i in 0..64 {
        use std::fmt::Write;
        writeln!(inc, "include \"{i}.kdl\"").unwrap();
        fs::write(cfg.join(format!("{i}.kdl")), "leaf\n").unwrap();
    }
    fs::write(&root, inc).unwrap();
    assert_lim(read().await);

    fs::write(&root, "x".repeat(256 * 1024 + 1)).unwrap();
    assert_lim(read().await);
    let cmt = format!("//{}\n", "x".repeat(220 * 1024));
    for i in 0..5 {
        fs::write(cfg.join(format!("{i}.kdl")), &cmt).unwrap();
    }
    fs::write(&root, "include \"0.kdl\"\ninclude \"1.kdl\"\ninclude \"2.kdl\"\ninclude \"3.kdl\"\ninclude \"4.kdl\"\n").unwrap();
    assert_lim(read().await);

    fs::remove_file(&root).unwrap();
    let abs = read().await.unwrap();
    assert!(abs["exists"] == false && abs["valid"] == true && abs["user_nodes"] == json!([]));
    mgr.revoke(&kdl_id).unwrap();
    assert_eq!(rpc_err(read().await).code, ErrorCode::PermissionDenied);

    drop((host, public));
    daemon.stop().await;
}

// 8. KDL standalone drop-in validation, commit, rollback, flock, TOCTOU, and unowned conflict protection.
#[tokio::test]
async fn kdl_validates_standalone_and_rolls_back_only_unchanged_owned_dropins() {
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    let mgr = PluginManager::new(paths.clone());
    let scope = add_v2_plugin(
        dir.path(),
        &mgr,
        "test/kdl",
        "kdl_read = [\"niri\"]\nkdl_manage = [\"niri\"]",
    );
    let kdl_id = PluginId::try_new("test/kdl").unwrap();
    mgr.approve(&kdl_id).unwrap();
    mgr.enable(&kdl_id).unwrap();

    let cfg = dir.path().join("niri");
    let (root, managed) = (cfg.join("config.kdl"), cfg.join("z-shell"));
    let (theme, validator, log) = (
        managed.join("theme.kdl"),
        dir.path().join("validator"),
        dir.path().join("validator-path"),
    );
    fs::create_dir_all(&managed).unwrap();
    let orig_root = "user_config\ninclude optional=true \"z-shell.kdl\"\n";
    fs::write(&root, orig_root).unwrap();
    fs::write(
        &validator,
        "#!/bin/sh\nset -eu\n[ \"$#\" = 3 ] && [ \"$1\" = validate ] && [ \"$2\" = -c ]\ncase \"$3\" in *.kdl) ;; *) exit 80 ;; esac\n[ \"$(stat -c %a \"$3\")\" = 600 ]\nprintf '%s' \"$3\" > \"${0%/*}/validator-path\"\n! grep -q user_config \"$3\" || exit 81\nif grep -q reject \"$3\"; then head -c 20000 /dev/zero | tr '\\000' X >&2; exit 42; fi\nif grep -q stall \"$3\"; then sleep 30; fi\n",
    ).unwrap();
    fs::set_permissions(&validator, fs::Permissions::from_mode(0o700)).unwrap();

    let daemon = TestDaemon::boot_with(
        paths,
        DaemonOptions::new().with_kdl_target("niri", &root, &validator),
    );
    let (host, second) = (daemon.host().await, daemon.host().await);
    let call_kdl = |cmd, f| invoke(&host, cmd, merge_obj(&scope, f));
    let stage = |frag, c: Option<&str>| {
        call_kdl("kdl.dropin.stage", json!({"fragment": frag, "content": c}))
    };
    let commit = |id: &Value| call_kdl("kdl.dropin.commit", json!({"stage_id": id}));
    let rollback = |id: &Value| call_kdl("kdl.dropin.rollback", json!({"commit_id": id}));
    let reason = |r| rpc_err(r).data.unwrap()["reason"].clone();

    assert_eq!(
        rpc_err(call_kdl("kdl.dropin.stage", json!({"fragment": "theme"})).await).code,
        ErrorCode::InvalidParams
    );
    for (frag, c, exp) in [
        ("../theme", "candidate\n", "invalid_fragment"),
        ("entrypoint", "not-an-include\n", "invalid_fragment"),
        (
            "entrypoint",
            "include optional=true \"z-shell/unowned.kdl\"\n",
            "invalid_fragment",
        ),
        (
            "entrypoint",
            "include \"z-shell/theme.kdl\"\n",
            "invalid_fragment",
        ),
        (
            "theme",
            "include optional=true \"z-shell/theme.kdl\"\n",
            "invalid_fragment",
        ),
        ("theme", "broken {\n", "validation_failed"),
    ] {
        assert_eq!(reason(stage(frag, Some(c)).await), exp);
    }
    assert!(!log.exists());

    let cur = call_kdl("kdl.read", json!({})).await.unwrap();
    assert_eq!(
        reason(
            call_kdl(
                "kdl.dropin.stage",
                json!({"fragment": "theme", "content": "ok\n", "expected_revision": 0})
            )
            .await
        ),
        "revision_conflict"
    );

    let prev = "// Managed by z-shell\nprevious\n";
    fs::write(&theme, prev).unwrap();
    let rej = rpc_err(stage("theme", Some("reject\n")).await);
    let det = rej.data.unwrap();
    let diag = det["diagnostics"].as_str().unwrap();
    assert!(
        rej.code == ErrorCode::InvalidParams
            && det["reason"] == "validation_failed"
            && det["status"] == 42
            && !diag.is_empty()
            && diag.len() <= 16 * 1024
    );
    assert!(
        !Path::new(&fs::read_to_string(&log).unwrap()).exists()
            && fs::read_to_string(&theme).unwrap() == prev
    );
    assert_eq!(
        rpc_err(stage("theme", Some("stall\n")).await).code,
        ErrorCode::Timeout
    );
    assert!(!Path::new(&fs::read_to_string(&log).unwrap()).exists());

    let new = "// Managed by z-shell\nreplacement\n";
    let stg = call_kdl(
        "kdl.dropin.stage",
        json!({"fragment": "theme", "content": new, "expected_revision": cur["revision"]}),
    )
    .await
    .unwrap();
    let tok = &stg["stage_id"];
    assert_eq!(
        err(
            &second,
            "kdl.dropin.commit",
            merge_obj(&scope, json!({"stage_id": tok}))
        )
        .await,
        ErrorCode::PermissionDenied
    );
    mgr.disable(&kdl_id).unwrap();
    assert_eq!(rpc_err(commit(tok).await).code, ErrorCode::PermissionDenied);
    mgr.enable(&kdl_id).unwrap();

    fs::write(&theme, "// Managed by z-shell\nexternal edit\n").unwrap();
    assert_eq!(reason(commit(tok).await), "disk_conflict");
    fs::write(&theme, prev).unwrap();
    let lock = fs::File::create(managed.join(".lock")).unwrap();
    rustix::fs::flock(&lock, rustix::fs::FlockOperation::LockExclusive).unwrap();
    assert_eq!(
        rpc_err(commit(tok).await).code,
        ErrorCode::ResourceExhausted
    );
    drop(lock);

    let comm = commit(tok).await.unwrap();
    assert!(
        comm["changed"] == true
            && fs::read_to_string(&theme).unwrap() == new
            && fs::metadata(&theme).unwrap().permissions().mode() & 0o777 == 0o600
    );
    assert_eq!(rpc_err(commit(tok).await).code, ErrorCode::NotFound);

    let rcpt = &comm["commit_id"];
    fs::write(&theme, "user edit after commit\n").unwrap();
    assert_eq!(reason(rollback(rcpt).await), "disk_conflict");
    fs::write(&theme, new).unwrap();
    assert!(
        rollback(rcpt).await.unwrap() == json!({"fragment": "theme", "restored": "previous"})
            && fs::read_to_string(&theme).unwrap() == prev
    );

    let ep = commit(
        &stage(
            "entrypoint",
            Some("include optional=true \"z-shell/theme.kdl\"\n"),
        )
        .await
        .unwrap()["stage_id"],
    )
    .await
    .unwrap();
    let ep_path = cfg.join("z-shell.kdl");
    assert!(
        fs::read_to_string(&ep_path)
            .unwrap()
            .contains("z-shell/theme.kdl")
    );
    assert!(rollback(&ep["commit_id"]).await.unwrap()["restored"] == "absent" && !ep_path.exists());

    let rem = commit(&stage("theme", None).await.unwrap()["stage_id"])
        .await
        .unwrap();
    assert!(
        !theme.exists()
            && rollback(&rem["commit_id"]).await.unwrap()["restored"] == "previous"
            && fs::read_to_string(&theme).unwrap() == prev
    );

    let old_r = commit(&stage("theme", Some(new)).await.unwrap()["stage_id"])
        .await
        .unwrap();
    let noop = stage("theme", Some(new)).await.unwrap();
    assert_eq!(noop["changed"], false);
    let latest = commit(&noop["stage_id"]).await.unwrap();
    assert_eq!(
        rpc_err(rollback(&old_r["commit_id"]).await).code,
        ErrorCode::NotFound
    );

    let rules = managed.join("rules.kdl");
    fs::write(&rules, "handwritten\n").unwrap();
    assert_eq!(
        reason(commit(&stage("rules", Some("candidate\n")).await.unwrap()["stage_id"]).await),
        "unowned_target_conflict"
    );
    assert_eq!(fs::read_to_string(&rules).unwrap(), "handwritten\n");

    symlink(&root, managed.join("input.kdl")).unwrap();
    assert_eq!(
        reason(stage("input", Some("candidate\n")).await),
        "path_escape"
    );

    let pend = stage("outputs", Some("candidate\n")).await.unwrap();
    let moved = cfg.join("old-managed");
    fs::rename(&managed, &moved).unwrap();
    symlink(dir.path(), &managed).unwrap();
    assert_eq!(reason(commit(&pend["stage_id"]).await), "path_escape");
    assert!(!dir.path().join("outputs.kdl").exists());
    fs::remove_file(&managed).unwrap();
    fs::rename(moved, &managed).unwrap();

    mgr.revoke(&kdl_id).unwrap();
    assert_eq!(
        rpc_err(rollback(&latest["commit_id"]).await).code,
        ErrorCode::PermissionDenied
    );
    assert_eq!(fs::read_to_string(&root).unwrap(), orig_root);
    assert!(!fs::read_dir(&managed).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".z-shell-")
    }));

    drop((host, second));
    daemon.stop().await;
}

#[tokio::test]
async fn clipboard_shutdown_clears_history_even_if_the_key_is_unavailable() {
    use z_shell_config::encrypted::MockKeyProvider;

    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    fs::write(
        paths.settings_file(),
        "[clipboard]\npersist_history=true\non_shutdown='clear'\n",
    )
    .unwrap();
    let history_path = paths.clipboard_history_file();
    fs::create_dir_all(history_path.parent().unwrap()).unwrap();
    fs::write(&history_path, b"previous encrypted history").unwrap();

    let daemon = TestDaemon::boot_with(
        paths,
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled)
            .with_clipboard_key_provider(Arc::new(MockKeyProvider::unavailable("keyring locked"))),
    );
    daemon.stop().await;
    assert_eq!(
        fs::metadata(&history_path).unwrap_err().kind(),
        std::io::ErrorKind::NotFound
    );
}

// 9. 3-boot persistence: encrypted stores, theme baseline, DND, explicit empty idle rules, and boot-scoped Keep awake lease.
#[tokio::test]
async fn persists_histories_theme_dnd_empty_idle_and_boot_scoped_keep_awake() {
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    fs::write(
        paths.settings_file(),
        "[theme]\nmode='light'\nvariant='expressive'\nseed_color='#00897B'\n[idle]\nrules=[]\n",
    )
    .unwrap();

    let clip_key: Arc<dyn z_shell_config::encrypted::KeyProvider> =
        Arc::new(z_shell_config::encrypted::MockKeyProvider::new([0x51; 32]));
    let notif_key: Arc<dyn z_shell_config::encrypted::KeyProvider> =
        Arc::new(z_shell_config::encrypted::MockKeyProvider::new([0x52; 32]));
    let opts = |boot_id: &str| {
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled)
            .with_clipboard_key_provider(clip_key.clone())
            .with_notification_key_provider(notif_key.clone())
            .with_boot_id(Some(boot_id.to_owned()))
    };

    // Boot 1 ("boot-1"): theme baseline, empty idle rules, timed Keep awake, DND, and encrypted clipboard init.
    let d1 = TestDaemon::boot_with(paths.clone(), opts("boot-1"));
    let (mut p1, h1) = (d1.public().await, d1.host().await);
    let t1 = sub(&p1, "theme").await;
    assert!(
        t1["dark"] == false
            && t1["variant"] == "expressive"
            && t1["source"] == json!({"kind": "seed", "value": "#00897B"})
    );
    assert_eq!(sub(&p1, "session.idle").await["rules"], json!([]));
    let caff = ok(
        &p1,
        "idle.caffeine",
        json!({"enabled": true, "duration_seconds": 7200}),
    )
    .await;
    assert!(caff["caffeine"] == true && caff["caffeine_duration_seconds"] == 7200);
    assert_eq!(caff["caffeine_extend_supported"], true);
    let extended = ok(&p1, "idle.caffeine", json!({"extend_seconds": 900})).await;
    let exp_ms = caff["caffeine_expires_at_ms"].as_u64().unwrap() + 900_000;
    assert_eq!(extended["caffeine_expires_at_ms"], exp_ms);
    assert_eq!(extended["caffeine_duration_seconds"], 7200);
    ok(&p1, "notifications.set-dnd", json!({"dnd": true})).await;
    sub_until(&mut p1, "clipboard", |d| {
        d["persistence"]["mode"] == "encrypted"
    })
    .await;
    d1.quit(&h1).await;

    // Boot 2 (same OS boot "boot-1"): Keep awake lease, empty idle rules, and DND survive daemon restart.
    let d2 = TestDaemon::boot_with(paths.clone(), opts("boot-1"));
    let (p2, h2) = (d2.public().await, d2.host().await);
    let i2 = sub(&p2, "session.idle").await;
    assert!(
        i2["rules"] == json!([])
            && i2["caffeine"] == true
            && i2["caffeine_duration_seconds"] == 7200
            && i2["caffeine_expires_at_ms"] == exp_ms
    );
    assert_eq!(sub(&p2, "desktop.notifications").await["dnd"], true);
    ok(&h2, "settings.patch", json!({"idle": {"rules": null}, "clipboard": {"persist_history": false, "max_entries": 50}})).await;
    assert_eq!(
        ok(&p2, "idle.status", Value::Null).await["rules"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    d2.quit(&h2).await;

    // Boot 3 (OS reboot "boot-2"): timed Keep awake resets to Off while retaining 7200s preset.
    let d3 = TestDaemon::boot_with(paths, opts("boot-2"));
    let (p3, h3) = (d3.public().await, d3.host().await);
    let i3 = sub(&p3, "session.idle").await;
    assert!(
        i3["caffeine"] == false
            && i3["caffeine_duration_seconds"] == 7200
            && i3["caffeine_expires_at_ms"].is_null()
    );
    let s3 = sub(&p3, "state").await;
    assert!(
        s3["keep_awake_lease"].is_null()
            && s3["keep_awake_preset"] == json!({"mode": "timed", "seconds": 7200})
    );
    d3.quit(&h3).await;
}
