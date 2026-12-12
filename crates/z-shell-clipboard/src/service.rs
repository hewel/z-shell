//! Clipboard topic snapshots and authenticated core control commands.

use crate::classify::{
    CharacterInfo, ClipboardTag, CodeInfo, ContentType, FileOperation, ImageInfo, LinkInfo,
    TextInfo, format_paths_plain_text, parse_file_list,
};
use crate::color::ColorInfo;
use crate::crypto::{KeyProvider, open_store};
use crate::history::{UpdateTextError, now_unix_ms};
use crate::media::MAX_MEDIA_IMAGE_BYTES;
use crate::open::{open_http_uri, open_local_file};
use crate::privacy::PrivacyGate;
use crate::transport::{CapturedSelection, Event, Transport, TransportError};
use crate::{Blob, Entry, History, ImageDimensions, Payload, PayloadKind, PersistenceMode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, oneshot};
use z_shell_bus::{BusHub, CommandCall, CommandHandler, UpdateKind};
use z_shell_config::{ClipboardSettings, ClipboardShutdownPolicy, HistoryPersistenceSettings};
use z_shell_protocol::{
    ClientRole, CommandInvokeResult, CommandName, ErrorCode, MediaRef, RpcError, TopicName,
};

const TOPIC: &str = "clipboard";
const DEFAULT_LIST_LIMIT: usize = 50;
const MAX_LIST_LIMIT: usize = 100;
const PREVIEW_CHARACTERS: usize = 160;
const MAX_DETAIL_TEXT_BYTES: usize = 64 * 1024;
const MAX_STAT_FILES: usize = 50;
const MAX_FILES_DETAIL_JSON_BYTES: usize = 256 * 1024;
const MAX_COMMON_DIR_BYTES: usize = 4096;
const COPY_ACK_TIMEOUT: Duration = Duration::from_secs(2);
/// Keeps the worst-case decimal byte-array response below the 1 MiB bus frame limit.
pub const MAX_BLOB_RESPONSE_BYTES: usize = 200_000;

/// Lock-screen state used to gate public clipboard reads and mutations.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LockedState {
    /// Public list, copy, and mutation operations are permitted.
    #[default]
    Unlocked,
    /// Public list, copy, and mutation operations are denied.
    Locked,
}

/// Native Wayland transport availability shown in the clipboard topic.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TransportStatus {
    /// A data-control device is ready to capture and serve selections.
    Ready,
    /// No usable native transport exists; history remains available in memory.
    Unavailable {
        /// Connection or protocol diagnostic.
        reason: String,
    },
}

/// Metadata-only clipboard entry published on the bus.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ClipboardEntrySummary {
    /// Stable history entry identifier.
    pub id: u64,
    /// Broad payload kind (`text`, `image`, `files`).
    pub kind: PayloadKind,
    /// Derived semantic content type (`text`, `code`, `link`, `color`, `character`, `image`, `files`).
    pub content_type: ContentType,
    /// Original MIME type.
    pub mime: String,
    /// Character-bounded text or file summary; empty for images.
    pub preview: String,
    /// Optional user-defined title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Pin state.
    pub pinned: bool,
    /// Optional colored organization tag.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<ClipboardTag>,
    /// Capture timestamp in Unix milliseconds, omitted for migrated legacy entries.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copied_at_ms: Option<i64>,
    /// Focused Wayland `app_id` observed when captured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_app_id: Option<String>,
    /// Exact original byte length.
    pub byte_len: u64,
    /// Validated image dimensions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<ImageDimensions>,
    /// Revocable out-of-band thumbnail token (`<= 96x96`) for compact list rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumb_media: Option<MediaRef>,
    /// Revocable out-of-band preview image token (`<= 8 MiB - 1`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<MediaRef>,
    /// Normalized CSS hex color for fast swatch rendering in list rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_hex: Option<String>,
    /// File count for `files` entries.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_count: Option<usize>,
    /// Coarse language hint for `code` entries.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language_hint: Option<String>,
}

/// On-demand `stat()` summary for one local file inside a `Files` clipboard entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FileEntryStat {
    /// Decoded absolute local path.
    pub path: String,
    /// Display filename component.
    pub name: String,
    /// Whether the target currently exists on disk.
    pub exists: bool,
    /// Whether the target is a directory.
    pub is_dir: bool,
    /// File size in bytes when it is an existing regular file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

/// Detailed file-list payload returned by `clipboard.get`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FilesDetailInfo {
    /// Original file-manager intent (`copy` or `cut`).
    pub operation: FileOperation,
    /// Total file count.
    pub count: usize,
    /// Common parent directory, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub common_dir: Option<String>,
    /// Bounded list of inspected local files (up to 50).
    pub items: Vec<FileEntryStat>,
    /// True when the entry contains more files than returned in `items`.
    pub truncated: bool,
}

/// Rich detail response returned on demand by `clipboard.get` for the preview pane.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ClipboardEntryDetail {
    /// Summary fields matching `clipboard.list`.
    pub summary: ClipboardEntrySummary,
    /// Bounded decoded text for `text`/`code`/`link`/`color`/`character` entries (up to 64 KiB).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// True when `text` was truncated to the preview cap.
    pub text_truncated: bool,
    /// Parsed color details and format conversions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<ColorInfo>,
    /// Parsed HTTP(S) link details.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<LinkInfo>,
    /// Code heuristic details.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<CodeInfo>,
    /// Character/emoji inspection details.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub character: Option<CharacterInfo>,
    /// Text counts (characters, words, lines).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_info: Option<TextInfo>,
    /// Image dimensions and format label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_info: Option<ImageInfo>,
    /// Bounded file list with disk `stat()` metadata.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<FilesDetailInfo>,
}

