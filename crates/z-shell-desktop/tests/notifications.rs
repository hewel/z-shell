mod common;

use std::{
    collections::HashMap,
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use common::{
    TestBus, host_err, host_ok, next_stream_item, next_update, paths, pub_err, pub_ok, subscribe,
    subscribe_ready, wait_for_topic,
};
use image::{Rgba, RgbaImage};
use serde_json::{Value, json};
use z_shell_bus::BusHub;
use z_shell_config::{
    ConfigStore, HistoryPersistenceSettings,
    encrypted::{
        EncryptedSnapshotStore, MockKeyProvider, NOTIFICATION_SNAPSHOT_HEADER, SnapshotSpec,
    },
};
use z_shell_desktop::{
    DesktopHandle, DesktopOptions, DesktopServices, ServiceToggle, SessionBusAddress,
};
use z_shell_protocol::{ErrorCode, MediaRef};
use zbus::{
    Connection, MatchRule, MessageStream, Proxy,
    fdo::DBusProxy,
    message::Type,
    names::BusName,
    zvariant::{OwnedValue, Value as DbusValue},
};

const NAME: &str = "org.freedesktop.Notifications";
const TOPIC: &str = "desktop.notifications";

fn h_str(v: &str) -> OwnedValue {
    DbusValue::from(v).try_into().unwrap()
}
fn h_bool(v: bool) -> OwnedValue {
    DbusValue::from(v).try_into().unwrap()
}
fn h_rgba(w: i32, h: i32, b: Vec<u8>) -> OwnedValue {
    DbusValue::from((w, h, w * 4, true, 8_i32, 4_i32, b))
        .try_into()
        .unwrap()
}

struct Note<'a> {
    app: &'a str,
    replaces: u32,
    icon: &'a str,
    summary: &'a str,
    body: &'a str,
    actions: &'a [&'a str],
    hints: HashMap<&'a str, OwnedValue>,
    timeout: i32,
}

impl<'a> Note<'a> {
    fn new(app: &'a str, summary: &'a str) -> Self {
        Self {
            app,
            replaces: 0,
            icon: "",
            summary,
            body: "b",
            actions: &[],
            hints: HashMap::new(),
            timeout: 0,
        }
    }
    fn replaces(mut self, id: u32) -> Self {
        self.replaces = id;
        self
    }
    fn icon(mut self, icon: &'a str) -> Self {
        self.icon = icon;
        self
    }
    fn body(mut self, body: &'a str) -> Self {
        self.body = body;
        self
    }
    fn actions(mut self, actions: &'a [&'a str]) -> Self {
        self.actions = actions;
        self
    }
    fn hint(mut self, k: &'a str, v: OwnedValue) -> Self {
        self.hints.insert(k, v);
        self
    }
    fn blob(self) -> Self {
        self.hint("image-data", h_rgba(1, 1, vec![20, 40, 60, 128]))
    }
    fn timeout(mut self, ms: i32) -> Self {
        self.timeout = ms;
        self
    }
    async fn send(self, p: &Proxy<'_>) -> u32 {
        let args = (
            self.app,
            self.replaces,
            self.icon,
            self.summary,
            self.body,
            self.actions,
            self.hints,
            self.timeout,
        );
        p.call("Notify", &args).await.expect("Notify succeeds")
    }
}

fn install(
    bus: &TestBus,
    hub: &BusHub,
    p: &z_shell_config::ShellPaths,
    opts: DesktopOptions,
) -> DesktopHandle {
    DesktopServices::install_with_options(
        hub,
        p,
        DesktopOptions {
            session_bus: SessionBusAddress::Address(bus.address().into()),
            ..opts
        },
    )
}

async fn dbus_proxy(conn: &Connection) -> Proxy<'_> {
    Proxy::new(conn, NAME, "/org/freedesktop/Notifications", NAME)
        .await
        .unwrap()
}

fn is_invalid_args(err: &zbus::Error) -> bool {
    matches!(err, zbus::Error::MethodError(n, _, _) if n.as_str() == "org.freedesktop.DBus.Error.InvalidArgs")
}

