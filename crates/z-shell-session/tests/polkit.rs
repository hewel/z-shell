//! Private D-Bus Authority, real helper pipes, and host control channel tests.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use z_shell_bus::hub::ClientOutbound;
use z_shell_bus::{BusHub, CallerContext};
use z_shell_config::PolkitSettings;
use z_shell_protocol::{
    ClientMessage, ClientRole, CommandInvokeParams, CommandName, ErrorCode, PROTOCOL_VERSION,
    RequestId, RpcError, methods,
};
use z_shell_session::polkit::{
    POLKIT_TOPIC, PolkitBus, PolkitEnabled, PolkitHelperConfig, PolkitLockState,
    PolkitRegistration, PolkitService,
};
use zbus::connection::Builder;
use zbus::message::Header;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};
use zbus::{Connection, Proxy};

const AUTHORITY_NAME: &str = "org.freedesktop.PolicyKit1";
const AUTHORITY_PATH: &str = "/org/freedesktop/PolicyKit1/Authority";
const AGENT: &str = "org.freedesktop.PolicyKit1.AuthenticationAgent";
const AGENT_PATH: &str = "/org/zshell/PolicyKit1/AuthenticationAgent";
const LOGIND_PATH: &str = "/org/freedesktop/login1";
const SESSION_PATH: &str = "/org/freedesktop/login1/session/test";
const CANCELLED: &str = "org.freedesktop.PolicyKit1.Error.Cancelled";
const FAILED: &str = "org.freedesktop.PolicyKit1.Error.Failed";
const CORRECT: &str = "correct-private-response";
const WRONG: &str = "wrong-private-response";
const WAIT: Duration = Duration::from_secs(5);

type Dict = HashMap<String, OwnedValue>;
type Subject = (String, Dict);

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
        let mut bus = Self(
            Command::new("dbus-daemon")
                .args(["--session", "--nofork", "--nosyslog", "--print-address=1"])
                .stdout(Stdio::piped())
                .spawn()
                .expect("start private dbus-daemon"),
        );
        let mut addr = String::new();
        BufReader::new(bus.0.stdout.take().unwrap())
            .read_line(&mut addr)
            .unwrap();
        assert!(!addr.is_empty(), "private bus gave no address");
        (bus, addr.trim().to_owned())
    }
}
impl Drop for TestBus {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[derive(Debug)]
enum RegistrationEvent {
    Register { sender: String, session_id: String },
    Unregister(String),
}

struct MockAuthority(mpsc::UnboundedSender<RegistrationEvent>);

#[zbus::interface(name = "org.freedesktop.PolicyKit1.Authority")]
impl MockAuthority {
    fn register_authentication_agent(
        &self,
        subject: Subject,
        locale: String,
        path: String,
        #[zbus(header)] header: Header<'_>,
    ) {
        assert_eq!(
            (subject.0.as_str(), path.as_str()),
            ("unix-session", AGENT_PATH)
        );
        let session_id = <&str>::try_from(&subject.1["session-id"])
            .unwrap()
            .to_owned();
        assert!(!locale.is_empty());
        self.0
            .send(RegistrationEvent::Register {
                sender: header.sender().unwrap().to_string(),
                session_id,
            })
            .unwrap();
    }

    fn unregister_authentication_agent(
        &self,
        subject: Subject,
        path: String,
        #[zbus(header)] header: Header<'_>,
    ) {
        assert_eq!(
            (subject.0.as_str(), path.as_str()),
            ("unix-session", AGENT_PATH)
        );
        assert!(<&str>::try_from(&subject.1["session-id"]).is_ok());
        self.0
            .send(RegistrationEvent::Unregister(
                header.sender().unwrap().to_string(),
            ))
            .unwrap();
    }
}

#[derive(Clone, Copy)]
enum LogindMode {
    ByPid,
    AutoOnly,
}

struct MockLogind(LogindMode);

#[zbus::interface(name = "org.freedesktop.login1.Manager")]
impl MockLogind {
    #[zbus(name = "GetSessionByPID")]
    fn get_session_by_pid(&self, pid: u32) -> zbus::fdo::Result<OwnedObjectPath> {
        match self.0 {
            LogindMode::ByPid => {
                assert_eq!(pid, std::process::id());
                Ok(OwnedObjectPath::try_from(SESSION_PATH).unwrap())
            }
            LogindMode::AutoOnly => Err(zbus::fdo::Error::Failed("NoSessionForPID".into())),
        }
    }

