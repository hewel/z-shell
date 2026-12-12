use std::fs;
use std::os::unix::fs::symlink;
use tempfile::TempDir;
use z_shell_config::ShellPaths;
use z_shell_config::encrypted::{
    CLIPBOARD_SNAPSHOT_HEADER, CLIPBOARD_SNAPSHOT_HEADER_V2, EncryptedSnapshotStore,
    MockKeyProvider, NOTIFICATION_SNAPSHOT_HEADER, SnapshotError, SnapshotSpec,
    remove_encrypted_snapshot,
};

#[tokio::test]
async fn encrypted_snapshot_store_enforces_domain_headers_and_safe_removal() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    let paths = ShellPaths::from_roots(
        root.join("config"),
        root.join("state"),
        root.join("runtime"),
        root.join("runtime/bus.sock"),
    );
    let clip_path = paths.clipboard_history_file();
    let notif_path = paths.notifications_history_file();
    let provider = MockKeyProvider::new([0x42; 32]);

    let clip_spec = SnapshotSpec {
        header: CLIPBOARD_SNAPSHOT_HEADER,
        max_plaintext_bytes: 1024,
    };
    let notif_spec = SnapshotSpec {
        header: NOTIFICATION_SNAPSHOT_HEADER,
        max_plaintext_bytes: 1024,
    };

    let (clip_store, initial) = EncryptedSnapshotStore::open(&clip_path, clip_spec, &provider)
        .await
        .expect("open clipboard store");
    assert!(initial.is_none());
    clip_store
        .save(b"secret-clip")
        .expect("save clipboard snapshot");

    // Opening a clipboard snapshot with the notification spec must fail header/AAD verification.
    assert!(
        EncryptedSnapshotStore::open(&clip_path, notif_spec, &provider)
            .await
            .is_err(),
        "mismatched domain header must fail"
    );

    let (_reopened, restored) = EncryptedSnapshotStore::open(&clip_path, clip_spec, &provider)
        .await
        .expect("reopen clipboard store");
    assert_eq!(restored.expect("snapshot").as_slice(), b"secret-clip");

    // Safe removal deletes regular snapshot files, ignores missing files, and refuses symlinks.
    assert!(remove_encrypted_snapshot(&clip_path).expect("remove existing"));
    assert!(!clip_path.exists());
    assert!(!remove_encrypted_snapshot(&notif_path).expect("remove missing is false"));

    let target = root.join("do-not-delete.txt");
    fs::write(&target, b"keep").expect("write target");
    fs::create_dir_all(notif_path.parent().expect("parent")).expect("mkdir");
    symlink(&target, &notif_path).expect("symlink");
    assert!(remove_encrypted_snapshot(&notif_path).is_err());
    assert!(target.exists(), "symlink target must remain untouched");
}

const LEGACY: SnapshotSpec = SnapshotSpec {
    header: CLIPBOARD_SNAPSHOT_HEADER,
    max_plaintext_bytes: 64,
};
const CURRENT: SnapshotSpec = SnapshotSpec {
    header: CLIPBOARD_SNAPSHOT_HEADER_V2,
    max_plaintext_bytes: 8,
};

#[tokio::test]
async fn opens_v1_at_its_own_byte_limit_and_saves_v2() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("history.enc");
    let key = MockKeyProvider::new([0x42; 32]);
    let (legacy, _) = EncryptedSnapshotStore::open(&path, LEGACY, &key)
        .await
        .unwrap();
    let old = [0x42; 64];
    legacy.save(&old).unwrap();

    let (store, snapshot) =
        EncryptedSnapshotStore::open_with_legacy_headers(&path, CURRENT, &[LEGACY], &key)
            .await
            .unwrap();
    let (header, plaintext) = snapshot.unwrap();
    assert_eq!(header, b"ZSCLIP01");
    assert_eq!(plaintext.as_slice(), old);
    assert!(fs::read(&path).unwrap().starts_with(b"ZSCLIP01"));

    store.save(b"updated").unwrap();
    let (_, restored) = EncryptedSnapshotStore::open(&path, CURRENT, &key)
        .await
        .unwrap();
    assert!(fs::read(&path).unwrap().starts_with(b"ZSCLIP02"));
    assert_eq!(restored.unwrap().as_slice(), b"updated");

    // A larger write budget must not loosen a legacy format's read budget.
    legacy.save(&old).unwrap();
    let roomy_write = SnapshotSpec {
        max_plaintext_bytes: 128,
        ..CURRENT
    };
    let tight_legacy = SnapshotSpec {
        max_plaintext_bytes: 63,
        ..LEGACY
    };
    assert!(matches!(
        EncryptedSnapshotStore::open_with_legacy_headers(&path, roomy_write, &[tight_legacy], &key)
            .await,
        Err(SnapshotError::InvalidEnvelope(_))
    ));
}

#[tokio::test]
async fn tampered_or_relabelled_ciphertext_never_falls_back_to_another_header() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("history.enc");
    let key = MockKeyProvider::new([0x42; 32]);

    for spec in [LEGACY, CURRENT] {
        let (store, _) = EncryptedSnapshotStore::open(&path, spec, &key)
            .await
            .unwrap();
        store.save(b"secret").unwrap();
        let mut tampered = fs::read(&path).unwrap();
        if spec.header == LEGACY.header {
            *tampered.last_mut().unwrap() ^= 1;
        } else {
            // Only retrying under the other AAD could authenticate this relabelled envelope.
            tampered[..8].copy_from_slice(LEGACY.header);
        }
        fs::write(&path, &tampered).unwrap();
        assert!(matches!(
            EncryptedSnapshotStore::open_with_legacy_headers(&path, CURRENT, &[LEGACY], &key).await,
            Err(SnapshotError::AuthenticationFailed)
        ));
        assert_eq!(fs::read(&path).unwrap(), tampered);
        assert!(remove_encrypted_snapshot(&path).unwrap());
    }
}

#[tokio::test]
async fn rejects_unknown_envelope_header() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("history.enc");
    let key = MockKeyProvider::new([0x42; 32]);
    let other = SnapshotSpec {
        header: NOTIFICATION_SNAPSHOT_HEADER,
        ..CURRENT
    };
    let (store, _) = EncryptedSnapshotStore::open(&path, other, &key)
        .await
        .unwrap();
    store.save(b"secret").unwrap();
    assert!(matches!(
        EncryptedSnapshotStore::open_with_legacy_headers(&path, CURRENT, &[LEGACY], &key).await,
        Err(SnapshotError::InvalidEnvelope(_))
    ));
}