async fn next_wire(wire: &mut MessageStream) -> String {
    let msg = next_stream_item(wire).await.unwrap();
    let member = msg.header().member().unwrap().as_str().to_owned();
    match member.as_str() {
        "ActivationToken" | "ActionInvoked" => {
            let (nid, s): (u32, String) = msg.body().deserialize().unwrap();
            format!("{member}:{nid}:{s}")
        }
        "NotificationClosed" => {
            let (nid, r): (u32, u32) = msg.body().deserialize().unwrap();
            format!("{member}:{nid}:{r}")
        }
        other => other.to_owned(),
    }
}

#[tokio::test]
async fn core_lifecycle_icons_dnd_blobs_pause_sanitization_and_atomic_dismiss() {
    let bus = TestBus::new();
    let client = bus.connection().await;
    let root = tempfile::tempdir().unwrap();
    let xdg = root.path().join("share");
    let icon_dir = xdg.join("icons/hicolor/48x48/apps");
    let apps_dir = xdg.join("applications");
    std::fs::create_dir_all(&icon_dir).unwrap();
    std::fs::create_dir_all(&apps_dir).unwrap();
    RgbaImage::from_pixel(48, 48, Rgba([88, 101, 242, 255]))
        .save(icon_dir.join("discord.png"))
        .unwrap();
    RgbaImage::from_pixel(48, 48, Rgba([34, 40, 56, 255]))
        .save(icon_dir.join("com.mitchellh.ghostty.png"))
        .unwrap();
    std::fs::write(
        apps_dir.join("com.mitchellh.ghostty.desktop"),
        "[Desktop Entry]\nType=Application\nName=Ghostty\nExec=/bin/true\nIcon=com.mitchellh.ghostty\n",
    )
    .unwrap();

    let paths = paths(root.path());
    let hub = BusHub::new("test", paths.media_dir());
    let desktop = install(
        &bus,
        &hub,
        &paths,
        DesktopOptions {
            tray: false,
            xdg_data_dirs: vec![xdg],
            icon_theme: "hicolor".into(),
            ..Default::default()
        },
    );
    let (_, stream) = subscribe_ready(&hub, TOPIC).await;
    let proxy = dbus_proxy(&client).await;
    let mut closed = proxy.receive_signal("NotificationClosed").await.unwrap();

    // 1. Capabilities & body markup sanitization without advertising body-markup.
    let caps: Vec<String> = proxy.call("GetCapabilities", &()).await.unwrap();
    assert_eq!(caps, vec!["actions", "body", "icon-static", "persistence"]);
    let raw = "<a href=\"https://chat.example.com/42\">chat.example.com</a>\n<b>Deploy</b> &amp; <img src=\"file:///secret.png\" alt=\"Chart\"/>";
    let mid = Note::new("Chrome", "PWA").body(raw).send(&proxy).await;
    let msnap = next_update(&stream).await;
    assert_eq!(
        msnap["popups"][0]["body"],
        "chat.example.com\nDeploy & Chart"
    );
    assert_eq!(
        msnap["history"][0]["body"],
        "chat.example.com\nDeploy & Chart"
    );
    pub_ok(&hub, "notifications.dismiss", json!({"id": mid})).await;
    let _ = (
        next_update(&stream).await,
        next_stream_item(&mut closed).await,
    );

    // 2. XDG theme icons, .desktop fallback, direct PNG dimensions, unresolved -> null, replacement revision bump.
    let img = root.path().join("image.png");
    RgbaImage::from_pixel(1, 1, Rgba([20, 40, 60, 128]))
        .save(&img)
        .unwrap();
    let img_s = img.to_str().unwrap();
    let now_ms = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    };
    let before = now_ms();
    let rid = Note::new("app", "first")
        .icon("mail-unread")
        .actions(&["open", "first"])
        .hint("image-path", h_str(img_s))
        .send(&proxy)
        .await;
    let first = next_update(&stream).await;
    let MediaRef::RuntimePath { path, revision, .. } =
        serde_json::from_value(first["popups"][0]["attachment"].clone()).unwrap()
    else {
        panic!("expected runtime path");
    };
    assert!(path.starts_with(paths.media_dir()) && first["popups"][0]["icon"].is_null());
    assert_eq!(
        first["popups"][0]["attachment"]["dimensions"],
        json!({"width": 1, "height": 1})
    );

    let created = first["popups"][0]["created_at_ms"].as_u64().unwrap();
    assert!((before..=now_ms()).contains(&created));
    while now_ms() == created {
        tokio::task::yield_now().await;
    }
    let before_replace = now_ms();
    let rid2 = Note::new("app", "second")
        .replaces(rid)
        .actions(&["open", "second"])
        .hint("image-path", h_str(img_s))
        .send(&proxy)
        .await;
    assert_eq!(rid2, rid);
    let rep = next_update(&stream).await;
    for view in ["popups", "history"] {
        assert_eq!(rep[view][0]["summary"], "second");
        let refreshed = rep[view][0]["created_at_ms"].as_u64().unwrap();
        assert!((before_replace..=now_ms()).contains(&refreshed));
        assert_eq!(
            rep[view][0]["actions"][0],
            json!({"key": "open", "label": "second"})
        );
        let MediaRef::RuntimePath { revision: next, .. } =
            serde_json::from_value(rep[view][0]["attachment"].clone()).unwrap()
        else {
            panic!("expected runtime attachment");
        };
        assert!(next > revision);
    }
    let miss = root.path().join("missing.png");
    Note::new("app", "missing")
        .replaces(rid)
        .hint("image-path", h_str(miss.to_str().unwrap()))
        .send(&proxy)
        .await;
    assert!(next_update(&stream).await["history"][0]["attachment"].is_null());

    Note::new("Discord", "QF")
        .icon("discord")
        .hint("image-data", h_rgba(128, 128, vec![120; 128 * 128 * 4]))
        .send(&proxy)
        .await;
    let d_snap = next_update(&stream).await;
    assert_eq!(d_snap["popups"][0]["icon"]["kind"], "runtime_path");
    assert_eq!(
        d_snap["popups"][0]["attachment"]["dimensions"],
        json!({"width": 128, "height": 128})
    );

    Note::new("Ghostty", "CLI").send(&proxy).await;
    assert_eq!(
        next_update(&stream).await["popups"][0]["icon"]["kind"],
        "runtime_path"
    );

    let shot = root.path().join("niri-shot.png");
    RgbaImage::from_pixel(320, 180, Rgba([100, 180, 250, 255]))
        .save(&shot)
        .unwrap();
    Note::new("niri", "Shot")
        .icon(shot.to_str().unwrap())
        .send(&proxy)
        .await;
    assert_eq!(
        next_update(&stream).await["popups"][0]["icon"]["dimensions"],
        json!({"width": 320, "height": 180})
    );

    pub_ok(&hub, "notifications.clear", json!({})).await;
    let _ = next_update(&stream).await;
    for _ in 0..4 {
        let _ = next_stream_item(&mut closed).await;
    }

    // 3. DND suppresses popups, retains history, enforces host-only fetch-blob, and revokes on dismiss/clear.
    pub_ok(&hub, "notifications.set-dnd", json!({"dnd": true})).await;
    assert_eq!(next_update(&stream).await["dnd"], true);
    let qid = Note::new("app", "quiet").blob().send(&proxy).await;
    let qsnap = next_update(&stream).await;
    assert_eq!(qsnap["popups"], json!([]));
    let tok = json!({"token": qsnap["history"][0]["attachment"]["token"]});
    assert_eq!(
        pub_err(&hub, "notifications.fetch-blob", tok.clone()).await,
        ErrorCode::PermissionDenied
    );
    let blob = host_ok(&hub, "notifications.fetch-blob", tok.clone()).await;
    let png: Vec<u8> = serde_json::from_value(blob["bytes"].clone()).unwrap();
    assert_eq!(
        image::load_from_memory(&png)
            .unwrap()
            .into_rgba8()
            .get_pixel(0, 0)
            .0,
        [20, 40, 60, 128]
    );
    pub_ok(&hub, "notifications.dismiss", json!({"id": qid})).await;
    assert_eq!(next_update(&stream).await["history"], json!([]));
    let _ = next_stream_item(&mut closed).await;
    assert_eq!(
        host_err(&hub, "notifications.fetch-blob", tok).await,
        ErrorCode::NotFound
    );

    Note::new("app", "clear-me").blob().send(&proxy).await;
    let ctok = json!({"token": next_update(&stream).await["history"][0]["attachment"]["token"]});
    pub_ok(&hub, "notifications.clear", json!({})).await;
    let _ = (
        next_update(&stream).await,
        next_stream_item(&mut closed).await,
    );
    assert_eq!(
        host_err(&hub, "notifications.fetch-blob", ctok).await,
        ErrorCode::NotFound
    );
    pub_ok(&hub, "notifications.set-dnd", json!({"dnd": false})).await;
    assert_eq!(next_update(&stream).await["dnd"], false);

    // 4. Pause freezes auto-expiry; resume expires popup into history with NotificationClosed(1).
    pub_ok(&hub, "notifications.set-paused", json!({"paused": true})).await;
    let pid = Note::new("Discord", "Hold").timeout(60).send(&proxy).await;
    assert_eq!(next_update(&stream).await["popups"][0]["id"], pid);
    tokio::time::sleep(Duration::from_millis(140)).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(60), next_update(&stream))
            .await
            .is_err()
    );
    pub_ok(&hub, "notifications.set-paused", json!({"paused": false})).await;
    let pair: (u32, u32) = next_stream_item(&mut closed)
        .await
        .body()
        .deserialize()
        .unwrap();
    assert_eq!(pair, (pid, 1));
    let exp = next_update(&stream).await;
    assert!(exp["popups"] == json!([]) && exp["history"][0]["id"] == pid);
    pub_ok(&hub, "notifications.clear", json!({})).await;
    let _ = next_update(&stream).await;

    // 5. app_key derivation, atomic dismiss-popups revision CAS, and >100 batch cap.
    let id1 = Note::new("Slack", "W1")
        .hint("desktop-entry", h_str("  Slack-Work.desktop  "))
        .send(&proxy)
        .await;
    let s1 = next_update(&stream).await;
    assert_eq!(s1["popups"][0]["app_key"], "desktop:slack-work");
    let rev1 = s1["popups"][0]["revision"].as_u64().unwrap();

    let id2 = Note::new("Slack", "P1")
        .hint("desktop-entry", h_str("slack-personal"))
        .send(&proxy)
        .await;
    let s2 = next_update(&stream).await;
    assert_eq!(s2["popups"][0]["app_key"], "desktop:slack-personal");
    let rev2 = s2["popups"][0]["revision"].as_u64().unwrap();

    let id3 = Note::new("   ", "Anon").send(&proxy).await;
    let s3 = next_update(&stream).await;
    assert_eq!(s3["popups"][0]["app_key"], format!("unnamed:{id3}"));
    let rev3 = s3["popups"][0]["revision"].as_u64().unwrap();

    Note::new("Slack", "P-rep").replaces(id2).send(&proxy).await;
    let _ = next_update(&stream).await;

    let items = json!([{"id": id1, "revision": rev1}, {"id": id2, "revision": rev2}, {"id": id3, "revision": rev3}]);
    pub_ok(
        &hub,
        "notifications.dismiss-popups",
        json!({"items": items}),
    )
    .await;
    let after = next_update(&stream).await;
    assert!(after["popups"].as_array().unwrap().len() == 1 && after["popups"][0]["id"] == id2);
    assert_eq!(after["history"].as_array().unwrap().len(), 3);
    let sigs = [
        next_stream_item(&mut closed)
            .await
            .body()
            .deserialize::<(u32, u32)>()
            .unwrap(),
        next_stream_item(&mut closed)
            .await
            .body()
            .deserialize::<(u32, u32)>()
            .unwrap(),
    ];
    assert!(sigs.contains(&(id1, 2)) && sigs.contains(&(id3, 2)));

    let over: Vec<Value> = (1..=101).map(|i| json!({"id": i, "revision": 1})).collect();
    assert_eq!(
        pub_err(&hub, "notifications.dismiss-popups", json!({"items": over})).await,
        ErrorCode::InvalidParams
    );
    desktop.shutdown().await;
}

