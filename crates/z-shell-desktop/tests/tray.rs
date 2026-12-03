mod common;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{
    TIMEOUT, TestBus, host_err, host_ok, next_stream_item, paths, pub_err, pub_ok, subscribe,
    subscribe_ready, wait_for_topic,
};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use z_shell_bus::BusHub;
use z_shell_desktop::{DesktopHandle, DesktopOptions, DesktopServices, SessionBusAddress};
use z_shell_protocol::ErrorCode;
use zbus::fdo::DBusProxy;
use zbus::zvariant::{ObjectPath, OwnedValue, Structure, Value as DbusValue};
use zbus::{Connection, Proxy, proxy::CacheProperties};

const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const WATCHER_PATH: &str = "/StatusNotifierWatcher";
const ITEM_IFACE: &str = "org.kde.StatusNotifierItem";
const ITEM: &str = "org.example.TrayItem";
const ITEM_ID: &str = "org.example.TrayItem/StatusNotifierItem";
const MENU: &str = "/Menu";

type Layout = (i32, HashMap<String, OwnedValue>, Vec<OwnedValue>);
type TokenHold = (oneshot::Sender<()>, oneshot::Receiver<()>);

#[derive(Debug, PartialEq, Eq)]
enum Call {
    Token(String),
    Activate(i32, i32),
    ContextMenu(i32, i32),
    AboutToShow(i32),
    MenuEvent(i32, String, u32),
}

#[derive(Clone, Copy)]
enum ActivateMode {
    Normal,
    UnknownMethod,
    UnknownObject,
    Hang,
}

struct MockSni {
    title: &'static str,
    menu_path: &'static str,
    alternate: Arc<AtomicBool>,
    activate_mode: Arc<Mutex<ActivateMode>>,
    supports_token: bool,
    hold_next_token: Mutex<Option<TokenHold>>,
    calls: mpsc::UnboundedSender<Call>,
}

impl MockSni {
    fn new(calls: mpsc::UnboundedSender<Call>) -> Self {
        Self {
            title: "Working item",
            menu_path: MENU,
            alternate: Arc::new(AtomicBool::new(false)),
            activate_mode: Arc::new(Mutex::new(ActivateMode::Normal)),
            supports_token: false,
            hold_next_token: Mutex::new(None),
            calls,
        }
    }
}

#[zbus::interface(name = "org.kde.StatusNotifierItem")]
impl MockSni {
    #[zbus(property)]
    fn title(&self) -> &str {
        self.title
    }
    #[zbus(property)]
    fn item_is_menu(&self) -> bool {
        false
    }
    #[zbus(property)]
    fn icon_name(&self) -> &str {
        "/missing/icon.png"
    }
    #[zbus(property)]
    fn icon_pixmap(&self) -> Vec<(i32, i32, Vec<u8>)> {
        let px = if self.alternate.load(Ordering::Relaxed) {
            [0xff, 0x30, 0x20, 0x10]
        } else {
            [0x80, 0x12, 0x34, 0x56]
        };
        vec![(32, 32, vec![0]), (1, 1, px.to_vec())]
    }
    #[zbus(property)]
    fn menu(&self) -> ObjectPath<'_> {
        ObjectPath::try_from(self.menu_path).unwrap()
    }

    #[zbus(name = "ProvideXdgActivationToken")]
    async fn provide_xdg_activation_token(&self, token: String) -> zbus::fdo::Result<()> {
        if !self.supports_token {
            return Err(zbus::fdo::Error::UnknownMethod(
                "no activation token".into(),
            ));
        }
        self.calls.send(Call::Token(token)).unwrap();
        let hold = self.hold_next_token.lock().unwrap().take();
        if let Some((entered, release)) = hold {
            let _ = entered.send(());
            let _ = release.await;
        }
        Ok(())
    }

    async fn activate(&self, x: i32, y: i32) -> zbus::fdo::Result<()> {
        let mode = *self.activate_mode.lock().unwrap();
        match mode {
            ActivateMode::Normal => {
                self.calls.send(Call::Activate(x, y)).unwrap();
                Ok(())
            }
            ActivateMode::UnknownMethod => {
                Err(zbus::fdo::Error::UnknownMethod("unimplemented".into()))
            }
            ActivateMode::UnknownObject => Err(zbus::fdo::Error::UnknownObject("vanished".into())),
            ActivateMode::Hang => std::future::pending::<zbus::fdo::Result<()>>().await,
        }
    }

    fn context_menu(&self, x: i32, y: i32) {
        self.calls.send(Call::ContextMenu(x, y)).unwrap();
    }
}

