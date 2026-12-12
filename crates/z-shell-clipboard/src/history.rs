//! Bounded clipboard history with pinning, tags, expiration, deduplication, and revocable image blobs.

use crate::classify::{ClipboardTag, DerivedMetadata, classify_payload};
use crate::crypto::{
    KeyProvider, MAX_SNAPSHOT_METADATA_BYTES, SecretServiceKeyProvider, open_store,
};
use crate::media::build_image_derivatives;
use crate::{MAX_IMAGE_BYTES, MAX_TEXT_BYTES, Payload, PayloadError, PayloadKind};
use getrandom::fill;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
pub use z_shell_config::encrypted::PersistenceMode;
use z_shell_config::encrypted::{
    CLIPBOARD_SNAPSHOT_HEADER, CLIPBOARD_SNAPSHOT_HEADER_V2, EncryptedSnapshotStore,
    disable_encrypted_persistence, remove_encrypted_snapshot,
};
use z_shell_config::{ClipboardShutdownPolicy, MAX_HISTORY_ENTRIES_LIMIT, ShellPaths};
use z_shell_protocol::MediaRef;
use zeroize::Zeroizing;

/// Default maximum number of retained entries, including pinned and tagged entries.
pub const MAX_HISTORY_ENTRIES: usize = 100;
/// Maximum combined original payload bytes, including pinned and tagged entries.
pub const MAX_HISTORY_BYTES: usize = 256 * 1024 * 1024;
/// Maximum UTF-8 byte length of a custom entry title.
pub const MAX_TITLE_BYTES: usize = 160;
/// Maximum UTF-8 byte length of a captured `source_app_id`.
pub const MAX_SOURCE_APP_ID_BYTES: usize = 128;

const SNAPSHOT_V2_FORMAT_VERSION: u16 = 2;
const FLAG_PINNED: u8 = 1 << 0;
const FLAG_HAS_COPIED_AT: u8 = 1 << 1;

/// One history entry with original payload bytes and derived local metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// Stable monotonically allocated entry identifier.
    pub id: u64,
    /// Original MIME-labelled bytes.
    pub payload: Payload,
    /// Whether this entry is pinned to the top and protected from eviction.
    pub pinned: bool,
    /// Optional colored organization tag (also protected from automatic eviction).
    pub tag: Option<ClipboardTag>,
    /// Optional user-defined title.
    pub title: Option<String>,
    /// Unix epoch timestamp in milliseconds when captured/bumped, or `None` for migrated legacy entries.
    pub copied_at_ms: Option<i64>,
    /// Focused Wayland `app_id` observed when captured, when available.
    pub source_app_id: Option<String>,
    /// Locally derived semantic type and preview metadata.
    pub derived: DerivedMetadata,
}

impl Entry {
    /// Returns `true` when automatic retention or time-based expiry must preserve this entry.
    #[must_use]
    pub const fn is_protected(&self) -> bool {
        self.pinned || self.tag.is_some()
    }
}

/// Out-of-band image bytes resolved from a session-scoped media token.
#[derive(Clone, Debug)]
pub struct Blob {
    entry_id: u64,
    mime: String,
    bytes: Arc<[u8]>,
}

impl Blob {
    /// Returns the owning entry identifier.
    #[must_use]
    pub fn entry_id(&self) -> u64 {
        self.entry_id
    }

    /// Returns the encoded image MIME type for this blob.
    #[must_use]
    pub fn mime(&self) -> &str {
        &self.mime
    }

    /// Returns the encoded image bytes.
    #[must_use]
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Returns a shared zero-copy handle to the encoded image bytes.
    #[must_use]
    pub fn bytes_arc(&self) -> Arc<[u8]> {
        Arc::clone(&self.bytes)
    }
}

#[derive(Clone, Debug)]
struct EntryBlobs {
    thumb_token: String,
    preview_token: String,
}

/// History mutation failure without any plaintext fallback.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum HistoryError {
    /// All retention capacity is occupied by pinned or tagged entries.
    #[error("clipboard history capacity is occupied by pinned or tagged entries")]
    PinnedCapacity,
    /// The entry identifier space is exhausted.
    #[error("clipboard history identifier space is exhausted")]
    IdExhausted,
    /// A cryptographically secure blob token could not be generated.
    #[error("secure randomness is unavailable for clipboard media")]
    Randomness,
}

/// Failure updating the text content of an existing history entry.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum UpdateTextError {
    /// Target entry does not exist.
    #[error("clipboard entry {0} does not exist")]
    NotFound(u64),
    /// Only text entries can be edited in place.
    #[error("only text clipboard entries can be edited")]
    NotText,
    /// Replacement text failed payload validation.
    #[error("{0}")]
    InvalidPayload(#[from] PayloadError),
    /// Replacement would exceed the total byte budget while protected entries fill capacity.
    #[error("clipboard history byte budget is occupied by protected entries")]
    BudgetExceeded,
}

/// Current Unix epoch time in milliseconds.
#[must_use]
pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

/// In-memory clipboard state and optional encrypted persistence.
#[derive(Debug)]
pub struct History {
    entries: Vec<Entry>,
    next_id: u64,
    max_entries: usize,
    max_age_minutes: u32,
    persistence: PersistenceMode,
    store: Option<EncryptedSnapshotStore>,
    blobs: HashMap<String, Blob>,
    entry_blobs: HashMap<u64, EntryBlobs>,
}

