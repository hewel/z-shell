//! End-to-end tests for `z-shelld` trust boundaries, atomic state persistence, reload deduplication,
//! failure non-mutation, and graceful shutdown.

use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use tempfile::TempDir;
use tokio::time::{Duration, timeout};
use z_shell_bus::{BusClient, ClientError};
use z_shell_config::ShellPaths;
use z_shell_protocol::{
    CommandInvokeParams, CommandName, ErrorCode, ServerMessage, TopicName, TopicUpdate, methods,
};
use z_shelld::{DaemonApp, DaemonBus, DaemonOptions};

#[tokio::test]
async fn enforces_host_trust_atomic_state_and_deduped_settings_reload() {
    let dir = TempDir::new().unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );

    let app = DaemonApp::bootstrap(paths.clone()).unwrap();
    let server_task = tokio::spawn(async move { app.run().await });

    let mut public_client = BusClient::connect(paths.socket_path()).await.unwrap();
    let host_client = BusClient::connect(paths.host_socket_path()).await.unwrap();

    // Public client cannot invoke privileged host commands (`quit`, `state.set-table`, `state.get-table`).
    let denied_quit = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        denied_quit,
        ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied
    ));

    let denied_write = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("state.set-table").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "key": "k", "value": 1 })),
        })
        .await
        .unwrap_err();
    assert!(matches!(
        denied_write,
        ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied
    ));

    // Subscribe to settings and verify reload with NO changes emits no live topic update.
    let settings_snap = public_client
        .subscribe(TopicName::try_new("settings").unwrap())
        .await
        .unwrap();
    assert_eq!(settings_snap.revision, 1);

    let noop_reload = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.reload").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    assert_eq!(noop_reload.message.as_deref(), Some("settings unchanged"));
    assert!(
        timeout(
            Duration::from_millis(100),
            public_client.next_notification()
        )
        .await
        .is_err(),
        "unchanged settings.reload must not emit live topic.update"
    );

    // Edit settings.toml on disk and trigger live reload.
    std::fs::write(
        paths.settings_file(),
        "[general]\noffline_mode = true\n\n[bar]\nposition = \"left\"\ngaps = 10\n",
    )
    .unwrap();
    public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.reload").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();

    let Some(ServerMessage::Notification { method, params, .. }) =
        timeout(Duration::from_secs(2), public_client.next_notification())
            .await
            .unwrap()
    else {
        panic!("expected settings topic.update");
    };
    assert_eq!(method, methods::TOPIC_UPDATE);
    let update: TopicUpdate = serde_json::from_value(params).unwrap();
    assert!(!update.source_baseline);
    assert_eq!(update.revision, 2);
    assert_eq!(update.data["general"]["offline_mode"], json!(true));

    // Concurrent state.set-table writes from host client serialize cleanly and agree across disk,
    // state.get-table, and state topic.
    let state_snap = host_client
        .subscribe(TopicName::try_new("state").unwrap())
        .await
        .unwrap();
    assert_eq!(state_snap.revision, 1);

    let (r1, r2) = tokio::join!(
        host_client.invoke_command(CommandInvokeParams {
            name: CommandName::try_new("state.set-table").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "key": "alpha", "value": { "v": 1 } })),
        }),
        host_client.invoke_command(CommandInvokeParams {
            name: CommandName::try_new("state.set-table").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "key": "beta", "value": { "v": 2 } })),
        })
    );
    r1.unwrap();
    r2.unwrap();

    let alpha = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("state.get-table").unwrap(),
            args: vec!["alpha".to_owned()],
            payload: None,
        })
        .await
        .unwrap();
    assert_eq!(alpha.data.unwrap()["value"]["v"], json!(1));

    let beta = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("state.get-table").unwrap(),
            args: vec!["beta".to_owned()],
            payload: None,
        })
        .await
        .unwrap();
    assert_eq!(beta.data.unwrap()["value"]["v"], json!(2));

    // Make state directory read-only and verify failed save does NOT mutate memory or revision!
    let rev_before_fail = host_client
        .list_topics()
        .await
        .unwrap()
        .into_iter()
        .find(|t| t.topic.as_str() == "state")
        .unwrap()
        .revision;

    std::fs::set_permissions(paths.state_dir(), std::fs::Permissions::from_mode(0o500)).unwrap();
    let fail_res = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("state.set-table").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "key": "gamma", "value": { "v": 3 } })),
        })
        .await;
    // Restore permissions immediately so TempDir cleanup succeeds even on failure.
    std::fs::set_permissions(paths.state_dir(), std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(fail_res.is_err(), "write to read-only state_dir must fail");

    let gamma = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("state.get-table").unwrap(),
            args: vec!["gamma".to_owned()],
            payload: None,
        })
        .await
        .unwrap();
    assert_eq!(gamma.data.unwrap()["value"], json!(null));

    let rev_after_fail = host_client
        .list_topics()
        .await
        .unwrap()
        .into_iter()
        .find(|t| t.topic.as_str() == "state")
        .unwrap()
        .revision;
    assert_eq!(rev_before_fail, rev_after_fail);

    // Host client shuts down gracefully and receives the `quit` response before exit.
    let quit_res = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    assert_eq!(quit_res.message.as_deref(), Some("shutting down"));

    timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!paths.socket_path().exists());
    assert!(!paths.host_socket_path().exists());
}