/// Current metadata-only state published as the `clipboard` topic.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ClipboardSnapshot {
    /// Encrypted or memory-only persistence status.
    pub persistence: PersistenceMode,
    /// Native Wayland transport status.
    pub transport: TransportStatus,
    /// Current lock-screen gate.
    pub locked: LockedState,
    /// Whether capture is temporarily paused in incognito mode.
    pub incognito: bool,
    /// Monotonic revision incremented on every state change.
    pub revision: u64,
    /// Total retained entry count, including entries outside this page.
    pub entry_count: usize,
    /// Total pinned entry count across the entire history.
    pub pinned_count: usize,
    /// First metadata page, empty while locked.
    pub entries: Vec<ClipboardEntrySummary>,
}

#[derive(Debug)]
struct State {
    history: History,
    locked: LockedState,
    lock_generation: u64,
    transport: TransportStatus,
    wayland: Option<Transport>,
    on_shutdown: ClipboardShutdownPolicy,
    shutting_down: bool,
    revision: u64,
    next_request: u64,
}

/// Thread-safe clipboard state owner and bus command provider.
pub struct ClipboardService {
    state: Mutex<State>,
    publish_lock: Mutex<()>,
    privacy: Arc<PrivacyGate>,
    pending_copies: Mutex<HashMap<u64, oneshot::Sender<Result<(), TransportError>>>>,
    persistence_sync: AsyncMutex<()>,
    hub: Mutex<Option<BusHub>>,
}

impl std::fmt::Debug for ClipboardService {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ClipboardService")
            .field("snapshot", &self.snapshot())
            .finish_non_exhaustive()
    }
}

impl Default for ClipboardService {
    fn default() -> Self {
        Self::new(History::memory())
    }
}

impl ClipboardService {
    /// Creates a clipboard service over existing history without starting Wayland I/O.
    #[must_use]
    pub fn new(history: History) -> Self {
        Self {
            state: Mutex::new(State {
                history,
                locked: LockedState::Unlocked,
                lock_generation: 0,
                transport: TransportStatus::Unavailable {
                    reason: "native Wayland transport is not connected".to_owned(),
                },
                wayland: None,
                on_shutdown: ClipboardShutdownPolicy::KeepAll,
                shutting_down: false,
                revision: 1,
                next_request: 1,
            }),
            publish_lock: Mutex::new(()),
            privacy: Arc::new(PrivacyGate::default()),
            pending_copies: Mutex::new(HashMap::new()),
            persistence_sync: AsyncMutex::new(()),
            hub: Mutex::new(None),
        }
    }

    /// Installs non-blocking `[clipboard]` capture policy before connecting the Wayland transport.
    pub fn install_policy(&self, settings: &ClipboardSettings) {
        self.privacy.set_excluded_apps(&settings.excluded_apps);
        let mut state = self.state.lock().expect("clipboard state lock poisoned");
        state.on_shutdown = settings.on_shutdown;
        state.history.set_max_entries(settings.max_entries);
        state.history.set_max_age_minutes(settings.max_age_minutes);
        state.revision = state.revision.wrapping_add(1);
    }

    /// Returns a handle to the shared privacy gate for focus observation and testing.
    #[must_use]
    pub fn privacy_gate(&self) -> Arc<PrivacyGate> {
        Arc::clone(&self.privacy)
    }

    /// Marks that a compositor focus producer is attached so capture awaits the initial focus baseline.
    pub fn enable_focus_tracking(&self) {
        self.privacy.enable_focus_tracking();
    }

    /// Forwards a committed Wayland focus snapshot synchronously from the focus producer.
    pub fn on_focus_snapshot(&self, app_id: Option<String>, baseline_ready: bool) {
        self.privacy.on_focus_snapshot(app_id, baseline_ready);
    }

    /// Forwards a committed Wayland focused-window `app_id` update to the privacy gate.
    pub fn on_focus_change(&self, app_id: Option<String>) {
        self.privacy.on_focus_change(app_id);
    }

    /// Toggles incognito (capture pause) mode and publishes an updated topic snapshot.
    pub fn set_incognito(&self, enabled: bool) -> bool {
        let changed = {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            let changed = self.privacy.set_incognito(enabled);
            if changed {
                state.revision = state.revision.wrapping_add(1);
            }
            changed
        };
        if changed {
            self.publish();
        }
        changed
    }

    /// Sweeps expired unprotected entries according to `max_age_minutes` and publishes if any changed.
    pub fn sweep_expired(&self) -> usize {
        let removed = {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            if state.shutting_down {
                return 0;
            }
            let count = state.history.expire_older_than(now_unix_ms());
            if count > 0 {
                state.revision = state.revision.wrapping_add(1);
            }
            count
        };
        if removed > 0 {
            self.publish();
        }
        removed
    }

    /// Stops clipboard intake, joins the Wayland transport thread, serializes against pending
    /// persistence initialization/reloads, and applies the configured shutdown retention policy
    /// as the final operation on encrypted history.
    pub async fn shutdown(&self, history_path: &Path) {
        let transport = {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            state.shutting_down = true;
            state.wayland.take()
        };
        // Stop and join the Wayland worker outside the state mutex so no later selection can race.
        drop(transport);

        let _sync = self.persistence_sync.lock().await;
        let removed = {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            let policy = state.on_shutdown;
            let count = state
                .history
                .apply_shutdown_policy_at(policy, Some(history_path));
            if count > 0 {
                state.revision = state.revision.wrapping_add(1);
            }
            count
        };
        if removed > 0 {
            self.publish();
        }
    }

    /// Returns a bounded metadata snapshot; locked snapshots contain no entries.
    #[must_use]
    pub fn snapshot(&self) -> ClipboardSnapshot {
        let state = self.state.lock().expect("clipboard state lock poisoned");
        snapshot(&state, self.privacy.is_incognito())
    }

