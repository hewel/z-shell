//! Secret Service key acquisition and authenticated ChaCha20-Poly1305 snapshot files.

use chacha20poly1305::{
    ChaCha20Poly1305, Nonce,
    aead::{Aead, KeyInit, Payload as AeadPayload},
};
use getrandom::fill;
use secret_service::{EncryptionType, SecretService};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::Duration;
use thiserror::Error;
use zeroize::Zeroizing;

/// Secret Service key `purpose` attribute for clipboard history snapshots.
pub const CLIPBOARD_KEY_PURPOSE: &str = "clipboard-history-v1";
/// Secret Service key `purpose` attribute for archived notification snapshots.
pub const NOTIFICATION_KEY_PURPOSE: &str = "notification-history-v1";

/// 8-byte AEAD header & AAD tag for encrypted clipboard snapshots.
pub const CLIPBOARD_SNAPSHOT_HEADER: &[u8; 8] = b"ZSCLIP01";
/// 8-byte AEAD header & AAD tag for version 2 encrypted clipboard snapshots.
pub const CLIPBOARD_SNAPSHOT_HEADER_V2: &[u8; 8] = b"ZSCLIP02";
/// 8-byte AEAD header & AAD tag for encrypted notification snapshots.
pub const NOTIFICATION_SNAPSHOT_HEADER: &[u8; 8] = b"ZSNOTIF1";

const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

/// Current durable-history behavior; there is deliberately no plaintext fallback mode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum PersistenceMode {
    /// Authenticated encrypted snapshots are being written.
    Encrypted,
    /// History remains in memory because encrypted persistence is disabled or unavailable.
    MemoryOnly {
        /// Non-secret diagnostic suitable for public bus topics.
        reason: String,
    },
}

/// Failure to acquire the 256-bit key required for encrypted persistence.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[error("{0}")]
pub struct KeyError(String);

impl KeyError {
    /// Creates a provider diagnostic without exposing history contents.
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// Boxed future returned by a [`KeyProvider`].
pub type KeyFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Zeroizing<[u8; 32]>, KeyError>> + Send + 'a>>;

/// Pluggable asynchronous source for a 256-bit domain encryption key.
pub trait KeyProvider: Send + Sync {
    /// Acquires an existing key or creates one when no encrypted state exists yet.
    fn acquire(&self, history_exists: bool) -> KeyFuture<'_>;
}

/// Production key provider backed by the session `org.freedesktop.secrets` service.
#[derive(Clone, Copy, Debug)]
pub struct SecretServiceKeyProvider {
    purpose: &'static str,
    label: &'static str,
}

impl Default for SecretServiceKeyProvider {
    fn default() -> Self {
        Self::clipboard()
    }
}

impl SecretServiceKeyProvider {
    /// Creates a domain-separated Secret Service key provider for `purpose`.
    #[must_use]
    pub const fn new(purpose: &'static str, label: &'static str) -> Self {
        Self { purpose, label }
    }

    /// Returns the provider for `clipboard/history.enc`.
    #[must_use]
    pub const fn clipboard() -> Self {
        Self::new(
            CLIPBOARD_KEY_PURPOSE,
            "z-shell clipboard history encryption key",
        )
    }

    /// Returns the provider for `notifications/history.enc`.
    #[must_use]
    pub const fn notifications() -> Self {
        Self::new(
            NOTIFICATION_KEY_PURPOSE,
            "z-shell notification history encryption key",
        )
    }
}

impl KeyProvider for SecretServiceKeyProvider {
    fn acquire(&self, history_exists: bool) -> KeyFuture<'_> {
        let purpose = self.purpose;
        let label = self.label;
        Box::pin(async move {
            tokio::time::timeout(
                Duration::from_secs(3),
                acquire_secret(purpose, label, history_exists),
            )
            .await
            .map_err(|_| KeyError::new("Secret Service key acquisition timed out"))?
        })
    }
}