    #[zbus(name = "GetSession")]
    fn get_session(&self, session_id: &str) -> zbus::fdo::Result<OwnedObjectPath> {
        match (self.0, session_id) {
            (LogindMode::AutoOnly, "auto") => {
                Ok(OwnedObjectPath::try_from("/org/freedesktop/login1/session/auto").unwrap())
            }
            (LogindMode::AutoOnly, "graphical-7") => {
                Ok(OwnedObjectPath::try_from(SESSION_PATH).unwrap())
            }
            _ => Err(zbus::fdo::Error::UnknownObject("unknown session".into())),
        }
    }
}

struct MockSession {
    id: &'static str,
    uid: u32,
}

#[zbus::interface(name = "org.freedesktop.login1.Session")]
impl MockSession {
    #[zbus(property)]
    fn id(&self) -> &str {
        self.id
    }

    #[zbus(property)]
    fn user(&self) -> (u32, OwnedObjectPath) {
        (
            self.uid,
            OwnedObjectPath::try_from(format!("/org/freedesktop/login1/user/_{}", self.uid))
                .unwrap(),
        )
    }
}

struct Fixture {
    registration: PolkitRegistration,
    service: Arc<PolkitService>,
    events: mpsc::UnboundedReceiver<RegistrationEvent>,
    authority: Option<Connection>,
    _logind: Option<Connection>,
    address: String,
    destination: String,
    session_id: String,
    hub: BusHub,
    outbound: ClientOutbound,
    host: CallerContext,
    attempts: PathBuf,
    dir: TempDir,
    _bus: TestBus,
}

impl Fixture {
    async fn new() -> Self {
        let f = Self::start(true, LogindMode::ByPid, None).await;
        assert_eq!(f.session_id, "test-session");
        f
    }

    async fn start(
        start_authority: bool,
        logind_mode: LogindMode,
        helper: Option<PolkitHelperConfig>,
    ) -> Self {
        let (bus, address) = TestBus::start();
        let euid = current_euid();
        let (tx, events) = mpsc::unbounded_channel();
        let sid = match logind_mode {
            LogindMode::ByPid => "test-session",
            LogindMode::AutoOnly => "graphical-7",
        };
        let mut builder = Builder::address(address.as_str())
            .unwrap()
            .name("org.freedesktop.login1")
            .unwrap()
            .serve_at(LOGIND_PATH, MockLogind(logind_mode))
            .unwrap()
            .serve_at(SESSION_PATH, MockSession { id: sid, uid: euid })
            .unwrap();
        if matches!(logind_mode, LogindMode::AutoOnly) {
            builder = builder
                .serve_at(
                    "/org/freedesktop/login1/session/auto",
                    MockSession { id: sid, uid: euid },
                )
                .unwrap();
        }
        let (authority, logind) = if start_authority {
            let conn = timeout(
                WAIT,
                builder
                    .name(AUTHORITY_NAME)
                    .unwrap()
                    .serve_at(AUTHORITY_PATH, MockAuthority(tx))
                    .unwrap()
                    .build(),
            )
            .await
            .unwrap()
            .unwrap();
            (Some(conn), None)
        } else {
            (
                None,
                Some(timeout(WAIT, builder.build()).await.unwrap().unwrap()),
            )
        };

        let dir = TempDir::new().unwrap();
        let attempts = dir.path().join("attempts");
        let helper_cfg = helper.unwrap_or_else(|| {
            let path = dir.path().join("helper");
            fs::write(
                &path,
                r#"#!/bin/sh
IFS= read -r cookie || exit 2
case "$cookie" in cookie-secret-*) ;; *) exit 3 ;; esac
printf '%s %s\n' "$$" "$1" >> "${0%/*}/attempts"
if [ "$cookie" = cookie-secret-oversize ]; then
    printf 'PAM_TEXT_INFO %08192d\n' 0
    exit 7
fi
printf 'PAM_TEXT_INFO identity\\040%s\\nready\n' "$1"
printf 'PAM_PROMPT_ECHO_OFF Password: \n'
IFS= read -r response || exit 4
if [ "$response" = correct-private-response ]; then
    printf 'PAM_PROMPT_ECHO_ON Verification code: \n'
    IFS= read -r code || exit 5
    [ "$code" = 123456 ] || exit 6
    printf 'SUCCESS\n'
else
    printf 'PAM_TEXT_INFO %s %s\n' "$cookie" "$response"
    printf 'PAM_ERROR_MSG Denied by PAM\nFAILURE\n'
fi
"#,
            )
            .unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            PolkitHelperConfig::with_path(path)
        });

