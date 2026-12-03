use std::ffi::OsStr;
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use tempfile::{TempDir, tempdir};
use z_shell_config::ShellPaths;
use z_shell_plugins::registry::{OfflinePolicy, PluginManager};

const PLUGIN_ID: &str = "example/git-plugin";
const MANIFEST: &str = r#"
id = "example/git-plugin"
name = "Git Plugin"
version = "1.0.0"
plugin_api = 1

[[service]]
id = "worker"
entry = "src/worker.ts"
"#;
const FIRST_WORKER: &str = "// $Format:%H$\n";
const SECOND_WORKER: &str = "export const worker = 2;\n";

fn git<I, S>(cwd: &Path, args: I) -> String
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = Command::new("git")
        .current_dir(cwd)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
        ])
        .args(args)
        .output()
        .expect("run git against test fixture");
    assert!(
        output.status.success(),
        "git failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .expect("UTF-8 git output")
        .trim()
        .to_owned()
}

fn init_bare_and_work(root: &Path, bare_name: &str, work_name: &str) -> (String, PathBuf) {
    let url = root.join(bare_name).into_os_string().into_string().unwrap();
    git(
        root,
        [
            "init",
            "--bare",
            "--template=",
            "--initial-branch=main",
            &url,
        ],
    );
    let work = root.join(work_name);
    git(
        root,
        ["init", "--template=", "--initial-branch=main", work_name],
    );
    git(&work, ["config", "user.name", "Plugin Test"]);
    git(&work, ["config", "user.email", "plugin@example.invalid"]);
    git(&work, ["remote", "add", "origin", &url]);
    (url, work)
}

fn commit_and_push(work: &Path, msg: &str) -> String {
    git(work, ["add", "--all"]);
    git(work, ["commit", "-m", msg]);
    git(work, ["push", "origin", "main"]);
    git(work, ["rev-parse", "HEAD"])
}

struct Fixture {
    temp: TempDir,
    work: PathBuf,
    url: String,
    manager: PluginManager,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempdir().expect("tempdir");
        let canonical = fs::canonicalize(temp.path()).expect("canonicalize");
        let root = canonical.as_path();
        let (url, work) = init_bare_and_work(root, "remote.git", "work");
        fs::create_dir(work.join("src")).unwrap();
        fs::write(work.join("plugin.toml"), MANIFEST).unwrap();
        fs::write(work.join("src/worker.ts"), FIRST_WORKER).unwrap();
        symlink("src/worker.ts", work.join("alias.ts")).unwrap();
        fs::write(
            work.join(".gitattributes"),
            "plugin.toml export-ignore\nsrc/worker.ts export-subst\n",
        )
        .unwrap();
        let paths = ShellPaths::from_roots(
            root.join("config"),
            root.join("state"),
            root.join("runtime"),
            root.join("runtime/bus.sock"),
        );
        Self {
            temp,
            work,
            url,
            manager: PluginManager::new(paths),
        }
    }

    fn commit(&self) -> String {
        commit_and_push(&self.work, "plugin revision")
    }

    fn plugins_dir(&self) -> PathBuf {
        self.work.parent().unwrap().join("state/plugins")
    }

    fn registry(&self) -> Value {
        serde_json::from_slice(&fs::read(self.plugins_dir().join("registry.json")).unwrap())
            .unwrap()
    }

    fn assert_source(&self, ref_name: &str, rev: &str, digest: &str) -> PathBuf {
        let bundle_path = self
            .plugins_dir()
            .join("bundles/example__git-plugin")
            .join(digest.replace(':', "_"));
        assert_eq!(
            self.registry()["plugins"][PLUGIN_ID]["source"],
            serde_json::json!({
                "kind": "git",
                "url": self.url,
                "ref_name": ref_name,
                "rev": rev,
                "bundle_path": bundle_path,
            })
        );
        assert!(
            !bundle_path.join(".git").exists(),
            "bundle must not be a checkout"
        );
        assert_eq!(
            fs::metadata(&bundle_path).unwrap().permissions().mode() & 0o777,
            0o500
        );
        bundle_path
    }
}

