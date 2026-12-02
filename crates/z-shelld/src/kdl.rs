//! Capability-gated access to shipped KDL configuration targets.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions, Permissions};
use std::io::{self, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kdl::{KdlDocument, KdlEntry, KdlIdentifier, KdlNode, KdlValue};
use rustix::fs::inotify::{self, CreateFlags, ReadFlags, WatchFlags};
use rustix::fs::{
    AtFlags, CWD, FlockOperation, Mode, OFlags, ResolveFlags, fcntl_getfl, fcntl_setfl, flock,
    mkdirat, openat2, unlinkat,
};
use rustix::io::Errno;
use rustix::process::{Pid, Signal, kill_process_group};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::unix::AsyncFd;
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use z_shell_bus::{BusHub, CommandHandler, UpdateKind};
use z_shell_config::ShellPaths;
use z_shell_protocol::{CommandInvokeResult, ErrorCode, MAX_FRAME_BYTES, PluginId, RpcError};

use crate::plugins::PluginService;

const MAX_DEPTH: usize = 16;
const MAX_FILES: usize = 64;
const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_TOTAL_BYTES: usize = 1024 * 1024;
const MAX_SYMLINKS: usize = 40;
const WATCH_DEBOUNCE: Duration = Duration::from_millis(60);
const WATCH_MAX_WAIT: Duration = Duration::from_millis(250);
const MANAGED_DIR: &str = "z-shell";
const ENTRYPOINT: &str = "z-shell.kdl";
const MANAGED_HEADER: &str = "// Managed by z-shell\n";
const TEMP_PREFIX: &str = ".z-shell-";
const MAX_STAGES: usize = 32;
const MAX_VALIDATORS: usize = 4;
const VALIDATOR_TIMEOUT: Duration = Duration::from_secs(5);
const VALIDATOR_POLL: Duration = Duration::from_millis(10);
const MAX_DIAGNOSTICS: usize = 16 * 1024;

/// Daemon-owned overrides for a trusted profile, never read from a Bus request.
#[derive(Debug, Clone)]
pub(crate) struct TargetOverride {
    /// Explicit configuration root.
    pub(crate) root: PathBuf,
    /// Explicit standalone validator program.
    pub(crate) validator: PathBuf,
}

struct Profile {
    slug: &'static str,
    root_env: &'static str,
    default_root: &'static str,
    validator: &'static str,
    validator_args: &'static [&'static str],
    fragments: &'static [Fragment],
}

const PROFILES: &[Profile] = &[Profile {
    slug: "niri",
    root_env: "NIRI_CONFIG",
    default_root: "niri/config.kdl",
    validator: "niri",
    validator_args: &["validate", "-c"],
    fragments: &[
        Fragment {
            id: "entrypoint",
            path: ENTRYPOINT,
        },
        Fragment {
            id: "theme",
            path: "z-shell/theme.kdl",
        },
        Fragment {
            id: "rules",
            path: "z-shell/rules.kdl",
        },
        Fragment {
            id: "outputs",
            path: "z-shell/outputs.kdl",
        },
        Fragment {
            id: "input",
            path: "z-shell/input.kdl",
        },
        Fragment {
            id: "binds",
            path: "z-shell/binds.kdl",
        },
    ],
}];

impl Profile {
    fn resolve(
        &self,
        paths: &ShellPaths,
        override_: Option<TargetOverride>,
    ) -> Option<TargetOverride> {
        if override_.is_some() {
            return override_;
        }
        let env_path = |name| {
            std::env::var_os(name)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        let root = env_path(self.root_env)
            .and_then(|path| path.canonicalize().ok())
            .filter(|path| path.is_file())
            .or_else(|| {
                paths
                    .config_dir()
                    .parent()
                    .filter(|dir| !dir.as_os_str().is_empty())
                    .map(Path::to_path_buf)
                    .or_else(|| env_path("XDG_CONFIG_HOME"))
                    .or_else(|| env_path("HOME").map(|home| home.join(".config")))
                    .map(|home| home.join(self.default_root))
            })?;
        Some(TargetOverride {
            root,
            validator: PathBuf::from(self.validator),
        })
    }
}

#[derive(Deserialize, PartialEq, Eq)]
struct Scope {
    plugin_id: PluginId,
    content_digest: String,
    target: String,
}

#[derive(Clone, Copy)]
enum Operation {
    Read,
    Stage,
    Commit,
    Rollback,
}

impl Operation {
    fn authorize(self, plugins: &PluginService, scope: &Scope) -> Result<(), RpcError> {
        let permissions =
            plugins.approved_bus_permissions(&scope.plugin_id, &scope.content_digest)?;
        if !permissions.is_some_and(|bus| match self {
            Self::Read => bus.kdl_read.contains(&scope.target),
            _ => bus.kdl_manage.contains(&scope.target),
        }) {
            return Err(RpcError::new(
                ErrorCode::PermissionDenied,
                "KDL target is not approved for this plugin",
            ));
        }
        Ok(())
    }
}

/// Registers the KDL commands and publishes one source baseline per configured target.
pub(crate) fn install(
    hub: &BusHub,
    plugins: &Arc<PluginService>,
    paths: &ShellPaths,
    mut overrides: BTreeMap<String, TargetOverride>,
) -> Watchers {
    let targets: Arc<BTreeMap<_, _>> = Arc::new(
        PROFILES
            .iter()
            .filter_map(|profile| {
                let config = profile.resolve(paths, overrides.remove(profile.slug))?;
                let target = Arc::new(Target::new(profile, config, paths.runtime_dir().to_owned()));
                target.refresh(hub, UpdateKind::SourceBaseline);
                Some((profile.slug, target))
            })
            .collect(),
    );
    let watchers = Watchers {
        targets: targets.values().cloned().collect(),
        tasks: Vec::new(),
    };
    for (name, operation) in [
        ("kdl.read", Operation::Read),
        ("kdl.dropin.stage", Operation::Stage),
        ("kdl.dropin.commit", Operation::Commit),
        ("kdl.dropin.rollback", Operation::Rollback),
    ] {
        let plugins = Arc::downgrade(plugins);
        let targets = Arc::clone(&targets);
        let handler: CommandHandler = Arc::new(move |mut call| {
            let targets = Arc::clone(&targets);
            let plugins = plugins.clone();
            Box::pin(async move {
                crate::require_host_role(&call, name)?;
                let payload = call.params.payload.take().unwrap_or(Value::Null);
                let scope = Scope::deserialize(&payload)
                    .map_err(|_| RpcError::new(ErrorCode::InvalidParams, "invalid KDL scope"))?;
                tokio::task::spawn_blocking(move || {
                    let plugins = plugins.upgrade().ok_or_else(|| {
                        RpcError::new(ErrorCode::Internal, "plugin registry is shut down")
                    })?;
                    operation.authorize(&plugins, &scope)?;
                    let target = targets.get(scope.target.as_str()).ok_or_else(|| {
                        RpcError::new(ErrorCode::InvalidParams, "unknown KDL target")
                    })?;
                    let flow = DropinCall {
                        owner: Owner {
                            client_id: call.caller.client_id,
                            scope,
                        },
                        hub: &call.hub,
                        plugins: &plugins,
                    };
                    let data = match operation {
                        Operation::Read => target.read(&call.hub)?,
                        Operation::Stage => target.stage(flow, decode_params(payload)?)?,
                        Operation::Commit => target.commit(&flow, decode_params(payload)?)?,
                        Operation::Rollback => target.rollback(&flow, decode_params(payload)?)?,
                    };
                    Ok(CommandInvokeResult {
                        message: None,
                        data: Some(data),
                    })
                })
                .await
                .map_err(|_| RpcError::new(ErrorCode::Internal, "KDL operation did not complete"))?
            })
        });
        hub.register_core_command(crate::cmd(name), "Access an approved KDL target", handler);
    }
    watchers
}

struct Target {
    profile: &'static Profile,
    topic: z_shell_protocol::TopicName,
    root: PathBuf,
    validator: PathBuf,
    runtime_dir: PathBuf,
    validators: Semaphore,
    dropins: Mutex<Dropins>,
    observed: Mutex<Observed>,
}

struct Observed {
    revision: u64,
    fingerprint: Option<[u8; 32]>,
    user_revision: u64,
    user_fingerprint: Option<[u8; 32]>,
    inotify: Option<OwnedFd>,
    watches: BTreeSet<i32>,
}

impl Target {
    fn new(profile: &'static Profile, config: TargetOverride, runtime_dir: PathBuf) -> Self {
        let inotify = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK)
            .inspect_err(
                |error| tracing::warn!(target = profile.slug, %error, "cannot watch KDL target"),
            )
            .ok();
        let validator =
            if config.validator.components().count() > 1 || config.validator.starts_with(".") {
                std::path::absolute(&config.validator).unwrap_or(config.validator)
            } else {
                config.validator
            };
        Self {
            profile,
            topic: crate::topic(&format!("kdl.{}.changed", profile.slug)),
            root: resolved_root(config.root),
            validator,
            runtime_dir: std::path::absolute(&runtime_dir).unwrap_or(runtime_dir),
            validators: Semaphore::new(MAX_VALIDATORS),
            dropins: Mutex::new(Dropins::default()),
            observed: Mutex::new(Observed {
                revision: 0,
                fingerprint: None,
                user_revision: 0,
                user_fingerprint: None,
                inotify,
                watches: BTreeSet::new(),
            }),
        }
    }