        let service = Arc::new(PolkitService::with_helper(
            &PolkitSettings::default(),
            helper_cfg,
        ));
        let hub = BusHub::new("test", dir.path().join("media"));
        service.install_on_bus(&hub);
        let (observer, outbound) = hub.register_client(ClientRole::Public).unwrap();
        for (req_id, method, params) in [
            (
                1,
                methods::BUS_HELLO,
                json!({"protocol_version": PROTOCOL_VERSION}),
            ),
            (2, methods::TOPIC_SUBSCRIBE, json!({"topic": POLKIT_TOPIC})),
        ] {
            hub.handle_inline_message(
                observer,
                ClientMessage::request(RequestId::Number(req_id), method, Some(params)),
            );
        }
        outbound.next_line().await.unwrap();
        let baseline: Value = serde_json::from_str(&outbound.next_line().await.unwrap()).unwrap();
        assert_eq!(baseline["result"]["data"]["registered"], false);
        let (client_id, _) = hub.register_client(ClientRole::PrivilegedHost).unwrap();
        let registration = service.start_registration(
            PolkitBus::Address(address.clone()),
            &tokio::runtime::Handle::current(),
        );
        let mut fixture = Self {
            registration,
            service,
            events,
            authority,
            _logind: logind,
            address,
            destination: String::new(),
            session_id: String::new(),
            hub,
            outbound,
            host: CallerContext {
                client_id,
                role: ClientRole::PrivilegedHost,
            },
            attempts,
            dir,
            _bus: bus,
        };
        if start_authority {
            let RegistrationEvent::Register { sender, session_id } = fixture.event().await else {
                panic!("expected Authority RegisterAuthenticationAgent");
            };
            fixture.destination = sender;
            fixture.session_id = session_id;
            fixture.until(|s| s["registered"] == true).await;
        }
        fixture
    }

    async fn start_authority(&self) -> (Connection, mpsc::UnboundedReceiver<RegistrationEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let conn = timeout(
            WAIT,
            Builder::address(self.address.as_str())
                .unwrap()
                .name(AUTHORITY_NAME)
                .unwrap()
                .serve_at(AUTHORITY_PATH, MockAuthority(tx))
                .unwrap()
                .build(),
        )
        .await
        .unwrap()
        .unwrap();
        (conn, rx)
    }

    fn authority(&self) -> &Connection {
        self.authority.as_ref().expect("authority running")
    }
    async fn event(&mut self) -> RegistrationEvent {
        recv_event(&mut self.events).await
    }

    async fn until(&self, predicate: impl Fn(&Value) -> bool) -> Value {
        timeout(WAIT, async {
            loop {
                let line = self.outbound.next_line().await.unwrap();
                for secret in ["cookie-secret-", CORRECT, WRONG, "123456"] {
                    assert!(!line.contains(secret), "session.polkit leaked a secret");
                }
                let frame: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(frame["params"]["topic"], POLKIT_TOPIC);
                let state = &frame["params"]["data"];
                if predicate(state) {
                    return state.clone();
                }
            }
        })
        .await
        .expect("expected session.polkit update within timeout")
    }

    async fn prompt(&self, action: &str) -> Value {
        self.until(|s| s["active"]["action_id"] == action && s["active"]["prompt"] == "Password: ")
            .await["active"]
            .clone()
    }

    fn begin(&self, action: &str, cookie: &str, uids: &[u32]) -> JoinHandle<zbus::Result<()>> {
        spawn_begin(self.authority(), &self.destination, action, cookie, uids)
    }

    async fn cancel(&self, cookie: &str) {
        timeout(
            WAIT,
            agent(self.authority(), &self.destination)
                .await
                .call::<_, _, ()>("CancelAuthentication", &(cookie,)),
        )
        .await
        .unwrap()
        .unwrap();
    }

    async fn invoke(&self, name: &str, payload: Value) -> Result<(), RpcError> {
        invoke(&self.hub, self.host, name, payload).await
    }

    async fn respond(&self, id: &Value, response: &str) {
        self.invoke(
            "host.polkit-respond",
            json!({"request_id": id, "response": response}),
        )
        .await
        .unwrap();
    }

    async fn cancel_host(&self, id: &Value) {
        self.invoke("host.polkit-cancel", json!({"request_id": id}))
            .await
            .unwrap();
    }

    fn runs(&self) -> Vec<(u32, String)> {
        fs::read_to_string(&self.attempts)
            .unwrap()
            .lines()
            .map(|l| {
                let (pid, user) = l.split_once(' ').unwrap();
                (pid.parse().unwrap(), user.to_owned())
            })
            .collect()
    }
}

