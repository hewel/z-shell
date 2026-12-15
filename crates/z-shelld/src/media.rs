//! Dedicated length-framed Unix socket server for binary image blob delivery (`kind 0x00` / `0x01`).
//!
//! Isolates encoded image fetches from the privileged `host-<display>.sock` NDJSON control stream
//! so large or concurrent image bursts never contend with lock acknowledgements, PAM, or Polkit,
//! and encoded PNG/JPEG/WebP bytes bypass JSON integer-array serialization and JS heap parsing.

use crate::{DesktopSlot, plugins::PluginService};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Semaphore, mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::timeout;
use tracing::{debug, warn};
use z_shell_bus::BusError;
use z_shell_bus::server::{bind_private_socket, current_process_uid};
use z_shell_clipboard::ClipboardService;
use z_shell_protocol::{ErrorCode, MAX_SAFE_JS_INT, RpcError};

/// Wire protocol version negotiated on `media-<display>.sock`.
pub(crate) const MEDIA_PROTOCOL_VERSION: u32 = 1;

/// `zgui-js` length-framed UTF-8 control message kind.
pub(crate) const FRAME_KIND_TEXT: u8 = 0x00;

/// `zgui-js` length-framed encoded binary image kind (`onBinaryImage`).
pub(crate) const FRAME_KIND_BINARY_IMAGE: u8 = 0x01;

/// Maximum UTF-8 JSON request frame accepted from a media client (4 KiB).
const MAX_MEDIA_REQUEST_BYTES: usize = 4 * 1024;

/// Maximum encoded image payload delivered over `0x01` (leaves 1 byte for frame kind under `zgui-host`'s 8 MiB limit).
const MAX_MEDIA_IMAGE_BYTES: usize = 8 * 1024 * 1024 - 1;

/// Maximum concurrent connections accepted on `media-<display>.sock`.
const MAX_MEDIA_CONNECTIONS: usize = 8;

/// Maximum concurrent in-flight blob lookups per media connection.
const MAX_CONCURRENT_MEDIA_FETCHES: usize = 8;

/// Maximum time allowed for the initial `hello` handshake after connecting.
const MEDIA_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum time allowed for writing one reply frame pair before retiring a stalled media peer.
const MEDIA_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// Drain window on daemon shutdown before aborting remaining media connection tasks.
const MEDIA_SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Allowlisted media domains served over `media-<display>.sock`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MediaDomain {
    Notifications,
    Tray,
    Clipboard,
    #[serde(rename = "plugins.catalog")]
    PluginsCatalog,
    ThemeAssets,
}

impl MediaDomain {
    const fn requires_unlocked(self) -> bool {
        matches!(self, Self::Notifications | Self::Clipboard)
    }
}

/// Encoded image payload resolved by a domain producer without JSON integer-array expansion.
pub(crate) struct MediaBlob {
    pub mime: String,
    pub bytes: Arc<[u8]>,
}

/// Read-only handle used by [`MediaServer`] to resolve blobs directly from domain services.
#[derive(Clone)]
pub(crate) struct MediaBlobSources {
    pub desktop: Option<Weak<DesktopSlot>>,
    pub clipboard: Weak<ClipboardService>,
    pub plugins: Weak<PluginService>,
    pub theme: z_shell_theme::ThemeEngine,
}