    /// Installs the topic baseline and all `clipboard.*` core commands.
    pub fn install_on_bus(self: &Arc<Self>, hub: &BusHub) {
        *self.hub.lock().expect("clipboard hub lock poisoned") = Some(hub.clone());
        hub.publish_core_topic(
            TopicName::try_new(TOPIC).expect("clipboard is a valid topic"),
            serde_json::to_value(self.snapshot()).expect("clipboard snapshot serializes"),
            UpdateKind::SourceBaseline,
        );
        let sync_commands: [(&str, &str, SyncOperation); 10] = [
            ("clipboard.list", "List and search clipboard metadata", list),
            ("clipboard.pin", "Pin a clipboard history entry", pin),
            ("clipboard.unpin", "Unpin a clipboard history entry", unpin),
            (
                "clipboard.forget",
                "Forget one clipboard history entry",
                forget,
            ),
            ("clipboard.clear", "Clear clipboard history", clear),
            (
                "clipboard.fetch-blob",
                "Fetch a bounded image blob on the host control channel",
                fetch_blob,
            ),
            (
                "clipboard.update-text",
                "Edit a text clipboard entry in place",
                update_text,
            ),
            (
                "clipboard.set-title",
                "Set or clear a custom title on a clipboard entry",
                set_title,
            ),
            (
                "clipboard.set-tag",
                "Set or clear a color tag on a clipboard entry",
                set_tag,
            ),
            (
                "clipboard.set-incognito",
                "Pause or resume clipboard capture (incognito mode)",
                set_incognito_cmd,
            ),
        ];
        for (name, description, operation) in sync_commands {
            register_sync(hub, Arc::downgrade(self), name, description, operation);
        }

        register_async(
            hub,
            Arc::downgrade(self),
            "clipboard.copy",
            "Copy a history entry (or transformed representation) through Wayland",
            |service, call| Box::pin(async move { copy_cmd(service, call).await }),
        );
        register_async(
            hub,
            Arc::downgrade(self),
            "clipboard.get",
            "Fetch full preview details and local file stat metadata for one entry",
            |service, call| Box::pin(async move { get_cmd(service, call).await }),
        );
        register_async(
            hub,
            Arc::downgrade(self),
            "clipboard.open",
            "Open a link or local file from a clipboard entry via the desktop portal (host-only)",
            |service, call| Box::pin(async move { open_cmd(service, call).await }),
        );
    }

    /// Starts native Wayland transport from the session environment.
    ///
    /// # Errors
    ///
    /// Returns only worker/socket setup failures; compositor failures degrade through the topic.
    pub fn connect_from_env(self: &Arc<Self>) -> std::io::Result<()> {
        let weak = Arc::downgrade(self);
        let transport =
            Transport::connect_from_env_with_privacy(Arc::clone(&self.privacy), move |event| {
                if let Some(service) = weak.upgrade() {
                    service.handle_transport_event(event);
                }
            })?;
        self.attach_transport(transport);
        Ok(())
    }

    /// Starts native Wayland transport over a supplied stream, including mock server tests.
    ///
    /// # Errors
    ///
    /// Returns only worker/socket setup failures; protocol failures degrade through the topic.
    pub fn connect_stream(self: &Arc<Self>, stream: UnixStream) -> std::io::Result<()> {
        let weak = Arc::downgrade(self);
        let transport = Transport::connect_stream_with_privacy(
            stream,
            Arc::clone(&self.privacy),
            move |event| {
                if let Some(service) = weak.upgrade() {
                    service.handle_transport_event(event);
                }
            },
        )?;
        self.attach_transport(transport);
        Ok(())
    }

    /// Updates full `[clipboard]` settings (persistence, retention, expiry, shutdown policy, exclusions).
    pub async fn apply_settings(
        &self,
        history_path: &Path,
        settings: &ClipboardSettings,
        provider: &dyn KeyProvider,
    ) {
        let _sync = self.persistence_sync.lock().await;
        self.privacy.set_excluded_apps(&settings.excluded_apps);

        if !settings.persist_history {
            let changed = {
                let mut state = self.state.lock().expect("clipboard state lock poisoned");
                state.on_shutdown = settings.on_shutdown;
                let limit_changed = state.history.set_max_entries(settings.max_entries);
                let age_changed = state.history.set_max_age_minutes(settings.max_age_minutes);
                let mode_changed = state.history.disable_persistence(history_path);
                if limit_changed || age_changed || mode_changed {
                    state.revision = state.revision.wrapping_add(1);
                    true
                } else {
                    false
                }
            };
            if changed {
                self.publish();
            }
            return;
        }

        let already_open = {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            state.on_shutdown = settings.on_shutdown;
            let limit_changed = state.history.set_max_entries(settings.max_entries);
            let age_changed = state.history.set_max_age_minutes(settings.max_age_minutes);
            let open = state.history.is_encrypted_at(history_path);
            if open && (limit_changed || age_changed) {
                state.revision = state.revision.wrapping_add(1);
                drop(state);
                self.publish();
            }
            open
        };
        if already_open {
            return;
        }

        match open_store(history_path, provider).await {
            Ok((store, snapshot)) => {
                {
                    let mut state = self.state.lock().expect("clipboard state lock poisoned");
                    state.on_shutdown = settings.on_shutdown;
                    state.history.set_max_entries(settings.max_entries);
                    state.history.set_max_age_minutes(settings.max_age_minutes);
                    state.history.attach_encrypted_store(
                        store,
                        snapshot
                            .as_ref()
                            .map(|(header, bytes)| (*header, bytes.as_slice())),
                    );
                    state.revision = state.revision.wrapping_add(1);
                }
                self.publish();
            }
            Err(err) => {
                let changed = {
                    let mut state = self.state.lock().expect("clipboard state lock poisoned");
                    let changed = state.history.set_persistence_unavailable(err.to_string());
                    if changed {
                        state.revision = state.revision.wrapping_add(1);
                    }
                    changed
                };
                if changed {
                    self.publish();
                }
            }
        }
    }

