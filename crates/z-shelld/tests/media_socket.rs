//! End-to-end integration tests for `z-shelld`'s dedicated length-framed binary media socket
//! (`media-<display>.sock`), ticket binding/revocation, lock privacy guard, and control-plane
//! isolation.

use image::{ImageBuffer, ImageFormat, Rgba};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Cursor};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::task::JoinHandle;
use tokio::time::{Duration, timeout};
use z_shell_bus::{BusClient, ClientError, ShutdownHandle};
use z_shell_config::ShellPaths;
use z_shell_protocol::{
    CommandInvokeParams, CommandName, ErrorCode, ServerMessage, TopicName, TopicUpdate, methods,
};
use z_shelld::{DaemonApp, DaemonBus, DaemonOptions};

const KIND_CONTROL: u8 = 0x00;
const KIND_BINARY_IMAGE: u8 = 0x01;

fn isolated_paths(root: &Path) -> ShellPaths {
    let paths = ShellPaths::from_roots(
        root.join("config"),
        root.join("state"),
        root.join("runtime"),
        root.join("runtime/bus.sock"),
    );
    paths.ensure_dirs().unwrap();
    paths
}

struct TestDaemon {
    paths: ShellPaths,
    shutdown: ShutdownHandle,
    task: JoinHandle<anyhow::Result<()>>,
}

impl TestDaemon {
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

