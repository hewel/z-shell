use std::io::{BufRead, BufReader};
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;
use tokio::time::timeout;
use z_shell_session::coordinator::{
    Coordinator, CoordinatorAction, CoordinatorError, LockPhase, LockPhaseName, LogindEvent,
    LogindSleepInhibitor, SleepInhibitor, SleepInhibitorError, SleepSignal,
};
use z_shell_session::pam::AuthOutcome;
use zbus::Connection;
use zbus::connection::Builder;
use zbus::object_server::SignalEmitter;
use zbus::zvariant::{OwnedFd, OwnedObjectPath};

#[derive(Debug, Default)]
struct MockSleepInhibitor(Mutex<bool>);

impl SleepInhibitor for MockSleepInhibitor {
    fn acquire(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), SleepInhibitorError>> + Send + '_>> {
        Box::pin(async move {
            *self.0.lock().expect("held lock") = true;
            Ok(())
        })
    }
    fn release(&self) {
        *self.0.lock().expect("held lock") = false;
    }
    fn is_held(&self) -> bool {
        *self.0.lock().expect("held lock")
    }
}

fn locked_coordinator() -> (Coordinator, Arc<MockSleepInhibitor>, u64) {
    let inhibitor = Arc::new(MockSleepInhibitor::default());
    let mut c = Coordinator::new("daemon-a", inhibitor.clone(), None);
    c.register_host(7);
    c.request_lock();
    let lock_id = c.snapshot().lock_id.expect("lock ID");
    c.on_host_lock_acknowledged(lock_id, 7).expect("host ACK");
    (c, inhibitor, lock_id)
}

fn current_euid() -> u32 {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: `geteuid` has no preconditions.
    unsafe { geteuid() }
}

struct TestBus(Child);
impl TestBus {
    fn start() -> (Self, String) {
        let mut daemon = Command::new("dbus-daemon")
            .args(["--session", "--nofork", "--nosyslog", "--print-address=1"])
            .stdout(Stdio::piped())
            .spawn()
            .expect("start private dbus-daemon");
        let mut addr = String::new();
        BufReader::new(daemon.stdout.take().expect("dbus stdout"))
            .read_line(&mut addr)
            .expect("read dbus address");
        (Self(daemon), addr.trim().to_owned())
    }
}
impl Drop for TestBus {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct MockLogindManager {
    pid_ready: Option<Arc<AtomicBool>>,
    unready: Arc<Notify>,
    resolved: Arc<Notify>,
    session_path: String,
}

#[zbus::interface(name = "org.freedesktop.login1.Manager")]
impl MockLogindManager {
    #[zbus(name = "Inhibit")]
    fn inhibit(
        &self,
        _what: &str,
        _who: &str,
        _why: &str,
        _mode: &str,
    ) -> zbus::fdo::Result<OwnedFd> {
        let (r, _w) = std::os::unix::net::UnixStream::pair()
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        Ok(OwnedFd::from(std::os::fd::OwnedFd::from(r)))
    }

    #[zbus(name = "GetSessionByPID")]
    fn get_session_by_pid(&self, _pid: u32) -> zbus::fdo::Result<OwnedObjectPath> {
        let Some(ready) = &self.pid_ready else {
            return Err(zbus::fdo::Error::Failed("NoSessionForPID".into()));
        };
        if !ready.load(Ordering::SeqCst) {
            self.unready.notify_waiters();
            return Err(zbus::fdo::Error::UnknownObject("session not ready".into()));
        }
        self.resolved.notify_waiters();
        Ok(OwnedObjectPath::try_from(self.session_path.as_str()).expect("valid path"))
    }

    #[zbus(name = "GetSession")]
    fn get_session(&self, session_id: &str) -> zbus::fdo::Result<OwnedObjectPath> {
        match session_id {
            "auto" | "c42" => {
                self.resolved.notify_waiters();
                Ok(OwnedObjectPath::try_from(self.session_path.as_str()).expect("valid path"))
            }
            _ => Err(zbus::fdo::Error::UnknownObject("unknown session".into())),
        }
    }

    #[zbus(signal)]
    async fn prepare_for_sleep(emitter: &SignalEmitter<'_>, start: bool) -> zbus::Result<()>;
}

struct MockLogindSession {
    id: String,
    uid: u32,
}

#[zbus::interface(name = "org.freedesktop.login1.Session")]
impl MockLogindSession {
    #[zbus(property, name = "Id")]
    fn id(&self) -> &str {
        &self.id
    }

