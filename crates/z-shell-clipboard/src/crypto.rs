//! Clipboard-scoped Secret Service key provider and encrypted snapshot specification.

use std::path::Path;
use z_shell_config::encrypted::{
    CLIPBOARD_SNAPSHOT_HEADER, EncryptedSnapshotStore, SnapshotError, SnapshotSpec,
};
pub use z_shell_config::encrypted::{KeyError, KeyFuture, KeyProvider, MockKeyProvider};
use zeroize::Zeroizing;

use crate::MAX_HISTORY_BYTES;

const SPEC: SnapshotSpec = SnapshotSpec {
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
) -> Result<(EncryptedSnapshotStore, Option<Zeroizing<Vec<u8>>>), SnapshotError> {
    EncryptedSnapshotStore::open(path, SPEC, provider).await
}
