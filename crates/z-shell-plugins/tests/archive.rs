use flate2::Compression;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use tar::{Builder, EntryType, Header};
use tempfile::tempdir;
use z_shell_plugins::archive::{ArchiveError, unpack_archive_bundle};
use z_shell_plugins::bundle::remove_bundle_tree;
use z_shell_plugins::digest::content_digest;
use z_shell_plugins::registry::OfflinePolicy;

fn sha256_file(path: &Path) -> String {
    format!("sha256:{:x}", Sha256::digest(fs::read(path).unwrap()))
}

fn write_tar<W: Write>(writer: W, files: &[(&str, &[u8])]) {
    let mut builder = Builder::new(writer);
    for (path, content) in files {
        let mut header = Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder.append_data(&mut header, path, *content).unwrap();
    }
    builder.finish().unwrap();
}

fn build_valid_v2_files() -> Vec<(String, Vec<u8>)> {
    let worker = b"export default { setup() {} };\n".to_vec();
    let worker_digest = format!("sha256:{:x}", Sha256::digest(&worker));
    let build_manifest = serde_json::to_vec(&serde_json::json!({
        "schema_version": 1,
        "shared_runtime_abi": "1.0",
        "files": { "dist/entries/worker.mjs": worker_digest }
    }))
    .unwrap();
    let manifest = br#"
id = "acme/archive-demo"
name = "Archive Demo"
version = "1.0.0"
plugin_api = 2
[build]
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"
[[service]]
id = "worker"
bundle = "dist/entries/worker.mjs"
"#;
    vec![
        ("plugin.toml".into(), manifest.to_vec()),
        ("dist/entries/worker.mjs".into(), worker),
        ("dist/manifest.build.json".into(), build_manifest),
    ]
}