impl Default for History {
    fn default() -> Self {
        Self::memory()
    }
}

impl History {
    /// Creates an isolated memory-only history without touching the filesystem.
    #[must_use]
    pub fn memory() -> Self {
        Self {
            entries: Vec::new(),
            next_id: 1,
            max_entries: MAX_HISTORY_ENTRIES,
            max_age_minutes: 0,
            persistence: PersistenceMode::MemoryOnly {
                reason: "encrypted persistence is not configured".to_owned(),
            },
            store: None,
            blobs: HashMap::new(),
            entry_blobs: HashMap::new(),
        }
    }

    /// Opens encrypted history under `$XDG_STATE_HOME/z-shell/clipboard/history.enc`.
    ///
    /// Any path, keyring, or authentication failure returns a usable memory-only history.
    pub async fn open() -> Self {
        match ShellPaths::from_env() {
            Ok(paths) => {
                Self::open_with_key_provider(
                    paths.clipboard_history_file(),
                    &SecretServiceKeyProvider,
                )
                .await
            }
            Err(error) => {
                let mut history = Self::memory();
                history.persistence = PersistenceMode::MemoryOnly {
                    reason: format!("clipboard state path is unavailable: {error}"),
                };
                history
            }
        }
    }

    /// Opens encrypted history with an explicit path and key provider.
    ///
    /// No directory is created until key acquisition succeeds. Authentication failures leave
    /// the original encrypted snapshot untouched and disable all subsequent disk writes.
    pub async fn open_with_key_provider(
        path: impl AsRef<Path>,
        provider: &dyn KeyProvider,
    ) -> Self {
        let mut history = Self::memory();
        match open_store(path.as_ref(), provider).await {
            Ok((store, snapshot)) => {
                history.attach_encrypted_store(
                    store,
                    snapshot
                        .as_ref()
                        .map(|(header, bytes)| (*header, bytes.as_slice())),
                );
            }
            Err(err) => {
                history.persistence = PersistenceMode::MemoryOnly {
                    reason: err.to_string(),
                };
            }
        }
        history
    }

    /// Returns entries in pinned-first, most-recent-first order.
    #[must_use]
    pub fn entries(&self) -> &[Entry] {
        &self.entries
    }

    /// Returns the number of pinned entries in the pinned prefix.
    #[must_use]
    pub fn pinned_count(&self) -> usize {
        self.entries.partition_point(|entry| entry.pinned)
    }