    /// Updates `[clipboard]` encrypted persistence and retention limits using legacy settings struct.
    pub async fn apply_persistence_settings(
        &self,
        history_path: &Path,
        settings: &HistoryPersistenceSettings,
        provider: &dyn KeyProvider,
    ) {
        let full = ClipboardSettings {
            persist_history: settings.persist_history,
            max_entries: settings.max_entries,
            ..ClipboardSettings::default()
        };
        self.apply_settings(history_path, &full, provider).await;
    }

    /// Captures a newly received selection and publishes its metadata.
    pub fn ingest(self: &Arc<Self>, payload: Payload) {
        self.ingest_captured(CapturedSelection {
            payload,
            source_app_id: None,
        });
    }

    /// Captures a selection along with its source `app_id` metadata and publishes.
    pub fn ingest_captured(self: &Arc<Self>, captured: CapturedSelection) {
        let changed = {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            if state.shutting_down {
                return;
            }
            state.history.expire_older_than(now_unix_ms());
            match state.history.capture_with_meta(
                captured.payload,
                captured.source_app_id,
                Some(now_unix_ms()),
            ) {
                Ok(id) => {
                    state.revision = state.revision.wrapping_add(1);
                    Some(id)
                }
                Err(error) => {
                    tracing::warn!(%error, "clipboard selection was not admitted");
                    None
                }
            }
        };
        if changed.is_some() {
            self.publish();
        }
    }

    /// Changes the public read/mutation gate and publishes a redacted locked snapshot when needed.
    pub fn set_locked(&self, locked: LockedState) {
        let _pub_guard = self
            .publish_lock
            .lock()
            .expect("clipboard publish lock poisoned");
        {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            if state.locked != locked {
                state.locked = locked;
                state.lock_generation = state.lock_generation.wrapping_add(1);
            }
            state.revision = state.revision.wrapping_add(1);
        }
        self.publish_locked();
    }

    /// Updates transport availability for topic consumers.
    pub fn set_transport_status(&self, transport: TransportStatus) {
        {
            let mut state = self.state.lock().expect("clipboard state lock poisoned");
            state.transport = transport;
            state.revision = state.revision.wrapping_add(1);
        }
        self.publish();
    }

    fn publish(&self) {
        let _pub_guard = self
            .publish_lock
            .lock()
            .expect("clipboard publish lock poisoned");
        self.publish_locked();
    }

    fn publish_locked(&self) {
        let hub = self
            .hub
            .lock()
            .expect("clipboard hub lock poisoned")
            .clone();
        if let Some(hub) = hub {
            let snap = self.snapshot();
            hub.publish_core_topic(
                TopicName::try_new(TOPIC).expect("clipboard is a valid topic"),
                serde_json::to_value(snap).expect("clipboard snapshot serializes"),
                UpdateKind::Live,
            );
        }
    }

    fn attach_transport(&self, transport: Transport) {
        let previous = self
            .state
            .lock()
            .expect("clipboard state lock poisoned")
            .wayland
            .replace(transport);
        // Joining a replaced worker outside the state lock avoids callback deadlock.
        drop(previous);
    }

    fn handle_transport_event(self: &Arc<Self>, event: Event) {
        match event {
            Event::Availability(Ok(())) => self.set_transport_status(TransportStatus::Ready),
            Event::Availability(Err(error)) => {
                self.set_transport_status(TransportStatus::Unavailable {
                    reason: error.to_string(),
                });
            }
            Event::Selection(captured) => self.ingest_captured(captured),
            Event::TransferError(error) => {
                tracing::warn!(%error, "clipboard transfer failed");
            }
            Event::Copied(request, result) => {
                if let Err(ref error) = result {
                    tracing::warn!(request, %error, "clipboard copy failed after queueing");
                }
                if let Some(tx) = self
                    .pending_copies
                    .lock()
                    .expect("clipboard pending_copies lock poisoned")
                    .remove(&request)
                {
                    let _ = tx.send(result);
                }
            }
        }
    }

    /// Fetches a bounded clipboard image blob for the legacy JSON RPC (`<= 200_000` bytes).
    ///
    /// # Errors
    ///
    /// Returns [`RpcError`] (`PermissionDenied` while locked, `NotFound` for unknown/revoked tokens,
    /// or `ResourceExhausted` when the blob exceeds [`MAX_BLOB_RESPONSE_BYTES`]).
    pub fn fetch_blob_bytes(&self, token: &str) -> Result<Blob, RpcError> {
        self.fetch_blob_with_limit(token, MAX_BLOB_RESPONSE_BYTES)
    }

    /// Fetches a clipboard thumbnail or preview blob for the binary `media-<display>.sock` channel
    /// (`<= 8 MiB - 1`).
    ///
    /// # Errors
    ///
    /// Returns [`RpcError`] (`PermissionDenied` while locked, `NotFound` for unknown/revoked tokens,
    /// or `ResourceExhausted` when the blob exceeds [`MAX_MEDIA_IMAGE_BYTES`]).
    pub fn fetch_media_blob(&self, token: &str) -> Result<Blob, RpcError> {
        self.fetch_blob_with_limit(token, MAX_MEDIA_IMAGE_BYTES)
    }

    /// Returns `true` when the session is unlocked and `token` is still live (not revoked).
    #[must_use]
    pub fn is_media_token_live(&self, token: &str) -> bool {
        let state = self.state.lock().expect("clipboard state lock poisoned");
        state.locked != LockedState::Locked && state.history.fetch_blob(token).is_some()
    }

