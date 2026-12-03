mod common;

use std::{
    collections::HashMap,
    fs, net,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI32, Ordering},
    },
    time::Duration,
};

use common::{
    TestBus, next_stream_item, paths, pub_err, pub_ok, subscribe, wait_for_topic, wait_update,
};
use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::mpsc,
    time::timeout,
};
use z_shell_bus::{BusHub, hub::ClientOutbound};
use z_shell_desktop::{
    DesktopHandle, DesktopOptions, DesktopServices, OfflinePolicy, SessionBusAddress,
};
use z_shell_protocol::ErrorCode;
use zbus::{
    Connection, Message, MessageStream,
    connection::Builder,
    message::Type,
    object_server::SignalEmitter,
    zvariant::{ObjectPath, OwnedValue, Str},
};

const TOPIC: &str = "desktop.media";
const PATH: &str = "/org/mpris/MediaPlayer2";
const ALPHA: &str = "org.mpris.MediaPlayer2.alpha";
const BETA: &str = "org.mpris.MediaPlayer2.beta";
const TRACK: &str = "/org/mpris/MediaPlayer2/Track/One";
const DEADLINE: Duration = Duration::from_secs(4);

fn ov_s(s: &str) -> OwnedValue {
    OwnedValue::from(Str::from(s))
}

#[derive(Debug, PartialEq, Eq)]
enum Action {
    PlayPause,
    Next,
    Previous,
    Seek(i64),
    SetPosition(String, i64),
}