impl MediaBlobSources {
    async fn fetch(&self, domain: MediaDomain, token: &str) -> Result<MediaBlob, RpcError> {
        match domain {
            MediaDomain::Notifications => {
                let slot = self
                    .desktop
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .ok_or_else(|| RpcError::new(ErrorCode::Disabled, "desktop service offline"))?;
                let guard = slot.lock().expect("desktop slot mutex poisoned");
                let desktop = guard
                    .as_ref()
                    .ok_or_else(|| RpcError::new(ErrorCode::Disabled, "desktop service offline"))?;
                let bytes = desktop.fetch_notification_blob(token)?;
                Ok(MediaBlob {
                    mime: "image/png".to_owned(),
                    bytes,
                })
            }
            MediaDomain::Tray => {
                let slot = self
                    .desktop
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .ok_or_else(|| RpcError::new(ErrorCode::Disabled, "desktop service offline"))?;
                let guard = slot.lock().expect("desktop slot mutex poisoned");
                let desktop = guard
                    .as_ref()
                    .ok_or_else(|| RpcError::new(ErrorCode::Disabled, "desktop service offline"))?;
                let bytes = desktop.fetch_tray_blob(token)?;
                Ok(MediaBlob {
                    mime: "image/png".to_owned(),
                    bytes,
                })
            }
            MediaDomain::Clipboard => {
                let clipboard = self.clipboard.upgrade().ok_or_else(|| {
                    RpcError::new(ErrorCode::Disabled, "clipboard service offline")
                })?;
                let blob = clipboard.fetch_media_blob(token)?;
                Ok(MediaBlob {
                    mime: blob.mime().to_owned(),
                    bytes: blob.bytes_arc(),
                })
            }
            MediaDomain::ThemeAssets => {
                let (bytes, mime) = self
                    .theme
                    .fetch_theme_asset(token)
                    .await
                    .ok_or_else(|| RpcError::new(ErrorCode::NotFound, "unknown theme asset"))?;
                Ok(MediaBlob {
                    mime: mime.into(),
                    bytes: Arc::from(bytes),
                })
            }
            MediaDomain::PluginsCatalog => {
                let plugins = self
                    .plugins
                    .upgrade()
                    .ok_or_else(|| RpcError::new(ErrorCode::Disabled, "plugin service offline"))?;
                let bytes = plugins.fetch_catalog_blob_bytes(token).await?;
                Ok(MediaBlob {
                    mime: "image/png".to_owned(),
                    bytes: Arc::from(bytes),
                })
            }
        }
    }

    fn is_clipboard_token_live(&self, token: &str) -> bool {
        self.clipboard
            .upgrade()
            .is_some_and(|clipboard| clipboard.is_media_token_live(token))
    }
}

struct ActiveTicket {
    ticket: String,
    host_client_id: u64,
    generation: u64,
}

struct RegisteredConn {
    generation: u64,
    cancel: watch::Sender<bool>,
}

struct RegistryState {
    active_ticket: Option<ActiveTicket>,
    next_generation: u64,
    connections: HashMap<u64, RegisteredConn>,
}

/// Tracks the active host-issued media ticket, lock privacy state, and connected media peers.
pub(crate) struct MediaSessionRegistry {
    daemon_instance_id: String,
    locked: watch::Sender<bool>,
    next_conn_id: AtomicU64,
    state: Mutex<RegistryState>,
}

impl MediaSessionRegistry {
    pub(crate) fn new(daemon_instance_id: impl Into<String>) -> Self {
        Self {
            daemon_instance_id: daemon_instance_id.into(),
            locked: watch::Sender::new(false),
            next_conn_id: AtomicU64::new(1),
            state: Mutex::new(RegistryState {
                active_ticket: None,
                next_generation: 0,
                connections: HashMap::new(),
            }),
        }
    }

    pub(crate) fn daemon_instance_id(&self) -> &str {
        &self.daemon_instance_id
    }

    /// Mints a fresh 128-bit random media ticket bound to the newly registered host client,
    /// immediately closing any media connections left over from superseded host registrations.
    pub(crate) fn issue_ticket(&self, host_client_id: u64, _ui_session_generation: u64) -> String {
        let ticket = generate_ticket();
        let mut state = self.state.lock().expect("media registry lock poisoned");
        state.next_generation = state.next_generation.saturating_add(1);
        let generation = state.next_generation;
        state.active_ticket = Some(ActiveTicket {
            ticket: ticket.clone(),
            host_client_id,
            generation,
        });
        for conn in state.connections.values() {
            if conn.generation != generation {
                let _ = conn.cancel.send(true);
            }
        }
        ticket
    }

    /// Revokes the active media ticket and closes its connections when the owning host retires.
    pub(crate) fn revoke_for_host(&self, host_client_id: u64) {
        let mut state = self.state.lock().expect("media registry lock poisoned");
        let matches = state
            .active_ticket
            .as_ref()
            .is_some_and(|active| active.host_client_id == host_client_id);
        if !matches {
            return;
        }
        let revoked_gen = state.active_ticket.take().map(|active| active.generation);
        if let Some(generation) = revoked_gen {
            for conn in state.connections.values() {
                if conn.generation == generation {
                    let _ = conn.cancel.send(true);
                }
            }
        }
    }

