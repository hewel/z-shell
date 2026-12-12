use image::codecs::png::PngEncoder;
use image::{ImageEncoder, Rgba, RgbaImage};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use z_shell_bus::{BusHub, CallerContext};
use z_shell_clipboard::{
    ClipboardService, ClipboardTag, ContentType, EXCLUDED_APP_GRACE, History, LockedState,
    MAX_BLOB_RESPONSE_BYTES, MAX_HISTORY_BYTES, MockKeyProvider, Payload, PayloadKind, PrivacyGate,
    SelectionDecision, candidate_mimes, choose_mime, decode_local_file_uri,
};
use z_shell_config::encrypted::{
    CLIPBOARD_SNAPSHOT_HEADER, CLIPBOARD_SNAPSHOT_HEADER_V2, EncryptedSnapshotStore, SnapshotSpec,
};
use z_shell_config::{ClipboardSettings, ClipboardShutdownPolicy};
use z_shell_protocol::{ClientRole, CommandInvokeParams, CommandName, ErrorCode, MediaRef};

fn hub() -> BusHub {
    BusHub::new("test", PathBuf::from("/tmp/z-shell-clipboard-upgrade-test"))
}

async fn invoke(
    hub: &BusHub,
    role: ClientRole,
    name: &str,
    payload: Value,
) -> Result<Value, z_shell_protocol::RpcError> {
    hub.invoke_command(
        CallerContext { client_id: 1, role },
        CommandInvokeParams {
            name: CommandName::try_new(name).expect("command name"),
            args: Vec::new(),
            payload: Some(payload),
        },
    )
    .await
    .map(|result| result.data.unwrap_or(Value::Null))
}

fn large_noisy_png() -> Payload {
    let mut img = RgbaImage::new(512, 512);
    for (x, y, pixel) in img.enumerate_pixels_mut() {
        let r = ((x.wrapping_mul(37) ^ y.wrapping_mul(91)) & 0xff) as u8;
        let g = ((x.wrapping_mul(73).wrapping_add(y.wrapping_mul(19))) & 0xff) as u8;
        let b = ((x.wrapping_mul(17) ^ y.wrapping_mul(131)) & 0xff) as u8;
        *pixel = Rgba([r, g, b, 255]);
    }
    let mut bytes = Vec::new();
    PngEncoder::new(&mut bytes)
        .write_image(img.as_raw(), 512, 512, image::ExtendedColorType::Rgba8)
        .expect("png encodes");
    assert!(
        bytes.len() > MAX_BLOB_RESPONSE_BYTES,
        "test fixture must exceed legacy 200 KB JSON RPC cap"
    );
    Payload::new("image/png", bytes).expect("valid PNG")
}

#[test]
fn mime_priority_prefers_files_then_images_then_text_with_spreadsheet_guard() {
    let browser_image = vec![
        "text/plain;charset=utf-8".to_owned(),
        "text/html".to_owned(),
        "image/png".to_owned(),
    ];
    assert_eq!(choose_mime(&browser_image).as_deref(), Some("image/png"));

    let file_copy = vec![
        "text/plain".to_owned(),
        "image/png".to_owned(),
        "x-special/gnome-copied-files".to_owned(),
        "text/uri-list".to_owned(),
    ];
    assert_eq!(
        choose_mime(&file_copy).as_deref(),
        Some("x-special/gnome-copied-files")
    );

    let calc_cells = vec![
        "text/plain;charset=utf-8".to_owned(),
        "text/html".to_owned(),
        "application/x-libreoffice-tsvc".to_owned(),
        "image/png".to_owned(),
    ];
    assert_eq!(
        choose_mime(&calc_cells).as_deref(),
        Some("text/plain;charset=utf-8")
    );
    assert!(candidate_mimes(&browser_image).len() >= 2);
}

