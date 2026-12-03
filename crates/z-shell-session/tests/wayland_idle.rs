use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use tokio::time::{Instant, sleep, timeout};
use wayland_protocols::ext::idle_notify::v1::server::{
    ext_idle_notification_v1 as notification, ext_idle_notifier_v1 as notifier,
};
use wayland_server::protocol::wl_seat;
use wayland_server::{Client, DataInit, Dispatch, Display, DisplayHandle, GlobalDispatch, New};
use z_shell_config::{IdleRuleAction, IdleRuleSettings, IdleSettings};
use z_shell_session::coordinator::{InhibitorFuture, SleepInhibitor};
use z_shell_session::idle::{ActionCompletion, IdleAction, IdleEffect};
use z_shell_session::pam::MockAuthenticator;
use z_shell_session::service::SessionService;
use z_shell_session::wayland_idle::{WaylandIdle, WaylandIdleDriver};

#[derive(Default)]
struct ServerState {
    notifications: Vec<notification::ExtIdleNotificationV1>,
    destroyed: usize,
}

enum Command {
    Act(Box<dyn FnOnce(&mut ServerState) + Send>),
    Stop,
}

struct Peer {
    commands: mpsc::Sender<Command>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Peer {
    fn new() -> (Self, UnixStream) {
        let (client_socket, server_socket) = UnixStream::pair().expect("socket pair");
        let mut display = Display::<ServerState>::new().expect("Wayland display");
        let mut handle = display.handle();
        handle.create_global::<ServerState, wl_seat::WlSeat, _>(7, ());
        handle.create_global::<ServerState, notifier::ExtIdleNotifierV1, _>(1, ());
        handle
            .insert_client(server_socket, Arc::new(()))
            .expect("insert client");
        let (commands, receiver) = mpsc::channel::<Command>();
        let thread = thread::spawn(move || {
            let mut state = ServerState::default();
            loop {
                display
                    .dispatch_clients(&mut state)
                    .expect("dispatch clients");
                while let Ok(command) = receiver.try_recv() {
                    match command {
                        Command::Act(action) => action(&mut state),
                        Command::Stop => return,
                    }
                }
                display.flush_clients().expect("flush clients");
                thread::sleep(Duration::from_millis(1));
            }
        });
        (
            Self {
                commands,
                thread: Some(thread),
            },
            client_socket,
        )
    }

    fn act(&self, action: impl FnOnce(&mut ServerState) + Send + 'static) {
        self.commands
            .send(Command::Act(Box::new(action)))
            .expect("server action");
    }

    async fn wait_count(&self, read: fn(&ServerState) -> usize, expected: usize, label: &str) {
        let seen = Arc::new(AtomicUsize::new(0));
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let seen_clone = Arc::clone(&seen);
            self.act(move |state| {
                seen_clone.store(read(state), Ordering::SeqCst);
            });
            if seen.load(Ordering::SeqCst) == expected {
                return;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {label}");
            sleep(Duration::from_millis(10)).await;
        }
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Stop);
        if let Some(thread) = self.thread.take() {
            thread.join().expect("Wayland server thread");
        }
    }
}

impl GlobalDispatch<wl_seat::WlSeat, ()> for ServerState {
    fn bind(
        _state: &mut Self,
        _handle: &DisplayHandle,
        _client: &Client,
        resource: New<wl_seat::WlSeat>,
        _data: &(),
        init: &mut DataInit<'_, Self>,
    ) {
        init.init(resource, ());
    }
}

impl Dispatch<wl_seat::WlSeat, ()> for ServerState {
    fn request(
        _state: &mut Self,
        _client: &Client,
        _resource: &wl_seat::WlSeat,
        _request: wl_seat::Request,
        _data: &(),
        _handle: &DisplayHandle,
        _init: &mut DataInit<'_, Self>,
    ) {
    }
}

