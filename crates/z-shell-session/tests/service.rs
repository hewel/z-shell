use serde_json::{Value, json};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;
use z_shell_bus::{BusHub, CallerContext};
use z_shell_config::{IdleRuleAction, IdleRuleSettings, IdleSettings};
use z_shell_protocol::{
    ClientMessage, ClientRole, CommandInvokeParams, CommandName, ErrorCode, InhibitorScope,
    PROTOCOL_VERSION, RequestId, RpcError, ServerMessage, decode_server_line, methods,
};
use z_shell_session::coordinator::{
    LockPhaseName, SleepInhibitor, SleepInhibitorError, SleepSignal,
};
use z_shell_session::idle::SleepBlockStatus;
use z_shell_session::pam::{
    AuthFuture, AuthOutcome, Authenticator, Credentials, MockAuthenticator,
};
use z_shell_session::service::{SessionService, resolve_effective_username};
use z_shell_session::wayland_idle::WaylandIdleEvent;

type Gate = (Arc<Notify>, Arc<Notify>);

fn gate() -> Gate {
    (Arc::new(Notify::new()), Arc::new(Notify::new()))
}

#[derive(Debug, Default)]
struct MockSleep {
    held: Mutex<bool>,
    acquisitions: Mutex<u32>,
    block_held: Mutex<bool>,
    block_fail: Mutex<Option<String>>,
    block_gate: Mutex<Option<Gate>>,
    suspends: Mutex<u32>,
    suspend_fail: Mutex<Option<String>>,
    suspend_gate: Mutex<Option<Gate>>,
}

impl MockSleep {
    fn suspends(&self) -> u32 {
        *self.suspends.lock().unwrap()
    }
}

impl SleepInhibitor for MockSleep {
    fn acquire(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), SleepInhibitorError>> + Send + '_>> {
        Box::pin(async move {
            *self.held.lock().unwrap() = true;
            *self.acquisitions.lock().unwrap() += 1;
            Ok(())
        })
    }
    fn release(&self) {
        *self.held.lock().unwrap() = false;
    }
    fn is_held(&self) -> bool {
        *self.held.lock().unwrap()
    }

    fn acquire_sleep_block(
        &self,
        _: &str,
    ) -> Pin<Box<dyn Future<Output = Result<(), SleepInhibitorError>> + Send + '_>> {
        let gate = self.block_gate.lock().unwrap().clone();
        let fail = self.block_fail.lock().unwrap().clone();
        Box::pin(async move {
            if let Some((entered, release)) = gate {
                entered.notify_waiters();
                release.notified().await;
            }
            if let Some(reason) = fail {
                return Err(SleepInhibitorError::new(reason));
            }
            *self.block_held.lock().unwrap() = true;
            Ok(())
        })
    }
    fn release_sleep_block(&self) {
        *self.block_held.lock().unwrap() = false;
    }
    fn is_sleep_block_held(&self) -> bool {
        *self.block_held.lock().unwrap()
    }

    fn suspend(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), SleepInhibitorError>> + Send + '_>> {
        let gate = self.suspend_gate.lock().unwrap().clone();
        let fail = self.suspend_fail.lock().unwrap().clone();
        Box::pin(async move {
            if let Some((entered, release)) = gate {
                entered.notify_waiters();
                release.notified().await;
            }
            if let Some(reason) = fail {
                return Err(SleepInhibitorError::new(reason));
            }
            *self.suspends.lock().unwrap() += 1;
            Ok(())
        })
    }
}

fn hub() -> BusHub {
    BusHub::new("test", PathBuf::from("/tmp/z-shell-session-test-media"))
}

fn service(authenticator: Arc<dyn Authenticator>) -> (Arc<SessionService>, Arc<MockSleep>, BusHub) {
    let inhibitor = Arc::new(MockSleep::default());
    let service = Arc::new(
        SessionService::new(
            "daemon-test",
            authenticator,
            inhibitor.clone(),
            &IdleSettings::default(),
        )
        .with_account_resolver(|| Ok("alice".to_owned())),
    );
    let hub = hub();
    service.install_on_bus(&hub);
    (service, inhibitor, hub)
}

async fn invoke_as(
    hub: &BusHub,
    caller: CallerContext,
    name: &str,
    payload: Value,
) -> Result<Value, RpcError> {
    let params = CommandInvokeParams {
        name: CommandName::try_new(name).unwrap(),
        args: Vec::new(),
        payload: Some(payload),
    };
    hub.invoke_command(caller, params)
        .await
        .map(|r| r.data.unwrap_or(Value::Null))
}

async fn host(hub: &BusHub, name: &str, payload: Value) -> Result<Value, RpcError> {
    invoke_as(
        hub,
        CallerContext {
            client_id: 99,
            role: ClientRole::PrivilegedHost,
        },
        name,
        payload,
    )
    .await
}

async fn public(hub: &BusHub, name: &str, payload: Value) -> Result<Value, RpcError> {
    invoke_as(
        hub,
        CallerContext {
            client_id: 99,
            role: ClientRole::Public,
        },
        name,
        payload,
    )
    .await
}

async fn caffeine(hub: &BusHub, payload: Value) -> Result<Value, RpcError> {
    public(hub, "idle.caffeine", payload).await
}

