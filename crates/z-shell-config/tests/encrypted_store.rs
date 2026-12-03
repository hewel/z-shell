use std::os::unix::fs::symlink;
use tempfile::TempDir;
use z_shell_config::ShellPaths;
use z_shell_config::encrypted::{
    CLIPBOARD_SNAPSHOT_HEADER, EncryptedSnapshotStore, MockKeyProvider,
    NOTIFICATION_SNAPSHOT_HEADER, SnapshotSpec, remove_encrypted_snapshot,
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
    std::fs::write(&target, b"keep").expect("write target");
    std::fs::create_dir_all(notif_path.parent().expect("parent")).expect("mkdir");
    symlink(&target, &notif_path).expect("symlink");
    assert!(remove_encrypted_snapshot(&notif_path).is_err());
    assert!(target.exists(), "symlink target must remain untouched");
}
