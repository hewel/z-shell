mod common;

use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::Duration;

use common::{TestBus, host_ok, next_update, paths, pub_err, pub_ok, subscribe_ready, wait_file};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use z_shell_bus::{BusHub, hub::ClientOutbound};
use z_shell_config::ConfigStore;
use z_shell_desktop::{DesktopOptions, DesktopServices, ImeLockState, SessionBusAddress};
use z_shell_protocol::{
    ClientMessage, ClientRole, ErrorCode, PROTOCOL_VERSION, RequestId, RpcError,
};
use zbus::zvariant::OwnedValue;

struct Client {
    hub: BusHub,
    id: u64,
    outbound: ClientOutbound,
}

impl Client {
    async fn connect(hub: &BusHub) -> Self {
        let (id, outbound) = hub.register_client(ClientRole::Public).unwrap();
        let client = Self {
            hub: hub.clone(),
            id,
            outbound,
        };
        hub.handle_inline_message(
            id,
            ClientMessage::request(
                RequestId::Number(1),
                "bus.hello",
                Some(json!({"protocol_version": PROTOCOL_VERSION})),
            ),
        );
        assert_eq!(client.next().await["result"]["client_id"], id);
        client
    }

    async fn invoke(&self, name: &str, args: Value) -> Result<Value, RpcError> {
        let (_, caller, params) = self
            .hub
            .handle_inline_message(
                self.id,
                ClientMessage::request(
                    RequestId::Number(2),
                    "command.invoke",
                    Some(json!({"name": name, "payload": args})),
                ),
            )
            .expect("authenticated command request");
        self.hub
            .invoke_command(caller, params)
            .await
            .map(|r| r.data.unwrap_or(Value::Null))
    }

    async fn ok(&self, name: &str, args: Value) -> Value {
        self.invoke(name, args).await.unwrap()
    }

    async fn err(&self, name: &str, args: Value) -> ErrorCode {
        self.invoke(name, args).await.unwrap_err().code
    }

    async fn next(&self) -> Value {
        let line = tokio::time::timeout(Duration::from_secs(5), self.outbound.next_line())
            .await
            .expect("bus frame")
            .expect("connected");
        serde_json::from_str(&line).unwrap()
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.hub.retire_client(self.id);
    }
}

fn put(root: &Path, file: &str, body: &str) {
    let p = root.join(file);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, body).unwrap();
}

fn put_exec(root: &Path, file: &str, body: &str) -> std::path::PathBuf {
    put(root, file, body);
    let p = root.join(file);
    fs::set_permissions(&p, fs::Permissions::from_mode(0o700)).unwrap();
    p
}

async fn ready(hub: &BusHub) -> Value {
    subscribe_ready(hub, "desktop.apps").await.0
}