#[test]
fn unpacks_valid_tar_gz_and_tar_zst_into_readonly_bundles() {
    let dir = tempdir().unwrap();
    let files = build_valid_v2_files();
    let refs: Vec<(&str, &[u8])> = files
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_slice()))
        .collect();

    let tgz_path = dir.path().join("plugin.tar.gz");
    write_tar(
        GzEncoder::new(File::create(&tgz_path).unwrap(), Compression::default()),
        &refs,
    );
    let state_gz = dir.path().join("state-gz");
    let unpacked_gz = unpack_archive_bundle(
        &state_gz.join("staging"),
        &state_gz.join("bundles"),
        tgz_path.to_str().unwrap(),
        &sha256_file(&tgz_path),
        OfflinePolicy::Offline,
    )
    .unwrap();
    assert_eq!(unpacked_gz.manifest.id.as_str(), "acme/archive-demo");
    assert_eq!(
        fs::metadata(&unpacked_gz.bundle_root)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o500
    );
    assert_eq!(
        fs::metadata(unpacked_gz.bundle_root.join("plugin.toml"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o400
    );
    assert_eq!(
        content_digest(&unpacked_gz.bundle_root).unwrap(),
        unpacked_gz.content_digest
    );
    remove_bundle_tree(&unpacked_gz.bundle_root).unwrap();
    assert!(!unpacked_gz.bundle_root.exists());

    let tzst_path = dir.path().join("plugin.tar.zst");
    let zst = zstd::stream::Encoder::new(File::create(&tzst_path).unwrap(), 3).unwrap();
    write_tar(zst.auto_finish(), &refs);
    let state_zst = dir.path().join("state-zst");
    let unpacked_zst = unpack_archive_bundle(
        &state_zst.join("staging"),
        &state_zst.join("bundles"),
        tzst_path.to_str().unwrap(),
        &sha256_file(&tzst_path),
        OfflinePolicy::Offline,
    )
    .unwrap();
    assert_eq!(unpacked_zst.content_digest, unpacked_gz.content_digest);
}

#[test]
fn rejects_digest_mismatch_zip_slip_symlinks_qjsb_setuid_and_offline_remote_url() {
    let dir = tempdir().unwrap();
    let state = dir.path().join("state");
    let unpack = |url: &str, sha: &str, policy: OfflinePolicy| {
        unpack_archive_bundle(
            &state.join("staging"),
            &state.join("bundles"),
            url,
            sha,
            policy,
        )
    };
    let files = build_valid_v2_files();
    let refs: Vec<(&str, &[u8])> = files
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_slice()))
        .collect();

    let tgz_path = dir.path().join("valid.tar.gz");
    write_tar(
        GzEncoder::new(File::create(&tgz_path).unwrap(), Compression::default()),
        &refs,
    );

    assert!(matches!(
        unpack(
            tgz_path.to_str().unwrap(),
            "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            OfflinePolicy::Online,
        )
        .unwrap_err(),
        ArchiveError::ArchiveDigestMismatch { .. }
    ));
    assert!(matches!(
        unpack(
            "https://plugins.example.invalid/demo.tar.zst",
            &sha256_file(&tgz_path),
            OfflinePolicy::Offline,
        )
        .unwrap_err(),
        ArchiveError::Offline
    ));

    let make_custom_tar = |name: &str, build: &dyn Fn(&mut Builder<GzEncoder<File>>)| {
        let path = dir.path().join(name);
        let mut builder = Builder::new(GzEncoder::new(
            File::create(&path).unwrap(),
            Compression::default(),
        ));
        build(&mut builder);
        builder.into_inner().unwrap().finish().unwrap();
        let sha = sha256_file(&path);
        assert!(
            unpack(path.to_str().unwrap(), &sha, OfflinePolicy::Online).is_err(),
            "{name}"
        );
    };

    // Zip-slip (../evil.txt)
    make_custom_tar("slip.tar.gz", &|b| {
        let mut h = Header::new_gnu();
        h.set_size(4);
        h.set_mode(0o644);
        h.as_gnu_mut().unwrap().name[..11].copy_from_slice(b"../evil.txt");
        h.set_cksum();
        b.append(&h, &b"evil"[..]).unwrap();
    });

    // Symlink entry
    make_custom_tar("sym.tar.gz", &|b| {
        let mut h = Header::new_gnu();
        h.set_entry_type(EntryType::Symlink);
        h.set_size(0);
        h.set_mode(0o777);
        b.append_link(&mut h, "alias.mjs", "dist/entries/worker.mjs")
            .unwrap();
    });

    // Setuid permission bit
    make_custom_tar("suid.tar.gz", &|b| {
        let mut h = Header::new_gnu();
        h.set_size(1);
        h.set_mode(0o4755);
        h.set_cksum();
        b.append_data(&mut h, "bin.sh", &b"x"[..]).unwrap();
    });

    // .ibc, .qjsb, .v8bc, and .zv8r bytecode entries inside valid v2 archives
    for (name, rel, magic) in [
        ("ibc.tar.gz", "dist/entries/bad.ibc", b"ZGIB".as_slice()),
        ("qjsb.tar.gz", "dist/entries/bad.qjsb", b"ZSQB".as_slice()),
        ("v8bc.tar.gz", "dist/entries/bad.v8bc", b"ZGV8".as_slice()),
        ("zv8r.tar.gz", "dist/entries/bad.zv8r", b"ZGV8".as_slice()),
    ] {
        let mut bc_files = files.clone();
        bc_files.push((rel.into(), magic.to_vec()));
        let bc_refs: Vec<(&str, &[u8])> = bc_files
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_slice()))
            .collect();
        let bc_path = dir.path().join(name);
        write_tar(
            GzEncoder::new(File::create(&bc_path).unwrap(), Compression::default()),
            &bc_refs,
        );
        assert!(
            unpack(
                bc_path.to_str().unwrap(),
                &sha256_file(&bc_path),
                OfflinePolicy::Online
            )
            .is_err(),
            "expected bytecode archive {name} to fail"
        );
    }
}
