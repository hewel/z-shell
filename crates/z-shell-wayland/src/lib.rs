//! Compositor-agnostic Wayland client domain for z-shell.
//!
//! An installed connection publishes a source baseline after the registry and
//! initial protocol roundtrips. Later state changes, including a lost connection,
//! are live updates. The caller retains the installed [`WaylandHandle`] for as
//! long as it wants the service to run.
//!
//! Each topic reports its own `capability`. `wayland.outputs` lists `outputs` with
//! connector metadata, logical geometry, and the current physical mode (pixels
//! and millihertz). Without xdg-output, logical geometry is estimated from
//! `wl_output`. `wayland.workspaces` lists `groups` and `workspaces`;
//! `wayland.windows` lists `windows`; `wayland.display_power` lists `outputs`
//! with `on`, `off`, or `unknown` modes. Output associations and commands use
//! `output_instance_id`, never connector names or Wayland object IDs.

mod commands;
mod outputs;
mod state;
mod windows;
mod worker;
mod workspaces;

use std::fmt;
use std::io;
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use wayland_client::Connection;
use wayland_protocols_wlr::output_power_management::v1::client::zwlr_output_power_v1::Mode as WlrOutputPowerMode;
use z_shell_bus::{BusHub, UpdateKind};
use z_shell_protocol::RpcError;

/// Target display power state for compositor `wlr-output-power` control.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputPowerMode {
    /// Wake displays back on.
    On,
    /// Power displays off (DPMS standby).
    Off,
}

impl From<OutputPowerMode> for WlrOutputPowerMode {
    fn from(mode: OutputPowerMode) -> Self {
        match mode {
            OutputPowerMode::On => Self::On,
            OutputPowerMode::Off => Self::Off,
        }
    }
}

/// Live availability of one compositor protocol domain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityState {
    /// The compositor exposes state but no usable control in this domain.
    Readable,
    /// The compositor exposes state and at least one supported action in this domain.
    Controllable,
    /// The compositor does not expose the protocol domain.
    Unsupported,
    /// No compositor connection is active.
    Disconnected,
}

/// Failure to open the compositor connection or start its event thread.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ConnectError {
    /// Opening the Wayland client socket failed.
    #[error("open Wayland connection: {0}")]
    Connect(#[from] wayland_client::ConnectError),
    /// Setting up the worker's reactor, socket polling, or thread failed.
    #[error("start Wayland event thread: {0}")]
    Worker(#[from] io::Error),
}

/// Focused compositor toplevel snapshot derived from committed foreign-toplevel events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FocusedWindow {
    /// Stable internal window identifier.
    pub window_id: u64,
    /// Compositor `app_id`, when advertised.
    pub app_id: Option<String>,
    /// Window title, when advertised.
    pub title: Option<String>,
}

/// Committed focus snapshot bumped monotonically on every focus transition.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FocusSnapshot {
    /// Currently focused toplevel, or `None` when unknown, unfocused, or disconnected.
    pub window: Option<FocusedWindow>,
    /// Monotonic sequence bumped on every committed focus transition or baseline.
    pub generation: u64,
    /// Whether initial discovery has settled, or the compositor connection has closed.
    pub baseline_ready: bool,
}

type FocusObserver = dyn Fn(&FocusSnapshot) + Send + Sync;
type FocusObserverSlot = Arc<Mutex<Option<Arc<FocusObserver>>>>;

/// Owns the Wayland event thread. Dropping it stops and joins the worker.
#[must_use = "dropping the handle stops the Wayland service"]
pub struct WaylandHandle {
    commands: mpsc::Sender<commands::Request>,
    power_capability: watch::Receiver<CapabilityState>,
    focus: watch::Receiver<FocusSnapshot>,
    focus_transitions: broadcast::Sender<FocusSnapshot>,
    focus_observer: FocusObserverSlot,
    install: Option<oneshot::Sender<BusHub>>,
    stop: Option<oneshot::Sender<()>>,
    thread: Option<JoinHandle<()>>,
}

impl fmt::Debug for WaylandHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WaylandHandle")
            .field("installed", &self.install.is_none())
            .finish_non_exhaustive()
    }
}