enum MenuKind {
    Static {
        id: i32,
        label: &'static str,
    },
    Lazy {
        root_opened: Arc<AtomicBool>,
        submenu_opened: Arc<AtomicBool>,
        hang: Arc<AtomicBool>,
    },
}

struct MockMenu {
    kind: MenuKind,
    calls: mpsc::UnboundedSender<Call>,
}

fn node(id: i32, props: &[(&str, &str)], children: Vec<OwnedValue>) -> OwnedValue {
    let map: HashMap<&str, DbusValue<'_>> = props
        .iter()
        .map(|&(k, v)| (k, DbusValue::from(v)))
        .collect();
    OwnedValue::try_from(DbusValue::from(Structure::from((id, map, children)))).unwrap()
}

#[zbus::interface(name = "com.canonical.dbusmenu")]
impl MockMenu {
    async fn get_layout(&self, parent: i32, depth: i32, properties: Vec<String>) -> (u32, Layout) {
        assert_eq!(parent, 0);
        match &self.kind {
            MenuKind::Static { id, label } => {
                assert!(depth > 0);
                (
                    1,
                    (
                        0,
                        HashMap::new(),
                        vec![node(*id, &[("label", *label)], vec![])],
                    ),
                )
            }
            MenuKind::Lazy {
                root_opened,
                submenu_opened,
                hang,
            } => {
                if hang.load(Ordering::Relaxed) {
                    std::future::pending::<()>().await;
                }
                assert!(
                    properties.iter().any(|p| p == "children-display")
                        && properties.iter().any(|p| p == "disposition")
                );
                if !root_opened.load(Ordering::Relaxed) {
                    return (1, (0, HashMap::new(), vec![]));
                }
                let sub = submenu_opened.load(Ordering::Relaxed);
                let sub_kids = if sub {
                    vec![node(11, &[("label", "Sub__Leaf")], vec![])]
                } else {
                    vec![]
                };
                let recent = node(
                    10,
                    &[("label", "_Recent"), ("children-display", "submenu")],
                    sub_kids,
                );
                let quit = node(
                    20,
                    &[("label", "Foo__Bar _Quit"), ("disposition", "warning")],
                    vec![],
                );
                (
                    if sub { 3 } else { 2 },
                    (0, HashMap::new(), vec![recent, quit]),
                )
            }
        }
    }

    async fn about_to_show(&self, id: i32) -> bool {
        let MenuKind::Lazy {
            root_opened,
            submenu_opened,
            hang,
        } = &self.kind
        else {
            return false;
        };
        if hang.load(Ordering::Relaxed) {
            std::future::pending::<()>().await;
        }
        self.calls.send(Call::AboutToShow(id)).unwrap();
        match id {
            0 => !root_opened.swap(true, Ordering::Relaxed),
            10 => !submenu_opened.swap(true, Ordering::Relaxed),
            _ => false,
        }
    }

    async fn event(&self, id: i32, event_id: String, _data: OwnedValue, timestamp: u32) {
        if let MenuKind::Lazy { hang, .. } = &self.kind
            && hang.load(Ordering::Relaxed)
        {
            std::future::pending::<()>().await;
        }
        self.calls
            .send(Call::MenuEvent(id, event_id, timestamp))
            .unwrap();
    }
}

struct OddItem {
    file_icon: Arc<AtomicBool>,
    icon_path: String,
}
#[zbus::interface(name = "org.kde.StatusNotifierItem")]
impl OddItem {
    #[zbus(property)]
    fn title(&self) -> &str {
        "Odd item"
    }
    #[zbus(property)]
    fn status(&self) -> u32 {
        123
    }
    #[zbus(property)]
    fn icon_name(&self) -> &str {
        if self.file_icon.load(Ordering::Relaxed) {
            &self.icon_path
        } else {
            "network-wireless"
        }
    }
    #[zbus(property)]
    fn menu(&self) -> &str {
        "/BrokenMenu"
    }
}