    /// Returns one entry by identifier.
    #[must_use]
    pub fn entry(&self, id: u64) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.id == id)
    }

    /// Returns the visible persistence state.
    #[must_use]
    pub fn persistence(&self) -> &PersistenceMode {
        &self.persistence
    }

    /// Returns the active maximum retained entry limit.
    #[must_use]
    pub const fn max_entries(&self) -> usize {
        self.max_entries
    }

    /// Returns the active time-based expiry window in minutes (`0` = disabled).
    #[must_use]
    pub const fn max_age_minutes(&self) -> u32 {
        self.max_age_minutes
    }

    /// Updates the maximum retained entry limit (`1..=500`), evicting excess unprotected entries.
    pub fn set_max_entries(&mut self, max_entries: usize) -> bool {
        let clamped = max_entries.clamp(1, MAX_HISTORY_ENTRIES_LIMIT);
        let changed_limit = self.max_entries != clamped;
        self.max_entries = clamped;
        let evicted = self.trim_to_limits();
        if evicted {
            self.persist();
        }
        changed_limit || evicted
    }

    /// Updates the maximum retention age in minutes (`0` disables expiry) and immediately sweeps
    /// expired unprotected entries when enabled.
    pub fn set_max_age_minutes(&mut self, max_age_minutes: u32) -> bool {
        let changed_limit = self.max_age_minutes != max_age_minutes;
        self.max_age_minutes = max_age_minutes;
        let expired = self.expire_older_than(now_unix_ms()) > 0;
        changed_limit || expired
    }

    /// Removes unprotected entries older than `max_age_minutes` relative to `now_ms`.
    ///
    /// Pinned entries, tagged entries, and migrated legacy entries without timestamps are never expired.
    pub fn expire_older_than(&mut self, now_ms: i64) -> usize {
        if self.max_age_minutes == 0 {
            return 0;
        }
        let ttl_ms = i64::from(self.max_age_minutes).saturating_mul(60_000);
        let cutoff = now_ms.saturating_sub(ttl_ms);
        let mut removed_ids = Vec::new();
        self.entries.retain(|entry| {
            let expired = !entry.is_protected()
                && entry
                    .copied_at_ms
                    .is_some_and(|copied_at| copied_at < cutoff);
            if expired {
                removed_ids.push(entry.id);
            }
            !expired
        });
        for id in &removed_ids {
            self.revoke_blob(*id);
        }
        if !removed_ids.is_empty() {
            self.persist();
        }
        removed_ids.len()
    }

    /// Applies the configured shutdown cleanup policy and flushes encrypted persistence if changed.
    pub fn apply_shutdown_policy(&mut self, policy: ClipboardShutdownPolicy) -> usize {
        self.apply_shutdown_policy_at(policy, None)
    }

    /// Applies the configured shutdown cleanup policy, also removing an unloaded snapshot file
    /// when `policy` is [`ClipboardShutdownPolicy::Clear`].
    pub fn apply_shutdown_policy_at(
        &mut self,
        policy: ClipboardShutdownPolicy,
        history_path: Option<&Path>,
    ) -> usize {
        match policy {
            ClipboardShutdownPolicy::KeepAll => 0,
            ClipboardShutdownPolicy::KeepPinnedAndTagged => {
                let mut removed_ids = Vec::new();
                self.entries.retain(|entry| {
                    if entry.is_protected() {
                        true
                    } else {
                        removed_ids.push(entry.id);
                        false
                    }
                });
                for id in &removed_ids {
                    self.revoke_blob(*id);
                }
                if !removed_ids.is_empty() {
                    self.persist();
                }
                removed_ids.len()
            }
            ClipboardShutdownPolicy::Clear => {
                let count = self.entries.len();
                self.entries.clear();
                self.entry_blobs.clear();
                self.blobs.clear();
                if self.store.is_some() {
                    self.persist();
                } else if let Some(path) = history_path {
                    let _ = remove_encrypted_snapshot(path);
                }
                count
            }
            _ => 0,
        }
    }

    pub(crate) fn is_encrypted_at(&self, path: &Path) -> bool {
        matches!(self.persistence, PersistenceMode::Encrypted)
            && self
                .store
                .as_ref()
                .is_some_and(|store| store.path() == path)
    }

    pub(crate) fn disable_persistence(&mut self, path: &Path) -> bool {
        let next = disable_encrypted_persistence(path);
        let changed = self.store.take().is_some() || self.persistence != next;
        self.persistence = next;
        changed
    }

    pub(crate) fn set_persistence_unavailable(&mut self, reason: String) -> bool {
        let next = PersistenceMode::MemoryOnly { reason };
        let changed = self.store.take().is_some() || self.persistence != next;
        self.persistence = next;
        changed
    }

    pub(crate) fn attach_encrypted_store(
        &mut self,
        store: EncryptedSnapshotStore,
        snapshot: Option<(&'static [u8; 8], &[u8])>,
    ) {
        let mut migrated_legacy = false;
        let decoded = match snapshot {
            Some((header, bytes)) => {
                migrated_legacy = header == CLIPBOARD_SNAPSHOT_HEADER;
                match decode_snapshot(header, bytes) {
                    Ok(parsed) => Some(parsed),
                    Err(reason) => {
                        self.store = None;
                        self.persistence = PersistenceMode::MemoryOnly { reason };
                        return;
                    }
                }
            }
            None => None,
        };

        if let Some((restored_entries, restored_next_id)) = decoded {
            if self.entries.is_empty() {
                self.entries = restored_entries;
                self.next_id = restored_next_id;
                self.persistence = PersistenceMode::Encrypted;
                self.store = Some(store);
                let trimmed = self.trim_to_limits();
                let expired = self.expire_older_than(now_unix_ms()) > 0;
                if let Err(error) = self.restore_blobs() {
                    *self = Self::memory();
                    self.persistence = PersistenceMode::MemoryOnly { reason: error };
                    return;
                }
                if trimmed || expired || migrated_legacy {
                    self.persist();
                }
                return;
            }

            // Live selections arrived before async key acquisition finished: dry-run the merged
            // entry list first so we never write a snapshot that exceeds hard decoding limits or
            // strips durable pin/tag/title metadata from matching entries.
            let mut merged = self.entries.clone();
            let mut next_id = self.next_id.max(restored_next_id);
            let mut added_images: Vec<(u64, Payload)> = Vec::new();

            for mut candidate in restored_entries {
                if let Some(pos) = merged
                    .iter()
                    .position(|existing| existing.payload.same_content(&candidate.payload))
                {
                    // Merge durable pin, tag, and title from the restored entry into the live entry.
                    let mut live = merged.remove(pos);
                    if candidate.pinned {
                        live.pinned = true;
                    }
                    if live.tag.is_none() {
                        live.tag = candidate.tag;
                    }
                    if live.title.is_none() {
                        live.title = candidate.title;
                    }
                    let insert_at = if live.pinned {
                        0
                    } else {
                        merged.partition_point(|entry| entry.pinned)
                    };
                    merged.insert(insert_at, live);
                    continue;
                }
                if merged.iter().any(|existing| existing.id == candidate.id) {
                    candidate.id = next_id;
                    next_id = next_id.saturating_add(1);
                }
                if candidate.payload.dimensions().is_some() {
                    added_images.push((candidate.id, candidate.payload.clone()));
                }
                if candidate.pinned {
                    let insert_at = merged.partition_point(|entry| entry.pinned);
                    merged.insert(insert_at, candidate);
                } else {
                    merged.push(candidate);
                }
            }

            // Pre-check merged protected entries against hard decoder limits before committing so
            // we never overwrite a valid disk snapshot with an unreadable one.
            let protected_count = merged.iter().filter(|e| e.is_protected()).count();
            let protected_bytes: usize = merged
                .iter()
                .filter(|e| e.is_protected())
                .map(|e| e.payload.bytes.len())
                .sum();
            if protected_count > MAX_HISTORY_ENTRIES_LIMIT || protected_bytes > MAX_HISTORY_BYTES {
                self.store = None;
                self.persistence = PersistenceMode::MemoryOnly {
                    reason: "merged protected clipboard entries exceed hard storage limits"
                        .to_owned(),
                };
                return;
            }

            for (id, payload) in added_images {
                if let Ok(entry_blobs) = self.create_image_blobs(id, &payload) {
                    self.entry_blobs.insert(id, entry_blobs);
                } else {
                    merged.retain(|entry| entry.id != id);
                }
            }
            self.entries = merged;
            self.next_id = next_id;
            self.trim_to_limits();
            self.expire_older_than(now_unix_ms());
            if self.entries.len() > MAX_HISTORY_ENTRIES_LIMIT {
                self.store = None;
                self.persistence = PersistenceMode::MemoryOnly {
                    reason: "merged clipboard entries exceed hard entry limit".to_owned(),
                };
                return;
            }
        }

        self.persistence = PersistenceMode::Encrypted;
        self.store = Some(store);
        if !self.entries.is_empty() {
            self.persist();
        }
    }

    /// Captures or deduplicates a validated payload with the current timestamp and returns its ID.
    ///
    /// # Errors
    ///
    /// Returns [`HistoryError::PinnedCapacity`] when admission would evict a pinned or tagged entry,
    /// or a secure-randomness/identifier error without changing history.
    pub fn capture(&mut self, payload: Payload) -> Result<u64, HistoryError> {
        self.capture_with_meta(payload, None, Some(now_unix_ms()))
    }

    /// Captures or deduplicates a validated payload with explicit source `app_id` and timestamp.
    ///
    /// # Errors
    ///
    /// Returns [`HistoryError`] if protected entries exhaust capacity or randomness fails.
    pub fn capture_with_meta(
        &mut self,
        payload: Payload,
        source_app_id: Option<String>,
        copied_at_ms: Option<i64>,
    ) -> Result<u64, HistoryError> {
        let source_app_id = sanitize_source_app_id(source_app_id);

        if let Some(position) = self
            .entries
            .iter()
            .position(|entry| entry.payload.same_content(&payload))
        {
            let id = self.entries[position].id;
            let pinned = self.entries[position].pinned;
            let target = if pinned {
                0
            } else {
                self.entries.partition_point(|entry| entry.pinned)
            };
            let mut entry = self.entries.remove(position);
            if copied_at_ms.is_some() {
                entry.copied_at_ms = copied_at_ms;
            }
            if source_app_id.is_some() {
                entry.source_app_id = source_app_id;
            }
            self.entries.insert(target, entry);
            self.persist();
            return Ok(id);
        }

        let protected_count = self.entries.iter().filter(|e| e.is_protected()).count();
        let protected_bytes: usize = self
            .entries
            .iter()
            .filter(|e| e.is_protected())
            .map(|e| e.payload.bytes.len())
            .sum();
        if protected_count >= self.max_entries
            || protected_bytes.saturating_add(payload.bytes.len()) > MAX_HISTORY_BYTES
        {
            return Err(HistoryError::PinnedCapacity);
        }
        let id = self.next_id;
        let next_id = id.checked_add(1).ok_or(HistoryError::IdExhausted)?;
        let image_blobs = if payload.dimensions().is_some() {
            Some(self.create_image_blobs(id, &payload)?)
        } else {
            None
        };

        let mut total_bytes: usize = self
            .entries
            .iter()
            .map(|entry| entry.payload.bytes.len())
            .sum();
        while self.entries.len() >= self.max_entries
            || total_bytes.saturating_add(payload.bytes.len()) > MAX_HISTORY_BYTES
        {
            let Some(evict_idx) = self.entries.iter().rposition(|entry| !entry.is_protected())
            else {
                if let Some(created) = image_blobs {
                    self.blobs.remove(&created.thumb_token);
                    self.blobs.remove(&created.preview_token);
                }
                return Err(HistoryError::PinnedCapacity);
            };
            let removed = self.entries.remove(evict_idx);
            total_bytes = total_bytes.saturating_sub(removed.payload.bytes.len());
            self.revoke_blob(removed.id);
        }

        let pinned_count = self.entries.partition_point(|entry| entry.pinned);
        let derived = classify_payload(&payload);
        self.entries.insert(
            pinned_count,
            Entry {
                id,
                payload,
                pinned: false,
                tag: None,
                title: None,
                copied_at_ms,
                source_app_id,
                derived,
            },
        );
        self.next_id = next_id;
        if let Some(entry_blobs) = image_blobs {
            self.entry_blobs.insert(id, entry_blobs);
        }
        self.persist();
        Ok(id)
    }

    /// Pins an entry and moves it to the front of the pinned prefix.
    #[must_use]
    pub fn pin(&mut self, id: u64) -> bool {
        self.set_pinned(id, true)
    }

    /// Unpins an entry and moves it to the front of recent unpinned history.
    #[must_use]
    pub fn unpin(&mut self, id: u64) -> bool {
        self.set_pinned(id, false)
    }

    /// Sets or clears an entry's custom title.
    ///
    /// # Errors
    ///
    /// Returns an error string when the trimmed title exceeds [`MAX_TITLE_BYTES`].
    pub fn set_title(&mut self, id: u64, title: Option<String>) -> Result<bool, String> {
        let normalized = match title {
            Some(raw) => {
                let cleaned = raw
                    .trim()
                    .chars()
                    .filter(|c| !c.is_control())
                    .collect::<String>();
                if cleaned.is_empty() {
                    None
                } else if cleaned.len() > MAX_TITLE_BYTES {
                    return Err(format!("clipboard title exceeds {MAX_TITLE_BYTES} bytes"));
                } else {
                    Some(cleaned)
                }
            }
            None => None,
        };
        let Some(entry) = self.entries.iter_mut().find(|entry| entry.id == id) else {
            return Ok(false);
        };
        if entry.title != normalized {
            entry.title = normalized;
            self.persist();
        }
        Ok(true)
    }

    /// Sets or clears an entry's color tag.
    #[must_use]
    pub fn set_tag(&mut self, id: u64, tag: Option<ClipboardTag>) -> bool {
        let Some(entry) = self.entries.iter_mut().find(|entry| entry.id == id) else {
            return false;
        };
        if entry.tag != tag {
            entry.tag = tag;
            self.persist();
        }
        true
    }

    /// Edits the text content of an existing text entry, re-classifying metadata and merging
    /// cleanly if the updated content duplicates another entry.
    ///
    /// Returns the surviving entry ID (`id` or the existing duplicate's ID).
    ///
    /// # Errors
    ///
    /// Returns [`UpdateTextError`] if the entry does not exist, is not text, or fails validation.
    pub fn update_text(&mut self, id: u64, text: String) -> Result<u64, UpdateTextError> {
        let Some(position) = self.entries.iter().position(|entry| entry.id == id) else {
            return Err(UpdateTextError::NotFound(id));
        };
        if self.entries[position].payload.kind() != PayloadKind::Text {
            return Err(UpdateTextError::NotText);
        }
        let replacement = Payload::new("text/plain;charset=utf-8", text.into_bytes())?;

        // Check if editing produces a duplicate of another existing entry.
        if let Some(dup_pos) = self
            .entries
            .iter()
            .position(|entry| entry.id != id && entry.payload.same_content(&replacement))
        {
            let dup_id = self.entries[dup_pos].id;
            let removed_pinned = self.entries[position].pinned;
            let removed_tag = self.entries[position].tag;
            let removed_title = self.entries[position].title.clone();
            self.entries.remove(position);
            if let Some(surviving_pos) = self.entries.iter().position(|entry| entry.id == dup_id) {
                let mut surviving = self.entries.remove(surviving_pos);
                surviving.copied_at_ms = Some(now_unix_ms());
                if removed_pinned {
                    surviving.pinned = true;
                }
                if surviving.tag.is_none() {
                    surviving.tag = removed_tag;
                }
                if surviving.title.is_none() {
                    surviving.title = removed_title;
                }
                let target = if surviving.pinned {
                    0
                } else {
                    self.entries.partition_point(|entry| entry.pinned)
                };
                self.entries.insert(target, surviving);
            }
            self.persist();
            return Ok(dup_id);
        }

        let old_len = self.entries[position].payload.bytes.len();
        let new_len = replacement.bytes.len();
        // Plan eviction victims excluding the edited entry itself BEFORE mutating anything so
        // growing an unprotected entry never evicts itself and returns a vanished ID.
        let mut projected_total: usize = self
            .entries
            .iter()
            .map(|e| e.payload.bytes.len())
            .sum::<usize>()
            .saturating_sub(old_len)
            .saturating_add(new_len);
        let mut victim_ids = Vec::new();
        if projected_total > MAX_HISTORY_BYTES {
            for entry in self.entries.iter().rev() {
                if projected_total <= MAX_HISTORY_BYTES {
                    break;
                }
                if entry.id == id || entry.is_protected() {
                    continue;
                }
                projected_total = projected_total.saturating_sub(entry.payload.bytes.len());
                victim_ids.push(entry.id);
            }
            if projected_total > MAX_HISTORY_BYTES {
                return Err(UpdateTextError::BudgetExceeded);
            }
        }

        for victim_id in &victim_ids {
            if let Some(idx) = self.entries.iter().position(|e| e.id == *victim_id) {
                self.entries.remove(idx);
                self.revoke_blob(*victim_id);
            }
        }
        let target_pos = self
            .entries
            .iter()
            .position(|entry| entry.id == id)
            .expect("edited entry was excluded from eviction victims");
        let derived = classify_payload(&replacement);
        self.entries[target_pos].payload = replacement;
        self.entries[target_pos].derived = derived;
        self.entries[target_pos].copied_at_ms = Some(now_unix_ms());
        self.persist();
        Ok(id)
    }

    /// Forgets an entry and immediately revokes all of its image blob tokens.
    #[must_use]
    pub fn forget(&mut self, id: u64) -> bool {
        let Some(position) = self.entries.iter().position(|entry| entry.id == id) else {
            return false;
        };
        self.entries.remove(position);
        self.revoke_blob(id);
        self.persist();
        true
    }

    /// Clears all unpinned entries while retaining pinned entries, returning the removed count.
    pub fn clear_unpinned(&mut self) -> usize {
        let pinned_count = self.entries.partition_point(|entry| entry.pinned);
        let removed_count = self.entries.len().saturating_sub(pinned_count);
        if removed_count == 0 {
            return 0;
        }
        let drained: Vec<Entry> = self.entries.drain(pinned_count..).collect();
        for entry in drained {
            self.revoke_blob(entry.id);
        }
        self.persist();
        removed_count
    }

    /// Clears all entries, including pinned and tagged entries, and revokes every blob token.
    pub fn clear(&mut self) {
        if self.entries.is_empty() && self.entry_blobs.is_empty() && self.blobs.is_empty() {
            return;
        }
        self.entries.clear();
        self.entry_blobs.clear();
        self.blobs.clear();
        self.persist();
    }

    /// Returns an out-of-band preview media token for an image entry.
    #[must_use]
    pub fn media_ref(&self, id: u64) -> Option<MediaRef> {
        let entry_blobs = self.entry_blobs.get(&id)?;
        let blob = self.blobs.get(&entry_blobs.preview_token)?;
        Some(MediaRef::BlobHandle {
            token: entry_blobs.preview_token.clone(),
            mime: blob.mime.clone(),
            byte_len: blob.bytes.len() as u64,
        })
    }

    /// Returns an out-of-band compact thumbnail media token (`<= 96x96`) for an image entry.
    #[must_use]
    pub fn thumb_media_ref(&self, id: u64) -> Option<MediaRef> {
        let entry_blobs = self.entry_blobs.get(&id)?;
        let blob = self.blobs.get(&entry_blobs.thumb_token)?;
        Some(MediaRef::BlobHandle {
            token: entry_blobs.thumb_token.clone(),
            mime: blob.mime.clone(),
            byte_len: blob.bytes.len() as u64,
        })
    }

    /// Resolves a live media token (thumbnail or preview) without writing image bytes to disk.
    #[must_use]
    pub fn fetch_blob(&self, token: &str) -> Option<&Blob> {
        self.blobs.get(token)
    }

    fn trim_to_limits(&mut self) -> bool {
        let mut total_bytes: usize = self
            .entries
            .iter()
            .map(|entry| entry.payload.bytes.len())
            .sum();
        let mut evicted = false;
        while self.entries.len() > self.max_entries || total_bytes > MAX_HISTORY_BYTES {
            let Some(evict_idx) = self.entries.iter().rposition(|entry| !entry.is_protected())
            else {
                break;
            };
            let removed = self.entries.remove(evict_idx);
            total_bytes = total_bytes.saturating_sub(removed.payload.bytes.len());
            self.revoke_blob(removed.id);
            evicted = true;
        }
        evicted
    }

    fn set_pinned(&mut self, id: u64, pinned: bool) -> bool {
        let Some(position) = self.entries.iter().position(|entry| entry.id == id) else {
            return false;
        };
        let mut entry = self.entries.remove(position);
        entry.pinned = pinned;
        let target = if pinned {
            0
        } else {
            self.entries.partition_point(|entry| entry.pinned)
        };
        self.entries.insert(target, entry);
        self.persist();
        true
    }

    fn persist(&mut self) {
        let Some(store) = &self.store else {
            return;
        };
        let snapshot = encode_snapshot_v2(&self.entries, self.next_id);
        if snapshot.len() > MAX_HISTORY_BYTES + MAX_SNAPSHOT_METADATA_BYTES {
            tracing::warn!(
                bytes = snapshot.len(),
                "clipboard history snapshot exceeds metadata budget; switching to memory-only"
            );
            self.persistence = PersistenceMode::MemoryOnly {
                reason: "clipboard history snapshot exceeded storage budget".to_owned(),
            };
            self.store = None;
            return;
        }
        if let Err(err) = store.save(&snapshot) {
            tracing::warn!(%err, "clipboard history is memory-only after persistence failure");
            self.persistence = PersistenceMode::MemoryOnly {
                reason: err.to_string(),
            };
            self.store = None;
        }
    }

    fn restore_blobs(&mut self) -> Result<(), String> {
        let images = self
            .entries
            .iter()
            .filter(|entry| entry.payload.dimensions().is_some())
            .map(|entry| (entry.id, entry.payload.clone()))
            .collect::<Vec<_>>();
        for (id, payload) in images {
            let entry_blobs = self
                .create_image_blobs(id, &payload)
                .map_err(|error| error.to_string())?;
            self.entry_blobs.insert(id, entry_blobs);
        }
        Ok(())
    }

    fn create_image_blobs(
        &mut self,
        entry_id: u64,
        payload: &Payload,
    ) -> Result<EntryBlobs, HistoryError> {
        let (thumb_mime, thumb_bytes, preview_mime, preview_bytes) =
            if let Some(derivatives) = build_image_derivatives(payload) {
                (
                    derivatives.thumb.mime,
                    derivatives.thumb.bytes,
                    derivatives.preview.mime,
                    derivatives.preview.bytes,
                )
            } else {
                (
                    payload.mime.clone(),
                    Arc::clone(&payload.bytes),
                    payload.mime.clone(),
                    Arc::clone(&payload.bytes),
                )
            };

        let thumb_token = self.insert_blob(entry_id, thumb_mime, thumb_bytes)?;
        let preview_token = match self.insert_blob(entry_id, preview_mime, preview_bytes) {
            Ok(token) => token,
            Err(err) => {
                self.blobs.remove(&thumb_token);
                return Err(err);
            }
        };
        Ok(EntryBlobs {
            thumb_token,
            preview_token,
        })
    }

    fn insert_blob(
        &mut self,
        entry_id: u64,
        mime: String,
        bytes: Arc<[u8]>,
    ) -> Result<String, HistoryError> {
        loop {
            let mut random = [0_u8; 32];
            fill(&mut random).map_err(|_| HistoryError::Randomness)?;
            let digest = Sha256::digest(random);
            let token = format!("{digest:x}");
            if self.blobs.contains_key(&token) {
                continue;
            }
            self.blobs.insert(
                token.clone(),
                Blob {
                    entry_id,
                    mime,
                    bytes,
                },
            );
            return Ok(token);
        }
    }

    fn revoke_blob(&mut self, id: u64) {
        if let Some(entry_blobs) = self.entry_blobs.remove(&id) {
            self.blobs.remove(&entry_blobs.thumb_token);
            self.blobs.remove(&entry_blobs.preview_token);
        }
    }
}