async fn recv_event(events: &mut mpsc::UnboundedReceiver<RegistrationEvent>) -> RegistrationEvent {
    timeout(WAIT, events.recv())
        .await
        .expect("Authority event within timeout")
        .unwrap()
}

fn spawn_begin(
    conn: &Connection,
    dest: &str,
    action: &str,
    cookie: &str,
    uids: &[u32],
) -> JoinHandle<zbus::Result<()>> {
    let (conn, dest, action, cookie, ids) = (
        conn.clone(),
        dest.to_owned(),
        action.to_owned(),
        cookie.to_owned(),
        identities(uids),
    );
    tokio::spawn(async move { begin(&conn, &dest, &action, &cookie, ids).await })
}

async fn agent<'a>(conn: &Connection, dest: &'a str) -> Proxy<'a> {
    Proxy::new(conn, dest, AGENT_PATH, AGENT).await.unwrap()
}

async fn begin(
    conn: &Connection,
    dest: &str,
    action: &str,
    cookie: &str,
    ids: Vec<Subject>,
) -> zbus::Result<()> {
    let details = HashMap::from([("test-detail", "detail-value")]);
    agent(conn, dest)
        .await
        .call(
            "BeginAuthentication",
            &(action, "An action", "dialog-password", details, cookie, ids),
        )
        .await
}

fn identities(uids: &[u32]) -> Vec<Subject> {
    let mut ids: Vec<_> = uids
        .iter()
        .map(|&uid| {
            (
                "unix-user".to_owned(),
                HashMap::from([("uid".to_owned(), OwnedValue::from(uid))]),
            )
        })
        .collect();
    ids.push(("unix-group".to_owned(), Dict::new()));
    ids.push(("unix-user".to_owned(), Dict::new()));
    ids
}

fn users() -> ((u32, String), (u32, String)) {
    let passwd = fs::read_to_string("/etc/passwd").unwrap();
    let mut iter = passwd.lines().filter_map(|line| {
        let mut fields = line.split(':');
        let name = fields.next()?;
        Some((fields.nth(1)?.parse::<u32>().ok()?, name.to_owned()))
    });
    let first = iter.next().unwrap();
    let second = iter.find(|u| u.0 != first.0).unwrap();
    (first, second)
}

async fn invoke(
    hub: &BusHub,
    caller: CallerContext,
    name: &str,
    payload: Value,
) -> Result<(), RpcError> {
    hub.invoke_command(
        caller,
        CommandInvokeParams {
            name: CommandName::try_new(name).unwrap(),
            args: Vec::new(),
            payload: Some(payload),
        },
    )
    .await
    .map(|_| ())
}

async fn finished(call: JoinHandle<zbus::Result<()>>) -> zbus::Result<()> {
    timeout(WAIT, call)
        .await
        .expect("BeginAuthentication resolved")
        .unwrap()
}

fn assert_dbus_error(result: zbus::Result<()>, name: &str) {
    assert!(
        matches!(&result, Err(zbus::Error::MethodError(got, _, _)) if got.as_str() == name),
        "expected {name}, got {result:?}"
    );
}

fn assert_reaped(pid: u32) {
    assert!(
        !std::path::Path::new(&format!("/proc/{pid}")).exists(),
        "helper {pid} not reaped"
    );
}

