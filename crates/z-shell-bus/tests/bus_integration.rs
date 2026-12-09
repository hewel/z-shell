//! Concurrency, ordering, backpressure, trust-boundary, and lifecycle tests for z-shell-bus.

use serde_json::json;
use std::path::PathBuf;
use tempfile::TempDir;
use tokio::task::JoinHandle;
use tokio::time::{Duration, timeout};
use z_shell_bus::{
    BusClient, BusError, BusHub, BusLimits, BusServer, ClientError, ShutdownHandle, UpdateKind,
};
use z_shell_protocol::{
    BusHelloParams, ClientRole, CommandDispatchNotification, CommandInvokeParams,
    CommandInvokeResult, CommandName, CommandRegisterParams, CommandReplyParams, ErrorCode,
    InhibitorAcquireParams, InhibitorEntry, InhibitorScope, PROTOCOL_VERSION, PluginId,
    ServerMessage, TopicName, TopicPublishParams, TopicRegisterParams, TopicRemovedNotification,
    TopicResetNotification, TopicUpdate, methods,
};

struct Bus {
    _dir: TempDir,
    pub_sock: PathBuf,
    host_sock: PathBuf,
    lock: PathBuf,
    media: PathBuf,
    hub: BusHub,
    shutdown: ShutdownHandle,
    task: JoinHandle<Result<(), BusError>>,
}

fn start_bus(limits: Option<BusLimits>) -> Bus {
    let dir = TempDir::new().unwrap();
    let (pub_sock, host_sock, lock, media) = (
        dir.path().join("bus.sock"),
        dir.path().join("host.sock"),
        dir.path().join("daemon.lock"),
        dir.path().join("media"),
    );
    let hub = limits
        .map(|l| BusHub::with_limits("0.1.0-test", media.clone(), l))
        .unwrap_or_else(|| BusHub::new("0.1.0-test", media.clone()));
    let server = BusServer::bind(
        pub_sock.clone(),
        host_sock.clone(),
        lock.clone(),
        hub.clone(),
    )
    .unwrap();
    let shutdown = server.shutdown_handle();
    let task = tokio::spawn(async move { server.serve().await });
    Bus {
        _dir: dir,
        pub_sock,
        host_sock,
        lock,
        media,
        hub,
        shutdown,
        task,
    }
}

async fn next_notif(client: &mut BusClient) -> (String, serde_json::Value) {
    let Some(ServerMessage::Notification { method, params, .. }) =
        timeout(Duration::from_secs(2), client.next_notification())
            .await
            .unwrap()
    else {
        panic!("expected server notification");
    };
    (method, params)
}

fn rpc_code<T: std::fmt::Debug>(res: Result<T, ClientError>) -> ErrorCode {
    match res.unwrap_err() {
        ClientError::Rpc(rpc) => rpc.code,
        other => panic!("expected RPC error, got {other:?}"),
    }
}

