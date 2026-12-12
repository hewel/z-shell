//! Dedicated native Wayland data-control capture, backup ownership, and nonblocking transfers.

use crate::payload::{candidate_mimes, looks_complete};
use crate::privacy::{PrivacyGate, SelectionDecision, begin_stream_fingerprint};
use crate::{PASSWORD_MANAGER_HINT, Payload, PayloadKind, offer_is_sensitive};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use thiserror::Error;
use wayland_client::backend::{ObjectId, WaylandError};
use wayland_client::protocol::{wl_callback, wl_registry, wl_seat};
use wayland_client::{Connection, Dispatch, EventQueue, Proxy, QueueHandle};
use wayland_protocols::ext::data_control::v1::client::{
    ext_data_control_device_v1 as ext_device, ext_data_control_manager_v1 as ext_manager,
    ext_data_control_offer_v1 as ext_offer, ext_data_control_source_v1 as ext_source,
};
use wayland_protocols_wlr::data_control::v1::client::{
    zwlr_data_control_device_v1 as wlr_device, zwlr_data_control_manager_v1 as wlr_manager,
    zwlr_data_control_offer_v1 as wlr_offer, zwlr_data_control_source_v1 as wlr_source,
};

const MAX_TRANSPORT_BYTES: usize = 200 * 1024 * 1024;
const MAX_FINGERPRINT_BYTES: usize = 4 * 1024 * 1024;
const MAX_COMMANDS: usize = 8;
const MAX_WRITES: usize = 8;
const MAX_OFFERS: usize = 64;
const MAX_MIMES: usize = 128;
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(10);
const CANDIDATE_TIMEOUT: Duration = Duration::from_secs(4);
const FINGERPRINT_TIMEOUT: Duration = Duration::from_secs(1);
const INIT_TIMEOUT: Duration = Duration::from_secs(5);
const IO_QUANTUM: usize = 256 * 1024;

/// Native transport failure without clipboard content in diagnostics.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[error("{0}")]
pub struct TransportError(String);

impl TransportError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// A validated selection received from the Wayland compositor along with its capture metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapturedSelection {
    /// Original MIME-labelled selection bytes.
    pub payload: Payload,
    /// Focused compositor `app_id` observed when the offer began, if known.
    pub source_app_id: Option<String>,
}

/// Events emitted by the dedicated Wayland worker.
#[derive(Debug)]
pub enum Event {
    /// Protocol initialization succeeded or transport became unavailable.
    Availability(Result<(), TransportError>),
    /// A single transfer failed while the connection remains usable.
    TransferError(TransportError),
    /// A complete validated non-sensitive selection was received.
    Selection(CapturedSelection),
    /// A previously accepted copy request was flushed or failed.
    Copied(u64, Result<(), TransportError>),
}

struct Inbox {
    commands: VecDeque<(u64, Payload)>,
    stopped: bool,
}

/// Running native transport; dropping it wakes and joins its Wayland worker.
pub struct Transport {
    inbox: Arc<Mutex<Inbox>>,
    wake: UnixStream,
    worker: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for Transport {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("Transport").finish_non_exhaustive()
    }
}

impl Transport {
    /// Connects to the session compositor without consuming `WAYLAND_SOCKET`.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the wake socket or worker cannot be created. Protocol connection
    /// failures are delivered asynchronously through [`Event::Availability`].
    pub fn connect_from_env(notify: impl Fn(Event) + Send + 'static) -> io::Result<Self> {
        Self::connect_from_env_with_privacy(Arc::new(PrivacyGate::default()), notify)
    }

    /// Connects to the session compositor with an installed privacy gate active before the first offer.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the wake socket or worker cannot be created.
    pub fn connect_from_env_with_privacy(
        privacy: Arc<PrivacyGate>,
        notify: impl Fn(Event) + Send + 'static,
    ) -> io::Result<Self> {
        Self::spawn(privacy, notify, connect_environment)
    }

    /// Connects over an existing Wayland stream, including a mock server socket pair.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the wake socket or worker cannot be created.
    pub fn connect_stream(
        stream: UnixStream,
        notify: impl Fn(Event) + Send + 'static,
    ) -> io::Result<Self> {
        Self::connect_stream_with_privacy(stream, Arc::new(PrivacyGate::default()), notify)
    }

    /// Connects over an existing Wayland stream with an installed privacy gate.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the wake socket or worker cannot be created.
    pub fn connect_stream_with_privacy(
        stream: UnixStream,
        privacy: Arc<PrivacyGate>,
        notify: impl Fn(Event) + Send + 'static,
    ) -> io::Result<Self> {
        Self::spawn(privacy, notify, move || Connection::from_socket(stream))
    }

