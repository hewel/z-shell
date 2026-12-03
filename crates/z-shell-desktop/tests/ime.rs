mod common;

use std::sync::{Arc, Mutex};

use common::{
    TIMEOUT, TestBus, host_ok, next_stream_item, next_topic_update, paths, pub_err, pub_ok,
    subscribe, subscribe_ready, wait_update,
};
use serde_json::json;
use tokio::sync::mpsc;
use tokio::time::timeout;
use z_shell_bus::BusHub;
use z_shell_config::{CandidateLayout, ImeMode, ImeSettings};
use z_shell_desktop::{
    DesktopHandle, DesktopOptions, DesktopServices, ImeLockState, SessionBusAddress,
};
use z_shell_protocol::ErrorCode;
use zbus::fdo::{DBusProxy, MonitoringProxy, RequestNameFlags, RequestNameReply};
use zbus::{Connection, MatchRule, Message, MessageStream};

const STATUS: &str = "desktop.ime";
const PANEL: &str = "desktop.ime.panel";
const FCITX: &str = "org.fcitx.Fcitx5";
const CONTROLLER: &str = "org.fcitx.Fcitx.Controller1";
const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const IM: &str = "org.kde.kimpanel.inputmethod";
const PANELS: &str = "org.kde.impanel";
const PANELS2: &str = "org.kde.impanel2";
const PATH: &str = "/org/kde/impanel";

struct Controller {
    current: Arc<Mutex<&'static str>>,
    actions: mpsc::UnboundedSender<String>,
}

#[zbus::interface(name = "org.fcitx.Fcitx.Controller1")]
impl Controller {
    fn state(&self) -> i32 {
        if self.current_input_method() == "pinyin" {
            2
        } else {
            1
        }
    }
    fn current_input_method(&self) -> &str {
        *self.current.lock().unwrap()
    }

    #[zbus(out_args(
        "unique_name",
        "name",
        "native_name",
        "icon",
        "label",
        "language",
        "configurable"
    ))]
    fn current_input_method_info(
        &self,
    ) -> zbus::fdo::Result<(&str, &str, &str, &str, &str, &str, bool)> {
        match self.current_input_method() {
            "pinyin" => Ok((
                "pinyin",
                "Pinyin",
                "拼音",
                "fcitx-pinyin",
                "拼音",
                "zh",
                true,
            )),
            "keyboard-us" => Ok((
                "keyboard-us",
                "English",
                "English",
                "input-keyboard",
                "ENG",
                "en",
                false,
            )),
            _ => Err(zbus::fdo::Error::UnknownMethod("legacy controller".into())),
        }
    }

    fn current_input_method_group(&self) -> &str {
        "Default"
    }
    #[zbus(out_args("default_layout", "entries"))]
    fn input_method_group_info(&self, group: &str) -> (&str, Vec<(&str, &str)>) {
        assert_eq!(group, "Default");
        ("us", vec![("keyboard-us", "us"), ("pinyin", "")])
    }
    fn toggle(&self) {
        self.actions.send("toggle".into()).unwrap();
    }
    #[zbus(name = "SetCurrentIM")]
    fn set_current_im(&self, unique_name: &str) {
        self.actions.send(unique_name.into()).unwrap();
    }
}

struct TrayItem;
#[zbus::interface(name = "org.kde.StatusNotifierItem")]
impl TrayItem {
    #[zbus(property)]
    fn id(&self) -> &str {
        "fcitx5"
    }
    #[zbus(property)]
    fn title(&self) -> &str {
        "Fcitx5"
    }
}

struct Fixture {
    session: TestBus,
    hub: BusHub,
    _dir: tempfile::TempDir,
    paths: z_shell_config::ShellPaths,
}

impl Fixture {
    fn new() -> Self {
        let session = TestBus::new();
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let hub = BusHub::new("ime-test", paths.media_dir());
        Self {
            session,
            hub,
            _dir: dir,
            paths,
        }
    }
    fn install(&self, mode: ImeMode) -> DesktopHandle {
        DesktopServices::install_with_options(
            &self.hub,
            &self.paths,
            DesktopOptions {
                session_bus: SessionBusAddress::Address(self.session.address().into()),
                notifications: false,
                ime: ImeSettings {
                    mode,
                    ..Default::default()
                },
                xdg_data_dirs: vec![],
                ..Default::default()
            },
        )
    }
}