#[tokio::test]
async fn xdg_precedence_ranking_cache_and_action_argv() {
    let dir = tempfile::tempdir().unwrap();
    let paths = paths(dir.path());
    let store = ConfigStore::new(paths.clone());
    store
        .update_state(|s| {
            s.pinned_apps.push("vendor-editor.desktop".into());
            Ok(())
        })
        .unwrap();

    let (home, system, record) = (
        dir.path().join("data-home"),
        dir.path().join("data-dir"),
        dir.path().join("action output"),
    );
    let exe = put_exec(
        dir.path(),
        "record argv",
        "#!/bin/sh\noutput=$1\nshift\nprintf '%s\\n' \"$@\" > \"$output.tmp\" && mv \"$output.tmp\" \"$output\"\n",
    );
    put(
        &home,
        "applications/masked.desktop",
        "[Desktop Entry]\nHidden=true\n",
    );
    put(
        &system,
        "applications/masked.desktop",
        "[Desktop Entry]\nType=Application\nName=Editor\nExec=/bin/true\n",
    );
    put(
        &system,
        "applications/ghost.desktop",
        "[Desktop Entry]\nType=Application\nName=Editor Ghost\nNoDisplay=true\nExec=/bin/true\n",
    );
    put(
        &system,
        "applications/missing.desktop",
        "[Desktop Entry]\nType=Application\nName=Editor Missing\nTryExec=/z-shell-missing/executable\nExec=/bin/true\n",
    );
    put(
        &system,
        "applications/editor.desktop",
        "[Desktop Entry]\nType=Application\nName=Editor\nExec=/bin/true\n",
    );
    put(
        &system,
        "applications/vendor/editor.desktop",
        "[Desktop Entry]\nType=Application\nName=Editor Wrong Origin\nExec=/bin/true\n",
    );
    put(
        &home,
        "applications/vendor/editor.desktop",
        &format!(
            "[Desktop Entry]\nType=Application\nName=Markdown Editor\nStartupWMClass=MarkdownEditor\nIcon=proof\nExec=/bin/true --launch-option\nActions=Proof;Missing;\n\
             [Desktop Action Proof]\nName=Write proof\nExec=\"{}\" \"{}\" %f %F %u %U %% %c %k %i \"literal ; $(false)\"\n",
            exe.display(),
            record.display(),
        ),
    );
    put(
        &home,
        "icons/custom/index.theme",
        "[Icon Theme]\nName=Custom\nDirectories=48x48/apps\nInherits=parent\n[48x48/apps]\nSize=48\nType=Fixed\n",
    );
    put(
        &system,
        "icons/parent/index.theme",
        "[Icon Theme]\nName=Parent\nDirectories=scalable/apps\n[scalable/apps]\nSize=48\nType=Scalable\nMinSize=16\nMaxSize=128\n",
    );
    put(
        &system,
        "icons/parent/scalable/apps/proof.svg",
        "<?xml version=\"1.0\"?>\n<!-- c -->\n<!DOCTYPE svg>\n<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1\" height=\"1\"><rect width=\"1\" height=\"1\"/></svg>",
    );

    let hub = BusHub::new("test", paths.media_dir());
    let _services = DesktopServices::install_with_options(
        &hub,
        &paths,
        DesktopOptions {
            session_bus: SessionBusAddress::Disabled,
            xdg_data_dirs: vec![home.clone(), system],
            icon_theme: "custom".into(),
            ..Default::default()
        },
    );
    let baseline = ready(&hub).await;
    assert!(baseline["count"] == 2 && baseline["pinned_apps"] == json!(["vendor-editor.desktop"]));
    let summary = baseline["apps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "vendor-editor.desktop")
        .unwrap();
    assert!(
        summary["title"] == "Markdown Editor"
            && summary["startup_wm_class"] == "MarkdownEditor"
            && summary["icon"].is_object()
    );
    assert_eq!(
        pub_ok(&hub, "apps.list", json!({})).await["items"][0]["item_id"],
        "vendor-editor.desktop"
    );

    let client = Client::connect(&hub).await;
    let res = client
        .ok("launcher.query", json!({"query": "editor"}))
        .await;
    assert_eq!(res["items"][0]["item_id"], "editor.desktop");
    let item = &res["items"][1];
    assert!(
        item["title"] == "Markdown Editor"
            && item["actions"] == json!([{"action_id": "Proof", "title": "Write proof"}])
            && item["icon"].is_object()
    );
    assert!(fs::read_dir(paths.media_dir()).unwrap().next().is_some());

    assert_eq!(
        client
            .ok(
                "launcher.query",
                json!({"query": "launch-option", "limit": 1})
            )
            .await["items"][0]["item_id"],
        "vendor-editor.desktop"
    );
    let fuzzy = client
        .ok("launcher.query", json!({"query": "mkd edit"}))
        .await;
    assert_eq!(fuzzy["items"][0]["item_id"], "vendor-editor.desktop");
    client.ok("launcher.activate", json!({"query_id": fuzzy["query_id"], "provider_id": "desktop", "item_id": "vendor-editor.desktop", "action_id": "Proof"})).await;
    let df = home.join("applications/vendor/editor.desktop");
    assert_eq!(
        wait_file(&record).await,
        format!(
            "%\nMarkdown Editor\n{}\n--icon\nproof\nliteral ; $(false)\n",
            df.display()
        )
    );

    host_ok(
        &hub,
        "apps.pin",
        json!({"id": "vendor-editor.desktop", "pinned": false}),
    )
    .await;
    assert!(store.load_state().unwrap().pinned_apps.is_empty());
}

#[tokio::test]
async fn scoped_provider_replies_activation_and_query_supersession() {
    let dir = tempfile::tempdir().unwrap();
    let xdg = dir.path().join("data");
    put(
        &xdg,
        "applications/web.desktop",
        "[Desktop Entry]\nType=Application\nName=Web Current\nExec=/bin/true\n",
    );
    let paths = paths(dir.path());
    let hub = BusHub::new("test", paths.media_dir());
    let _services = DesktopServices::install_with_options(
        &hub,
        &paths,
        DesktopOptions {
            session_bus: SessionBusAddress::Disabled,
            xdg_data_dirs: vec![xdg],
            ..Default::default()
        },
    );
    ready(&hub).await;
    let (requester, owner, outsider) = (
        Client::connect(&hub).await,
        Client::connect(&hub).await,
        Client::connect(&hub).await,
    );
    let reg = json!({"entry": "example/web:search", "prefix": "web "});
    let provider = owner.ok("launcher.register-provider", reg.clone()).await["provider_id"].clone();
    let other_provider = outsider
        .ok(
            "launcher.register-provider",
            json!({"entry": "other/web:search", "prefix": "other "}),
        )
        .await["provider_id"]
        .clone();
    assert_ne!(provider, other_provider);
    assert_eq!(
        outsider
            .err(
                "launcher.unregister-provider",
                json!({"provider_id": provider})
            )
            .await,
        ErrorCode::PermissionDenied
    );

    let (old, ()) = tokio::join!(
        requester.invoke(
            "launcher.query",
            json!({"query": "web old", "query_id": 10})
        ),
        async {
            let ev = owner.next().await;
            assert!(
                ev["method"] == "launcher.provider-query"
                    && ev["params"]["provider_id"] == provider
                    && ev["params"]["query"] == "old"
            );
            let reply = json!({"request_id": ev["params"]["request_id"], "items": []});
            assert_eq!(
                outsider
                    .ok(
                        "launcher.query",
                        json!({"query": "unmatched", "query_id": 1})
                    )
                    .await["query_id"],
                1
            );
            let newer = tokio::time::timeout(
                Duration::from_millis(400),
                requester.ok(
                    "launcher.query",
                    json!({"query": "unmatched", "query_id": 11}),
                ),
            )
            .await
            .unwrap();
            assert_eq!(newer["items"], json!([]));
            assert!(
                owner
                    .invoke("launcher.provider-reply", reply)
                    .await
                    .is_err()
            );
        }
    );
    assert_eq!(old.unwrap_err().code, ErrorCode::InvalidParams);
    for bad in [
        json!({"query": "web stale", "query_id": 9}),
        json!({"query": "", "query_id": 9_007_199_254_740_992_u64}),
    ] {
        assert_eq!(
            requester.err("launcher.query", bad).await,
            ErrorCode::InvalidParams
        );
    }

    let (new, ()) = tokio::join!(
        requester.ok(
            "launcher.query",
            json!({"query": "web current", "limit": 2})
        ),
        async {
            let ev = owner.next().await;
            assert!(ev["params"]["query_id"] == 12 && ev["params"]["limit"] == 2);
            let reply = json!({"request_id": ev["params"]["request_id"], "items": [
                {"item_id": "result", "title": "Result", "score": 100, "actions": [{"action_id": "open", "title": "Open"}]},
                {"item_id": "below-cutoff", "title": "Below cutoff", "score": 20}
            ]});
            assert_eq!(
                outsider.err("launcher.provider-reply", reply.clone()).await,
                ErrorCode::PermissionDenied
            );
            owner.ok("launcher.provider-reply", reply).await;
        }
    );
    assert!(
        new["items"].as_array().unwrap().len() == 2
            && new["items"][0]["provider_id"] == "desktop"
            && new["items"][1]["provider_id"] == provider
    );

    for (caller, act) in [
        (
            &requester,
            json!({"query_id": 12, "provider_id": other_provider, "item_id": "result", "action_id": "open"}),
        ),
        (
            &requester,
            json!({"query_id": 12, "provider_id": provider, "item_id": "invented", "action_id": "open"}),
        ),
        (
            &requester,
            json!({"query_id": 12, "provider_id": provider, "item_id": "below-cutoff"}),
        ),
        (
            &requester,
            json!({"query_id": 12, "provider_id": provider, "item_id": "result", "action_id": "invented"}),
        ),
        (
            &outsider,
            json!({"query_id": 12, "provider_id": provider, "item_id": "result", "action_id": "open"}),
        ),
    ] {
        assert!(caller.invoke("launcher.activate", act).await.is_err());
    }

    let valid = json!({"provider_id": provider, "item_id": "result", "action_id": "open"});
    let ((), ()) = tokio::join!(
        async {
            requester.ok("launcher.activate", valid.clone()).await;
        },
        async {
            let ev = owner.next().await;
            assert!(
                ev["method"] == "launcher.provider-activate" && ev["params"]["item_id"] == "result"
            );
            owner
                .ok(
                    "launcher.provider-reply",
                    json!({"request_id": ev["params"]["request_id"], "activated": true}),
                )
                .await;
        }
    );
    drop(owner);

    let repl = outsider.ok("launcher.register-provider", reg).await["provider_id"].clone();
    assert_ne!(provider, repl);
    assert!(requester.invoke("launcher.activate", valid).await.is_err());
    outsider
        .ok("launcher.unregister-provider", json!({"provider_id": repl}))
        .await;
    assert_eq!(
        requester
            .ok("launcher.query", json!({"query": "web current"}))
            .await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn apps_launch_executes_catalog_entries_gates_on_lock_and_enforces_catalog_errors() {
    struct FifoGate {
        path: std::path::PathBuf,
        hold: Option<fs::File>,
    }
    impl Drop for FifoGate {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
            let _ = self.hold.take();
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let paths = paths(dir.path());
    let fifo = paths.state_file();
    assert!(
        std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success()
    );
    let gate = FifoGate {
        hold: Some(
            fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&fifo)
                .unwrap(),
        ),
        path: fifo,
    };

    let xdg = dir.path().join("data");
    let (rec_def, rec_act) = (
        dir.path().join("default-launch"),
        dir.path().join("action-launch"),
    );
    let exe = put_exec(
        dir.path(),
        "record-launch",
        "#!/bin/sh\noutput=$1\nshift\nprintf '%s\\n' \"$@\" > \"$output.tmp\" && mv \"$output.tmp\" \"$output\"\n",
    );
    put(
        &xdg,
        "applications/vendor/dock-app.desktop",
        &format!(
            "[Desktop Entry]\nType=Application\nName=Dock App\nExec=\"{}\" \"{}\" default-run\nActions=NewWindow;\n\
             [Desktop Action NewWindow]\nName=New Window\nExec=\"{}\" \"{}\" action-new-window\n",
            exe.display(),
            rec_def.display(),
            exe.display(),
            rec_act.display(),
        ),
    );
    put(
        &xdg,
        "applications/hidden.desktop",
        "[Desktop Entry]\nType=Application\nName=Hidden App\nNoDisplay=true\nExec=/bin/true\n",
    );

    let hub = BusHub::new("test", paths.media_dir());
    let services = DesktopServices::install_with_options(
        &hub,
        &paths,
        DesktopOptions {
            session_bus: SessionBusAddress::Disabled,
            xdg_data_dirs: vec![xdg],
            ..Default::default()
        },
    );
    let client = Client::connect(&hub).await;
    assert_eq!(
        client
            .err("apps.launch", json!({"id": "vendor-dock-app.desktop"}))
            .await,
        ErrorCode::Disabled
    );
    drop(gate);
    ready(&hub).await;

    // Session lock denies apps.launch without spawning; unlocking restores execution.
    services.set_locked(ImeLockState::Locked);
    for p in [json!({"id": "vendor-dock-app.desktop"}), json!({})] {
        assert_eq!(
            client.err("apps.launch", p).await,
            ErrorCode::PermissionDenied
        );
    }
    services.set_ime_locked(ImeLockState::Locked);
    assert_eq!(
        client
            .err("apps.launch", json!({"id": "vendor-dock-app.desktop"}))
            .await,
        ErrorCode::PermissionDenied
    );
    assert!(!rec_def.exists());
    services.set_locked(ImeLockState::Unlocked);

    assert_eq!(
        client
            .err(
                "launcher.activate",
                json!({"provider_id": "desktop", "item_id": "vendor-dock-app.desktop"})
            )
            .await,
        ErrorCode::InvalidParams
    );
    client
        .ok("apps.launch", json!({"id": "vendor-dock-app.desktop"}))
        .await;
    assert_eq!(wait_file(&rec_def).await, "default-run\n");

    let filtered = client
        .ok(
            "launcher.query",
            json!({"query": "zzz-unrelated-filter", "limit": 5}),
        )
        .await;
    assert_eq!(filtered["items"], json!([]));
    assert_eq!(client.err("launcher.activate", json!({"query_id": filtered["query_id"], "provider_id": "desktop", "item_id": "vendor-dock-app.desktop"})).await, ErrorCode::NotFound);
    client
        .ok(
            "apps.launch",
            json!({"id": "vendor-dock-app.desktop", "action_id": "NewWindow"}),
        )
        .await;
    assert_eq!(wait_file(&rec_act).await, "action-new-window\n");

    for bad in [
        json!({"id": "does-not-exist.desktop"}),
        json!({"id": "hidden.desktop"}),
        json!({"id": "vendor-dock-app.desktop", "action_id": "MissingAction"}),
    ] {
        assert_eq!(client.err("apps.launch", bad).await, ErrorCode::NotFound);
    }
}

#[tokio::test]
async fn live_desktop_watcher_updates_catalog_on_create_modify_and_delete_preserving_pins() {
    let dir = tempfile::tempdir().unwrap();
    let paths = paths(dir.path());
    let store = ConfigStore::new(paths.clone());
    let xdg = dir.path().join("data");
    put(
        &xdg,
        "applications/pinned.desktop",
        "[Desktop Entry]\nType=Application\nName=Pinned Base\nExec=/bin/true\n",
    );

    let hub = BusHub::new("test", paths.media_dir());
    let desktop = DesktopServices::install_with_options(
        &hub,
        &paths,
        DesktopOptions {
            session_bus: SessionBusAddress::Disabled,
            xdg_data_dirs: vec![xdg.clone()],
            ..Default::default()
        },
    );
    let (snap, sub) = subscribe_ready(&hub, "desktop.apps").await;
    assert_eq!(snap["count"], 1);
    host_ok(
        &hub,
        "apps.pin",
        json!({"id": "pinned.desktop", "pinned": true}),
    )
    .await;
    assert_eq!(
        next_update(&sub).await["pinned_apps"],
        json!(["pinned.desktop"])
    );

    put(
        &xdg,
        "applications/sub/fresh.desktop",
        "[Desktop Entry]\nType=Application\nName=Fresh Installed\nExec=/bin/true\n",
    );
    let created = next_update(&sub).await;
    assert!(created["count"] == 2 && created["pinned_apps"] == json!(["pinned.desktop"]));
    assert!(
        created["apps"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == "sub-fresh.desktop" && a["title"] == "Fresh Installed")
    );
    pub_ok(&hub, "apps.launch", json!({"id": "sub-fresh.desktop"})).await;

    put(
        &xdg,
        "applications/sub/fresh.desktop",
        "[Desktop Entry]\nType=Application\nName=Fresh Updated\nExec=/bin/true\n",
    );
    assert!(
        next_update(&sub).await["apps"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == "sub-fresh.desktop" && a["title"] == "Fresh Updated")
    );

    fs::remove_file(xdg.join("applications/sub/fresh.desktop")).unwrap();
    assert_eq!(next_update(&sub).await["count"], 1);
    assert_eq!(
        store.load_state().unwrap().pinned_apps,
        vec!["pinned.desktop"]
    );
    assert_eq!(
        pub_err(&hub, "apps.launch", json!({"id": "sub-fresh.desktop"})).await,
        ErrorCode::NotFound
    );
    desktop.shutdown().await;
}

struct TokenRecordingFdoApp {
    calls: mpsc::UnboundedSender<(String, Option<String>, Option<String>)>,
}

#[zbus::interface(name = "org.freedesktop.Application")]
impl TokenRecordingFdoApp {
    fn activate(&self, platform_data: HashMap<String, OwnedValue>) {
        self.record("activate".into(), &platform_data);
    }
    fn activate_action(
        &self,
        action: String,
        param: Vec<OwnedValue>,
        platform_data: HashMap<String, OwnedValue>,
    ) {
        assert!(param.is_empty());
        self.record(format!("action:{action}"), &platform_data);
    }
}

impl TokenRecordingFdoApp {
    fn record(&self, kind: String, pd: &HashMap<String, OwnedValue>) {
        let get = |k: &str| {
            pd.get(k)
                .and_then(|v| <&str>::try_from(v).ok())
                .map(str::to_owned)
        };
        self.calls
            .send((kind, get("activation-token"), get("desktop-startup-id")))
            .unwrap();
    }
}

#[tokio::test]
async fn activation_tokens_validate_and_forward_across_exec_dbus_and_providers() {
    let bus = TestBus::new();
    let conn = bus.connection().await;
    let (dbus_tx, mut dbus_rx) = mpsc::unbounded_channel();
    conn.object_server()
        .at(
            "/org/example/token_app",
            TokenRecordingFdoApp { calls: dbus_tx },
        )
        .await
        .unwrap();
    conn.request_name("org.example.token-app").await.unwrap();

    let dir = tempfile::tempdir().unwrap();
    let paths = paths(dir.path());
    let xdg = dir.path().join("data");
    let (out_launch, out_act, out_empty, out_fb) = (
        dir.path().join("env-launch"),
        dir.path().join("env-activate"),
        dir.path().join("env-empty"),
        dir.path().join("env-fallback"),
    );
    let exe = put_exec(
        dir.path(),
        "record-env",
        "#!/bin/sh\noutput=$1\nshift\nprintf '%s|%s|%s\\n' \"${XDG_ACTIVATION_TOKEN-<unset>}\" \"${DESKTOP_STARTUP_ID-<unset>}\" \"$*\" > \"$output.tmp\" && mv \"$output.tmp\" \"$output\"\n",
    );

    put(
        &xdg,
        "applications/env-app.desktop",
        &format!(
            "[Desktop Entry]\nType=Application\nName=Env App\nExec=\"{}\" \"{}\"\nActions=FromQuery;EmptyTok;\n\
             [Desktop Action FromQuery]\nName=From Query\nExec=\"{}\" \"{}\"\n\
             [Desktop Action EmptyTok]\nName=Empty Token\nExec=\"{}\" \"{}\"\n",
            exe.display(),
            out_launch.display(),
            exe.display(),
            out_act.display(),
            exe.display(),
            out_empty.display(),
        ),
    );
    put(
        &xdg,
        "applications/org.example.token-app.desktop",
        "[Desktop Entry]\nType=Application\nName=Token D-Bus App\nDBusActivatable=true\nActions=new-tab;\n[Desktop Action new-tab]\nName=New Tab\n",
    );
    let fb_desktop = xdg.join("applications/org.example.FallbackToken.desktop");
    put(
        &xdg,
        "applications/org.example.FallbackToken.desktop",
        &format!(
            "[Desktop Entry]\nType=Application\nName=Fallback App\nDBusActivatable=true\nExec=\"{}\" \"{}\" %i %c %k\n",
            exe.display(),
            out_fb.display()
        ),
    );

    let hub = BusHub::new("test", paths.media_dir());
    let desktop = DesktopServices::install_with_options(
        &hub,
        &paths,
        DesktopOptions {
            session_bus: SessionBusAddress::Address(bus.address().into()),
            notifications: false,
            tray: false,
            xdg_data_dirs: vec![xdg],
            ..Default::default()
        },
    );
    ready(&hub).await;

    let (client, owner) = (Client::connect(&hub).await, Client::connect(&hub).await);
    let pid = owner
        .ok(
            "launcher.register-provider",
            json!({"entry": "example/win:switcher", "prefix": "win "}),
        )
        .await["provider_id"]
        .as_str()
        .unwrap()
        .to_owned();

    let too_long = "t".repeat(257);
    for bad in [
        too_long.as_str(),
        "bad\ntoken",
        "bad\x00token",
        "bad\x7ftoken",
    ] {
        assert_eq!(
            client
                .err(
                    "apps.launch",
                    json!({"id": "env-app.desktop", "activation_token": bad})
                )
                .await,
            ErrorCode::InvalidParams
        );
        assert_eq!(client.err("launcher.activate", json!({"provider_id": "desktop", "item_id": "env-app.desktop", "activation_token": bad})).await, ErrorCode::InvalidParams);
    }

    client
        .ok(
            "apps.launch",
            json!({"id": "env-app.desktop", "activation_token": "tok-launch-1"}),
        )
        .await;
    assert_eq!(wait_file(&out_launch).await, "tok-launch-1|tok-launch-1|\n");
    assert_ne!(
        std::env::var_os("XDG_ACTIVATION_TOKEN").as_deref(),
        Some(std::ffi::OsStr::new("tok-launch-1"))
    );

    client
        .ok(
            "apps.launch",
            json!({"id": "env-app.desktop", "action_id": "EmptyTok", "activation_token": ""}),
        )
        .await;
    assert_eq!(wait_file(&out_empty).await, "<unset>|<unset>|\n");

    let q = client
        .ok("launcher.query", json!({"query": "Env App"}))
        .await;
    client.ok("launcher.activate", json!({"query_id": q["query_id"], "provider_id": "desktop", "item_id": "env-app.desktop", "action_id": "FromQuery", "activation_token": "tok-query-2"})).await;
    assert_eq!(wait_file(&out_act).await, "tok-query-2|tok-query-2|\n");

    for (payload, expected) in [
        (
            json!({"id": "org.example.token-app.desktop"}),
            ("activate".into(), None, None),
        ),
        (
            json!({"id": "org.example.token-app.desktop", "activation_token": "tok-dbus-3"}),
            (
                "activate".into(),
                Some("tok-dbus-3".into()),
                Some("tok-dbus-3".into()),
            ),
        ),
        (
            json!({"id": "org.example.token-app.desktop", "action_id": "new-tab", "activation_token": "tok-dbus-action-4"}),
            (
                "action:new-tab".into(),
                Some("tok-dbus-action-4".into()),
                Some("tok-dbus-action-4".into()),
            ),
        ),
    ] {
        client.ok("apps.launch", payload).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), dbus_rx.recv())
                .await
                .unwrap(),
            Some(expected)
        );
    }

    client.ok("apps.launch", json!({"id": "org.example.FallbackToken.desktop", "activation_token": "tok-fallback-5"})).await;
    assert_eq!(
        wait_file(&out_fb).await,
        format!(
            "tok-fallback-5|tok-fallback-5|Fallback App {}\n",
            fb_desktop.display()
        )
    );

    let (pq, ()) = tokio::join!(
        client.ok("launcher.query", json!({"query": "win term"})),
        async {
            let ev = owner.next().await;
            owner.ok("launcher.provider-reply", json!({"request_id": ev["params"]["request_id"], "items": [{"item_id": "w1", "title": "Terminal Window", "score": 900}]})).await;
        }
    );
    for (token, expected) in [("tok-provider-6", Some("tok-provider-6")), ("", None)] {
        let ((), ()) = tokio::join!(
            async {
                client.ok("launcher.activate", json!({"query_id": pq["query_id"], "provider_id": pid, "item_id": "w1", "activation_token": token})).await;
            },
            async {
                let ev = owner.next().await;
                assert!(
                    ev["method"] == "launcher.provider-activate"
                        && ev["params"].get("activation_token").and_then(Value::as_str) == expected
                );
                owner
                    .ok(
                        "launcher.provider-reply",
                        json!({"request_id": ev["params"]["request_id"], "activated": true}),
                    )
                    .await;
            }
        );
    }
    desktop.shutdown().await;
}