async fn acquire_secret(
    purpose: &'static str,
    label: &'static str,
    history_exists: bool,
) -> Result<Zeroizing<[u8; 32]>, KeyError> {
    let service = SecretService::connect(EncryptionType::Dh)
        .await
        .map_err(|error| KeyError::new(format!("Secret Service is unavailable: {error}")))?;
    let attributes = HashMap::from([("application", "z-shell"), ("purpose", purpose)]);
    let found = service
        .search_items(attributes.clone())
        .await
        .map_err(|error| KeyError::new(format!("Secret Service search failed: {error}")))?;
    if !found.locked.is_empty() {
        return Err(KeyError::new("history encryption key is locked"));
    }
    if found.unlocked.len() > 1 {
        return Err(KeyError::new("multiple history encryption keys found"));
    }
    if let Some(item) = found.unlocked.first() {
        let secret = Zeroizing::new(
            item.get_secret()
                .await
                .map_err(|error| KeyError::new(format!("Secret Service read failed: {error}")))?,
        );
        if secret.len() != 32 {
            return Err(KeyError::new("invalid history encryption key length"));
        }
        let mut key = Zeroizing::new([0_u8; 32]);
        key.copy_from_slice(&secret);
        return Ok(key);
    }
    if history_exists {
        return Err(KeyError::new(
            "encryption key is missing for existing encrypted history",
        ));
    }
    let collection = service
        .get_default_collection()
        .await
        .map_err(|error| KeyError::new(format!("Secret Service collection failed: {error}")))?;
    if collection
        .is_locked()
        .await
        .map_err(|error| KeyError::new(format!("Secret Service lock state failed: {error}")))?
    {
        return Err(KeyError::new("Secret Service collection is locked"));
    }
    let mut key = Zeroizing::new([0_u8; 32]);
    fill(key.as_mut()).map_err(|_| KeyError::new("secure randomness is unavailable"))?;
    collection
        .create_item(
            label,
            attributes,
            key.as_ref(),
            false,
            "application/octet-stream",
        )
        .await
        .map_err(|error| KeyError::new(format!("Secret Service key creation failed: {error}")))?;
    Ok(key)
}

/// Deterministic key provider for tests and embedders with an explicit key.
#[derive(Clone, Debug)]
pub struct MockKeyProvider {
    key: Option<[u8; 32]>,
    reason: Option<String>,
}

impl MockKeyProvider {
    /// Returns the supplied key for every acquisition.
    #[must_use]
    pub fn new(key: [u8; 32]) -> Self {
        Self {
            key: Some(key),
            reason: None,
        }
    }

    /// Simulates a locked, missing, or unavailable keyring.
    #[must_use]
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            key: None,
            reason: Some(reason.into()),
        }
    }
}

impl KeyProvider for MockKeyProvider {
    fn acquire(&self, _history_exists: bool) -> KeyFuture<'_> {
        let result = self.key.map(Zeroizing::new).ok_or_else(|| {
            KeyError::new(
                self.reason
                    .clone()
                    .unwrap_or_else(|| "mock key is unavailable".to_owned()),
            )
        });
        Box::pin(async move { result })
    }
}

/// Domain framing and byte budget for an [`EncryptedSnapshotStore`].
#[derive(Clone, Copy, Debug)]
pub struct SnapshotSpec {
    /// Fixed 8-byte domain header authenticated as AAD.
    pub header: &'static [u8; 8],
    /// Maximum decrypted byte size accepted when reading snapshots.
    pub max_plaintext_bytes: usize,
}

impl SnapshotSpec {
    const fn envelope_bytes(self) -> usize {
        self.header.len() + NONCE_BYTES + TAG_BYTES
    }

    const fn max_snapshot_bytes(self) -> usize {
        self.max_plaintext_bytes
            .saturating_add(self.envelope_bytes())
    }
}