impl WaylandHandle {
    /// Requests a power-mode transition across all controllable compositor outputs via `wlr-output-power`.
    ///
    /// # Errors
    ///
    /// Returns [`RpcError`] if the Wayland worker has stopped, output-power is unsupported,
    /// or zero outputs currently hold an active power-control object.
    pub async fn set_all_outputs_power(&self, mode: OutputPowerMode) -> Result<(), RpcError> {
        commands::send(
            &self.commands,
            commands::Command::SetPower(outputs::PowerTarget::All, mode.into()),
        )
        .await
    }

    /// Watches the same display-power capability published to `wayland.display_power`.
    #[must_use]
    pub fn display_power_capability(&self) -> watch::Receiver<CapabilityState> {
        self.power_capability.clone()
    }

    /// Watches the latest committed focused window. Intermediate transitions may be coalesced.
    #[must_use]
    pub fn focused_window(&self) -> watch::Receiver<FocusSnapshot> {
        self.focus.clone()
    }

    /// Replaces the synchronous observer and immediately delivers the latest focus snapshot.
    ///
    /// Later callbacks run on the Wayland event thread before channel publication. Keep the
    /// callback short and do not re-enter this method from it.
    pub fn set_focus_observer(&self, observer: Arc<FocusObserver>) {
        let mut slot = self
            .focus_observer
            .lock()
            .expect("focus observer lock poisoned");
        let observer = slot.insert(observer);
        let snapshot = self.focus.borrow().clone();
        observer(&snapshot);
    }

    /// Returns the current committed focus and a stream of subsequent transitions.
    ///
    /// A receiver that falls behind the 64-transition buffer reports a lag error.
    #[must_use]
    pub fn subscribe_focus(&self) -> (FocusSnapshot, broadcast::Receiver<FocusSnapshot>) {
        // Publication sends the transition while holding the watch write lock.
        let snapshot = self.focus.borrow();
        let transitions = self.focus_transitions.subscribe();
        (snapshot.clone(), transitions)
    }
}

impl Drop for WaylandHandle {
    fn drop(&mut self) {
        drop(self.stop.take());
        if let Some(thread) = self.thread.take()
            && thread.join().is_err()
        {
            tracing::error!("Wayland event thread panicked");
        }
    }
}

/// Opens the compositor socket selected by the Wayland environment.
///
/// The worker starts dispatching after [`install_on_bus`] is called. No caller
/// async runtime is required.
///
/// # Errors
/// Returns an error if no compositor socket is configured, connecting fails, or
/// the event thread cannot start.
pub fn connect_from_env() -> Result<WaylandHandle, ConnectError> {
    worker::spawn(Connection::connect_to_env()?)
}

/// Takes ownership of a connected Wayland socket, including a mock compositor socket.
///
/// # Errors
/// Returns an error if setting up the client connection or event thread fails.
pub fn connect_stream(stream: UnixStream) -> Result<WaylandHandle, ConnectError> {
    worker::spawn(Connection::from_socket(stream)?)
}

/// Registers Wayland commands and starts publishing compositor state on the hub.
///
/// Retain the returned handle. Commands queue requests on the event thread and
/// acknowledge sending them, not compositor acceptance; topic updates report
/// actual state. Install each connection only once.
///
/// Command parameters are JSON object fields or positional arguments in this order:
/// `workspace_id` for workspace activation; `window_id` for window activation and
/// close. Register display power separately with [`register_display_power_command`].
///
/// # Panics
/// Panics if the given handle is already installed.
pub fn install_on_bus(hub: &BusHub, mut handle: WaylandHandle) -> WaylandHandle {
    let install = handle
        .install
        .take()
        .expect("Wayland handle already installed");
    commands::register(hub, &handle.commands);
    let _ = install.send(hub.clone());
    handle
}

/// Registers `wayland.display_power.set` for an ID or `"all"` and mode `"on"` or `"off"`.
///
/// Accepts `output_instance_id` and `mode` as object fields or positional arguments in that
/// order. Only `"all"` uses the supplied dispatcher. Numeric targets always require Wayland.
pub fn register_display_power_command<F, Fut>(
    hub: &BusHub,
    native: Option<&WaylandHandle>,
    set_all_power: F,
) where
    F: Fn(OutputPowerMode) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), RpcError>> + Send + 'static,
{
    commands::register_display_power(hub, native.map(|handle| &handle.commands), set_all_power);
}

/// Initializes all Wayland topics with empty, disconnected source baselines.
///
/// Call this instead of installing a connection when running headless.
pub fn publish_disconnected_baselines(hub: &BusHub) {
    state::publish_disconnected(hub, UpdateKind::SourceBaseline);
}