    fn read(&self, hub: &BusHub) -> Result<Value, RpcError> {
        let (graph, revision, user_revision) = self.refresh(hub, UpdateKind::Live);
        graph.into_response(&self.root, revision, user_revision)
    }

    fn refresh(&self, hub: &BusHub, kind: UpdateKind) -> (Graph, u64, u64) {
        let mut observed = self.observed.lock().expect("KDL observation lock poisoned");
        let mut scanner = Scanner {
            watch: observed.inotify.as_ref(),
            watches: BTreeSet::new(),
            fingerprint: Sha256::new(),
            user_fingerprint: Sha256::new(),
            indices: BTreeMap::new(),
            stack: Vec::new(),
            total: 0,
            expanded: 0,
            graph: Graph::default(),
        };
        scanner.graph.error = scanner.scan(&self.root).err();
        let Scanner {
            graph,
            watches,
            mut fingerprint,
            user_fingerprint,
            ..
        } = scanner;
        let stale = std::mem::replace(&mut observed.watches, watches);
        if let Some(fd) = &observed.inotify {
            for wd in stale.difference(&observed.watches) {
                let _ = inotify::remove_watch(fd, *wd);
            }
        }
        if let Some(error) = &graph.error {
            match error {
                GraphError::Syntax(error) => fingerprint.update(error),
                GraphError::Include(error) => {
                    fingerprint.update(&error.message);
                    if let Some(reason) =
                        error.data.as_ref().and_then(|data| data["reason"].as_str())
                    {
                        fingerprint.update(reason);
                    }
                }
            }
        }
        // Managed bytes are not user edits when correlating a compositor reload.
        let user_fingerprint = user_fingerprint.finalize().into();
        if observed.user_fingerprint != Some(user_fingerprint) {
            observed.user_fingerprint = Some(user_fingerprint);
            observed.user_revision += 1;
        }
        let fingerprint = fingerprint.finalize().into();
        if observed.fingerprint != Some(fingerprint) {
            observed.fingerprint = Some(fingerprint);
            observed.revision += 1;
            hub.publish_core_topic(
                self.topic.clone(),
                json!({
                    "revision": observed.revision, "valid": graph.error.is_none(),
                }),
                kind,
            );
        }
        (graph, observed.revision, observed.user_revision)
    }
}

// Pin existing dotfile symlinks at startup, including a symlinked config home.
// Keep missing suffix components so a fresh install still has a target.
fn resolved_root(root: PathBuf) -> PathBuf {
    let root = std::path::absolute(&root).unwrap_or(root);
    for ancestor in root.ancestors() {
        if let Ok(path) = fs::canonicalize(ancestor)
            && let Ok(suffix) = root.strip_prefix(ancestor)
        {
            return if suffix.as_os_str().is_empty() {
                path
            } else {
                path.join(suffix)
            };
        }
    }
    root
}

/// Owns the inotify tasks for one daemon instance.
pub(crate) struct Watchers {
    targets: Vec<Arc<Target>>,
    tasks: Vec<JoinHandle<()>>,
}

impl Watchers {
    /// Starts debounced refreshes once the daemon enters its Tokio runtime.
    pub(crate) fn start(&mut self, hub: &BusHub) {
        for target in &self.targets {
            let observed = target
                .observed
                .lock()
                .expect("KDL observation lock poisoned");
            let Some(fd) = observed.inotify.as_ref().and_then(|fd| fd.try_clone().ok()) else {
                continue;
            };
            // SAFETY: AsyncFd owns the descriptor until deregistration and its raw fd is stable.
            let Ok(fd) = (unsafe { AsyncFd::register(fd) }) else {
                continue;
            };
            self.tasks.push(tokio::spawn(watch_target(
                fd,
                Arc::clone(target),
                hub.clone(),
            )));
        }
    }
}