#[test]
fn cut_file_replay_downgrades_to_copy_and_generates_per_mime_bytes() {
    let payload = Payload::new(
        "x-special/gnome-copied-files",
        b"cut\nfile:///home/hewel/a.txt\nfile:///home/hewel/b.txt".to_vec(),
    )
    .expect("valid file list");
    assert_eq!(payload.kind(), PayloadKind::Files);

    let gnome_bytes = payload
        .send_bytes_for_mime("x-special/gnome-copied-files")
        .expect("gnome replay");
    assert_eq!(
        std::str::from_utf8(&gnome_bytes).unwrap(),
        "copy\nfile:///home/hewel/a.txt\nfile:///home/hewel/b.txt"
    );

    let uri_list = payload
        .send_bytes_for_mime("text/uri-list")
        .expect("uri-list replay");
    assert_eq!(
        std::str::from_utf8(&uri_list).unwrap(),
        "file:///home/hewel/a.txt\r\nfile:///home/hewel/b.txt\r\n"
    );

    let plain = payload
        .send_bytes_for_mime("text/plain;charset=utf-8")
        .expect("plain replay");
    assert_eq!(
        std::str::from_utf8(&plain).unwrap(),
        "/home/hewel/a.txt\n/home/hewel/b.txt"
    );

    // Live orphan takeover preserves original `cut` intent while historical replay forces `copy`.
    let orphan_bytes = payload
        .send_bytes_for_orphan("x-special/gnome-copied-files")
        .expect("orphan takeover bytes");
    assert_eq!(
        std::str::from_utf8(&orphan_bytes).unwrap(),
        "cut\nfile:///home/hewel/a.txt\nfile:///home/hewel/b.txt"
    );
}

#[test]
fn candidate_mimes_retains_cross_family_fallback_beyond_single_family_flood() {
    let offered = vec![
        "image/png".to_owned(),
        "image/jpeg".to_owned(),
        "image/webp".to_owned(),
        "image/bmp".to_owned(),
        "image/gif".to_owned(),
        "image/tiff".to_owned(),
        "text/plain;charset=utf-8".to_owned(),
    ];
    let candidates = candidate_mimes(&offered);
    assert!(
        candidates.iter().any(|m| m == "text/plain;charset=utf-8"),
        "fallback list must keep text/plain even when >4 image types are offered: {candidates:?}"
    );
}

#[test]
fn non_utf8_linux_file_uri_decodes_without_dropping_valid_os_bytes() {
    use std::os::unix::ffi::OsStrExt;
    let decoded = decode_local_file_uri("file:///tmp/raw-%FF-file.bin").expect("decodes raw bytes");
    assert_eq!(decoded.as_os_str().as_bytes(), b"/tmp/raw-\xff-file.bin");
}

#[tokio::test]
async fn large_image_media_socket_fetch_succeeds_while_json_rpc_stays_bounded_and_tokens_revoke() {
    let mut history = History::memory();
    let id = history
        .capture(large_noisy_png())
        .expect("capture large png");
    let thumb_ref = history.thumb_media_ref(id).expect("thumb ref");
    let preview_ref = history.media_ref(id).expect("preview ref");

    let thumb_token = match thumb_ref {
        MediaRef::BlobHandle { token, .. } => token,
        other => panic!("unexpected thumb ref: {other:?}"),
    };
    let preview_token = match preview_ref {
        MediaRef::BlobHandle { token, .. } => token,
        other => panic!("unexpected preview ref: {other:?}"),
    };
    assert_ne!(thumb_token, preview_token);

    let service = Arc::new(ClipboardService::new(history));
    // Binary media socket fetches large preview cleanly.
    let preview_blob = service
        .fetch_media_blob(&preview_token)
        .expect("media socket preview succeeds");
    assert!(preview_blob.bytes().len() > MAX_BLOB_RESPONSE_BYTES);
    // Legacy JSON RPC still enforces 200 KB cap.
    let err = service
        .fetch_blob_bytes(&preview_token)
        .expect_err("legacy JSON fetch stays capped");
    assert_eq!(err.code, ErrorCode::ResourceExhausted);
    // Thumbnail is small enough for both.
    assert!(service.fetch_blob_bytes(&thumb_token).is_ok());

    // Forgetting the entry revokes BOTH thumb and preview tokens.
    let hub = hub();
    service.install_on_bus(&hub);
    invoke(
        &hub,
        ClientRole::Public,
        "clipboard.forget",
        json!({"id": id}),
    )
    .await
    .expect("forget");
    assert!(!service.is_media_token_live(&thumb_token));
    assert!(!service.is_media_token_live(&preview_token));
}

