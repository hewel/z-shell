//! Privacy gate coordinating incognito mode, excluded applications, and grace windows.

use crate::classify::format_paths_plain_text;
use crate::{Payload, PayloadKind};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Grace period after leaving an excluded window to absorb Wayland focus/selection races.
pub const EXCLUDED_APP_GRACE: Duration = Duration::from_millis(300);

/// Privacy check snapshot captured when a Wayland selection offer begins.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SelectionStart {
    /// Monotonic privacy generation at offer start; stale transfers fail completion.
    pub privacy_generation: u64,
    /// Focused `app_id` at offer start, when known.
    pub source_app_id: Option<String>,
    /// True if capture is currently blocked by incognito, excluded app, grace window, or pending focus baseline.
    pub blocked: bool,
}

/// Final admission verdict once selection bytes are validated.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectionDecision {
    /// Selection may enter history and populate orphan backup ownership.
    Allow,
    /// Selection is blocked by privacy policy; must NOT enter history or orphan backup.
    SuppressPrivate,
    /// Selection is a file-manager exit `text/plain` fallback matching a recent `Files` copy.
    SuppressFileFallback,
}

#[derive(Debug, Default)]
struct Inner {
    incognito: bool,
    excluded_apps: Vec<String>,
    focus_tracking_enabled: bool,
    focus_baseline_ready: bool,
    focused_app_id: Option<String>,
    excluded_grace_until: Option<Instant>,
    generation: u64,
    suppressed_fingerprint: Option<[u8; 32]>,
    last_files_fallback_fingerprint: Option<[u8; 32]>,
}

impl Inner {
    fn is_app_excluded(&self, app_id: Option<&str>) -> bool {
        let Some(app_id) = app_id else {
            return false;
        };
        let lower = app_id.trim().to_ascii_lowercase();
        if lower.is_empty() {
            return false;
        }
        self.excluded_apps.iter().any(|entry| entry == &lower)
    }

    fn is_blocked_at(&self, now: Instant) -> bool {
        if self.incognito {
            return true;
        }
        // When a focus producer is attached and exclusions are configured, block until the initial
        // committed focus baseline arrives so an already-focused password manager cannot slip past.
        if self.focus_tracking_enabled
            && !self.focus_baseline_ready
            && !self.excluded_apps.is_empty()
        {
            return true;
        }
        if self.is_app_excluded(self.focused_app_id.as_deref()) {
            return true;
        }
        self.excluded_grace_until
            .is_some_and(|deadline| now < deadline)
    }
}

/// Shared privacy coordinator queried by both the Wayland transport thread and clipboard service.
#[derive(Debug, Default)]
pub struct PrivacyGate {
    inner: Mutex<Inner>,
}

impl PrivacyGate {
    /// Creates a privacy gate initialized with an excluded `app_id` list.
    #[must_use]
    pub fn new(excluded_apps: &[String]) -> Self {
        let gate = Self::default();
        gate.set_excluded_apps(excluded_apps);
        gate
    }

    /// Marks that a compositor focus producer is attached; exclusion-dependent capture waits until
    /// the initial committed focus baseline arrives.
    pub fn enable_focus_tracking(&self) {
        let mut inner = self.inner.lock().expect("privacy gate lock poisoned");
        inner.focus_tracking_enabled = true;
    }

    /// Returns whether incognito (capture pause) mode is active.
    #[must_use]
    pub fn is_incognito(&self) -> bool {
        self.inner
            .lock()
            .expect("privacy gate lock poisoned")
            .incognito
    }

    /// Sets incognito mode and bumps the privacy generation when changed.
    pub fn set_incognito(&self, enabled: bool) -> bool {
        let mut inner = self.inner.lock().expect("privacy gate lock poisoned");
        if inner.incognito == enabled {
            return false;
        }
        inner.incognito = enabled;
        inner.generation = inner.generation.wrapping_add(1);
        true
    }

    /// Updates the case-insensitive excluded `app_id` list and bumps generation if changed.
    pub fn set_excluded_apps(&self, apps: &[String]) {
        let normalized: Vec<String> = apps
            .iter()
            .map(|entry| entry.trim().to_ascii_lowercase())
            .filter(|entry| !entry.is_empty())
            .collect();
        let mut inner = self.inner.lock().expect("privacy gate lock poisoned");
        if inner.excluded_apps == normalized {
            return;
        }
        let was_excluded = inner.is_app_excluded(inner.focused_app_id.as_deref());
        inner.excluded_apps = normalized;
        let now_excluded = inner.is_app_excluded(inner.focused_app_id.as_deref());
        if was_excluded && !now_excluded {
            inner.excluded_grace_until = Some(Instant::now() + EXCLUDED_APP_GRACE);
        }
        inner.generation = inner.generation.wrapping_add(1);
    }

    /// Records a committed compositor focus snapshot synchronously at the focus producer.
    pub fn on_focus_snapshot(&self, app_id: Option<String>, baseline_ready: bool) {
        self.on_focus_snapshot_at(app_id, baseline_ready, Instant::now());
    }