impl Drop for Watchers {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

async fn watch_target(fd: AsyncFd<OwnedFd>, target: Arc<Target>, hub: BusHub) {
    let mut deadline = None;
    let mut first = None;
    let mut buf = [MaybeUninit::uninit(); 4096];
    loop {
        let timer = async {
            if let Some(deadline) = deadline {
                tokio::time::sleep_until(deadline).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            biased;
            () = timer => {
                deadline = None;
                first = None;
                let target = Arc::clone(&target);
                let hub = hub.clone();
                if tokio::task::spawn_blocking(move || {
                    target.refresh(&hub, UpdateKind::Live);
                }).await.is_err() {
                    return;
                }
            }
            ready = fd.readable() => {
                let Ok(mut ready) = ready else { return };
                let mut reader = inotify::Reader::new(fd.get_ref(), &mut buf);
                let mut changed = false;
                // Yield to the debounce timer even if an editor is continuously saving.
                'drain: for _ in 0..16 {
                    loop {
                        match reader.next() {
                            Ok(event) => {
                                changed |= !event.events().contains(ReadFlags::IGNORED)
                                    && !event.file_name().is_some_and(|name| {
                                        let name = name.to_bytes();
                                        name.starts_with(TEMP_PREFIX.as_bytes()) || name == b".lock"
                                    });
                            }
                            Err(Errno::INTR) => continue,
                            Err(Errno::AGAIN) => {
                                ready.clear_ready();
                                break 'drain;
                            }
                            Err(error) => {
                                tracing::warn!(%error, "KDL inotify read failed");
                                return;
                            }
                        }
                        if reader.is_buffer_empty() { break; }
                    }
                }
                if changed {
                    let now = Instant::now();
                    let start = *first.get_or_insert(now);
                    deadline = Some((now + WATCH_DEBOUNCE).min(start + WATCH_MAX_WAIT));
                }
            }
        }
    }
}

#[derive(Default)]
struct Graph {
    root: String,
    exists: bool,
    documents: Vec<Document>,
    user_nodes: Vec<(usize, usize)>,
    includes: Vec<Edge>,
    error: Option<GraphError>,
}

enum GraphError {
    Syntax(String),
    Include(RpcError),
}

impl From<RpcError> for GraphError {
    fn from(error: RpcError) -> Self {
        Self::Include(error)
    }
}

struct Document {
    path: String,
    managed: bool,
    dialect: Dialect,
    ast: KdlDocument,
    bytes: usize,
}

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Dialect {
    V1,
    V2,
}

#[derive(Serialize)]
struct Edge {
    from: String,
    target: String,
    optional: bool,
    status: IncludeStatus,
    managed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum IncludeStatus {
    Loaded,
    OptionalMissing,
}

struct Scanner<'fd> {
    watch: Option<&'fd OwnedFd>,
    watches: BTreeSet<i32>,
    fingerprint: Sha256,
    user_fingerprint: Sha256,
    indices: BTreeMap<PathBuf, usize>,
    stack: Vec<usize>,
    total: usize,
    expanded: usize,
    graph: Graph,
}

impl Scanner<'_> {
    fn watch_dir(&mut self, path: &Path) {
        let Some(fd) = self.watch else { return };
        let flags = WatchFlags::CREATE
            | WatchFlags::DELETE
            | WatchFlags::CLOSE_WRITE
            | WatchFlags::MOVED_FROM
            | WatchFlags::MOVED_TO
            | WatchFlags::DELETE_SELF
            | WatchFlags::MOVE_SELF
            | WatchFlags::ATTRIB
            | WatchFlags::ONLYDIR;
        for candidate in path.ancestors() {
            if let Ok(dir) = open_config_dir(candidate) {
                // Watch the verified descriptor, not a replaceable lexical parent.
                if let Ok(wd) = inotify::add_watch(fd, fd_path(&dir), flags) {
                    self.watches.insert(wd);
                }
                break;
            }
        }
    }