impl GlobalDispatch<notifier::ExtIdleNotifierV1, ()> for ServerState {
    fn bind(
        _state: &mut Self,
        _handle: &DisplayHandle,
        _client: &Client,
        resource: New<notifier::ExtIdleNotifierV1>,
        _data: &(),
        init: &mut DataInit<'_, Self>,
    ) {
        init.init(resource, ());
    }
}

impl Dispatch<notifier::ExtIdleNotifierV1, ()> for ServerState {
    fn request(
        state: &mut Self,
        _client: &Client,
        _resource: &notifier::ExtIdleNotifierV1,
        request: notifier::Request,
        _data: &(),
        _handle: &DisplayHandle,
        init: &mut DataInit<'_, Self>,
    ) {
        if let notifier::Request::GetIdleNotification { id, .. } = request {
            state.notifications.push(init.init(id, ()));
        }
    }
}

impl Dispatch<notification::ExtIdleNotificationV1, ()> for ServerState {
    fn request(
        state: &mut Self,
        _client: &Client,
        _resource: &notification::ExtIdleNotificationV1,
        request: notification::Request,
        _data: &(),
        _handle: &DisplayHandle,
        _init: &mut DataInit<'_, Self>,
    ) {
        if matches!(request, notification::Request::Destroy) {
            state.destroyed += 1;
        }
    }
}

#[derive(Debug)]
struct NoopSleepInhibitor;

impl SleepInhibitor for NoopSleepInhibitor {
    fn acquire(&self) -> InhibitorFuture<'_> {
        Box::pin(async { Ok(()) })
    }
    fn release(&self) {}
    fn is_held(&self) -> bool {
        false
    }
}

#[tokio::test]
async fn wayland_idle_driver_arms_delivers_resumes_and_cancels_watches_via_session_service() {
    let (peer, socket) = Peer::new();
    let idle = WaylandIdle::connect_stream(socket).expect("connect mock compositor");

    let settings = IdleSettings {
        pre_action_fade_seconds: 0,
        fallback_locker: None,
        rules: Some(vec![IdleRuleSettings {
            name: "screen-off".to_owned(),
            enabled: true,
            timeout_seconds: 15,
            locked_timeout_seconds: None,
            action: IdleRuleAction::ScreenOff,
            resume_command: None,
            pre_action_fade_seconds: Some(0),
        }]),
    };
    let service = Arc::new(SessionService::new(
        "daemon-idle-driver",
        Arc::new(MockAuthenticator::new([])),
        Arc::new(NoopSleepInhibitor),
        &settings,
    ));
    let mut effects = service.subscribe_idle_effects();

    let driver = WaylandIdleDriver::spawn(
        idle,
        Arc::clone(&service),
        tokio::runtime::Handle::current(),
    )
    .expect("spawn wayland idle driver");

    peer.wait_count(|s| s.notifications.len(), 1, "initial watch")
        .await;

    peer.act(|state| state.notifications[0].idled());
    let (action_id, effect) = timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(IdleEffect::RunAction {
                action_id, action, ..
            }) = effects.recv().await
            {
                return (action_id, action);
            }
        }
    })
    .await
    .expect("expected RunAction effect from SessionService");
    assert_eq!(effect, IdleAction::ScreenOff);

    // Completing ScreenOff as Succeeded marks it applied so resumed() emits ResumeAction.
    service
        .complete_idle_action(action_id, ActionCompletion::Succeeded)
        .await;
    assert!(service.is_screen_off_applied());

    peer.act(|state| state.notifications[0].resumed());
    let resumed_action = timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(IdleEffect::ResumeAction { action, .. }) = effects.recv().await {
                return action;
            }
        }
    })
    .await
    .expect("expected ResumeAction effect on compositor resume");
    assert_eq!(resumed_action, IdleAction::ScreenOff);
    assert!(!service.is_screen_off_applied());

    // Disabling rules cancels the re-armed watch (after resume already replaced the first).
    service.apply_settings(&IdleSettings::default()).await;
    peer.wait_count(|s| s.destroyed, 2, "cancelled notification destroy")
        .await;

    drop(driver);
}