fn scope(lock_id: u64, generation: u64) -> Value {
    json!({"lock_id": lock_id, "ui_session_generation": generation})
}

fn connect_host(hub: &BusHub) -> CallerContext {
    let (client_id, _) = hub.register_client(ClientRole::PrivilegedHost).unwrap();
    CallerContext {
        client_id,
        role: ClientRole::PrivilegedHost,
    }
}

async fn register_gen(hub: &BusHub, generation: u64) {
    host(
        hub,
        "host.session-register",
        json!({"ui_session_generation": generation}),
    )
    .await
    .unwrap();
}

async fn lock_session(service: &SessionService, hub: &BusHub, generation: u64) -> u64 {
    register_gen(hub, generation).await;
    public(hub, "lock.request", json!({})).await.unwrap();
    let lock_id = service.lock_snapshot().lock_id.unwrap();
    host(hub, "host.lock-ack", scope(lock_id, generation))
        .await
        .unwrap();
    lock_id
}

async fn configure_idle_rule(
    service: &Arc<SessionService>,
    name: &str,
    action: IdleRuleAction,
) -> (usize, u64) {
    service
        .apply_settings(&IdleSettings {
            pre_action_fade_seconds: 0,
            fallback_locker: None,
            rules: Some(vec![IdleRuleSettings {
                name: name.into(),
                enabled: true,
                timeout_seconds: 30,
                locked_timeout_seconds: None,
                action,
                resume_command: None,
                pre_action_fade_seconds: Some(0),
            }]),
        })
        .await;
    let (rule_index, token, _) = service.active_idle_watches()[0];
    (rule_index, token)
}

#[tokio::test]
async fn every_host_command_is_hard_denied_on_the_public_channel() {
    let (_service, _, hub) = service(Arc::new(MockAuthenticator::new([
        AuthOutcome::Authenticated,
    ])));
    let cases = [
        ("host.session-register", json!({"ui_session_generation": 1})),
        ("host.lock-ack", scope(1, 1)),
        (
            "host.lock-failed",
            json!({"lock_id": 1, "reason": "finished"}),
        ),
        (
            "host.lock-authenticate",
            json!({"username": "alice", "password": "public-secret", "lock_id": 1, "ui_session_generation": 1}),
        ),
        (
            "host.lock-consume-unlock",
            json!({"token": "token", "lock_id": 1, "ui_session_generation": 1}),
        ),
        ("host.lock-unlock-complete", scope(1, 1)),
        (
            "host.lock-unlock-failed",
            json!({"lock_id": 1, "ui_session_generation": 1, "reason": "vetoed"}),
        ),
        ("host.suspend", json!({})),
        ("power.suspend", json!({})),
    ];
    for (cmd, payload) in cases {
        let denied = public(&hub, cmd, payload)
            .await
            .expect_err("public host command must fail");
        assert_eq!(denied.code, ErrorCode::PermissionDenied, "{cmd}");
        assert!(!denied.message.contains("public-secret"));
    }
}