    fn scan(&mut self, root: &Path) -> Result<(), GraphError> {
        let dir = root
            .parent()
            .ok_or_else(|| invalid("invalid_include", "KDL root has no directory"))?;
        let file = root
            .file_name()
            .ok_or_else(|| invalid("invalid_include", "KDL root has no filename"))?;
        self.graph.root = path_text(Path::new(file))?.to_owned();
        if let Some(parent) = dir.parent() {
            self.watch_dir(parent);
        }
        self.watch_dir(dir);
        let fd = match open_config_dir(dir) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(()),
            Err(error) => {
                return Err(path_error(error, "cannot open KDL configuration directory").into());
            }
        };
        let Some(resolved) = self.resolve(dir, Path::new(file))? else {
            return Ok(());
        };
        self.graph.exists = true;
        self.visit(&fd, dir, &resolved, GraphBranch::User, 0)
    }

    fn resolve(&mut self, dir: &Path, relative: &Path) -> Result<Option<PathBuf>, RpcError> {
        let mut pending = link_components(relative);
        let mut resolved = PathBuf::new();
        let mut links = 0;
        while let Some(part) = pending.pop_front() {
            if part == ".." {
                if !resolved.pop() {
                    return Err(invalid(
                        "path_escape",
                        "KDL symlink leaves the configuration directory",
                    ));
                }
                continue;
            }
            resolved.push(part);
            match fs::read_link(dir.join(&resolved)) {
                Ok(link) => {
                    self.watch_dir(&dir.join(resolved.parent().unwrap_or(Path::new(""))));
                    links += 1;
                    if links > MAX_SYMLINKS {
                        return Err(invalid(
                            "invalid_include",
                            "too many KDL symlink resolutions",
                        ));
                    }
                    resolved.pop();
                    let link = if link.is_absolute() {
                        resolved.clear();
                        link.strip_prefix(dir).map_err(|_| {
                            invalid(
                                "path_escape",
                                "KDL symlink leaves the configuration directory",
                            )
                        })?
                    } else {
                        &link
                    };
                    let mut parts = link_components(link);
                    parts.append(&mut pending);
                    pending = parts;
                }
                Err(error) if error.raw_os_error() == Some(Errno::INVAL.raw_os_error()) => {}
                Err(error) if error.raw_os_error() == Some(Errno::NOENT.raw_os_error()) => {
                    self.watch_dir(&dir.join(resolved.parent().unwrap_or(Path::new(""))));
                    return Ok(None);
                }
                Err(_) => return Err(invalid("invalid_include", "cannot resolve KDL include")),
            }
        }
        self.watch_dir(&dir.join(resolved.parent().unwrap_or(Path::new(""))));
        Ok(Some(resolved))
    }

    fn visit(
        &mut self,
        fd: &File,
        dir: &Path,
        path: &Path,
        branch: GraphBranch,
        depth: usize,
    ) -> Result<(), GraphError> {
        if depth > MAX_DEPTH {
            return Err(include_limit("KDL include depth exceeds 16").into());
        }
        let index = if let Some(&index) = self.indices.get(path) {
            index
        } else {
            self.load(fd, path)?
        };
        if self.stack.contains(&index) {
            return Err(invalid("include_cycle", "KDL include repeats an active ancestor").into());
        }
        self.expanded += self.graph.documents[index].bytes;
        if self.expanded > MAX_TOTAL_BYTES {
            return Err(include_limit("expanded KDL graph exceeds 1 MiB").into());
        }
        self.stack.push(index);
        let result = self.visit_nodes(fd, dir, index, branch, depth);
        self.stack.pop();
        result
    }

    fn load(&mut self, fd: &File, path: &Path) -> Result<usize, GraphError> {
        if self.indices.len() >= MAX_FILES {
            return Err(include_limit("KDL graph exceeds 64 unique files").into());
        }
        let file = openat2(
            fd,
            path,
            OFlags::PATH | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS,
        )
        .map_err(|error| path_error(error, "cannot open KDL document"))?;
        let file = File::from(file);
        if !file.metadata().is_ok_and(|meta| meta.is_file()) {
            return Err(invalid("invalid_include", "KDL document is not a regular file").into());
        }
        let remaining = (MAX_TOTAL_BYTES - self.total).min(MAX_FILE_BYTES);
        let bytes = read_bounded(
            File::open(fd_path(&file))
                .map_err(|_| invalid("invalid_include", "cannot read KDL document"))?,
            remaining,
        )?;
        self.total += bytes.len();
        let name = path_text(path)?;
        let managed = is_managed(path);
        let content_digest = Sha256::digest(&bytes);
        for fingerprint in std::iter::once(&mut self.fingerprint)
            .chain((!managed).then_some(&mut self.user_fingerprint))
        {
            fingerprint.update(name.len().to_le_bytes());
            fingerprint.update(name);
            fingerprint.update(content_digest);
        }
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| GraphError::Syntax(format!("{name}: KDL is not UTF-8")))?;
        let (dialect, ast) =
            parse_document(text).map_err(|error| GraphError::Syntax(format!("{name}: {error}")))?;
        let index = self.graph.documents.len();
        self.graph.documents.push(Document {
            path: name.to_owned(),
            managed,
            dialect,
            ast,
            bytes: bytes.len(),
        });
        self.indices.insert(path.to_owned(), index);
        Ok(index)
    }

    fn visit_nodes(
        &mut self,
        fd: &File,
        dir: &Path,
        index: usize,
        branch: GraphBranch,
        depth: usize,
    ) -> Result<(), GraphError> {
        let branch = if self.graph.documents[index].managed {
            GraphBranch::Managed
        } else {
            branch
        };
        for node_index in 0..self.graph.documents[index].ast.nodes().len() {
            let document = &self.graph.documents[index];
            let node = &document.ast.nodes()[node_index];
            if node.name().value() != "include" {
                if matches!(branch, GraphBranch::User) {
                    self.graph.user_nodes.push((index, node_index));
                }
                continue;
            }
            let include = Include::parse(node)?;
            let optional = include.optional;
            let parent = Path::new(&document.path).parent().unwrap_or(Path::new(""));
            let relative: PathBuf = parent.join(include.path).components().collect();
            let from = document.path.clone();
            let resolved = self.resolve(dir, &relative)?;
            let managed = is_managed(&relative) || resolved.as_deref().is_some_and(is_managed);
            let status = match &resolved {
                Some(_) => IncludeStatus::Loaded,
                None if optional => IncludeStatus::OptionalMissing,
                None => {
                    return Err(
                        invalid("invalid_include", "required KDL include is missing").into(),
                    );
                }
            };
            let target = path_text(&relative)?.to_owned();
            self.graph.includes.push(Edge {
                from,
                target,
                optional,
                status,
                managed,
            });
            if let Some(path) = resolved {
                let branch = if managed {
                    GraphBranch::Managed
                } else {
                    branch
                };
                self.visit(fd, dir, &path, branch, depth + 1)?;
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
enum GraphBranch {
    User,
    Managed,
}

struct Include<'a> {
    path: &'a Path,
    optional: bool,
}

impl<'a> Include<'a> {
    fn parse(node: &'a KdlNode) -> Result<Self, RpcError> {
        let malformed = || {
            invalid(
                "invalid_include",
                "include requires a relative filename and optional boolean",
            )
        };
        if node.children().is_some() || node.ty().is_some() {
            return Err(malformed());
        }
        let mut path = None;
        let mut optional = None;
        for entry in node.entries() {
            if entry.ty().is_some() {
                return Err(malformed());
            }
            match (ident(entry.name()), entry.value()) {
                (None, KdlValue::String(value)) if path.is_none() => path = Some(Path::new(value)),
                (Some("optional"), KdlValue::Bool(value)) if optional.is_none() => {
                    optional = Some(*value)
                }
                _ => return Err(malformed()),
            }
        }
        let path = path
            .filter(|path| !path.as_os_str().is_empty())
            .ok_or_else(malformed)?;
        if path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
            return Err(invalid(
                "path_escape",
                "KDL include leaves the configuration directory",
            ));
        }
        Ok(Self {
            path,
            optional: optional.unwrap_or(false),
        })
    }
}

fn parse_document(text: &str) -> Result<(Dialect, KdlDocument), String> {
    if parser_budget(text, Dialect::V1).is_ok()
        && let Ok(doc) = KdlDocument::parse_v1(text)
    {
        return Ok((Dialect::V1, doc));
    }
    parser_budget(text, Dialect::V2)?;
    KdlDocument::parse(text)
        .map(|doc| (Dialect::V2, doc))
        .map_err(|error| error.to_string())
}

// Both pinned parsers recurse over children, consecutive slashdashes and block
// comment tokens. File size alone doesn't bound their stack usage. Skip literal
// contents here; KDL still owns syntax validation.
fn parser_budget(mut text: &str, dialect: Dialect) -> Result<(), &'static str> {
    const MAX_NESTING: usize = 48;
    const TOO_DEEP: &str = "KDL parser nesting limit exceeded";
    let mut children = 0_usize;
    let mut slashdashes = 0;
    while !text.is_empty() {
        text = text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if let Some(comment) = text.strip_prefix("//") {
            text = comment.find(line_break).map_or("", |end| &comment[end..]);
        } else if let Some(mut comment) = text.strip_prefix("/*") {
            let mut open = 1;
            let mut tokens = 1;
            text = "";
            while let Some(next) = comment.find(['/', '*']) {
                tokens += 1 + usize::from(next != 0);
                if children + slashdashes + tokens > MAX_NESTING {
                    return Err(TOO_DEEP);
                }
                comment = &comment[next..];
                if let Some(rest) = comment.strip_prefix("*/") {
                    open -= 1;
                    if open == 0 {
                        text = rest;
                        break;
                    }
                    comment = rest;
                } else if let Some(rest) = comment.strip_prefix("/*") {
                    open += 1;
                    comment = rest;
                } else {
                    comment = &comment[1..];
                }
            }
        } else if let Some(tail) = text.strip_prefix("/-") {
            slashdashes += 1;
            text = tail;
        } else if let Some(c) = text.chars().next() {
            if let Some(rest) = skip_kdl_string(text, dialect) {
                slashdashes = 0;
                text = rest?;
                continue;
            }
            if c == '{' {
                children += 1;
            } else if c == '}' {
                children = children.saturating_sub(1);
            }
            if children + slashdashes > MAX_NESTING {
                return Err(TOO_DEEP);
            }
            if c != '\\' {
                slashdashes = 0;
            }
            text = &text[c.len_utf8()..];
        }
        if children + slashdashes > MAX_NESTING {
            return Err(TOO_DEEP);
        }
    }
    Ok(())
}