#[tokio::test]
async fn wires_desktop_settings_and_protects_clipboard_ime_and_polkit_on_session_lock() {
    let dir = TempDir::new().unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    paths.ensure_dirs().unwrap();
    std::fs::write(paths.settings_file(), "[ime]\nmode = \"disabled\"\n").unwrap();

    let app = DaemonApp::bootstrap(paths.clone()).unwrap();
    let server_task = tokio::spawn(async move { app.run().await });

    let mut public_client = BusClient::connect(paths.socket_path()).await.unwrap();
    let mut host_client = BusClient::connect(paths.host_socket_path()).await.unwrap();

    let topics: Vec<String> = public_client
        .list_topics()
        .await
        .unwrap()
        .into_iter()
        .map(|entry| entry.topic.as_str().to_owned())
        .collect();
    for expected in [
        "desktop.notifications",
        "desktop.tray",
        "desktop.media",
        "desktop.apps",
        "desktop.ime",
        "desktop.ime.panel",
        "session.lock",
        "session.idle",
        "session.polkit",
    ] {
        assert!(
            topics.iter().any(|name| name == expected),
            "missing expected core topic {expected} in {topics:?}"
        );
    }

    let polkit = public_client
        .subscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();
    assert_eq!(polkit.data["enabled"], true);
    assert_eq!(polkit.data["locked_suppressed"], false);
    assert!(polkit.data["active"].is_null());
    public_client
        .unsubscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();

    let ime_snap = public_client
        .subscribe(TopicName::try_new("desktop.ime").unwrap())
        .await
        .unwrap();
    assert_eq!(ime_snap.data["mode"], json!("disabled"));
    assert_eq!(ime_snap.data["candidate_layout"], json!("auto"));
    assert_eq!(ime_snap.data["switch_osd"], json!(true));

    std::fs::write(
        paths.settings_file(),
        r#"
[ime]
mode = "indicator_only"
candidate_layout = "vertical"
switch_osd = false

[polkit]
enabled = false
"#,
    )
    .unwrap();
    let settings = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.reload").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(
        settings["ime"],
        json!({
            "mode": "indicator_only",
            "candidate_layout": "vertical",
            "switch_osd": false,
        })
    );
    assert_eq!(settings["polkit"]["enabled"], false);
    let polkit = public_client
        .subscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();
    assert_eq!(polkit.data["enabled"], false);
    assert_eq!(polkit.data["registered"], false);
    public_client
        .unsubscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();

    let ime_update: TopicUpdate = timeout(Duration::from_secs(2), async {
        loop {
            let Some(ServerMessage::Notification { method, params }) =
                public_client.next_notification().await
            else {
                panic!("expected input method topic.update before socket closed");
            };
            assert_eq!(method, methods::TOPIC_UPDATE);
            let update: TopicUpdate = serde_json::from_value(params).unwrap();
            if update.topic.as_str() == "desktop.ime" {
                return update;
            }
        }
    })
    .await
    .expect("settings reload must publish an input method update");
    assert!(ime_update.revision > ime_snap.revision);
    assert!(ime_update.source_baseline);
    assert_eq!(ime_update.data["mode"], json!("indicator_only"));
    assert_eq!(ime_update.data["candidate_layout"], json!("vertical"));
    assert_eq!(ime_update.data["switch_osd"], json!(false));
    public_client
        .unsubscribe(TopicName::try_new("desktop.ime").unwrap())
        .await
        .unwrap();

    // The public socket cannot call host controls.
    for (name, payload) in [
        (
            "host.lock-ack",
            json!({ "lock_id": 1, "ui_session_generation": 1 }),
        ),
        (
            "host.polkit-respond",
            json!({"request_id": 1, "response": "not-a-credential"}),
        ),
    ] {
        let denied = public_client
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new(name).unwrap(),
                args: Vec::new(),
                payload: Some(payload),
            })
            .await
            .unwrap_err();
        assert!(
            matches!(denied, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied),
            "expected PermissionDenied for public {name}, got {denied:?}"
        );
    }

    // `idle.configure` is retired so `settings.toml` remains the single source of truth.
    for client in [&public_client, &host_client] {
        let removed = client
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new("idle.configure").unwrap(),
                args: Vec::new(),
                payload: Some(json!({ "rules": [] })),
            })
            .await
            .unwrap_err();
        assert!(
            matches!(removed, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::NotFound),
            "expected NotFound for retired idle.configure, got {removed:?}"
        );
    }

    // Subscribe to clipboard so we can observe the cross-domain lock transition.
    let clipboard_snap = host_client
        .subscribe(TopicName::try_new("clipboard").unwrap())
        .await
        .unwrap();
    assert_eq!(clipboard_snap.data["locked"], json!("unlocked"));

    // Register host generation, request lock, and acknowledge it from host socket.
    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("host.session-register").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "ui_session_generation": 7 })),
        })
        .await
        .unwrap();
    let lock_req = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("lock.request").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    let lock_id = lock_req.data.unwrap()[0]["data"]["lock_id"]
        .as_u64()
        .unwrap();
    let polkit = public_client
        .subscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();
    assert_eq!(polkit.data["locked_suppressed"], true);
    assert!(polkit.data["active"].is_null());
    public_client
        .unsubscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();
    let denied_while_engaging = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("ime.toggle").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        denied_while_engaging,
        ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied
    ));
    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("host.lock-ack").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "lock_id": lock_id, "ui_session_generation": 7 })),
        })
        .await
        .unwrap();

    // Wait for CrossDomainBridge to propagate lock state to ClipboardService.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let Some(ServerMessage::Notification { method, params, .. }) = timeout(
            deadline.saturating_duration_since(tokio::time::Instant::now()),
            host_client.next_notification(),
        )
        .await
        .unwrap() else {
            panic!("expected clipboard topic.update");
        };
        if method == methods::TOPIC_UPDATE {
            let update: TopicUpdate = serde_json::from_value(params).unwrap();
            if update.topic.as_str() == "clipboard" && update.data["locked"] == json!("locked") {
                break;
            }
        }
    }

    // Public commands for both domains must be denied while locked.
    for name in ["clipboard.list", "ime.toggle"] {
        let denied = public_client
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new(name).unwrap(),
                args: Vec::new(),
                payload: None,
            })
            .await
            .unwrap_err();
        assert!(
            matches!(&denied, ClientError::Rpc(rpc) if rpc.code == ErrorCode::PermissionDenied),
            "expected PermissionDenied for locked {name}, got {denied:?}"
        );
    }

    // Reloading declarative [[idle.rules]] from settings.toml must update session.idle live!
    std::fs::write(
        paths.settings_file(),
        r#"
[ime]
mode = "indicator_only"
candidate_layout = "vertical"
switch_osd = false

[idle]
pre_action_fade_seconds = 3

[[idle.rules]]
name = "quick-screen-off"
enabled = true
timeout_seconds = 45
action = "screen_off"
"#,
    )
    .unwrap();
    public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.reload").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    let polkit = public_client
        .subscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();
    assert_eq!(polkit.data["enabled"], true);
    assert_eq!(polkit.data["locked_suppressed"], true);
    public_client
        .unsubscribe(TopicName::try_new("session.polkit").unwrap())
        .await
        .unwrap();
    let idle_status = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("idle.status").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    let rules = idle_status.data.unwrap()["rules"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0]["name"], json!("quick-screen-off"));
    assert_eq!(rules[0]["enabled"], json!(true));
    assert_eq!(rules[0]["timeout_seconds"], json!(45));
    assert_eq!(rules[0]["pre_action_fade_seconds"], json!(3));

    // Subscribe public_client to session.lock, then drop host_client abruptly ->
    // Coordinator::host_disconnected must fire immediately (host_connected=false) while staying
    // fail-closed in phase="locked"!
    let lock_snap = public_client
        .subscribe(TopicName::try_new("session.lock").unwrap())
        .await
        .unwrap();
    assert_eq!(lock_snap.data["host_connected"], json!(true));
    assert_eq!(lock_snap.data["phase"], json!("locked"));

    drop(host_client);
    let disconnect_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let Some(ServerMessage::Notification { method, params, .. }) = timeout(
            disconnect_deadline.saturating_duration_since(tokio::time::Instant::now()),
            public_client.next_notification(),
        )
        .await
        .unwrap() else {
            panic!("expected session.lock topic.update after host disconnect");
        };
        if method == methods::TOPIC_UPDATE {
            let update: TopicUpdate = serde_json::from_value(params).unwrap();
            if update.topic.as_str() == "session.lock" {
                assert_eq!(update.data["host_connected"], json!(false));
                assert_eq!(update.data["phase"], json!("locked"));
                break;
            }
        }
    }

    let shutdown_host = BusClient::connect(paths.host_socket_path()).await.unwrap();
    shutdown_host
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn wires_wallpaper_to_durable_state_theme_reload_and_session_lock() {
    let dir = TempDir::new().unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    let store = z_shell_config::ConfigStore::new(paths.clone());
    let mut settings = z_shell_config::UserSettings::default();
    settings.wallpaper.directories = vec![dir.path().to_str().unwrap().to_owned()];
    settings.theme.mode = z_shell_config::ThemeMode::Light;
    store.save_settings(&settings).unwrap();
    let image = dir.path().join("desktop.png");
    image::RgbImage::from_pixel(40, 30, image::Rgb([28, 172, 80]))
        .save(&image)
        .unwrap();

    let app = DaemonApp::bootstrap(paths.clone()).unwrap();
    let shutdown = app.shutdown_handle();
    let server = tokio::spawn(app.run());
    let mut public = BusClient::connect(paths.socket_path()).await.unwrap();
    let host = BusClient::connect(paths.host_socket_path()).await.unwrap();
    let wallpaper = TopicName::try_new("wallpaper").unwrap();
    let initial = public.subscribe(wallpaper.clone()).await.unwrap();
    let ready = if initial.data["available"] == true {
        initial.data
    } else {
        timeout(Duration::from_secs(5), async {
            loop {
                if let Some(ServerMessage::Notification { method, params }) =
                    public.next_notification().await
                    && method == methods::TOPIC_UPDATE
                {
                    let update: TopicUpdate = serde_json::from_value(params).unwrap();
                    if update.topic == wallpaper && update.data["available"] == true {
                        break update.data;
                    }
                }
            }
        })
        .await
        .expect("deferred initial wallpaper scan must publish available baseline")
    };
    assert_eq!(ready["available"], true);
    assert_eq!(ready["catalog_count"], 1);
    assert!(ready["current"].is_null());
    public
        .subscribe(TopicName::try_new("theme").unwrap())
        .await
        .unwrap();
    public
        .subscribe(TopicName::try_new("state").unwrap())
        .await
        .unwrap();

    let command = |name: &str, payload| CommandInvokeParams {
        name: CommandName::try_new(name).unwrap(),
        args: vec![],
        payload,
    };
    let set = command("wallpaper.set", Some(json!({"path": image})));
    let applied = public
        .invoke_command(set.clone())
        .await
        .unwrap()
        .data
        .unwrap();
    let staged = std::path::Path::new(applied["current"]["media"]["path"].as_str().unwrap());
    assert_eq!(
        staged.parent().unwrap(),
        paths.media_dir().join("wallpapers")
    );
    assert!(std::fs::symlink_metadata(staged).unwrap().is_file());
    assert_eq!(
        std::fs::read(staged).unwrap(),
        std::fs::read(&image).unwrap()
    );
    assert_eq!(
        store.load_state().unwrap().last_wallpaper.as_ref(),
        Some(&image)
    );

    let mut updated = std::collections::BTreeMap::new();
    timeout(Duration::from_secs(5), async {
        while updated.len() < 3 {
            if let Some(ServerMessage::Notification { method, params }) =
                public.next_notification().await
                && method == methods::TOPIC_UPDATE
            {
                let update: TopicUpdate = serde_json::from_value(params).unwrap();
                assert!(
                    !update.source_baseline,
                    "expected a live update: {update:?}"
                );
                updated.insert(update.topic, update.data);
            }
        }
    })
    .await
    .expect("wallpaper.set must publish live wallpaper, state, and theme updates");
    assert_eq!(updated[&wallpaper]["current"]["source_path"], json!(image));
    assert_eq!(
        updated[&TopicName::try_new("state").unwrap()]["last_wallpaper"],
        json!(image)
    );
    let theme = &updated[&TopicName::try_new("theme").unwrap()];
    assert_eq!(
        theme["source"],
        json!({"kind": "wallpaper_path", "value": image})
    );
    assert_eq!(theme["dark"], false);

    settings.wallpaper.fit = z_shell_config::WallpaperFit::Contain;
    settings.wallpaper.sync_theme = false;
    store.save_settings(&settings).unwrap();
    let reloaded = public
        .invoke_command(command("settings.reload", None))
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(reloaded["wallpaper"]["fit"], "contain");
    let effective = public.subscribe(wallpaper.clone()).await.unwrap();
    assert_eq!(effective.data["sync_theme"], false);
    assert_eq!(effective.data["current"]["fit"], "contain");

    host.invoke_command(command(
        "host.session-register",
        Some(json!({"ui_session_generation": 1})),
    ))
    .await
    .unwrap();
    let lock = public
        .invoke_command(command("lock.request", None))
        .await
        .unwrap()
        .data
        .unwrap();
    host.invoke_command(command(
        "host.lock-ack",
        Some(json!({"lock_id": lock[0]["data"]["lock_id"], "ui_session_generation": 1})),
    ))
    .await
    .unwrap();
    assert!(matches!(
        public.invoke_command(set).await,
        Err(ClientError::Rpc(rpc)) if rpc.code == ErrorCode::PermissionDenied
    ));
    assert_eq!(
        public.subscribe(wallpaper).await.unwrap().data["current"]["source_path"],
        json!(image)
    );

    shutdown.shutdown();
    timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn settings_patch_and_patch_plugin_require_host_socket_preserve_comments_and_broadcast() {
    let dir = TempDir::new().unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    paths.ensure_dirs().unwrap();
    std::fs::write(
        paths.settings_file(),
        "# Keep user comment\n[bar]\nposition = \"top\"\ngaps = 14\n",
    )
    .unwrap();

    let app = DaemonApp::bootstrap(paths.clone()).unwrap();
    let server_task = tokio::spawn(async move { app.run().await });

    let mut public_client = BusClient::connect(paths.socket_path()).await.unwrap();
    let host_client = BusClient::connect(paths.host_socket_path()).await.unwrap();

    // Public socket must be denied both settings.patch and settings.patch-plugin.
    for (cmd, payload) in [
        ("settings.patch", json!({ "bar": { "gaps": 8 } })),
        (
            "settings.patch-plugin",
            json!({ "plugin_id": "z-shell/example", "patch": { "refresh_seconds": 120 } }),
        ),
    ] {
        let err = public_client
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new(cmd).unwrap(),
                args: Vec::new(),
                payload: Some(payload),
            })
            .await
            .unwrap_err();
        assert!(
            matches!(err, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied),
            "{cmd} must reject public callers: {err:?}"
        );
    }

    let settings_snap = public_client
        .subscribe(TopicName::try_new("settings").unwrap())
        .await
        .unwrap();
    assert_eq!(settings_snap.data["bar"]["style"], json!("docked"));
    assert_eq!(
        settings_snap.data["theme"]["motion_scheme"],
        json!("standard")
    );
    assert_eq!(settings_snap.data["theme"]["backdrop_blur"], json!(false));

    // Host client patches bar + theme.motion_scheme + theme.backdrop_blur losslessly and triggers live broadcast.
    let patched = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.patch").unwrap(),
            args: Vec::new(),
            payload: Some(json!({
                "bar": { "style": "floating", "gaps": 8 },
                "theme": { "motion_scheme": "expressive", "backdrop_blur": true }
            })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(patched["bar"]["style"], json!("floating"));
    assert_eq!(patched["bar"]["gaps"], json!(8));
    assert_eq!(patched["theme"]["motion_scheme"], json!("expressive"));
    assert_eq!(patched["theme"]["backdrop_blur"], json!(true));

    let on_disk = std::fs::read_to_string(paths.settings_file()).unwrap();
    assert!(
        on_disk.contains("# Keep user comment"),
        "settings.patch must preserve user comments:\n{on_disk}"
    );
    assert!(on_disk.contains("motion_scheme = \"expressive\""));
    assert!(on_disk.contains("backdrop_blur = true"));

    let Some(ServerMessage::Notification { method, params, .. }) =
        timeout(Duration::from_secs(2), public_client.next_notification())
            .await
            .unwrap()
    else {
        panic!("expected live settings topic.update after settings.patch");
    };
    assert_eq!(method, methods::TOPIC_UPDATE);
    let update: TopicUpdate = serde_json::from_value(params).unwrap();
    assert_eq!(update.topic.as_str(), "settings");
    assert_eq!(update.data["bar"]["style"], json!("floating"));
    assert_eq!(update.data["theme"]["motion_scheme"], json!("expressive"));
    assert_eq!(update.data["theme"]["backdrop_blur"], json!(true));

    // Host client patches plugin settings and reads them back via settings.get-plugin.
    let plugin_patched = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.patch-plugin").unwrap(),
            args: Vec::new(),
            payload: Some(json!({
                "plugin_id": "z-shell/sample-plugin",
                "settings": { "inhibit_scope": "idle", "poll_interval_ms": 5000 }
            })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(plugin_patched["settings"]["inhibit_scope"], json!("idle"));
    assert_eq!(plugin_patched["settings"]["poll_interval_ms"], json!(5000));

    let plugin_read = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.get-plugin").unwrap(),
            args: vec!["z-shell/sample-plugin".to_owned()],
            payload: None,
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(plugin_read["settings"]["inhibit_scope"], json!("idle"));
    assert_eq!(plugin_read["settings"]["poll_interval_ms"], json!(5000));

    // Setting and then clearing theme.seed_color regenerates theme source from Seed back to Default.
    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.patch").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "theme": { "seed_color": "#7C4DFF" } })),
        })
        .await
        .unwrap();
    let seeded_theme = public_client
        .subscribe(TopicName::try_new("theme").unwrap())
        .await
        .unwrap();
    assert_eq!(seeded_theme.data["source"]["kind"], json!("seed"));
    assert_eq!(seeded_theme.data["source"]["value"], json!("#7C4DFF"));

    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.patch").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "theme": { "seed_color": null } })),
        })
        .await
        .unwrap();
    let cleared_theme = public_client
        .subscribe(TopicName::try_new("theme").unwrap())
        .await
        .unwrap();
    assert_eq!(cleared_theme.data["source"]["kind"], json!("seed"));
    assert_eq!(cleared_theme.data["source"]["value"], json!("#6750a4"));

    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn notification_toast_settings_persist_and_publish_without_changing_history_preferences() {
    let dir = TempDir::new().unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    paths.ensure_dirs().unwrap();
    let settings_path = paths.settings_file();
    std::fs::write(
        &settings_path,
        "[notifications]\npersist_history = false\nmax_entries = 17\n\
         [clipboard]\npersist_history = false\n",
    )
    .unwrap();
    let make_options = || {
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_session_bus(DaemonBus::Disabled)
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
    };
    let app = DaemonApp::bootstrap_with_options(paths.clone(), make_options()).unwrap();
    let shutdown = app.shutdown_handle();
    let server = tokio::spawn(app.run());
    let mut public = BusClient::connect(paths.socket_path()).await.unwrap();
    let host = BusClient::connect(paths.host_socket_path()).await.unwrap();
    let command = |name: &str, payload| CommandInvokeParams {
        name: CommandName::try_new(name).unwrap(),
        args: Vec::new(),
        payload,
    };
    let settings_topic = TopicName::try_new("settings").unwrap();
    let initial = public.subscribe(settings_topic.clone()).await.unwrap();
    assert_eq!(
        initial.data["notifications"],
        json!({
            "persist_history": false,
            "max_entries": 17,
            "output": "active",
            "show_over_fullscreen": "none",
            "position": "clock"
        })
    );

    let patched = host
        .invoke_command(command(
            "settings.patch",
            Some(json!({
                "notifications": { "output": "eDP-9", "show_over_fullscreen": "critical" }
            })),
        ))
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(
        patched["notifications"],
        json!({
            "persist_history": false,
            "max_entries": 17,
            "output": "eDP-9",
            "show_over_fullscreen": "critical",
            "position": "clock"
        })
    );
    assert_eq!(patched["clipboard"], initial.data["clipboard"]);

    let Some(ServerMessage::Notification { method, params }) =
        timeout(Duration::from_secs(2), public.next_notification())
            .await
            .unwrap()
    else {
        panic!("expected a live settings topic update for a toast-only patch");
    };
    assert_eq!(method, methods::TOPIC_UPDATE);
    let update: TopicUpdate = serde_json::from_value(params).unwrap();
    assert_eq!(update.topic, settings_topic);
    assert!(!update.source_baseline);
    assert_eq!(update.data, patched);

    let positioned = host
        .invoke_command(command(
            "settings.patch",
            Some(json!({ "notifications": { "position": "bottom-center" } })),
        ))
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(positioned["notifications"]["position"], "bottom-center");
    let Some(ServerMessage::Notification { method, params }) =
        timeout(Duration::from_secs(2), public.next_notification())
            .await
            .unwrap()
    else {
        panic!("expected a live settings topic update for a position-only patch");
    };
    assert_eq!(method, methods::TOPIC_UPDATE);
    let position_update: TopicUpdate = serde_json::from_value(params).unwrap();
    assert_eq!(position_update.topic, settings_topic);
    assert!(!position_update.source_baseline);
    assert_eq!(position_update.data, positioned);

    let on_disk = std::fs::read_to_string(&settings_path).unwrap();
    for payload in [
        json!({ "notifications": { "output": "" } }),
        json!({ "notifications": { "output": "   " } }),
        json!({ "notifications": { "output": "DP-\t9" } }),
        json!({ "notifications": { "output": false } }),
        json!({ "notifications": { "show_over_fullscreen": "always" } }),
        json!({ "notifications": { "show_over_fullscreen": true } }),
        json!({ "notifications": { "position": "center" } }),
        json!({ "notifications": { "position": false } }),
        json!({ "clipboard": { "output": "DP-9" } }),
        json!({ "clipboard": { "show_over_fullscreen": "all" } }),
        json!({ "clipboard": { "position": "top-right" } }),
    ] {
        let result = host
            .invoke_command(command("settings.patch", Some(payload)))
            .await;
        assert!(
            matches!(&result, Err(ClientError::Rpc(rpc)) if rpc.code == ErrorCode::InvalidParams),
            "invalid toast settings patch: {result:?}"
        );
    }
    assert_eq!(std::fs::read_to_string(&settings_path).unwrap(), on_disk);
    let stored = z_shell_config::ConfigStore::new(paths.clone())
        .load_settings()
        .unwrap();
    assert_eq!(json!(stored.public_summary()), positioned);
    assert_eq!(
        public
            .invoke_command(command("settings.get", None))
            .await
            .unwrap()
            .data
            .unwrap(),
        positioned
    );
    let snapshot = public.subscribe(settings_topic.clone()).await.unwrap();
    assert_eq!(snapshot.revision, position_update.revision);
    assert_eq!(snapshot.data, positioned);

    shutdown.shutdown();
    timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    let restarted = DaemonApp::bootstrap_with_options(paths.clone(), make_options()).unwrap();
    let shutdown = restarted.shutdown_handle();
    let server = tokio::spawn(restarted.run());
    let public = BusClient::connect(paths.socket_path()).await.unwrap();
    let snapshot = public.subscribe(settings_topic).await.unwrap();
    assert_eq!(snapshot.data["notifications"], positioned["notifications"]);
    shutdown.shutdown();
    timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn plugin_store_trust_redaction_blobs_revocation_watcher_and_offline() {
    use image::{ImageBuffer, ImageFormat, Rgba};
    use sha2::{Digest, Sha256};
    use std::io::Cursor;
    use z_shell_plugins::catalog_media;
    use z_shell_plugins::registry::PluginManager;
    use z_shell_protocol::PluginId;

    let dir = TempDir::new().unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    paths.ensure_dirs().unwrap();

    // Build a local catalog seed plugin + PNG icon asset.
    let seed_dir = dir.path().join("seed");
    let bundle_dir = seed_dir.join("sample-plugin");
    std::fs::create_dir_all(bundle_dir.join("dist/entries")).unwrap();
    let svc_js = b"export default () => {};\n";
    let svc_sha = format!("sha256:{:x}", Sha256::digest(svc_js));
    std::fs::write(bundle_dir.join("dist/entries/service.mjs"), svc_js).unwrap();
    std::fs::write(
        bundle_dir.join("dist/manifest.build.json"),
        serde_json::to_vec(&json!({
            "schema_version": 1,
            "shared_runtime_abi": "1.0",
            "files": { "dist/entries/service.mjs": svc_sha }
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        bundle_dir.join("plugin.toml"),
        r#"
id = "z-shell/sample-plugin"
name = "Sample Plugin"
version = "0.1.0"
plugin_api = 2
[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"
[host_capabilities]
commands = ["sample.ping"]
[[service]]
id = "svc"
bundle = "dist/entries/service.mjs"
"#,
    )
    .unwrap();

    let mut png_bytes = Vec::new();
    let img = ImageBuffer::from_pixel(16, 16, Rgba([103u8, 80, 164, 255]));
    img.write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .unwrap();
    let icon_path = seed_dir.join("icon.png");
    std::fs::write(&icon_path, &png_bytes).unwrap();
    let icon_sha = format!("sha256:{:x}", Sha256::digest(&png_bytes));

    let catalog_path = dir.path().join("catalog.json");
    let digest = z_shell_plugins::digest::content_digest(&bundle_dir).unwrap();
    std::fs::write(
        &catalog_path,
        serde_json::to_vec_pretty(&json!({
            "schema_version": 1,
            "source_id": "local-seed",
            "updated_at": "2026-11-26T00:00:00Z",
            "plugins": [{
                "id": "z-shell/sample-plugin",
                "name": "Sample Plugin",
                "author": "z-shell",
                "summary": "Local seed plugin",
                "category": "system",
                "tags": ["sample"],
                "icon_url": "icon.png",
                "icon_sha256": icon_sha,
                "latest_version": "0.1.0",
                "releases": [{
                    "version": "0.1.0",
                    "plugin_api": 2,
                    "shared_runtime_abi": "1.0",
                    "content_digest": digest,
                    "artifact": {
                        "kind": "local_seed",
                        "bundle_dir": bundle_dir.to_str().unwrap()
                    }
                }]
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    std::fs::write(
        paths.settings_file(),
        format!(
            r#"
[[plugins.sources]]
id = "local-seed"
name = "Local Seed"
kind = "local_file"
url = "{}"
local_seed_dir = "{}"
enabled = true
priority = 10
"#,
            catalog_path.display(),
            seed_dir.display()
        ),
    )
    .unwrap();

    let app = DaemonApp::bootstrap(paths.clone()).unwrap();
    let server_task = tokio::spawn(async move { app.run().await });

    let mut public_client = BusClient::connect(paths.socket_path()).await.unwrap();
    let host_client = BusClient::connect(paths.host_socket_path()).await.unwrap();

    let initial_topic = public_client
        .subscribe(TopicName::try_new("plugins").unwrap())
        .await
        .unwrap();
    assert_eq!(
        initial_topic.data["runtime_overlay_supported"],
        json!(false)
    );
    assert_eq!(initial_topic.data["applied_desired_revision"], json!(null));
    assert!(
        initial_topic.data["sources"][0]["url"]
            .as_str()
            .unwrap()
            .starts_with("local:sha256:"),
        "public topic must redact local file catalog source URL"
    );

    // Unprivileged public client must be denied all host-only plugin store commands.
    for (cmd, payload) in [
        ("plugins.sources.list", None),
        ("plugins.catalog.refresh", Some(json!({}))),
        (
            "plugins.catalog.fetch-blob",
            Some(json!({ "token": "abc" })),
        ),
        (
            "plugins.stage-install",
            Some(json!({ "kind": "catalog", "id": "z-shell/sample-plugin" })),
        ),
        (
            "plugins.enable",
            Some(json!({ "id": "z-shell/sample-plugin" })),
        ),
        (
            "plugins.revoke",
            Some(json!({ "id": "z-shell/sample-plugin" })),
        ),
        (
            "plugins.remove",
            Some(json!({ "id": "z-shell/sample-plugin" })),
        ),
    ] {
        let err = public_client
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new(cmd).unwrap(),
                args: Vec::new(),
                payload,
            })
            .await
            .unwrap_err();
        assert!(
            matches!(err, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied),
            "{cmd} must deny public callers: {err:?}"
        );
    }

    // Refresh local seed source via privileged host.
    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.catalog.refresh").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "source_id": "local-seed" })),
        })
        .await
        .unwrap();

    // Public catalog.list and catalog.detail are cache-only & return redacted identity + MediaRef token.
    let list_res = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.catalog.list").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "query": "sample", "limit": 10 })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(list_res["total"], json!(1));
    assert_eq!(list_res["items"][0]["id"], json!("z-shell/sample-plugin"));

    let detail_res = public_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.catalog.detail").unwrap(),
            args: vec!["z-shell/sample-plugin".to_owned()],
            payload: None,
        })
        .await
        .unwrap()
        .data
        .unwrap();
    let offering = &detail_res["offerings"][0];
    assert!(
        offering["source_identity"]
            .as_str()
            .unwrap()
            .contains("local:sha256:"),
        "catalog detail must redact local path in source_identity"
    );
    let icon_token = offering["icon"]["token"].as_str().unwrap().to_owned();

    // Host client fetches preview PNG bytes through plugins.catalog.fetch-blob.
    let blob_res = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.catalog.fetch-blob").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "token": icon_token })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(blob_res["mime"], json!("image/png"));
    let byte_len = blob_res["byte_len"].as_u64().unwrap() as usize;
    assert!(byte_len > 8 && byte_len <= catalog_media::MAX_PREVIEW_PNG_BYTES);
    let fetched_bytes: Vec<u8> = blob_res["bytes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap() as u8)
        .collect();
    assert_eq!(fetched_bytes.len(), byte_len);
    assert_eq!(&fetched_bytes[..4], b"\x89PNG");

    // Stage install + commit install + audit + cross-process revocation rejection.
    let staged = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.stage-install").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "kind": "catalog", "id": "z-shell/sample-plugin" })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    let stage_token = staged["stage_token"].as_str().unwrap().to_owned();
    let staged_obj = &staged["staged"];
    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.commit-install").unwrap(),
            args: Vec::new(),
            payload: Some(json!({
                "stage_token": stage_token,
                "expected_source_identity": staged_obj["source_identity"],
                "expected_content_digest": staged_obj["content_digest"],
                "expected_capabilities": staged_obj["requested_capabilities"],
                "approve_on_commit": false,
            })),
        })
        .await
        .unwrap();

    // External CLI/manager revocation must cause host plugins.approve (with allow_unrevoke=false) to fail,
    // AND the registry watcher must publish a live `plugins` topic update!
    let manager = PluginManager::new(paths.clone());
    let sample_id = PluginId::try_new("z-shell/sample-plugin").unwrap();
    let audit_before = manager.audit(&sample_id).unwrap();
    manager.revoke(&sample_id).unwrap();

    // Wait for watcher to emit live topic update showing revoked=true.
    let mut saw_revoked = false;
    for _ in 0..10 {
        let Ok(Some(ServerMessage::Notification { method, params, .. })) =
            timeout(Duration::from_secs(2), public_client.next_notification()).await
        else {
            break;
        };
        if method == methods::TOPIC_UPDATE {
            let update: TopicUpdate = serde_json::from_value(params).unwrap();
            if update.topic.as_str() == "plugins"
                && update.data["plugins"][0]["revoked"] == json!(true)
            {
                saw_revoked = true;
                break;
            }
        }
    }
    assert!(
        saw_revoked,
        "registry watcher must publish live update on external revoke"
    );

    let approve_err = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.approve").unwrap(),
            args: Vec::new(),
            payload: Some(json!({
                "id": "z-shell/sample-plugin",
                "expected_source_identity": audit_before.plugin.source_identity,
                "expected_content_digest": audit_before.current_content_digest,
                "expected_capabilities": staged_obj["requested_capabilities"],
                "allow_unrevoke": false,
            })),
        })
        .await
        .unwrap_err();
    assert!(
        matches!(approve_err, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::InvalidParams),
        "revoked plugin approval with allow_unrevoke=false must fail: {approve_err:?}"
    );

    // Turning on offline_mode blocks online catalog.refresh.
    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.patch").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "general": { "offline_mode": true } })),
        })
        .await
        .unwrap();
    let offline_refresh = host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("plugins.catalog.refresh").unwrap(),
            args: Vec::new(),
            payload: Some(json!({})),
        })
        .await
        .unwrap_err();
    assert!(
        matches!(offline_refresh, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::Disabled),
        "offline_mode=true must block catalog refresh: {offline_refresh:?}"
    );

    host_client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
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
            .expect("spawn isolated dbus-daemon");
        let mut address = String::new();
        BufReader::new(child.stdout.take().expect("dbus-daemon stdout"))
            .read_line(&mut address)
            .expect("read dbus-daemon address");
        let address = address.trim().to_owned();
        assert!(!address.is_empty(), "dbus-daemon address must not be empty");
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