#[tokio::test]
async fn enforces_handshake_trust_roles_namespaces_and_cleanup() {
    let bus = start_bus(None);
    bus.hub.publish_core_topic(
        TopicName::try_new("daemon.status").unwrap(),
        json!({ "ready": true }),
        UpdateKind::SourceBaseline,
    );

    // Second daemon acquiring the same flock fails cleanly.
    assert!(matches!(
        BusServer::bind(
            bus.pub_sock.clone(),
            bus.host_sock.clone(),
            bus.lock.clone(),
            bus.hub.clone()
        ),
        Err(BusError::AlreadyRunning(_))
    ));

    // Unhandshaked client and version mismatch are rejected before bus.hello.
    let raw = BusClient::connect_without_handshake(&bus.pub_sock)
        .await
        .unwrap();
    assert_eq!(
        rpc_code(raw.list_topics().await),
        ErrorCode::HandshakeRequired
    );
    let mismatch = raw
        .request::<_, serde_json::Value>(
            methods::BUS_HELLO,
            Some(&BusHelloParams {
                protocol_version: 999,
                client_name: None,
            }),
        )
        .await;
    assert_eq!(rpc_code(mismatch), ErrorCode::VersionMismatch);
    drop(raw);

    // Public vs Host socket roles are derived strictly from the accepting socket.
    let mut observer = BusClient::connect(&bus.pub_sock).await.unwrap();
    assert_eq!(observer.hello_info().protocol_version, PROTOCOL_VERSION);
    assert_eq!(observer.hello_info().role, ClientRole::Public);
    assert_eq!(observer.hello_info().media_dir, bus.media);

    let host = BusClient::connect(&bus.host_sock).await.unwrap();
    assert_eq!(host.hello_info().role, ClientRole::PrivilegedHost);
    assert_eq!(
        host.hello_info().daemon_instance_id,
        observer.hello_info().daemon_instance_id
    );
    assert_eq!(
        observer
            .subscribe(TopicName::try_new("inhibitors").unwrap())
            .await
            .unwrap()
            .data,
        json!([])
    );

    // Plugin namespace enforcement, topic_instance_id, command dispatch, and disconnect cleanup.
    let mut plugin = BusClient::connect(&bus.pub_sock).await.unwrap();
    let pid = PluginId::try_new("z-shell/ai-usage").unwrap();
    assert_eq!(
        rpc_code(
            plugin
                .register_topic(TopicRegisterParams {
                    topic: TopicName::try_new("settings").unwrap(),
                    plugin_id: Some(pid.clone()),
                    initial: json!({})
                })
                .await
        ),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        rpc_code(
            plugin
                .register_command(CommandRegisterParams {
                    name: CommandName::try_new("quit").unwrap(),
                    description: "hijack".into(),
                    plugin_id: Some(pid.clone())
                })
                .await
        ),
        ErrorCode::PermissionDenied
    );

    let custom = TopicName::try_new("plugin.ai-usage.quotas").unwrap();
    let reg = plugin
        .register_topic(TopicRegisterParams {
            topic: custom.clone(),
            plugin_id: Some(pid.clone()),
            initial: json!({ "remaining": 80 }),
        })
        .await
        .unwrap();
    let first_id = reg["topic_instance_id"].as_u64().unwrap();
    let snap = observer.subscribe(custom.clone()).await.unwrap();
    assert_eq!(
        (snap.topic_instance_id, snap.revision, snap.data),
        (first_id, 1, json!({ "remaining": 80 }))
    );

    plugin
        .publish_topic(TopicPublishParams {
            topic: custom.clone(),
            data: json!({ "remaining": 75 }),
        })
        .await
        .unwrap();
    let (method, params) = next_notif(&mut observer).await;
    assert_eq!(method, methods::TOPIC_UPDATE);
    let upd: TopicUpdate = serde_json::from_value(params).unwrap();
    assert_eq!(
        (
            upd.topic_instance_id,
            upd.revision,
            upd.source_baseline,
            upd.data
        ),
        (first_id, 2, false, json!({ "remaining": 75 }))
    );

    let cmd = CommandName::try_new("plugin.ai-usage.refresh").unwrap();
    plugin
        .register_command(CommandRegisterParams {
            name: cmd.clone(),
            description: "Refresh".into(),
            plugin_id: Some(pid.clone()),
        })
        .await
        .unwrap();
    let invoker = BusClient::connect(&bus.pub_sock).await.unwrap();
    let invoke_task = tokio::spawn(async move {
        invoker
            .invoke_command(CommandInvokeParams {
                name: cmd,
                args: vec!["--force".into()],
                payload: Some(json!({ "account": "primary" })),
            })
            .await
    });
    let (method, params) = next_notif(&mut plugin).await;
    assert_eq!(method, methods::COMMAND_DISPATCH);
    let dispatch: CommandDispatchNotification = serde_json::from_value(params).unwrap();
    assert_eq!(dispatch.args, vec!["--force"]);
    plugin
        .reply_command(CommandReplyParams {
            call_id: dispatch.call_id,
            result: Some(CommandInvokeResult {
                message: Some("refreshed".into()),
                data: Some(json!({ "ok": true })),
            }),
            error: None,
        })
        .await
        .unwrap();
    assert_eq!(
        invoke_task.await.unwrap().unwrap().message.as_deref(),
        Some("refreshed")
    );

    let inh = plugin
        .acquire_inhibitor(InhibitorAcquireParams {
            scope: InhibitorScope::Sleep,
            reason: "Agent".into(),
            plugin_id: Some(pid.clone()),
        })
        .await
        .unwrap();
    assert!(inh.cookie >= 1);
    let (_, params) = next_notif(&mut observer).await;
    let upd: TopicUpdate = serde_json::from_value(params).unwrap();
    assert_eq!(
        serde_json::from_value::<Vec<InhibitorEntry>>(upd.data)
            .unwrap()
            .len(),
        1
    );

    // Disconnect plugin: observer receives BOTH topic.removed and cleared inhibitors.
    drop(plugin);
    let (mut saw_removed, mut saw_empty) = (false, false);
    for _ in 0..2 {
        let (method, params) = next_notif(&mut observer).await;
        if method == methods::TOPIC_REMOVED {
            let rem: TopicRemovedNotification = serde_json::from_value(params).unwrap();
            assert_eq!(
                (rem.topic, rem.topic_instance_id),
                (custom.clone(), first_id)
            );
            saw_removed = true;
        } else if method == methods::TOPIC_UPDATE {
            let upd: TopicUpdate = serde_json::from_value(params).unwrap();
            if serde_json::from_value::<Vec<InhibitorEntry>>(upd.data)
                .unwrap()
                .is_empty()
            {
                saw_empty = true;
            }
        }
    }
    assert!(saw_removed && saw_empty);

    // Re-registering the same topic allocates a distinct topic_instance_id.
    let plugin2 = BusClient::connect(&bus.pub_sock).await.unwrap();
    let reg2 = plugin2
        .register_topic(TopicRegisterParams {
            topic: custom,
            plugin_id: Some(pid),
            initial: json!({ "remaining": 100 }),
        })
        .await
        .unwrap();
    assert_ne!(first_id, reg2["topic_instance_id"].as_u64().unwrap());

    bus.shutdown.shutdown();
    bus.task.await.unwrap().unwrap();
    assert!(!bus.pub_sock.exists() && !bus.host_sock.exists());
}