fn line_break(c: char) -> bool {
    matches!(
        c,
        '\r' | '\n' | '\u{0085}' | '\u{000b}' | '\u{000c}' | '\u{2028}' | '\u{2029}'
    )
}

fn skip_kdl_string(text: &str, dialect: Dialect) -> Option<Result<&str, &'static str>> {
    let (prefix, raw) = match (dialect, text.as_bytes().first()?) {
        (_, b'"') => (text, false),
        (Dialect::V1, b'r') => (&text[1..], true),
        (Dialect::V2, b'#') => (text, true),
        _ => return None,
    };
    let hashes = prefix.bytes().take_while(|&byte| byte == b'#').count();
    let opening = &prefix[hashes..];
    let v2 = matches!(dialect, Dialect::V2);
    let quotes = if v2
        && opening
            .strip_prefix("\"\"\"")
            .is_some_and(|tail| tail.starts_with(line_break))
    {
        "\"\"\""
    } else {
        "\""
    };
    let Some(mut body) = opening.strip_prefix(quotes) else {
        return Some(Ok(opening));
    };
    while let Some(next) =
        body.find(|c| c == '"' || (c == '\\' && !raw) || (v2 && quotes.len() == 1 && line_break(c)))
    {
        body = &body[next..];
        if let Some(ending) = body.strip_prefix(quotes)
            && let Some(rest) = ending.strip_prefix(&prefix[..hashes])
        {
            return Some(Ok(rest));
        }
        if let Some(escaped) = body.strip_prefix('\\') {
            body = if v2 && escaped.starts_with(char::is_whitespace) {
                escaped.trim_start_matches(char::is_whitespace)
            } else {
                escaped
                    .chars()
                    .next()
                    .map_or("", |c| &escaped[c.len_utf8()..])
            };
        } else if body.starts_with(line_break) {
            break;
        } else {
            body = &body[1..];
        }
    }
    Some(Err("unterminated KDL string"))
}

fn link_components(path: &Path) -> VecDeque<OsString> {
    path.components()
        .filter_map(|part| match part {
            Component::Normal(name) => Some(name.to_owned()),
            Component::ParentDir => Some(OsString::from("..")),
            _ => None,
        })
        .collect()
}

fn is_managed(path: &Path) -> bool {
    path == Path::new(ENTRYPOINT)
        || (path.parent() == Some(Path::new(MANAGED_DIR))
            && path.extension() == Some(OsStr::new("kdl")))
}

fn path_text(path: &Path) -> Result<&str, RpcError> {
    path.to_str()
        .ok_or_else(|| invalid("invalid_include", "KDL path is not UTF-8"))
}

fn open_config_dir(path: &Path) -> rustix::io::Result<File> {
    openat2(
        CWD,
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::NO_SYMLINKS,
    )
    .map(File::from)
}

fn fd_path(fd: &impl AsRawFd) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", fd.as_raw_fd()))
}

fn read_bounded(file: File, limit: usize) -> Result<Vec<u8>, RpcError> {
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid("invalid_include", "cannot read KDL document"))?;
    if bytes.len() > limit {
        return Err(include_limit("KDL file or aggregate byte limit exceeded"));
    }
    Ok(bytes)
}

fn path_error(error: Errno, message: &'static str) -> RpcError {
    let reason = match error {
        Errno::XDEV | Errno::LOOP => "path_escape",
        _ => "invalid_include",
    };
    invalid(reason, message)
}

fn invalid(reason: &'static str, message: &'static str) -> RpcError {
    RpcError::new(ErrorCode::InvalidParams, message).with_data(json!({ "reason": reason }))
}

fn include_limit(message: &'static str) -> RpcError {
    invalid("include_limit", message)
}

fn ident(value: Option<&KdlIdentifier>) -> Option<&str> {
    value.map(KdlIdentifier::value)
}

impl Graph {
    fn into_response(
        mut self,
        root_path: &Path,
        revision: u64,
        user_revision: u64,
    ) -> Result<Value, RpcError> {
        let error = match self.error.take() {
            Some(GraphError::Include(error)) => return Err(error),
            Some(GraphError::Syntax(error)) => {
                self.user_nodes.clear();
                Some(error)
            }
            None => None,
        };
        let root_path = root_path.to_string_lossy();
        #[derive(Serialize)]
        struct ReadView<'a> {
            root: &'a str,
            root_path: &'a str,
            exists: bool,
            revision: u64,
            user_revision: u64,
            valid: bool,
            error: Option<&'a str>,
            documents: DocumentList<'a>,
            user_nodes: UserNodes<'a>,
            includes: &'a [Edge],
        }
        let mut encoded = ResponseBuffer(Vec::new());
        let view = ReadView {
            root: &self.root,
            root_path: &root_path,
            exists: self.exists,
            revision,
            user_revision,
            valid: error.is_none(),
            error: error.as_deref(),
            documents: DocumentList(&self.documents),
            user_nodes: UserNodes(&self),
            includes: &self.includes,
        };
        serde_json::to_writer(&mut encoded, &view).map_err(|_| {
            RpcError::new(
                ErrorCode::ResourceExhausted,
                "KDL AST exceeds the Bus response budget",
            )
        })?;
        serde_json::from_slice(&encoded.0).map_err(|_| {
            RpcError::new(
                ErrorCode::ResourceExhausted,
                "KDL AST exceeds the Bus nesting budget",
            )
        })
    }
}

// Bound the encoded document and expanded views before constructing the Bus's owned JSON value.
struct ResponseBuffer(Vec<u8>);

impl Write for ResponseBuffer {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        const ENVELOPE_BYTES: usize = 512;
        if self.0.len() + buf.len() > MAX_FRAME_BYTES - ENVELOPE_BYTES {
            return Err(io::Error::other("KDL response too large"));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct DocumentList<'a>(&'a [Document]);

impl Serialize for DocumentList<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct View<'a> {
            path: &'a str,
            managed: bool,
            dialect: Dialect,
            nodes: Nodes<'a>,
        }
        serializer.collect_seq(self.0.iter().map(|doc| View {
            path: &doc.path,
            managed: doc.managed,
            dialect: doc.dialect,
            nodes: Nodes {
                path: &doc.path,
                nodes: doc.ast.nodes(),
            },
        }))
    }
}

struct UserNodes<'a>(&'a Graph);

impl Serialize for UserNodes<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.user_nodes.iter().map(|&(doc, node)| {
            let doc = &self.0.documents[doc];
            NodeView::new(&doc.path, &doc.ast.nodes()[node])
        }))
    }
}

struct Nodes<'a> {
    path: &'a str,
    nodes: &'a [KdlNode],
}

impl Serialize for Nodes<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.nodes.iter().map(|node| NodeView::new(self.path, node)))
    }
}

