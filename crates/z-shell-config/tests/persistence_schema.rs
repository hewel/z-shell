use serde_json::{Map as JsonMap, Value as JsonValue, json};
use std::os::unix::fs::symlink;
use tempfile::TempDir;
use z_shell_config::encrypted::{
    CLIPBOARD_SNAPSHOT_HEADER, EncryptedSnapshotStore, MockKeyProvider,
    NOTIFICATION_SNAPSHOT_HEADER, SnapshotSpec, remove_encrypted_snapshot,
};
use z_shell_config::{
    ConfigError, ConfigStore, HistoryPersistenceSettings, KeepAwakeLease, KeepAwakePreset,
    ShellPaths,
};

fn test_store() -> (TempDir, ConfigStore) {
    let dir = TempDir::new().expect("tempdir");
    let paths = ShellPaths::from_roots(
        dir.path().join("config"),
        dir.path().join("state"),
        dir.path().join("runtime"),
        dir.path().join("runtime/bus.sock"),
    );
    (dir, ConfigStore::new(paths))
}

#[test]
fn validates_and_patches_clipboard_notifications_and_optional_idle_rules() {
    let (_dir, store) = test_store();
    let defaults = store.load_settings().expect("default settings");
    assert_eq!(
        defaults.clipboard,
        HistoryPersistenceSettings {
            persist_history: true,
            max_entries: 100,
        }
    );
    assert!(defaults.notifications.persist_history);
    assert_eq!(defaults.notifications.max_entries, 100);
    assert_eq!(defaults.idle.rules, None);

    // Explicitly patching idle.rules = [] persists Some([]) instead of None,
    // while patching clipboard and notifications persists and surfaces in public_summary.
    let patch: JsonMap<String, JsonValue> = serde_json::from_value(json!({
        "clipboard": { "persist_history": false, "max_entries": 250 },
        "notifications": { "persist_history": true, "max_entries": 50 },
        "idle": { "rules": [] }
    }))
    .expect("valid json map");
    let committed = store.patch_settings(&patch).expect("patch succeeds");
    assert!(!committed.clipboard.persist_history);
    assert_eq!(committed.clipboard.max_entries, 250);
    assert!(committed.notifications.persist_history);
    assert_eq!(committed.notifications.max_entries, 50);
    assert_eq!(committed.idle.rules, Some(Vec::new()));
    assert_eq!(committed.public_summary().clipboard, committed.clipboard);
    assert_eq!(
        committed.public_summary().notifications,
        committed.notifications
    );

    let reloaded = store.load_settings().expect("reload settings");
    assert_eq!(reloaded.idle.rules, Some(Vec::new()));

    // Patching idle.rules = null removes the key and restores None (built-in presets).
    let reset_patch: JsonMap<String, JsonValue> = serde_json::from_value(json!({
        "idle": { "rules": null }
    }))
    .expect("reset json");
    let reset = store.patch_settings(&reset_patch).expect("reset succeeds");
    assert_eq!(reset.idle.rules, None);

    // Out-of-range max_entries (0 or > 500) must fail validation without mutating settings.toml.
    for invalid_max in [0, 501] {
        let bad_clip: JsonMap<String, JsonValue> = serde_json::from_value(json!({
            "clipboard": { "max_entries": invalid_max }
        }))
        .expect("bad clip json");
        assert!(matches!(
            store.patch_settings(&bad_clip),
            Err(ConfigError::Validation(_))
        ));
        let bad_notif: JsonMap<String, JsonValue> = serde_json::from_value(json!({
            "notifications": { "max_entries": invalid_max }
        }))
        .expect("bad notif json");
        assert!(matches!(
            store.patch_settings(&bad_notif),
            Err(ConfigError::Validation(_))
        ));
    }
}

#[test]
fn saves_toast_preferences_when_notification_history_uses_defaults() {
    let (_dir, store) = test_store();
    let patch = json!({
        "notifications": { "output": "DP-9", "show_over_fullscreen": "all" }
    });
    let settings = store
        .patch_settings(patch.as_object().unwrap())
        .expect("patch toast preferences with default history");
    store.save_settings(&settings).expect("save settings");

    let reloaded = store.load_settings().expect("reload settings");
    assert_eq!(
        json!(reloaded.public_summary().notifications),
        json!({
            "persist_history": true,
            "max_entries": 100,
            "output": "DP-9",
            "show_over_fullscreen": "all",
            "position": "clock"
        })
    );
}

#[test]
fn notification_position_round_trips_as_the_only_nondefault_setting() {
    let (_dir, store) = test_store();
    for position in [
        "top-left",
        "top-center",
        "top-right",
        "bottom-left",
        "bottom-center",
        "bottom-right",
        "clock",
    ] {
        let patch = json!({ "notifications": { "position": position } });
        let settings = store
            .patch_settings(patch.as_object().unwrap())
            .expect("patch notification position");
        store.save_settings(&settings).expect("save settings");

        let reloaded = store.load_settings().expect("reload settings");
        assert_eq!(
            json!(reloaded.public_summary().notifications)["position"],
            position,
            "notification position must survive saving and reloading settings"
        );
    }
}

#[test]
fn round_trips_keep_awake_preset_and_boot_scoped_lease_in_state_toml() {
    let (_dir, store) = test_store();

    let timed = store
        .update_state(|state| {
            state.keep_awake_preset = Some(KeepAwakePreset::Timed { seconds: 7_200 });
            state.keep_awake_lease = Some(KeepAwakeLease {
                boot_id: "boot-abc-123".to_owned(),
                expires_at_ms: 1_900_000_000_000,
            });
            Ok(())
        })
        .expect("persist timed keep awake");
    assert_eq!(
        timed.public_summary().keep_awake_preset,
        Some(KeepAwakePreset::Timed { seconds: 7_200 })
    );
    assert_eq!(
        timed.public_summary().keep_awake_lease,
        Some(KeepAwakeLease {
            boot_id: "boot-abc-123".to_owned(),
            expires_at_ms: 1_900_000_000_000,
        })
    );

    // Indefinite preset round-trips in TOML without needing a null value.
    let indefinite = store
        .update_state(|state| {
            state.keep_awake_preset = Some(KeepAwakePreset::Indefinite);
            state.keep_awake_lease = None;
            Ok(())
        })
        .expect("persist indefinite keep awake");
    let loaded = store.load_state().expect("reload state");
    assert_eq!(loaded, indefinite);
    assert_eq!(loaded.keep_awake_preset, Some(KeepAwakePreset::Indefinite));
    assert_eq!(loaded.keep_awake_lease, None);
}

#[tokio::test]
async fn encrypted_snapshot_store_enforces_domain_headers_and_safe_removal() {
    let (dir, store) = test_store();
    let clip_path = store.paths().clipboard_history_file();
    let notif_path = store.paths().notifications_history_file();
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

    let target = dir.path().join("do-not-delete.txt");
    std::fs::write(&target, b"keep").expect("write target");
    std::fs::create_dir_all(notif_path.parent().expect("parent")).expect("mkdir");
    symlink(&target, &notif_path).expect("symlink");
    assert!(remove_encrypted_snapshot(&notif_path).is_err());
    assert!(target.exists(), "symlink target must remain untouched");
}