#[tokio::test]
async fn concurrent_publishers_preserve_strict_snapshot_then_monotonic_revision_order() {
    let bus = start_bus(None);
    let topic = TopicName::try_new("daemon.counter").unwrap();
    bus.hub
        .publish_core_topic(topic.clone(), json!(0), UpdateKind::SourceBaseline);
    let mut subscriber = BusClient::connect(&bus.pub_sock).await.unwrap();

    let spawn_pub = |start: u64| {
        let (hub, t) = (bus.hub.clone(), topic.clone());
        tokio::spawn(async move {
            for i in start..start + 25 {
                hub.publish_core_topic(t.clone(), json!(i), UpdateKind::Live);
                tokio::task::yield_now().await;
            }
        })
    };
    let (p1, p2) = (spawn_pub(1), spawn_pub(101));
    let snap = subscriber.subscribe(topic.clone()).await.unwrap();
    p1.await.unwrap();
    p2.await.unwrap();

    let final_rev = bus
        .hub
        .publish_core_topic(topic, json!(999), UpdateKind::Live);
    let mut last_rev = snap.revision;
    while last_rev < final_rev {
        let (method, params) = next_notif(&mut subscriber).await;
        assert_eq!(method, methods::TOPIC_UPDATE);
        let upd: TopicUpdate = serde_json::from_value(params).unwrap();
        assert!(
            upd.revision > last_rev,
            "non-monotonic revision {} after {last_rev}",
            upd.revision
        );
        last_rev = upd.revision;
    }
    assert_eq!(last_rev, final_rev);

    bus.shutdown.shutdown();
    bus.task.await.unwrap().unwrap();
}