#[tokio::test]
async fn bus_lock_flow_requires_matching_ack_and_returns_single_use_scoped_approval() {
    let (service, _, hub) = service(Arc::new(MockAuthenticator::new([
        AuthOutcome::Authenticated,
    ])));
    register_gen(&hub, 42).await;
    let actions = public(&hub, "lock.request", json!({})).await.unwrap();
    assert_eq!(actions[0]["action"], "request_host_lock");
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Engaging);
    let lock_id = service.lock_snapshot().lock_id.unwrap();

    // Wrong ui_session_generation or lock_id must never transition to Locked.
    for bad in [scope(lock_id, 43), scope(lock_id + 1, 42)] {
        assert!(host(&hub, "host.lock-ack", bad).await.is_err());
    }
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Engaging);

    assert_eq!(
        host(&hub, "host.lock-ack", scope(lock_id, 42))
            .await
            .unwrap(),
        json!([])
    );
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Locked);

    let approval = host(&hub, "host.lock-authenticate", json!({"username": "alice", "password": "never-broadcast", "lock_id": lock_id, "ui_session_generation": 42})).await.unwrap();
    assert!(!approval.to_string().contains("never-broadcast"));
    assert!(
        !serde_json::to_string(&service.lock_snapshot())
            .unwrap()
            .contains("never-broadcast")
    );

    // Approval consumption is scoped to exact lock_id & ui_session_generation and is single-use.
    for bad in [
        json!({"token": approval["token"], "lock_id": lock_id, "ui_session_generation": 43}),
        json!({"token": approval["token"], "lock_id": lock_id + 1, "ui_session_generation": 42}),
    ] {
        assert!(host(&hub, "host.lock-consume-unlock", bad).await.is_err());
    }
    let tok = json!({"token": approval["token"], "lock_id": lock_id, "ui_session_generation": 42});
    let consumed = host(&hub, "host.lock-consume-unlock", tok.clone())
        .await
        .unwrap();
    assert_eq!(consumed["phase"], "unlocking");
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Unlocking);
    let replay = host(&hub, "host.lock-consume-unlock", tok)
        .await
        .unwrap_err();
    assert_eq!(replay.code, ErrorCode::InvalidParams);

    // Unlock completion also checks lock_id, ui_session_generation, and phase.
    for bad in [scope(lock_id + 1, 42), scope(lock_id, 43)] {
        assert!(host(&hub, "host.lock-unlock-complete", bad).await.is_err());
    }
    host(&hub, "host.lock-unlock-complete", scope(lock_id, 42))
        .await
        .unwrap();
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Unlocked);
    assert!(
        host(&hub, "host.lock-unlock-complete", scope(lock_id, 42))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn consume_unlock_returns_committed_lock_topic_revision_after_authenticate_publish() {
    let (service, _, hub) = service(Arc::new(MockAuthenticator::new([
        AuthOutcome::Authenticated,
    ])));
    let lock_id = lock_session(&service, &hub, 1).await;

    let (public_id, outbound) = hub.register_client(ClientRole::Public).unwrap();
    hub.handle_inline_message(
        public_id,
        ClientMessage::request(
            RequestId::Number(1),
            methods::BUS_HELLO,
            Some(json!({"protocol_version": PROTOCOL_VERSION})),
        ),
    );
    hub.handle_inline_message(
        public_id,
        ClientMessage::request(
            RequestId::Number(2),
            methods::TOPIC_SUBSCRIBE,
            Some(json!({"topic": "session.lock"})),
        ),
    );
    let _hello = outbound.next_line().await.unwrap();
    let subscribed = decode_server_line(&outbound.next_line().await.unwrap()).unwrap();
    let initial_rev = match subscribed {
        ServerMessage::Ok { result, .. } => result["revision"].as_u64().unwrap(),
        other => panic!("expected topic.subscribe ok, got {other:?}"),
    };

    let approval = host(
        &hub,
        "host.lock-authenticate",
        json!({"username": "alice", "password": "secret", "lock_id": lock_id, "ui_session_generation": 1}),
    )
    .await
    .unwrap();
    let auth_update = decode_server_line(&outbound.next_line().await.unwrap()).unwrap();
    let auth_rev = match auth_update {
        ServerMessage::Notification { method, params } if method == methods::TOPIC_UPDATE => {
            assert_eq!(params["topic"], "session.lock");
            assert_eq!(params["data"]["phase"], "locked");
            params["revision"].as_u64().unwrap()
        }
        other => panic!("expected session.lock update from authenticate, got {other:?}"),
    };
    assert!(
        auth_rev > initial_rev,
        "auth update revision {auth_rev} must exceed initial revision {initial_rev}"
    );

    let consumed = host(
        &hub,
        "host.lock-consume-unlock",
        json!({"token": approval["token"], "lock_id": lock_id, "ui_session_generation": 1}),
    )
    .await
    .unwrap();
    let consume_update = decode_server_line(&outbound.next_line().await.unwrap()).unwrap();
    let consume_rev = match consume_update {
        ServerMessage::Notification { method, params } if method == methods::TOPIC_UPDATE => {
            assert_eq!(params["topic"], "session.lock");
            assert_eq!(params["data"]["phase"], "unlocking");
            params["revision"].as_u64().unwrap()
        }
        other => panic!("expected session.lock update from consume-unlock, got {other:?}"),
    };

    assert_eq!(consumed["phase"], "unlocking");
    assert_eq!(consumed["lock_id"], lock_id);
    assert_eq!(consumed["revision"].as_u64(), Some(consume_rev));
    assert!(
        consume_rev > auth_rev,
        "consume revision {consume_rev} must exceed auth revision {auth_rev}"
    );
}

#[tokio::test]
async fn old_connection_cannot_mutate_or_disconnect_replacement_with_same_generation() {
    let (service, _, hub) = service(Arc::new(MockAuthenticator::new([
        AuthOutcome::Authenticated,
    ])));
    let (old, new) = (connect_host(&hub), connect_host(&hub));
    invoke_as(
        &hub,
        old,
        "host.session-register",
        json!({"ui_session_generation": 1}),
    )
    .await
    .unwrap();
    service.request_lock().await.unwrap();
    let lock_id = service.lock_snapshot().lock_id.unwrap();
    let valid_scope = scope(lock_id, 1);
    invoke_as(
        &hub,
        new,
        "host.session-register",
        json!({"ui_session_generation": 1}),
    )
    .await
    .unwrap();
    hub.retire_client(old.client_id);
    tokio::task::yield_now().await;

    let stale = [
        ("host.lock-ack", valid_scope.clone()),
        (
            "host.lock-failed",
            json!({"lock_id": lock_id, "reason": "refused"}),
        ),
        (
            "host.lock-authenticate",
            json!({"lock_id": lock_id, "ui_session_generation": 1, "password": "pw"}),
        ),
        (
            "host.lock-consume-unlock",
            json!({"lock_id": lock_id, "ui_session_generation": 1, "token": "stale"}),
        ),
        ("host.lock-unlock-complete", valid_scope.clone()),
        (
            "host.lock-unlock-failed",
            json!({"lock_id": lock_id, "ui_session_generation": 1, "reason": "vetoed"}),
        ),
    ];
    for (cmd, payload) in stale {
        let err = invoke_as(&hub, old, cmd, payload).await.expect_err(cmd);
        assert_eq!(err.code, ErrorCode::Disabled, "{cmd}: {err}");
        assert_eq!(err.message, "privileged host is disconnected", "{cmd}");
    }
    invoke_as(&hub, new, "host.lock-ack", valid_scope)
        .await
        .unwrap();
    assert!(service.lock_snapshot().host_connected);
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Locked);
}