#[tokio::test]
async fn prompt_retry_and_multi_step_success_keep_credentials_off_topic() {
    let f = Fixture::new().await;
    let ((uid, username), _) = users();
    let call = f.begin("prompt", "cookie-secret-prompt", &[uid, uid, u32::MAX]);
    let prompt = f.prompt("prompt").await;
    assert_eq!(prompt["message"], "An action");
    assert_eq!(prompt["icon_name"], "dialog-password");
    assert_eq!(prompt["details"], json!({"test-detail": "detail-value"}));
    assert_eq!(
        prompt["identities"],
        json!([{"uid": uid, "username": username}])
    );
    assert_eq!(prompt["selected_uid"], uid);
    assert_eq!(prompt["echo_on"], false);
    assert_eq!(prompt["authenticating"], false);
    assert_eq!(
        prompt["info_message"],
        format!("identity {username}\nready")
    );

    let id = &prompt["request_id"];
    assert_eq!(
        f.invoke(
            "host.polkit-respond",
            json!({"request_id": id, "response": "newline\ninjection"})
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::InvalidParams
    );
    f.respond(id, WRONG).await;
    let retry = f.prompt("prompt").await;
    assert_eq!(
        (&retry["error_message"], &retry["request_id"]),
        (&json!("Denied by PAM"), id)
    );
    let runs = f.runs();
    assert_eq!(runs.len(), 2);
    assert_ne!(runs[0].0, runs[1].0);
    assert_reaped(runs[0].0);

    f.respond(id, CORRECT).await;
    let echo = f.until(|s| s["active"]["echo_on"] == true).await;
    assert_eq!(echo["active"]["prompt"], "Verification code: ");
    f.respond(id, "123456").await;
    finished(call).await.unwrap();
    f.until(|s| s["active"].is_null()).await;
    assert_reaped(runs[1].0);
}

#[tokio::test]
async fn retry_exhaustion_reaps_child_and_fails_request() {
    let f = Fixture::new().await;
    let ((uid, _), _) = users();
    let call = f.begin("exhaust", "cookie-secret-exhaust", &[uid]);
    for _ in 0..3 {
        let prompt = f.prompt("exhaust").await;
        f.respond(&prompt["request_id"], WRONG).await;
    }
    assert_dbus_error(finished(call).await, FAILED);
    f.until(|s| s["active"].is_null()).await;
    let runs = f.runs();
    assert_eq!(runs.len(), 3);
    for (pid, _) in runs {
        assert_reaped(pid);
    }
}

#[tokio::test]
async fn oversized_helper_output_fails_without_retry_and_reaps_child() {
    let f = Fixture::new().await;
    let ((uid, _), _) = users();
    let call = f.begin("oversize", "cookie-secret-oversize", &[uid]);
    assert_dbus_error(finished(call).await, FAILED);
    f.until(|s| s["active"].is_null() && s["last_error"] == "invalid Polkit helper protocol frame")
        .await;
    let runs = f.runs();
    assert_eq!(runs.len(), 1);
    assert_reaped(runs[0].0);
}

#[tokio::test]
async fn identity_switch_reaps_old_helper_and_host_cancel_reaps_replacement() {
    let f = Fixture::new().await;
    let (first, second) = users();
    let call = f.begin("switch", "cookie-secret-switch", &[first.0, second.0]);
    let old = f.prompt("switch").await;
    let target = if old["selected_uid"] == first.0 {
        second
    } else {
        first
    };
    let id = &old["request_id"];
    f.invoke(
        "host.polkit-select-identity",
        json!({"request_id": id, "uid": target.0}),
    )
    .await
    .unwrap();
    let new = f.prompt("switch").await;
    assert_eq!(
        (&new["selected_uid"], &new["request_id"]),
        (&json!(target.0), id)
    );
    let runs = f.runs();
    assert_eq!((runs.len(), runs[1].1.as_str()), (2, target.1.as_str()));
    assert_reaped(runs[0].0);
    f.cancel_host(id).await;
    assert_dbus_error(finished(call).await, CANCELLED);
    assert_reaped(runs[1].0);
}

#[tokio::test]
async fn dbus_and_host_cancellation_advance_the_queue() {
    let f = Fixture::new().await;
    let ((uid, _), _) = users();
    let first = f.begin("first", "cookie-secret-first", &[uid]);
    let old = f.prompt("first").await;
    let mut queued = f.begin("queued", "cookie-secret-queued", &[uid]);
    let result = timeout(WAIT, async {
        loop {
            f.cancel("cookie-secret-queued").await;
            tokio::select! {
                result = &mut queued => break result.unwrap(),
                _ = tokio::time::sleep(Duration::from_millis(2)) => {}
            }
        }
    })
    .await
    .unwrap();
    assert_dbus_error(result, CANCELLED);
    assert_eq!(f.runs().len(), 1);

    let next = f.begin("next", "cookie-secret-next", &[uid]);
    f.cancel("cookie-secret-first").await;
    assert_dbus_error(finished(first).await, CANCELLED);
    assert_reaped(f.runs()[0].0);
    let current = f.prompt("next").await;
    assert!(current["request_id"].as_u64() > old["request_id"].as_u64());

    let last = f.begin("last", "cookie-secret-last", &[uid]);
    f.cancel_host(&current["request_id"]).await;
    assert_dbus_error(finished(next).await, CANCELLED);
    assert_reaped(f.runs()[1].0);
    f.prompt("last").await;
    f.cancel("cookie-secret-last").await;
    assert_dbus_error(finished(last).await, CANCELLED);
}

#[tokio::test]
async fn public_commands_are_denied_and_lock_hides_active_prompt_until_unlock() {
    let f = Fixture::new().await;
    let ((uid, _), _) = users();
    let call = f.begin("locked", "cookie-secret-lock", &[uid]);
    let prompt = f.prompt("locked").await;
    let id = &prompt["request_id"];
    let commands = [
        (
            "host.polkit-respond",
            json!({"request_id": id, "response": CORRECT}),
        ),
        (
            "host.polkit-select-identity",
            json!({"request_id": id, "uid": uid}),
        ),
        ("host.polkit-cancel", json!({"request_id": id})),
    ];
    let public = CallerContext {
        role: ClientRole::Public,
        ..f.host
    };
    for (name, payload) in &commands {
        assert_eq!(
            invoke(&f.hub, public, name, payload.clone())
                .await
                .unwrap_err()
                .code,
            ErrorCode::PermissionDenied
        );
    }
    f.service.set_locked(PolkitLockState::Locked);
    assert!(f.until(|s| s["locked_suppressed"] == true).await["active"].is_null());
    for (name, payload) in &commands[..2] {
        assert_eq!(
            f.invoke(name, payload.clone()).await.unwrap_err().code,
            ErrorCode::Disabled
        );
    }
    f.service.set_locked(PolkitLockState::Unlocked);
    assert_eq!(f.prompt("locked").await, prompt);
    f.service.set_locked(PolkitLockState::Locked);
    f.cancel_host(id).await;
    assert_dbus_error(finished(call).await, CANCELLED);
    assert_reaped(f.runs()[0].0);
}

#[tokio::test]
async fn authority_only_and_clean_unregister_on_disable_and_shutdown() {
    let mut f = Fixture::new().await;
    let outsider = Builder::address(f.address.as_str())
        .unwrap()
        .build()
        .await
        .unwrap();
    let ((uid, _), _) = users();
    assert_dbus_error(
        timeout(
            WAIT,
            begin(
                &outsider,
                &f.destination,
                "forged",
                "cookie-secret-forged",
                identities(&[uid]),
            ),
        )
        .await
        .unwrap(),
        "org.freedesktop.PolicyKit1.Error.NotAuthorized",
    );
    let call = f.begin("cancel", "cookie-secret-authority", &[uid]);
    f.prompt("cancel").await;
    let denied = agent(&outsider, &f.destination)
        .await
        .call::<_, _, ()>("CancelAuthentication", &("cookie-secret-authority",))
        .await;
    assert_dbus_error(denied, "org.freedesktop.PolicyKit1.Error.NotAuthorized");
    f.cancel("cookie-secret-authority").await;
    assert_dbus_error(finished(call).await, CANCELLED);

    let call = f.begin("disable", "cookie-secret-disable", &[uid]);
    f.prompt("disable").await;
    f.service.set_enabled(PolkitEnabled::Disabled);
    assert_dbus_error(finished(call).await, CANCELLED);
    assert!(matches!(f.event().await, RegistrationEvent::Unregister(s) if s == f.destination));
    f.until(|s| s["enabled"] == false && s["registered"] == false)
        .await;
    assert_reaped(f.runs()[1].0);

    f.service.set_enabled(PolkitEnabled::Enabled);
    let RegistrationEvent::Register { sender, .. } = f.event().await else {
        panic!("expected re-register");
    };
    f.destination = sender;
    f.until(|s| s["registered"] == true).await;
    let active = f.begin("disconnect", "cookie-secret-disconnect", &[uid]);
    f.prompt("disconnect").await;
    f.hub.retire_client(f.host.client_id);
    assert_dbus_error(finished(active).await, CANCELLED);
    assert_reaped(f.runs()[2].0);

    let Fixture {
        registration,
        mut events,
        destination,
        _bus,
        ..
    } = f;
    registration.shutdown().await;
    assert!(
        matches!(recv_event(&mut events).await, RegistrationEvent::Unregister(s) if s == destination)
    );
}

#[tokio::test]
async fn dropping_the_service_cancels_the_helper_and_unregisters() {
    let f = Fixture::new().await;
    let ((uid, _), _) = users();
    let call = f.begin("drop", "cookie-secret-drop", &[uid]);
    f.prompt("drop").await;
    let process = PathBuf::from(format!("/proc/{}", f.runs()[0].0));
    let Fixture {
        registration,
        service,
        mut events,
        destination,
        authority: _a,
        _bus,
        ..
    } = f;
    drop(service);
    assert_dbus_error(finished(call).await, CANCELLED);
    assert!(
        matches!(recv_event(&mut events).await, RegistrationEvent::Unregister(s) if s == destination)
    );
    timeout(WAIT, async {
        while process.exists() {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .expect("dropped service reaped its helper");
    registration.shutdown().await;
}

#[tokio::test]
async fn late_authority_startup_owner_loss_and_restart_self_heal_without_settings_toggle() {
    let f = Fixture::start(false, LogindMode::ByPid, None).await;
    let ((uid, _), _) = users();

    // Initial registration fails because org.freedesktop.PolicyKit1 has no owner yet.
    f.until(|s| s["enabled"] == true && s["registered"] == false && s["last_error"].is_string())
        .await;

    // Starting authority1 self-heals registration without toggling settings.
    let (authority1, mut events1) = f.start_authority().await;
    let RegistrationEvent::Register { sender: dest1, .. } = recv_event(&mut events1).await else {
        panic!("expected Register on late startup");
    };
    f.until(|s| s["registered"] == true && s["last_error"].is_null())
        .await;

    // Losing authority1 mid-authentication cancels the request, reaps the helper, and unregisters.
    let interrupted = spawn_begin(
        &authority1,
        &dest1,
        "owner-loss",
        "cookie-secret-owner-loss",
        &[uid],
    );
    f.prompt("owner-loss").await;
    assert!(authority1.release_name(AUTHORITY_NAME).await.unwrap());
    assert_dbus_error(finished(interrupted).await, CANCELLED);
    f.until(|s| s["enabled"] == true && s["registered"] == false && s["last_error"].is_string())
        .await;
    assert_reaped(f.runs()[0].0);
    assert!(matches!(
        recv_event(&mut events1).await,
        RegistrationEvent::Unregister(_)
    ));

    // Starting authority2 self-heals WITHOUT toggling settings and serves authentication end-to-end.
    let (authority2, mut events2) = f.start_authority().await;
    let RegistrationEvent::Register { sender: dest2, .. } = recv_event(&mut events2).await else {
        panic!("expected Register after Authority restart");
    };
    f.until(|s| s["registered"] == true && s["last_error"].is_null())
        .await;

    let call = spawn_begin(
        &authority2,
        &dest2,
        "restarted-action",
        "cookie-secret-restarted",
        &[uid],
    );
    let id = f.prompt("restarted-action").await["request_id"].clone();
    f.respond(&id, CORRECT).await;
    f.until(|s| s["active"]["echo_on"] == true).await;
    f.respond(&id, "123456").await;
    finished(call).await.unwrap();

    // Toggling enabled off/on while no Authority is running still reports unavailability.
    assert!(authority2.release_name(AUTHORITY_NAME).await.unwrap());
    f.until(|s| s["registered"] == false && s["last_error"].is_string())
        .await;
    f.service.set_enabled(PolkitEnabled::Disabled);
    f.until(|s| s["enabled"] == false).await;
    f.service.set_enabled(PolkitEnabled::Enabled);
    f.until(|s| s["enabled"] == true && s["registered"] == false && s["last_error"].is_string())
        .await;
    f.registration.shutdown().await;
}

#[tokio::test]
async fn socket_activated_helper_binary_fallback_and_getpwuid_r_nss_identity() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as AsyncBufReader};
    use tokio::net::UnixListener;

    let scratch = TempDir::new().unwrap();
    let empty_passwd = scratch.path().join("empty-passwd");
    fs::write(&empty_passwd, "").unwrap();
    let sock_path = scratch.path().join("agent-helper.socket");
    let listener = UnixListener::bind(&sock_path).unwrap();
    let (closed_tx, closed_rx) = tokio::sync::oneshot::channel::<()>();

    let server_task = tokio::spawn(async move {
        // Request 1: normal socket prompt + success
        let (stream, _) = listener.accept().await.unwrap();
        let (rd, mut wr) = stream.into_split();
        let mut lines = AsyncBufReader::new(rd).lines();
        assert!(!lines.next_line().await.unwrap().unwrap().is_empty());
        assert_eq!(
            lines.next_line().await.unwrap().unwrap(),
            "cookie-secret-socket-1"
        );
        wr.write_all(b"PAM_PROMPT_ECHO_OFF Socket password: \n")
            .await
            .unwrap();
        assert_eq!(
            lines.next_line().await.unwrap().unwrap(),
            "socket-secret-pw"
        );
        wr.write_all(b"SUCCESS\n").await.unwrap();

        // Request 2: cancellation closes socket stream promptly
        let (stream2, _) = listener.accept().await.unwrap();
        let (rd2, mut wr2) = stream2.into_split();
        let mut lines2 = AsyncBufReader::new(rd2).lines();
        let _ = (
            lines2.next_line().await.unwrap().unwrap(),
            lines2.next_line().await.unwrap().unwrap(),
        );
        wr2.write_all(b"PAM_PROMPT_ECHO_OFF Cancel me: \n")
            .await
            .unwrap();
        assert!(
            lines2.next_line().await.unwrap().is_none(),
            "cancelled request must close helper socket"
        );
        let _ = closed_tx.send(());
    });

    // 1. Socket-only helper (binary = None) with empty /etc/passwd (forcing getpwuid_r).
    let cfg = PolkitHelperConfig::with_socket_and_binary(&sock_path, None)
        .with_passwd_path(&empty_passwd);
    let f = Fixture::start(true, LogindMode::ByPid, Some(cfg)).await;
    let euid = current_euid();

    let call1 = f.begin("socket-auth", "cookie-secret-socket-1", &[euid]);
    let prompt1 = f
        .until(|s| s["active"]["prompt"] == "Socket password: ")
        .await;
    assert_eq!(prompt1["active"]["selected_uid"], euid);
    f.respond(&prompt1["active"]["request_id"], "socket-secret-pw")
        .await;
    finished(call1).await.unwrap();

    let call2 = f.begin("socket-cancel", "cookie-secret-socket-2", &[euid]);
    let prompt2 = f.until(|s| s["active"]["prompt"] == "Cancel me: ").await;
    f.cancel_host(&prompt2["active"]["request_id"]).await;
    assert_dbus_error(finished(call2).await, CANCELLED);
    timeout(WAIT, closed_rx)
        .await
        .expect("socket server saw EOF")
        .unwrap();
    server_task.await.unwrap();

    // 2. ECONNREFUSED dead socket falls back cleanly to binary helper.
    let Fixture {
        registration,
        mut events,
        authority,
        address,
        dir,
        _bus,
        ..
    } = f;
    let authority = authority.unwrap();
    registration.shutdown().await;
    let _ = recv_event(&mut events).await;

    let dead_sock = dir.path().join("dead-helper.socket");
    drop(std::os::unix::net::UnixListener::bind(&dead_sock).unwrap());
    let fallback_bin = dir.path().join("fallback-helper");
    fs::write(
        &fallback_bin,
        "#!/bin/sh\nIFS= read -r _cookie || exit 2\nprintf 'SUCCESS\\n'\n",
    )
    .unwrap();
    fs::set_permissions(&fallback_bin, fs::Permissions::from_mode(0o700)).unwrap();

    let fb_svc = Arc::new(PolkitService::with_helper(
        &PolkitSettings::default(),
        PolkitHelperConfig::with_socket_and_binary(&dead_sock, Some(fallback_bin)),
    ));
    let fb_hub = BusHub::new("test2", dir.path().join("media2"));
    fb_svc.install_on_bus(&fb_hub);
    let fb_reg = fb_svc.start_registration(
        PolkitBus::Address(address),
        &tokio::runtime::Handle::current(),
    );
    let RegistrationEvent::Register {
        sender: dest_fb, ..
    } = recv_event(&mut events).await
    else {
        panic!("expected Register for fallback service");
    };
    begin(
        &authority,
        &dest_fb,
        "fallback-action",
        "cookie-secret-fb",
        identities(&[euid]),
    )
    .await
    .expect("ECONNREFUSED socket must fall back to binary helper");
    fb_reg.shutdown().await;
}

#[tokio::test]
async fn polkit_registration_falls_back_to_auto_session_verifies_uid_and_extracts_concrete_id() {
    let f = Fixture::start(true, LogindMode::AutoOnly, None).await;
    assert_eq!(
        f.session_id, "graphical-7",
        "must pass concrete Session.Id and never literal 'auto'"
    );
    f.registration.shutdown().await;
}