#[tokio::test]
async fn locked_screen_denies_all_public_mutations_and_host_only_open() {
    let mut history = History::memory();
    let id = history
        .capture(Payload::new("text/plain;charset=utf-8", b"https://example.com".to_vec()).unwrap())
        .unwrap();
    let service = Arc::new(ClipboardService::new(history));
    let hub = hub();
    service.install_on_bus(&hub);

    // Public caller is always denied clipboard.open even when unlocked.
    let open_err = invoke(
        &hub,
        ClientRole::Public,
        "clipboard.open",
        json!({"id": id}),
    )
    .await
    .expect_err("public open denied");
    assert_eq!(open_err.code, ErrorCode::PermissionDenied);

    service.set_locked(LockedState::Locked);
    for (cmd, payload) in [
        ("clipboard.list", json!({})),
        ("clipboard.get", json!({"id": id})),
        ("clipboard.copy", json!({"id": id})),
        ("clipboard.pin", json!({"id": id})),
        ("clipboard.unpin", json!({"id": id})),
        ("clipboard.forget", json!({"id": id})),
        ("clipboard.clear", json!({})),
        ("clipboard.update-text", json!({"id": id, "text": "x"})),
        ("clipboard.set-title", json!({"id": id, "title": "t"})),
        ("clipboard.set-tag", json!({"id": id, "tag": "blue"})),
        ("clipboard.set-incognito", json!({"enabled": true})),
    ] {
        let err = invoke(&hub, ClientRole::Public, cmd, payload)
            .await
            .expect_err(&format!("{cmd} must deny public caller while locked"));
        assert_eq!(err.code, ErrorCode::PermissionDenied, "cmd {cmd}");
    }
}

#[tokio::test]
async fn zsclip01_migrates_to_zsclip02_with_unknown_timestamps_and_persists_tags_titles() {
    let dir = tempfile::tempdir().expect("tempdir");
    let history_path = dir.path().join("clipboard").join("history.enc");
    let provider = MockKeyProvider::new([0x42; 32]);

    // Write a genuine legacy ZSCLIP01 binary payload directly.
    let v1_spec = SnapshotSpec {
        header: CLIPBOARD_SNAPSHOT_HEADER,
        max_plaintext_bytes: 1024 * 1024,
    };
    let (v1_store, _) = EncryptedSnapshotStore::open(&history_path, v1_spec, &provider)
        .await
        .expect("open v1");
    let mime = b"text/plain;charset=utf-8";
    let body = b"legacy-entry";
    let mut v1_plain = Vec::new();
    v1_plain.extend_from_slice(&2_u64.to_le_bytes()); // next_id
    v1_plain.extend_from_slice(&1_u32.to_le_bytes()); // count
    v1_plain.extend_from_slice(&1_u64.to_le_bytes()); // id
    v1_plain.push(0_u8); // unpinned
    v1_plain.extend_from_slice(&(mime.len() as u32).to_le_bytes());
    v1_plain.extend_from_slice(&(body.len() as u32).to_le_bytes());
    v1_plain.extend_from_slice(mime);
    v1_plain.extend_from_slice(body);
    v1_store.save(&v1_plain).expect("save v1");

    // Reopen through History -> migrates to ZSCLIP02 with unknown timestamp (never expires!).
    let mut history = History::open_with_key_provider(&history_path, &provider).await;
    assert_eq!(history.entries().len(), 1);
    assert_eq!(history.entries()[0].copied_at_ms, None);
    assert!(history.set_max_age_minutes(1));
    assert_eq!(
        history.entries().len(),
        1,
        "legacy entry without timestamp must not be expired"
    );

    // Mutate tag + title + capture a tagged color entry; disk header becomes ZSCLIP02.
    assert!(history.set_tag(1, Some(ClipboardTag::Teal)));
    assert!(
        history
            .set_title(1, Some("Legacy note".to_owned()))
            .unwrap()
    );
    let color_id = history
        .capture_with_meta(
            Payload::new("text/plain;charset=utf-8", b"#ff8800".to_vec()).unwrap(),
            Some("ghostty".to_owned()),
            Some(1_700_000_000_000),
        )
        .unwrap();
    assert_eq!(
        history.entry(color_id).unwrap().derived.content_type,
        ContentType::Color
    );

    let raw_disk = std::fs::read(&history_path).expect("read migrated file");
    assert_eq!(&raw_disk[..8], CLIPBOARD_SNAPSHOT_HEADER_V2);

    // Reload from ZSCLIP02 and verify every field survives round-trip.
    let reloaded = History::open_with_key_provider(&history_path, &provider).await;
    assert_eq!(reloaded.entries().len(), 2);
    let legacy = reloaded.entry(1).expect("legacy entry");
    assert_eq!(legacy.tag, Some(ClipboardTag::Teal));
    assert_eq!(legacy.title.as_deref(), Some("Legacy note"));
    assert_eq!(legacy.copied_at_ms, None);
    let color = reloaded.entry(color_id).expect("color entry");
    assert_eq!(color.source_app_id.as_deref(), Some("ghostty"));
    assert_eq!(color.copied_at_ms, Some(1_700_000_000_000));
}