    fn spawn<E: std::fmt::Display + 'static>(
        privacy: Arc<PrivacyGate>,
        notify: impl Fn(Event) + Send + 'static,
        connect: impl FnOnce() -> Result<Connection, E> + Send + 'static,
    ) -> io::Result<Self> {
        let (wake, reader) = UnixStream::pair()?;
        wake.set_nonblocking(true)?;
        reader.set_nonblocking(true)?;
        let inbox = Arc::new(Mutex::new(Inbox {
            commands: VecDeque::with_capacity(MAX_COMMANDS),
            stopped: false,
        }));
        let shared = Arc::clone(&inbox);
        let worker = thread::Builder::new()
            .name("z-shell-clipboard-wayland".to_owned())
            .spawn(move || {
                let mut state = State::new(privacy, Box::new(notify));
                let result = connect()
                    .map_err(|error| TransportError::new(error.to_string()))
                    .and_then(|connection| run(connection, &reader, &shared, &mut state));
                state.clear_incoming();
                let error = result
                    .err()
                    .unwrap_or_else(|| TransportError::new("clipboard transport stopped"));
                let pending = {
                    let mut inbox = shared.lock().expect("clipboard inbox lock poisoned");
                    inbox.stopped = true;
                    std::mem::take(&mut inbox.commands)
                };
                for (request, _) in pending {
                    (state.notify)(Event::Copied(request, Err(error.clone())));
                }
                for request in state.acknowledgements.drain(..) {
                    (state.notify)(Event::Copied(request, Err(error.clone())));
                }
                if !state.shutdown {
                    (state.notify)(Event::Availability(Err(error)));
                }
            })?;
        Ok(Self {
            inbox,
            wake,
            worker: Some(worker),
        })
    }

    /// Queues original payload bytes for native ownership and returns a request token.
    ///
    /// # Errors
    ///
    /// Returns [`TransportError`] if the queue is full, stopped, or the payload is incomplete.
    pub fn copy(&self, request: u64, payload: Payload) -> Result<(), TransportError> {
        validate_payload(&payload)?;
        let mut inbox = self.inbox.lock().expect("clipboard inbox lock poisoned");
        if inbox.stopped {
            return Err(TransportError::new("clipboard transport is not running"));
        }
        if inbox.commands.len() == MAX_COMMANDS {
            return Err(TransportError::new("clipboard copy queue is full"));
        }
        inbox.commands.push_back((request, payload));
        wake(&self.wake);
        Ok(())
    }
}