    #[zbus(property, name = "User")]
    fn user(&self) -> (u32, OwnedObjectPath) {
        (
            self.uid,
            OwnedObjectPath::try_from(format!("/org/freedesktop/login1/user/_{}", self.uid))
                .unwrap(),
        )
    }

    #[zbus(signal, name = "Lock")]
    async fn lock(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;
}

async fn start_logind(
    address: &str,
    path: &str,
    id: &str,
    uid: u32,
    pid_ready: Option<Arc<AtomicBool>>,
) -> (Connection, Arc<Notify>, Arc<Notify>) {
    let (unready, resolved) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let conn = Builder::address(address)
        .unwrap()
        .name("org.freedesktop.login1")
        .unwrap()
        .serve_at(
            "/org/freedesktop/login1",
            MockLogindManager {
                pid_ready,
                unready: Arc::clone(&unready),
                resolved: Arc::clone(&resolved),
                session_path: path.into(),
            },
        )
        .unwrap()
        .serve_at(path, MockLogindSession { id: id.into(), uid })
        .unwrap()
        .build()
        .await
        .expect("build mock logind");
    (conn, unready, resolved)
}

fn spawn_monitor(
    inhibitor: &Arc<LogindSleepInhibitor>,
) -> (
    mpsc::Receiver<LogindEvent>,
    JoinHandle<Result<(), SleepInhibitorError>>,
) {
    let (tx, rx) = mpsc::channel(16);
    let inh = Arc::clone(inhibitor);
    (
        rx,
        tokio::spawn(async move { inh.monitor_events(tx).await }),
    )
}

async fn emit_lock_until_received(
    conn: &Connection,
    path: &str,
    rx: &mut mpsc::Receiver<LogindEvent>,
    msg: &str,
) {
    let iface = conn
        .object_server()
        .interface::<_, MockLogindSession>(path)
        .await
        .unwrap();
    timeout(Duration::from_secs(3), async {
        loop {
            MockLogindSession::lock(iface.signal_emitter())
                .await
                .unwrap();
            if let Ok(Some(LogindEvent::SessionLock)) =
                timeout(Duration::from_millis(80), rx.recv()).await
            {
                break;
            }
        }
    })
    .await
    .expect(msg);
}

async fn emit_sleep(conn: &Connection, start: bool) {
    let mgr = conn
        .object_server()
        .interface::<_, MockLogindManager>("/org/freedesktop/login1")
        .await
        .unwrap();
    MockLogindManager::prepare_for_sleep(mgr.signal_emitter(), start)
        .await
        .unwrap();
}

#[tokio::test]
async fn interrupted_native_unlock_and_unconsumed_approvals_require_fresh_authentication() {
    for interruption in [
        "disconnect",
        "replace host",
        "native failure",
        "sleep",
        "relock",
    ] {
        let (mut c, inh, lock_id) = locked_coordinator();
        c.arm_sleep_delay().await.expect("arm delay");
        let attempt = c.begin_authentication(lock_id, 7).expect("auth");
        let approval = c
            .complete_authentication(attempt, lock_id, 7, AuthOutcome::Authenticated)
            .unwrap();
        c.consume_unlock(&approval.token, 7, lock_id)
            .expect("consume");

        let mut active_lock = lock_id;
        let generation = match interruption {
            "disconnect" => {
                c.host_disconnected();
                assert_eq!(c.snapshot().phase, LockPhaseName::Locked);
                assert_eq!(
                    c.on_host_unlock_completed(lock_id, 7),
                    Err(CoordinatorError::HostDisconnected)
                );
                c.register_host(8);
                8
            }
            "replace host" => {
                c.register_host(8);
                8
            }
            "native failure" => {
                c.on_host_unlock_failed(lock_id, 7, "native unlock vetoed")
                    .unwrap();
                assert_eq!(
                    c.snapshot().last_error.as_deref(),
                    Some("native unlock vetoed")
                );
                7
            }
            "sleep" => {
                assert_eq!(
                    c.on_sleep_signal(SleepSignal::PrepareForSleep).await,
                    [CoordinatorAction::ReleaseSleepDelayInhibitor]
                );
                assert!(!inh.is_held());
                assert_eq!(
                    c.begin_authentication(lock_id, 7),
                    Err(CoordinatorError::SleepHold)
                );
                c.on_sleep_signal(SleepSignal::Wake).await;
                7
            }
            "relock" => {
                c.request_lock();
                assert_eq!(c.snapshot().phase, LockPhaseName::Engaging);
                active_lock = c.snapshot().lock_id.expect("replacement lock ID");
                assert_ne!(active_lock, lock_id);
                c.on_host_lock_acknowledged(active_lock, 7).unwrap();
                7
            }
            _ => unreachable!(),
        };
        assert_eq!(c.snapshot().phase, LockPhaseName::Locked, "{interruption}");
        assert_eq!(c.snapshot().lock_id, Some(active_lock));
        assert!(c.on_host_unlock_completed(lock_id, generation).is_err());
        assert_eq!(
            c.consume_unlock(&approval.token, generation, active_lock),
            Err(CoordinatorError::InvalidUnlockApproval)
        );
        assert_ne!(
            c.begin_authentication(active_lock, generation)
                .expect("fresh auth"),
            attempt
        );
    }

    // Unconsumed approvals are also cleared on host disconnect/reconnect and lock replacement.
    let (mut c, _, lock_id) = locked_coordinator();
    let attempt = c.begin_authentication(lock_id, 7).unwrap();
    let approval = c
        .complete_authentication(attempt, lock_id, 7, AuthOutcome::Authenticated)
        .unwrap();
    c.host_disconnected();
    assert!(matches!(
        c.phase(),
        LockPhase::Locked {
            pending_unlock: None,
            ..
        }
    ));
    assert_eq!(
        c.begin_authentication(lock_id, 7),
        Err(CoordinatorError::HostDisconnected)
    );
    c.register_host(9);
    assert!(c.consume_unlock(&approval.token, 7, lock_id).is_err());
    assert!(c.consume_unlock(&approval.token, 9, lock_id).is_err());

    let second = c.begin_authentication(lock_id, 9).unwrap();
    let second = c
        .complete_authentication(second, lock_id, 9, AuthOutcome::Authenticated)
        .unwrap();
    c.request_lock();
    assert_eq!(c.snapshot().phase, LockPhaseName::Engaging);
    assert!(c.consume_unlock(&second.token, 9, lock_id).is_err());
}

#[tokio::test]
async fn logind_sleep_inhibitor_self_heals_late_session_lock_and_service_restart() {
    let (_bus, address) = TestBus::start();
    let euid = current_euid();
    let ready = Arc::new(AtomicBool::new(false));
    let (logind_1, unready_1, resolved_1) = start_logind(
        &address,
        "/org/freedesktop/login1/session/s1",
        "s1",
        euid,
        Some(Arc::clone(&ready)),
    )
    .await;

    let client = Builder::address(address.as_str())
        .unwrap()
        .build()
        .await
        .unwrap();
    let inhibitor = Arc::new(LogindSleepInhibitor::from_connection(client));
    inhibitor.acquire().await.expect("acquire delay inhibitor");
    assert!(inhibitor.is_held());

    let (first_unready, healed) = (unready_1.notified(), resolved_1.notified());
    let (mut rx, monitor_1) = spawn_monitor(&inhibitor);
    timeout(Duration::from_secs(2), first_unready)
        .await
        .expect("initial GetSessionByPID probe");
    ready.store(true, Ordering::SeqCst);
    timeout(Duration::from_secs(3), healed)
        .await
        .expect("GetSessionByPID retry succeeded");
    emit_lock_until_received(
        &logind_1,
        "/org/freedesktop/login1/session/s1",
        &mut rx,
        "self-healed Session.Lock",
    )
    .await;

    // Simulate systemd-logind restart by releasing org.freedesktop.login1.
    assert!(
        logind_1
            .release_name("org.freedesktop.login1")
            .await
            .unwrap()
    );
    assert!(
        timeout(Duration::from_secs(3), monitor_1)
            .await
            .unwrap()
            .unwrap()
            .is_err()
    );
    assert!(
        !inhibitor.is_held(),
        "stale delay inhibitor FD must be cleared on owner loss"
    );

    // Reconnect to fresh logind instance on a new session path.
    let (logind_2, _, resolved_2) = start_logind(
        &address,
        "/org/freedesktop/login1/session/s2",
        "s2",
        euid,
        Some(Arc::new(AtomicBool::new(true))),
    )
    .await;
    inhibitor
        .reconnect_address(&address)
        .await
        .expect("reconnect");
    assert!(inhibitor.is_connected());
    inhibitor
        .acquire()
        .await
        .expect("re-acquire delay inhibitor");
    assert!(inhibitor.is_held());

    let ready_2 = resolved_2.notified();
    let (mut rx2, monitor_2) = spawn_monitor(&inhibitor);
    timeout(Duration::from_secs(2), ready_2)
        .await
        .expect("session 2 resolved");
    emit_sleep(&logind_2, true).await;
    assert_eq!(
        timeout(Duration::from_secs(2), rx2.recv()).await.unwrap(),
        Some(LogindEvent::PrepareForSleep)
    );
    emit_lock_until_received(
        &logind_2,
        "/org/freedesktop/login1/session/s2",
        &mut rx2,
        "Session.Lock on session 2",
    )
    .await;
    drop(rx2);
    monitor_2.abort();
}

#[tokio::test]
async fn logind_auto_session_verifies_uid_resolves_concrete_path_and_pins_lock_sender() {
    let (_bus, address) = TestBus::start();
    let (euid, path) = (current_euid(), "/org/freedesktop/login1/session/_342");

    // 1. Mismatched UID session must NOT be subscribed for Session.Lock.
    let (bad_logind, _, bad_resolved) =
        start_logind(&address, path, "c42", euid.wrapping_add(1), None).await;
    let inhibitor = Arc::new(
        LogindSleepInhibitor::connect_address(&address)
            .await
            .unwrap(),
    );
    let bad_seen = bad_resolved.notified();
    let (mut bad_rx, bad_task) = spawn_monitor(&inhibitor);
    timeout(Duration::from_secs(2), bad_seen)
        .await
        .expect("GetSession(auto) probe");
    let bad_iface = bad_logind
        .object_server()
        .interface::<_, MockLogindSession>(path)
        .await
        .unwrap();
    MockLogindSession::lock(bad_iface.signal_emitter())
        .await
        .unwrap();
    assert!(
        timeout(Duration::from_millis(120), bad_rx.recv())
            .await
            .is_err(),
        "mismatched UID Lock must be rejected"
    );
    assert!(
        bad_logind
            .release_name("org.freedesktop.login1")
            .await
            .unwrap()
    );
    let _ = timeout(Duration::from_secs(2), bad_task).await;

    // 2. Matching UID resolves concrete path, pins sender against impostor, and tolerates malformed signals.
    let (good_logind, _, ok_resolved) = start_logind(&address, path, "c42", euid, None).await;
    let impostor = Builder::address(address.as_str())
        .unwrap()
        .serve_at(
            path,
            MockLogindSession {
                id: "c42".into(),
                uid: euid,
            },
        )
        .unwrap()
        .build()
        .await
        .unwrap();

    inhibitor.reconnect_address(&address).await.unwrap();
    let ok_seen = ok_resolved.notified();
    let (mut rx, mon_task) = spawn_monitor(&inhibitor);
    timeout(Duration::from_secs(2), ok_seen)
        .await
        .expect("matching auto session resolved");
    emit_lock_until_received(
        &good_logind,
        path,
        &mut rx,
        "real org.freedesktop.login1 Session.Lock",
    )
    .await;

    while rx.try_recv().is_ok() {}
    let impostor_iface = impostor
        .object_server()
        .interface::<_, MockLogindSession>(path)
        .await
        .unwrap();
    MockLogindSession::lock(impostor_iface.signal_emitter())
        .await
        .unwrap();
    impostor
        .emit_signal(
            None::<&str>,
            "/org/freedesktop/login1",
            "org.freedesktop.login1.Manager",
            "PrepareForSleep",
            &(true,),
        )
        .await
        .unwrap();
    good_logind
        .emit_signal(
            None::<&str>,
            "/org/freedesktop/login1",
            "org.freedesktop.login1.Manager",
            "PrepareForSleep",
            &("not-a-bool",),
        )
        .await
        .unwrap();

    emit_sleep(&good_logind, false).await;
    assert_eq!(
        timeout(Duration::from_secs(2), rx.recv()).await.unwrap(),
        Some(LogindEvent::Wake),
        "spoofed Lock/PrepareForSleep and malformed PrepareForSleep must be ignored before Wake fence"
    );
    drop(rx);
    mon_task.abort();
}