/// Failure to open, authenticate, write, or unlink an encrypted snapshot file.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum SnapshotError {
    /// Key acquisition failed in the [`KeyProvider`].
    #[error(transparent)]
    Key(#[from] KeyError),
    /// Underlying filesystem or CSPRNG failure.
    #[error("{0}")]
    Storage(String),
    /// Ownership, permissions, or file type violated safety invariants.
    #[error("{0}")]
    UnsafeFile(&'static str),
    /// Header or byte-length framing did not match [`SnapshotSpec`].
    #[error("{0}")]
    InvalidEnvelope(&'static str),
    /// ChaCha20-Poly1305 AEAD tag verification failed.
    #[error("encrypted history authentication failed")]
    AuthenticationFailed,
    /// AEAD seal failed unexpectedly.
    #[error("{0}")]
    Encryption(&'static str),
}

/// Authenticated atomic ChaCha20-Poly1305 snapshot file writer and reader.
#[derive(Debug)]
pub struct EncryptedSnapshotStore {
    path: PathBuf,
    spec: SnapshotSpec,
    key: Zeroizing<[u8; 32]>,
}

impl EncryptedSnapshotStore {
    /// Acquires `key` via `provider` and decrypts an existing snapshot at `path` if present.
    ///
    /// # Errors
    ///
    /// Returns a [`SnapshotError`] if key acquisition, file ownership/symlink checks, or AEAD
    /// authentication fails.
    pub async fn open(
        path: &Path,
        spec: SnapshotSpec,
        provider: &dyn KeyProvider,
    ) -> Result<(Self, Option<Zeroizing<Vec<u8>>>), SnapshotError> {
        let (store, snapshot) = Self::open_with_legacy_headers(path, spec, &[], provider).await?;
        Ok((store, snapshot.map(|(_, plaintext)| plaintext)))
    }

    /// Reads an existing snapshot with its matching header and uses `write_spec` for future saves.
    ///
    /// A missing file returns no snapshot. When present, the returned header identifies the
    /// authenticated format; opening a legacy snapshot does not rewrite it.
    ///
    /// # Errors
    ///
    /// Returns a [`SnapshotError`] if key acquisition, file safety checks, envelope validation,
    /// or authentication fails.
    pub async fn open_with_legacy_headers(
        path: &Path,
        write_spec: SnapshotSpec,
        legacy_specs: &[SnapshotSpec],
        provider: &dyn KeyProvider,
    ) -> Result<(Self, Option<(&'static [u8; 8], Zeroizing<Vec<u8>>)>), SnapshotError> {
        let history_exists = encrypted_state_exists(path)?;
        let key = provider.acquire(history_exists).await?;
        let store = Self {
            path: path.to_path_buf(),
            spec: write_spec,
            key,
        };
        let snapshot = if path.exists() {
            Some(store.read(legacy_specs)?)
        } else {
            None
        };
        Ok((store, snapshot))
    }

    /// Returns the snapshot file path managed by this store.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Encrypts `plaintext` with a fresh 96-bit CSPRNG nonce and atomically replaces the snapshot.
    ///
    /// # Errors
    ///
    /// Returns a [`SnapshotError`] if directory verification, CSPRNG, encryption, or atomic fsync
    /// fails.
    pub fn save(&self, plaintext: &[u8]) -> Result<(), SnapshotError> {
        let directory = self.path.parent().ok_or(SnapshotError::UnsafeFile(
            "encrypted history path has no parent",
        ))?;
        private_directory(directory)?;
        let mut nonce = [0_u8; NONCE_BYTES];
        fill(&mut nonce)
            .map_err(|_| SnapshotError::Storage("secure randomness is unavailable".to_owned()))?;
        let cipher = ChaCha20Poly1305::new_from_slice(self.key.as_ref())
            .expect("a 32-byte key initializes ChaCha20Poly1305");
        let ciphertext = cipher
            .encrypt(
                &Nonce::from(nonce),
                AeadPayload {
                    msg: plaintext,
                    aad: self.spec.header,
                },
            )
            .map_err(|_| SnapshotError::Encryption("history snapshot encryption failed"))?;
        let temporary = directory.join(format!(".history-{}.tmp", random_suffix()?));
        let result = write_atomic(
            &self.path,
            &temporary,
            self.spec.header,
            &nonce,
            &ciphertext,
        );
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }

    fn read(
        &self,
        legacy_specs: &[SnapshotSpec],
    ) -> Result<(&'static [u8; 8], Zeroizing<Vec<u8>>), SnapshotError> {
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(
                (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
            )
            .open(&self.path)
            .map_err(storage_error)?;
        let metadata = file.metadata().map_err(storage_error)?;
        if !metadata.is_file()
            || metadata.uid() != rustix::process::geteuid().as_raw()
            || metadata.nlink() != 1
        {
            return Err(SnapshotError::UnsafeFile(
                "unsafe encrypted history ownership or file type",
            ));
        }
        if metadata.mode() & 0o7777 != 0o600 {
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(storage_error)?;
        }
        let length = usize::try_from(metadata.len()).map_err(|_| {
            SnapshotError::InvalidEnvelope("encrypted history snapshot is too large")
        })?;
        let mut specs = std::iter::once(&self.spec).chain(legacy_specs);
        if length < self.spec.envelope_bytes()
            || specs.clone().all(|spec| length > spec.max_snapshot_bytes())
        {
            return Err(SnapshotError::InvalidEnvelope(
                "invalid encrypted history length",
            ));
        }
        let mut header = [0_u8; 8];
        file.read_exact(&mut header).map_err(storage_error)?;
        let spec =
            specs
                .find(|spec| *spec.header == header)
                .ok_or(SnapshotError::InvalidEnvelope(
                    "invalid encrypted history header",
                ))?;
        if length > spec.max_snapshot_bytes() {
            return Err(SnapshotError::InvalidEnvelope(
                "invalid encrypted history length",
            ));
        }
        let mut nonce = [0_u8; NONCE_BYTES];
        file.read_exact(&mut nonce).map_err(storage_error)?;
        let mut ciphertext = vec![0_u8; length - header.len() - NONCE_BYTES];
        file.read_exact(&mut ciphertext).map_err(storage_error)?;
        let cipher = ChaCha20Poly1305::new_from_slice(self.key.as_ref())
            .expect("a 32-byte key initializes ChaCha20Poly1305");
        let plaintext = cipher
            .decrypt(
                &Nonce::from(nonce),
                AeadPayload {
                    msg: &ciphertext,
                    aad: spec.header,
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| SnapshotError::AuthenticationFailed)?;
        Ok((spec.header, plaintext))
    }
}

/// Safely unlinks an encrypted snapshot file without following symlinks.
///
/// Returns `Ok(true)` if an owned regular file existed and was removed, or `Ok(false)` if absent.
///
/// # Errors
///
/// Returns a [`SnapshotError`] if `path` is a symlink, directory, owned by another user, or cannot
/// be unlinked.
pub fn remove_encrypted_snapshot(path: &Path) -> Result<bool, SnapshotError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(storage_error(error)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(SnapshotError::UnsafeFile(
            "refusing to remove non-regular encrypted history path",
        ));
    }
    if meta.uid() != rustix::process::geteuid().as_raw() {
        return Err(SnapshotError::UnsafeFile(
            "encrypted history file is owned by another user",
        ));
    }
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(storage_error(error)),
    }
    if let Some(parent) = path.parent()
        && let Ok(dir) = File::open(parent)
    {
        let _ = dir.sync_all();
    }
    Ok(true)
}

/// Unlinks `path` if present and returns the resulting [`PersistenceMode::MemoryOnly`] state.
#[must_use]
pub fn disable_encrypted_persistence(path: &Path) -> PersistenceMode {
    let reason = match remove_encrypted_snapshot(path) {
        Ok(_) => "history persistence is disabled in settings.toml".to_owned(),
        Err(err) => format!("history persistence disabled (cleanup warning: {err})"),
    };
    PersistenceMode::MemoryOnly { reason }
}

fn encrypted_state_exists(path: &Path) -> Result<bool, SnapshotError> {
    if path.exists() {
        return Ok(true);
    }
    let Some(directory) = path.parent() else {
        return Ok(false);
    };
    match fs::read_dir(directory) {
        Ok(mut entries) => entries
            .next()
            .transpose()
            .map(|entry| entry.is_some())
            .map_err(storage_error),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(storage_error(error)),
    }
}

fn private_directory(path: &Path) -> Result<File, SnapshotError> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true).mode(0o700);
    builder.create(path).map_err(storage_error)?;
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::DIRECTORY).bits() as i32)
        .open(path)
        .map_err(storage_error)?;
    let metadata = directory.metadata().map_err(storage_error)?;
    if metadata.uid() != rustix::process::geteuid().as_raw() {
        return Err(SnapshotError::UnsafeFile(
            "encrypted history directory has another owner",
        ));
    }
    directory
        .set_permissions(fs::Permissions::from_mode(0o700))
        .map_err(storage_error)?;
    Ok(directory)
}