#[tokio::test]
async fn dbus_spec_archived_history_hints_and_activation_token_ordering() {
    let bus = TestBus::new();
    let client = bus.connection().await;
    let root = tempfile::tempdir().unwrap();
    let paths = paths(root.path());
    let hub = BusHub::new("test", paths.media_dir());
    let desktop = install(
        &bus,
        &hub,
        &paths,
        DesktopOptions {
            tray: false,
            xdg_data_dirs: vec![],
            ..Default::default()
        },
    );
    let (_, stream) = subscribe_ready(&hub, TOPIC).await;
    let rule = MatchRule::builder()
        .msg_type(Type::Signal)
        .interface(NAME)
        .unwrap()
        .build();
    let mut wire = MessageStream::for_match_rule(rule, &client, None)
        .await
        .unwrap();
    let proxy = dbus_proxy(&client).await;

    // 1. Archived history strips actions, isolates replaces_id, and rejects CloseNotification on closed/invalid IDs.
    let id1 = Note::new("Chat", "Expiring")
        .actions(&["default", "Open", "reply", "Reply"])
        .timeout(40)
        .send(&proxy)
        .await;
    assert_eq!(
        next_update(&stream).await["popups"][0]["actions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        next_wire(&mut wire).await,
        format!("NotificationClosed:{id1}:1")
    );
    assert_eq!(
        next_update(&stream).await["history"][0]["actions"],
        json!([])
    );
    assert_eq!(
        pub_err(
            &hub,
            "notifications.invoke-action",
            json!({"id": id1, "action_key": "default"})
        )
        .await,
        ErrorCode::NotFound
    );

    let id2 = Note::new("Chat", "Fresh")
        .replaces(id1)
        .actions(&["open", "Open"])
        .send(&proxy)
        .await;
    assert_ne!(id2, id1);
    let s2 = next_update(&stream).await;
    assert_eq!(s2["history"][1]["summary"], "Expiring");
    let rev2 = s2["popups"][0]["revision"].as_u64().unwrap();
    pub_ok(
        &hub,
        "notifications.dismiss-popups",
        json!({"items": [{"id": id2, "revision": rev2}]}),
    )
    .await;
    assert_eq!(
        next_update(&stream).await["history"][0]["actions"],
        json!([])
    );
    assert_eq!(
        next_wire(&mut wire).await,
        format!("NotificationClosed:{id2}:2")
    );

    let id3 = Note::new("Chat", "Open").replaces(id2).send(&proxy).await;
    assert_ne!(id3, id2);
    let _ = next_update(&stream).await;
    for bad in [0_u32, 999_999, id1, id2] {
        assert!(is_invalid_args(
            &proxy
                .call::<_, _, ()>("CloseNotification", &(bad,))
                .await
                .unwrap_err()
        ));
    }
    proxy
        .call::<_, _, ()>("CloseNotification", &(id3,))
        .await
        .unwrap();
    assert_eq!(
        next_update(&stream).await["history"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        next_wire(&mut wire).await,
        format!("NotificationClosed:{id3}:3")
    );
    assert!(is_invalid_args(
        &proxy
            .call::<_, _, ()>("CloseNotification", &(id3,))
            .await
            .unwrap_err()
    ));
    pub_ok(&hub, "notifications.clear", json!({})).await;
    let _ = next_update(&stream).await;

    // 2. Hints: transient (no history + revokes blob), resident (stays open), critical urgency (-1 no auto-expire).
    let tid = Note::new("OSD", "Vol")
        .body("")
        .hint("transient", h_bool(true))
        .blob()
        .timeout(40)
        .send(&proxy)
        .await;
    let tlive = next_update(&stream).await;
    assert_eq!(tlive["history"], json!([]));
    let ttok = json!({"token": tlive["popups"][0]["attachment"]["token"]});
    assert_eq!(
        next_wire(&mut wire).await,
        format!("NotificationClosed:{tid}:1")
    );
    assert_eq!(next_update(&stream).await["history"], json!([]));
    assert_eq!(
        host_err(&hub, "notifications.fetch-blob", ttok).await,
        ErrorCode::NotFound
    );

    let taid = Note::new("Alert", "Eph")
        .body("")
        .actions(&["ack", "Ack"])
        .hint("transient", h_bool(true))
        .send(&proxy)
        .await;
    let _ = next_update(&stream).await;
    pub_ok(
        &hub,
        "notifications.invoke-action",
        json!({"id": taid, "action_key": "ack"}),
    )
    .await;
    assert_eq!(
        [next_wire(&mut wire).await, next_wire(&mut wire).await],
        [
            format!("ActionInvoked:{taid}:ack"),
            format!("NotificationClosed:{taid}:2")
        ]
    );
    assert_eq!(next_update(&stream).await["history"], json!([]));

    let res_id = Note::new("Player", "Playing")
        .body("")
        .actions(&["play", "Play", "next", "Next"])
        .hint("resident", h_bool(true))
        .send(&proxy)
        .await;
    assert!(
        next_update(&stream).await["popups"][0]
            .get("desktop_entry")
            .is_none()
    );
    for (p, k) in [
        (json!({"id": res_id, "action_key": "play"}), "play"),
        (
            json!({"id": res_id, "action_key": "next", "activation_token": ""}),
            "next",
        ),
    ] {
        pub_ok(&hub, "notifications.invoke-action", p).await;
        assert_eq!(
            next_wire(&mut wire).await,
            format!("ActionInvoked:{res_id}:{k}")
        );
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(60), next_stream_item(&mut wire))
            .await
            .is_err()
    );

    let crit_id = Note::new("Power", "Crit")
        .body("")
        .hint("urgency", DbusValue::from(2_u8).try_into().unwrap())
        .timeout(-1)
        .send(&proxy)
        .await;
    assert_eq!(next_update(&stream).await["popups"][0]["urgency"], 2);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(6)).await;
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    tokio::time::resume();
    assert!(
        tokio::time::timeout(Duration::from_millis(50), next_update(&stream))
            .await
            .is_err()
    );
    proxy
        .call::<_, _, ()>("CloseNotification", &(crit_id,))
        .await
        .unwrap();
    let _ = next_update(&stream).await;
    assert_eq!(
        next_wire(&mut wire).await,
        format!("NotificationClosed:{crit_id}:3")
    );

    // 3. ActivationToken validation + strict wire order ActivationToken -> ActionInvoked -> NotificationClosed.
    let tok_id = Note::new("TG", "DM")
        .actions(&["open", "Open"])
        .hint("desktop-entry", h_str("org.telegram.desktop.desktop"))
        .send(&proxy)
        .await;
    assert_eq!(
        next_update(&stream).await["popups"][0]["desktop_entry"],
        "org.telegram.desktop.desktop"
    );
    let too_long = "t".repeat(257);
    for bad in [too_long.as_str(), "tok\nen", "tok\0en", "tok\x7fen"] {
        let p = json!({"id": tok_id, "action_key": "open", "activation_token": bad});
        assert_eq!(
            pub_err(&hub, "notifications.invoke-action", p).await,
            ErrorCode::InvalidParams
        );
    }
    let p = json!({"id": tok_id, "action_key": "open", "activation_token": "tok-notif-1"});
    pub_ok(&hub, "notifications.invoke-action", p).await;
    assert!(
        !next_update(&stream)
            .await
            .to_string()
            .contains("tok-notif-1")
    );
    assert_eq!(
        [
            next_wire(&mut wire).await,
            next_wire(&mut wire).await,
            next_wire(&mut wire).await
        ],
        [
            format!("ActivationToken:{tok_id}:tok-notif-1"),
            format!("ActionInvoked:{tok_id}:open"),
            format!("NotificationClosed:{tok_id}:2"),
        ]
    );
    desktop.shutdown().await;
}