    /// Updates session lock privacy state synchronously before `session.lock` is published.
    pub(crate) fn set_locked(&self, locked: bool) {
        self.locked
            .send_if_modified(|current| std::mem::replace(current, locked) != locked);
    }

    fn is_locked(&self) -> bool {
        *self.locked.borrow()
    }

    /// Validates `ticket` in constant time and registers a connection handle tied to its generation.
    fn authorize(&self, ticket: &str) -> Option<(u64, watch::Receiver<bool>)> {
        let mut state = self.state.lock().expect("media registry lock poisoned");
        let active = state.active_ticket.as_ref()?;
        if !ct_eq(active.ticket.as_bytes(), ticket.as_bytes()) {
            return None;
        }
        let generation = active.generation;
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = watch::channel(false);
        state.connections.insert(
            conn_id,
            RegisteredConn {
                generation,
                cancel: tx,
            },
        );
        Some((conn_id, rx))
    }

    fn unregister(&self, conn_id: u64) {
        self.state
            .lock()
            .expect("media registry lock poisoned")
            .connections
            .remove(&conn_id);
    }
}

/// Dedicated `0600` `SO_PEERCRED` Unix listener serving binary image blobs over `0x00`/`0x01`.
pub(crate) struct MediaServer {
    socket_path: PathBuf,
    listener: UnixListener,
    expected_uid: u32,
    registry: Arc<MediaSessionRegistry>,
    sources: MediaBlobSources,
    shutdown_rx: watch::Receiver<bool>,
}