async fn signal<T: serde::Serialize + zbus::zvariant::DynamicType>(
    app: &Connection,
    path: &str,
    iface: &str,
    member: &str,
    body: &T,
) {
    app.emit_signal(None::<&str>, path, iface, member, body)
        .await
        .unwrap();
}
async fn input<T: serde::Serialize + zbus::zvariant::DynamicType>(
    app: &Connection,
    member: &str,
    body: &T,
) {
    signal(app, "/kimpanel", IM, member, body).await;
}
async fn method<T: serde::Serialize + zbus::zvariant::DynamicType>(
    app: &Connection,
    member: &str,
    body: &T,
) {
    app.call_method(Some(PANELS), PATH, Some(PANELS2), member, body)
        .await
        .unwrap();
}
async fn signals(connection: &Connection) -> MessageStream {
    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .path(PATH)
        .unwrap()
        .build();
    MessageStream::for_match_rule(rule, connection, None)
        .await
        .unwrap()
}
async fn next_signal(stream: &mut MessageStream, member: &str, iface: &str) -> Message {
    let msg = next_stream_item(stream).await.unwrap();
    assert!(
        msg.header().member().unwrap().as_str() == member
            && msg.header().interface().unwrap().as_str() == iface
    );
    msg
}
async fn has_owner(dbus: &DBusProxy<'_>, name: &'static str) -> bool {
    dbus.name_has_owner(name.try_into().unwrap()).await.unwrap()
}

#[tokio::test]
async fn indicator_tracks_controller_via_tray_and_group_signals_without_claiming_panel() {
    let f = Fixture::new();
    let app = f.session.connection().await;
    let dbus = DBusProxy::new(&app).await.unwrap();
    let current = Arc::new(Mutex::new("keyboard-us"));
    let (actions, mut observed) = mpsc::unbounded_channel();
    app.object_server()
        .at(
            "/controller",
            Controller {
                current: current.clone(),
                actions,
            },
        )
        .await
        .unwrap();
    app.object_server()
        .at("/StatusNotifierItem", TrayItem)
        .await
        .unwrap();

    let desktop = f.install(ImeMode::IndicatorOnly);
    let (_, status) = subscribe(&f.hub, STATUS).await;
    let _ = subscribe_ready(&f.hub, "desktop.tray").await;

    app.request_name(FCITX).await.unwrap();
    let base = wait_update(&status, |s| s["available"] == true).await;
    assert!(
        base.source_baseline
            && base.data["active_im"]["short_label"] == "EN"
            && base.data["enabled"] == false
    );
    assert_eq!(base.data["group_ims"][0]["layout"], "us");
    assert!(
        base.data["group_ims"]
            .as_array()
            .unwrap()
            .iter()
            .any(|im| im["unique_name"] == "pinyin")
    );
    assert!(!has_owner(&dbus, PANELS).await);

    *current.lock().unwrap() = "pinyin";
    app.call_method(
        Some(WATCHER),
        "/StatusNotifierWatcher",
        Some(WATCHER),
        "RegisterStatusNotifierItem",
        &("/StatusNotifierItem",),
    )
    .await
    .unwrap();
    let ch = wait_update(&status, |s| s["active_im"]["unique_name"] == "pinyin").await;
    assert!(
        !ch.source_baseline
            && ch.data["enabled"] == true
            && ch.data["active_im"]["short_label"] == "拼"
    );

    *current.lock().unwrap() = "keyboard-us";
    signal(
        &app,
        "/StatusNotifierItem",
        "org.kde.StatusNotifierItem",
        "NewIcon",
        &(),
    )
    .await;
    let ch = wait_update(&status, |s| s["active_im"]["short_label"] == "EN").await;
    assert!(!ch.source_baseline && ch.data["enabled"] == false);

    *current.lock().unwrap() = "legacy";
    signal(
        &app,
        "/controller",
        CONTROLLER,
        "InputMethodGroupsChanged",
        &(),
    )
    .await;
    let ch = wait_update(&status, |s| s["active_im"]["unique_name"] == "legacy").await;
    assert!(
        !ch.source_baseline
            && ch.data["active_im"]["label"] == "legacy"
            && ch.data["active_im"]["short_label"] == "le"
    );

    for (cmd, body, expected) in [
        ("ime.toggle", json!({}), "toggle"),
        ("ime.set-im", json!({"unique_name": "pinyin"}), "pinyin"),
    ] {
        pub_ok(&f.hub, cmd, body).await;
        assert_eq!(
            timeout(TIMEOUT, observed.recv()).await.unwrap().as_deref(),
            Some(expected)
        );
    }
    let (panel, _) = subscribe(&f.hub, PANEL).await;
    assert!(panel["visible"] == false && panel["lookup_table"]["texts"] == json!([]));
    desktop.shutdown().await;
}