#[tokio::test]
async fn slow_subscriber_receives_topic_reset_and_recovers_latest_state() {
    let bus = start_bus(Some(BusLimits {
        max_queued_frames: 4,
        max_queued_bytes: 8 * 1024,
        ..BusLimits::default()
    }));
    let topic = TopicName::try_new("daemon.burst").unwrap();
    bus.hub
        .publish_core_topic(topic.clone(), json!(0), UpdateKind::SourceBaseline);
    let mut client = BusClient::connect(&bus.pub_sock).await.unwrap();
    assert_eq!(client.subscribe(topic.clone()).await.unwrap().revision, 1);

    let mut final_rev = 1;
    for i in 1..=60u64 {
        final_rev = bus
            .hub
            .publish_core_topic(topic.clone(), json!(i), UpdateKind::Live);
    }

    let mut saw_reset = false;
    while let Ok(Some(ServerMessage::Notification { method, params, .. })) =
        timeout(Duration::from_millis(300), client.next_notification()).await
    {
        if method == methods::TOPIC_RESET {
            let reset: TopicResetNotification = serde_json::from_value(params).unwrap();
            assert!(reset.topics.contains(&topic));
            saw_reset = true;
            break;
        }
    }
    assert!(saw_reset, "expected slow subscriber to receive topic.reset");

    let recovered = client.subscribe(topic).await.unwrap();
    assert_eq!((recovered.revision, recovered.data), (final_rev, json!(60)));

    bus.shutdown.shutdown();
    bus.task.await.unwrap().unwrap();
}

#[tokio::test]
async fn concurrent_large_command_replies_apply_backpressure_instead_of_disconnecting() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let bus = start_bus(Some(BusLimits {
        max_queued_bytes: 512 * 1024,
        max_in_flight_per_client: 16,
        ..BusLimits::default()
    }));
    let payload = "x".repeat(300 * 1024);
    let expected = payload.clone();
    bus.hub.register_core_command(
        CommandName::try_new("test.blob").unwrap(),
        "Return a large response payload",
        std::sync::Arc::new(move |_| {
            let body = payload.clone();
            Box::pin(async move {
                Ok(CommandInvokeResult {
                    message: None,
                    data: Some(json!({ "blob": body })),
                })
            })
        }),
    );

    let stream = UnixStream::connect(&bus.host_sock).await.unwrap();
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let hello = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": methods::BUS_HELLO,
        "params": { "protocol_version": PROTOCOL_VERSION, "client_name": "burst-test" },
    }))
    .unwrap();
    write_half
        .write_all(format!("{hello}\n").as_bytes())
        .await
        .unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    assert!(
        line.contains("\"result\""),
        "unexpected hello reply: {line}"
    );

    // Pipeline 12 concurrent 300 KiB replies (~3.6 MiB total > 1 MiB hard_bytes) before reading.
    let burst_count = 12u64;
    let mut batch = String::new();
    for id in 2..(2 + burst_count) {
        let req = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": methods::COMMAND_INVOKE,
            "params": { "name": "test.blob", "args": [] },
        }))
        .unwrap();
        batch.push_str(&req);
        batch.push('\n');
    }
    write_half.write_all(batch.as_bytes()).await.unwrap();
    write_half.flush().await.unwrap();

    // Yield briefly so daemon invoke tasks complete concurrently before the reader drains.
    tokio::time::sleep(Duration::from_millis(40)).await;

    let mut received_ids = Vec::with_capacity(burst_count as usize);
    for _ in 0..burst_count {
        line.clear();
        let n = timeout(Duration::from_secs(3), reader.read_line(&mut line))
            .await
            .expect("timed out waiting for command reply")
            .expect("read error");
        assert!(
            n > 0,
            "host connection dropped prematurely after {} of {burst_count} replies",
            received_ids.len()
        );
        let parsed: ServerMessage = serde_json::from_str(line.trim_end()).unwrap();
        match parsed {
            ServerMessage::Ok { id, result, .. } => {
                assert_eq!(result["data"]["blob"].as_str(), Some(expected.as_str()));
                received_ids.push(id);
            }
            other => panic!("expected ok reply, got {other:?}"),
        }
    }
    assert_eq!(received_ids.len(), burst_count as usize);

    bus.shutdown.shutdown();
    bus.task.await.unwrap().unwrap();
}