    /// Records a committed compositor focus transition (assuming baseline ready).
    pub fn on_focus_change(&self, app_id: Option<String>) {
        self.on_focus_snapshot_at(app_id, true, Instant::now());
    }

    /// Records a committed focus transition with an explicit monotonic timestamp (for deterministic tests).
    pub fn on_focus_change_at(&self, app_id: Option<String>, now: Instant) {
        self.on_focus_snapshot_at(app_id, true, now);
    }

    /// Records a committed focus snapshot with explicit baseline flag and monotonic timestamp.
    pub fn on_focus_snapshot_at(&self, app_id: Option<String>, baseline_ready: bool, now: Instant) {
        let mut inner = self.inner.lock().expect("privacy gate lock poisoned");
        let baseline_changed = inner.focus_baseline_ready != baseline_ready;
        let app_changed = inner.focused_app_id != app_id;
        if !baseline_changed && !app_changed {
            return;
        }
        let was_excluded = inner.is_app_excluded(inner.focused_app_id.as_deref());
        let now_excluded = inner.is_app_excluded(app_id.as_deref());
        inner.focus_baseline_ready = baseline_ready;
        inner.focused_app_id = app_id;
        if baseline_changed || was_excluded || now_excluded {
            inner.generation = inner.generation.wrapping_add(1);
        }
        if was_excluded && !now_excluded {
            inner.excluded_grace_until = Some(now + EXCLUDED_APP_GRACE);
        } else if now_excluded {
            inner.excluded_grace_until = None;
        }
    }

    /// Captures the current privacy generation and focus state when an offer is selected.
    #[must_use]
    pub fn begin_selection(&self) -> SelectionStart {
        self.begin_selection_at(Instant::now())
    }

    /// Captures selection start metadata at an explicit timestamp.
    #[must_use]
    pub fn begin_selection_at(&self, now: Instant) -> SelectionStart {
        let inner = self.inner.lock().expect("privacy gate lock poisoned");
        SelectionStart {
            privacy_generation: inner.generation,
            source_app_id: inner.focused_app_id.clone(),
            blocked: inner.is_blocked_at(now),
        }
    }

    /// Records a streaming SHA-256 fingerprint for a paused/excluded offer so re-offering the exact
    /// same content immediately after resuming does not ingest it into history.
    pub fn record_suppressed_fingerprint(&self, fingerprint: [u8; 32]) {
        let mut inner = self.inner.lock().expect("privacy gate lock poisoned");
        inner.suppressed_fingerprint = Some(fingerprint);
    }

    /// Evaluates a completed selection payload against privacy generation, suppression fingerprint,
    /// and file-manager plain-text fallback deduplication.
    #[must_use]
    pub fn evaluate_completion(
        &self,
        start_generation: u64,
        payload: &Payload,
    ) -> SelectionDecision {
        self.evaluate_completion_at(start_generation, payload, Instant::now())
    }

    /// Evaluates a completed selection at an explicit timestamp.
    #[must_use]
    pub fn evaluate_completion_at(
        &self,
        start_generation: u64,
        payload: &Payload,
        now: Instant,
    ) -> SelectionDecision {
        let fp = payload_fingerprint(payload);
        let mut inner = self.inner.lock().expect("privacy gate lock poisoned");

        // Reject stale completions whose privacy state changed mid-transfer, or active blocks.
        if start_generation != inner.generation || inner.is_blocked_at(now) {
            inner.suppressed_fingerprint = Some(fp);
            return SelectionDecision::SuppressPrivate;
        }

        // Prevent re-ingesting the same selection after leaving incognito/excluded state.
        if inner.suppressed_fingerprint == Some(fp) {
            return SelectionDecision::SuppressPrivate;
        }

        // Suppress plain-text fallback emitted when a file manager closes after copying files.
        // Consume the fallback fingerprint once matched so a later intentional copy of the same
        // plain-text paths is admitted normally.
        if payload.kind() == PayloadKind::Text
            && let Some(expected_fp) = inner.last_files_fallback_fingerprint
        {
            let text_fp = text_paths_fingerprint(&payload.decode_text());
            if text_fp == expected_fp {
                inner.last_files_fallback_fingerprint = None;
                return SelectionDecision::SuppressFileFallback;
            }
        }

        inner.suppressed_fingerprint = None;
        inner.last_files_fallback_fingerprint = files_fallback_fingerprint(payload);
        SelectionDecision::Allow
    }

    /// Clears suppression state ONLY after an explicit history copy is acknowledged by Wayland.
    pub fn note_explicit_copy(&self, payload: &Payload) {
        let mut inner = self.inner.lock().expect("privacy gate lock poisoned");
        inner.suppressed_fingerprint = None;
        inner.last_files_fallback_fingerprint = files_fallback_fingerprint(payload);
    }
}

/// Computes the canonical streaming fingerprint header matching [`payload_fingerprint`].
#[must_use]
pub fn begin_stream_fingerprint(mime: &str) -> Sha256 {
    let mut hasher = Sha256::new();
    let kind_tag: u8 = if mime.starts_with("image/") {
        2
    } else if mime == "x-special/gnome-copied-files" || mime == "text/uri-list" {
        3
    } else {
        1
    };
    hasher.update([kind_tag]);
    if kind_tag == 2 {
        hasher.update(mime.as_bytes());
        hasher.update([0]);
    }
    hasher
}