fn write_atomic(
    destination: &Path,
    temporary: &Path,
    header: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<(), SnapshotError> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32)
        .open(temporary)
        .map_err(storage_error)?;
    file.write_all(header).map_err(storage_error)?;
    file.write_all(nonce).map_err(storage_error)?;
    file.write_all(ciphertext).map_err(storage_error)?;
    file.sync_all().map_err(storage_error)?;
    drop(file);
    fs::rename(temporary, destination).map_err(storage_error)?;
    let directory = destination.parent().ok_or(SnapshotError::UnsafeFile(
        "encrypted history path has no parent",
    ))?;
    OpenOptions::new()
        .read(true)
        .open(directory)
        .and_then(|directory| directory.sync_all())
        .map_err(storage_error)
}

fn random_suffix() -> Result<String, SnapshotError> {
    let mut random = [0_u8; 16];
    fill(&mut random)
        .map_err(|_| SnapshotError::Storage("secure randomness is unavailable".to_owned()))?;
    let mut suffix = String::with_capacity(random.len() * 2);
    for byte in random {
        use std::fmt::Write as _;
        write!(&mut suffix, "{byte:02x}").expect("writing to a string cannot fail");
    }
    Ok(suffix)
}

fn storage_error(error: std::io::Error) -> SnapshotError {
    SnapshotError::Storage(format!("history storage failed: {error}"))
}