impl Drop for Transport {
    fn drop(&mut self) {
        self.inbox
            .lock()
            .expect("clipboard inbox lock poisoned")
            .stopped = true;
        wake(&self.wake);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn wake(mut socket: &UnixStream) {
    // A full socket is already readable, so a coalesced wake cannot be lost.
    let _ = socket.write(&[1]);
}

#[derive(Clone)]
enum Manager {
    Ext(ext_manager::ExtDataControlManagerV1),
    Wlr(wlr_manager::ZwlrDataControlManagerV1),
}

#[derive(Clone)]
enum Device {
    Ext(ext_device::ExtDataControlDeviceV1),
    Wlr(wlr_device::ZwlrDataControlDeviceV1),
}

#[derive(Clone)]
enum Offer {
    Ext(ext_offer::ExtDataControlOfferV1),
    Wlr(wlr_offer::ZwlrDataControlOfferV1),
}

impl Offer {
    fn id(&self) -> ObjectId {
        match self {
            Self::Ext(offer) => offer.id(),
            Self::Wlr(offer) => offer.id(),
        }
    }

    fn receive(&self, mime: String, fd: &OwnedFd) {
        match self {
            Self::Ext(offer) => offer.receive(mime, fd.as_fd()),
            Self::Wlr(offer) => offer.receive(mime, fd.as_fd()),
        }
    }

    fn destroy(&self) {
        match self {
            Self::Ext(offer) => offer.destroy(),
            Self::Wlr(offer) => offer.destroy(),
        }
    }
}

#[derive(Clone)]
enum Source {
    Ext(ext_source::ExtDataControlSourceV1),
    Wlr(wlr_source::ZwlrDataControlSourceV1),
}

impl Source {
    fn id(&self) -> ObjectId {
        match self {
            Self::Ext(source) => source.id(),
            Self::Wlr(source) => source.id(),
        }
    }

    fn offer(&self, mime: String) {
        match self {
            Self::Ext(source) => source.offer(mime),
            Self::Wlr(source) => source.offer(mime),
        }
    }

    fn destroy(&self) {
        if !match self {
            Self::Ext(source) => source.is_alive(),
            Self::Wlr(source) => source.is_alive(),
        } {
            return;
        }
        match self {
            Self::Ext(source) => source.destroy(),
            Self::Wlr(source) => source.destroy(),
        }
    }
}

struct Offered {
    proxy: Offer,
    mimes: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OwnershipKind {
    /// Automatic takeover when a live source exits (preserves live `cut` file intent).
    OrphanTakeover,
    /// Explicit replay from history (forces `copy` semantics on file lists).
    HistoryReplay,
}

struct SourceData {
    payload: Payload,
    mimes: Vec<String>,
    ownership: OwnershipKind,
}

enum IncomingMode {
    Capture {
        bytes: Vec<u8>,
    },
    /// Bounded streaming SHA-256 hash for paused/excluded offers without storing bytes or backup.
    FingerprintOnly {
        hasher: Sha256,
        hashed_bytes: usize,
    },
}

enum IncomingOutcome {
    Payload(Payload),
    Fingerprint([u8; 32]),
}

struct Incoming {
    offer: Option<Offer>,
    remaining_mimes: VecDeque<String>,
    fd: OwnedFd,
    generation: u64,
    privacy_generation: u64,
    source_app_id: Option<String>,
    mime: String,
    mode: IncomingMode,
    deadline: Instant,
    overall_deadline: Instant,
}

impl Drop for Incoming {
    fn drop(&mut self) {
        if let Some(offer) = self.offer.take() {
            offer.destroy();
        }
    }
}

struct Outgoing {
    fd: OwnedFd,
    bytes: Arc<[u8]>,
    offset: usize,
    deadline: Instant,
}

#[derive(Default)]
struct Selection {
    generation: u64,
    backup: Option<Payload>,
    /// Previous `Files` backup preserved across one offer so a verified file-manager plain-text
    /// fallback does not wipe out orphan recovery for the file selection.
    previous_files_backup: Option<Payload>,
    pending_null: bool,
}

impl Selection {
    fn changed(&mut self, empty: bool) {
        self.generation = self.generation.wrapping_add(1);
        self.pending_null = empty;
        if !empty {
            let prev = self.backup.take();
            self.previous_files_backup = prev.filter(|p| p.kind() == PayloadKind::Files);
        }
    }

    fn complete(&mut self, generation: u64, payload: &Payload) -> bool {
        if generation != self.generation || self.pending_null {
            return false;
        }
        self.previous_files_backup = None;
        if looks_complete(payload.mime(), payload.bytes()) {
            self.backup = Some(payload.clone());
        }
        true
    }

    fn restore_files_backup(&mut self, generation: u64) {
        if generation == self.generation && !self.pending_null {
            self.backup = self.previous_files_backup.take();
        } else {
            self.previous_files_backup = None;
        }
    }

    fn discard_previous_files_backup(&mut self) {
        self.previous_files_backup = None;
    }

    fn orphan(&mut self) -> Option<Payload> {
        if !std::mem::take(&mut self.pending_null) {
            return None;
        }
        self.previous_files_backup = None;
        self.backup.take()
    }
}

struct State {
    privacy: Arc<PrivacyGate>,
    notify: Box<dyn Fn(Event) + Send>,
    globals: HashMap<u32, (String, u32)>,
    registry: Option<wl_registry::WlRegistry>,
    bound_globals: Vec<u32>,
    manager: Option<Manager>,
    device: Option<Device>,
    offers: HashMap<ObjectId, Offered>,
    source: Option<Source>,
    selection: Selection,
    incoming: Option<Incoming>,
    outgoing: Vec<Outgoing>,
    acknowledgements: Vec<u64>,
    ready: bool,
    shutdown: bool,
    failure: Option<TransportError>,
    initialization_deadline: Instant,
}

impl State {
    fn new(privacy: Arc<PrivacyGate>, notify: Box<dyn Fn(Event) + Send>) -> Self {
        Self {
            privacy,
            notify,
            globals: HashMap::new(),
            registry: None,
            bound_globals: Vec::new(),
            manager: None,
            device: None,
            offers: HashMap::new(),
            source: None,
            selection: Selection::default(),
            incoming: None,
            outgoing: Vec::new(),
            acknowledgements: Vec::with_capacity(MAX_COMMANDS),
            ready: false,
            shutdown: false,
            failure: None,
            initialization_deadline: Instant::now() + INIT_TIMEOUT,
        }
    }

    fn clear_incoming(&mut self) {
        self.incoming = None;
    }

    fn bind(&mut self, connection: &Connection, qh: &QueueHandle<Self>) {
        let registry = self
            .registry
            .as_ref()
            .expect("registry precedes the discovery callback");
        let seat = self
            .globals
            .iter()
            .filter(|(_, (name, _))| name == "wl_seat")
            .min_by_key(|(id, _)| **id)
            .map(|(id, (_, version))| (*id, *version));
        let manager = [
            "ext_data_control_manager_v1",
            "zwlr_data_control_manager_v1",
        ]
        .into_iter()
        .find_map(|wanted| {
            self.globals
                .iter()
                .find(|(_, (name, _))| name == wanted)
                .map(|(id, (name, version))| (*id, name.clone(), *version))
        });
        let (Some((seat_id, seat_version)), Some((manager_id, name, version))) = (seat, manager)
        else {
            self.failure = Some(TransportError::new(
                "compositor does not expose a seat and ext-data-control or wlr-data-control",
            ));
            return;
        };
        let seat: wl_seat::WlSeat = registry.bind(seat_id, seat_version.min(2), qh, ());
        let (manager, device) = if name == "ext_data_control_manager_v1" {
            let manager: ext_manager::ExtDataControlManagerV1 =
                registry.bind(manager_id, version.min(1), qh, ());
            let device = manager.get_data_device(&seat, qh, ());
            (Manager::Ext(manager), Device::Ext(device))
        } else {
            let manager: wlr_manager::ZwlrDataControlManagerV1 =
                registry.bind(manager_id, version.min(2), qh, ());
            let device = manager.get_data_device(&seat, qh, ());
            (Manager::Wlr(manager), Device::Wlr(device))
        };
        self.bound_globals = vec![seat_id, manager_id];
        self.manager = Some(manager);
        self.device = Some(device);
        connection.display().sync(qh, 1_u8);
    }

    fn offer(&mut self, proxy: Offer) {
        if self.offers.len() >= MAX_OFFERS {
            proxy.destroy();
            return;
        }
        self.offers.insert(
            proxy.id(),
            Offered {
                proxy,
                mimes: Vec::new(),
            },
        );
    }

    fn mime(&mut self, id: ObjectId, mime: String) {
        if let Some(offer) = self.offers.get_mut(&id) {
            if offer.mimes.len() < MAX_MIMES && mime.len() <= 256 {
                offer.mimes.push(mime);
            } else if mime == PASSWORD_MANAGER_HINT {
                // A MIME flood must never hide the sensitive marker.
                offer.mimes.clear();
                offer.mimes.push(PASSWORD_MANAGER_HINT.to_owned());
            }
        }
    }

    fn selected(&mut self, offer: Option<Offer>) {
        self.clear_incoming();
        self.selection.changed(offer.is_none());
        let Some(offer) = offer else { return };
        let Some(offered) = self.offers.remove(&offer.id()) else {
            offer.destroy();
            return;
        };
        if offer_is_sensitive(&offered.mimes) {
            self.selection.discard_previous_files_backup();
            offered.proxy.destroy();
            return;
        }
        let start = self.privacy.begin_selection();
        let mut candidates: VecDeque<String> = candidate_mimes(&offered.mimes).into();
        let Some(mime) = candidates.pop_front() else {
            self.selection.discard_previous_files_backup();
            offered.proxy.destroy();
            return;
        };
        if start.blocked {
            // For ordinary paused/excluded offers (not password-manager-marked), stream a bounded
            // SHA-256 suppression fingerprint without retaining payload bytes or orphan backup.
            self.selection.discard_previous_files_backup();
            let now = Instant::now();
            self.start_receive(
                offered.proxy,
                VecDeque::new(),
                mime,
                self.selection.generation,
                start.privacy_generation,
                None,
                IncomingMode::FingerprintOnly {
                    hasher: begin_stream_fingerprint(""),
                    hashed_bytes: 0,
                },
                now + FINGERPRINT_TIMEOUT,
            );
            return;
        }
        let now = Instant::now();
        self.start_receive(
            offered.proxy,
            candidates,
            mime,
            self.selection.generation,
            start.privacy_generation,
            start.source_app_id,
            IncomingMode::Capture { bytes: Vec::new() },
            now + TRANSFER_TIMEOUT,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn start_receive(
        &mut self,
        offer: Offer,
        remaining_mimes: VecDeque<String>,
        mime: String,
        generation: u64,
        privacy_generation: u64,
        source_app_id: Option<String>,
        mode: IncomingMode,
        overall_deadline: Instant,
    ) {
        let mode = match mode {
            IncomingMode::FingerprintOnly { .. } => IncomingMode::FingerprintOnly {
                hasher: begin_stream_fingerprint(&mime),
                hashed_bytes: 0,
            },
            capture => capture,
        };
        let now = Instant::now();
        let step_timeout = match &mode {
            IncomingMode::FingerprintOnly { .. } => FINGERPRINT_TIMEOUT,
            IncomingMode::Capture { .. } => {
                if remaining_mimes.is_empty() {
                    TRANSFER_TIMEOUT
                } else {
                    CANDIDATE_TIMEOUT
                }
            }
        };
        let deadline = (now + step_timeout).min(overall_deadline);
        match pipe() {
            Ok((reader, writer)) => {
                if let Err(error) = nonblocking(&reader) {
                    offer.destroy();
                    self.report(TransportError::new(error.to_string()));
                } else {
                    offer.receive(mime.clone(), &writer);
                    self.incoming = Some(Incoming {
                        offer: Some(offer),
                        remaining_mimes,
                        fd: reader,
                        generation,
                        privacy_generation,
                        source_app_id,
                        mime,
                        mode,
                        deadline,
                        overall_deadline,
                    });
                }
            }
            Err(error) => {
                offer.destroy();
                self.report(TransportError::new(error.to_string()));
            }
        }
    }

    fn primary(&mut self, offer: Option<Offer>) {
        if let Some(offer) = offer {
            self.offers.remove(&offer.id());
            offer.destroy();
        }
    }

    fn own(
        &mut self,
        payload: Payload,
        ownership: OwnershipKind,
        qh: &QueueHandle<Self>,
    ) -> Result<(), TransportError> {
        validate_payload(&payload)?;
        let data = Arc::new(SourceData {
            mimes: payload.copy_mimes(),
            payload,
            ownership,
        });
        let source = match self.manager.as_ref().zip(self.device.as_ref()) {
            Some((Manager::Ext(manager), Device::Ext(_))) => {
                Source::Ext(manager.create_data_source(qh, data.clone()))
            }
            Some((Manager::Wlr(manager), Device::Wlr(_))) => {
                Source::Wlr(manager.create_data_source(qh, data.clone()))
            }
            _ => {
                return Err(TransportError::new(
                    "clipboard data-control device is unavailable",
                ));
            }
        };
        for mime in &data.mimes {
            source.offer(mime.clone());
        }
        match (self.device.as_ref(), &source) {
            (Some(Device::Ext(device)), Source::Ext(source)) => device.set_selection(Some(source)),
            (Some(Device::Wlr(device)), Source::Wlr(source)) => device.set_selection(Some(source)),
            _ => unreachable!("manager and device always use the same protocol"),
        }
        if let Some(previous) = self.source.replace(source) {
            previous.destroy();
        }
        self.clear_incoming();
        self.selection.changed(false);
        self.selection
            .complete(self.selection.generation, &data.payload);
        Ok(())
    }

    fn send(&mut self, data: &SourceData, mime: &str, fd: OwnedFd) {
        let bytes = match data.ownership {
            OwnershipKind::OrphanTakeover => data.payload.send_bytes_for_orphan(mime),
            OwnershipKind::HistoryReplay => data.payload.send_bytes_for_mime(mime),
        };
        let Some(bytes) = bytes else {
            return;
        };
        if self.outgoing.len() == MAX_WRITES {
            self.report(TransportError::new(
                "too many simultaneous clipboard transfers",
            ));
            return;
        }
        if let Err(error) = nonblocking(&fd) {
            self.report(TransportError::new(error.to_string()));
            return;
        }
        self.outgoing.push(Outgoing {
            fd,
            bytes,
            offset: 0,
            deadline: Instant::now() + TRANSFER_TIMEOUT,
        });
    }

    fn cancelled(&mut self, source: Source) {
        if self
            .source
            .as_ref()
            .is_some_and(|current| current.id() == source.id())
        {
            self.source = None;
        }
        source.destroy();
    }

    fn report(&self, error: TransportError) {
        (self.notify)(Event::TransferError(error));
    }

    fn retry_or_fail_incoming(&mut self, error: TransportError, now: Instant) {
        let Some(mut failed) = self.incoming.take() else {
            self.report(error);
            return;
        };
        let is_fingerprint = matches!(failed.mode, IncomingMode::FingerprintOnly { .. });
        if !is_fingerprint
            && failed.generation == self.selection.generation
            && !self.selection.pending_null
            && now < failed.overall_deadline
            && let Some(next_mime) = failed.remaining_mimes.pop_front()
            && let Some(offer) = failed.offer.take()
        {
            let remaining = std::mem::take(&mut failed.remaining_mimes);
            let generation = failed.generation;
            let privacy_generation = failed.privacy_generation;
            let source_app_id = failed.source_app_id.take();
            let overall_deadline = failed.overall_deadline;
            drop(failed);
            self.start_receive(
                offer,
                remaining,
                next_mime,
                generation,
                privacy_generation,
                source_app_id,
                IncomingMode::Capture { bytes: Vec::new() },
                overall_deadline,
            );
        } else {
            drop(failed);
            self.selection.discard_previous_files_backup();
            if !is_fingerprint {
                self.report(error);
            }
        }
    }

    fn transfer(&mut self, now: Instant) {
        if self
            .incoming
            .as_ref()
            .is_some_and(|read| read.deadline <= now)
        {
            self.retry_or_fail_incoming(TransportError::new("clipboard receive timed out"), now);
        }
        if let Some(read) = self.incoming.as_mut() {
            match read.progress(MAX_TRANSPORT_BYTES) {
                Ok(Some(IncomingOutcome::Fingerprint(digest))) => {
                    self.clear_incoming();
                    self.selection.discard_previous_files_backup();
                    self.privacy.record_suppressed_fingerprint(digest);
                }
                Ok(Some(IncomingOutcome::Payload(payload))) => {
                    let generation = read.generation;
                    let privacy_generation = read.privacy_generation;
                    let source_app_id = read.source_app_id.take();
                    self.clear_incoming();
                    match self
                        .privacy
                        .evaluate_completion(privacy_generation, &payload)
                    {
                        SelectionDecision::Allow => {
                            if self.selection.complete(generation, &payload) {
                                (self.notify)(Event::Selection(CapturedSelection {
                                    payload,
                                    source_app_id,
                                }));
                            }
                        }
                        SelectionDecision::SuppressPrivate => {
                            self.selection.discard_previous_files_backup();
                        }
                        SelectionDecision::SuppressFileFallback => {
                            self.selection.restore_files_backup(generation);
                        }
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    self.retry_or_fail_incoming(error, now);
                }
            }
        }
        let mut index = 0;
        while index < self.outgoing.len() {
            let result = if self.outgoing[index].deadline <= now {
                Err(TransportError::new("clipboard send timed out"))
            } else {
                self.outgoing[index].progress()
            };
            match result {
                Ok(false) => index += 1,
                result => {
                    self.outgoing.swap_remove(index);
                    if let Err(error) = result {
                        self.report(error);
                    }
                }
            }
        }
    }
}

fn run(
    connection: Connection,
    wake: &UnixStream,
    inbox: &Mutex<Inbox>,
    state: &mut State,
) -> Result<(), TransportError> {
    let mut queue = connection.new_event_queue::<State>();
    let qh = queue.handle();
    state.registry = Some(connection.display().get_registry(&qh, ()));
    connection.display().sync(&qh, 0_u8);
    loop {
        if inbox.lock().expect("clipboard inbox lock poisoned").stopped {
            state.shutdown = true;
            return Ok(());
        }
        let drained = drain(&mut queue, state)?;
        if let Some(error) = state.failure.take() {
            return Err(error);
        }
        if !state.ready && Instant::now() >= state.initialization_deadline {
            return Err(TransportError::new(
                "clipboard protocol initialization timed out",
            ));
        }
        for _ in 0..MAX_COMMANDS {
            let command = inbox
                .lock()
                .expect("clipboard inbox lock poisoned")
                .commands
                .pop_front();
            let Some((request, payload)) = command else {
                break;
            };
            let result = if !state.ready {
                Err(TransportError::new("clipboard protocol is not ready"))
            } else if state.acknowledgements.len() == MAX_COMMANDS {
                Err(TransportError::new(
                    "compositor is not accepting copy requests",
                ))
            } else {
                state.own(payload, OwnershipKind::HistoryReplay, &qh)
            };
            match result {
                Ok(()) => state.acknowledgements.push(request),
                Err(error) => (state.notify)(Event::Copied(request, Err(error))),
            }
        }
        if drained {
            if let Some(payload) = state.selection.orphan()
                && let Err(error) = state.own(payload, OwnershipKind::OrphanTakeover, &qh)
            {
                state.report(error);
            }
            state.transfer(Instant::now());
        }
        let needs_flush = match connection.flush() {
            Ok(()) => {
                for request in state.acknowledgements.drain(..) {
                    (state.notify)(Event::Copied(request, Ok(())));
                }
                false
            }
            Err(WaylandError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => true,
            Err(error) => return Err(TransportError::new(error.to_string())),
        };
        if !drained {
            continue;
        }
        let Some(guard) = queue.prepare_read() else {
            continue;
        };
        let mut fds: [PollFd<'_>; MAX_WRITES + 3] =
            std::array::from_fn(|_| PollFd::new(wake, PollFlags::empty()));
        fds[0] = PollFd::new(wake, PollFlags::IN);
        fds[1] = PollFd::new(
            &connection,
            PollFlags::IN
                | if needs_flush {
                    PollFlags::OUT
                } else {
                    PollFlags::empty()
                },
        );
        let mut fd_count = 2;
        if let Some(read) = &state.incoming {
            fds[fd_count] = PollFd::new(&read.fd, PollFlags::IN);
            fd_count += 1;
        }
        for write in &state.outgoing {
            fds[fd_count] = PollFd::new(&write.fd, PollFlags::OUT);
            fd_count += 1;
        }
        let deadline = state
            .incoming
            .iter()
            .map(|read| read.deadline)
            .chain(state.outgoing.iter().map(|write| write.deadline))
            .chain((!state.ready).then_some(state.initialization_deadline))
            .min();
        let timeout =
            deadline.map(|deadline| timespec(deadline.saturating_duration_since(Instant::now())));
        match poll(&mut fds[..fd_count], timeout.as_ref()) {
            Ok(_) => {}
            Err(rustix::io::Errno::INTR) => {
                drop(guard);
                continue;
            }
            Err(error) => return Err(TransportError::new(error.to_string())),
        }
        let wake_ready = !fds[0].revents().is_empty();
        let wayland_ready = fds[1]
            .revents()
            .intersects(PollFlags::IN | PollFlags::HUP | PollFlags::ERR);
        if wayland_ready {
            match guard.read() {
                Ok(_) => {}
                Err(WaylandError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => return Err(TransportError::new(error.to_string())),
            }
        } else {
            drop(guard);
        }
        if wake_ready {
            let mut socket = wake;
            let mut bytes = [0; 128];
            loop {
                match socket.read(&mut bytes) {
                    Ok(0) => return Err(TransportError::new("clipboard wake socket closed")),
                    Ok(_) => {}
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) => return Err(TransportError::new(error.to_string())),
                }
            }
        }
    }
}

fn drain(queue: &mut EventQueue<State>, state: &mut State) -> Result<bool, TransportError> {
    for _ in 0..64 {
        queue
            .dispatch_pending(state)
            .map_err(|error| TransportError::new(error.to_string()))?;
        let Some(guard) = queue.prepare_read() else {
            continue;
        };
        let ready = {
            let mut fds = [PollFd::from_borrowed_fd(
                guard.connection_fd(),
                PollFlags::IN,
            )];
            match poll(&mut fds, Some(&Timespec::default())) {
                Ok(_) => !fds[0].revents().is_empty(),
                Err(rustix::io::Errno::INTR) => continue,
                Err(error) => return Err(TransportError::new(error.to_string())),
            }
        };
        if !ready {
            drop(guard);
            return Ok(true);
        }
        match guard.read() {
            Ok(_) => {}
            Err(WaylandError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                return Ok(true);
            }
            Err(error) => return Err(TransportError::new(error.to_string())),
        }
    }
    Ok(false)
}

impl Incoming {
    fn progress(&mut self, limit: usize) -> Result<Option<IncomingOutcome>, TransportError> {
        let mut buffer = [0; 16 * 1024];
        let mut processed = 0;
        while processed < IO_QUANTUM {
            match rustix::io::read(&self.fd, &mut buffer) {
                Ok(0) => match &mut self.mode {
                    IncomingMode::FingerprintOnly {
                        hasher,
                        hashed_bytes,
                    } => {
                        if *hashed_bytes == 0 {
                            return Err(TransportError::new(
                                "suppressed clipboard offer was empty",
                            ));
                        }
                        let digest: [u8; 32] = std::mem::take(hasher).finalize().into();
                        return Ok(Some(IncomingOutcome::Fingerprint(digest)));
                    }
                    IncomingMode::Capture { bytes } => {
                        if bytes.is_empty() {
                            return Err(TransportError::new(
                                "clipboard source sent an empty selection",
                            ));
                        }
                        if !looks_complete(&self.mime, bytes) {
                            return Err(TransportError::new(
                                "clipboard source sent an incomplete image",
                            ));
                        }
                        return Payload::new(self.mime.clone(), std::mem::take(bytes))
                            .map(|payload| Some(IncomingOutcome::Payload(payload)))
                            .map_err(|error| TransportError::new(error.to_string()));
                    }
                },
                Ok(count) => match &mut self.mode {
                    IncomingMode::FingerprintOnly {
                        hasher,
                        hashed_bytes,
                    } => {
                        if count > MAX_FINGERPRINT_BYTES.saturating_sub(*hashed_bytes) {
                            return Err(TransportError::new(
                                "suppressed clipboard offer exceeds fingerprint cap",
                            ));
                        }
                        hasher.update(&buffer[..count]);
                        *hashed_bytes += count;
                        processed += count;
                    }
                    IncomingMode::Capture { bytes } => {
                        if count > limit.saturating_sub(bytes.len()) {
                            return Err(TransportError::new(
                                "clipboard selection exceeds the 200 MiB transport limit",
                            ));
                        }
                        bytes.extend_from_slice(&buffer[..count]);
                        processed += count;
                    }
                },
                Err(rustix::io::Errno::INTR) => continue,
                Err(rustix::io::Errno::AGAIN) => return Ok(None),
                Err(error) => return Err(TransportError::new(error.to_string())),
            }
        }
        Ok(None)
    }
}

impl Outgoing {
    fn progress(&mut self) -> Result<bool, TransportError> {
        let end = self.bytes.len().min(self.offset.saturating_add(IO_QUANTUM));
        while self.offset < end {
            match rustix::io::write(&self.fd, &self.bytes[self.offset..end]) {
                Ok(0) => {
                    return Err(TransportError::new(
                        "clipboard target stopped accepting bytes",
                    ));
                }
                Ok(count) => self.offset += count,
                Err(rustix::io::Errno::INTR) => continue,
                Err(rustix::io::Errno::AGAIN) => return Ok(false),
                Err(error) => return Err(TransportError::new(error.to_string())),
            }
        }
        Ok(self.offset == self.bytes.len())
    }
}

fn connect_environment() -> Result<Connection, TransportError> {
    let display = std::env::var_os("WAYLAND_DISPLAY").unwrap_or_else(|| "wayland-0".into());
    let mut path = PathBuf::from(display);
    if !path.is_absolute() {
        let runtime = std::env::var_os("XDG_RUNTIME_DIR").ok_or_else(|| {
            TransportError::new("XDG_RUNTIME_DIR is not set for the clipboard connection")
        })?;
        let runtime = PathBuf::from(runtime);
        if !runtime.is_absolute() {
            return Err(TransportError::new("XDG_RUNTIME_DIR must be absolute"));
        }
        path = runtime.join(path);
    }
    let socket = rustix::net::socket_with(
        rustix::net::AddressFamily::UNIX,
        rustix::net::SocketType::STREAM,
        rustix::net::SocketFlags::NONBLOCK | rustix::net::SocketFlags::CLOEXEC,
        None,
    )
    .map_err(|error| TransportError::new(error.to_string()))?;
    let address = rustix::net::SocketAddrUnix::new(&path)
        .map_err(|error| TransportError::new(error.to_string()))?;
    rustix::net::connect(&socket, &address)
        .map_err(|error| TransportError::new(format!("clipboard connection failed: {error}")))?;
    Connection::from_socket(UnixStream::from(socket))
        .map_err(|error| TransportError::new(error.to_string()))
}

fn nonblocking(fd: &OwnedFd) -> io::Result<()> {
    let flags = rustix::fs::fcntl_getfl(fd)?;
    rustix::fs::fcntl_setfl(fd, flags | rustix::fs::OFlags::NONBLOCK)?;
    Ok(())
}

fn timespec(duration: Duration) -> Timespec {
    Timespec {
        tv_sec: duration.as_secs() as _,
        tv_nsec: duration.subsec_nanos() as _,
    }
}

fn validate_payload(payload: &Payload) -> Result<(), TransportError> {
    if payload.bytes.is_empty() || payload.bytes.len() > MAX_TRANSPORT_BYTES {
        return Err(TransportError::new(
            "clipboard payload is empty or exceeds 200 MiB",
        ));
    }
    if !looks_complete(payload.mime(), payload.bytes()) {
        return Err(TransportError::new("clipboard image is incomplete"));
    }
    Ok(())
}

fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    unsafe extern "C" {
        fn pipe2(fds: *mut i32, flags: i32) -> i32;
    }
    const O_CLOEXEC: i32 = 0o2000000;
    let mut fds = [0_i32; 2];
    // SAFETY: `fds` is valid writable storage for two descriptors and pipe2 has no pointers
    // beyond that array. On success both returned descriptors are newly owned by this call.
    if unsafe { pipe2(fds.as_mut_ptr(), O_CLOEXEC) } == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful pipe2 returned two distinct open descriptors whose ownership transfers
    // here; neither descriptor has another owner in this process.
    let reader = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    // SAFETY: same as above for the write descriptor.
    let writer = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    Ok((reader, writer))
}

impl Dispatch<wl_registry::WlRegistry, ()> for State {
    fn event(
        state: &mut Self,
        _: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            wl_registry::Event::Global {
                name,
                interface,
                version,
            } => {
                state.globals.insert(name, (interface, version));
            }
            wl_registry::Event::GlobalRemove { name } => {
                state.globals.remove(&name);
                if state.bound_globals.contains(&name) {
                    state.failure = Some(TransportError::new("clipboard global was removed"));
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<wl_callback::WlCallback, u8> for State {
    fn event(
        state: &mut Self,
        _: &wl_callback::WlCallback,
        _: wl_callback::Event,
        stage: &u8,
        connection: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if *stage == 0 {
            state.bind(connection, qh);
        } else if state.failure.is_none() {
            state.ready = true;
            (state.notify)(Event::Availability(Ok(())));
        }
    }
}

wayland_client::delegate_noop!(State: ignore wl_seat::WlSeat);
wayland_client::delegate_noop!(State: ignore ext_manager::ExtDataControlManagerV1);
wayland_client::delegate_noop!(State: ignore wlr_manager::ZwlrDataControlManagerV1);

macro_rules! protocol_dispatch {
    ($device:ident, $device_type:ident, $offer:ident, $offer_type:ident, $source:ident, $source_type:ident, $variant:ident) => {
        impl Dispatch<$device::$device_type, ()> for State {
            fn event(state: &mut Self, _: &$device::$device_type, event: $device::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
                match event {
                    $device::Event::DataOffer { id } => state.offer(Offer::$variant(id)),
                    $device::Event::Selection { id } => state.selected(id.map(Offer::$variant)),
                    $device::Event::PrimarySelection { id } => state.primary(id.map(Offer::$variant)),
                    $device::Event::Finished => state.failure = Some(TransportError::new("clipboard data-control device finished")),
                    _ => {}
                }
            }
            wayland_client::event_created_child!(State, $device::$device_type, [
                0 => ($offer::$offer_type, ())
            ]);
        }
        impl Dispatch<$offer::$offer_type, ()> for State {
            fn event(state: &mut Self, proxy: &$offer::$offer_type, event: $offer::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
                if let $offer::Event::Offer { mime_type } = event { state.mime(proxy.id(), mime_type); }
            }
        }
        impl Dispatch<$source::$source_type, Arc<SourceData>> for State {
            fn event(state: &mut Self, proxy: &$source::$source_type, event: $source::Event, data: &Arc<SourceData>, _: &Connection, _: &QueueHandle<Self>) {
                match event {
                    $source::Event::Send { mime_type, fd } => state.send(data, &mime_type, fd),
                    $source::Event::Cancelled => state.cancelled(Source::$variant(proxy.clone())),
                    _ => {}
                }
            }
        }
    };
}

protocol_dispatch!(
    ext_device,
    ExtDataControlDeviceV1,
    ext_offer,
    ExtDataControlOfferV1,
    ext_source,
    ExtDataControlSourceV1,
    Ext
);
protocol_dispatch!(
    wlr_device,
    ZwlrDataControlDeviceV1,
    wlr_offer,
    ZwlrDataControlOfferV1,
    wlr_source,
    ZwlrDataControlSourceV1,
    Wlr
);