fn payload_fingerprint(payload: &Payload) -> [u8; 32] {
    let mut hasher = begin_stream_fingerprint(payload.mime());
    hasher.update(payload.bytes());
    hasher.finalize().into()
}

fn files_fallback_fingerprint(payload: &Payload) -> Option<[u8; 32]> {
    if payload.kind() != PayloadKind::Files {
        return None;
    }
    let parsed = crate::classify::parse_file_list(payload.mime(), payload.bytes())?;
    let paths_text = format_paths_plain_text(&parsed.paths);
    Some(text_paths_fingerprint(&paths_text))
}

fn text_paths_fingerprint(text: &str) -> [u8; 32] {
    let normalized = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Sha256::digest(normalized.as_bytes()).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incognito_suppresses_and_blocks_post_resume_reingest() {
        let gate = PrivacyGate::default();
        let secret = Payload::new("text/plain;charset=utf-8", b"s3cr3t".to_vec()).unwrap();
        let normal = Payload::new("text/plain;charset=utf-8", b"hello".to_vec()).unwrap();

        gate.set_incognito(true);
        let start = gate.begin_selection();
        assert!(start.blocked);
        let mut h = begin_stream_fingerprint(secret.mime());
        h.update(secret.bytes());
        gate.record_suppressed_fingerprint(h.finalize().into());

        gate.set_incognito(false);
        let start2 = gate.begin_selection();
        assert!(!start2.blocked);
        // Same secret re-offered right after resuming incognito stays suppressed.
        assert_eq!(
            gate.evaluate_completion(start2.privacy_generation, &secret),
            SelectionDecision::SuppressPrivate
        );
        // A genuinely new copy succeeds.
        assert_eq!(
            gate.evaluate_completion(start2.privacy_generation, &normal),
            SelectionDecision::Allow
        );
    }

    #[test]
    fn focus_tracking_blocks_until_baseline_ready_when_exclusions_configured() {
        let gate = PrivacyGate::new(&["org.keepassxc.KeePassXC".to_owned()]);
        gate.enable_focus_tracking();
        assert!(gate.begin_selection().blocked);

        gate.on_focus_snapshot(Some("firefox".to_owned()), true);
        assert!(!gate.begin_selection().blocked);
    }

    #[test]
    fn excluded_app_grace_window_and_stale_generation_rejection() {
        let gate = PrivacyGate::new(&["org.keepassxc.KeePassXC".to_owned()]);
        let t0 = Instant::now();
        let payload = Payload::new("text/plain;charset=utf-8", b"pw123".to_vec()).unwrap();

        gate.on_focus_change_at(Some("org.keepassxc.KeePassXC".to_owned()), t0);
        let s1 = gate.begin_selection_at(t0);
        assert!(s1.blocked);

        // Leave KeePassXC -> grace period active for 300ms.
        let t1 = t0 + Duration::from_millis(50);
        gate.on_focus_change_at(Some("firefox".to_owned()), t1);
        let s2 = gate.begin_selection_at(t1 + Duration::from_millis(100));
        assert!(s2.blocked);

        // After 300ms grace expires, new selections from firefox are allowed.
        let t2 = t1 + EXCLUDED_APP_GRACE + Duration::from_millis(1);
        let s3 = gate.begin_selection_at(t2);
        assert!(!s3.blocked);
        assert_eq!(s3.source_app_id.as_deref(), Some("firefox"));
        // Stale completion from s1 generation is rejected.
        assert_eq!(
            gate.evaluate_completion_at(s1.privacy_generation, &payload, t2),
            SelectionDecision::SuppressPrivate
        );
    }

    #[test]
    fn file_fallback_suppression_is_consumed_once() {
        let gate = PrivacyGate::default();
        let files = Payload::new(
            "x-special/gnome-copied-files",
            b"copy\nfile:///home/hewel/a.txt\nfile:///home/hewel/b.txt".to_vec(),
        )
        .unwrap();
        let fallback_text = Payload::new(
            "text/plain;charset=utf-8",
            b"/home/hewel/a.txt\n/home/hewel/b.txt".to_vec(),
        )
        .unwrap();

        let s1 = gate.begin_selection();
        assert_eq!(
            gate.evaluate_completion(s1.privacy_generation, &files),
            SelectionDecision::Allow
        );
        // First fallback immediately following file copy is suppressed and consumed.
        let s2 = gate.begin_selection();
        assert_eq!(
            gate.evaluate_completion(s2.privacy_generation, &fallback_text),
            SelectionDecision::SuppressFileFallback
        );
        // A later intentional copy of the same plain-text paths is admitted!
        let s3 = gate.begin_selection();
        assert_eq!(
            gate.evaluate_completion(s3.privacy_generation, &fallback_text),
            SelectionDecision::Allow
        );
    }
}