#[tokio::test]
async fn bus_name_ownership_release_and_unavailable_session_bus() {
    let bus = TestBus::new();
    let owner = bus.connection().await;
    owner.request_name(NAME).await.unwrap();
    let dbus = DBusProxy::new(&owner).await.unwrap();
    let name = BusName::try_from(NAME).unwrap();

    let root = tempfile::tempdir().unwrap();
    let p = paths(root.path());
    let hub = BusHub::new("test", p.media_dir());
    let desktop = install(
        &bus,
        &hub,
        &p,
        DesktopOptions {
            xdg_data_dirs: vec![],
            ..Default::default()
        },
    );
    let _ = subscribe_ready(&hub, "desktop.tray").await;
    let (init, stream) = subscribe(&hub, TOPIC).await;
    assert_eq!(init["available"], false);
    assert_eq!(
        &dbus.get_name_owner(name.clone()).await.unwrap(),
        owner.unique_name().unwrap()
    );

    owner.release_name(NAME).await.unwrap();
    assert_eq!(next_update(&stream).await["available"], true);
    desktop.set_notifications(ServiceToggle::Disabled);
    assert_eq!(next_update(&stream).await["available"], false);
    assert!(!dbus.name_has_owner(name.clone()).await.unwrap());

    desktop.set_notifications(ServiceToggle::Enabled);
    assert_eq!(next_update(&stream).await["available"], true);
    desktop.shutdown().await;
    assert!(!dbus.name_has_owner(name).await.unwrap());

    // Unavailable session bus degrades D-Bus services without blocking desktop.apps.
    let off_root = tempfile::tempdir().unwrap();
    let off_p = paths(off_root.path());
    let off_hub = BusHub::new("offline", off_p.media_dir());
    let addr = format!("unix:path={}/absent.sock", off_root.path().display());
    let _off = DesktopServices::install_with_options(
        &off_hub,
        &off_p,
        DesktopOptions {
            session_bus: SessionBusAddress::Address(addr),
            xdg_data_dirs: vec![],
            ..Default::default()
        },
    );
    for topic in [TOPIC, "desktop.tray", "desktop.media"] {
        assert_eq!(subscribe(&off_hub, topic).await.0["available"], false);
    }
    let _ = subscribe_ready(&off_hub, "desktop.apps").await;
}