#[derive(Serialize)]
struct NodeView<'a> {
    name: &'a str,
    ty: Option<&'a str>,
    entries: Entries<'a>,
    children: Option<Nodes<'a>>,
    source_path: &'a str,
}

impl<'a> NodeView<'a> {
    fn new(path: &'a str, node: &'a KdlNode) -> Self {
        Self {
            name: node.name().value(),
            ty: ident(node.ty()),
            entries: Entries(node.entries()),
            children: node.children().map(|doc| Nodes {
                path,
                nodes: doc.nodes(),
            }),
            source_path: path,
        }
    }
}

struct Entries<'a>(&'a [KdlEntry]);

impl Serialize for Entries<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Entry<'a> {
            name: Option<&'a str>,
            ty: Option<&'a str>,
            value: EntryValue<'a>,
        }
        serializer.collect_seq(self.0.iter().map(|entry| Entry {
            name: ident(entry.name()),
            ty: ident(entry.ty()),
            value: EntryValue(entry),
        }))
    }
}

struct EntryValue<'a>(&'a KdlEntry);

impl Serialize for EntryValue<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0.value() {
            KdlValue::String(value) => serializer.serialize_str(value),
            KdlValue::Bool(value) => serializer.serialize_bool(*value),
            KdlValue::Null => serializer.serialize_none(),
            KdlValue::Integer(_) | KdlValue::Float(_) => {
                use serde::ser::{Error, SerializeStruct};
                let format = self.0.format().ok_or_else(|| {
                    S::Error::custom("parsed KDL number has no source representation")
                })?;
                let mut value = serializer.serialize_struct("KdlNumber", 2)?;
                value.serialize_field("kind", "number")?;
                value.serialize_field("raw", &format.value_repr)?;
                value.end()
            }
        }
    }
}

fn decode_params<T: serde::de::DeserializeOwned>(payload: Value) -> Result<T, RpcError> {
    serde_json::from_value(payload)
        .map_err(|_| RpcError::new(ErrorCode::InvalidParams, "invalid KDL drop-in parameters"))
}

#[derive(Deserialize)]
struct StageParams {
    fragment: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    content: Option<String>,
    expected_revision: Option<u64>,
}

#[derive(Deserialize)]
struct CommitParams {
    stage_id: String,
}

#[derive(Deserialize)]
struct RollbackParams {
    commit_id: String,
}

struct Fragment {
    id: &'static str,
    path: &'static str,
}

#[derive(PartialEq, Eq)]
struct Owner {
    client_id: u64,
    scope: Scope,
}

struct DropinCall<'a> {
    owner: Owner,
    hub: &'a BusHub,
    plugins: &'a PluginService,
}

impl DropinCall<'_> {
    fn token(&self, id: u64) -> String {
        format!(
            "{}/{}/{id}",
            self.hub.daemon_instance_id(),
            self.owner.scope.target
        )
    }

    fn parse_token(&self, token: &str) -> Option<u64> {
        let (daemon, rest) = token.split_once('/')?;
        let (target, id) = rest.split_once('/')?;
        if daemon == self.hub.daemon_instance_id() && target == self.owner.scope.target {
            id.parse().ok()
        } else {
            None
        }
    }
}

#[derive(Default)]
struct Dropins {
    next: u64,
    staged: VecDeque<Stage>,
    latest: BTreeMap<&'static str, Receipt>,
}

impl Dropins {
    fn next_id(&mut self) -> u64 {
        self.next = self
            .next
            .checked_add(1)
            .expect("KDL operation ID exhausted");
        self.next
    }
}

type DiskHash = Option<[u8; 32]>;

struct Stage {
    id: u64,
    owner: Owner,
    fragment: &'static Fragment,
    previous: DiskHash,
    content: Option<String>,
    written: DiskHash,
}

struct Receipt {
    id: u64,
    owner: Owner,
    fragment: &'static Fragment,
    previous: PreviousState,
    written: DiskHash,
}

struct LockedConfig {
    config_dir: File,
    managed_dir: File,
    _lock: File,
}

enum PreviousState {
    Bytes(Vec<u8>),
    Absent,
}

impl PreviousState {
    fn bytes(&self) -> Option<&[u8]> {
        match self {
            Self::Bytes(bytes) => Some(bytes),
            Self::Absent => None,
        }
    }

    fn hash(&self) -> DiskHash {
        hash_bytes(self.bytes())
    }
}

fn hash_bytes(bytes: Option<&[u8]>) -> DiskHash {
    bytes.map(|bytes| Sha256::digest(bytes).into())
}

impl Target {
    fn stage(&self, flow: DropinCall<'_>, params: StageParams) -> Result<Value, RpcError> {
        let fragment = self
            .profile
            .fragments
            .iter()
            .find(|fragment| fragment.id == params.fragment)
            .ok_or_else(|| invalid("invalid_fragment", "unknown managed KDL fragment"))?;
        let dir = self.config_dir()?;
        if dir.join(fragment.path) == self.root {
            return Err(invalid(
                "unowned_target_conflict",
                "managed fragment is the user configuration root",
            ));
        }
        if let Some(expected) = params.expected_revision {
            let (_, revision, _) = self.refresh(flow.hub, UpdateKind::Live);
            if expected != revision {
                return Err(invalid(
                    "revision_conflict",
                    "KDL configuration revision changed",
                ));
            }
        }
        let content = params
            .content
            .map(|content| self.prepare_content(fragment, content))
            .transpose()?;
        let previous = match open_config_dir(dir) {
            Ok(config) => fragment.observe(&config)?.hash(),
            Err(Errno::NOENT) => None,
            Err(error) => return Err(path_error(error, "cannot open KDL configuration directory")),
        };
        if let Some(content) = &content {
            let _slot = self.validators.try_acquire().map_err(|_| {
                RpcError::new(
                    ErrorCode::ResourceExhausted,
                    "too many active KDL validations",
                )
            })?;
            self.validate(content)?;
            Operation::Stage.authorize(flow.plugins, &flow.owner.scope)?;
        }
        let written = hash_bytes(content.as_deref().map(str::as_bytes));
        let changed = written != previous;
        let mut dropins = self.dropins.lock().expect("KDL write lock poisoned");
        let id = dropins.next_id();
        let stage_id = flow.token(id);
        if dropins.staged.len() == MAX_STAGES {
            dropins.staged.pop_front();
        }
        dropins.staged.push_back(Stage {
            id,
            owner: flow.owner,
            fragment,
            previous,
            content,
            written,
        });
        Ok(json!({ "stage_id": stage_id, "changed": changed }))
    }