#[tokio::test]
async fn engaging_host_retirement_aborts_shell_and_idle_suspend_without_stranding_hold() {
    for idle in [false, true] {
        let (service, inhibitor, hub) = service(Arc::new(MockAuthenticator::new([
            AuthOutcome::Authenticated,
        ])));
        let caller = connect_host(&hub);
        invoke_as(
            &hub,
            caller,
            "host.session-register",
            json!({"ui_session_generation": 1}),
        )
        .await
        .unwrap();
        if idle {
            let (rule_index, token) =
                configure_idle_rule(&service, "sleep", IdleRuleAction::Suspend).await;
            service
                .handle_wayland_idle(WaylandIdleEvent::Idled { rule_index, token })
                .await;
        } else {
            invoke_as(&hub, caller, "host.suspend", json!({}))
                .await
                .unwrap();
        }
        assert_eq!(service.lock_snapshot().phase, LockPhaseName::Engaging);
        assert!(service.lock_snapshot().sleep_hold);

        hub.retire_client(caller.client_id);
        tokio::time::timeout(Duration::from_secs(1), async {
            while service.lock_snapshot().host_connected || !inhibitor.is_held() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("retirement re-arms the delay inhibitor");
        assert!(!service.lock_snapshot().sleep_hold);
        assert_eq!(inhibitor.suspends(), 0);

        let replacement = connect_host(&hub);
        invoke_as(
            &hub,
            replacement,
            "host.session-register",
            json!({"ui_session_generation": 1}),
        )
        .await
        .unwrap();
        let lock_id = service.lock_snapshot().lock_id.unwrap();
        invoke_as(&hub, replacement, "host.lock-ack", scope(lock_id, 1))
            .await
            .unwrap();
        invoke_as(
            &hub,
            replacement,
            "host.lock-authenticate",
            json!({"lock_id": lock_id, "ui_session_generation": 1, "password": "pw"}),
        )
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn lock_failure_rearms_aborted_shell_hold_but_preserves_external_sleep() {
    for external in [false, true] {
        let (service, inhibitor, hub) = service(Arc::new(MockAuthenticator::new([])));
        let caller = connect_host(&hub);
        invoke_as(
            &hub,
            caller,
            "host.session-register",
            json!({"ui_session_generation": 1}),
        )
        .await
        .unwrap();
        invoke_as(&hub, caller, "host.suspend", json!({}))
            .await
            .unwrap();
        if external {
            service
                .handle_sleep_signal(SleepSignal::PrepareForSleep)
                .await;
        }
        let lock_id = service.lock_snapshot().lock_id.unwrap();
        let res = invoke_as(
            &hub,
            caller,
            "host.lock-failed",
            json!({"lock_id": lock_id, "reason": "compositor refused lock"}),
        )
        .await;
        if external {
            assert_eq!(res.unwrap()[0]["action"], "unacknowledged_suspend");
            assert!(service.lock_snapshot().sleep_hold);
            assert!(!inhibitor.is_held());
        } else {
            assert_eq!(res.unwrap_err().code, ErrorCode::Disabled);
            assert!(!service.lock_snapshot().sleep_hold);
            assert!(inhibitor.is_held());
        }
        assert_eq!(inhibitor.suspends(), 0);
    }
}

#[derive(Debug)]
struct GatedAuthenticator {
    release: Notify,
    entered: AtomicBool,
    gate_next: AtomicBool,
}

impl Authenticator for GatedAuthenticator {
    fn authenticate(&self, _: Credentials) -> AuthFuture<'_> {
        Box::pin(async move {
            if self.gate_next.swap(false, Ordering::SeqCst) {
                self.entered.store(true, Ordering::SeqCst);
                self.release.notified().await;
            }
            AuthOutcome::Authenticated
        })
    }
}

#[tokio::test]
async fn in_flight_bus_auth_is_stale_after_sleep_hold_and_wake_rearms_delay_for_fresh_auth() {
    let auth = Arc::new(GatedAuthenticator {
        release: Notify::new(),
        entered: AtomicBool::new(false),
        gate_next: AtomicBool::new(true),
    });
    let (service, inhibitor, hub) = service(auth.clone());
    service.arm_sleep_delay().await.unwrap();
    let lock_id = lock_session(&service, &hub, 1).await;
    let payload = json!({"username": "alice", "password": "secret", "lock_id": lock_id, "ui_session_generation": 1});

    let task = tokio::spawn({
        let (hub, payload) = (hub.clone(), payload.clone());
        async move { host(&hub, "host.lock-authenticate", payload).await }
    });
    while !auth.entered.load(Ordering::SeqCst) {
        tokio::task::yield_now().await;
    }
    service
        .handle_sleep_signal(SleepSignal::PrepareForSleep)
        .await;
    assert!(service.lock_snapshot().sleep_hold);
    assert!(!inhibitor.is_held());
    auth.release.notify_waiters();
    assert_eq!(task.await.unwrap().unwrap_err().code, ErrorCode::Disabled);
    assert_eq!(
        host(&hub, "host.lock-authenticate", payload.clone())
            .await
            .unwrap_err()
            .code,
        ErrorCode::Disabled
    );

    service.handle_sleep_signal(SleepSignal::Wake).await;
    assert!(!service.lock_snapshot().sleep_hold);
    assert!(inhibitor.is_held());
    assert_eq!(*inhibitor.acquisitions.lock().unwrap(), 2);
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Locked);
    assert!(
        host(&hub, "host.lock-authenticate", payload).await.unwrap()["token"]
            .as_str()
            .is_some()
    );
}

#[tokio::test]
async fn hub_inhibitor_acquire_syncs_into_session_idle_state() {
    let (service, _, hub) = service(Arc::new(MockAuthenticator::new([])));
    let (client_id, outbound) = hub.register_client(ClientRole::Public).unwrap();
    for (id, method, params) in [
        (
            1,
            methods::BUS_HELLO,
            json!({"protocol_version": PROTOCOL_VERSION}),
        ),
        (
            2,
            methods::INHIBITOR_ACQUIRE,
            json!({"scope": InhibitorScope::Idle, "reason": "presentation"}),
        ),
    ] {
        hub.handle_inline_message(
            client_id,
            ClientMessage::request(RequestId::Number(id), method, Some(params)),
        );
    }
    outbound.next_line().await.unwrap();
    let ack = outbound.next_line().await.unwrap();
    assert!(matches!(
        decode_server_line(&ack).unwrap(),
        ServerMessage::Ok { .. }
    ));
    tokio::time::timeout(Duration::from_secs(2), async {
        while !service
            .idle_snapshot()
            .active_inhibitors
            .iter()
            .any(|e| e.reason == "presentation")
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("inhibitor sync");
}

#[tokio::test]
async fn keep_awake_presets_sleep_block_failure_and_timed_expiry() {
    let (service, inhibitor, hub) = service(Arc::new(MockAuthenticator::new([])));
    let init = service.idle_snapshot();
    assert!(!init.caffeine);
    assert_eq!(init.caffeine_scope, InhibitorScope::Sleep);
    assert_eq!(init.caffeine_duration_seconds, Some(3600));
    assert_eq!(init.caffeine_expires_at_ms, None);
    assert!(!inhibitor.is_sleep_block_held());
    assert_eq!(init.sleep_block_status, SleepBlockStatus::Inactive);

    for invalid in [0_u64, 86_401_u64] {
        let err = caffeine(&hub, json!({"enabled": true, "duration_seconds": invalid}))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidParams);
    }

    // Legacy `{enabled: true}` holds sleep:block FD; `{enabled: false}` releases it.
    let on = caffeine(&hub, json!({"enabled": true})).await.unwrap();
    assert!(inhibitor.is_sleep_block_held());
    assert_eq!(on["sleep_block_status"]["status"], "held");
    let off = caffeine(&hub, json!({"enabled": false})).await.unwrap();
    assert!(!inhibitor.is_sleep_block_held());
    assert_eq!(off["sleep_block_status"]["status"], "inactive");

    // Sleep-block failure stays observable while local caffeine remains active.
    *inhibitor.block_fail.lock().unwrap() = Some("logind denied inhibit".into());
    let degraded = caffeine(&hub, json!({"enabled": true})).await.unwrap();
    assert_eq!(degraded["caffeine"], true);
    assert_eq!(degraded["sleep_block_status"]["status"], "unavailable");
    assert_eq!(
        degraded["sleep_block_status"]["reason"],
        "logind denied inhibit"
    );
    assert!(!inhibitor.is_sleep_block_held());
    assert_eq!(
        service.idle_snapshot().sleep_block_status,
        SleepBlockStatus::Unavailable {
            reason: "logind denied inhibit".into()
        }
    );
    caffeine(&hub, json!({"enabled": false})).await.unwrap();
    assert_eq!(
        service.idle_snapshot().sleep_block_status,
        SleepBlockStatus::Inactive
    );
    *inhibitor.block_fail.lock().unwrap() = None;

    // Re-arming timed 1s with indefinite `null` clears expiry and persists across off/on.
    let armed = caffeine(&hub, json!({"enabled": true, "duration_seconds": 1}))
        .await
        .unwrap();
    assert_eq!(armed["caffeine_duration_seconds"], 1);
    assert!(armed["caffeine_expires_at_ms"].is_u64());
    let indef = caffeine(&hub, json!({"enabled": true, "duration_seconds": null}))
        .await
        .unwrap();
    assert!(indef["caffeine_duration_seconds"].is_null());
    assert!(indef["caffeine_expires_at_ms"].is_null());
    assert_eq!(
        caffeine(&hub, json!({"extend_seconds": 900}))
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidParams,
    );
    caffeine(&hub, json!({"enabled": false})).await.unwrap();
    assert_eq!(service.idle_snapshot().caffeine_duration_seconds, None);
    caffeine(&hub, json!({"enabled": true})).await.unwrap();
    assert_eq!(service.idle_snapshot().caffeine_duration_seconds, None);
    assert_eq!(service.idle_snapshot().caffeine_expires_at_ms, None);

    // Timed 1s Keep awake auto-expires and releases sleep:block FD while remembering preset 1s.
    caffeine(&hub, json!({"enabled": true, "duration_seconds": 1}))
        .await
        .unwrap();
    assert!(inhibitor.is_sleep_block_held());
    tokio::time::timeout(Duration::from_secs(3), async {
        while service.idle_snapshot().caffeine || inhibitor.is_sleep_block_held() {
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("timed Keep awake must auto-expire and release sleep:block FD");
    let expired = service.idle_snapshot();
    assert_eq!(expired.sleep_block_status, SleepBlockStatus::Inactive);
    assert_eq!(expired.caffeine_expires_at_ms, None);
    assert_eq!(expired.caffeine_duration_seconds, Some(1));
    assert_eq!(
        caffeine(&hub, json!({"extend_seconds": 900}))
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidParams,
    );
}

#[tokio::test]
async fn keep_awake_extension_adds_to_the_deadline_without_changing_the_next_activation() {
    let (service, _, hub) = service(Arc::new(MockAuthenticator::new([])));
    let start = caffeine(&hub, json!({"enabled": true, "duration_seconds": 3600}))
        .await
        .unwrap();
    let deadline = start["caffeine_expires_at_ms"].as_u64().unwrap();
    for invalid in [
        json!({"extend_seconds": 0}),
        json!({"extend_seconds": 86401}),
        json!({"extend_seconds": null}),
        json!({"extend_seconds": 900, "enabled": false}),
        json!({"extend_seconds": 900, "enabled": null}),
        json!({"extend_seconds": 900, "duration_seconds": null}),
    ] {
        assert_eq!(
            caffeine(&hub, invalid).await.unwrap_err().code,
            ErrorCode::InvalidParams
        );
        assert_eq!(
            service.idle_snapshot().caffeine_expires_at_ms,
            Some(deadline)
        );
    }
    let extended = caffeine(&hub, json!({"extend_seconds": 900}))
        .await
        .unwrap();
    assert_eq!(extended["caffeine_expires_at_ms"], deadline + 900_000);
    assert_eq!(extended["caffeine_duration_seconds"], 3600);
    let now = z_shell_session::idle::current_epoch_ms;
    let before = now();
    let clipped = caffeine(&hub, json!({"extend_seconds": 86400}))
        .await
        .unwrap();
    let deadline = clipped["caffeine_expires_at_ms"].as_u64().unwrap();
    assert!((before + 86_400_000..=now() + 86_400_000).contains(&deadline));

    let (_extension, disable) = tokio::join!(
        caffeine(&hub, json!({"extend_seconds": 900})),
        caffeine(&hub, json!({"enabled": false})),
    );
    disable.unwrap();
    assert!(!service.idle_snapshot().caffeine);
    assert_eq!(service.idle_snapshot().caffeine_expires_at_ms, None);
    let before = now();
    let again = caffeine(&hub, json!({"enabled": true})).await.unwrap();
    assert_eq!(again["caffeine_duration_seconds"], 3600);
    let deadline = again["caffeine_expires_at_ms"].as_u64().unwrap();
    assert!((before + 3_600_000..=now() + 3_600_000).contains(&deadline));
}

#[tokio::test]
async fn pending_sleep_block_acquisition_completing_after_shutdown_does_not_reinstall_fd() {
    let (service, inhibitor, hub) = service(Arc::new(MockAuthenticator::new([])));
    let (entered, release) = gate();
    *inhibitor.block_gate.lock().unwrap() = Some((entered.clone(), release.clone()));
    let entered_wait = entered.notified();
    let task = tokio::spawn({
        let hub = hub.clone();
        async move { caffeine(&hub, json!({"enabled": true})).await }
    });
    entered_wait.await;
    service.shutdown();
    release.notify_waiters();
    task.await.unwrap().unwrap();
    assert!(!inhibitor.is_sleep_block_held());
    assert_eq!(
        service.idle_snapshot().sleep_block_status,
        SleepBlockStatus::Inactive
    );
}

#[tokio::test]
async fn explicit_host_suspend_bypasses_block_fd_and_ignores_concurrent_caffeine_toggle() {
    let (service, inhibitor, hub) = service(Arc::new(MockAuthenticator::new([])));
    service.arm_sleep_delay().await.unwrap();
    lock_session(&service, &hub, 1).await;
    caffeine(&hub, json!({"enabled": true})).await.unwrap();
    assert!(inhibitor.is_sleep_block_held());

    let (entered, release) = gate();
    *inhibitor.suspend_gate.lock().unwrap() = Some((entered.clone(), release.clone()));
    let entered_wait = entered.notified();
    let task = tokio::spawn({
        let hub = hub.clone();
        async move { host(&hub, "host.suspend", json!({})).await }
    });
    entered_wait.await;

    assert!(!inhibitor.is_sleep_block_held());
    caffeine(&hub, json!({"enabled": false})).await.unwrap();
    caffeine(&hub, json!({"enabled": true})).await.unwrap();
    assert!(!inhibitor.is_sleep_block_held());

    release.notify_waiters();
    task.await.unwrap().unwrap();
    assert_eq!(inhibitor.suspends(), 1);
    assert!(!inhibitor.is_sleep_block_held());
    service.handle_sleep_signal(SleepSignal::Wake).await;
    assert!(inhibitor.is_sleep_block_held());
    assert_eq!(
        service.idle_snapshot().sleep_block_status,
        SleepBlockStatus::Held
    );
}

#[tokio::test]
async fn idle_suspend_cancelled_if_caffeine_enabled_while_lock_ack_pending() {
    for action in [IdleRuleAction::LockAndSuspend, IdleRuleAction::Suspend] {
        let (service, inhibitor, hub) = service(Arc::new(MockAuthenticator::new([])));
        service.arm_sleep_delay().await.unwrap();
        register_gen(&hub, 9).await;
        let (rule_index, token) = configure_idle_rule(&service, "sleep", action).await;
        service
            .handle_wayland_idle(WaylandIdleEvent::Idled { rule_index, token })
            .await;
        assert_eq!(service.lock_snapshot().phase, LockPhaseName::Engaging);
        assert!(service.lock_snapshot().sleep_hold);
        let lock_id = service.lock_snapshot().lock_id.unwrap();

        caffeine(&hub, json!({"enabled": true})).await.unwrap();
        assert!(inhibitor.is_sleep_block_held());
        host(&hub, "host.lock-ack", scope(lock_id, 9))
            .await
            .unwrap();
        assert_eq!(inhibitor.suspends(), 0);
        assert_eq!(service.lock_snapshot().phase, LockPhaseName::Locked);
        assert!(!service.lock_snapshot().sleep_hold);
        assert!(inhibitor.is_held());
        assert!(inhibitor.is_sleep_block_held());
    }
}

#[tokio::test]
async fn stale_and_current_suspend_failures_respect_sleep_hold_generation() {
    let (service, inhibitor, hub) = service(Arc::new(MockAuthenticator::new([])));
    service.arm_sleep_delay().await.unwrap();
    lock_session(&service, &hub, 3).await;

    let (entered, release) = gate();
    *inhibitor.suspend_gate.lock().unwrap() = Some((entered.clone(), release.clone()));
    *inhibitor.suspend_fail.lock().unwrap() = Some("polkit denied Suspend(false)".into());
    let entered_wait = entered.notified();
    let task = tokio::spawn({
        let hub = hub.clone();
        async move { host(&hub, "host.suspend", json!({})).await }
    });
    entered_wait.await;

    service
        .handle_sleep_signal(SleepSignal::PrepareForSleep)
        .await;
    release.notify_waiters();
    assert_eq!(task.await.unwrap().unwrap_err().code, ErrorCode::Internal);
    assert!(service.lock_snapshot().sleep_hold);
    assert!(!inhibitor.is_held());

    // After Wake, a current-generation suspend failure clears sleep_hold, re-arms delay, and stays Locked.
    service.handle_sleep_signal(SleepSignal::Wake).await;
    *inhibitor.suspend_gate.lock().unwrap() = None;
    let err = host(&hub, "host.suspend", json!({})).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Internal);
    assert!(!service.lock_snapshot().sleep_hold);
    assert_eq!(service.lock_snapshot().phase, LockPhaseName::Locked);
    assert!(inhibitor.is_held());
}

#[tokio::test]
async fn lock_authenticate_resolves_daemon_uid_account_and_rejects_mismatched_username() {
    let auth = Arc::new(MockAuthenticator::new([
        AuthOutcome::Authenticated,
        AuthOutcome::Authenticated,
    ]));
    let service = Arc::new(SessionService::new(
        "daemon-uid-test",
        auth.clone(),
        Arc::new(MockSleep::default()),
        &IdleSettings::default(),
    ));
    let bus = hub();
    service.install_on_bus(&bus);
    let lock_id = lock_session(&service, &bus, 1).await;

    for mismatched in [
        "__definitely_not_daemon_owner__",
        "Display Name With Spaces",
    ] {
        let err = host(&bus, "host.lock-authenticate", json!({"username": mismatched, "password": "secret-password", "lock_id": lock_id, "ui_session_generation": 1})).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::PermissionDenied);
        assert!(!err.message.contains("secret-password"));
    }
    assert!(auth.recorded_usernames().is_empty());

    for payload in [
        json!({"password": "secret-password", "lock_id": lock_id, "ui_session_generation": 1}),
        json!({"username": "", "password": "secret-password", "lock_id": lock_id, "ui_session_generation": 1}),
    ] {
        let reply = host(&bus, "host.lock-authenticate", payload).await.unwrap();
        assert!(reply["token"].is_string());
    }
    let owner = resolve_effective_username().expect("current effective uid username");
    assert_eq!(auth.recorded_usernames(), [owner.clone(), owner]);

    let fail_auth = Arc::new(MockAuthenticator::new([AuthOutcome::Authenticated]));
    let fail_svc = Arc::new(
        SessionService::new(
            "daemon-uid-missing",
            fail_auth.clone(),
            Arc::new(MockSleep::default()),
            &IdleSettings::default(),
        )
        .with_account_resolver(|| Err("uid missing from passwd".to_owned())),
    );
    let fail_bus = hub();
    fail_svc.install_on_bus(&fail_bus);
    let fail_lock_id = lock_session(&fail_svc, &fail_bus, 1).await;
    let err = host(&fail_bus, "host.lock-authenticate", json!({"password": "unresolvable-secret", "lock_id": fail_lock_id, "ui_session_generation": 1})).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Internal);
    assert!(!err.message.contains("unresolvable-secret"));
    assert!(fail_auth.recorded_usernames().is_empty());
}

#[tokio::test]
async fn fallback_power_suspend_and_idle_suspend_route_through_lock_coordinator() {
    let phases = Arc::new(Mutex::new(Vec::new()));
    let fallback_svc = Arc::new(
        SessionService::new(
            "daemon-fallback-test",
            Arc::new(MockAuthenticator::new([])),
            Arc::new(MockSleep::default()),
            &IdleSettings {
                fallback_locker: Some(vec!["/bin/true".into()]),
                ..IdleSettings::default()
            },
        )
        .with_lock_guard({
            let phases = Arc::clone(&phases);
            move |phase| phases.lock().unwrap().push(phase)
        }),
    );
    let fallback_bus = hub();
    fallback_svc.install_on_bus(&fallback_bus);
    fallback_svc.arm_sleep_delay().await.unwrap();

    // No-host lock spawns fallback (not Locked); sleep_hold notifies lock_guard as Engaging; fallback cannot suspend.
    let actions = public(&fallback_bus, "lock.request", json!({}))
        .await
        .unwrap();
    assert_eq!(actions[0]["action"], "spawn_fallback");
    assert_eq!(
        fallback_svc.lock_snapshot().phase,
        LockPhaseName::FallbackSpawned
    );
    fallback_svc
        .handle_sleep_signal(SleepSignal::PrepareForSleep)
        .await;
    assert!(fallback_svc.lock_snapshot().sleep_hold);
    assert_eq!(
        phases.lock().unwrap().last().copied(),
        Some(LockPhaseName::Engaging)
    );
    fallback_svc.handle_sleep_signal(SleepSignal::Wake).await;
    assert!(!fallback_svc.lock_snapshot().sleep_hold);
    assert_eq!(
        phases.lock().unwrap().last().copied(),
        Some(LockPhaseName::FallbackSpawned)
    );
    register_gen(&fallback_bus, 1).await;
    assert!(
        host(&fallback_bus, "host.suspend", json!({}))
            .await
            .is_err()
    );

    // `power.suspend` rejects unexpected args/payload, enters Engaging + sleep_hold, and waits for ACK.
    let (power_svc, power_inh, power_bus) = service(Arc::new(MockAuthenticator::new([])));
    power_svc.arm_sleep_delay().await.unwrap();
    register_gen(&power_bus, 2).await;
    let host_caller = CallerContext {
        client_id: 99,
        role: ClientRole::PrivilegedHost,
    };
    let bad_args = power_bus
        .invoke_command(
            host_caller,
            CommandInvokeParams {
                name: CommandName::try_new("power.suspend").unwrap(),
                args: vec!["extra".into()],
                payload: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(bad_args.code, ErrorCode::InvalidParams);
    let bad_payload = host(&power_bus, "power.suspend", json!({"unexpected": true}))
        .await
        .unwrap_err();
    assert_eq!(bad_payload.code, ErrorCode::InvalidParams);
    power_bus
        .invoke_command(
            host_caller,
            CommandInvokeParams {
                name: CommandName::try_new("power.suspend").unwrap(),
                args: Vec::new(),
                payload: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(power_svc.lock_snapshot().phase, LockPhaseName::Engaging);
    assert!(power_svc.lock_snapshot().sleep_hold);
    assert_eq!(power_inh.suspends(), 0);
    let power_lock_id = power_svc.lock_snapshot().lock_id.unwrap();
    host(&power_bus, "host.lock-ack", scope(power_lock_id, 2))
        .await
        .unwrap();
    assert_eq!(power_inh.suspends(), 1);
    assert!(!power_inh.is_held());
    assert_eq!(power_svc.lock_snapshot().phase, LockPhaseName::Locked);

    // `IdleRuleAction::Suspend` also routes through Engaging + host ACK before suspending.
    let (idle_svc, idle_inh, idle_bus) = service(Arc::new(MockAuthenticator::new([])));
    idle_svc.arm_sleep_delay().await.unwrap();
    register_gen(&idle_bus, 4).await;
    let (rule_index, token) =
        configure_idle_rule(&idle_svc, "plain-suspend", IdleRuleAction::Suspend).await;
    idle_svc
        .handle_wayland_idle(WaylandIdleEvent::Idled { rule_index, token })
        .await;
    assert_eq!(idle_svc.lock_snapshot().phase, LockPhaseName::Engaging);
    assert!(idle_svc.lock_snapshot().sleep_hold);
    assert_eq!(idle_inh.suspends(), 0);
    let idle_lock_id = idle_svc.lock_snapshot().lock_id.unwrap();
    host(&idle_bus, "host.lock-ack", scope(idle_lock_id, 4))
        .await
        .unwrap();
    assert_eq!(idle_inh.suspends(), 1);
}
