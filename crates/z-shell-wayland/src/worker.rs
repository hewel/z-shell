use std::io;
use std::os::fd::{AsFd, OwnedFd};
use std::thread;

use tokio::io::{Interest, unix::AsyncFd};
use tokio::runtime::Builder;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use wayland_client::backend::WaylandError;
use wayland_client::{Connection, DispatchError};
use z_shell_bus::{BusHub, UpdateKind};
use z_shell_protocol::{ErrorCode, RpcError};

use crate::commands::Request;
use crate::state::{Barrier, State, publish_disconnected};
use crate::windows::FocusPublisher;
use crate::{CapabilityState, ConnectError, FocusObserverSlot, FocusSnapshot, WaylandHandle};

const COMMAND_QUEUE_CAPACITY: usize = 32;
const FOCUS_TRANSITION_CAPACITY: usize = 64;

pub(crate) fn spawn(conn: Connection) -> Result<WaylandHandle, ConnectError> {
    let runtime = Builder::new_current_thread().enable_io().build()?;
    let fd = conn.as_fd().try_clone_to_owned()?;
    let fd = {
        let _entered = runtime.enter();
        // SAFETY: AsyncFd owns the duplicate, which stays open until deregistration.
        unsafe { AsyncFd::register(fd) }.map_err(io::Error::from)?
    };
    let (commands, recv_commands) = mpsc::channel(COMMAND_QUEUE_CAPACITY);
    let (power_sender, power_capability) = watch::channel(CapabilityState::Disconnected);
    let (latest, focus) = watch::channel(FocusSnapshot::default());
    let (focus_transitions, _) = broadcast::channel(FOCUS_TRANSITION_CAPACITY);
    let focus_observer = FocusObserverSlot::default();
    let focus_publisher = FocusPublisher {
        latest,
        transitions: focus_transitions.clone(),
        observer: focus_observer.clone(),
    };
    let (install, recv_install) = oneshot::channel();
    let (stop, recv_stop) = oneshot::channel();
    let thread = thread::Builder::new()
        .name("z-shell-wayland".into())
        .spawn(move || {
            runtime.block_on(run(
                conn,
                fd,
                recv_install,
                recv_stop,
                recv_commands,
                power_sender,
                focus_publisher,
            ));
        })?;
    Ok(WaylandHandle {
        commands,
        power_capability,
        focus,
        focus_transitions,
        focus_observer,
        install: Some(install),
        stop: Some(stop),
        thread: Some(thread),
    })
}

async fn run(
    conn: Connection,
    fd: AsyncFd<OwnedFd>,
    install: oneshot::Receiver<BusHub>,
    mut stop: oneshot::Receiver<()>,
    commands: mpsc::Receiver<Request>,
    power_capability: watch::Sender<CapabilityState>,
    focus: FocusPublisher,
) {
    let hub = tokio::select! {
        biased;
        result = install => match result {
            Ok(hub) => hub,
            Err(_) => return,
        },
        _ = &mut stop => return,
    };
    let mut state = State::new(focus);
    tokio::select! {
        biased;
        _ = &mut stop => {}
        result = dispatch(&conn, &fd, &hub, &mut state, commands, &power_capability) => {
            if let Err(error) = result {
                tracing::debug!(%error, "Wayland connection closed");
            }
        }
    }
    let kind = if state.published {
        UpdateKind::Live
    } else {
        UpdateKind::SourceBaseline
    };
    state.windows.disconnect_focus();
    publish_disconnected(&hub, kind);
    power_capability.send_replace(CapabilityState::Disconnected);
}

async fn dispatch(
    conn: &Connection,
    fd: &AsyncFd<OwnedFd>,
    hub: &BusHub,
    state: &mut State,
    mut commands: mpsc::Receiver<Request>,
    power_capability: &watch::Sender<CapabilityState>,
) -> Result<(), DispatchError> {
    let mut queue = conn.new_event_queue::<State>();
    let qh = queue.handle();
    let display = conn.display();
    let registry = display.get_registry(&qh, ());
    display.sync(&qh, Barrier::Registry(registry));

    loop {
        queue.dispatch_pending(state)?;
        state.publish(hub, power_capability);
        flush(conn, fd).await?;
        let Some(read) = queue.prepare_read() else {
            continue;
        };
        tokio::select! {
            biased;
            ready = fd.readable() => {
                let mut ready = ready.map_err(WaylandError::Io)?;
                // An owned read guard must precede the readiness check.
                if let Ok(result) = ready.try_io(|_| io_result(read.read())) {
                    result.map_err(WaylandError::Io)??;
                }
            }
            request = commands.recv() => {
                drop(read);
                let Some(request) = request else { return Ok(()) };
                if !request.reply.is_closed() {
                    let result = if state.settled {
                        request.command.execute(state)
                    } else {
                        Err(RpcError::new(ErrorCode::Disabled, "wayland is initializing"))
                    };
                    if result.is_ok() {
                        flush(conn, fd).await?;
                    }
                    let _ = request.reply.send(result);
                }
            }
        }
    }
}

async fn flush(conn: &Connection, fd: &AsyncFd<OwnedFd>) -> Result<(), WaylandError> {
    match io_result(conn.flush()) {
        Ok(result) => result,
        Err(_) => {
            fd.async_io(Interest::WRITABLE, |_| io_result(conn.flush()))
                .await?
        }
    }
}

// Tokio should clear readiness only for WouldBlock, not for Wayland protocol errors.
fn io_result<T>(result: Result<T, WaylandError>) -> io::Result<Result<T, WaylandError>> {
    match result {
        Err(WaylandError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => Err(error),
        result => Ok(result),
    }
}