    fn fetch_blob_with_limit(&self, token: &str, max_bytes: usize) -> Result<Blob, RpcError> {
        let state = self.state.lock().expect("clipboard state lock poisoned");
        if state.locked == LockedState::Locked {
            return Err(RpcError::new(
                ErrorCode::PermissionDenied,
                "clipboard media is unavailable while the session is locked",
            ));
        }
        let blob = state.history.fetch_blob(token).cloned().ok_or_else(|| {
            RpcError::new(
                ErrorCode::NotFound,
                "clipboard blob token is unknown or revoked",
            )
        })?;
        if blob.bytes().len() > max_bytes {
            return Err(RpcError::new(
                ErrorCode::ResourceExhausted,
                format!("clipboard blob exceeds {max_bytes}-byte fetch limit"),
            ));
        }
        Ok(blob)
    }
}

fn check_unlocked_in_state(state: &State, role: ClientRole) -> Result<(), RpcError> {
    if role == ClientRole::Public && state.locked == LockedState::Locked {
        return Err(RpcError::new(
            ErrorCode::PermissionDenied,
            "public clipboard access is denied while the screen is locked",
        ));
    }
    Ok(())
}

fn snapshot(state: &State, incognito: bool) -> ClipboardSnapshot {
    ClipboardSnapshot {
        persistence: state.history.persistence().clone(),
        transport: state.transport.clone(),
        locked: state.locked,
        incognito,
        revision: state.revision,
        entry_count: state.history.entries().len(),
        pinned_count: state.history.pinned_count(),
        entries: if state.locked == LockedState::Locked {
            Vec::new()
        } else {
            state
                .history
                .entries()
                .iter()
                .take(DEFAULT_LIST_LIMIT)
                .map(|entry| summary(&state.history, entry))
                .collect()
        },
    }
}

fn summary(history: &History, entry: &Entry) -> ClipboardEntrySummary {
    let kind = entry.payload.kind();
    ClipboardEntrySummary {
        id: entry.id,
        kind,
        content_type: entry.derived.content_type,
        mime: entry.payload.mime().to_owned(),
        preview: entry.payload.text_preview(PREVIEW_CHARACTERS),
        title: entry.title.clone(),
        pinned: entry.pinned,
        tag: entry.tag,
        copied_at_ms: entry.copied_at_ms,
        source_app_id: entry.source_app_id.clone(),
        byte_len: entry.payload.bytes().len() as u64,
        dimensions: entry.payload.dimensions(),
        thumb_media: history.thumb_media_ref(entry.id),
        media: history.media_ref(entry.id),
        color_hex: entry.derived.color.as_ref().map(|c| c.hex.clone()),
        file_count: entry.derived.files.as_ref().map(|f| f.count),
        language_hint: entry
            .derived
            .code
            .as_ref()
            .and_then(|c| c.language_hint.clone()),
    }
}

fn entry_matches_filters(entry: &Entry, params: &ListParams) -> bool {
    if params.pinned_only && !entry.pinned {
        return false;
    }
    if params.tagged_only && entry.tag.is_none() {
        return false;
    }
    if let Some(tag) = params.tag
        && entry.tag != Some(tag)
    {
        return false;
    }
    if let Some(content_type) = params.content_type
        && entry.derived.content_type != content_type
    {
        return false;
    }
    if params.query.is_empty() {
        return true;
    }
    let query_lower = params.query.to_lowercase();
    if entry.payload.matches_query(&params.query) {
        return true;
    }
    if entry
        .title
        .as_deref()
        .is_some_and(|title| title.to_lowercase().contains(&query_lower))
    {
        return true;
    }
    if entry
        .source_app_id
        .as_deref()
        .is_some_and(|app| app.to_lowercase().contains(&query_lower))
    {
        return true;
    }
    if entry
        .derived
        .color
        .as_ref()
        .is_some_and(|c| c.hex.to_lowercase().contains(&query_lower))
    {
        return true;
    }
    if entry
        .derived
        .code
        .as_ref()
        .and_then(|c| c.language_hint.as_deref())
        .is_some_and(|lang| lang.to_lowercase().contains(&query_lower))
    {
        return true;
    }
    false
}

#[derive(Debug, Serialize)]
struct ListResult {
    total: usize,
    offset: usize,
    limit: usize,
    entries: Vec<ClipboardEntrySummary>,
}

type SyncOperation = fn(&Arc<ClipboardService>, CommandCall) -> Result<Value, RpcError>;
type AsyncOperation = fn(
    Arc<ClipboardService>,
    CommandCall,
) -> Pin<Box<dyn Future<Output = Result<Value, RpcError>> + Send>>;

fn register_sync(
    hub: &BusHub,
    service: Weak<ClipboardService>,
    name: &str,
    description: &str,
    operation: SyncOperation,
) {
    let handler: CommandHandler = Arc::new(move |call: CommandCall| {
        let service = service.clone();
        Box::pin(async move {
            let service = service.upgrade().ok_or_else(|| {
                RpcError::new(ErrorCode::Internal, "clipboard service has been shut down")
            })?;
            let data = operation(&service, call)?;
            Ok(CommandInvokeResult {
                message: None,
                data: Some(data),
            })
        })
    });
    hub.register_core_command(
        CommandName::try_new(name).expect("static clipboard command is valid"),
        description,
        handler,
    );
}

fn register_async(
    hub: &BusHub,
    service: Weak<ClipboardService>,
    name: &str,
    description: &str,
    operation: AsyncOperation,
) {
    let handler: CommandHandler = Arc::new(move |call: CommandCall| {
        let service = service.clone();
        Box::pin(async move {
            let service = service.upgrade().ok_or_else(|| {
                RpcError::new(ErrorCode::Internal, "clipboard service has been shut down")
            })?;
            let data = operation(service, call).await?;
            Ok(CommandInvokeResult {
                message: None,
                data: Some(data),
            })
        })
    });
    hub.register_core_command(
        CommandName::try_new(name).expect("static clipboard command is valid"),
        description,
        handler,
    );
}