#[tokio::test]
async fn kimpanel_composition_is_split_from_status_redacted_on_lock_and_cleared_on_disconnect() {
    let f = Fixture::new();
    let (app, observer) = (f.session.connection().await, f.session.connection().await);
    let dbus = DBusProxy::new(&observer).await.unwrap();
    let mut wire = signals(&observer).await;
    app.request_name(FCITX).await.unwrap();
    app.request_name(IM).await.unwrap();

    let desktop = f.install(ImeMode::Kimpanel);
    let (_, status) = subscribe(&f.hub, STATUS).await;
    let (_, panel) = subscribe(&f.hub, PANEL).await;
    next_signal(&mut wire, "PanelCreated", PANELS).await;
    next_signal(&mut wire, "PanelCreated2", PANELS2).await;
    assert!(has_owner(&dbus, PANELS).await && !has_owner(&dbus, "org.fcitx.GnomeHelper").await);

    input(
        &app,
        "RegisterProperties",
        &(vec![
            "/Fcitx/im:Pinyin:fcitx-pinyin:Chinese:menu,label=拼音",
            "/Fcitx/punct:Punctuation::",
        ],),
    )
    .await;
    let base = wait_update(&status, |s| s["active_im"]["short_label"] == "拼").await;
    assert!(
        base.source_baseline
            && base.data["properties"][0]["hints"] == json!(["menu", "label=拼音"])
    );

    input(
        &app,
        "UpdateProperty",
        &("/Fcitx/im:English::raw:label=EN-US",),
    )
    .await;
    let ch = wait_update(&status, |s| s["active_im"]["short_label"] == "EN").await;
    assert!(!ch.source_baseline && ch.data["active_im"]["text"] == "raw");
    for enabled in [false, true] {
        input(&app, "Enable", &(enabled,)).await;
        assert!(
            !wait_update(&status, |s| s["enabled"] == enabled)
                .await
                .source_baseline
        );
    }
    input(&app, "ExecMenu", &(vec!["/Fcitx/pinyin:Pinyin:::"],)).await;
    let menu = wait_update(&status, |s| !s["exec_menu"].is_null()).await;
    assert_eq!(menu.data["exec_menu"]["items"][0]["key"], "/Fcitx/pinyin");

    // Different session client cannot spoof spot rectangle.
    method(&observer, "SetSpotRect", &(900_i32, 0_i32, 1_i32, 1_i32)).await;
    method(
        &app,
        "SetRelativeSpotRectV2",
        &(20_i32, -4_i32, 2_i32, 16_i32, 1.25_f64),
    )
    .await;
    assert_eq!(
        next_topic_update(&panel).await.data["spot_rect"],
        json!({"x": 20, "y": -4, "w": 2, "h": 16, "relative": true, "scale": 1.25})
    );

    input(&app, "UpdatePreeditText", &("pin", "")).await;
    input(&app, "UpdatePreeditCaret", &(2_i32,)).await;
    input(&app, "UpdateAux", &("hint", "")).await;
    method(
        &app,
        "SetLookupTable",
        &(
            vec!["1"],
            vec!["拼"],
            vec!["color"],
            true,
            false,
            0_i32,
            1_i32,
        ),
    )
    .await;
    for sig in ["ShowLookupTable", "ShowPreedit", "ShowAux"] {
        input(&app, sig, &(true,)).await;
    }
    let comp = wait_update(&panel, |p| {
        p["visible"] == true
            && p["aux"] == "hint"
            && p["caret"] == 2
            && p["lookup_table"]["texts"] == json!(["拼"])
    })
    .await;
    assert_eq!(comp.data["preedit"], "pin");
    assert_eq!(
        comp.data["lookup_table"],
        json!({"labels":["1"],"texts":["拼"],"attrs":["color"],"cursor":0,"has_prev":true,"has_next":false,"layout":"vertical"})
    );

    // Status revision directly follows ExecMenu: composition traffic stayed isolated on desktop.ime.panel.
    input(&app, "RemoveProperty", &("/Fcitx/punct",)).await;
    let rem = wait_update(&status, |s| {
        s["properties"].as_array().is_some_and(|p| p.len() == 1)
    })
    .await;
    assert_eq!(rem.revision, menu.revision + 1);

    for (cmd, body, member) in [
        (
            "ime.select-candidate",
            json!({"index": 3}),
            "SelectCandidate",
        ),
        ("ime.page-up", json!({}), "LookupTablePageUp"),
        ("ime.page-down", json!({}), "LookupTablePageDown"),
        ("ime.move-caret", json!({"position": 2}), "MovePreeditCaret"),
        (
            "ime.trigger-property",
            json!({"key": "/Fcitx/pinyin"}),
            "TriggerProperty",
        ),
        ("ime.reload-config", json!({}), "ReloadConfig"),
        ("ime.configure", json!({}), "Configure"),
    ] {
        pub_ok(&f.hub, cmd, body).await;
        let sig = next_signal(&mut wire, member, PANELS).await;
        match member {
            "SelectCandidate" => assert_eq!(sig.body().deserialize::<i32>().unwrap(), 3),
            "MovePreeditCaret" => assert_eq!(sig.body().deserialize::<i32>().unwrap(), 2),
            "TriggerProperty" => {
                assert_eq!(sig.body().deserialize::<&str>().unwrap(), "/Fcitx/pinyin")
            }
            _ => assert!(sig.body().is_empty()),
        }
    }

    desktop.set_ime_settings(ImeSettings {
        mode: ImeMode::Kimpanel,
        candidate_layout: CandidateLayout::Horizontal,
        switch_osd: false,
    });
    assert_eq!(
        wait_update(&panel, |p| p["lookup_table"]["layout"] == "horizontal")
            .await
            .data["lookup_table"]["texts"],
        json!(["拼"])
    );

    // Locking clears panel, drops incoming composition signals, denies public commands, and keeps PrivilegedHost allowed.
    desktop.set_ime_locked(ImeLockState::Locked);
    let cleared = wait_update(&panel, |p| p["spot_rect"].is_null()).await;
    assert!(
        cleared.data["visible"] == false
            && cleared.data["preedit"] == ""
            && cleared.data["lookup_table"]["texts"] == json!([])
    );
    input(&app, "UpdatePreeditText", &("password", "")).await;
    input(&app, "ShowPreedit", &(true,)).await;
    method(&app, "SetSpotRect", &(10_i32, 0_i32, 1_i32, 1_i32)).await;
    input(&app, "UpdateProperty", &("/Fcitx/im:Chinese:::label=中文",)).await;
    wait_update(&status, |s| s["active_im"]["short_label"] == "中").await;
    assert_eq!(subscribe(&f.hub, PANEL).await.0, cleared.data);

    for name in [
        "ime.toggle",
        "ime.set-im",
        "ime.trigger-property",
        "ime.select-candidate",
        "ime.page-up",
        "ime.page-down",
        "ime.move-caret",
        "ime.reload-config",
        "ime.configure",
    ] {
        assert_eq!(
            pub_err(&f.hub, name, json!({})).await,
            ErrorCode::PermissionDenied
        );
    }
    host_ok(&f.hub, "ime.page-down", json!({})).await;
    next_signal(&mut wire, "LookupTablePageDown", PANELS).await;

    desktop.set_ime_locked(ImeLockState::Unlocked);
    input(&app, "UpdatePreeditText", &("new", "")).await;
    input(&app, "ShowPreedit", &(true,)).await;
    let resumed = wait_update(&panel, |p| p["preedit"] == "new" && p["visible"] == true).await;
    assert_eq!(
        resumed.revision,
        cleared.revision + 2,
        "locked signals must not publish any composition"
    );

    // Disconnect and restart clear & re-baseline both topics; dropping only kimpanel addon also clears state.
    app.close().await.unwrap();
    let lost_s = wait_update(&status, |s| s["available"] == false).await;
    assert!(
        lost_s.source_baseline
            && lost_s.data["active_im"].is_null()
            && lost_s.data["exec_menu"].is_null()
    );
    let lost_p = wait_update(&panel, |p| p["preedit"] == "").await;
    assert!(lost_p.source_baseline && lost_p.data["visible"] == false);

    let restarted = f.session.connection().await;
    restarted.request_name(FCITX).await.unwrap();
    restarted.request_name(IM).await.unwrap();
    input(
        &restarted,
        "RegisterProperties",
        &(vec!["/Fcitx/im:English:::label=EN"],),
    )
    .await;
    let reconn = wait_update(&status, |s| s["available"] == true).await;
    assert!(reconn.source_baseline && reconn.data["active_im"]["short_label"] == "EN");
    let (empty, _) = subscribe(&f.hub, PANEL).await;
    assert!(empty["spot_rect"].is_null() && empty["lookup_table"]["texts"] == json!([]));

    method(&restarted, "SetSpotRect", &(3_i32, 4_i32, 1_i32, 12_i32)).await;
    wait_update(&panel, |p| p["spot_rect"]["x"] == 3).await;
    restarted.release_name(IM).await.unwrap();
    assert!(
        wait_update(&status, |s| s["available"] == false)
            .await
            .source_baseline
    );
    assert!(
        wait_update(&panel, |p| p["spot_rect"].is_null())
            .await
            .source_baseline
    );
    assert!(has_owner(&dbus, FCITX).await);

    desktop.set_ime_settings(ImeSettings::default());
    desktop.shutdown().await;
    assert!(!has_owner(&dbus, PANELS).await);
}