impl MediaServer {
    pub(crate) fn bind(
        socket_path: PathBuf,
        registry: Arc<MediaSessionRegistry>,
        sources: MediaBlobSources,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Result<Self, BusError> {
        let expected_uid = current_process_uid()?;
        let listener = bind_private_socket(&socket_path)?;
        Ok(Self {
            socket_path,
            listener,
            expected_uid,
            registry,
            sources,
            shutdown_rx,
        })
    }

    pub(crate) async fn serve(mut self) -> Result<(), BusError> {
        let conn_permits = Arc::new(Semaphore::new(MAX_MEDIA_CONNECTIONS));
        let mut tasks = JoinSet::new();

        loop {
            tokio::select! {
                changed = self.shutdown_rx.changed() => {
                    if changed.is_err() || *self.shutdown_rx.borrow() {
                        break;
                    }
                }
                Some(_) = tasks.join_next(), if !tasks.is_empty() => {}
                accept = self.listener.accept() => {
                    match accept {
                        Ok((stream, _)) => {
                            self.spawn_connection(stream, &conn_permits, &mut tasks);
                        }
                        Err(err) => {
                            warn!(error = %err, "media socket accept error");
                        }
                    }
                }
            }
        }

        let _ = timeout(MEDIA_SHUTDOWN_DRAIN_TIMEOUT, async {
            while tasks.join_next().await.is_some() {}
        })
        .await;
        tasks.abort_all();
        let _ = fs::remove_file(&self.socket_path);
        Ok(())
    }

    fn spawn_connection(
        &self,
        stream: UnixStream,
        conn_permits: &Arc<Semaphore>,
        tasks: &mut JoinSet<()>,
    ) {
        let Ok(cred) = stream.peer_cred() else {
            warn!("rejecting media socket connection without SO_PEERCRED");
            return;
        };
        if cred.uid() != self.expected_uid {
            warn!(
                peer_uid = cred.uid(),
                expected_uid = self.expected_uid,
                "rejecting cross-UID media socket connection"
            );
            return;
        }
        let Ok(permit) = Arc::clone(conn_permits).try_acquire_owned() else {
            warn!("rejecting media socket connection: concurrency cap reached");
            return;
        };
        let registry = Arc::clone(&self.registry);
        let sources = self.sources.clone();
        let shutdown_rx = self.shutdown_rx.clone();
        tasks.spawn(async move {
            let _permit = permit;
            serve_media_connection(stream, registry, sources, shutdown_rx).await;
        });
    }
}

impl Drop for MediaServer {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.socket_path);
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum MediaRequest {
    Hello {
        protocol_version: u32,
        ticket: String,
    },
    Fetch {
        id: u64,
        domain: MediaDomain,
        token: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum MediaControlMessage<'a> {
    HelloOk {
        protocol_version: u32,
        daemon_instance_id: &'a str,
        max_image_bytes: usize,
    },
    Image {
        id: u64,
        mime: &'a str,
        byte_len: usize,
    },
    Error {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<u64>,
        code: ErrorCode,
        message: &'a str,
    },
}

enum MediaReply {
    Image {
        id: u64,
        domain: MediaDomain,
        token: String,
        mime: String,
        bytes: Arc<[u8]>,
    },
    Error {
        id: Option<u64>,
        code: ErrorCode,
        message: String,
    },
}

async fn serve_media_connection(
    stream: UnixStream,
    registry: Arc<MediaSessionRegistry>,
    sources: MediaBlobSources,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let (mut read_half, mut write_half) = stream.into_split();

    let hello_frame = match timeout(
        MEDIA_HANDSHAKE_TIMEOUT,
        read_length_frame(&mut read_half, MAX_MEDIA_REQUEST_BYTES),
    )
    .await
    {
        Ok(Ok(Some((FRAME_KIND_TEXT, payload)))) => payload,
        Ok(Ok(Some((kind, _)))) => {
            warn!(kind, "media socket received non-text handshake frame");
            return;
        }
        Ok(Ok(None)) => return,
        Ok(Err(err)) => {
            debug!(error = %err, "media socket handshake read failed");
            return;
        }
        Err(_) => {
            debug!("media socket handshake timed out");
            return;
        }
    };

    let (conn_id, mut conn_cancel_rx) = match serde_json::from_slice::<MediaRequest>(&hello_frame) {
        Ok(MediaRequest::Hello {
            protocol_version,
            ticket,
        }) => {
            if protocol_version != MEDIA_PROTOCOL_VERSION {
                let _ = write_control_message(
                    &mut write_half,
                    &MediaControlMessage::Error {
                        id: None,
                        code: ErrorCode::VersionMismatch,
                        message: "unsupported media protocol version",
                    },
                )
                .await;
                return;
            }
            let Some((conn_id, cancel_rx)) = registry.authorize(&ticket) else {
                let _ = write_control_message(
                    &mut write_half,
                    &MediaControlMessage::Error {
                        id: None,
                        code: ErrorCode::PermissionDenied,
                        message: "invalid or revoked media session ticket",
                    },
                )
                .await;
                return;
            };
            let ok = MediaControlMessage::HelloOk {
                protocol_version: MEDIA_PROTOCOL_VERSION,
                daemon_instance_id: registry.daemon_instance_id(),
                max_image_bytes: MAX_MEDIA_IMAGE_BYTES,
            };
            if write_control_message(&mut write_half, &ok).await.is_err() {
                registry.unregister(conn_id);
                return;
            }
            (conn_id, cancel_rx)
        }
        _ => {
            let _ = write_control_message(
                &mut write_half,
                &MediaControlMessage::Error {
                    id: None,
                    code: ErrorCode::HandshakeRequired,
                    message: "expected media hello frame",
                },
            )
            .await;
            return;
        }
    };

    debug!(conn_id, "media socket client authenticated");
    let (reply_tx, mut reply_rx) = mpsc::channel::<MediaReply>(MAX_CONCURRENT_MEDIA_FETCHES);
    let writer_registry = Arc::clone(&registry);
    let writer_sources = sources.clone();
    let mut writer_cancel_rx = conn_cancel_rx.clone();
    let mut writer = tokio::spawn(async move {
        while let Some(reply) = reply_rx.recv().await {
            let write_result = timeout(
                MEDIA_WRITE_TIMEOUT,
                write_media_reply(
                    &mut write_half,
                    reply,
                    &writer_registry,
                    &writer_sources,
                    &mut writer_cancel_rx,
                ),
            )
            .await;
            match write_result {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    debug!(conn_id, error = %err, "media socket writer stopped");
                    break;
                }
                Err(_) => {
                    warn!(
                        conn_id,
                        "closing stalled media socket peer after write timeout"
                    );
                    break;
                }
            }
        }
    });

    let in_flight = Arc::new(Semaphore::new(MAX_CONCURRENT_MEDIA_FETCHES));
    let mut fetch_tasks = JoinSet::new();

    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            changed = conn_cancel_rx.changed() => {
                if changed.is_err() || *conn_cancel_rx.borrow() {
                    break;
                }
            }
            _ = reply_tx.closed() => {
                break;
            }
            Some(_) = fetch_tasks.join_next(), if !fetch_tasks.is_empty() => {}
            frame = read_length_frame(&mut read_half, MAX_MEDIA_REQUEST_BYTES) => {
                match frame {
                    Ok(None) => break,
                    Ok(Some((FRAME_KIND_TEXT, payload))) => {
                        match serde_json::from_slice::<MediaRequest>(&payload) {
                            Ok(MediaRequest::Fetch { id, domain, token }) if id <= MAX_SAFE_JS_INT => {
                                let Ok(permit) = Arc::clone(&in_flight).try_acquire_owned() else {
                                    if reply_tx
                                        .send(MediaReply::Error {
                                            id: Some(id),
                                            code: ErrorCode::ResourceExhausted,
                                            message: "too many concurrent media fetches".to_owned(),
                                        })
                                        .await
                                        .is_err()
                                    {
                                        break;
                                    }
                                    continue;
                                };
                                let registry_task = Arc::clone(&registry);
                                let sources_task = sources.clone();
                                let tx = reply_tx.clone();
                                fetch_tasks.spawn(async move {
                                    let _permit = permit;
                                    let reply = resolve_media_fetch(
                                        &registry_task,
                                        &sources_task,
                                        id,
                                        domain,
                                        &token,
                                    )
                                    .await;
                                    let _ = tx.send(reply).await;
                                });
                            }
                            Ok(MediaRequest::Fetch { id, .. }) => {
                                if reply_tx
                                    .send(MediaReply::Error {
                                        id: Some(id),
                                        code: ErrorCode::InvalidParams,
                                        message: "media request id exceeds MAX_SAFE_JS_INT".to_owned(),
                                    })
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                            Ok(MediaRequest::Hello { .. }) | Err(_) => {
                                if reply_tx
                                    .send(MediaReply::Error {
                                        id: None,
                                        code: ErrorCode::InvalidRequest,
                                        message: "invalid media request frame".to_owned(),
                                    })
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        }
                    }
                    Ok(Some((kind, _))) => {
                        warn!(conn_id, kind, "closing media client on unexpected frame kind");
                        break;
                    }
                    Err(err) => {
                        debug!(conn_id, error = %err, "media socket read error");
                        break;
                    }
                }
            }
        }
    }

    registry.unregister(conn_id);
    fetch_tasks.abort_all();
    drop(reply_tx);
    if timeout(Duration::from_millis(500), &mut writer)
        .await
        .is_err()
    {
        writer.abort();
    }
    debug!(conn_id, "media socket client disconnected");
}

async fn write_media_reply(
    writer: &mut (impl AsyncWriteExt + Unpin),
    reply: MediaReply,
    registry: &MediaSessionRegistry,
    sources: &MediaBlobSources,
    cancel_rx: &mut watch::Receiver<bool>,
) -> io::Result<()> {
    match reply {
        MediaReply::Image {
            id,
            domain,
            token,
            mime,
            bytes,
        } => {
            let sensitive = domain.requires_unlocked();
            let mut lock_rx = registry.locked.subscribe();
            let clipboard_revoked =
                || domain == MediaDomain::Clipboard && !sources.is_clipboard_token_live(&token);
            let error = if sensitive && *lock_rx.borrow() {
                Some((
                    ErrorCode::PermissionDenied,
                    "sensitive media is unavailable while the session is locked",
                ))
            } else if clipboard_revoked() {
                Some((
                    ErrorCode::NotFound,
                    "clipboard blob token is unknown or revoked",
                ))
            } else {
                None
            };
            if let Some((code, message)) = error {
                write_control_message(
                    writer,
                    &MediaControlMessage::Error {
                        id: Some(id),
                        code,
                        message,
                    },
                )
                .await?;
                return writer.flush().await;
            }

            write_control_message(
                writer,
                &MediaControlMessage::Image {
                    id,
                    mime: &mime,
                    byte_len: bytes.len(),
                },
            )
            .await?;

            // The header promises a binary frame. Revocation now requires closing,
            // not sending a second control message or finishing a partial payload.
            let revoked = || {
                io::Error::new(
                    io::ErrorKind::ConnectionAborted,
                    "media revoked after header",
                )
            };
            if (sensitive && registry.is_locked()) || clipboard_revoked() {
                return Err(revoked());
            }
            tokio::select! {
                biased;
                _ = cancel_rx.changed() => Err(revoked()),
                _ = lock_rx.changed(), if sensitive => Err(revoked()),
                result = async {
                    write_length_frame(writer, FRAME_KIND_BINARY_IMAGE, &bytes).await?;
                    writer.flush().await
                } => result,
            }
        }
        MediaReply::Error { id, code, message } => {
            write_control_message(
                writer,
                &MediaControlMessage::Error {
                    id,
                    code,
                    message: &message,
                },
            )
            .await?;
            writer.flush().await
        }
    }
}

async fn resolve_media_fetch(
    registry: &MediaSessionRegistry,
    sources: &MediaBlobSources,
    id: u64,
    domain: MediaDomain,
    token: &str,
) -> MediaReply {
    if domain.requires_unlocked() && registry.is_locked() {
        return MediaReply::Error {
            id: Some(id),
            code: ErrorCode::PermissionDenied,
            message: "sensitive media is unavailable while the session is locked".to_owned(),
        };
    }
    match sources.fetch(domain, token).await {
        Ok(blob) => {
            if blob.bytes.is_empty() || blob.bytes.len() > MAX_MEDIA_IMAGE_BYTES {
                return MediaReply::Error {
                    id: Some(id),
                    code: ErrorCode::ResourceExhausted,
                    message: "media image exceeds frame byte budget".to_owned(),
                };
            }
            // Re-check lock right before enqueuing in case the session locked while fetching.
            if domain.requires_unlocked() && registry.is_locked() {
                return MediaReply::Error {
                    id: Some(id),
                    code: ErrorCode::PermissionDenied,
                    message: "sensitive media is unavailable while the session is locked"
                        .to_owned(),
                };
            }
            MediaReply::Image {
                id,
                domain,
                token: token.to_owned(),
                mime: blob.mime,
                bytes: blob.bytes,
            }
        }
        Err(err) => MediaReply::Error {
            id: Some(id),
            code: err.code,
            message: err.message,
        },
    }
}

async fn read_length_frame<R: AsyncReadExt + Unpin>(
    reader: &mut R,
    max_payload: usize,
) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut len_buf = [0u8; 4];
    let mut filled = 0;
    while filled < len_buf.len() {
        let read = reader.read(&mut len_buf[filled..]).await?;
        if read == 0 {
            if filled == 0 {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated length prefix on media socket",
            ));
        }
        filled += read;
    }
    let total_len = u32::from_be_bytes(len_buf) as usize;
    if total_len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "media socket frame length cannot be zero",
        ));
    }
    let payload_len = total_len - 1;
    if payload_len > max_payload {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "media socket frame exceeds maximum request byte limit",
        ));
    }
    let mut kind = [0u8; 1];
    reader.read_exact(&mut kind).await?;
    let mut payload = vec![0u8; payload_len];
    reader.read_exact(&mut payload).await?;
    Ok(Some((kind[0], payload)))
}