fn list(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let state = service.state.lock().expect("clipboard state lock poisoned");
    check_unlocked_in_state(&state, call.caller.role)?;
    let mut params: ListParams = parse_params(call.params.payload)?;
    params.limit = params.limit.clamp(0, MAX_LIST_LIMIT);
    let matching = state
        .history
        .entries()
        .iter()
        .filter(|entry| entry_matches_filters(entry, &params));
    let total = matching.clone().count();
    let entries = matching
        .skip(params.offset)
        .take(params.limit)
        .map(|entry| summary(&state.history, entry))
        .collect::<Vec<_>>();
    Ok(serde_json::to_value(ListResult {
        total,
        offset: params.offset,
        limit: params.limit,
        entries,
    })
    .expect("clipboard list serializes"))
}

async fn get_cmd(service: Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let caller_role = call.caller.role;
    let (entry_id, lock_gen, entry_summary, entry_clone, file_paths_to_stat) = {
        let state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, caller_role)?;
        let params: IdParams = parse_params(call.params.payload)?;
        let entry = state
            .history
            .entry(params.id)
            .ok_or_else(|| not_found(params.id))?;
        let s = summary(&state.history, entry);
        let paths: Option<(FileOperation, Option<String>, Vec<PathBuf>)> =
            if entry.payload.kind() == PayloadKind::Files {
                parse_file_list(entry.payload.mime(), entry.payload.bytes()).map(|parsed| {
                    let common_dir = entry
                        .derived
                        .files
                        .as_ref()
                        .and_then(|f| f.common_dir.clone());
                    (parsed.operation, common_dir, parsed.paths)
                })
            } else {
                None
            };
        (params.id, state.lock_generation, s, entry.clone(), paths)
    };

    let (text, text_truncated) = if entry_clone.payload.kind() == PayloadKind::Text {
        let decoded = entry_clone.payload.decode_text();
        if decoded.len() > MAX_DETAIL_TEXT_BYTES {
            let cut = crate::classify::floor_char_boundary(&decoded, MAX_DETAIL_TEXT_BYTES);
            (Some(decoded[..cut].to_owned()), true)
        } else {
            (Some(decoded), false)
        }
    } else {
        (None, false)
    };

    let files = if let Some((operation, common_dir, paths)) = file_paths_to_stat {
        let total = paths.len();
        let mut truncated = total > MAX_STAT_FILES;
        let bounded: Vec<PathBuf> = paths.into_iter().take(MAX_STAT_FILES).collect();
        let raw_items = tokio::task::spawn_blocking(move || {
            bounded
                .into_iter()
                .map(|path| stat_local_file(&path))
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|error| {
            RpcError::new(ErrorCode::Internal, format!("file stat failed: {error}"))
        })?;

        let bounded_common_dir = common_dir.map(|dir| {
            if dir.len() > MAX_COMMON_DIR_BYTES {
                truncated = true;
                let cut = crate::classify::floor_char_boundary(&dir, MAX_COMMON_DIR_BYTES);
                dir[..cut].to_owned()
            } else {
                dir
            }
        });
        let mut budget_used = bounded_common_dir
            .as_ref()
            .map_or(0, |d| serde_json::to_string(d).map_or(d.len(), |s| s.len()));
        let mut items = Vec::with_capacity(raw_items.len());
        for item in raw_items {
            let item_bytes = serde_json::to_vec(&item).map_or(usize::MAX, |v| v.len());
            if budget_used.saturating_add(item_bytes) > MAX_FILES_DETAIL_JSON_BYTES {
                truncated = true;
                break;
            }
            budget_used = budget_used.saturating_add(item_bytes);
            items.push(item);
        }
        Some(FilesDetailInfo {
            operation,
            count: total,
            common_dir: bounded_common_dir,
            items,
            truncated,
        })
    } else {
        None
    };

    // Revalidate lock state and entry existence after async/blocking work before returning details.
    {
        let state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, caller_role)?;
        if caller_role == ClientRole::Public && state.lock_generation != lock_gen {
            return Err(RpcError::new(
                ErrorCode::PermissionDenied,
                "public clipboard access was invalidated by a session lock transition",
            ));
        }
        if state.history.entry(entry_id).is_none() {
            return Err(not_found(entry_id));
        }
    }

    let detail = ClipboardEntryDetail {
        summary: entry_summary,
        text,
        text_truncated,
        color: entry_clone.derived.color,
        link: entry_clone.derived.link,
        code: entry_clone.derived.code,
        character: entry_clone.derived.character,
        text_info: entry_clone.derived.text,
        image_info: entry_clone.derived.image,
        files,
    };
    Ok(serde_json::to_value(detail).expect("clipboard detail serializes"))
}

fn stat_local_file(path: &Path) -> FileEntryStat {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    match std::fs::metadata(path) {
        Ok(meta) => FileEntryStat {
            path: path.to_string_lossy().into_owned(),
            name,
            exists: true,
            is_dir: meta.is_dir(),
            size_bytes: meta.is_file().then_some(meta.len()),
        },
        Err(_) => FileEntryStat {
            path: path.to_string_lossy().into_owned(),
            name,
            exists: false,
            is_dir: false,
            size_bytes: None,
        },
    }
}