struct BrokenMenu(mpsc::UnboundedSender<()>);
#[zbus::interface(name = "com.canonical.dbusmenu")]
impl BrokenMenu {
    fn get_layout(&self, _p: i32, _d: i32, _props: Vec<String>) -> &'static str {
        self.0.send(()).unwrap();
        "not a layout"
    }
}

fn item<'a>(snap: &'a Value, id: &str) -> Option<&'a Value> {
    snap["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == id)
}
async fn recv<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> T {
    tokio::time::timeout(TIMEOUT, rx.recv())
        .await
        .unwrap()
        .unwrap()
}
async fn assert_sig(s: &mut zbus::proxy::SignalStream<'_>, id: &str) {
    assert_eq!(
        next_stream_item(s)
            .await
            .body()
            .deserialize::<String>()
            .unwrap(),
        id
    );
}
async fn reg_item(conn: &Connection, arg: &str) {
    conn.call_method(
        Some(WATCHER),
        WATCHER_PATH,
        Some(WATCHER),
        "RegisterStatusNotifierItem",
        &(arg,),
    )
    .await
    .unwrap();
}
async fn mount(conn: &Connection, name: &str, sni: MockSni, menu_path: &str, menu: MockMenu) {
    conn.object_server()
        .at("/StatusNotifierItem", sni)
        .await
        .unwrap();
    conn.object_server().at(menu_path, menu).await.unwrap();
    conn.request_name(name).await.unwrap();
}
async fn mount_standard(conn: &Connection, alt: Arc<AtomicBool>, tx: mpsc::UnboundedSender<Call>) {
    let mut sni = MockSni::new(tx.clone());
    sni.alternate = alt;
    mount(
        conn,
        ITEM,
        sni,
        MENU,
        MockMenu {
            kind: MenuKind::Static {
                id: 42,
                label: "_Open",
            },
            calls: tx,
        },
    )
    .await;
}
fn install_tray(
    hub: &BusHub,
    p: &z_shell_config::ShellPaths,
    session: &TestBus,
    xdg: Vec<std::path::PathBuf>,
) -> DesktopHandle {
    DesktopServices::install_with_options(
        hub,
        p,
        DesktopOptions {
            session_bus: SessionBusAddress::Address(session.address().into()),
            tray: true,
            notifications: false,
            xdg_data_dirs: xdg,
            ..Default::default()
        },
    )
}