fn sanitize_source_app_id(raw: Option<String>) -> Option<String> {
    let raw = raw?;
    let trimmed = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() <= MAX_SOURCE_APP_ID_BYTES {
        Some(trimmed)
    } else {
        let end = crate::classify::floor_char_boundary(&trimmed, MAX_SOURCE_APP_ID_BYTES);
        Some(trimmed[..end].to_owned())
    }
}

fn encode_snapshot_v2(entries: &[Entry], next_id: u64) -> Zeroizing<Vec<u8>> {
    let payload_bytes = entries
        .iter()
        .map(|entry| {
            let title_len = entry.title.as_ref().map_or(0, String::len);
            let app_len = entry.source_app_id.as_ref().map_or(0, String::len);
            entry.payload.bytes.len() + entry.payload.mime.len() + title_len + app_len + 30
        })
        .sum::<usize>();
    let mut bytes = Zeroizing::new(Vec::with_capacity(14 + payload_bytes));
    bytes.extend_from_slice(&SNAPSHOT_V2_FORMAT_VERSION.to_le_bytes());
    bytes.extend_from_slice(&next_id.to_le_bytes());
    bytes.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for entry in entries {
        let mut flags = 0_u8;
        if entry.pinned {
            flags |= FLAG_PINNED;
        }
        if entry.copied_at_ms.is_some() {
            flags |= FLAG_HAS_COPIED_AT;
        }
        let tag_wire = entry.tag.map_or(0, ClipboardTag::to_wire);
        let copied_at = entry.copied_at_ms.unwrap_or(0);
        let title_bytes = entry.title.as_deref().unwrap_or("").as_bytes();
        let app_bytes = entry.source_app_id.as_deref().unwrap_or("").as_bytes();
        let title_len = u16::try_from(title_bytes.len().min(MAX_TITLE_BYTES)).unwrap_or(0);
        let app_len = u16::try_from(app_bytes.len().min(MAX_SOURCE_APP_ID_BYTES)).unwrap_or(0);

        bytes.extend_from_slice(&entry.id.to_le_bytes());
        bytes.push(flags);
        bytes.push(tag_wire);
        bytes.extend_from_slice(&copied_at.to_le_bytes());
        bytes.extend_from_slice(&title_len.to_le_bytes());
        bytes.extend_from_slice(&app_len.to_le_bytes());
        bytes.extend_from_slice(&(entry.payload.mime.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&(entry.payload.bytes.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&title_bytes[..usize::from(title_len)]);
        bytes.extend_from_slice(&app_bytes[..usize::from(app_len)]);
        bytes.extend_from_slice(entry.payload.mime.as_bytes());
        bytes.extend_from_slice(&entry.payload.bytes);
    }
    bytes
}

fn decode_snapshot(header: &[u8; 8], bytes: &[u8]) -> Result<(Vec<Entry>, u64), String> {
    if header == CLIPBOARD_SNAPSHOT_HEADER_V2 {
        decode_snapshot_v2(bytes)
    } else if header == CLIPBOARD_SNAPSHOT_HEADER {
        decode_snapshot_v1(bytes)
    } else {
        Err("unrecognized clipboard snapshot header".to_owned())
    }
}

fn decode_snapshot_v2(bytes: &[u8]) -> Result<(Vec<Entry>, u64), String> {
    let mut reader = SnapshotReader { bytes, offset: 0 };
    let version = reader.u16()?;
    if version != SNAPSHOT_V2_FORMAT_VERSION {
        return Err(format!("unsupported clipboard snapshot version {version}"));
    }
    let next_id = reader.u64()?;
    let count = reader.u32()? as usize;
    if next_id == 0 || count > MAX_HISTORY_ENTRIES_LIMIT {
        return Err("invalid clipboard history limits".to_owned());
    }
    let mut entries = Vec::with_capacity(count);
    let mut total_bytes = 0_usize;
    let mut unpinned_seen = false;
    for _ in 0..count {
        let id = reader.u64()?;
        let flags = reader.byte()?;
        if flags & !(FLAG_PINNED | FLAG_HAS_COPIED_AT) != 0 {
            return Err("invalid clipboard entry flags".to_owned());
        }
        let pinned = flags & FLAG_PINNED != 0;
        let has_copied_at = flags & FLAG_HAS_COPIED_AT != 0;
        let tag = ClipboardTag::from_wire(reader.byte()?)?;
        let raw_copied_at = reader.i64()?;
        let copied_at_ms = has_copied_at.then_some(raw_copied_at);
        let title_len = usize::from(reader.u16()?);
        let app_len = usize::from(reader.u16()?);
        let mime_length = reader.u32()? as usize;
        let byte_length = reader.u32()? as usize;
        if title_len > MAX_TITLE_BYTES
            || app_len > MAX_SOURCE_APP_ID_BYTES
            || mime_length > 64
            || byte_length == 0
            || byte_length > MAX_IMAGE_BYTES
            || id == 0
            || id >= next_id
            || (pinned && unpinned_seen)
            || entries.iter().any(|entry: &Entry| entry.id == id)
        {
            return Err("invalid clipboard history record".to_owned());
        }
        total_bytes = total_bytes
            .checked_add(byte_length)
            .ok_or_else(|| "clipboard history byte total overflow".to_owned())?;
        if total_bytes > MAX_HISTORY_BYTES {
            return Err("clipboard history exceeds its byte budget".to_owned());
        }
        unpinned_seen |= !pinned;

        let title = if title_len == 0 {
            None
        } else {
            Some(
                std::str::from_utf8(reader.take(title_len)?)
                    .map_err(|_| "invalid clipboard title encoding".to_owned())?
                    .to_owned(),
            )
        };
        let source_app_id = if app_len == 0 {
            None
        } else {
            Some(
                std::str::from_utf8(reader.take(app_len)?)
                    .map_err(|_| "invalid clipboard source app encoding".to_owned())?
                    .to_owned(),
            )
        };
        let mime = std::str::from_utf8(reader.take(mime_length)?)
            .map_err(|_| "invalid clipboard MIME encoding".to_owned())?
            .to_owned();
        let maximum = if mime.starts_with("image/") {
            MAX_IMAGE_BYTES
        } else {
            MAX_TEXT_BYTES
        };
        if byte_length > maximum {
            return Err("clipboard payload exceeds its MIME limit".to_owned());
        }
        let payload = Payload::new(mime, reader.take(byte_length)?.to_vec())
            .map_err(|error| format!("invalid persisted clipboard payload: {error}"))?;
        if entries
            .iter()
            .any(|entry| entry.payload.same_content(&payload))
        {
            return Err("duplicate persisted clipboard payload".to_owned());
        }
        let derived = classify_payload(&payload);
        entries.push(Entry {
            id,
            payload,
            pinned,
            tag,
            title,
            copied_at_ms,
            source_app_id,
            derived,
        });
    }
    if reader.offset != reader.bytes.len() {
        return Err("trailing clipboard history data".to_owned());
    }
    Ok((entries, next_id))
}

fn decode_snapshot_v1(bytes: &[u8]) -> Result<(Vec<Entry>, u64), String> {
    let mut reader = SnapshotReader { bytes, offset: 0 };
    let next_id = reader.u64()?;
    let count = reader.u32()? as usize;
    if next_id == 0 || count > MAX_HISTORY_ENTRIES_LIMIT {
        return Err("invalid clipboard history limits".to_owned());
    }
    let mut entries = Vec::with_capacity(count);
    let mut total_bytes = 0_usize;
    let mut unpinned_seen = false;
    for _ in 0..count {
        let id = reader.u64()?;
        let pinned = match reader.byte()? {
            0 => false,
            1 => true,
            _ => return Err("invalid clipboard pin flag".to_owned()),
        };
        let mime_length = reader.u32()? as usize;
        let byte_length = reader.u32()? as usize;
        if mime_length > 64
            || byte_length == 0
            || byte_length > MAX_IMAGE_BYTES
            || id == 0
            || id >= next_id
            || (pinned && unpinned_seen)
            || entries.iter().any(|entry: &Entry| entry.id == id)
        {
            return Err("invalid clipboard history record".to_owned());
        }
        total_bytes = total_bytes
            .checked_add(byte_length)
            .ok_or_else(|| "clipboard history byte total overflow".to_owned())?;
        if total_bytes > MAX_HISTORY_BYTES {
            return Err("clipboard history exceeds its byte budget".to_owned());
        }
        unpinned_seen |= !pinned;
        let mime = std::str::from_utf8(reader.take(mime_length)?)
            .map_err(|_| "invalid clipboard MIME encoding".to_owned())?
            .to_owned();
        let maximum = if mime.starts_with("image/") {
            MAX_IMAGE_BYTES
        } else {
            MAX_TEXT_BYTES
        };
        if byte_length > maximum {
            return Err("clipboard payload exceeds its MIME limit".to_owned());
        }
        let payload = Payload::new(mime, reader.take(byte_length)?.to_vec())
            .map_err(|error| format!("invalid persisted clipboard payload: {error}"))?;
        if entries
            .iter()
            .any(|entry| entry.payload.same_content(&payload))
        {
            return Err("duplicate persisted clipboard payload".to_owned());
        }
        let derived = classify_payload(&payload);
        entries.push(Entry {
            id,
            payload,
            pinned,
            tag: None,
            title: None,
            copied_at_ms: None,
            source_app_id: None,
            derived,
        });
    }
    if reader.offset != reader.bytes.len() {
        return Err("trailing clipboard history data".to_owned());
    }
    Ok((entries, next_id))
}

struct SnapshotReader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl SnapshotReader<'_> {
    fn take(&mut self, length: usize) -> Result<&[u8], String> {
        let end = self
            .offset
            .checked_add(length)
            .ok_or_else(|| "clipboard history offset overflow".to_owned())?;
        if end > self.bytes.len() {
            return Err("truncated clipboard history".to_owned());
        }
        let value = &self.bytes[self.offset..end];
        self.offset = end;
        Ok(value)
    }

    fn byte(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(
            self.take(2)?.try_into().expect("two bytes"),
        ))
    }

    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(
            self.take(4)?.try_into().expect("four bytes"),
        ))
    }

    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(
            self.take(8)?.try_into().expect("eight bytes"),
        ))
    }

    fn i64(&mut self) -> Result<i64, String> {
        Ok(i64::from_le_bytes(
            self.take(8)?.try_into().expect("eight bytes"),
        ))
    }
}