async fn copy_cmd(service: Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let (entry_id, request, copied_payload, rx) = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: CopyParams = parse_params(call.params.payload)?;
        let entry = state
            .history
            .entry(params.id)
            .ok_or_else(|| not_found(params.id))?;
        let payload = build_copy_payload(entry, params.transform)?;
        let request = state.next_request;
        state.next_request = state
            .next_request
            .checked_add(1)
            .ok_or_else(|| RpcError::new(ErrorCode::Internal, "clipboard request IDs exhausted"))?;
        let transport = state.wayland.as_ref().ok_or_else(|| {
            RpcError::new(
                ErrorCode::Disabled,
                "native Wayland clipboard transport is unavailable",
            )
        })?;
        let (tx, rx) = oneshot::channel();
        service
            .pending_copies
            .lock()
            .expect("clipboard pending_copies lock poisoned")
            .insert(request, tx);
        let copied_payload = payload.clone();
        if let Err(error) = transport.copy(request, payload) {
            service
                .pending_copies
                .lock()
                .expect("clipboard pending_copies lock poisoned")
                .remove(&request);
            return Err(RpcError::new(
                ErrorCode::Disabled,
                format!("clipboard copy failed: {error}"),
            ));
        }
        (params.id, request, copied_payload, rx)
    };

    match tokio::time::timeout(COPY_ACK_TIMEOUT, rx).await {
        Ok(Ok(Ok(()))) => {
            // Clear suppression only after the transport confirms replacement succeeded.
            service.privacy.note_explicit_copy(&copied_payload);
            Ok(json!({"id": entry_id, "request": request}))
        }
        Ok(Ok(Err(error))) => Err(RpcError::new(
            ErrorCode::Disabled,
            format!("clipboard copy failed: {error}"),
        )),
        Ok(Err(_)) => Err(RpcError::new(
            ErrorCode::Disabled,
            "clipboard transport stopped before acknowledging copy",
        )),
        Err(_) => {
            service
                .pending_copies
                .lock()
                .expect("clipboard pending_copies lock poisoned")
                .remove(&request);
            Err(RpcError::new(
                ErrorCode::Timeout,
                "clipboard copy timed out waiting for Wayland compositor flush",
            ))
        }
    }
}

fn build_copy_payload(
    entry: &Entry,
    transform: Option<CopyTransform>,
) -> Result<Payload, RpcError> {
    let Some(transform) = transform else {
        return Ok(entry.payload.clone());
    };
    let text = match transform {
        CopyTransform::PlainText => match entry.payload.kind() {
            PayloadKind::Text => entry.payload.decode_text(),
            PayloadKind::Files => {
                let parsed = parse_file_list(entry.payload.mime(), entry.payload.bytes())
                    .ok_or_else(|| {
                        RpcError::new(ErrorCode::InvalidParams, "invalid file list entry")
                    })?;
                format_paths_plain_text(&parsed.paths)
            }
            PayloadKind::Image => {
                return Err(RpcError::new(
                    ErrorCode::InvalidParams,
                    "cannot copy an image entry as plain text",
                ));
            }
        },
        CopyTransform::Paths => {
            let parsed =
                parse_file_list(entry.payload.mime(), entry.payload.bytes()).ok_or_else(|| {
                    RpcError::new(
                        ErrorCode::InvalidParams,
                        "paths transform requires a file list entry",
                    )
                })?;
            format_paths_plain_text(&parsed.paths)
        }
        CopyTransform::Hex | CopyTransform::Rgb | CopyTransform::Hsl | CopyTransform::Oklch => {
            let color = entry.derived.color.as_ref().ok_or_else(|| {
                RpcError::new(
                    ErrorCode::InvalidParams,
                    "color transform requires a color entry",
                )
            })?;
            match transform {
                CopyTransform::Hex => color.hex.clone(),
                CopyTransform::Rgb => color.rgb.clone(),
                CopyTransform::Hsl => color.hsl.clone(),
                CopyTransform::Oklch => color.oklch.clone(),
                _ => unreachable!(),
            }
        }
    };
    Payload::new("text/plain;charset=utf-8", text.into_bytes())
        .map_err(|error| RpcError::new(ErrorCode::InvalidParams, error.to_string()))
}

async fn open_cmd(service: Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    if call.caller.role != ClientRole::PrivilegedHost {
        return Err(RpcError::new(
            ErrorCode::PermissionDenied,
            "clipboard.open requires the privileged host channel",
        ));
    }
    let params: OpenParams = parse_params(call.params.payload)?;
    let target = {
        let state = service.state.lock().expect("clipboard state lock poisoned");
        if state.locked == LockedState::Locked {
            return Err(RpcError::new(
                ErrorCode::PermissionDenied,
                "clipboard open is unavailable while the session is locked",
            ));
        }
        let entry = state
            .history
            .entry(params.id)
            .ok_or_else(|| not_found(params.id))?;
        if let Some(link) = &entry.derived.link {
            OpenTarget::Link(link.url.clone())
        } else if entry.payload.kind() == PayloadKind::Files {
            let parsed =
                parse_file_list(entry.payload.mime(), entry.payload.bytes()).ok_or_else(|| {
                    RpcError::new(
                        ErrorCode::InvalidParams,
                        "entry contains no valid local files",
                    )
                })?;
            let path = parsed
                .paths
                .get(params.file_index)
                .cloned()
                .ok_or_else(|| {
                    RpcError::new(ErrorCode::InvalidParams, "file_index out of range")
                })?;
            OpenTarget::File {
                path,
                reveal: params.reveal,
            }
        } else {
            return Err(RpcError::new(
                ErrorCode::InvalidParams,
                "clipboard entry is neither a link nor a local file",
            ));
        }
    };

    match target {
        OpenTarget::Link(url) => open_http_uri(&url).await?,
        OpenTarget::File { path, reveal } => open_local_file(&path, reveal).await?,
    }
    Ok(json!({"id": params.id, "opened": true}))
}

enum OpenTarget {
    Link(String),
    File { path: PathBuf, reveal: bool },
}

fn pin(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    set_pin(service, call, true)
}

fn unpin(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    set_pin(service, call, false)
}