#[tokio::test]
async fn locks_apps_launch_and_notifications_and_authenticates_with_trusted_pam_helper() {
    let dir = TempDir::new().unwrap();
    let bus = TestDbus::spawn();

    // 1. Default bootstrap without a sibling `z-shell-pam-helper` next to the test binary must
    // fail closed with "no trusted PAM helper executable found" instead of falling back to a
    // relative `$PATH` name ("z-shell-pam-helper").
    {
        let untrusted_paths = ShellPaths::from_roots(
            dir.path().join("untrusted/config"),
            dir.path().join("untrusted/state"),
            dir.path().join("untrusted/runtime"),
            dir.path().join("untrusted/runtime/bus.sock"),
        );
        let app = DaemonApp::bootstrap_with_options(
            untrusted_paths.clone(),
            DaemonOptions::new()
                .with_logind_bus(DaemonBus::Disabled)
                .with_polkit_bus(DaemonBus::Disabled)
                .with_session_bus(DaemonBus::Disabled),
        )
        .unwrap();
        let server_task = tokio::spawn(async move { app.run().await });
        let public = BusClient::connect(untrusted_paths.socket_path())
            .await
            .unwrap();
        let host = BusClient::connect(untrusted_paths.host_socket_path())
            .await
            .unwrap();
        host.invoke_command(CommandInvokeParams {
            name: CommandName::try_new("host.session-register").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "ui_session_generation": 1 })),
        })
        .await
        .unwrap();
        let lock = public
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new("lock.request").unwrap(),
                args: Vec::new(),
                payload: None,
            })
            .await
            .unwrap()
            .data
            .unwrap();
        let lock_id = lock[0]["data"]["lock_id"].as_u64().unwrap();
        host.invoke_command(CommandInvokeParams {
            name: CommandName::try_new("host.lock-ack").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "lock_id": lock_id, "ui_session_generation": 1 })),
        })
        .await
        .unwrap();
        let err = host
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new("host.lock-authenticate").unwrap(),
                args: Vec::new(),
                payload: Some(json!({
                    "password": "secret",
                    "lock_id": lock_id,
                    "ui_session_generation": 1,
                })),
            })
            .await
            .unwrap_err();
        match err {
            ClientError::Rpc(rpc) => {
                assert_eq!(rpc.code, ErrorCode::Internal);
                assert!(
                    rpc.message
                        .contains("no trusted PAM helper executable found"),
                    "expected resolved trusted-helper absence message (never relative $PATH fallback), got: {}",
                    rpc.message
                );
            }
            other => panic!("expected RpcError, got {other:?}"),
        }
        host.invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
        timeout(Duration::from_secs(3), server_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    // 2. Full daemon integration with a verified absolute PAM helper, cold-boot `apps.launch`,
    // notification popup suppression + action denial on lock engagement, and UID-bound unlock
    // without passing a client username.
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    let data_dir = dir.path().join("xdg-data");
    let apps_dir = data_dir.join("applications");
    std::fs::create_dir_all(&apps_dir).unwrap();
    let launch_marker = dir.path().join("launched.txt");
    let launch_script = dir.path().join("launch-probe.sh");
    std::fs::write(
        &launch_script,
        format!(
            "#!/bin/sh\nprintf 'launched' > '{}'\n",
            launch_marker.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&launch_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(
        apps_dir.join("probe.desktop"),
        format!(
            "[Desktop Entry]\nType=Application\nName=Probe App\nExec={}\n",
            launch_script.display()
        ),
    )
    .unwrap();

    let pam_helper = dir.path().join("mock-pam-helper.sh");
    std::fs::write(
        &pam_helper,
        r#"#!/bin/sh
payload="$(cat)"
case "$payload" in
  *'"password":"correct-password"'*)
    printf '{"status":"authenticated"}\n'
    ;;
  *)
    printf '{"status":"denied","message":"Invalid password"}\n'
    ;;
esac
"#,
    )
    .unwrap();
    std::fs::set_permissions(&pam_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

    let app = DaemonApp::bootstrap_with_options(
        paths.clone(),
        DaemonOptions::new()
            .with_pam_helper_path(&pam_helper)
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Address(bus.address().to_owned()))
            .with_xdg_data_dirs(vec![data_dir]),
    )
    .unwrap();
    let server_task = tokio::spawn(async move { app.run().await });

    let mut public = BusClient::connect(paths.socket_path()).await.unwrap();
    let host = BusClient::connect(paths.host_socket_path()).await.unwrap();

    // Wait for `desktop.apps` and `desktop.notifications` to become available.
    let apps_snap = public
        .subscribe(TopicName::try_new("desktop.apps").unwrap())
        .await
        .unwrap();
    if apps_snap.data["available"] != json!(true) {
        timeout(Duration::from_secs(5), async {
            loop {
                if let Some(ServerMessage::Notification { method, params }) =
                    public.next_notification().await
                    && method == methods::TOPIC_UPDATE
                {
                    let update: TopicUpdate = serde_json::from_value(params).unwrap();
                    if update.topic.as_str() == "desktop.apps"
                        && update.data["available"] == json!(true)
                    {
                        break;
                    }
                }
            }
        })
        .await
        .expect("desktop.apps scan must complete");
    }

    let notif_snap = public
        .subscribe(TopicName::try_new("desktop.notifications").unwrap())
        .await
        .unwrap();
    if notif_snap.data["available"] != json!(true) {
        timeout(Duration::from_secs(5), async {
            loop {
                if let Some(ServerMessage::Notification { method, params }) =
                    public.next_notification().await
                    && method == methods::TOPIC_UPDATE
                {
                    let update: TopicUpdate = serde_json::from_value(params).unwrap();
                    if update.topic.as_str() == "desktop.notifications"
                        && update.data["available"] == json!(true)
                    {
                        break;
                    }
                }
            }
        })
        .await
        .expect("desktop.notifications D-Bus name must become available");
    }

    // Cold-boot `apps.launch` succeeds without any prior `launcher.query`.
    public
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("apps.launch").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "id": "probe.desktop" })),
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), async {
        while !launch_marker.exists() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("apps.launch must execute probe.desktop");

    // Emit a live notification with an action over D-Bus so `popups` has 1 item.
    let dbus_conn = zbus::connection::Builder::address(bus.address())
        .unwrap()
        .build()
        .await
        .unwrap();
    let notif_id: u32 = dbus_conn
        .call_method(
            Some("org.freedesktop.Notifications"),
            "/org/freedesktop/Notifications",
            Some("org.freedesktop.Notifications"),
            "Notify",
            &(
                "ChatApp",
                0u32,
                "",
                "Secret DM",
                "Lock test",
                vec!["open", "Open"],
                std::collections::HashMap::<&str, zbus::zvariant::Value<'_>>::new(),
                0i32,
            ),
        )
        .await
        .unwrap()
        .body()
        .deserialize()
        .unwrap();
    assert!(notif_id >= 1);

    timeout(Duration::from_secs(3), async {
        loop {
            if let Some(ServerMessage::Notification { method, params }) =
                public.next_notification().await
                && method == methods::TOPIC_UPDATE
            {
                let update: TopicUpdate = serde_json::from_value(params).unwrap();
                if update.topic.as_str() == "desktop.notifications"
                    && update.data["popups"]
                        .as_array()
                        .is_some_and(|p| p.len() == 1)
                {
                    break;
                }
            }
        }
    })
    .await
    .expect("live notification popup must publish");

    // Register host and request lock (`engaging` phase BEFORE `host.lock-ack`!).
    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("host.session-register").unwrap(),
        args: Vec::new(),
        payload: Some(json!({ "ui_session_generation": 3 })),
    })
    .await
    .unwrap();
    let lock_data = public
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("lock.request").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap()
        .data
        .unwrap();
    let lock_id = lock_data[0]["data"]["lock_id"].as_u64().unwrap();

    // Immediately during `engaging`, notification popups must be cleared, public history must
    // be redacted behind `locked: "locked"` (preserving `history_count`), and both `apps.launch`
    // and `notifications.invoke-action` must be denied with PermissionDenied!
    let notif_while_engaging = public
        .subscribe(TopicName::try_new("desktop.notifications").unwrap())
        .await
        .unwrap();
    assert_eq!(notif_while_engaging.data["popups"], json!([]));
    assert_eq!(notif_while_engaging.data["locked"], json!("locked"));
    assert_eq!(notif_while_engaging.data["history"], json!([]));
    assert_eq!(notif_while_engaging.data["history_count"], json!(1));

    for (cmd_name, payload) in [
        ("apps.launch", json!({ "id": "probe.desktop" })),
        (
            "notifications.invoke-action",
            json!({ "id": notif_id, "action_key": "open" }),
        ),
    ] {
        let denied = public
            .invoke_command(CommandInvokeParams {
                name: CommandName::try_new(cmd_name).unwrap(),
                args: Vec::new(),
                payload: Some(payload),
            })
            .await
            .unwrap_err();
        assert!(
            matches!(denied, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied),
            "expected PermissionDenied for {cmd_name} while engaging, got {denied:?}"
        );
    }

    // Acknowledge lock, verify mismatched username is rejected, then unlock with omitted username.
    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("host.lock-ack").unwrap(),
        args: Vec::new(),
        payload: Some(json!({ "lock_id": lock_id, "ui_session_generation": 3 })),
    })
    .await
    .unwrap();

    let wrong_user = host
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("host.lock-authenticate").unwrap(),
            args: Vec::new(),
            payload: Some(json!({
                "username": "definitely-not-this-uid-account",
                "password": "correct-password",
                "lock_id": lock_id,
                "ui_session_generation": 3,
            })),
        })
        .await
        .unwrap_err();
    assert!(
        matches!(wrong_user, ClientError::Rpc(ref rpc) if rpc.code == ErrorCode::PermissionDenied),
        "mismatched username must fail with PermissionDenied: {wrong_user:?}"
    );

    let approval = host
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("host.lock-authenticate").unwrap(),
            args: Vec::new(),
            payload: Some(json!({
                "password": "correct-password",
                "lock_id": lock_id,
                "ui_session_generation": 3,
            })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("host.lock-consume-unlock").unwrap(),
        args: Vec::new(),
        payload: Some(json!({
            "token": approval["token"],
            "lock_id": lock_id,
            "ui_session_generation": 3,
        })),
    })
    .await
    .unwrap();

    let notif_while_unlocking = public
        .subscribe(TopicName::try_new("desktop.notifications").unwrap())
        .await
        .unwrap();
    assert_eq!(notif_while_unlocking.data["locked"], json!("locked"));
    assert_eq!(notif_while_unlocking.data["history"], json!([]));
    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("host.lock-unlock-complete").unwrap(),
        args: Vec::new(),
        payload: Some(json!({ "lock_id": lock_id, "ui_session_generation": 3 })),
    })
    .await
    .unwrap();

    // After unlock, public notification history is unredacted and `apps.launch` is permitted again.
    let notif_after_unlock = public
        .subscribe(TopicName::try_new("desktop.notifications").unwrap())
        .await
        .unwrap();
    assert_eq!(notif_after_unlock.data["locked"], json!("unlocked"));
    assert_eq!(
        notif_after_unlock.data["history"].as_array().unwrap().len(),
        1
    );
    std::fs::remove_file(&launch_marker).unwrap();
    public
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("apps.launch").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "id": "probe.desktop" })),
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), async {
        while !launch_marker.exists() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("apps.launch must succeed again after unlock");

    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("quit").unwrap(),
        args: Vec::new(),
        payload: None,
    })
    .await
    .unwrap();
    timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn supervises_logind_restart_inhibitors_session_lock_and_power_suspend() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use zbus::{
        Connection,
        connection::Builder,
        object_server::SignalEmitter,
        zvariant::{OwnedFd, OwnedObjectPath},
    };

    struct MockLogindManager {
        session_path: String,
        delay_inhibits: Arc<AtomicUsize>,
        block_inhibits: Arc<AtomicUsize>,
        suspends: Arc<AtomicUsize>,
    }

    #[zbus::interface(name = "org.freedesktop.login1.Manager")]
    impl MockLogindManager {
        #[zbus(name = "Inhibit")]
        fn inhibit(
            &self,
            _what: &str,
            _who: &str,
            _why: &str,
            mode: &str,
        ) -> zbus::fdo::Result<OwnedFd> {
            match mode {
                "delay" => {
                    self.delay_inhibits.fetch_add(1, Ordering::SeqCst);
                }
                "block" => {
                    self.block_inhibits.fetch_add(1, Ordering::SeqCst);
                }
                _ => {}
            }
            let (reader, _writer) = std::os::unix::net::UnixStream::pair()
                .map_err(|err| zbus::fdo::Error::Failed(err.to_string()))?;
            Ok(OwnedFd::from(std::os::fd::OwnedFd::from(reader)))
        }

        #[zbus(name = "GetSessionByPID")]
        fn get_session_by_pid(&self, _pid: u32) -> zbus::fdo::Result<OwnedObjectPath> {
            Ok(OwnedObjectPath::try_from(self.session_path.as_str()).expect("valid session path"))
        }

        #[zbus(name = "Suspend")]
        fn suspend(&self, _interactive: bool) -> zbus::fdo::Result<()> {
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

    async fn serve_mock_logind(
        address: &str,
        session_path: &str,
        delay_inhibits: Arc<AtomicUsize>,
        block_inhibits: Arc<AtomicUsize>,
        suspends: Arc<AtomicUsize>,
    ) -> Connection {
        Builder::address(address)
            .expect("builder")
            .name("org.freedesktop.login1")
            .expect("logind bus name")
            .serve_at(
                "/org/freedesktop/login1",
                MockLogindManager {
                    session_path: session_path.to_owned(),
                    delay_inhibits,
                    block_inhibits,
                    suspends,
                },
            )
            .expect("serve Manager")
            .serve_at(session_path, MockLogindSession)
            .expect("serve Session")
            .build()
            .await
            .expect("build mock logind")
    }

    let dir = TempDir::new().unwrap();
    let bus = TestDbus::spawn();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );

    // Attach a D-Bus monitor BEFORE booting `DaemonApp` so we deterministically observe the
    // daemon's initial `org.freedesktop.login1` `Inhibit` call fail (`ServiceUnknown`) before
    // spawning `logind_1`, proving bounded backoff recovery without arbitrary sleeps.
    let monitor_conn = Builder::address(bus.address())
        .expect("monitor builder")
        .build()
        .await
        .expect("connect D-Bus monitor");
    let mut monitor_stream = zbus::MessageStream::from(&monitor_conn);
    monitor_conn
        .call_method(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            Some("org.freedesktop.DBus.Monitoring"),
            "BecomeMonitor",
            &(Vec::<&str>::new(), 0u32),
        )
        .await
        .expect("BecomeMonitor on isolated TestDbus");

    let app = DaemonApp::bootstrap_with_options(
        paths.clone(),
        DaemonOptions::new()
            .with_logind_bus(DaemonBus::Address(bus.address().to_owned()))
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled),
    )
    .unwrap();
    let server_task = tokio::spawn(async move { app.run().await });

    let mut public = BusClient::connect(paths.socket_path()).await.unwrap();
    let host = BusClient::connect(paths.host_socket_path()).await.unwrap();

    timeout(Duration::from_secs(3), async {
        use zbus::export::futures_core::Stream;
        let mut inhibit_serial = None;
        loop {
            let item =
                std::future::poll_fn(|cx| std::pin::Pin::new(&mut monitor_stream).poll_next(cx))
                    .await
                    .expect("D-Bus monitor stream ended unexpectedly")
                    .expect("D-Bus monitor message decode");
            match item.message_type() {
                zbus::message::Type::MethodCall
                    if item.header().member().map(|m| m.as_str()) == Some("Inhibit") =>
                {
                    inhibit_serial = Some(item.primary_header().serial_num());
                }
                zbus::message::Type::Error
                    if inhibit_serial.is_some()
                        && item.header().reply_serial() == inhibit_serial =>
                {
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("daemon must attempt initial logind Inhibit and receive ServiceUnknown before logind_1 starts");
    drop(monitor_stream);
    drop(monitor_conn);

    let delay_1 = Arc::new(AtomicUsize::new(0));
    let block_1 = Arc::new(AtomicUsize::new(0));
    let suspends_1 = Arc::new(AtomicUsize::new(0));
    let logind_1 = serve_mock_logind(
        bus.address(),
        "/org/freedesktop/login1/session/s1",
        Arc::clone(&delay_1),
        Arc::clone(&block_1),
        Arc::clone(&suspends_1),
    )
    .await;

    // Wait for supervised logind loop to acquire the initial delay inhibitor.
    timeout(Duration::from_secs(3), async {
        while delay_1.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("supervised logind loop must acquire delay inhibitor once logind appears");

    // Enable Keep Awake (Caffeine) so `sleep:block` inhibitor is also held.
    let caffeine_snap = public
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("idle.caffeine").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "enabled": true })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(caffeine_snap["sleep_block_status"]["status"], json!("held"));
    assert_eq!(block_1.load(Ordering::SeqCst), 1);

    // Simulate `systemd-logind` restart on the bus with a new session object path `s2`.
    assert!(
        logind_1
            .release_name("org.freedesktop.login1")
            .await
            .unwrap()
    );
    drop(logind_1);

    let delay_2 = Arc::new(AtomicUsize::new(0));
    let block_2 = Arc::new(AtomicUsize::new(0));
    let suspends_2 = Arc::new(AtomicUsize::new(0));
    let logind_2 = serve_mock_logind(
        bus.address(),
        "/org/freedesktop/login1/session/s2",
        Arc::clone(&delay_2),
        Arc::clone(&block_2),
        Arc::clone(&suspends_2),
    )
    .await;

    // Without `settings.reload` or daemon restart, `z-shelld` must re-acquire both delay and block
    // inhibitors and re-subscribe to `Session.Lock` on `s2`!
    timeout(Duration::from_secs(3), async {
        while delay_2.load(Ordering::SeqCst) == 0 || block_2.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("supervised logind loop must re-acquire delay + block inhibitors after logind restart");

    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("host.session-register").unwrap(),
        args: Vec::new(),
        payload: Some(json!({ "ui_session_generation": 9 })),
    })
    .await
    .unwrap();

    let lock_snap = public
        .subscribe(TopicName::try_new("session.lock").unwrap())
        .await
        .unwrap();
    assert_eq!(lock_snap.data["phase"], json!("unlocked"));

    let session_2_iface = logind_2
        .object_server()
        .interface::<_, MockLogindSession>("/org/freedesktop/login1/session/s2")
        .await
        .unwrap();
    let lock_id = timeout(Duration::from_secs(3), async {
        loop {
            MockLogindSession::lock(session_2_iface.signal_emitter())
                .await
                .unwrap();
            if let Ok(Some(ServerMessage::Notification { method, params })) =
                timeout(Duration::from_millis(120), public.next_notification()).await
                && method == methods::TOPIC_UPDATE
            {
                let update: TopicUpdate = serde_json::from_value(params).unwrap();
                if update.topic.as_str() == "session.lock"
                    && update.data["phase"] == json!("engaging")
                {
                    break update.data["lock_id"].as_u64().unwrap();
                }
            }
        }
    })
    .await
    .expect("Session.Lock on restarted logind must engage session lock");

    // Cancel that lock via `host.lock-failed` so we return to `unlocked`, then verify `power.suspend`
    // engages `sleep_hold` + `engaging` and waits for `host.lock-ack` before calling `Suspend`!
    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("host.lock-failed").unwrap(),
        args: Vec::new(),
        payload: Some(json!({ "lock_id": lock_id, "reason": "reset for suspend check" })),
    })
    .await
    .unwrap();

    public
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("idle.caffeine").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "enabled": false })),
        })
        .await
        .unwrap();

    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("power.suspend").unwrap(),
        args: Vec::new(),
        payload: None,
    })
    .await
    .unwrap();
    assert_eq!(
        suspends_2.load(Ordering::SeqCst),
        0,
        "power.suspend must not call logind Suspend before host.lock-ack"
    );

    let engaging_suspend = public
        .subscribe(TopicName::try_new("session.lock").unwrap())
        .await
        .unwrap();
    assert_eq!(engaging_suspend.data["phase"], json!("engaging"));
    assert_eq!(engaging_suspend.data["sleep_hold"], json!(true));
    let suspend_lock_id = engaging_suspend.data["lock_id"].as_u64().unwrap();

    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("host.lock-ack").unwrap(),
        args: Vec::new(),
        payload: Some(json!({ "lock_id": suspend_lock_id, "ui_session_generation": 9 })),
    })
    .await
    .unwrap();
    assert_eq!(
        suspends_2.load(Ordering::SeqCst),
        1,
        "logind Suspend must execute once host.lock-ack completes"
    );

    host.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("quit").unwrap(),
        args: Vec::new(),
        payload: None,
    })
    .await
    .unwrap();
    timeout(Duration::from_secs(3), server_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

struct KdlFixture {
    dir: TempDir,
    paths: ShellPaths,
    manager: z_shell_plugins::registry::PluginManager,
    id: z_shell_protocol::PluginId,
    scope: serde_json::Value,
}

impl KdlFixture {
    fn new(permissions: &str) -> Self {
        use sha2::{Digest, Sha256};
        use std::fs;
        use z_shell_plugins::registry::PluginManager;
        use z_shell_protocol::PluginId;

        let dir = TempDir::new().unwrap();
        let paths = ShellPaths::from_roots(
            dir.path().join("config/z-shell"),
            dir.path().join("state"),
            dir.path().join("runtime"),
            dir.path().join("runtime/bus.sock"),
        );
        paths.ensure_dirs().unwrap();
        let bundle = dir.path().join("bundle");
        fs::create_dir_all(bundle.join("dist")).unwrap();
        let js = b"export default () => {};\n";
        fs::write(bundle.join("dist/service.mjs"), js).unwrap();
        fs::write(
            bundle.join("dist/manifest.build.json"),
            json!({
                "schema_version": 1,
                "shared_runtime_abi": "1.0",
                "files": { "dist/service.mjs": format!("sha256:{:x}", Sha256::digest(js)) }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            bundle.join("plugin.toml"),
            format!(
                r#"
id = "test/kdl"
name = "KDL fixture"
version = "0.1.0"
plugin_api = 2
[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"
[bus_permissions]
{permissions}
[[service]]
id = "worker"
bundle = "dist/service.mjs"
"#
            ),
        )
        .unwrap();
        let manager = PluginManager::new(paths.clone());
        let installed = manager.add_path(bundle).unwrap();
        let id = PluginId::try_new("test/kdl").unwrap();
        let scope = json!({
            "plugin_id": id,
            "content_digest": installed.content_digest,
            "target": "niri",
        });
        Self {
            dir,
            paths,
            manager,
            id,
            scope,
        }
    }
}

async fn kdl_invoke(
    client: &BusClient,
    name: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, ClientError> {
    client
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new(name).unwrap(),
            args: Vec::new(),
            payload: Some(payload),
        })
        .await
        .map(|result| result.data.unwrap_or(serde_json::Value::Null))
}

fn kdl_error(result: Result<serde_json::Value, ClientError>) -> z_shell_protocol::RpcError {
    match result.unwrap_err() {
        ClientError::Rpc(error) => error,
        other => panic!("expected Bus RPC error, got {other:?}"),
    }
}

#[tokio::test]
async fn display_power_provider_requires_host_and_live_digest_bound_approval() {
    let fixture = KdlFixture::new("");
    fixture.manager.approve(&fixture.id).unwrap();
    fixture.manager.enable(&fixture.id).unwrap();
    let app = DaemonApp::bootstrap(fixture.paths.clone()).unwrap();
    let shutdown = app.shutdown_handle();
    let task = tokio::spawn(app.run());
    let public = BusClient::connect(fixture.paths.socket_path())
        .await
        .unwrap();
    let host = BusClient::connect(fixture.paths.host_socket_path())
        .await
        .unwrap();
    for command in ["register", "unregister", "reply"] {
        let command = format!("host.display-power.{command}");
        assert_eq!(
            kdl_error(kdl_invoke(&public, &command, json!("malformed")).await).code,
            ErrorCode::PermissionDenied,
        );
    }
    let scope = json!({
        "plugin_id": fixture.id,
        "content_digest": fixture.scope["content_digest"],
    });
    assert_eq!(
        kdl_error(kdl_invoke(&host, "host.display-power.register", scope).await).code,
        ErrorCode::PermissionDenied,
    );
    shutdown.shutdown();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn display_power_provider_dispatches_all_outputs_and_tracks_lease_lifetime() {
    let fixture = KdlFixture::new("display_power = true");
    fixture.manager.approve(&fixture.id).unwrap();
    fixture.manager.enable(&fixture.id).unwrap();
    let app = DaemonApp::bootstrap_with_options(
        fixture.paths.clone(),
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled),
    )
    .unwrap();
    let shutdown = app.shutdown_handle();
    let task = tokio::spawn(app.run());
    let mut public = BusClient::connect(fixture.paths.socket_path())
        .await
        .unwrap();
    let mut host = BusClient::connect(fixture.paths.host_socket_path())
        .await
        .unwrap();
    let other = BusClient::connect(fixture.paths.host_socket_path())
        .await
        .unwrap();
    let scope = json!({
        "plugin_id": fixture.id,
        "content_digest": fixture.scope["content_digest"],
    });
    let register = "host.display-power.register";
    let unregister = "host.display-power.unregister";
    let reply = "host.display-power.reply";
    let set = "wayland.display_power.set";
    let off = json!({ "output_instance_id": "all", "mode": "off" });

    assert_eq!(
        public
            .subscribe(TopicName::try_new("session.idle").unwrap())
            .await
            .unwrap()
            .data["screen_off_backend"],
        "unavailable",
    );
    assert_eq!(
        kdl_error(kdl_invoke(&public, set, off.clone()).await).code,
        ErrorCode::Disabled
    );
    let mut stale = scope.clone();
    stale["content_digest"] = json!("stale");
    assert_eq!(
        kdl_error(kdl_invoke(&host, register, stale).await).code,
        ErrorCode::PermissionDenied
    );
    let lease = kdl_invoke(&host, register, scope.clone()).await.unwrap();
    assert_idle_backend(&mut public, "plugin").await;
    assert_eq!(
        kdl_invoke(&public, "idle.status", json!(null))
            .await
            .unwrap()["screen_off_backend"],
        "plugin"
    );
    assert_eq!(
        kdl_error(kdl_invoke(&other, register, scope.clone()).await).code,
        ErrorCode::AlreadyExists
    );
    assert_eq!(
        kdl_error(kdl_invoke(&other, unregister, lease.clone()).await).code,
        ErrorCode::PermissionDenied
    );
    let per_output = json!({ "output_instance_id": 42, "mode": "off" });
    assert_eq!(
        kdl_error(kdl_invoke(&public, set, per_output).await).code,
        ErrorCode::Disabled
    );

    let registry = fixture.paths.plugins_registry_file();
    let intact_registry = std::fs::read(&registry).unwrap();
    std::fs::write(&registry, b"{").unwrap();
    assert_eq!(
        kdl_error(kdl_invoke(&other, register, scope.clone()).await).code,
        ErrorCode::Internal,
    );
    assert_eq!(
        kdl_error(kdl_invoke(&public, set, off.clone()).await).code,
        ErrorCode::Internal,
    );
    assert_idle_backend(&mut public, "unavailable").await;
    std::fs::write(&registry, intact_registry).unwrap();
    assert_idle_backend(&mut public, "plugin").await;

    for ok in [true, false] {
        let (result, ()) = tokio::join!(kdl_invoke(&public, set, off.clone()), async {
            let mut dispatch = next_power_dispatch(&mut host).await;
            assert_eq!(dispatch["lease_id"], lease["lease_id"]);
            assert_eq!(dispatch["mode"], "off");
            dispatch.as_object_mut().unwrap().remove("mode");
            dispatch["ok"] = json!(ok);
            if !ok {
                dispatch["error"] = json!("compositor rejected power change");
            }
            assert_eq!(
                kdl_error(kdl_invoke(&other, reply, dispatch.clone()).await).code,
                ErrorCode::PermissionDenied
            );
            kdl_invoke(&host, reply, dispatch).await.unwrap();
        });
        if ok {
            result.unwrap();
        } else {
            let error = kdl_error(result);
            assert_eq!(error.code, ErrorCode::Internal);
            assert_eq!(error.message, "compositor rejected power change");
        }
    }

    let (result, event) = tokio::join!(
        timeout(
            Duration::from_secs(8),
            kdl_invoke(&public, set, off.clone())
        ),
        next_power_dispatch(&mut host),
    );
    assert_eq!(kdl_error(result.unwrap()).code, ErrorCode::Timeout);
    let late_reply = json!({
        "lease_id": lease["lease_id"], "request_id": event["request_id"], "ok": true,
    });
    assert_eq!(
        kdl_error(kdl_invoke(&host, reply, late_reply).await).code,
        ErrorCode::NotFound
    );

    let (result, ()) = tokio::join!(kdl_invoke(&public, set, off.clone()), async {
        assert_eq!(
            next_power_dispatch(&mut host).await["lease_id"],
            lease["lease_id"]
        );
        kdl_invoke(&host, unregister, lease.clone()).await.unwrap();
    });
    assert_eq!(kdl_error(result).code, ErrorCode::Disabled);
    assert_idle_backend(&mut public, "unavailable").await;
    let renewed = kdl_invoke(&host, register, scope.clone()).await.unwrap();
    assert!(renewed["lease_id"].as_u64().unwrap() > lease["lease_id"].as_u64().unwrap());
    assert_idle_backend(&mut public, "plugin").await;
    let (result, ()) = tokio::join!(kdl_invoke(&public, set, off.clone()), async {
        assert_eq!(
            next_power_dispatch(&mut host).await["lease_id"],
            renewed["lease_id"]
        );
        drop(host);
    });
    assert_eq!(kdl_error(result).code, ErrorCode::Disabled);
    assert_idle_backend(&mut public, "unavailable").await;

    let old_lease = kdl_invoke(&other, register, scope.clone()).await.unwrap();
    assert_idle_backend(&mut public, "plugin").await;
    fixture.manager.disable(&fixture.id).unwrap();
    fixture.manager.enable(&fixture.id).unwrap();
    let revoked_lease = kdl_invoke(&other, register, scope).await.unwrap();
    assert_ne!(revoked_lease, old_lease);
    assert_eq!(
        kdl_error(kdl_invoke(&other, unregister, old_lease).await).code,
        ErrorCode::NotFound,
    );
    assert_eq!(
        kdl_invoke(&public, "idle.status", json!(null))
            .await
            .unwrap()["screen_off_backend"],
        "plugin"
    );
    fixture.manager.revoke(&fixture.id).unwrap();
    assert_idle_backend(&mut public, "unavailable").await;
    assert_eq!(
        kdl_error(kdl_invoke(&public, set, off).await).code,
        ErrorCode::Disabled
    );
    assert_eq!(
        kdl_error(kdl_invoke(&other, unregister, revoked_lease).await).code,
        ErrorCode::NotFound
    );
    shutdown.shutdown();
    task.await.unwrap().unwrap();
}

async fn next_power_dispatch(host: &mut BusClient) -> serde_json::Value {
    let message = timeout(Duration::from_secs(2), host.next_notification())
        .await
        .unwrap();
    let Some(ServerMessage::Notification { method, params }) = message else {
        panic!("expected a display power request");
    };
    assert_eq!(method, "host.display-power.dispatch");
    params
}

async fn assert_idle_backend(client: &mut BusClient, expected: &str) {
    timeout(Duration::from_secs(2), async {
        loop {
            let Some(ServerMessage::Notification { method, params }) =
                client.next_notification().await
            else {
                panic!("expected a live session.idle update");
            };
            assert_eq!(method, methods::TOPIC_UPDATE);
            let update: TopicUpdate = serde_json::from_value(params).unwrap();
            assert_eq!(update.topic.as_str(), "session.idle");
            if update.data["screen_off_backend"] == expected {
                assert!(!update.source_baseline);
                break;
            }
        }
    })
    .await
    .expect("screen off backend did not update");
}

#[tokio::test]
async fn kdl_requires_host_and_live_digest_bound_approval() {
    let fixture = KdlFixture::new(r#"kdl_read = ["niri"]"#);
    let root = fixture.dir.path().join("config/niri/config.kdl");
    let expected_root_path = fixture
        .dir
        .path()
        .canonicalize()
        .unwrap()
        .join("config/niri/config.kdl");
    let app = DaemonApp::bootstrap_with_options(
        fixture.paths.clone(),
        DaemonOptions::new().with_kdl_target("niri", root, "/bin/true"),
    )
    .unwrap();
    let task = tokio::spawn(app.run());
    let public = BusClient::connect(fixture.paths.socket_path())
        .await
        .unwrap();
    let host = BusClient::connect(fixture.paths.host_socket_path())
        .await
        .unwrap();

    for command in [
        "kdl.read",
        "kdl.dropin.stage",
        "kdl.dropin.commit",
        "kdl.dropin.rollback",
    ] {
        assert_eq!(
            kdl_error(kdl_invoke(&public, command, json!("malformed")).await).code,
            ErrorCode::PermissionDenied,
            "{command} must deny the public role before parsing"
        );
    }
    let read = || kdl_invoke(&host, "kdl.read", fixture.scope.clone());
    assert_eq!(kdl_error(read().await).code, ErrorCode::PermissionDenied);
    fixture.manager.approve(&fixture.id).unwrap();
    assert_eq!(kdl_error(read().await).code, ErrorCode::PermissionDenied);
    fixture.manager.enable(&fixture.id).unwrap();
    let initial_read = read().await.unwrap();
    assert_eq!(initial_read["exists"], false);
    assert_eq!(
        initial_read["root_path"],
        expected_root_path.to_string_lossy().as_ref()
    );
    for (field, value) in [
        ("content_digest", json!("stale")),
        ("plugin_id", json!("test/other")),
        ("target", json!("other")),
    ] {
        let mut scope = fixture.scope.clone();
        scope[field] = value;
        assert_eq!(
            kdl_error(kdl_invoke(&host, "kdl.read", scope).await).code,
            ErrorCode::PermissionDenied,
            "{field} must be covered by the live approval"
        );
    }
    for command in [
        "kdl.dropin.stage",
        "kdl.dropin.commit",
        "kdl.dropin.rollback",
    ] {
        assert_eq!(
            kdl_error(kdl_invoke(&host, command, fixture.scope.clone()).await).code,
            ErrorCode::PermissionDenied,
            "read approval must not grant {command}"
        );
    }
    fixture.manager.revoke(&fixture.id).unwrap();
    assert_eq!(kdl_error(read().await).code, ErrorCode::PermissionDenied);
    kdl_invoke(&host, "quit", json!(null)).await.unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn kdl_reads_ordered_user_graph_and_publishes_only_invalidations() {
    use std::fs;
    use std::os::unix::fs::symlink;

    let fixture = KdlFixture::new(r#"kdl_read = ["niri"]"#);
    fixture.manager.approve(&fixture.id).unwrap();
    fixture.manager.enable(&fixture.id).unwrap();
    let config = fixture.dir.path().join("niri");
    let root = config.join("custom.kdl");
    fs::create_dir_all(config.join("sub")).unwrap();
    fs::create_dir(config.join("z-shell")).unwrap();
    fs::write(
        &root,
        r#"
(t)first (units)9_007_199_254_740_993 original="keep" /- ignored=true /- "discard" enabled=true nothing=null
/- ignored "node"
block /- { ignored; }
include "sub/left.kdl"
include "sub/right.kdl"
include optional=true "sub/missing.kdl"
include optional=true "z-shell.kdl"
last
"#,
    )
    .unwrap();
    fs::write(config.join("sub/left.kdl"), "left\ninclude \"leaf.kdl\"\n").unwrap();
    fs::write(
        config.join("sub/right.kdl"),
        "right #true\ninclude \"leaf.kdl\"\n",
    )
    .unwrap();
    let leaf = config.join("sub/leaf.kdl");
    fs::write(&leaf, "leaf 0.00000000000000000001\n").unwrap();
    fs::write(
        config.join("z-shell.kdl"),
        "include optional=true \"z-shell/theme.kdl\"\n",
    )
    .unwrap();
    fs::write(config.join("z-shell/theme.kdl"), "generated\n").unwrap();
    let app = DaemonApp::bootstrap_with_options(
        fixture.paths.clone(),
        DaemonOptions::new().with_kdl_target("niri", &root, "/bin/true"),
    )
    .unwrap();
    let shutdown = app.shutdown_handle();
    let task = tokio::spawn(app.run());
    let mut public = BusClient::connect(fixture.paths.socket_path())
        .await
        .unwrap();
    let host = BusClient::connect(fixture.paths.host_socket_path())
        .await
        .unwrap();
    let read = || kdl_invoke(&host, "kdl.read", fixture.scope.clone());

    let baseline = read().await.unwrap();
    assert_eq!(baseline["root"], "custom.kdl");
    assert_eq!(baseline["exists"], true);
    assert_eq!(baseline["valid"], true, "{baseline}");
    let snapshot = public
        .subscribe(TopicName::try_new("kdl.niri.changed").unwrap())
        .await
        .unwrap();
    assert_eq!(
        snapshot.data,
        json!({"revision": baseline["revision"], "valid": true})
    );
    let nodes = baseline["user_nodes"].as_array().unwrap();
    assert_eq!(
        nodes
            .iter()
            .map(|n| n["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["first", "block", "left", "leaf", "right", "leaf", "last"]
    );
    assert_eq!(nodes[0]["ty"], "t");
    assert_eq!(nodes[0]["source_path"], "custom.kdl");
    assert_eq!(
        nodes[0]["entries"],
        json!([
            {"name": null, "ty": "units", "value": {"kind": "number", "raw": "9_007_199_254_740_993"}},
            {"name": "original", "ty": null, "value": "keep"},
            {"name": "enabled", "ty": null, "value": true},
            {"name": "nothing", "ty": null, "value": null}
        ])
    );
    assert_eq!(nodes[1]["children"], json!(null));
    assert_eq!(nodes[3]["source_path"], "sub/leaf.kdl");
    assert_eq!(
        nodes[3]["entries"][0]["value"]["raw"],
        "0.00000000000000000001"
    );
    assert_eq!(nodes[4]["entries"][0]["value"], true);
    assert_eq!(
        baseline["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| (&d["path"], &d["dialect"], &d["managed"]))
            .collect::<Vec<_>>(),
        [
            (&json!("custom.kdl"), &json!("v1"), &json!(false)),
            (&json!("sub/left.kdl"), &json!("v1"), &json!(false)),
            (&json!("sub/leaf.kdl"), &json!("v1"), &json!(false)),
            (&json!("sub/right.kdl"), &json!("v2"), &json!(false)),
            (&json!("z-shell.kdl"), &json!("v1"), &json!(true)),
            (&json!("z-shell/theme.kdl"), &json!("v1"), &json!(true))
        ]
    );
    assert_eq!(
        baseline["includes"][4],
        json!({
            "from": "custom.kdl", "target": "sub/missing.kdl", "optional": true, "status": "optional_missing", "managed": false
        })
    );
    assert_eq!(baseline["includes"][5]["managed"], true);
    assert_eq!(baseline["includes"][6]["managed"], true);

    // Atomic editor saves in an included subdirectory must invalidate without exposing file data.
    let temp = config.join("sub/.editor-temp");
    fs::write(&temp, "replaced\n").unwrap();
    fs::rename(&temp, &leaf).unwrap();
    let update = timeout(Duration::from_secs(2), public.next_notification())
        .await
        .unwrap()
        .unwrap();
    let ServerMessage::Notification { method, params, .. } = update else {
        panic!("expected topic update");
    };
    assert_eq!(method, methods::TOPIC_UPDATE);
    let update: TopicUpdate = serde_json::from_value(params).unwrap();
    assert!(!update.source_baseline);
    let fresh = read().await.unwrap();
    assert_eq!(fresh["user_nodes"][3]["name"], "replaced");
    assert_eq!(fresh["user_nodes"][5]["name"], "replaced");
    assert!(fresh["revision"].as_u64() > baseline["revision"].as_u64());
    assert!(fresh["user_revision"].as_u64() > baseline["user_revision"].as_u64());
    assert_eq!(
        update.data,
        json!({"revision": fresh["revision"], "valid": true})
    );

    fs::write(config.join("sub/missing.kdl"), "now_present\n").unwrap();
    let update = timeout(Duration::from_secs(2), public.next_notification())
        .await
        .unwrap()
        .unwrap();
    let ServerMessage::Notification { params, .. } = update else {
        panic!("expected topic update for previously missing optional include");
    };
    let update: TopicUpdate = serde_json::from_value(params).unwrap();
    let fresh = read().await.unwrap();
    assert_eq!(
        update.data,
        json!({"revision": fresh["revision"], "valid": true})
    );
    assert_eq!(fresh["includes"][4]["status"], "loaded");
    assert_eq!(fresh["user_nodes"][6]["name"], "now_present");

    fs::write(
        config.join("sub/.z-shell-validation-artifact"),
        "not configuration",
    )
    .unwrap();
    assert!(
        timeout(Duration::from_millis(300), public.next_notification())
            .await
            .is_err()
    );
    fs::write(
        config.join("z-shell/theme.kdl"),
        "// Managed-only update\nreplacement\n",
    )
    .unwrap();
    let managed_update = read().await.unwrap();
    assert!(managed_update["revision"].as_u64() > fresh["revision"].as_u64());
    assert_eq!(managed_update["user_revision"], fresh["user_revision"]);

    fs::write(&leaf, "broken {\n").unwrap();
    let invalid = read().await.unwrap();
    assert_eq!(invalid["valid"], false);
    assert!(invalid["error"].as_str().is_some());
    symlink(
        fixture.dir.path().join("missing-outside"),
        config.join("escape.kdl"),
    )
    .unwrap();
    fs::create_dir(config.join("folder.kdl")).unwrap();
    for (source, reason) in [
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
        fs::write(&root, source).unwrap();
        fs::write(&leaf, "include \"left.kdl\"\n").unwrap();
        let error = kdl_error(read().await);
        assert_eq!(error.code, ErrorCode::InvalidParams, "{source}: {error}");
        assert_eq!(error.data.unwrap()["reason"], reason, "{source}");
    }
    fs::write(&leaf, "leaf #true\n").unwrap();
    symlink(&leaf, config.join("inside.kdl")).unwrap();
    symlink(
        config.join("sub/not-present.kdl"),
        config.join("missing-alias.kdl"),
    )
    .unwrap();
    fs::write(
        &root,
        "include optional=#true \"inside.kdl\"\ninclude optional=#true \"missing-alias.kdl\"\n",
    )
    .unwrap();
    let aliases = read().await.unwrap();
    assert_eq!(aliases["documents"][0]["dialect"], "v2");
    assert_eq!(aliases["user_nodes"][0]["name"], "leaf");
    assert_eq!(aliases["includes"][1]["status"], "optional_missing");

    fs::write(
        &root,
        format!("{}end;\n{}\n", "outer { ".repeat(49), "}; ".repeat(49)),
    )
    .unwrap();
    let nested = read().await.unwrap();
    assert_eq!(
        nested["valid"], false,
        "excessive parser nesting must fail closed"
    );
    assert!(nested["error"].as_str().unwrap().contains("nesting"));

    let assert_limit = |result| {
        let error = kdl_error(result);
        assert_eq!(error.code, ErrorCode::InvalidParams);
        assert_eq!(error.data.unwrap()["reason"], "include_limit");
    };
    fs::write(&root, "include \"0.kdl\"\n").unwrap();
    for i in 0..16 {
        fs::write(
            config.join(format!("{i}.kdl")),
            format!("include \"{}.kdl\"\n", i + 1),
        )
        .unwrap();
    }
    fs::write(config.join("16.kdl"), "leaf\n").unwrap();
    assert_limit(read().await);
    let mut includes = String::new();
    for i in 0..64 {
        use std::fmt::Write;
        writeln!(includes, "include \"{i}.kdl\"").unwrap();
        fs::write(config.join(format!("{i}.kdl")), "leaf\n").unwrap();
    }
    fs::write(&root, includes).unwrap();
    assert_limit(read().await);
    fs::write(&root, "x".repeat(256 * 1024 + 1)).unwrap();
    assert_limit(read().await);
    let comment = format!("//{}\n", "x".repeat(220 * 1024));
    for i in 0..5 {
        fs::write(config.join(format!("{i}.kdl")), &comment).unwrap();
    }
    fs::write(&root, "include \"0.kdl\"\ninclude \"1.kdl\"\ninclude \"2.kdl\"\ninclude \"3.kdl\"\ninclude \"4.kdl\"\n").unwrap();
    assert_limit(read().await);
    fs::remove_file(&root).unwrap();
    let absent = read().await.unwrap();
    assert_eq!(absent["exists"], false);
    assert_eq!(absent["valid"], true);
    for field in ["documents", "includes", "user_nodes"] {
        assert_eq!(absent[field], json!([]));
    }
    drop((host, public));
    shutdown.shutdown();
    task.await.unwrap().unwrap();
}

fn kdl_payload(scope: &serde_json::Value, fields: serde_json::Value) -> serde_json::Value {
    let mut payload = scope.as_object().unwrap().clone();
    payload.extend(fields.as_object().unwrap().clone());
    payload.into()
}

#[tokio::test]
async fn kdl_validates_standalone_and_rolls_back_only_unchanged_owned_dropins() {
    use std::fs;
    use std::os::unix::fs::symlink;

    let fixture = KdlFixture::new("kdl_read = [\"niri\"]\nkdl_manage = [\"niri\"]");
    fixture.manager.approve(&fixture.id).unwrap();
    fixture.manager.enable(&fixture.id).unwrap();
    let config = fixture.dir.path().join("niri");
    let root = config.join("config.kdl");
    let managed = config.join("z-shell");
    let theme = managed.join("theme.kdl");
    let validator = fixture.dir.path().join("validator");
    let log = fixture.dir.path().join("validator-path");
    fs::create_dir_all(&managed).unwrap();
    let original_root = "user_config\ninclude optional=true \"z-shell.kdl\"\n";
    fs::write(&root, original_root).unwrap();
    fs::write(
        &validator,
        r#"#!/bin/sh
set -eu
[ "$#" = 3 ] && [ "$1" = validate ] && [ "$2" = -c ]
case "$3" in *.kdl) ;; *) exit 80 ;; esac
[ "$(stat -c %a "$3")" = 600 ]
printf '%s' "$3" > "${0%/*}/validator-path"
! grep -q user_config "$3" || exit 81
if grep -q reject "$3"; then
    head -c 20000 /dev/zero | tr '\000' X >&2
    exit 42
fi
if grep -q stall "$3"; then
    sleep 30
fi
"#,
    )
    .unwrap();
    fs::set_permissions(&validator, fs::Permissions::from_mode(0o700)).unwrap();

    let app = DaemonApp::bootstrap_with_options(
        fixture.paths.clone(),
        DaemonOptions::new().with_kdl_target("niri", &root, &validator),
    )
    .unwrap();
    let shutdown = app.shutdown_handle();
    let task = tokio::spawn(app.run());
    let host = BusClient::connect(fixture.paths.host_socket_path())
        .await
        .unwrap();
    let second = BusClient::connect(fixture.paths.host_socket_path())
        .await
        .unwrap();
    let invoke = |command, fields| kdl_invoke(&host, command, kdl_payload(&fixture.scope, fields));
    let stage = |fragment, content| {
        invoke(
            "kdl.dropin.stage",
            json!({"fragment": fragment, "content": content}),
        )
    };
    let commit = |id| invoke("kdl.dropin.commit", json!({"stage_id": id}));
    let rollback = |id| invoke("kdl.dropin.rollback", json!({"commit_id": id}));
    let reason = |result| kdl_error(result).data.unwrap()["reason"].clone();

    assert_eq!(
        kdl_error(invoke("kdl.dropin.stage", json!({"fragment": "theme"})).await).code,
        ErrorCode::InvalidParams,
        "a deletion requires explicit null content"
    );

    for (fragment, content, expected) in [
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
        assert_eq!(reason(stage(fragment, Some(content)).await), expected);
    }
    assert!(
        !log.exists(),
        "structurally invalid input must not invoke the validator"
    );
    let current = invoke("kdl.read", json!({})).await.unwrap();
    assert_eq!(
        reason(
            invoke(
                "kdl.dropin.stage",
                json!({"fragment": "theme", "content": "ok\n", "expected_revision": 0})
            )
            .await
        ),
        "revision_conflict"
    );

    let previous = "// Managed by z-shell\nprevious\n";
    fs::write(&theme, previous).unwrap();
    let rejected = kdl_error(stage("theme", Some("reject\n")).await);
    assert_eq!(rejected.code, ErrorCode::InvalidParams);
    let details = rejected.data.unwrap();
    assert_eq!(details["reason"], "validation_failed");
    assert_eq!(details["status"], 42);
    let diagnostics = details["diagnostics"].as_str().unwrap();
    assert!(!diagnostics.is_empty() && diagnostics.len() <= 16 * 1024);
    let staged_path = || fs::read_to_string(&log).unwrap();
    assert!(!std::path::Path::new(&staged_path()).exists());
    assert_eq!(fs::read_to_string(&theme).unwrap(), previous);
    assert_eq!(
        kdl_error(stage("theme", Some("stall\n")).await).code,
        ErrorCode::Timeout
    );
    assert!(!std::path::Path::new(&staged_path()).exists());
    assert_eq!(fs::read_to_string(&theme).unwrap(), previous);

    let new = "// Managed by z-shell\nreplacement\n";
    let staged = invoke(
        "kdl.dropin.stage",
        json!({
            "fragment": "theme", "content": new, "expected_revision": current["revision"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(staged["changed"], true);
    assert!(!std::path::Path::new(&staged_path()).exists());
    assert_eq!(fs::read_to_string(&theme).unwrap(), previous);
    let token = &staged["stage_id"];
    assert_eq!(
        kdl_error(
            kdl_invoke(
                &second,
                "kdl.dropin.commit",
                kdl_payload(&fixture.scope, json!({"stage_id": token}))
            )
            .await
        )
        .code,
        ErrorCode::PermissionDenied
    );
    fixture.manager.disable(&fixture.id).unwrap();
    assert_eq!(
        kdl_error(commit(token).await).code,
        ErrorCode::PermissionDenied
    );
    fixture.manager.enable(&fixture.id).unwrap();
    fs::write(&theme, "// Managed by z-shell\nexternal edit\n").unwrap();
    assert_eq!(reason(commit(token).await), "disk_conflict");
    fs::write(&theme, previous).unwrap();
    let lock = fs::File::create(managed.join(".lock")).unwrap();
    rustix::fs::flock(&lock, rustix::fs::FlockOperation::LockExclusive).unwrap();
    assert_eq!(
        kdl_error(commit(token).await).code,
        ErrorCode::ResourceExhausted
    );
    assert_eq!(fs::read_to_string(&theme).unwrap(), previous);
    drop(lock);

    let committed = commit(token).await.unwrap();
    assert_eq!(committed["fragment"], "theme");
    assert_eq!(committed["changed"], true);
    assert_eq!(fs::read_to_string(&theme).unwrap(), new);
    assert_eq!(
        fs::metadata(&theme).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(kdl_error(commit(token).await).code, ErrorCode::NotFound);
    let receipt = &committed["commit_id"];
    fs::write(&theme, "user edit after commit\n").unwrap();
    assert_eq!(reason(rollback(receipt).await), "disk_conflict");
    assert_eq!(
        fs::read_to_string(&theme).unwrap(),
        "user edit after commit\n"
    );
    fs::write(&theme, new).unwrap();
    assert_eq!(
        rollback(receipt).await.unwrap(),
        json!({"fragment": "theme", "restored": "previous"})
    );
    assert_eq!(fs::read_to_string(&theme).unwrap(), previous);

    let first = stage(
        "entrypoint",
        Some("include optional=true \"z-shell/theme.kdl\"\n"),
    )
    .await
    .unwrap();
    let receipt = commit(&first["stage_id"]).await.unwrap();
    let entrypoint = config.join("z-shell.kdl");
    assert!(
        fs::read_to_string(&entrypoint)
            .unwrap()
            .contains("z-shell/theme.kdl")
    );
    assert_eq!(
        rollback(&receipt["commit_id"]).await.unwrap()["restored"],
        "absent"
    );
    assert!(!entrypoint.exists());

    let remove = stage("theme", None).await.unwrap();
    assert_eq!(remove["changed"], true);
    let removed = commit(&remove["stage_id"]).await.unwrap();
    assert!(!theme.exists());
    assert_eq!(
        rollback(&removed["commit_id"]).await.unwrap()["restored"],
        "previous"
    );
    assert_eq!(fs::read_to_string(&theme).unwrap(), previous);

    let replace = stage("theme", Some(new)).await.unwrap();
    let old_receipt = commit(&replace["stage_id"]).await.unwrap();
    let noop = stage("theme", Some(new)).await.unwrap();
    assert_eq!(noop["changed"], false);
    let latest = commit(&noop["stage_id"]).await.unwrap();
    assert_eq!(latest["changed"], false);
    assert_eq!(
        kdl_error(rollback(&old_receipt["commit_id"]).await).code,
        ErrorCode::NotFound
    );

    let rules = managed.join("rules.kdl");
    fs::write(&rules, "handwritten\n").unwrap();
    let staged = stage("rules", Some("candidate\n")).await.unwrap();
    assert_eq!(
        reason(commit(&staged["stage_id"]).await),
        "unowned_target_conflict"
    );
    assert_eq!(fs::read_to_string(&rules).unwrap(), "handwritten\n");
    symlink(&root, managed.join("input.kdl")).unwrap();
    assert_eq!(
        reason(stage("input", Some("candidate\n")).await),
        "path_escape"
    );
    let pending = stage("outputs", Some("candidate\n")).await.unwrap();
    let moved = config.join("old-managed");
    fs::rename(&managed, &moved).unwrap();
    symlink(fixture.dir.path(), &managed).unwrap();
    assert_eq!(reason(commit(&pending["stage_id"]).await), "path_escape");
    assert!(!fixture.dir.path().join("outputs.kdl").exists());
    fs::remove_file(&managed).unwrap();
    fs::rename(moved, &managed).unwrap();
    fixture.manager.revoke(&fixture.id).unwrap();
    assert_eq!(
        kdl_error(rollback(&latest["commit_id"]).await).code,
        ErrorCode::PermissionDenied
    );
    assert_eq!(fs::read_to_string(&root).unwrap(), original_root);
    assert!(!fs::read_dir(&managed).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".z-shell-")
    }));
    drop((host, second));
    shutdown.shutdown();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn persists_histories_theme_dnd_empty_idle_and_boot_scoped_keep_awake() {
    let dir = TempDir::new().unwrap();
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    paths.ensure_dirs().unwrap();

    // Seed settings.toml with custom light expressive #00897B theme and explicit empty idle.rules.
    std::fs::write(
        paths.settings_file(),
        r##"
[theme]
mode = "light"
variant = "expressive"
seed_color = "#00897B"

[idle]
rules = []
"##,
    )
    .unwrap();

    let clip_key: std::sync::Arc<dyn z_shell_config::encrypted::KeyProvider> =
        std::sync::Arc::new(z_shell_config::encrypted::MockKeyProvider::new([0x51; 32]));
    let notif_key: std::sync::Arc<dyn z_shell_config::encrypted::KeyProvider> =
        std::sync::Arc::new(z_shell_config::encrypted::MockKeyProvider::new([0x52; 32]));

    let make_options = |boot_id: &str| {
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled)
            .with_clipboard_key_provider(clip_key.clone())
            .with_notification_key_provider(notif_key.clone())
            .with_boot_id(Some(boot_id.to_owned()))
    };

    // --- Boot 1 (same OS boot: "boot-1") ---
    let app1 = DaemonApp::bootstrap_with_options(paths.clone(), make_options("boot-1")).unwrap();
    let task1 = tokio::spawn(app1.run());

    let mut pub1 = BusClient::connect(paths.socket_path()).await.unwrap();
    let host1 = BusClient::connect(paths.host_socket_path()).await.unwrap();

    // 1. Theme baseline at startup immediately reflects settings.toml [theme] without wallpaper!
    let theme_snap1 = pub1
        .subscribe(TopicName::try_new("theme").unwrap())
        .await
        .unwrap();
    assert_eq!(theme_snap1.data["dark"], json!(false));
    assert_eq!(theme_snap1.data["variant"], json!("expressive"));
    assert_eq!(
        theme_snap1.data["source"],
        json!({ "kind": "seed", "value": "#00897B" })
    );

    // 2. Explicit `idle.rules = []` stays empty rather than resurrecting the 3 presets.
    let idle_snap1 = pub1
        .subscribe(TopicName::try_new("session.idle").unwrap())
        .await
        .unwrap();
    assert_eq!(idle_snap1.data["rules"], json!([]));

    // 3. Enable Keep awake with 2h (7200s) preset on boot-1, plus set DND = true.
    let caff_res = pub1
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("idle.caffeine").unwrap(),
            args: Vec::new(),
            payload: Some(json!({ "enabled": true, "duration_seconds": 7200 })),
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(caff_res["caffeine"], json!(true));
    assert_eq!(caff_res["caffeine_duration_seconds"], json!(7200));
    let expires_at_ms = caff_res["caffeine_expires_at_ms"].as_u64().unwrap();

    pub1.invoke_command(CommandInvokeParams {
        name: CommandName::try_new("notifications.set-dnd").unwrap(),
        args: Vec::new(),
        payload: Some(json!({ "dnd": true })),
    })
    .await
    .unwrap();

    // Wait for clipboard encrypted store initialization, then verify mode == "encrypted".
    let clip_topic = TopicName::try_new("clipboard").unwrap();
    let mut clip_data = pub1.subscribe(clip_topic.clone()).await.unwrap().data;
    if clip_data["persistence"]["mode"] != "encrypted" {
        clip_data = timeout(Duration::from_secs(2), async {
            loop {
                if let Some(ServerMessage::Notification { method, params }) =
                    pub1.next_notification().await
                    && method == methods::TOPIC_UPDATE
                {
                    let update: TopicUpdate = serde_json::from_value(params).unwrap();
                    if update.topic == clip_topic
                        && update.data["persistence"]["mode"] == "encrypted"
                    {
                        break update.data;
                    }
                }
            }
        })
        .await
        .expect("clipboard must initialize encrypted store");
    }
    assert_eq!(clip_data["persistence"]["mode"], json!("encrypted"));

    host1
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), task1)
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    // --- Restart within same OS boot ("boot-1", simulating ./install.sh restart) ---
    let app2 = DaemonApp::bootstrap_with_options(paths.clone(), make_options("boot-1")).unwrap();
    let task2 = tokio::spawn(app2.run());

    let pub2 = BusClient::connect(paths.socket_path()).await.unwrap();
    let host2 = BusClient::connect(paths.host_socket_path()).await.unwrap();

    let idle_snap2 = pub2
        .subscribe(TopicName::try_new("session.idle").unwrap())
        .await
        .unwrap();
    assert_eq!(idle_snap2.data["rules"], json!([]));
    assert_eq!(idle_snap2.data["caffeine"], json!(true));
    assert_eq!(idle_snap2.data["caffeine_duration_seconds"], json!(7200));
    assert_eq!(
        idle_snap2.data["caffeine_expires_at_ms"],
        json!(expires_at_ms)
    );

    let notif_snap2 = pub2
        .subscribe(TopicName::try_new("desktop.notifications").unwrap())
        .await
        .unwrap();
    assert_eq!(notif_snap2.data["dnd"], json!(true));

    // Patch settings to restore default idle presets (`rules: null`) and disable clipboard persistence.
    host2
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("settings.patch").unwrap(),
            args: Vec::new(),
            payload: Some(json!({
                "idle": { "rules": null },
                "clipboard": { "persist_history": false, "max_entries": 50 }
            })),
        })
        .await
        .unwrap();
    let idle_restored = pub2
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("idle.status").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap()
        .data
        .unwrap();
    assert_eq!(idle_restored["rules"].as_array().unwrap().len(), 3);

    host2
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), task2)
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    // --- Full OS reboot ("boot-2"): timed Keep awake resets to Off while retaining 7200s preset! ---
    let app3 = DaemonApp::bootstrap_with_options(paths.clone(), make_options("boot-2")).unwrap();
    let task3 = tokio::spawn(app3.run());
    let pub3 = BusClient::connect(paths.socket_path()).await.unwrap();
    let host3 = BusClient::connect(paths.host_socket_path()).await.unwrap();

    let idle_snap3 = pub3
        .subscribe(TopicName::try_new("session.idle").unwrap())
        .await
        .unwrap();
    assert_eq!(idle_snap3.data["caffeine"], json!(false));
    assert_eq!(idle_snap3.data["caffeine_duration_seconds"], json!(7200));
    assert_eq!(idle_snap3.data["caffeine_expires_at_ms"], json!(null));

    let state_snap3 = pub3
        .subscribe(TopicName::try_new("state").unwrap())
        .await
        .unwrap();
    assert_eq!(state_snap3.data["keep_awake_lease"], json!(null));
    assert_eq!(
        state_snap3.data["keep_awake_preset"],
        json!({ "mode": "timed", "seconds": 7200 })
    );

    host3
        .invoke_command(CommandInvokeParams {
            name: CommandName::try_new("quit").unwrap(),
            args: Vec::new(),
            payload: None,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(3), task3)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