async fn write_length_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    kind: u8,
    payload: &[u8],
) -> io::Result<()> {
    let total_len = payload
        .len()
        .checked_add(1)
        .and_then(|len| u32::try_from(len).ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "frame length overflow"))?;
    let mut header = [0u8; 5];
    header[..4].copy_from_slice(&total_len.to_be_bytes());
    header[4] = kind;
    writer.write_all(&header).await?;
    writer.write_all(payload).await
}

async fn write_control_message<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    msg: &MediaControlMessage<'_>,
) -> io::Result<()> {
    let payload = serde_json::to_vec(msg).map_err(io::Error::other)?;
    write_length_frame(writer, FRAME_KIND_TEXT, &payload).await
}

fn generate_ticket() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("OS CSPRNG unavailable for media session ticket");
    format!("{:032x}", u128::from_be_bytes(bytes))
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&lhs, &rhs) in a.iter().zip(b.iter()) {
        diff |= lhs ^ rhs;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notification_image() -> MediaReply {
        MediaReply::Image {
            id: 1,
            domain: MediaDomain::Notifications,
            token: "image".to_owned(),
            mime: "image/png".to_owned(),
            bytes: Arc::from([0x5a; 512]),
        }
    }

    fn empty_sources() -> MediaBlobSources {
        MediaBlobSources {
            desktop: None,
            clipboard: Weak::new(),
            plugins: Weak::new(),
            theme: z_shell_theme::ThemeEngine::default(),
        }
    }

    async fn read_image_header(reader: &mut tokio::io::DuplexStream) {
        let (kind, data) = read_length_frame(reader, MAX_MEDIA_REQUEST_BYTES)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(kind, FRAME_KIND_TEXT);
        let control: serde_json::Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(control["type"], "image");
    }

    #[tokio::test]
    async fn lock_or_clipboard_revocation_during_header_prevents_any_binary_bytes() {
        use std::io::Cursor;
        use std::task::Poll;
        use z_shell_clipboard::{History, Payload};
        use z_shell_protocol::MediaRef;

        for domain in [MediaDomain::Notifications, MediaDomain::Clipboard] {
            let registry = MediaSessionRegistry::new("test");
            let mut sources = empty_sources();
            let clipboard = if domain == MediaDomain::Clipboard {
                let service = Arc::new(ClipboardService::new(History::memory()));
                let mut png = Cursor::new(Vec::new());
                image::DynamicImage::new_rgba8(1, 1)
                    .write_to(&mut png, image::ImageFormat::Png)
                    .unwrap();
                service.ingest(Payload::new("image/png", png.into_inner()).unwrap());
                sources.clipboard = Arc::downgrade(&service);
                Some(service)
            } else {
                None
            };
            let reply = if let Some(clipboard) = &clipboard {
                let Some(MediaRef::BlobHandle { token, .. }) =
                    clipboard.snapshot().entries.remove(0).media
                else {
                    panic!("clipboard image has no media token");
                };
                resolve_media_fetch(&registry, &sources, 1, domain, &token).await
            } else {
                notification_image()
            };
            let (_cancel, mut cancel_rx) = watch::channel(false);
            let (mut reader, mut writer) = tokio::io::duplex(1);
            let error = {
                let mut write = std::pin::pin!(write_media_reply(
                    &mut writer,
                    reply,
                    &registry,
                    &sources,
                    &mut cancel_rx,
                ));
                // A one-byte buffer stalls the control header after its first byte.
                assert!(
                    std::future::poll_fn(|cx| Poll::Ready(write.as_mut().poll(cx).is_pending()))
                        .await
                );
                if let Some(clipboard) = clipboard {
                    drop(clipboard);
                } else {
                    registry.set_locked(true);
                }
                let (result, ()) = timeout(Duration::from_secs(1), async {
                    tokio::join!(write, read_image_header(&mut reader))
                })
                .await
                .expect("revoked writer stalled rather than closing");
                result.unwrap_err()
            };
            assert_eq!(error.kind(), io::ErrorKind::ConnectionAborted);
            drop(writer);
            assert_eq!(
                reader.read_u8().await.unwrap_err().kind(),
                io::ErrorKind::UnexpectedEof
            );
        }
    }

    #[tokio::test]
    async fn lock_or_disconnect_cancels_a_backpressured_binary_write() {
        for lock in [true, false] {
            let registry = MediaSessionRegistry::new("test");
            let sources = empty_sources();
            let (cancel, mut cancel_rx) = watch::channel(false);
            let (mut reader, mut writer) = tokio::io::duplex(32);
            let mut write = std::pin::pin!(write_media_reply(
                &mut writer,
                notification_image(),
                &registry,
                &sources,
                &mut cancel_rx,
            ));
            tokio::select! {
                result = &mut write => panic!("image write completed before revocation: {result:?}"),
                () = async {
                    read_image_header(&mut reader).await;
                    assert_eq!(reader.read_u32().await.unwrap(), 513);
                    assert_eq!(reader.read_u8().await.unwrap(), FRAME_KIND_BINARY_IMAGE);
                    assert_eq!(reader.read_u8().await.unwrap(), 0x5a);
                } => {}
            }
            if lock {
                registry.set_locked(true);
                registry.set_locked(false);
            } else {
                drop(cancel);
            }
            let error = timeout(Duration::from_secs(1), write)
                .await
                .expect("backpressured writer did not stop on revocation")
                .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::ConnectionAborted);
        }
    }
}