fn set_pin(
    service: &Arc<ClipboardService>,
    call: CommandCall,
    pinned: bool,
) -> Result<Value, RpcError> {
    let id = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: IdParams = parse_params(call.params.payload)?;
        let ok = if pinned {
            state.history.pin(params.id)
        } else {
            state.history.unpin(params.id)
        };
        if !ok {
            return Err(not_found(params.id));
        }
        state.revision = state.revision.wrapping_add(1);
        params.id
    };
    service.publish();
    Ok(json!({"id": id, "pinned": pinned}))
}

fn forget(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let id = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: IdParams = parse_params(call.params.payload)?;
        if !state.history.forget(params.id) {
            return Err(not_found(params.id));
        }
        state.revision = state.revision.wrapping_add(1);
        params.id
    };
    service.publish();
    Ok(json!({"id": id, "forgotten": true}))
}

fn clear(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let include_pinned = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: ClearParams = parse_params(call.params.payload)?;
        if params.include_pinned {
            state.history.clear();
        } else {
            state.history.clear_unpinned();
        }
        state.revision = state.revision.wrapping_add(1);
        params.include_pinned
    };
    service.publish();
    Ok(json!({
        "cleared": true,
        "include_pinned": include_pinned,
    }))
}

fn update_text(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let surviving_id = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: UpdateTextParams = parse_params(call.params.payload)?;
        let id = state
            .history
            .update_text(params.id, params.text)
            .map_err(|err| match err {
                UpdateTextError::NotFound(missing) => not_found(missing),
                UpdateTextError::NotText | UpdateTextError::InvalidPayload(_) => {
                    RpcError::new(ErrorCode::InvalidParams, err.to_string())
                }
                UpdateTextError::BudgetExceeded => {
                    RpcError::new(ErrorCode::ResourceExhausted, err.to_string())
                }
            })?;
        state.revision = state.revision.wrapping_add(1);
        id
    };
    service.publish();
    Ok(json!({"id": surviving_id}))
}

fn set_title(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let id = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: SetTitleParams = parse_params(call.params.payload)?;
        let ok = state
            .history
            .set_title(params.id, params.title)
            .map_err(|msg| RpcError::new(ErrorCode::InvalidParams, msg))?;
        if !ok {
            return Err(not_found(params.id));
        }
        state.revision = state.revision.wrapping_add(1);
        params.id
    };
    service.publish();
    Ok(json!({"id": id, "updated": true}))
}

fn set_tag(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    let (id, tag) = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: SetTagParams = parse_params(call.params.payload)?;
        if !state.history.set_tag(params.id, params.tag) {
            return Err(not_found(params.id));
        }
        state.revision = state.revision.wrapping_add(1);
        (params.id, params.tag)
    };
    service.publish();
    Ok(json!({"id": id, "tag": tag}))
}

fn set_incognito_cmd(
    service: &Arc<ClipboardService>,
    call: CommandCall,
) -> Result<Value, RpcError> {
    let (changed, now_incognito) = {
        let mut state = service.state.lock().expect("clipboard state lock poisoned");
        check_unlocked_in_state(&state, call.caller.role)?;
        let params: SetIncognitoParams = parse_params(call.params.payload)?;
        let changed = service.privacy.set_incognito(params.enabled);
        if changed {
            state.revision = state.revision.wrapping_add(1);
        }
        (changed, service.privacy.is_incognito())
    };
    if changed {
        service.publish();
    }
    Ok(json!({"incognito": now_incognito}))
}

fn fetch_blob(service: &Arc<ClipboardService>, call: CommandCall) -> Result<Value, RpcError> {
    if call.caller.role != ClientRole::PrivilegedHost {
        return Err(RpcError::new(
            ErrorCode::PermissionDenied,
            "clipboard.fetch-blob requires the privileged host channel",
        ));
    }
    let params: TokenParams = parse_params(call.params.payload)?;
    let blob = service.fetch_blob_bytes(&params.token)?;
    let bytes = blob
        .bytes()
        .iter()
        .map(|byte| Value::from(*byte))
        .collect::<Vec<_>>();
    Ok(json!({
        "entry_id": blob.entry_id(),
        "mime": blob.mime(),
        "byte_len": bytes.len(),
        "bytes": bytes,
    }))
}

fn parse_params<T: serde::de::DeserializeOwned>(payload: Option<Value>) -> Result<T, RpcError> {
    serde_json::from_value(payload.unwrap_or_else(|| json!({}))).map_err(|error| {
        RpcError::new(
            ErrorCode::InvalidParams,
            format!("invalid clipboard parameters: {error}"),
        )
    })
}

fn not_found(id: u64) -> RpcError {
    RpcError::new(
        ErrorCode::NotFound,
        format!("clipboard entry {id} does not exist"),
    )
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ClearParams {
    include_pinned: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct IdParams {
    id: u64,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum CopyTransform {
    PlainText,
    Paths,
    Hex,
    Rgb,
    Hsl,
    Oklch,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CopyParams {
    id: u64,
    #[serde(default)]
    transform: Option<CopyTransform>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenParams {
    id: u64,
    #[serde(default)]
    reveal: bool,
    #[serde(default)]
    file_index: usize,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateTextParams {
    id: u64,
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SetTitleParams {
    id: u64,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SetTagParams {
    id: u64,
    #[serde(default)]
    tag: Option<ClipboardTag>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SetIncognitoParams {
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TokenParams {
    token: String,
}

#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ListParams {
    offset: usize,
    limit: usize,
    query: String,
    content_type: Option<ContentType>,
    pinned_only: bool,
    tagged_only: bool,
    tag: Option<ClipboardTag>,
}

impl Default for ListParams {
    fn default() -> Self {
        Self {
            offset: 0,
            limit: DEFAULT_LIST_LIMIT,
            query: String::new(),
            content_type: None,
            pinned_only: false,
            tagged_only: false,
            tag: None,
        }
    }
}