struct Root(&'static str);
#[zbus::interface(name = "org.mpris.MediaPlayer2")]
impl Root {
    #[zbus(property)]
    fn identity(&self) -> &str {
        self.0
    }
}

struct MockPlayer {
    status: &'static str,
    art_url: Option<String>,
    title: String,
    track_id_override: Option<String>,
    can_next: bool,
    can_seek: bool,
    position: i64,
    emit_seeked: bool,
    reject_set_position: bool,
    actions: mpsc::UnboundedSender<Action>,
}

#[zbus::interface(name = "org.mpris.MediaPlayer2.Player")]
impl MockPlayer {
    #[zbus(property)]
    fn playback_status(&self) -> &str {
        self.status
    }
    #[zbus(property)]
    fn metadata(&self) -> HashMap<&str, OwnedValue> {
        let track = match self.track_id_override.as_deref() {
            Some(raw) => ov_s(raw),
            None => OwnedValue::from(ObjectPath::try_from(TRACK).unwrap()),
        };
        let artists =
            OwnedValue::try_from(zbus::zvariant::Value::from(vec!["One", "Two"])).unwrap();
        let mut m = HashMap::from([
            ("mpris:trackid", track),
            ("mpris:length", OwnedValue::from(90_000_000_i64)),
            ("xesam:title", ov_s(&self.title)),
            ("xesam:album", ov_s("Album")),
            ("xesam:artist", artists),
        ]);
        if let Some(u) = self.art_url.as_deref() {
            m.insert("mpris:artUrl", ov_s(u));
        }
        m
    }
    #[zbus(property)]
    fn can_control(&self) -> bool {
        true
    }
    #[zbus(property)]
    fn can_play(&self) -> bool {
        true
    }
    #[zbus(property)]
    fn can_pause(&self) -> bool {
        true
    }
    #[zbus(property)]
    fn can_go_next(&self) -> bool {
        self.can_next
    }
    #[zbus(property)]
    fn can_go_previous(&self) -> bool {
        true
    }
    #[zbus(property)]
    fn can_seek(&self) -> bool {
        self.can_seek
    }
    #[zbus(property(emits_changed_signal = "false"))]
    fn position(&self) -> i64 {
        self.position
    }

    fn play_pause(&self) {
        self.actions.send(Action::PlayPause).unwrap();
    }
    fn next(&self) {
        self.actions.send(Action::Next).unwrap();
    }
    fn previous(&self) {
        self.actions.send(Action::Previous).unwrap();
    }
    fn set_position(&mut self, track_id: ObjectPath<'_>, pos: i64) -> zbus::fdo::Result<()> {
        if self.reject_set_position {
            return Err(zbus::fdo::Error::Failed("SetPosition unsupported".into()));
        }
        self.actions
            .send(Action::SetPosition(track_id.as_str().into(), pos))
            .unwrap();
        self.position = pos;
        Ok(())
    }
    async fn seek(&mut self, offset: i64, #[zbus(signal_emitter)] em: SignalEmitter<'_>) {
        self.actions.send(Action::Seek(offset)).unwrap();
        self.position += offset;
        if self.emit_seeked {
            Self::seeked(&em, self.position).await.unwrap();
        }
    }
    #[zbus(signal)]
    async fn seeked(emitter: &SignalEmitter<'_>, position: i64) -> zbus::Result<()>;
}

struct Fixture {
    conn: Connection,
    actions: mpsc::UnboundedReceiver<Action>,
}

impl Fixture {
    async fn new(
        bus: &TestBus,
        name: &'static str,
        id: &'static str,
        status: &'static str,
        can_next: bool,
        emit_seeked: bool,
    ) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let p = MockPlayer {
            status,
            art_url: None,
            title: "Song".into(),
            track_id_override: None,
            can_next,
            can_seek: true,
            position: 7_000_000,
            emit_seeked,
            reject_set_position: false,
            actions: tx,
        };
        let conn = Builder::address(bus.address())
            .unwrap()
            .serve_at(PATH, Root(id))
            .unwrap()
            .serve_at(PATH, p)
            .unwrap()
            .name(name)
            .unwrap()
            .build()
            .await
            .unwrap();
        Self { conn, actions: rx }
    }
    async fn iface(&self) -> zbus::object_server::InterfaceRef<MockPlayer> {
        self.conn
            .object_server()
            .interface::<_, MockPlayer>(PATH)
            .await
            .unwrap()
    }
    async fn status(&self, status: &'static str) {
        let i = self.iface().await;
        let mut g = i.get_mut().await;
        g.status = status;
        g.playback_status_changed(i.signal_emitter()).await.unwrap();
    }
    async fn track(&self, title: &str, art_url: &str) {
        let i = self.iface().await;
        let mut g = i.get_mut().await;
        g.title = title.into();
        g.art_url = Some(art_url.into());
        g.metadata_changed(i.signal_emitter()).await.unwrap();
    }
    async fn expect(&mut self, exp: Action) {
        assert_eq!(
            timeout(DEADLINE, self.actions.recv()).await.unwrap(),
            Some(exp)
        );
    }
}

fn install(bus: &TestBus, hub: &BusHub, root: &Path, pol: OfflinePolicy) -> DesktopHandle {
    DesktopServices::install_with_options(
        hub,
        &paths(root),
        DesktopOptions {
            session_bus: SessionBusAddress::Address(bus.address().into()),
            offline_policy: pol,
            notifications: false,
            tray: false,
            xdg_data_dirs: vec![],
            ..Default::default()
        },
    )
}
async fn until(out: &ClientOutbound, pred: impl Fn(&Value) -> bool) -> Value {
    wait_update(out, pred).await.data
}

#[tokio::test]
async fn discovers_players_tracks_selection_and_dispatches_capability_checked_controls() {
    let bus = TestBus::new();
    let root = tempfile::tempdir().unwrap();
    let hub = BusHub::new("media-controls", paths(root.path()).media_dir());
    let mut alpha = Fixture::new(&bus, ALPHA, "Alpha", "Paused", false, true).await;
    let handle = install(&bus, &hub, root.path(), OfflinePolicy::Online);
    let (snap, out) = subscribe(&hub, TOPIC).await;
    let ready = wait_for_topic(snap, &out, |d| d["available"] == true).await;
    assert!(ready["selected_player_id"] == ALPHA && !handle.is_any_playing());
    assert!(
        ready["players"][0]["identity"] == "Alpha"
            && ready["players"][0]["position_us"] == 7_000_000
    );
    assert_eq!(
        ready["players"][0]["metadata"],
        json!({"title": "Song", "album": "Album", "artists": ["One", "Two"], "length_us": 90_000_000, "track_id": TRACK})
    );

    let mut beta = Fixture::new(&bus, BETA, "Beta", "Playing", true, true).await;
    let added = until(&out, |d| d["selected_player_id"] == BETA).await;
    assert!(added["any_playing"] == true && handle.is_any_playing());

    pub_ok(&hub, "media.next", json!({})).await;
    beta.expect(Action::Next).await;
    pub_ok(&hub, "media.select-player", json!({"player_id": ALPHA})).await;
    assert_eq!(
        until(&out, |d| d["selected_player_id"] == ALPHA).await["any_playing"],
        true
    );
    pub_ok(&hub, "media.select-player", json!({"player_id": null})).await;
    until(&out, |d| d["selected_player_id"] == BETA).await;
    pub_ok(&hub, "media.select-player", json!({"player_id": ALPHA})).await;
    until(&out, |d| d["selected_player_id"] == ALPHA).await;

    assert_eq!(
        pub_err(&hub, "media.next", json!({})).await,
        ErrorCode::Disabled
    );
    assert!(alpha.actions.try_recv().is_err());
    pub_ok(&hub, "media.next", json!({"player_id": BETA})).await;
    beta.expect(Action::Next).await;
    for (cmd, act) in [
        ("media.play-pause", Action::PlayPause),
        ("media.previous", Action::Previous),
    ] {
        pub_ok(&hub, cmd, json!({})).await;
        alpha.expect(act).await;
    }
    pub_ok(&hub, "media.seek", json!({"offset_us": -1_000_000})).await;
    alpha.expect(Action::Seek(-1_000_000)).await;
    until(&out, |d| d["players"][0]["position_us"] == 6_000_000).await;

    beta.status("Stopped").await;
    until(&out, |d| d["any_playing"] == false).await;
    assert!(!handle.is_any_playing());
    alpha.conn.release_name(ALPHA).await.unwrap();
    assert_eq!(
        until(&out, |d| d["selected_player_id"] == BETA).await["players"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    handle.shutdown().await;
    let disc = until(&out, |d| d["available"] == false).await;
    assert!(disc["players"] == json!([]) && disc["selected_player_id"].is_null());
}

fn spawn_raw_player(
    conn: Connection,
    u64_mode: bool,
    pos: Arc<AtomicI32>,
    tx: mpsc::UnboundedSender<Action>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut stream = MessageStream::from(&conn);
        while let Ok(msg) = next_stream_item(&mut stream).await {
            if msg.message_type() != Type::MethodCall {
                continue;
            }
            let h = msg.header();
            match (
                h.interface().map(|n| n.as_str()),
                h.member().map(|n| n.as_str()),
            ) {
                (Some("org.freedesktop.DBus.Properties"), Some("GetAll")) => {
                    let target: String = msg.body().deserialize().unwrap();
                    let mut props: HashMap<String, OwnedValue> = HashMap::new();
                    if target == "org.mpris.MediaPlayer2.Player" {
                        let meta: HashMap<String, OwnedValue> = if u64_mode {
                            HashMap::from([
                                ("mpris:trackid".into(), ov_s(TRACK)),
                                ("mpris:length".into(), OwnedValue::from(180_000_000_u64)),
                                ("xesam:title".into(), ov_s("Casualty")),
                            ])
                        } else {
                            HashMap::from([
                                ("mpris:length".into(), OwnedValue::from(120_000_000.0_f64)),
                                ("xesam:title".into(), ov_s("Stream")),
                            ])
                        };
                        props.extend([
                            (
                                "PlaybackStatus".into(),
                                ov_s(if u64_mode { "Playing" } else { "Paused" }),
                            ),
                            ("Rate".into(), OwnedValue::from(1.5_f64)),
                            ("CanControl".into(), OwnedValue::from(true)),
                            ("CanPlay".into(), OwnedValue::from(true)),
                            ("CanPause".into(), OwnedValue::from(u64_mode)),
                            ("CanSeek".into(), OwnedValue::from(true)),
                            (
                                "Metadata".into(),
                                OwnedValue::try_from(zbus::zvariant::Value::from(meta)).unwrap(),
                            ),
                        ]);
                        if u64_mode {
                            props.insert("Position".into(), OwnedValue::from(55_000_000_u64));
                        }
                    }
                    conn.send(&Message::method_return(&h).unwrap().build(&props).unwrap())
                        .await
                        .unwrap();
                }
                (Some("org.freedesktop.DBus.Properties"), Some("Get")) => {
                    let (t, p): (String, String) = msg.body().deserialize().unwrap();
                    let val = match (t.as_str(), p.as_str()) {
                        ("org.mpris.MediaPlayer2", "Identity") => {
                            ov_s(if u64_mode { "Spotify" } else { "Browser" })
                        }
                        ("org.mpris.MediaPlayer2.Player", "Position") => {
                            OwnedValue::from(pos.load(Ordering::SeqCst))
                        }
                        _ => continue,
                    };
                    conn.send(&Message::method_return(&h).unwrap().build(&val).unwrap())
                        .await
                        .unwrap();
                }
                (Some("org.mpris.MediaPlayer2.Player"), Some("PlayPause")) => {
                    tx.send(Action::PlayPause).unwrap();
                    conn.send(&Message::method_return(&h).unwrap().build(&()).unwrap())
                        .await
                        .unwrap();
                }
                _ => {}
            }
        }
    })
}

#[tokio::test]
async fn falls_back_to_get_position_accepts_nonstandard_types_and_refreshes_on_demand() {
    let bus = TestBus::new();
    let root = tempfile::tempdir().unwrap();
    let hub = BusHub::new("media-refresh", paths(root.path()).media_dir());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let pos = Arc::new(AtomicI32::new(33_000_000));
    let c1 = Builder::address(bus.address())
        .unwrap()
        .name("org.mpris.MediaPlayer2.refreshable")
        .unwrap()
        .build()
        .await
        .unwrap();
    let c2 = Builder::address(bus.address())
        .unwrap()
        .name("org.mpris.MediaPlayer2.spotify_like")
        .unwrap()
        .build()
        .await
        .unwrap();
    let (t1, t2) = (
        spawn_raw_player(c1, false, Arc::clone(&pos), tx.clone()),
        spawn_raw_player(c2, true, Arc::clone(&pos), tx),
    );

    let handle = install(&bus, &hub, root.path(), OfflinePolicy::Online);
    let (snap, out) = subscribe(&hub, TOPIC).await;
    let ready = wait_for_topic(snap, &out, |d| {
        d["available"] == true && d["players"].as_array().is_some_and(|p| p.len() == 2)
    })
    .await;
    let find = |d: &Value, id: &str| {
        d["players"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == id)
            .unwrap()
            .clone()
    };

    let sp = find(&ready, "org.mpris.MediaPlayer2.spotify_like");
    assert!(
        sp["identity"] == "Spotify"
            && sp["position_us"] == 55_000_000
            && sp["metadata"]["length_us"] == 180_000_000
            && sp["metadata"]["track_id"] == TRACK
    );

    let br = find(&ready, "org.mpris.MediaPlayer2.refreshable");
    let ts0 = br["position_updated_at_ms"].as_i64().unwrap();
    assert!(
        br["identity"] == "Browser"
            && br["position_us"] == 33_000_000
            && br["metadata"]["length_us"] == 120_000_000
            && br["rate"] == 1.5
            && ts0 > 0
    );

    pos.store(47_500_000, Ordering::SeqCst);
    pub_ok(
        &hub,
        "media.refresh",
        json!({"player_id": "org.mpris.MediaPlayer2.refreshable"}),
    )
    .await;
    let refd = until(&out, |d| {
        find(d, "org.mpris.MediaPlayer2.refreshable")["position_us"] == 47_500_000
    })
    .await;
    assert!(
        find(&refd, "org.mpris.MediaPlayer2.refreshable")["position_updated_at_ms"]
            .as_i64()
            .unwrap()
            >= ts0
    );

    pub_ok(
        &hub,
        "media.play-pause",
        json!({"player_id": "org.mpris.MediaPlayer2.refreshable"}),
    )
    .await;
    assert_eq!(
        timeout(DEADLINE, rx.recv()).await.unwrap(),
        Some(Action::PlayPause)
    );
    handle.shutdown().await;
    t1.abort();
    t2.abort();
}

#[tokio::test]
async fn set_position_uses_mpris_set_position_and_falls_back_to_relative_seek() {
    let bus = TestBus::new();
    let root = tempfile::tempdir().unwrap();
    let hub = BusHub::new("media-set-position", paths(root.path()).media_dir());
    let mut player = Fixture::new(
        &bus,
        "org.mpris.MediaPlayer2.setpos",
        "SetPos",
        "Playing",
        true,
        false,
    )
    .await;
    let iface = player.iface().await;
    iface.get_mut().await.position = 10_000_000;

    let handle = install(&bus, &hub, root.path(), OfflinePolicy::Online);
    let (snap, out) = subscribe(&hub, TOPIC).await;
    wait_for_topic(snap, &out, |d| {
        d["available"] == true && !d["players"].as_array().unwrap().is_empty()
    })
    .await;

    pub_ok(
        &hub,
        "media.set-position",
        json!({"position_us": 42_000_000}),
    )
    .await;
    player
        .expect(Action::SetPosition(TRACK.into(), 42_000_000))
        .await;
    until(&out, |d| d["players"][0]["position_us"] == 42_000_000).await;

    iface.get_mut().await.reject_set_position = true;
    pub_ok(
        &hub,
        "media.set-position",
        json!({"position_us": 60_000_000}),
    )
    .await;
    player.expect(Action::Seek(18_000_000)).await;
    until(&out, |d| d["players"][0]["position_us"] == 60_000_000).await;

    {
        let mut g = iface.get_mut().await;
        g.reject_set_position = false;
        g.track_id_override = Some("/org/mpris/MediaPlayer2/TrackList/NoTrack".into());
        g.metadata_changed(iface.signal_emitter()).await.unwrap();
    }
    until(&out, |d| d["players"][0]["metadata"]["track_id"].is_null()).await;
    pub_ok(
        &hub,
        "media.set-position",
        json!({"position_us": 75_000_000}),
    )
    .await;
    player.expect(Action::Seek(15_000_000)).await;
    until(&out, |d| d["players"][0]["position_us"] == 75_000_000).await;

    assert_eq!(
        pub_err(&hub, "media.set-position", json!({"position_us": -1})).await,
        ErrorCode::InvalidParams
    );
    {
        let mut g = iface.get_mut().await;
        g.can_seek = false;
        g.can_seek_changed(iface.signal_emitter()).await.unwrap();
    }
    until(&out, |d| {
        d["players"][0]["capabilities"]["can_seek"] == false
    })
    .await;
    assert_eq!(
        pub_err(
            &hub,
            "media.set-position",
            json!({"position_us": 10_000_000})
        )
        .await,
        ErrorCode::Disabled
    );
    handle.shutdown().await;
}

struct Http(TcpListener);
impl Http {
    fn new() -> Self {
        let l = net::TcpListener::bind((net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        l.set_nonblocking(true).unwrap();
        Self(TcpListener::from_std(l).unwrap())
    }
    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.0.local_addr().unwrap())
    }
    async fn expect(&self, path: &str) -> TcpStream {
        timeout(DEADLINE, async {
            let (s, _) = self.0.accept().await.unwrap();
            let mut r = BufReader::new(s);
            let mut line = String::new();
            r.read_line(&mut line).await.unwrap();
            assert_eq!(line, format!("GET {path} HTTP/1.1\r\n"));
            loop {
                line.clear();
                assert!(r.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    return r.into_inner();
                }
            }
        })
        .await
        .unwrap()
    }
    async fn expect_none(&self) {
        assert!(
            timeout(Duration::from_millis(200), self.0.accept())
                .await
                .is_err()
        );
    }
}

async fn send_cover(mut s: TcpStream, bytes: &[u8]) {
    let hdr = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: image/png\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    s.write_all(hdr.as_bytes()).await.unwrap();
    s.write_all(bytes).await.unwrap();
    s.shutdown().await.unwrap();
}
fn png(rgb: [u8; 3]) -> Vec<u8> {
    let mut b = Vec::new();
    PngEncoder::new(&mut b)
        .write_image(&rgb, 1, 1, ExtendedColorType::Rgb8)
        .unwrap();
    b
}
fn expect_cached(data: &Value, dir: &Path, bytes: &[u8]) {
    let c = &data["cover"];
    assert!(
        c["kind"] == "runtime_path"
            && c["mime"] == "image/png"
            && c["revision"].as_u64().is_some_and(|r| r < (1 << 53))
    );
    let p = Path::new(c["path"].as_str().unwrap());
    assert!(p.starts_with(dir) && fs::read(p).unwrap() == bytes);
}

#[tokio::test]
async fn newer_cover_commits_while_an_older_download_is_blocked_and_rejects_stale_results() {
    let (bus, http, root) = (TestBus::new(), Http::new(), tempfile::tempdir().unwrap());
    let cache = paths(root.path()).media_dir();
    let hub = BusHub::new("media-stale-cover", cache.clone());
    let fx = Fixture::new(&bus, ALPHA, "Alpha", "Playing", true, true).await;
    fx.track("Old", &http.url("/old")).await;
    let _h = install(&bus, &hub, root.path(), OfflinePolicy::Online);
    let (_, out) = subscribe(&hub, TOPIC).await;
    let old = http.expect("/old").await;

    let (red, green, blue) = (png([255, 0, 0]), png([0, 255, 0]), png([0, 0, 255]));
    fx.track("New", &http.url("/new")).await;
    send_cover(http.expect("/new").await, &green).await;
    let newest = until(&out, |d| !d["cover"].is_null()).await;
    assert_eq!(newest["players"][0]["metadata"]["title"], "New");
    expect_cached(&newest, &cache, &green);

    fx.track("Other blocked", &http.url("/other-blocked")).await;
    let other = http.expect("/other-blocked").await;
    fx.track("Latest", &http.url("/latest")).await;
    assert!(
        until(&out, |d| d["players"][0]["metadata"]["title"] == "Latest").await["cover"].is_null()
    );
    send_cover(old, &red).await;
    send_cover(http.expect("/latest").await, &blue).await;
    expect_cached(&until(&out, |d| !d["cover"].is_null()).await, &cache, &blue);
    drop(other);
}

#[tokio::test]
async fn offline_blocks_preexisting_new_and_queued_urls_and_clears_remote_cover() {
    let (bus, http, root) = (TestBus::new(), Http::new(), tempfile::tempdir().unwrap());
    let cache = paths(root.path()).media_dir();
    let hub = BusHub::new("media-offline", cache.clone());
    let fx = Fixture::new(&bus, ALPHA, "Alpha", "Playing", true, true).await;
    fx.track("Preexisting", &http.url("/preexisting")).await;
    let handle = install(&bus, &hub, root.path(), OfflinePolicy::Offline);
    let (snap, out) = subscribe(&hub, TOPIC).await;
    assert!(wait_for_topic(snap, &out, |d| d["available"] == true).await["cover"].is_null());
    http.expect_none().await;

    let (red, green, blue) = (png([255, 0, 0]), png([0, 255, 0]), png([0, 0, 255]));
    handle.set_offline_policy(OfflinePolicy::Online);
    let in_flight = http.expect("/preexisting").await;
    handle.set_offline_policy(OfflinePolicy::Offline);
    send_cover(in_flight, &red).await;
    http.expect_none().await;
    assert!(subscribe(&hub, TOPIC).await.0["cover"].is_null());

    handle.set_offline_policy(OfflinePolicy::Online);
    send_cover(http.expect("/preexisting").await, &green).await;
    expect_cached(
        &until(&out, |d| !d["cover"].is_null()).await,
        &cache,
        &green,
    );
    handle.set_offline_policy(OfflinePolicy::Offline);
    assert!(subscribe(&hub, TOPIC).await.0["cover"].is_null());

    let local = root.path().join("local cover.png");
    fs::write(&local, &blue).unwrap();
    fx.track(
        "Local",
        &format!("file://{}", local.to_str().unwrap().replace(' ', "%20")),
    )
    .await;
    expect_cached(
        &until(&out, |d| {
            d["players"][0]["metadata"]["title"] == "Local" && !d["cover"].is_null()
        })
        .await,
        &cache,
        &blue,
    );

    fx.track("A", &http.url("/a")).await;
    assert!(until(&out, |d| d["players"][0]["metadata"]["title"] == "A").await["cover"].is_null());
    http.expect_none().await;
    handle.set_offline_policy(OfflinePolicy::Online);
    let first = http.expect("/a").await;
    fx.track("B", &http.url("/b")).await;
    let second = http.expect("/b").await;
    fx.track("Queued", &http.url("/queued")).await;
    assert!(
        until(&out, |d| d["players"][0]["metadata"]["title"] == "Queued").await["cover"].is_null()
    );
    handle.set_offline_policy(OfflinePolicy::Offline);
    send_cover(first, &red).await;
    send_cover(second, &red).await;
    http.expect_none().await;
    assert!(subscribe(&hub, TOPIC).await.0["cover"].is_null());

    handle.set_offline_policy(OfflinePolicy::Online);
    send_cover(http.expect("/queued").await, &green).await;
    expect_cached(
        &until(&out, |d| !d["cover"].is_null()).await,
        &cache,
        &green,
    );
}