    async fn media(&self) -> UnixStream {
        UnixStream::connect(self.paths.media_socket_path())
            .await
            .unwrap()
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

struct TestDbus {
    child: Child,
    address: String,
}

impl TestDbus {
    fn spawn() -> Self {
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
}

impl Drop for TestDbus {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

async fn invoke(c: &BusClient, name: &str, payload: Value) -> Result<Value, ClientError> {
    c.invoke_command(CommandInvokeParams {
        name: CommandName::try_new(name).unwrap(),
        args: Vec::new(),
        payload: (!payload.is_null()).then_some(payload),
    })
    .await
    .map(|r| r.data.unwrap_or(Value::Null))
}

async fn invoke_args(c: &BusClient, name: &str, args: &[&str]) -> Value {
    c.invoke_command(CommandInvokeParams {
        name: CommandName::try_new(name).unwrap(),
        args: args.iter().map(|s| (*s).to_owned()).collect(),
        payload: None,
    })
    .await
    .unwrap()
    .data
    .unwrap_or(Value::Null)
}

async fn ok(c: &BusClient, name: &str, payload: Value) -> Value {
    invoke(c, name, payload).await.unwrap()
}

async fn err_code(c: &BusClient, name: &str, payload: Value) -> ErrorCode {
    match invoke(c, name, payload).await.unwrap_err() {
        ClientError::Rpc(err) => err.code,
        other => panic!("expected Bus RPC error, got {other:?}"),
    }
}

async fn sub_until(c: &mut BusClient, name: &str, pred: impl Fn(&Value) -> bool) -> Value {
    let snap = c
        .subscribe(TopicName::try_new(name).unwrap())
        .await
        .unwrap()
        .data;
    if pred(&snap) {
        return snap;
    }
    timeout(Duration::from_secs(5), async {
        loop {
            let Some(ServerMessage::Notification { method, params }) = c.next_notification().await
            else {
                panic!("expected topic.update for {name}");
            };
            if method == methods::TOPIC_UPDATE {
                let upd: TopicUpdate = serde_json::from_value(params).unwrap();
                if upd.topic.as_str() == name && pred(&upd.data) {
                    break upd.data;
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {name}"))
}

async fn write_control_frame(stream: &mut UnixStream, value: &Value) {
    let payload = serde_json::to_vec(value).unwrap();
    let frame_len = u32::try_from(1 + payload.len()).unwrap();
    stream.write_all(&frame_len.to_be_bytes()).await.unwrap();
    stream.write_all(&[KIND_CONTROL]).await.unwrap();
    stream.write_all(&payload).await.unwrap();
    stream.flush().await.unwrap();
}

async fn read_frame(stream: &mut UnixStream) -> Option<(u8, Vec<u8>)> {
    let mut len_buf = [0u8; 4];
    match stream.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return None,
        Err(err) => panic!("failed reading media frame length: {err}"),
    }
    let frame_len = u32::from_be_bytes(len_buf) as usize;
    assert!(frame_len >= 1, "media frame must include kind byte");
    let mut body = vec![0u8; frame_len];
    stream.read_exact(&mut body).await.unwrap();
    let kind = body[0];
    Some((kind, body[1..].to_vec()))
}

async fn read_control_frame(stream: &mut UnixStream) -> Value {
    let (kind, payload) = timeout(Duration::from_secs(3), read_frame(stream))
        .await
        .expect("timed out reading control frame")
        .expect("unexpected EOF reading control frame");
    assert_eq!(kind, KIND_CONTROL);
    serde_json::from_slice(&payload).unwrap()
}

async fn read_binary_image_frame(stream: &mut UnixStream) -> Vec<u8> {
    let (kind, payload) = timeout(Duration::from_secs(3), read_frame(stream))
        .await
        .expect("timed out reading binary image frame")
        .expect("unexpected EOF reading binary image frame");
    assert_eq!(kind, KIND_BINARY_IMAGE);
    payload
}

#[tokio::test]
async fn media_socket_auth_binary_fetch_and_lock_privacy_guard() {
    let dir = TempDir::new().unwrap();
    let themes = dir.path().join("themes");
    let root = themes.join("kit");
    fs::create_dir_all(&root).unwrap();
    fs::write(
        root.join("theme.toml"),
        "schema_version=2\n[assets]\nsticker='image.webp'",
    )
    .unwrap();
    fs::write(root.join("theme.css"), ".zs-lock-clock {}").unwrap();
    let image = root.join("image.webp");
    image::RgbaImage::new(4, 4).save(&image).unwrap();
    let paths =
        isolated_paths(dir.path()).with_theme_search_dirs(vec![z_shell_config::ThemeSearchDir {
            path: themes,
            source: z_shell_config::ThemeDirSource::User,
        }]);
    let dbus = TestDbus::spawn();

    let pam = dir.path().join("mock-pam-helper.sh");
    fs::write(
        &pam,
        "#!/bin/sh\npayload=\"$(cat)\"\ncase \"$payload\" in\n *'\"password\":\"correct-password\"'*) printf '{\"status\":\"authenticated\"}\\n';;\n *) printf '{\"status\":\"denied\",\"message\":\"Invalid\"}\\n';;\nesac\n",
    )
    .unwrap();
    fs::set_permissions(&pam, fs::Permissions::from_mode(0o755)).unwrap();

    let daemon = TestDaemon::boot_with(
        paths.clone(),
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_pam_helper_path(&pam)
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Address(dbus.address.clone())),
    );

    // Verify media socket exists with private 0600 permissions.
    let mode = fs::metadata(paths.media_socket_path())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600);

    // Media handshake with a bogus ticket before host registration must fail with permission_denied.
    let mut rejected = daemon.media().await;
    write_control_frame(
        &mut rejected,
        &json!({ "type": "hello", "protocol_version": 1, "ticket": "not-a-valid-ticket" }),
    )
    .await;
    let err_reply = read_control_frame(&mut rejected).await;
    assert_eq!(err_reply["type"], "error");
    assert_eq!(err_reply["code"], "permission_denied");
    assert!(
        timeout(Duration::from_secs(2), read_frame(&mut rejected))
            .await
            .unwrap()
            .is_none(),
        "rejected media socket should close after permission_denied"
    );

    let mut public = daemon.public().await;
    let host = daemon.host().await;

    // Register host session and obtain the ephemeral 128-bit media ticket.
    let reg = ok(
        &host,
        "host.session-register",
        json!({ "ui_session_generation": 1 }),
    )
    .await;
    let ticket = reg["media_ticket"]
        .as_str()
        .expect("host.session-register must return media_ticket")
        .to_owned();
    assert_eq!(ticket.len(), 32);

    // Authenticate media socket with the host-issued ticket.
    let mut media = daemon.media().await;
    write_control_frame(
        &mut media,
        &json!({ "type": "hello", "protocol_version": 1, "ticket": ticket }),
    )
    .await;
    let hello_ok = read_control_frame(&mut media).await;
    assert_eq!(hello_ok["type"], "hello_ok");
    assert_eq!(hello_ok["protocol_version"], 1);
    assert!(hello_ok["max_image_bytes"].as_u64().unwrap_or(0) > 0);

    ok(&host,"settings.patch",json!({"theme":{"user_theme":"kit"},"quick_settings":{"layout":"bento"},"lock":{"clock_face":"dot"}})).await;
    let settings = sub_until(&mut public, "settings", |s| {
        s["lock"]["clock_face"] == "dot"
    })
    .await;
    assert_eq!(settings["quick_settings"]["layout"], "bento");
    let theme = sub_until(&mut public, "theme", |s| s["user_theme"]["id"] == "kit").await;
    let token = &theme["user_theme"]["assets"]["sticker"]["token"];
    assert_eq!(
        err_code(&public, "theme.fetch-blob", json!({"token":token})).await,
        ErrorCode::PermissionDenied
    );
    let fallback = ok(&host, "theme.fetch-blob", json!({"token":token})).await;
    assert_eq!(fallback["bytes"], json!(fs::read(&image).unwrap()));

    // Wait for notifications service and emit a notification carrying raw RGBA image-data.
    sub_until(&mut public, "desktop.notifications", |d| {
        d["available"] == true
    })
    .await;
    let dbus_conn = zbus::connection::Builder::address(dbus.address.as_str())
        .unwrap()
        .build()
        .await
        .unwrap();
    let pixels: Vec<u8> = [0x67u8, 0x50, 0xA4, 0xFF].repeat(16 * 16);
    let img_hint = zbus::zvariant::StructureBuilder::new()
        .add_field(16i32)
        .add_field(16i32)
        .add_field(16i32 * 4)
        .add_field(true)
        .add_field(8i32)
        .add_field(4i32)
        .add_field(pixels)
        .build()
        .unwrap();
    let mut hints = HashMap::<&str, zbus::zvariant::Value<'_>>::new();
    hints.insert("image-data", zbus::zvariant::Value::from(img_hint));
    dbus_conn
        .call_method(
            Some("org.freedesktop.Notifications"),
            "/org/freedesktop/Notifications",
            Some("org.freedesktop.Notifications"),
            "Notify",
            &(
                "MediaTestApp",
                0u32,
                "",
                "Image Notification",
                "With binary attachment",
                Vec::<&str>::new(),
                hints,
                0i32,
            ),
        )
        .await
        .unwrap();

    let notif_snap = timeout(Duration::from_secs(5), async {
        loop {
            let Some(ServerMessage::Notification { method, params }) =
                public.next_notification().await
            else {
                panic!("expected desktop.notifications update");
            };
            if method == methods::TOPIC_UPDATE {
                let upd: TopicUpdate = serde_json::from_value(params).unwrap();
                if upd.topic.as_str() == "desktop.notifications"
                    && upd.data["popups"].as_array().is_some_and(|p| !p.is_empty())
                {
                    break upd.data;
                }
            }
        }
    })
    .await
    .unwrap();
    let notif_token = notif_snap["popups"][0]["attachment"]["token"]
        .as_str()
        .or_else(|| notif_snap["popups"][0]["icon"]["token"].as_str())
        .expect("notification must carry a blob_handle token")
        .to_owned();

    // Fetch notification blob over media.sock as atomic (0x00 image, 0x01 PNG bytes).
    write_control_frame(
        &mut media,
        &json!({ "type": "fetch", "id": 1, "domain": "notifications", "token": notif_token }),
    )
    .await;
    let meta = read_control_frame(&mut media).await;
    assert_eq!(meta["type"], "image");
    assert_eq!(meta["id"], 1);
    assert_eq!(meta["mime"], "image/png");
    let bytes = read_binary_image_frame(&mut media).await;
    assert_eq!(bytes.len() as u64, meta["byte_len"].as_u64().unwrap());
    let decoded = image::load_from_memory(&bytes).expect("0x01 payload must be valid PNG");
    assert_eq!((decoded.width(), decoded.height()), (16, 16));

    // Engage session lock: BOTH media.sock AND legacy *.fetch-blob must deny sensitive domains.
    let lock_id = ok(&public, "lock.request", Value::Null).await[0]["data"]["lock_id"]
        .as_u64()
        .unwrap();
    ok(
        &host,
        "host.lock-ack",
        json!({ "lock_id": lock_id, "ui_session_generation": 1 }),
    )
    .await;

    write_control_frame(
        &mut media,
        &json!({ "type": "fetch", "id": 2, "domain": "notifications", "token": notif_token }),
    )
    .await;
    let locked_notif_err = read_control_frame(&mut media).await;
    assert_eq!(locked_notif_err["type"], "error");
    assert_eq!(locked_notif_err["id"], 2);
    assert_eq!(locked_notif_err["code"], "permission_denied");

    write_control_frame(
        &mut media,
        &json!({ "type": "fetch", "id": 3, "domain": "clipboard", "token": "any-token" }),
    )
    .await;
    let locked_clip_err = read_control_frame(&mut media).await;
    assert_eq!(locked_clip_err["type"], "error");
    assert_eq!(locked_clip_err["id"], 3);
    assert_eq!(locked_clip_err["code"], "permission_denied");

    // Theme media remains available under lock without exposing file paths.
    write_control_frame(
        &mut media,
        &json!({"type":"fetch","id":5,"domain":"theme_assets","token":token}),
    )
    .await;
    let meta = read_control_frame(&mut media).await;
    assert_eq!(meta["mime"], "image/webp");
    assert_eq!(
        read_binary_image_frame(&mut media).await,
        fs::read(&image).unwrap()
    );
    write_control_frame(
        &mut media,
        &json!({"type":"fetch","id":6,"domain":"theme_assets","token":"../image.webp"}),
    )
    .await;
    assert_eq!(read_control_frame(&mut media).await["code"], "not_found");

    // Legacy host RPCs must also enforce the same lock privacy guard.
    assert_eq!(
        err_code(
            &host,
            "notifications.fetch-blob",
            json!({ "token": notif_token })
        )
        .await,
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        err_code(
            &host,
            "clipboard.fetch-blob",
            json!({ "token": "any-token" })
        )
        .await,
        ErrorCode::PermissionDenied
    );

    // Unlock session and verify the same media socket resumes serving notification blobs cleanly.
    let approval = ok(
        &host,
        "host.lock-authenticate",
        json!({ "password": "correct-password", "lock_id": lock_id, "ui_session_generation": 1 }),
    )
    .await;
    ok(
        &host,
        "host.lock-consume-unlock",
        json!({ "token": approval["token"], "lock_id": lock_id, "ui_session_generation": 1 }),
    )
    .await;
    ok(
        &host,
        "host.lock-unlock-complete",
        json!({ "lock_id": lock_id, "ui_session_generation": 1 }),
    )
    .await;

    write_control_frame(
        &mut media,
        &json!({ "type": "fetch", "id": 4, "domain": "notifications", "token": notif_token }),
    )
    .await;
    let unlocked_meta = read_control_frame(&mut media).await;
    assert_eq!(unlocked_meta["type"], "image");
    assert_eq!(unlocked_meta["id"], 4);
    let unlocked_bytes = read_binary_image_frame(&mut media).await;
    assert_eq!(unlocked_bytes, bytes);

    daemon.stop().await;
}

#[tokio::test]
async fn media_ticket_rotation_revocation_and_control_plane_isolation() {
    let dir = TempDir::new().unwrap();
    let paths = isolated_paths(dir.path());
    let seed = dir.path().join("seed");
    let bundle = seed.join("sample-plugin");
    fs::create_dir_all(bundle.join("dist/entries")).unwrap();
    let js = b"export default () => {};\n";
    fs::write(bundle.join("dist/entries/service.mjs"), js).unwrap();
    let bm = json!({
        "schema_version": 1,
        "shared_runtime_abi": "1.0",
        "files": { "dist/entries/service.mjs": format!("sha256:{:x}", Sha256::digest(js)) }
    });
    fs::write(
        bundle.join("dist/manifest.build.json"),
        serde_json::to_vec(&bm).unwrap(),
    )
    .unwrap();
    fs::write(
        bundle.join("plugin.toml"),
        "id='z-shell/sample-plugin'\nname='Sample'\nversion='0.1.0'\nplugin_api=2\n[build]\nmanifest='dist/manifest.build.json'\nshared_runtime_abi='1.0'\n[host_capabilities]\ncommands=['sample.ping']\n[[service]]\nid='svc'\nbundle='dist/entries/service.mjs'\n",
    )
    .unwrap();

    // Create a large non-trivial PNG so repeated fetches fill socket buffers when unread.
    let mut png_bytes = Vec::new();
    let img = ImageBuffer::from_fn(256, 256, |x, y| {
        Rgba([
            ((x * 7 + y * 13) & 0xff) as u8,
            (((x * 17) ^ (y * 29)) & 0xff) as u8,
            ((x * 31 + y * 5) & 0xff) as u8,
            255,
        ])
    });
    img.write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .unwrap();
    fs::write(seed.join("icon.png"), &png_bytes).unwrap();

    let cat_path = dir.path().join("catalog.json");
    let digest = z_shell_plugins::digest::content_digest(&bundle).unwrap();
    let cat = json!({
        "schema_version": 1,
        "source_id": "local-seed",
        "updated_at": "2026-12-09T00:00:00Z",
        "plugins": [{
            "id": "z-shell/sample-plugin",
            "name": "Sample",
            "author": "z-shell",
            "summary": "Local seed",
            "category": "system",
            "tags": ["sample"],
            "icon_url": "icon.png",
            "icon_sha256": format!("sha256:{:x}", Sha256::digest(&png_bytes)),
            "latest_version": "0.1.0",
            "releases": [{
                "version": "0.1.0",
                "plugin_api": 2,
                "shared_runtime_abi": "1.0",
                "content_digest": digest,
                "artifact": { "kind": "local_seed", "bundle_dir": bundle.to_str().unwrap() }
            }]
        }]
    });
    fs::write(&cat_path, serde_json::to_vec(&cat).unwrap()).unwrap();
    fs::write(
        paths.settings_file(),
        format!(
            "[[plugins.sources]]\nid='local-seed'\nname='Local'\nkind='local_file'\nurl='{}'\nlocal_seed_dir='{}'\nenabled=true\npriority=10\n",
            cat_path.display(),
            seed.display()
        ),
    )
    .unwrap();

    let daemon = TestDaemon::boot_with(
        paths.clone(),
        DaemonOptions::new()
            .without_wayland_outputs()
            .with_logind_bus(DaemonBus::Disabled)
            .with_polkit_bus(DaemonBus::Disabled)
            .with_session_bus(DaemonBus::Disabled),
    );
    let public = daemon.public().await;
    let host1 = daemon.host().await;

    ok(
        &host1,
        "plugins.catalog.refresh",
        json!({ "source_id": "local-seed" }),
    )
    .await;
    let detail = invoke_args(
        &public,
        "plugins.catalog.detail",
        &["z-shell/sample-plugin"],
    )
    .await;
    let icon_token = detail["offerings"][0]["icon"]["token"]
        .as_str()
        .expect("catalog offering must expose icon blob_handle token")
        .to_owned();

    // Register host #1 and authenticate media client #1.
    let reg1 = ok(
        &host1,
        "host.session-register",
        json!({ "ui_session_generation": 1 }),
    )
    .await;
    let ticket1 = reg1["media_ticket"].as_str().unwrap().to_owned();
    let mut media1 = daemon.media().await;
    write_control_frame(
        &mut media1,
        &json!({ "type": "hello", "protocol_version": 1, "ticket": ticket1 }),
    )
    .await;
    assert_eq!(read_control_frame(&mut media1).await["type"], "hello_ok");

    // Fetch catalog blob once to confirm valid PNG matching legacy plugins.catalog.fetch-blob.
    let legacy_bytes: Vec<u8> = ok(
        &host1,
        "plugins.catalog.fetch-blob",
        json!({ "token": icon_token }),
    )
    .await["bytes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| u8::try_from(v.as_u64().unwrap()).unwrap())
        .collect();
    write_control_frame(
        &mut media1,
        &json!({ "type": "fetch", "id": 1, "domain": "plugins.catalog", "token": icon_token }),
    )
    .await;
    let meta = read_control_frame(&mut media1).await;
    assert_eq!(meta["type"], "image");
    let binary_bytes = read_binary_image_frame(&mut media1).await;
    assert_eq!(binary_bytes, legacy_bytes);
    assert!(image::load_from_memory(&binary_bytes).is_ok());

    // Control-plane isolation: queue 40 back-to-back binary fetches without reading responses.
    for id in 2..=41 {
        write_control_frame(
            &mut media1,
            &json!({ "type": "fetch", "id": id, "domain": "plugins.catalog", "token": icon_token }),
        )
        .await;
    }

    // Host control channel must stay completely responsive while media1 is stalled.
    let table = timeout(
        Duration::from_secs(2),
        ok(&host1, "state.get-table", json!({ "key": "quick_tasks" })),
    )
    .await
    .expect("host control channel must not block on stalled media reader");
    assert_eq!(table["key"], "quick_tasks");

    // Rotate ticket via new host registration -> old ticket fails and old media connection closes.
    let host2 = daemon.host().await;
    let reg2 = ok(
        &host2,
        "host.session-register",
        json!({ "ui_session_generation": 2 }),
    )
    .await;
    let ticket2 = reg2["media_ticket"].as_str().unwrap().to_owned();
    assert_ne!(ticket1, ticket2);

    let mut stale_media = daemon.media().await;
    write_control_frame(
        &mut stale_media,
        &json!({ "type": "hello", "protocol_version": 1, "ticket": ticket1 }),
    )
    .await;
    assert_eq!(
        read_control_frame(&mut stale_media).await["code"],
        "permission_denied"
    );

    let mut media2 = daemon.media().await;
    write_control_frame(
        &mut media2,
        &json!({ "type": "hello", "protocol_version": 1, "ticket": ticket2 }),
    )
    .await;
    assert_eq!(read_control_frame(&mut media2).await["type"], "hello_ok");

    // Disconnect active host -> daemon revokes ticket2 and closes media2.
    drop(host2);
    drop(host1);
    assert!(
        timeout(Duration::from_secs(3), read_frame(&mut media2))
            .await
            .expect("media socket should close when host disconnects")
            .is_none()
    );

    let mut revoked_media = daemon.media().await;
    write_control_frame(
        &mut revoked_media,
        &json!({ "type": "hello", "protocol_version": 1, "ticket": ticket2 }),
    )
    .await;
    assert_eq!(
        read_control_frame(&mut revoked_media).await["code"],
        "permission_denied"
    );

    daemon.stop().await;
}