#[test]
fn git_source_pins_raw_tree_and_only_advances_on_online_sync() {
    let fixture = Fixture::new();
    let first = fixture.commit();
    assert!(
        fixture
            .manager
            .add_git(&fixture.url, "HEAD", OfflinePolicy::Offline)
            .is_err()
    );
    assert!(!fixture.plugins_dir().join("git-cache").exists());

    let cwd = std::env::current_dir().unwrap();
    let relative = std::iter::repeat_n("..", cwd.components().count() - 1)
        .collect::<PathBuf>()
        .join(Path::new(&fixture.url).strip_prefix("/").unwrap());
    let installed = fixture
        .manager
        .add_git(relative.to_str().unwrap(), "HEAD", OfflinePolicy::Online)
        .unwrap();
    assert_eq!(installed.id.as_str(), PLUGIN_ID);
    let first_root = fixture.assert_source("HEAD", &first, &installed.content_digest);
    assert_eq!(
        fs::read_to_string(first_root.join("src/worker.ts")).unwrap(),
        FIRST_WORKER
    );
    assert_eq!(
        fs::read_to_string(first_root.join("plugin.toml")).unwrap(),
        MANIFEST
    );
    assert_eq!(
        fs::read_link(first_root.join("alias.ts")).unwrap(),
        Path::new("src/worker.ts")
    );

    fs::write(fixture.work.join("src/worker.ts"), SECOND_WORKER).unwrap();
    let second = fixture.commit();
    assert!(
        fixture
            .manager
            .sync(&installed.id, OfflinePolicy::Offline)
            .is_err()
    );
    assert_eq!(
        fixture.assert_source("HEAD", &first, &installed.content_digest),
        first_root
    );

    let synced = fixture
        .manager
        .sync(&installed.id, OfflinePolicy::Online)
        .unwrap();
    assert_ne!(synced.content_digest, installed.content_digest);
    let second_root = fixture.assert_source("HEAD", &second, &synced.content_digest);
    assert_eq!(
        fs::read_to_string(second_root.join("src/worker.ts")).unwrap(),
        SECOND_WORKER
    );
    assert_eq!(
        fs::read_to_string(first_root.join("src/worker.ts")).unwrap(),
        FIRST_WORKER
    );

    // Escaping symlink or plugin ID rename in upstream commit must fail sync without moving pinned rev.
    let outside = fixture.temp.path().join("outside.ts");
    fs::write(&outside, "outside plugin").unwrap();
    symlink(outside, fixture.work.join("src/unsafe-link")).unwrap();
    fixture.commit();
    assert!(
        fixture
            .manager
            .sync(&installed.id, OfflinePolicy::Online)
            .is_err()
    );
    assert_eq!(
        fixture.assert_source("HEAD", &second, &synced.content_digest),
        second_root
    );

    fs::remove_file(fixture.work.join("src/unsafe-link")).unwrap();
    fs::write(
        fixture.work.join("plugin.toml"),
        MANIFEST.replace(PLUGIN_ID, "example/renamed"),
    )
    .unwrap();
    fixture.commit();
    assert!(
        fixture
            .manager
            .sync(&installed.id, OfflinePolicy::Online)
            .is_err()
    );
    assert_eq!(
        fixture.assert_source("HEAD", &second, &synced.content_digest),
        second_root
    );
    assert!(
        !fixture
            .plugins_dir()
            .join("bundles/example__renamed")
            .exists()
    );
}

#[test]
fn git_monorepo_subdir_exports_only_subtree_and_blocks_escape_symlinks() {
    let fixture = Fixture::new();
    let (mono_url, mono_work) = init_bare_and_work(fixture.temp.path(), "mono-remote.git", "mono");
    fs::create_dir_all(mono_work.join("plugins/demo/src")).unwrap();
    fs::write(mono_work.join("README.md"), "repo root secret").unwrap();
    fs::write(
        mono_work.join("plugins/demo/plugin.toml"),
        MANIFEST.replace(PLUGIN_ID, "example/mono-demo"),
    )
    .unwrap();
    fs::write(mono_work.join("plugins/demo/src/worker.ts"), FIRST_WORKER).unwrap();
    let rev = commit_and_push(&mono_work, "mono init");

    for bad in ["../escape", "/abs", ".git", "plugins//demo"] {
        assert!(
            fixture
                .manager
                .add_git_subdir(&mono_url, "main", bad, OfflinePolicy::Online)
                .is_err(),
            "expected invalid subdir error for {bad:?}"
        );
    }

    let summary = fixture
        .manager
        .add_git_subdir(&mono_url, "main", "plugins/demo", OfflinePolicy::Online)
        .unwrap();
    assert_eq!(summary.id.as_str(), "example/mono-demo");
    let bundle = fixture
        .plugins_dir()
        .join("bundles/example__mono-demo")
        .join(summary.content_digest.replace(':', "_"));
    assert!(bundle.join("plugin.toml").is_file() && !bundle.join("README.md").exists());

    fs::write(mono_work.join("sibling.ts"), "outside subtree").unwrap();
    symlink("../../sibling.ts", mono_work.join("plugins/demo/escape.ts")).unwrap();
    commit_and_push(&mono_work, "escape symlink");
    assert!(
        fixture
            .manager
            .sync(&summary.id, OfflinePolicy::Online)
            .is_err()
    );

    let src = &fixture.registry()["plugins"]["example/mono-demo"]["source"];
    assert_eq!(src["rev"], rev);
    assert_eq!(src["subdir"], "plugins/demo");
}

#[test]
fn git_source_resolves_branches_annotated_tags_full_refs_and_commit_ids() {
    let fixture = Fixture::new();
    let first = fixture.commit();
    git(
        &fixture.work,
        ["tag", "-a", "fixture", "-m", "annotated tag"],
    );
    git(&fixture.work, ["push", "origin", "refs/tags/fixture"]);
    fs::write(fixture.work.join("src/worker.ts"), SECOND_WORKER).unwrap();
    let second = fixture.commit();

    for (i, (ref_name, rev)) in [
        ("main", second.as_str()),
        ("refs/heads/main", second.as_str()),
        ("fixture", first.as_str()),
        ("refs/tags/fixture", first.as_str()),
        (first.as_str(), first.as_str()),
    ]
    .into_iter()
    .enumerate()
    {
        let state = fixture.temp.path().join(format!("ref-{i}"));
        let paths = ShellPaths::from_roots(
            state.join("config"),
            state.clone(),
            state.join("runtime"),
            state.join("runtime/bus.sock"),
        );
        let summary = PluginManager::new(paths)
            .add_git(&fixture.url, ref_name, OfflinePolicy::Online)
            .unwrap_or_else(|e| panic!("install {ref_name}: {e}"));
        assert_eq!(summary.id.as_str(), PLUGIN_ID);
        let registry: Value =
            serde_json::from_slice(&fs::read(state.join("plugins/registry.json")).unwrap())
                .unwrap();
        assert_eq!(registry["plugins"][PLUGIN_ID]["source"]["rev"], rev);
    }
}