#[tokio::test]
async fn encrypted_notification_history_persists_across_restarts_and_syncs_dnd() {
    let bus = TestBus::new();
    let client = bus.connection().await;
    let root = tempfile::tempdir().unwrap();
    let paths = paths(root.path());
    let store = ConfigStore::new(paths.clone());
    let key: Arc<dyn z_shell_config::encrypted::KeyProvider> =
        Arc::new(MockKeyProvider::new([0x33; 32]));
    let icon_file = root.path().join("app-icon.png");
    RgbaImage::from_pixel(2, 2, Rgba([10, 200, 90, 255]))
        .save(&icon_file)
        .unwrap();

    let boot = |name: &'static str, dnd: bool| {
        let hub = BusHub::new(name, paths.media_dir());
        let opts = DesktopOptions {
            tray: false,
            xdg_data_dirs: vec![],
            initial_dnd: dnd,
            notification_persistence: HistoryPersistenceSettings {
                persist_history: true,
                max_entries: 2,
            },
            notification_key_provider: Some(key.clone()),
            ..Default::default()
        };
        let desktop = install(&bus, &hub, &paths, opts);
        (hub, desktop)
    };

    let (hub1, d1) = boot("boot-1", false);
    let (init1, s1) = subscribe(&hub1, TOPIC).await;
    wait_for_topic(init1, &s1, |s| {
        s["available"] == true && s["persistence"]["mode"] == "encrypted"
    })
    .await;
    pub_ok(&hub1, "notifications.set-dnd", json!({"dnd": true})).await;
    assert!(next_update(&s1).await["dnd"] == true && store.load_state().unwrap().dnd_enabled);

    let proxy = dbus_proxy(&client).await;
    Note::new("eph", "Transient OTP")
        .body("do-not-save")
        .hint("transient", h_bool(true))
        .send(&proxy)
        .await;
    let _ = next_update(&s1).await;
    let mut received = Vec::new();
    for summary in ["Secret 2FA 849201", "Direct message from Alice"] {
        Note::new("chat", summary)
            .icon(icon_file.to_str().unwrap())
            .body("confidential body text")
            .actions(&["reply", "Reply"])
            .blob()
            .send(&proxy)
            .await;
        received.push(
            next_update(&s1).await["history"][0]["created_at_ms"]
                .as_i64()
                .unwrap(),
        );
    }

    let enc_path = paths.notifications_history_file();
    let cipher = std::fs::read(&enc_path).unwrap();
    for secret in [b"Secret 2FA".as_slice(), b"confidential body".as_slice()] {
        assert!(!cipher.windows(secret.len()).any(|w| w == secret));
    }
    d1.shutdown().await;

    let (hub2, d2) = boot("boot-2", store.load_state().unwrap().dnd_enabled);
    let (init2, s2) = subscribe(&hub2, TOPIC).await;
    let snap2 = wait_for_topic(init2, &s2, |s| {
        s["available"] == true
            && s["persistence"]["mode"] == "encrypted"
            && s["history"].as_array().is_some_and(|h| !h.is_empty())
    })
    .await;
    assert!(snap2["dnd"] == true && snap2["popups"] == json!([]));
    let restored = snap2["history"].as_array().unwrap();
    assert!(
        restored.len() == 2
            && restored[0]["summary"] == "Direct message from Alice"
            && restored[1]["summary"] == "Secret 2FA 849201"
    );
    for (item, created) in restored.iter().zip(received.into_iter().rev()) {
        assert_eq!(item["created_at_ms"], created);
        assert!(
            item["actions"] == json!([])
                && item["attachment"].is_null()
                && item["icon"]["kind"] == "runtime_path"
        );
    }

    d2.apply_notification_persistence_settings(HistoryPersistenceSettings {
        persist_history: false,
        max_entries: 2,
    })
    .await;
    assert_eq!(next_update(&s2).await["persistence"]["mode"], "memory_only");
    assert!(!Path::new(&enc_path).exists());
    d2.shutdown().await;

    let (legacy, _) = EncryptedSnapshotStore::open(
        &enc_path,
        SnapshotSpec {
            header: NOTIFICATION_SNAPSHOT_HEADER,
            max_plaintext_bytes: 2 * 1024 * 1024,
        },
        key.as_ref(),
    )
    .await
    .unwrap();
    legacy
        .save(
            br#"{"version":1,"next_id":3,"entries":[
        {"id":2,"app_name":"Chat","summary":"Legacy","body":"","urgency":1},
        {"id":1,"app_name":"Chat","summary":"Invalid","body":"","urgency":1,"created_at_ms":-1}
    ]}"#,
        )
        .unwrap();
    let (hub3, d3) = boot("boot-3", false);
    let (init3, s3) = subscribe(&hub3, TOPIC).await;
    let snap3 = wait_for_topic(init3, &s3, |s| {
        s["history"].as_array().is_some_and(|h| h.len() == 2)
    })
    .await;
    assert_eq!(snap3["history"][0]["summary"], "Legacy");
    for item in snap3["history"].as_array().unwrap() {
        assert_eq!(item["created_at_ms"], 0);
    }
    d3.shutdown().await;
}