    fn commit(&self, flow: &DropinCall<'_>, params: CommitParams) -> Result<Value, RpcError> {
        let mut dropins = self.dropins.lock().expect("KDL write lock poisoned");
        let id = flow
            .parse_token(&params.stage_id)
            .ok_or_else(missing_token)?;
        let index = dropins
            .staged
            .iter()
            .position(|stage| stage.id == id)
            .ok_or_else(missing_token)?;
        let stage = &dropins.staged[index];
        check_owner(&stage.owner, &flow.owner)?;
        let locked = self.locked_config()?;
        Operation::Commit.authorize(flow.plugins, &flow.owner.scope)?;
        let (parent, name) = stage
            .fragment
            .destination(&locked.config_dir, &locked.managed_dir);
        let previous = read_previous(parent, name)?;
        let observed = previous.hash();
        check_disk(observed, stage.previous)?;
        let recorded = dropins
            .latest
            .get(stage.fragment.id)
            .is_some_and(|receipt| receipt.written == observed);
        if previous
            .bytes()
            .is_some_and(|bytes| !has_managed_header(bytes))
            && !recorded
        {
            return Err(invalid(
                "unowned_target_conflict",
                "refusing to replace an unowned KDL file",
            ));
        }
        let changed = observed != stage.written;
        if changed {
            replace_fragment(parent, name, stage.content.as_deref().map(str::as_bytes))?;
        }
        let stage = dropins
            .staged
            .remove(index)
            .expect("checked KDL stage still exists under write lock");
        let id = dropins.next_id();
        dropins.latest.insert(
            stage.fragment.id,
            Receipt {
                id,
                owner: stage.owner,
                fragment: stage.fragment,
                previous,
                written: stage.written,
            },
        );
        Ok(
            json!({ "commit_id": flow.token(id), "fragment": stage.fragment.id, "changed": changed }),
        )
    }

    fn rollback(&self, flow: &DropinCall<'_>, params: RollbackParams) -> Result<Value, RpcError> {
        let mut dropins = self.dropins.lock().expect("KDL write lock poisoned");
        let id = flow
            .parse_token(&params.commit_id)
            .ok_or_else(missing_token)?;
        let receipt = dropins
            .latest
            .values()
            .find(|receipt| receipt.id == id)
            .ok_or_else(missing_token)?;
        check_owner(&receipt.owner, &flow.owner)?;
        let locked = self.locked_config()?;
        Operation::Rollback.authorize(flow.plugins, &flow.owner.scope)?;
        let (parent, name) = receipt
            .fragment
            .destination(&locked.config_dir, &locked.managed_dir);
        let current = read_previous(parent, name)?;
        check_disk(current.hash(), receipt.written)?;
        if current.bytes() != receipt.previous.bytes() {
            replace_fragment(parent, name, receipt.previous.bytes())?;
        }
        let fragment = receipt.fragment.id;
        let restored = match receipt.previous {
            PreviousState::Bytes(_) => "previous",
            PreviousState::Absent => "absent",
        };
        dropins.latest.remove(fragment);
        Ok(json!({ "fragment": fragment, "restored": restored }))
    }

    fn config_dir(&self) -> Result<&Path, RpcError> {
        self.root
            .parent()
            .filter(|dir| dir.is_absolute())
            .ok_or_else(|| {
                invalid(
                    "invalid_fragment",
                    "KDL target has no configuration directory",
                )
            })
    }

    fn locked_config(&self) -> Result<LockedConfig, RpcError> {
        let config_dir = ensure_config_dir(self.config_dir()?)?;
        let managed_dir = ensure_dir_at(&config_dir, OsStr::new(MANAGED_DIR))?;
        let lock = openat2(
            &managed_dir,
            ".lock",
            OFlags::RDWR | OFlags::CREATE | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS,
        )
        .map(File::from)
        .map_err(|error| path_error(error, "cannot open managed KDL lock"))?;
        if !lock.metadata().is_ok_and(|meta| meta.is_file()) {
            return Err(invalid(
                "invalid_fragment",
                "managed KDL lock is not a regular file",
            ));
        }
        match flock(&lock, FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => Ok(LockedConfig {
                config_dir,
                managed_dir,
                _lock: lock,
            }),
            Err(Errno::AGAIN) => Err(RpcError::new(
                ErrorCode::ResourceExhausted,
                "KDL target is locked by another daemon",
            )),
            Err(error) => Err(io_failure("cannot lock KDL target", error)),
        }
    }

    fn prepare_content(
        &self,
        fragment: &Fragment,
        mut content: String,
    ) -> Result<String, RpcError> {
        if content.len() > MAX_FILE_BYTES {
            return Err(include_limit("KDL fragment exceeds 256 KiB"));
        }
        let (_, doc) =
            parse_document(&content).map_err(|error| validation_failure(None, &error))?;
        if fragment.path == ENTRYPOINT {
            for node in doc.nodes() {
                let allowed = node.name().value() == "include"
                    && Include::parse(node).is_ok_and(|include| {
                        include.optional
                            && self.profile.fragments.iter().any(|other| {
                                other.path != ENTRYPOINT && include.path.as_os_str() == other.path
                            })
                    });
                if !allowed {
                    return Err(invalid(
                        "invalid_fragment",
                        "entrypoint accepts only optional includes of owned fragments",
                    ));
                }
            }
        } else if doc
            .nodes()
            .iter()
            .any(|node| node.name().value() == "include")
        {
            return Err(invalid(
                "invalid_fragment",
                "managed fragments cannot contain top-level includes",
            ));
        }
        if !has_managed_header(content.as_bytes()) {
            content.insert_str(0, MANAGED_HEADER);
            if content.len() > MAX_FILE_BYTES {
                return Err(include_limit(
                    "KDL fragment plus managed header exceeds 256 KiB",
                ));
            }
        }
        Ok(content)
    }