#[tokio::test]
async fn registered_items_route_actions_and_revoke_pixmaps_without_trusting_menu_replies() {
    let session = TestBus::new();
    let (app, odd) = (session.connection().await, session.connection().await);
    let dir = tempfile::tempdir().unwrap();
    let paths = paths(dir.path());
    let hub = BusHub::new("tray-test", paths.media_dir());
    let (actions, mut calls) = mpsc::unbounded_channel();
    let (broken_tx, mut broken_rx) = mpsc::unbounded_channel();
    let alternate = Arc::new(AtomicBool::new(false));
    mount_standard(&app, Arc::clone(&alternate), actions).await;

    let icon_path = dir.path().join("odd.png");
    image::RgbaImage::from_pixel(1, 1, image::Rgba([0xff, 0, 0, 0xff]))
        .save(&icon_path)
        .unwrap();
    let file_icon = Arc::new(AtomicBool::new(false));
    odd.object_server()
        .at(
            "/Odd",
            OddItem {
                file_icon: Arc::clone(&file_icon),
                icon_path: icon_path.to_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    odd.object_server()
        .at("/BrokenMenu", BrokenMenu(broken_tx))
        .await
        .unwrap();

    let desktop = install_tray(&hub, &paths, &session, vec![dir.path().join("data")]);
    let (snap, out) = subscribe_ready(&hub, "desktop.tray").await;
    let watcher: Proxy<'_> = zbus::proxy::Builder::new(&app)
        .destination(WATCHER)
        .unwrap()
        .path(WATCHER_PATH)
        .unwrap()
        .interface(WATCHER)
        .unwrap()
        .cache_properties(CacheProperties::No)
        .build()
        .await
        .unwrap();
    assert!(
        watcher
            .get_property::<bool>("IsStatusNotifierHostRegistered")
            .await
            .unwrap()
    );
    assert_eq!(
        watcher
            .get_property::<i32>("ProtocolVersion")
            .await
            .unwrap(),
        0
    );
    let mut reg = watcher
        .receive_signal("StatusNotifierItemRegistered")
        .await
        .unwrap();
    let mut unreg = watcher
        .receive_signal("StatusNotifierItemUnregistered")
        .await
        .unwrap();

    let odd_id = format!("{}/Odd", odd.unique_name().unwrap());
    reg_item(&odd, "/Odd").await;
    assert_sig(&mut reg, &odd_id).await;
    recv(&mut broken_rx).await;
    reg_item(&app, ITEM).await;
    assert_sig(&mut reg, ITEM_ID).await;
    let ids = watcher
        .get_property::<Vec<String>>("RegisteredStatusNotifierItems")
        .await
        .unwrap();
    assert!(ids.len() == 2 && ids.contains(&odd_id) && ids.iter().any(|i| i == ITEM_ID));

    let snap = wait_for_topic(snap, &out, |s| {
        item(s, ITEM_ID).is_some_and(|e| e["menu"]["root"]["children"][0]["id"] == 42)
    })
    .await;
    let odd_e = item(&snap, &odd_id).unwrap();
    assert!(
        odd_e["title"] == "Odd item"
            && odd_e["icon_name"] == "network-wireless"
            && odd_e["has_menu"] == true
            && odd_e["menu"].is_null()
    );

    let entry = item(&snap, ITEM_ID).unwrap();
    assert!(
        entry["menu"]["root"]["children"][0]["label"] == "Open"
            && entry["menu"]["root"]["children"][0]["is_submenu"] == false
    );
    let icon = &entry["icon"];
    assert!(icon["kind"] == "blob_handle" && icon.get("bytes").is_none());
    let token = icon["token"].as_str().unwrap().to_owned();
    assert_eq!(
        pub_err(&hub, "tray.fetch-blob", json!({"token": token})).await,
        ErrorCode::PermissionDenied
    );
    let reply = host_ok(&hub, "tray.fetch-blob", json!({"token": token})).await;
    let bytes: Vec<u8> = serde_json::from_value(reply["bytes"].clone()).unwrap();
    assert!(reply["mime"] == "image/png" && icon["byte_len"] == bytes.len());
    assert_eq!(
        image::load_from_memory(&bytes)
            .unwrap()
            .into_rgba8()
            .as_raw(),
        &[0x12, 0x34, 0x56, 0x80]
    );

    for (cmd, params, exp) in [
        (
            "tray.activate",
            json!({"id": ITEM_ID, "x": 11, "y": 22}),
            Call::Activate(11, 22),
        ),
        (
            "tray.context-menu",
            json!({"id": ITEM_ID}),
            Call::ContextMenu(0, 0),
        ),
        (
            "tray.menu-item",
            json!({"id": ITEM_ID, "menu_id": 42, "timestamp": 17}),
            Call::MenuEvent(42, "clicked".into(), 17),
        ),
    ] {
        pub_ok(&hub, cmd, params).await;
        assert_eq!(recv(&mut calls).await, exp);
    }
    assert_eq!(
        pub_err(
            &hub,
            "tray.menu-item",
            json!({"id": ITEM_ID, "menu_id": 999})
        )
        .await,
        ErrorCode::NotFound
    );

    file_icon.store(true, Ordering::Relaxed);
    odd.emit_signal(None::<&str>, "/Odd", ITEM_IFACE, "NewIcon", &())
        .await
        .unwrap();
    let snap = wait_for_topic(snap, &out, |s| {
        item(s, &odd_id).is_some_and(|e| e["icon"]["kind"] == "runtime_path")
    })
    .await;
    let cached = item(&snap, &odd_id).unwrap()["icon"]["path"]
        .as_str()
        .unwrap();
    assert!(
        std::path::Path::new(cached).starts_with(paths.media_dir())
            && std::fs::read(cached).unwrap() == std::fs::read(icon_path).unwrap()
    );

    alternate.store(true, Ordering::Relaxed);
    app.emit_signal(
        None::<&str>,
        "/StatusNotifierItem",
        ITEM_IFACE,
        "NewIcon",
        &(),
    )
    .await
    .unwrap();
    let snap = wait_for_topic(snap, &out, |s| {
        item(s, ITEM_ID)
            .and_then(|e| e["icon"]["token"].as_str())
            .is_some_and(|t| t != token)
    })
    .await;
    let tok2 = item(&snap, ITEM_ID).unwrap()["icon"]["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        host_err(&hub, "tray.fetch-blob", json!({"token": token})).await,
        ErrorCode::NotFound
    );

    assert!(app.release_name(ITEM).await.unwrap());
    assert_sig(&mut unreg, ITEM_ID).await;
    let snap = wait_for_topic(snap, &out, |s| item(s, ITEM_ID).is_none()).await;
    assert_eq!(
        host_err(&hub, "tray.fetch-blob", json!({"token": tok2})).await,
        ErrorCode::NotFound
    );
    odd.close().await.unwrap();
    assert_sig(&mut unreg, &odd_id).await;
    let snap = wait_for_topic(snap, &out, |s| item(s, &odd_id).is_none()).await;

    desktop.shutdown().await;
    wait_for_topic(snap, &out, |s| s["available"] == false).await;
    assert!(
        !DBusProxy::new(&app)
            .await
            .unwrap()
            .name_has_owner(WATCHER.try_into().unwrap())
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn lazy_menus_submenus_mnemonics_timeout_preservation_and_activate_fallback() {
    let session = TestBus::new();
    let (lazy_conn, healthy_conn) = (session.connection().await, session.connection().await);
    let dir = tempfile::tempdir().unwrap();
    let paths = paths(dir.path());
    let hub = BusHub::new("tray-lazy-test", paths.media_dir());

    let (root_open, sub_open, hang_menu) = (
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
    );
    let mode = Arc::new(Mutex::new(ActivateMode::UnknownMethod));
    let (menu_tx, mut menu_rx) = mpsc::unbounded_channel();
    let (ok_tx, mut ok_rx) = mpsc::unbounded_channel();

    let mut lazy = MockSni::new(menu_tx.clone());
    lazy.title = "Lazy Electron App";
    lazy.menu_path = "/LazyMenu";
    lazy.activate_mode = Arc::clone(&mode);
    mount(
        &lazy_conn,
        "org.example.LazyApp",
        lazy,
        "/LazyMenu",
        MockMenu {
            kind: MenuKind::Lazy {
                root_opened: root_open,
                submenu_opened: sub_open,
                hang: Arc::clone(&hang_menu),
            },
            calls: menu_tx,
        },
    )
    .await;
    mount_standard(&healthy_conn, Arc::new(AtomicBool::new(false)), ok_tx).await;

    let desktop = install_tray(&hub, &paths, &session, vec![]);
    let (snap, out) = subscribe_ready(&hub, "desktop.tray").await;
    reg_item(&lazy_conn, "org.example.LazyApp").await;
    reg_item(&healthy_conn, ITEM).await;

    let lazy_id = "org.example.LazyApp/StatusNotifierItem";
    let snap = wait_for_topic(snap, &out, |s| {
        item(s, lazy_id)
            .is_some_and(|e| e["has_menu"] == true && e["menu"]["root"]["children"] == json!([]))
            && item(s, ITEM_ID).is_some()
    })
    .await;

    assert_eq!(
        pub_ok(&hub, "tray.activate", json!({"id": lazy_id})).await["fallback_menu"],
        true
    );
    pub_ok(&hub, "tray.prepare-menu", json!({"id": lazy_id})).await;
    let evs: Vec<_> = std::iter::from_fn(|| menu_rx.try_recv().ok()).collect();
    assert!(
        evs.iter()
            .any(|e| matches!(e, Call::MenuEvent(0, s, _) if s == "opened"))
            && evs.contains(&Call::AboutToShow(0))
    );

    let snap = wait_for_topic(snap, &out, |s| {
        item(s, lazy_id).is_some_and(|e| {
            e["menu"]["root"]["children"]
                .as_array()
                .is_some_and(|c| c.len() == 2)
        })
    })
    .await;
    let kids = &item(&snap, lazy_id).unwrap()["menu"]["root"]["children"];
    assert!(
        kids[0]["label"] == "Recent"
            && kids[0]["is_submenu"] == true
            && kids[0]["children_display"] == "submenu"
    );
    assert!(kids[1]["label"] == "Foo_Bar Quit" && kids[1]["disposition"] == "warning");

    pub_ok(
        &hub,
        "tray.prepare-menu",
        json!({"id": lazy_id, "menu_id": 10}),
    )
    .await;
    let snap = wait_for_topic(snap, &out, |s| {
        item(s, lazy_id)
            .is_some_and(|e| e["menu"]["root"]["children"][0]["children"][0]["id"] == 11)
    })
    .await;
    assert_eq!(
        item(&snap, lazy_id).unwrap()["menu"]["root"]["children"][0]["children"][0]["label"],
        "Sub_Leaf"
    );
    pub_ok(
        &hub,
        "tray.menu-item",
        json!({"id": lazy_id, "menu_id": 11, "timestamp": 42}),
    )
    .await;
    pub_ok(&hub, "tray.close-menu", json!({"id": lazy_id})).await;
    assert!(
        std::iter::from_fn(|| menu_rx.try_recv().ok())
            .any(|e| matches!(e, Call::MenuEvent(0, ref s, _) if s == "closed"))
    );

    // Hung tray app: prepare-menu timeout doesn't block sibling items or wipe cached menu; Activate timeout never falls back.
    hang_menu.store(true, Ordering::Relaxed);
    *mode.lock().unwrap() = ActivateMode::Hang;
    let (hung_code, ()) = tokio::join!(
        pub_err(&hub, "tray.prepare-menu", json!({"id": lazy_id})),
        async {
            let res = tokio::time::timeout(
                Duration::from_millis(500),
                pub_ok(&hub, "tray.activate", json!({"id": ITEM_ID})),
            )
            .await
            .unwrap();
            assert!(
                res["fallback_menu"] == false && recv(&mut ok_rx).await == Call::Activate(0, 0)
            );
        }
    );
    assert_eq!(hung_code, ErrorCode::Timeout);
    lazy_conn
        .emit_signal(
            None::<&str>,
            "/LazyMenu",
            "com.canonical.dbusmenu",
            "LayoutUpdated",
            &(4_u32, 0_i32),
        )
        .await
        .unwrap();
    assert_ne!(
        pub_err(&hub, "tray.activate", json!({"id": lazy_id})).await,
        ErrorCode::NotFound
    );

    let (latest, _) = subscribe(&hub, "desktop.tray").await;
    assert_eq!(
        item(&latest, lazy_id).unwrap()["menu"]["root"]["children"][0]["children"][0]["label"],
        "Sub_Leaf"
    );
    desktop.shutdown().await;
}

#[tokio::test]
async fn tray_activation_tokens_validate_precede_actions_and_ignore_legacy_unknown_method() {
    let session = TestBus::new();
    let (modern_conn, legacy_conn) = (session.connection().await, session.connection().await);
    let dir = tempfile::tempdir().unwrap();
    let paths = paths(dir.path());
    let hub = BusHub::new("tray-token-test", paths.media_dir());

    let (mod_tx, mut mod_rx) = mpsc::unbounded_channel();
    let (leg_tx, mut leg_rx) = mpsc::unbounded_channel();
    let (entered_tx, entered_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let mod_mode = Arc::new(Mutex::new(ActivateMode::Normal));

    let mut modern = MockSni::new(mod_tx.clone());
    modern.title = "Telegram";
    modern.menu_path = "/TokenMenu";
    modern.activate_mode = Arc::clone(&mod_mode);
    modern.supports_token = true;
    modern.hold_next_token = Mutex::new(Some((entered_tx, release_rx)));
    mount(
        &modern_conn,
        "org.example.ModernTray",
        modern,
        "/TokenMenu",
        MockMenu {
            kind: MenuKind::Static {
                id: 77,
                label: "Show",
            },
            calls: mod_tx,
        },
    )
    .await;
    mount_standard(&legacy_conn, Arc::new(AtomicBool::new(false)), leg_tx).await;

    let desktop = install_tray(&hub, &paths, &session, vec![]);
    let (snap, out) = subscribe_ready(&hub, "desktop.tray").await;
    reg_item(&modern_conn, "org.example.ModernTray").await;
    reg_item(&legacy_conn, ITEM).await;

    let mid = "org.example.ModernTray/StatusNotifierItem";
    wait_for_topic(snap, &out, |s| {
        item(s, mid).is_some_and(|e| e["menu"]["root"]["children"][0]["id"] == 77)
            && item(s, ITEM_ID).is_some_and(|e| e["menu"]["root"]["children"][0]["id"] == 42)
    })
    .await;

    let too_long = "t".repeat(257);
    for bad in [too_long.as_str(), "tok\nen", "tok\0en", "tok\x7fen"] {
        assert_eq!(
            pub_err(
                &hub,
                "tray.activate",
                json!({"id": mid, "activation_token": bad})
            )
            .await,
            ErrorCode::InvalidParams
        );
        assert_eq!(
            pub_err(
                &hub,
                "tray.menu-item",
                json!({"id": mid, "menu_id": 77, "activation_token": bad})
            )
            .await,
            ErrorCode::InvalidParams
        );
    }

    let (h1, h2) = (hub.clone(), hub.clone());
    let t1 = tokio::spawn(async move {
        pub_ok(&h1, "tray.menu-item", json!({"id": mid, "menu_id": 77, "timestamp": 101, "activation_token": "tok-tray-pipelined"})).await
    });
    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .unwrap()
        .unwrap();
    let t2 = tokio::spawn(async move {
        pub_ok(
            &h2,
            "tray.close-menu",
            json!({"id": mid, "menu_id": 0, "timestamp": 102}),
        )
        .await
    });
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    let _ = release_tx.send(());
    t1.await.unwrap();
    t2.await.unwrap();
    assert_eq!(
        [
            recv(&mut mod_rx).await,
            recv(&mut mod_rx).await,
            recv(&mut mod_rx).await
        ],
        [
            Call::Token("tok-tray-pipelined".into()),
            Call::MenuEvent(77, "clicked".into(), 101),
            Call::MenuEvent(0, "closed".into(), 102)
        ]
    );

    pub_ok(
        &hub,
        "tray.activate",
        json!({"id": mid, "x": 14, "y": 28, "activation_token": "tok-tray-act-1"}),
    )
    .await;
    assert_eq!(
        [recv(&mut mod_rx).await, recv(&mut mod_rx).await],
        [Call::Token("tok-tray-act-1".into()), Call::Activate(14, 28)]
    );
    pub_ok(
        &hub,
        "tray.activate",
        json!({"id": mid, "x": 1, "y": 2, "activation_token": ""}),
    )
    .await;
    assert_eq!(recv(&mut mod_rx).await, Call::Activate(1, 2));

    *mod_mode.lock().unwrap() = ActivateMode::UnknownObject;
    assert_eq!(
        pub_err(&hub, "tray.activate", json!({"id": mid, "x": 3, "y": 4})).await,
        ErrorCode::Internal
    );

    pub_ok(
        &hub,
        "tray.activate",
        json!({"id": ITEM_ID, "x": 7, "y": 8, "activation_token": "tok-legacy-act"}),
    )
    .await;
    assert_eq!(recv(&mut leg_rx).await, Call::Activate(7, 8));
    pub_ok(&hub, "tray.menu-item", json!({"id": ITEM_ID, "menu_id": 42, "timestamp": 55, "activation_token": "tok-legacy-menu"})).await;
    assert_eq!(
        recv(&mut leg_rx).await,
        Call::MenuEvent(42, "clicked".into(), 55)
    );

    desktop.shutdown().await;
}
