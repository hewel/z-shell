//! Clipboard-scoped Secret Service key provider and versioned encrypted snapshot specification.

use std::path::Path;
use z_shell_config::encrypted::{
    CLIPBOARD_SNAPSHOT_HEADER, CLIPBOARD_SNAPSHOT_HEADER_V2, EncryptedSnapshotStore, SnapshotError,
    SnapshotSpec,
};
pub use z_shell_config::encrypted::{KeyError, KeyFuture, KeyProvider, MockKeyProvider};
use zeroize::Zeroizing;

use crate::MAX_HISTORY_BYTES;

/// Maximum metadata overhead permitted in a `ZSCLIP02` snapshot beyond raw payload bytes.
pub const MAX_SNAPSHOT_METADATA_BYTES: usize = 2 * 1024 * 1024;

const SPEC_V2: SnapshotSpec = SnapshotSpec {
    header: CLIPBOARD_SNAPSHOT_HEADER_V2,
    max_plaintext_bytes: MAX_HISTORY_BYTES + MAX_SNAPSHOT_METADATA_BYTES,
};

const SPEC_V1: SnapshotSpec = SnapshotSpec {
    header: CLIPBOARD_SNAPSHOT_HEADER,
    max_plaintext_bytes: MAX_HISTORY_BYTES + 64 * 1024,
};

/// Production key provider backed by the session Secret Service (`clipboard-history-v1`).
#[derive(Clone, Copy, Debug, Default)]
pub struct SecretServiceKeyProvider;

impl KeyProvider for SecretServiceKeyProvider {
    fn acquire(&self, history_exists: bool) -> KeyFuture<'_> {
        static PROVIDER: z_shell_config::encrypted::SecretServiceKeyProvider =
            z_shell_config::encrypted::SecretServiceKeyProvider::clipboard();
        PROVIDER.acquire(history_exists)
    }
}

pub(crate) async fn open_store(
    path: &Path,
    provider: &dyn KeyProvider,
) -> Result<
    (
        EncryptedSnapshotStore,
        Option<(&'static [u8; 8], Zeroizing<Vec<u8>>)>,
    ),
    SnapshotError,
> {
    EncryptedSnapshotStore::open_with_legacy_headers(path, SPEC_V2, &[SPEC_V1], provider).await
}