    fn validate(&self, content: &str) -> Result<(), RpcError> {
        let dir = tempfile::Builder::new()
            .prefix(TEMP_PREFIX)
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in(&self.runtime_dir)
            .map_err(|error| io_failure("cannot create KDL validation directory", error))?;
        let path = dir.path().join("stage.kdl");
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .map_err(|error| io_failure("cannot create KDL validation file", error))?;
        file.write_all(content.as_bytes())
            .map_err(|error| io_failure("cannot write KDL validation file", error))?;
        drop(file);
        let mut child = Command::new(&self.validator)
            .args(self.profile.validator_args)
            .arg(&path)
            .current_dir(dir.path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
            .map_err(|error| io_failure("cannot start KDL validator", error))?;
        let result = wait_for_validator(&mut child);
        if result
            .as_ref()
            .is_err_and(|error| error.code != ErrorCode::InvalidParams)
        {
            let _ = kill_process_group(Pid::from_child(&child), Signal::KILL);
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }
}

impl Fragment {
    fn observe(&self, config: &File) -> Result<PreviousState, RpcError> {
        let Some((_, name)) = self.path.split_once('/') else {
            return read_previous(config, self.path);
        };
        match open_dir_at(config, OsStr::new(MANAGED_DIR)) {
            Ok(parent) => read_previous(&parent, name),
            Err(Errno::NOENT) => Ok(PreviousState::Absent),
            Err(error) => Err(path_error(error, "cannot open managed KDL directory")),
        }
    }

    fn destination<'a>(&self, config: &'a File, managed: &'a File) -> (&'a File, &'static str) {
        match self.path.split_once('/') {
            Some((_, name)) => (managed, name),
            None => (config, self.path),
        }
    }
}

fn has_managed_header(bytes: &[u8]) -> bool {
    let line = bytes
        .split(|&byte| byte == b'\n')
        .next()
        .unwrap_or_default();
    line.strip_suffix(b"\r").unwrap_or(line) == MANAGED_HEADER.trim_end_matches('\n').as_bytes()
}

fn missing_token() -> RpcError {
    RpcError::new(ErrorCode::NotFound, "KDL stage or active commit not found")
}

fn check_owner(recorded: &Owner, caller: &Owner) -> Result<(), RpcError> {
    if recorded == caller {
        Ok(())
    } else {
        Err(RpcError::new(
            ErrorCode::PermissionDenied,
            "KDL token belongs to a different connection or plugin",
        ))
    }
}

fn check_disk(observed: DiskHash, expected: DiskHash) -> Result<(), RpcError> {
    if observed == expected {
        Ok(())
    } else {
        Err(invalid("disk_conflict", "managed KDL file changed on disk"))
    }
}

fn open_dir_at(parent: &File, name: &OsStr) -> rustix::io::Result<File> {
    openat2(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS,
    )
    .map(File::from)
}

fn ensure_dir_at(parent: &File, name: &OsStr) -> Result<File, RpcError> {
    match open_dir_at(parent, name) {
        Ok(dir) => return Ok(dir),
        Err(Errno::NOENT) => {}
        Err(error) => return Err(path_error(error, "cannot open managed KDL directory")),
    }
    match mkdirat(parent, name, Mode::RWXU) {
        Ok(()) => parent
            .sync_all()
            .map_err(|error| io_failure("cannot sync KDL directory parent", error))?,
        Err(Errno::EXIST) => {}
        Err(error) => return Err(io_failure("cannot create KDL directory", error)),
    }
    open_dir_at(parent, name).map_err(|error| path_error(error, "cannot open new KDL directory"))
}

fn ensure_config_dir(path: &Path) -> Result<File, RpcError> {
    match open_config_dir(path) {
        Ok(dir) => return Ok(dir),
        Err(Errno::NOENT) => {}
        Err(error) => return Err(path_error(error, "cannot open KDL configuration directory")),
    }
    let parent = path
        .parent()
        .ok_or_else(|| invalid("invalid_fragment", "missing configuration directory"))?;
    let name = path
        .file_name()
        .ok_or_else(|| invalid("invalid_fragment", "missing configuration directory name"))?;
    ensure_dir_at(&ensure_config_dir(parent)?, name)
}

fn read_previous(parent: &File, name: &str) -> Result<PreviousState, RpcError> {
    let fd = match openat2(
        parent,
        name,
        OFlags::PATH | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS,
    ) {
        Ok(fd) => File::from(fd),
        Err(Errno::NOENT) => return Ok(PreviousState::Absent),
        Err(error) => return Err(path_error(error, "cannot open managed KDL file")),
    };
    if !fd.metadata().is_ok_and(|meta| meta.is_file()) {
        return Err(invalid(
            "invalid_fragment",
            "managed KDL target is not a regular file",
        ));
    }
    let file = File::open(fd_path(&fd))
        .map_err(|error| io_failure("cannot read managed KDL file", error))?;
    read_bounded(file, MAX_FILE_BYTES).map(PreviousState::Bytes)
}

fn replace_fragment(parent: &File, name: &str, content: Option<&[u8]>) -> Result<(), RpcError> {
    if let Some(bytes) = content {
        let dir = fd_path(parent);
        let mut temp = tempfile::Builder::new()
            .prefix(TEMP_PREFIX)
            .tempfile_in(&dir)
            .map_err(|error| io_failure("cannot stage managed KDL replacement", error))?;
        temp.write_all(bytes)
            .and_then(|()| temp.as_file().sync_all())
            .map_err(|error| io_failure("cannot sync managed KDL replacement", error))?;
        temp.persist(dir.join(name))
            .map_err(|error| io_failure("cannot replace managed KDL fragment", error))?;
    } else {
        unlinkat(parent, name, AtFlags::empty())
            .map_err(|error| io_failure("cannot remove managed KDL fragment", error))?;
    }
    parent
        .sync_all()
        .map_err(|error| io_failure("cannot sync managed KDL directory", error))
}

fn io_failure(action: &'static str, error: impl std::fmt::Display) -> RpcError {
    tracing::warn!(%error, action, "KDL I/O failed");
    RpcError::new(ErrorCode::Internal, action)
}

fn wait_for_validator(child: &mut Child) -> Result<(), RpcError> {
    let capture_error = |error| io_failure("cannot capture KDL validator diagnostics", error);
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| RpcError::new(ErrorCode::Internal, "validator stdout not piped"))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| RpcError::new(ErrorCode::Internal, "validator stderr not piped"))?;
    for fd in [stdout.as_fd(), stderr.as_fd()] {
        let flags = fcntl_getfl(fd).map_err(capture_error)?;
        fcntl_setfl(fd, flags | OFlags::NONBLOCK).map_err(capture_error)?;
    }
    let deadline = std::time::Instant::now() + VALIDATOR_TIMEOUT;
    let mut diagnostics = Vec::new();
    loop {
        let status = child
            .try_wait()
            .map_err(|error| io_failure("cannot wait for KDL validator", error))?;
        drain_diagnostics(&mut stderr, &mut diagnostics)?;
        drain_diagnostics(&mut stdout, &mut diagnostics)?;
        if let Some(status) = status {
            return if status.success() {
                Ok(())
            } else {
                Err(validation_failure(
                    status.code(),
                    &String::from_utf8_lossy(&diagnostics),
                ))
            };
        }
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Err(RpcError::new(ErrorCode::Timeout, "KDL validator timed out"));
        }
        std::thread::sleep(remaining.min(VALIDATOR_POLL));
    }
}

fn drain_diagnostics(pipe: &mut impl Read, diagnostics: &mut Vec<u8>) -> Result<(), RpcError> {
    let mut buf = [0; 4096];
    // Drain past the capture limit so verbose validators never block on a full pipe.
    for _ in 0..16 {
        match pipe.read(&mut buf) {
            Ok(0) => break,
            Ok(len) => {
                let keep = len.min(MAX_DIAGNOSTICS - diagnostics.len());
                diagnostics.extend_from_slice(&buf[..keep]);
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(io_failure("cannot read KDL validator diagnostics", error)),
        }
    }
    Ok(())
}

fn validation_failure(status: Option<i32>, diagnostics: &str) -> RpcError {
    let mut limit = diagnostics.len().min(MAX_DIAGNOSTICS);
    while !diagnostics.is_char_boundary(limit) {
        limit -= 1;
    }
    RpcError::new(ErrorCode::InvalidParams, "KDL validation failed").with_data(json!({
        "reason": "validation_failed", "status": status, "diagnostics": &diagnostics[..limit],
    }))
}