#[tokio::test]
async fn get_detail_update_text_filters_and_shutdown_policy_work_end_to_end() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sample_file = dir.path().join("notes.txt");
    std::fs::write(&sample_file, b"hello file").expect("write file");
    let uri = format!("file://{}", sample_file.display());

    let service = Arc::new(ClipboardService::new(History::memory()));
    let hub = hub();
    service.install_on_bus(&hub);

    service.ingest(Payload::new("text/plain;charset=utf-8", b"#2f81f7".to_vec()).unwrap());
    service.ingest(Payload::new("text/uri-list", format!("{uri}\r\n").into_bytes()).unwrap());
    service.ingest(Payload::new("text/plain;charset=utf-8", b"draft text".to_vec()).unwrap());

    let snap = service.snapshot();
    assert_eq!(snap.entry_count, 3);
    let text_id = snap.entries[0].id;
    let file_id = snap.entries[1].id;
    let color_id = snap.entries[2].id;

    // Filter by content_type = color
    let color_list = invoke(
        &hub,
        ClientRole::Public,
        "clipboard.list",
        json!({"content_type": "color"}),
    )
    .await
    .expect("filter color");
    assert_eq!(color_list["total"], 1);
    assert_eq!(color_list["entries"][0]["id"], color_id);

    // Get detail for files verifies local stat()
    let file_detail = invoke(
        &hub,
        ClientRole::Public,
        "clipboard.get",
        json!({"id": file_id}),
    )
    .await
    .expect("file detail");
    assert_eq!(file_detail["files"]["count"], 1);
    assert_eq!(file_detail["files"]["items"][0]["exists"], true);
    assert_eq!(file_detail["files"]["items"][0]["size_bytes"], 10);

    // Edit text and tag it -> becomes protected from KeepPinnedAndTagged shutdown cleanup.
    invoke(
        &hub,
        ClientRole::Public,
        "clipboard.update-text",
        json!({"id": text_id, "text": "https://example.org/updated"}),
    )
    .await
    .expect("update text");
    invoke(
        &hub,
        ClientRole::Public,
        "clipboard.set-tag",
        json!({"id": text_id, "tag": "blue"}),
    )
    .await
    .expect("set tag");
    let updated_detail = invoke(
        &hub,
        ClientRole::Public,
        "clipboard.get",
        json!({"id": text_id}),
    )
    .await
    .expect("updated detail");
    assert_eq!(updated_detail["summary"]["content_type"], "link");
    assert_eq!(updated_detail["link"]["host"], "example.org");

    // Configure KeepPinnedAndTagged shutdown policy -> removes untagged entries, keeps tagged text_id.
    let history_path = dir.path().join("history.enc");
    let provider = MockKeyProvider::new([0x77; 32]);
    let settings = ClipboardSettings {
        persist_history: true,
        max_entries: 100,
        on_shutdown: ClipboardShutdownPolicy::KeepPinnedAndTagged,
        ..ClipboardSettings::default()
    };
    service
        .apply_settings(&history_path, &settings, &provider)
        .await;
    service.shutdown(&history_path).await;
    assert_eq!(service.snapshot().entry_count, 1);
    assert_eq!(service.snapshot().entries[0].id, text_id);
}