#[tokio::test]
async fn kimpanel_preserves_an_incumbent_and_releases_its_name_on_mode_switch_and_shutdown() {
    let f = Fixture::new();
    let incumbent = f.session.connection().await;
    let dbus = DBusProxy::new(&incumbent).await.unwrap();
    incumbent
        .request_name_with_flags(PANELS, RequestNameFlags::AllowReplacement.into())
        .await
        .unwrap();
    let mut wire = signals(&incumbent).await;

    let monitor = f.session.connection().await;
    let mut traffic = MessageStream::from(&monitor);
    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::MethodCall)
        .interface("org.freedesktop.DBus")
        .unwrap()
        .member("RequestName")
        .unwrap()
        .arg(0, PANELS)
        .unwrap()
        .build();
    MonitoringProxy::new(&monitor)
        .await
        .unwrap()
        .become_monitor(&[rule], 0)
        .await
        .unwrap();

    let desktop = f.install(ImeMode::Kimpanel);
    let req = timeout(TIMEOUT, async {
        loop {
            let msg = next_stream_item(&mut traffic).await.unwrap();
            if msg
                .header()
                .member()
                .is_some_and(|m| m.as_str() == "RequestName")
            {
                break msg;
            }
        }
    })
    .await
    .unwrap();
    let (_, flags): (&str, u32) = req.body().deserialize().unwrap();
    assert_eq!(flags, RequestNameFlags::DoNotQueue as u32);
    assert_eq!(
        &dbus
            .get_name_owner(PANELS.try_into().unwrap())
            .await
            .unwrap(),
        incumbent.unique_name().unwrap()
    );
    assert_eq!(
        dbus.list_queued_owners(PANELS.try_into().unwrap())
            .await
            .unwrap()
            .len(),
        1
    );

    incumbent.release_name(PANELS).await.unwrap();
    next_signal(&mut wire, "PanelCreated", PANELS).await;
    next_signal(&mut wire, "PanelCreated2", PANELS2).await;

    let mut names = dbus
        .receive_name_owner_changed_with_args(&[(0, PANELS)])
        .await
        .unwrap();
    desktop.set_ime_settings(ImeSettings::default());
    let lost = next_stream_item(&mut names).await;
    assert!(lost.args().unwrap().new_owner().as_ref().is_none() && !has_owner(&dbus, PANELS).await);

    desktop.set_ime_settings(ImeSettings {
        mode: ImeMode::Kimpanel,
        ..Default::default()
    });
    next_signal(&mut wire, "PanelCreated", PANELS).await;
    next_signal(&mut wire, "PanelCreated2", PANELS2).await;
    desktop.shutdown().await;
    assert!(!has_owner(&dbus, PANELS).await);
    assert_eq!(
        incumbent
            .request_name_with_flags(PANELS, RequestNameFlags::DoNotQueue.into())
            .await
            .unwrap(),
        RequestNameReply::PrimaryOwner
    );
}