#[tokio::test]
async fn startup_merge_preserves_restored_metadata_and_update_text_never_self_evicts() {
    let dir = tempfile::tempdir().expect("tempdir");
    let history_path = dir.path().join("history.enc");
    let provider = MockKeyProvider::new([0x55; 32]);

    // Persist one pinned, tagged, titled entry to disk.
    let mut persisted = History::open_with_key_provider(&history_path, &provider).await;
    let id = persisted
        .capture(Payload::new("text/plain;charset=utf-8", b"shared-secret-note".to_vec()).unwrap())
        .unwrap();
    assert!(persisted.pin(id));
    assert!(persisted.set_tag(id, Some(ClipboardTag::Purple)));
    assert!(
        persisted
            .set_title(id, Some("Saved title".to_owned()))
            .unwrap()
    );
    drop(persisted);

    // Simulate a boot capture of the identical content BEFORE persistence opens,
    // then apply_settings -> restored pinned/tag/title metadata must survive merge!
    let service = Arc::new(ClipboardService::new(History::memory()));
    service
        .ingest(Payload::new("text/plain;charset=utf-8", b"shared-secret-note".to_vec()).unwrap());
    let settings = ClipboardSettings {
        persist_history: true,
        max_entries: 100,
        ..ClipboardSettings::default()
    };
    service
        .apply_settings(&history_path, &settings, &provider)
        .await;
    let snap = service.snapshot();
    assert_eq!(snap.entry_count, 1);
    assert!(
        snap.entries[0].pinned,
        "restored pin must survive startup merge"
    );
    assert_eq!(snap.entries[0].tag, Some(ClipboardTag::Purple));
    assert_eq!(snap.entries[0].title.as_deref(), Some("Saved title"));

    // Verify update_text under tight byte budget evicts OTHER entries rather than itself.
    let mut tight = History::memory();
    let filler = "a".repeat(512 * 1024);
    let max_chunks = MAX_HISTORY_BYTES / filler.len();
    for i in 0..max_chunks {
        let mut body = format!("{i:08}-");
        body.push_str(&filler[..filler.len() - 9]);
        tight
            .capture(Payload::new("text/plain;charset=utf-8", body.into_bytes()).unwrap())
            .unwrap();
    }
    let oldest_id = tight.entries().last().unwrap().id;
    let updated_body = format!("edited-{}", "b".repeat(600 * 1024));
    tight
        .update_text(oldest_id, updated_body.clone())
        .expect("update_text must evict other entries instead of self-evicting");
    let updated_entry = tight
        .entry(oldest_id)
        .expect("updated entry must remain present");
    assert_eq!(updated_entry.payload.decode_text(), updated_body);
}

#[test]
fn focus_tracking_waits_for_baseline_suppresses_reoffers_and_consumes_file_fallback_once() {
    let base = std::time::Instant::now();
    let gate = PrivacyGate::new(&["org.keepassxc.KeePassXC".to_owned()]);
    gate.enable_focus_tracking();

    // Before baseline_ready is reported, excluded_apps causes fail-closed blocking.
    assert!(gate.begin_selection_at(base).blocked);

    // Baseline arrives with KeePassXC focused -> still blocked.
    gate.on_focus_snapshot_at(Some("org.keepassxc.KeePassXC".to_owned()), true, base);
    assert!(gate.begin_selection_at(base).blocked);

    // Switching away starts the grace window; after grace expires, capture is allowed.
    gate.on_focus_snapshot_at(Some("ghostty".to_owned()), true, base);
    assert!(gate.begin_selection_at(base).blocked);
    let after_grace = base + EXCLUDED_APP_GRACE + std::time::Duration::from_millis(1);
    assert!(!gate.begin_selection_at(after_grace).blocked);

    // Fingerprinting a blocked selection prevents re-ingesting identical bytes after resuming.
    gate.set_incognito(true);
    let secret = Payload::new("text/plain;charset=utf-8", b"secret-token".to_vec()).unwrap();
    let blocked_start = gate.begin_selection_at(after_grace);
    assert!(blocked_start.blocked);
    assert_eq!(
        gate.evaluate_completion_at(blocked_start.privacy_generation, &secret, after_grace),
        SelectionDecision::SuppressPrivate
    );
    gate.set_incognito(false);
    let resumed_start = gate.begin_selection_at(after_grace);
    assert!(!resumed_start.blocked);
    assert_eq!(
        gate.evaluate_completion_at(resumed_start.privacy_generation, &secret, after_grace),
        SelectionDecision::SuppressPrivate,
        "re-offering identical paused content after resuming must stay suppressed"
    );

    // File copy sets a one-shot fallback fingerprint: first plain-text path copy is suppressed,
    // second intentional plain-text copy of the same paths is admitted.
    let files = Payload::new(
        "text/uri-list",
        b"file:///tmp/a.txt\r\nfile:///tmp/b.txt\r\n".to_vec(),
    )
    .unwrap();
    let s1 = gate.begin_selection_at(after_grace);
    assert_eq!(
        gate.evaluate_completion_at(s1.privacy_generation, &files, after_grace),
        SelectionDecision::Allow
    );
    let fallback_text = Payload::new(
        "text/plain;charset=utf-8",
        b"/tmp/a.txt\n/tmp/b.txt".to_vec(),
    )
    .unwrap();
    let s2 = gate.begin_selection_at(after_grace);
    assert_eq!(
        gate.evaluate_completion_at(s2.privacy_generation, &fallback_text, after_grace),
        SelectionDecision::SuppressFileFallback
    );
    let s3 = gate.begin_selection_at(after_grace);
    assert_eq!(
        gate.evaluate_completion_at(s3.privacy_generation, &fallback_text, after_grace),
        SelectionDecision::Allow,
        "second intentional copy of the same plain-text paths must succeed"
    );
}
