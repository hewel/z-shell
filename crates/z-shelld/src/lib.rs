//! Shell daemon (`z-shelld`) library entry point with serialized atomic state and trust tiers.

mod display_power;
mod kdl;
mod media;
mod plugins;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::{Mutex as AsyncMutex, watch};
use tracing::info;
use z_shell_bus::{
    BusHub, BusLimits, BusServer, CommandCall, CommandHandler, ShutdownHandle, UpdateKind,
};
use z_shell_clipboard::{ClipboardService, History as ClipboardHistory, LockedState};
use z_shell_config::{
    ConfigStore, RuntimeState, ShellPaths, ThemeBackend, UserSettings,
    encrypted::{KeyProvider, SecretServiceKeyProvider},
    read_kernel_boot_id,
};
use z_shell_desktop::{
    DesktopHandle, DesktopOptions, DesktopServices, ImeLockState, OfflinePolicy, SessionBusAddress,
};
use z_shell_protocol::{
    ClientMessage, ClientRole, CommandInvokeResult, CommandName, ErrorCode, PROTOCOL_VERSION,
    PluginId, RequestId, RpcError, ServerMessage, TopicName, TopicSubscribeParams,
    decode_server_line, methods,
};
use z_shell_session::{
    coordinator::{
        InhibitorFuture, LockPhaseName, LogindEvent, LogindSleepInhibitor, SleepInhibitor,
        SleepInhibitorError, SleepSignal,
    },
    idle::{
        ActionCompletion, IdleAction, IdleEffect, MediaPlayback, ScreenOffBackend, ScreenOffState,
        SleepState,
    },
    pam::PamHelperAuthenticator,
    polkit::{PolkitBus, PolkitEnabled, PolkitLockState, PolkitRegistration, PolkitService},
    screensaver::{ScreenSaverRegistry, ScreenSaverServer},
    service::SessionService,
    wayland_idle::{WaylandIdle, WaylandIdleDriver},
};
use z_shell_system::{SystemHandle, SystemServices};
use z_shell_theme::{GtkLinker, ThemeEngine};
use z_shell_wallpaper::{WallpaperLockState, WallpaperService, WallpaperSleepState};
use z_shell_wayland::{OutputPowerMode, WaylandHandle};

use crate::display_power::{DisplayPower, PowerFailure};

/// Canonical core topic names published by `z-shelld`.
pub mod topics {
    /// Daemon readiness, version, and offline status.
    pub const DAEMON_STATUS: &str = "daemon.status";
    /// Public non-secret summary of `settings.toml`.
    pub const SETTINGS: &str = "settings";
    /// Public non-secret summary of durable `state.toml`.
    pub const STATE: &str = "state";
    /// Public non-secret summary of installed plugins at startup.
    pub const PLUGINS: &str = "plugins";
}

const QUICK_TASKS_KEY: &str = "quick_tasks";
const MAX_QUICK_TASKS: usize = 200;
const MAX_QUICK_TASK_CHARS: usize = 256;
const MAX_JSON_SAFE_ID: i64 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum QuickTasksOperation {
    Add { text: String },
    SetDone { id: i64, done: bool },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct QuickTask {
    id: i64,
    text: String,
    done: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct QuickTasks {
    version: u32,
    next_id: i64,
    items: Vec<QuickTask>,
}

fn apply_quick_tasks(
    state: &mut RuntimeState,
    operation: QuickTasksOperation,
) -> Result<(), z_shell_config::ConfigError> {
    let invalid = |message: &str| z_shell_config::ConfigError::Validation(message.into());
    let mut tasks = match state.tables.remove(QUICK_TASKS_KEY) {
        Some(table) => table
            .try_into::<QuickTasks>()
            .map_err(|_| invalid("invalid Quick Tasks table"))?,
        None => QuickTasks {
            version: 1,
            next_id: 1,
            items: Vec::new(),
        },
    };
    if tasks.version != 1 {
        return Err(invalid("unsupported Quick Tasks version"));
    }
    let mut ids = std::collections::BTreeSet::new();
    if !(1..=MAX_JSON_SAFE_ID).contains(&tasks.next_id)
        || tasks.items.len() > MAX_QUICK_TASKS
        || tasks.items.iter().any(|task| {
            task.id < 1
                || task.id >= tasks.next_id
                || !ids.insert(task.id)
                || task.text.trim() != task.text
                || !valid_quick_task_text(&task.text)
        })
    {
        return Err(invalid("invalid Quick Tasks table"));
    }
    match operation {
        QuickTasksOperation::Add { text } => {
            let text = text.trim();
            if !valid_quick_task_text(text) {
                return Err(invalid(
                    "task text must contain 1..=256 characters after trimming",
                ));
            }
            if tasks.items.len() == MAX_QUICK_TASKS {
                return Err(invalid("Quick Tasks can contain at most 200 items"));
            }
            if tasks.next_id == MAX_JSON_SAFE_ID {
                return Err(invalid("Quick Tasks ID limit reached"));
            }
            tasks.items.push(QuickTask {
                id: tasks.next_id,
                text: text.to_owned(),
                done: false,
            });
            tasks.next_id += 1;
        }
        QuickTasksOperation::SetDone { id, done } => {
            let task = tasks
                .items
                .iter_mut()
                .find(|task| task.id == id)
                .ok_or_else(|| invalid("Quick Tasks item does not exist"))?;
            task.done = done;
        }
    }
    state
        .tables
        .insert(QUICK_TASKS_KEY.into(), toml::Value::try_from(tasks)?);
    Ok(())
}

fn valid_quick_task_text(text: &str) -> bool {
    !text.is_empty() && text.chars().take(MAX_QUICK_TASK_CHARS + 1).count() <= MAX_QUICK_TASK_CHARS
}

// Taking the handle out lets shutdown await D-Bus lease release even if a command or
// bridge callback still has a temporary strong reference to the slot.
type DesktopSlot = Mutex<Option<DesktopHandle>>;

#[derive(Clone)]
struct SettingsTargets {
    store: Arc<ConfigStore>,
    paths: ShellPaths,
    clipboard: Weak<ClipboardService>,
    clipboard_key_provider: Arc<dyn KeyProvider>,
    desktop: Option<Weak<DesktopSlot>>,
    session: Weak<SessionService>,
    polkit: Weak<PolkitService>,
    wallpaper: Weak<WallpaperService>,
    plugins: Weak<plugins::PluginService>,
    theme: ThemeEngine,
}

/// D-Bus endpoint selection for daemon-managed D-Bus integrations.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub enum DaemonBus {
    /// Connect to the default system or session bus from the environment.
    #[default]
    Default,
    /// Connect to an explicit D-Bus address.
    Address(String),
    /// Disable the D-Bus integration.
    Disabled,
}

/// Runtime configuration overrides for [`DaemonApp::bootstrap_with_options`].
#[derive(Clone, Default)]
#[non_exhaustive]
pub struct DaemonOptions {
    limits: BusLimits,
    pam_helper_path: Option<PathBuf>,
    logind_bus: DaemonBus,
    polkit_bus: DaemonBus,
    session_bus: DaemonBus,
    disable_wayland_outputs: bool,
    xdg_data_dirs: Option<Vec<PathBuf>>,
    kdl_targets: std::collections::BTreeMap<String, kdl::TargetOverride>,
    clipboard_key_provider: Option<Arc<dyn KeyProvider>>,
    notification_key_provider: Option<Arc<dyn KeyProvider>>,
    boot_id: Option<Option<String>>,
}

impl std::fmt::Debug for DaemonOptions {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DaemonOptions")
            .field("limits", &self.limits)
            .field("pam_helper_path", &self.pam_helper_path)
            .field("logind_bus", &self.logind_bus)
            .field("polkit_bus", &self.polkit_bus)
            .field("session_bus", &self.session_bus)
            .field("disable_wayland_outputs", &self.disable_wayland_outputs)
            .field("xdg_data_dirs", &self.xdg_data_dirs)
            .field("kdl_targets", &self.kdl_targets)
            .field(
                "has_clipboard_key_provider",
                &self.clipboard_key_provider.is_some(),
            )
            .field(
                "has_notification_key_provider",
                &self.notification_key_provider.is_some(),
            )
            .field("boot_id", &self.boot_id)
            .finish()
    }
}

impl DaemonOptions {
    /// Creates default daemon bootstrap options.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets explicit [`BusLimits`] for public and host connections.
    #[must_use]
    pub fn with_limits(mut self, limits: BusLimits) -> Self {
        self.limits = limits;
        self
    }

    /// Overrides the standalone PAM helper executable path.
    #[must_use]
    pub fn with_pam_helper_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.pam_helper_path = Some(path.into());
        self
    }

    /// Overrides the D-Bus endpoint used for `systemd-logind`.
    #[must_use]
    pub fn with_logind_bus(mut self, bus: DaemonBus) -> Self {
        self.logind_bus = bus;
        self
    }

    /// Overrides the D-Bus endpoint used for Polkit agent registration.
    #[must_use]
    pub fn with_polkit_bus(mut self, bus: DaemonBus) -> Self {
        self.polkit_bus = bus;
        self
    }

    /// Overrides the session D-Bus endpoint used for desktop integrations.
    #[must_use]
    pub fn with_session_bus(mut self, bus: DaemonBus) -> Self {
        self.session_bus = bus;
        self
    }

    /// Publishes disconnected Wayland baselines without opening a compositor output connection.
    #[must_use]
    pub fn without_wayland_outputs(mut self) -> Self {
        self.disable_wayland_outputs = true;
        self
    }

    /// Overrides XDG data directories scanned by the desktop application catalog.
    #[must_use]
    pub fn with_xdg_data_dirs(mut self, dirs: Vec<PathBuf>) -> Self {
        self.xdg_data_dirs = Some(dirs);
        self
    }

    /// Overrides a shipped KDL target's root path and validator for this daemon instance.
    #[must_use]
    pub fn with_kdl_target(
        mut self,
        target: impl Into<String>,
        root_config_path: impl Into<PathBuf>,
        validator_program: impl Into<PathBuf>,
    ) -> Self {
        self.kdl_targets.insert(
            target.into(),
            kdl::TargetOverride {
                root: root_config_path.into(),
                validator: validator_program.into(),
            },
        );
        self
    }

    /// Overrides the Secret Service key provider used for encrypted clipboard snapshots.
    #[must_use]
    pub fn with_clipboard_key_provider(mut self, provider: Arc<dyn KeyProvider>) -> Self {
        self.clipboard_key_provider = Some(provider);
        self
    }

    /// Overrides the Secret Service key provider used for encrypted notification snapshots.
    #[must_use]
    pub fn with_notification_key_provider(mut self, provider: Arc<dyn KeyProvider>) -> Self {
        self.notification_key_provider = Some(provider);
        self
    }

    /// Overrides the kernel `boot_id` used to scope timed Keep awake leases across restarts.
    #[must_use]
    pub fn with_boot_id(mut self, boot_id: Option<String>) -> Self {
        self.boot_id = Some(boot_id);
        self
    }
}

/// Running daemon assembly owning the config store, bus hub, domain services, and dual Unix socket server.
pub struct DaemonApp {
    paths: ShellPaths,
    hub: BusHub,
    server: BusServer,
    media_server: media::MediaServer,
    wallpaper_theme: WallpaperThemeBridge,
    wayland: Option<Arc<WaylandHandle>>,
    display_power: Arc<DisplayPower>,
    _system: Option<SystemHandle>,
    clipboard: Arc<ClipboardService>,
    clipboard_init_task: Option<tokio::task::JoinHandle<()>>,
    clipboard_sweep_task: Option<tokio::task::JoinHandle<()>>,
    wallpaper: Arc<WallpaperService>,
    desktop: Option<Arc<DesktopSlot>>,
    session: Arc<SessionService>,
    session_drivers: Option<SessionRuntimeDrivers>,
    _polkit: Arc<PolkitService>,
    plugins: Arc<plugins::PluginService>,
    kdl: kdl::Watchers,
    bridge: Option<CrossDomainBridge>,
}

impl DaemonApp {
    /// Bootstraps verified XDG directories, loads `settings.toml` and `state.toml`, wires built-in
    /// core topics and role-guarded control commands, and binds both public and host Unix sockets.
    ///
    /// # Errors
    ///
    /// Returns an error if directories, configuration files, single-instance lock, or sockets fail.
    pub fn bootstrap(paths: ShellPaths) -> Result<Self> {
        Self::bootstrap_with_limits(paths, BusLimits::default())
    }

    /// Bootstraps the daemon with explicit [`BusLimits`] (useful for backpressure tests).
    ///
    /// # Errors
    ///
    /// Returns an error if directories, configuration files, single-instance lock, or sockets fail.
    pub fn bootstrap_with_limits(paths: ShellPaths, limits: BusLimits) -> Result<Self> {
        Self::bootstrap_with_options(paths, DaemonOptions::new().with_limits(limits))
    }

    /// Bootstraps the daemon with explicit [`DaemonOptions`].
    ///
    /// # Errors
    ///
    /// Returns an error if directories, configuration files, single-instance lock, or sockets fail.
    pub fn bootstrap_with_options(paths: ShellPaths, options: DaemonOptions) -> Result<Self> {
        let DaemonOptions {
            limits,
            pam_helper_path,
            logind_bus,
            polkit_bus,
            session_bus,
            disable_wayland_outputs,
            xdg_data_dirs,
            kdl_targets,
            clipboard_key_provider,
            notification_key_provider,
            boot_id,
        } = options;
        let clipboard_key_provider: Arc<dyn KeyProvider> = clipboard_key_provider
            .unwrap_or_else(|| Arc::new(SecretServiceKeyProvider::clipboard()));
        let notification_key_provider: Arc<dyn KeyProvider> = notification_key_provider
            .unwrap_or_else(|| Arc::new(SecretServiceKeyProvider::notifications()));
        let resolved_boot_id = boot_id.unwrap_or_else(read_kernel_boot_id);
        paths
            .ensure_dirs()
            .context("initializing verified z-shell XDG directories")?;
        let store = Arc::new(ConfigStore::new(paths.clone()));
        let settings = store
            .load_settings()
            .context("loading settings.toml at startup")?;
        let mut runtime_state = store
            .load_state()
            .context("loading state.toml at startup")?;
        let startup_now_ms = z_shell_session::idle::current_epoch_ms();
        let lease_is_stale = |state: &RuntimeState| {
            state.keep_awake_lease.as_ref().is_some_and(|lease| {
                resolved_boot_id
                    .as_deref()
                    .filter(|id| !id.is_empty())
                    .is_none_or(|boot_id| {
                        lease.boot_id != boot_id || lease.expires_at_ms <= startup_now_ms
                    })
            })
        };
        if lease_is_stale(&runtime_state) {
            runtime_state = store
                .update_state(|st| {
                    if lease_is_stale(st) {
                        st.keep_awake_lease = None;
                    }
                    Ok(())
                })
                .context("clearing expired or rebooted keep_awake_lease in state.toml")?;
        }

        let hub = BusHub::with_limits(env!("CARGO_PKG_VERSION"), paths.media_dir(), limits);
        let server = BusServer::bind(
            paths.socket_path().to_path_buf(),
            paths.host_socket_path().to_path_buf(),
            paths.daemon_lock_path().to_path_buf(),
            hub.clone(),
        )
        .context("binding z-shelld public and host Unix sockets")?;
        let shutdown = server.shutdown_handle();

        // Single serialized async writers prevent concurrent save/publish reordering and avoid
        // holding std::sync::Mutex across disk I/O.
        let shared_settings = Arc::new(AsyncMutex::new(settings.clone()));
        let shared_state = Arc::new(AsyncMutex::new(runtime_state.clone()));

        publish_core_baselines(&hub, &settings, &runtime_state);
        let plugins_service = plugins::PluginService::install(&hub, paths.clone(), &settings);
        let kdl = kdl::install(&hub, &plugins_service, &paths, kdl_targets);

        let config_home = paths
            .config_dir()
            .parent()
            .unwrap_or_else(|| paths.config_dir())
            .to_path_buf();
        let state_home = paths
            .state_dir()
            .parent()
            .unwrap_or_else(|| paths.state_dir())
            .to_path_buf();
        let theme = ThemeEngine::with_initial_settings(
            GtkLinker::new(config_home, state_home),
            &settings.theme,
        );
        theme.install_on_bus(&hub);
        if settings.theme.backend == ThemeBackend::Matugen
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let init_theme = theme.clone();
            let init_theme_settings = settings.theme.clone();
            let init_wallpaper =
                if settings.theme.seed_color.is_none() && settings.wallpaper.sync_theme {
                    runtime_state.last_wallpaper.clone()
                } else {
                    None
                };
            runtime.spawn(async move {
                if let Err(error) = init_theme
                    .apply_settings(&init_theme_settings, init_wallpaper)
                    .await
                {
                    tracing::warn!(%error, "initial Matugen theme generation failed");
                }
            });
        }

        let (wallpaper_changes, updates) = watch::channel(None);
        let wallpaper = Arc::new(
            WallpaperService::new_deferred(
                store.as_ref().clone(),
                &settings.wallpaper,
                &runtime_state,
            )
            .with_shared_state(Arc::clone(&shared_state))
            .with_theme_sync(move |path| {
                wallpaper_changes.send_replace(Some(path));
            }),
        );
        wallpaper.install_on_bus(&hub);
        let mut wallpaper_theme = WallpaperThemeBridge {
            theme: theme.clone(),
            settings: Arc::clone(&shared_settings),
            pending: Some(updates),
            task: None,
        };
        wallpaper_theme.start();

        let wayland = if disable_wayland_outputs {
            None
        } else {
            match z_shell_wayland::connect_from_env() {
                Ok(handle) => Some(Arc::new(z_shell_wayland::install_on_bus(&hub, handle))),
                Err(err) => {
                    tracing::info!(error = %err, "no Wayland compositor detected; publishing disconnected baselines");
                    None
                }
            }
        };
        if wayland.is_none() {
            z_shell_wayland::publish_disconnected_baselines(&hub);
        }

        let system = tokio::runtime::Handle::try_current()
            .ok()
            .map(|_| SystemServices::install(&hub, &paths));

        let clipboard = Arc::new(ClipboardService::new(ClipboardHistory::memory()));
        clipboard.install_policy(&settings.clipboard);
        if let Some(wl) = &wayland {
            clipboard.enable_focus_tracking();
            let focus_clipboard = Arc::downgrade(&clipboard);
            wl.set_focus_observer(Arc::new(move |snapshot| {
                if let Some(service) = focus_clipboard.upgrade() {
                    service.on_focus_snapshot(
                        snapshot
                            .window
                            .as_ref()
                            .and_then(|window| window.app_id.clone()),
                        snapshot.baseline_ready,
                    );
                }
            }));
        }
        let clipboard_sweep_task = tokio::runtime::Handle::try_current().ok().map(|runtime| {
            let sweep_clipboard = Arc::downgrade(&clipboard);
            runtime.spawn(async move {
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    let Some(service) = sweep_clipboard.upgrade() else {
                        break;
                    };
                    let _ = service.sweep_expired();
                }
            })
        });
        clipboard.install_on_bus(&hub);
        if let Err(err) = clipboard.connect_from_env() {
            tracing::info!(error = %err, "no Wayland clipboard transport available; staying memory-only");
        }

        let desktop = tokio::runtime::Handle::try_current().ok().map(|_| {
            let offline_policy = if settings.general.offline_mode {
                OfflinePolicy::Offline
            } else {
                OfflinePolicy::Online
            };
            let session_bus = match session_bus {
                DaemonBus::Default => SessionBusAddress::Default,
                DaemonBus::Address(addr) => SessionBusAddress::Address(addr),
                DaemonBus::Disabled => SessionBusAddress::Disabled,
            };
            let mut desktop_options = DesktopOptions {
                session_bus,
                offline_policy,
                ime: settings.ime.clone(),
                initial_dnd: runtime_state.dnd_enabled,
                notification_persistence: settings.notifications.history_persistence(),
                notification_key_provider: Some(notification_key_provider),
                defer_notification_persistence_init: true,
                shared_state: Some(Arc::clone(&shared_state)),
                ..DesktopOptions::default()
            };
            if let Some(dirs) = xdg_data_dirs {
                desktop_options.xdg_data_dirs = dirs;
            }
            let handle = DesktopServices::install_with_options(&hub, &paths, desktop_options);
            Arc::new(Mutex::new(Some(handle)))
        });

        let polkit = Arc::new(PolkitService::new(&settings.polkit));
        polkit.install_on_bus(&hub);

        let media_registry = Arc::new(media::MediaSessionRegistry::new(hub.daemon_instance_id()));
        let media_server = media::MediaServer::bind(
            paths.media_socket_path().to_path_buf(),
            Arc::clone(&media_registry),
            media::MediaBlobSources {
                desktop: desktop.as_ref().map(Arc::downgrade),
                clipboard: Arc::downgrade(&clipboard),
                plugins: Arc::downgrade(&plugins_service),
            },
            shutdown.subscribe(),
        )
        .context("binding z-shelld binary media Unix socket")?;

        let clipboard_init_task = tokio::runtime::Handle::try_current().ok().map(|runtime| {
            let init_settings = Arc::clone(&shared_settings);
            let init_clipboard = Arc::clone(&clipboard);
            let clip_path = paths.clipboard_history_file();
            let clip_provider = Arc::clone(&clipboard_key_provider);
            let init_desktop = desktop.clone();
            runtime.spawn(async move {
                let guard = init_settings.lock().await;
                init_clipboard
                    .apply_settings(&clip_path, &guard.clipboard, clip_provider.as_ref())
                    .await;
                if let Some(slot) = init_desktop {
                    let notif_settings = guard.notifications.history_persistence();
                    let fut = slot
                        .lock()
                        .expect("desktop slot mutex poisoned")
                        .as_ref()
                        .map(|handle| {
                            handle.apply_notification_persistence_settings(notif_settings)
                        });
                    if let Some(fut) = fut {
                        fut.await;
                    }
                }
            })
        });

        let sleep_inhibitor = Arc::new(LazyLogindSleepInhibitor::new(logind_bus));
        let authenticator = Arc::new(PamHelperAuthenticator::resolve(pam_helper_path.as_deref()));
        let session = Arc::new(
            SessionService::new(
                hub.daemon_instance_id().to_owned(),
                authenticator,
                Arc::clone(&sleep_inhibitor) as Arc<dyn SleepInhibitor>,
                &settings.idle,
            )
            .with_keep_awake_persistence(
                store.as_ref().clone(),
                Some(Arc::clone(&shared_state)),
                resolved_boot_id,
            )
            .with_lock_guard(CrossDomainBridge::lock_guard(
                Arc::downgrade(&clipboard),
                desktop.as_ref().map(Arc::downgrade),
                Arc::downgrade(&polkit),
                Arc::downgrade(&wallpaper),
                Arc::downgrade(&media_registry),
            ))
            .with_media_ticket_issuer({
                let media_registry = Arc::clone(&media_registry);
                move |client_id, ui_session_generation| {
                    media_registry.issue_ticket(client_id, ui_session_generation)
                }
            })
            .with_host_disconnect_hook({
                let media_registry = Arc::clone(&media_registry);
                move |client_id| {
                    media_registry.revoke_for_host(client_id);
                }
            })
            .with_sleep_guard({
                let wallpaper = Arc::downgrade(&wallpaper);
                move |state| {
                    if let Some(wallpaper) = wallpaper.upgrade() {
                        wallpaper.set_sleeping(match state {
                            SleepState::Awake => WallpaperSleepState::Awake,
                            SleepState::Sleeping => WallpaperSleepState::Sleeping,
                        });
                    }
                }
            }),
        );
        session.restore_keep_awake(&runtime_state, z_shell_session::idle::current_epoch_ms());
        session.install_on_bus(&hub);
        let display_power =
            DisplayPower::install(&hub, wayland.as_ref(), &plugins_service, &session);

        let session_drivers = SessionRuntimeDrivers::start(
            Arc::clone(&session),
            sleep_inhibitor,
            Arc::clone(&display_power),
            &polkit,
            polkit_bus,
        );

        let bridge = CrossDomainBridge::start(&hub, Arc::downgrade(&session));

        register_core_commands(
            &hub,
            Arc::clone(&store),
            shared_settings,
            shared_state,
            SettingsTargets {
                store,
                paths: paths.clone(),
                clipboard: Arc::downgrade(&clipboard),
                clipboard_key_provider,
                desktop: desktop.as_ref().map(Arc::downgrade),
                session: Arc::downgrade(&session),
                polkit: Arc::downgrade(&polkit),
                wallpaper: Arc::downgrade(&wallpaper),
                plugins: Arc::downgrade(&plugins_service),
                theme,
            },
            shutdown,
        );

        info!(
            public_socket = %paths.socket_path().display(),
            host_socket = %paths.host_socket_path().display(),
            media_socket = %paths.media_socket_path().display(),
            daemon_instance_id = hub.daemon_instance_id(),
            "z-shelld bootstrapped"
        );
        Ok(Self {
            paths,
            hub,
            server,
            media_server,
            wallpaper_theme,
            wayland,
            display_power,
            _system: system,
            clipboard,
            clipboard_init_task,
            clipboard_sweep_task,
            wallpaper,
            desktop,
            session,
            session_drivers,
            _polkit: polkit,
            plugins: plugins_service,
            kdl,
            bridge,
        })
    }

    /// Returns a cloneable [`ShutdownHandle`] for stopping the daemon gracefully.
    #[must_use]
    pub fn shutdown_handle(&self) -> ShutdownHandle {
        self.server.shutdown_handle()
    }

    /// Returns a clone of the underlying [`BusHub`].
    #[must_use]
    pub fn hub(&self) -> BusHub {
        self.hub.clone()
    }

    /// Runs the bus until shutdown, then releases the Polkit registration and desktop D-Bus leases.
    ///
    /// # Errors
    ///
    /// Returns an error if the underlying listener encounters a fatal I/O failure.
    pub async fn run(mut self) -> Result<()> {
        self.wallpaper_theme.start();
        self.kdl.start(&self.hub);
        let media_shutdown = self.server.shutdown_handle();
        let media_task = tokio::spawn(self.media_server.serve());
        let result = tokio::select! {
            result = self.server.serve() => result.context("serving z-shelld bus"),
            () = self.display_power.monitor(self.plugins.subscribe_registry_updates()) => {
                unreachable!("display power monitor owns its hub and daemon owns plugin service")
            }
        };
        if let Some(task) = self.clipboard_sweep_task.take() {
            task.abort();
            let _ = task.await;
        }
        media_shutdown.shutdown();
        match media_task.await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(%error, "media socket server exited with error"),
            Err(error) => tracing::warn!(%error, "media socket server task failed on shutdown"),
        }
        self.plugins.shutdown();
        self.session.shutdown();
        if let Some(task) = self.clipboard_init_task.take()
            && let Err(error) = task.await
        {
            tracing::warn!(%error, "clipboard initialization task failed");
        }
        drop(self.wayland.take());
        self.clipboard
            .shutdown(&self.paths.clipboard_history_file())
            .await;
        drop(self.wallpaper);
        drop(self.wallpaper_theme);
        drop(self.bridge);
        if let Some(mut drivers) = self.session_drivers {
            drivers.shutdown_polkit().await;
        }
        let desktop = self
            .desktop
            .and_then(|slot| slot.lock().expect("desktop slot mutex poisoned").take());
        if let Some(desktop) = desktop {
            desktop.shutdown().await;
        }
        result
    }
}

fn publish_core_baselines(hub: &BusHub, settings: &UserSettings, state: &RuntimeState) {
    hub.publish_core_topic(
        topic(topics::DAEMON_STATUS),
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "daemon_instance_id": hub.daemon_instance_id(),
            "offline_mode": settings.general.offline_mode,
        }),
        UpdateKind::SourceBaseline,
    );
    hub.publish_core_topic(
        topic(topics::SETTINGS),
        serde_json::to_value(settings.public_summary())
            .expect("PublicSettingsSummary serializes to JSON"),
        UpdateKind::SourceBaseline,
    );
    hub.publish_core_topic(
        topic(topics::STATE),
        serde_json::to_value(state.public_summary())
            .expect("PublicStateSummary serializes to JSON"),
        UpdateKind::SourceBaseline,
    );
}

fn require_host_role(call: &CommandCall, action: &str) -> Result<(), RpcError> {
    if call.caller.role != ClientRole::PrivilegedHost {
        return Err(RpcError::new(
            ErrorCode::PermissionDenied,
            format!("{action} requires the privileged host control channel"),
        ));
    }
    Ok(())
}

async fn apply_and_publish_settings(
    hub: &BusHub,
    guard: &mut UserSettings,
    fresh: UserSettings,
    targets: &SettingsTargets,
    verb: &str,
) -> Result<CommandInvokeResult, RpcError> {
    if *guard == fresh {
        let data =
            serde_json::to_value(guard.public_summary()).expect("PublicSettingsSummary serializes");
        return Ok(CommandInvokeResult {
            message: Some("settings unchanged".to_owned()),
            data: Some(data),
        });
    }
    let old_offline = guard.general.offline_mode;
    let plugins_changed =
        guard.plugins != fresh.plugins || old_offline != fresh.general.offline_mode;
    let idle_changed = guard.idle != fresh.idle;
    let ime_changed = guard.ime != fresh.ime;
    let polkit_changed = guard.polkit != fresh.polkit;
    let wallpaper_changed = guard.wallpaper != fresh.wallpaper;
    let clipboard_changed = guard.clipboard != fresh.clipboard;
    let notif_settings = fresh.notifications.history_persistence();
    let notif_persistence_changed = guard.notifications.history_persistence() != notif_settings;
    let palette_changed = guard.theme.mode != fresh.theme.mode
        || guard.theme.variant != fresh.theme.variant
        || guard.theme.seed_color != fresh.theme.seed_color
        || guard.theme.backend != fresh.theme.backend
        || guard.theme.gtk_linking != fresh.theme.gtk_linking;
    let summary_changed = guard.public_summary() != fresh.public_summary();
    *guard = fresh.clone();
    let summary_json =
        serde_json::to_value(guard.public_summary()).expect("PublicSettingsSummary serializes");

    if plugins_changed && let Some(plugins) = targets.plugins.upgrade() {
        plugins.apply_settings(&fresh);
    }
    if clipboard_changed && let Some(clipboard) = targets.clipboard.upgrade() {
        clipboard
            .apply_settings(
                &targets.paths.clipboard_history_file(),
                &fresh.clipboard,
                targets.clipboard_key_provider.as_ref(),
            )
            .await;
    }
    let desktop_handle =
        if old_offline != fresh.general.offline_mode || ime_changed || notif_persistence_changed {
            targets
                .desktop
                .as_ref()
                .and_then(Weak::upgrade)
                .and_then(|slot| {
                    let guard = slot.lock().expect("desktop slot mutex poisoned");
                    if let Some(desktop) = guard.as_ref() {
                        if old_offline != fresh.general.offline_mode {
                            desktop.set_offline_policy(if fresh.general.offline_mode {
                                OfflinePolicy::Offline
                            } else {
                                OfflinePolicy::Online
                            });
                        }
                        if ime_changed {
                            desktop.set_ime_settings(fresh.ime.clone());
                        }
                    }
                    drop(guard);
                    notif_persistence_changed.then_some(slot)
                })
        } else {
            None
        };
    if let Some(slot) = desktop_handle {
        // Clone Notifications call future without holding std::sync::Mutex across .await.
        let fut = slot
            .lock()
            .expect("desktop slot mutex poisoned")
            .as_ref()
            .map(|desktop| desktop.apply_notification_persistence_settings(notif_settings));
        if let Some(fut) = fut {
            fut.await;
        }
    }
    if polkit_changed && let Some(polkit) = targets.polkit.upgrade() {
        polkit.set_enabled(PolkitEnabled::from(&fresh.polkit));
    }
    if idle_changed && let Some(session) = targets.session.upgrade() {
        session.apply_settings(&fresh.idle).await;
    }
    if wallpaper_changed
        && let Some(wallpaper) = targets.wallpaper.upgrade()
        && let Err(error) = wallpaper.apply_settings(&fresh.wallpaper).await
    {
        tracing::error!(%error, "wallpaper settings worker failed");
    }
    if palette_changed {
        let wallpaper_fallback = if fresh.theme.seed_color.is_none() && fresh.wallpaper.sync_theme {
            targets
                .store
                .load_state()
                .ok()
                .and_then(|state| state.last_wallpaper)
        } else {
            None
        };
        if let Err(error) = targets
            .theme
            .apply_settings(&fresh.theme, wallpaper_fallback)
            .await
        {
            tracing::error!(%error, "theme regeneration failed after settings update");
        }
    }

    let msg = if summary_changed {
        let rev = hub.publish_core_topic(
            topic(topics::SETTINGS),
            summary_json.clone(),
            UpdateKind::Live,
        );
        if old_offline != fresh.general.offline_mode {
            hub.publish_core_topic(
                topic(topics::DAEMON_STATUS),
                json!({
                    "version": env!("CARGO_PKG_VERSION"),
                    "daemon_instance_id": hub.daemon_instance_id(),
                    "offline_mode": fresh.general.offline_mode,
                }),
                UpdateKind::Live,
            );
        }
        format!("settings {verb} (revision {rev})")
    } else {
        format!("settings {verb} (private overrides updated)")
    };
    Ok(CommandInvokeResult {
        message: Some(msg),
        data: Some(summary_json),
    })
}

fn register_core_commands(
    hub: &BusHub,
    store: Arc<ConfigStore>,
    settings_cell: Arc<AsyncMutex<UserSettings>>,
    state_cell: Arc<AsyncMutex<RuntimeState>>,
    settings_targets: SettingsTargets,
    shutdown: ShutdownHandle,
) {
    // status (public) — receives `call.hub` at invocation time so BusHub holds zero Arc cycles!
    {
        let settings_ref = Arc::clone(&settings_cell);
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let settings_ref = Arc::clone(&settings_ref);
            Box::pin(async move {
                let offline = settings_ref.lock().await.general.offline_mode;
                let clients = call.hub.connected_clients();
                let topic_count = call.hub.list_topics().len();
                let command_count = call.hub.list_commands().len();
                Ok(CommandInvokeResult {
                    message: Some(format!(
                        "z-shelld v{} (clients={clients}, topics={topic_count}, commands={command_count}, offline={offline})",
                        env!("CARGO_PKG_VERSION")
                    )),
                    data: Some(json!({
                        "version": env!("CARGO_PKG_VERSION"),
                        "daemon_instance_id": call.hub.daemon_instance_id(),
                        "clients": clients,
                        "topics": topic_count,
                        "commands": command_count,
                        "offline_mode": offline,
                    })),
                })
            })
        });
        hub.register_core_command(cmd("status"), "Print daemon status summary", handler);
    }

    // settings.get (public: returns non-secret summary only)
    {
        let settings_ref = Arc::clone(&settings_cell);
        let handler: CommandHandler = Arc::new(move |_call: CommandCall| {
            let settings_ref = Arc::clone(&settings_ref);
            Box::pin(async move {
                let summary = settings_ref.lock().await.public_summary();
                let data = serde_json::to_value(summary).expect("PublicSettingsSummary serializes");
                Ok(CommandInvokeResult {
                    message: None,
                    data: Some(data),
                })
            })
        });
        hub.register_core_command(
            cmd("settings.get"),
            "Return public non-secret summary of settings.toml",
            handler,
        );
    }

    // settings.get-plugin (privileged host only: reads one plugin's settings table)
    {
        let settings_ref = Arc::clone(&settings_cell);
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let settings_ref = Arc::clone(&settings_ref);
            Box::pin(async move {
                require_host_role(&call, "settings.get-plugin")?;
                let raw_id = call
                    .params
                    .args
                    .first()
                    .map(String::as_str)
                    .or_else(|| {
                        call.params
                            .payload
                            .as_ref()
                            .and_then(|v| v.get("plugin_id"))
                            .and_then(Value::as_str)
                    })
                    .ok_or_else(|| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            "settings.get-plugin requires a plugin_id argument",
                        )
                    })?;
                let plugin_id = PluginId::try_new(raw_id).map_err(|err| {
                    RpcError::new(
                        ErrorCode::InvalidParams,
                        format!("invalid plugin_id: {err}"),
                    )
                })?;
                let guard = settings_ref.lock().await;
                let value = guard
                    .plugin_settings
                    .get(&plugin_id)
                    .map(|v| serde_json::to_value(v).expect("toml::Value serializes"))
                    .unwrap_or_else(|| json!({}));
                Ok(CommandInvokeResult {
                    message: None,
                    data: Some(json!({
                        "plugin_id": plugin_id,
                        "settings": value,
                    })),
                })
            })
        });
        hub.register_core_command(
            cmd("settings.get-plugin"),
            "Return one plugin's settings overrides (privileged host only)",
            handler,
        );
    }

    // settings.reload (public: serialized single writer; no mutation on error; no live update if unchanged)
    {
        let store_ref = Arc::clone(&store);
        let settings_ref = Arc::clone(&settings_cell);
        let targets = settings_targets.clone();
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let store_ref = Arc::clone(&store_ref);
            let settings_ref = Arc::clone(&settings_ref);
            let targets = targets.clone();
            Box::pin(async move {
                let mut guard = settings_ref.lock().await;
                let fresh = store_ref.load_settings().map_err(|err| {
                    RpcError::new(
                        ErrorCode::InvalidParams,
                        format!("failed to reload settings.toml: {err}"),
                    )
                })?;
                apply_and_publish_settings(&call.hub, &mut guard, fresh, &targets, "reloaded").await
            })
        });
        hub.register_core_command(
            cmd("settings.reload"),
            "Reload settings.toml from disk and broadcast public changes",
            handler,
        );
    }

    // settings.patch (privileged host only: lossless toml_edit patch + validate + atomic write + live apply)
    {
        let store_ref = Arc::clone(&store);
        let settings_ref = Arc::clone(&settings_cell);
        let targets = settings_targets.clone();
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let store_ref = Arc::clone(&store_ref);
            let settings_ref = Arc::clone(&settings_ref);
            let targets = targets.clone();
            Box::pin(async move {
                require_host_role(&call, "settings.patch")?;
                let patch = call
                    .params
                    .payload
                    .as_ref()
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            "settings.patch requires a JSON object payload",
                        )
                    })?;
                let mut guard = settings_ref.lock().await;
                let fresh = store_ref.patch_settings(patch).map_err(|err| {
                    RpcError::new(
                        ErrorCode::InvalidParams,
                        format!("failed to patch settings.toml: {err}"),
                    )
                })?;
                apply_and_publish_settings(&call.hub, &mut guard, fresh, &targets, "updated").await
            })
        });
        hub.register_core_command(
            cmd("settings.patch"),
            "Patch settings.toml losslessly and apply changes live (privileged host only)",
            handler,
        );
    }

    // settings.patch-plugin (privileged host only: scoped lossless patch of [plugin_settings."<id>"])
    {
        let store_ref = Arc::clone(&store);
        let settings_ref = Arc::clone(&settings_cell);
        let targets = settings_targets;
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let store_ref = Arc::clone(&store_ref);
            let settings_ref = Arc::clone(&settings_ref);
            let targets = targets.clone();
            Box::pin(async move {
                require_host_role(&call, "settings.patch-plugin")?;
                let payload = call
                    .params
                    .payload
                    .as_ref()
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            "settings.patch-plugin requires a JSON object payload",
                        )
                    })?;
                let raw_id = payload
                    .get("plugin_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            "settings.patch-plugin requires payload.plugin_id",
                        )
                    })?;
                let plugin_id = PluginId::try_new(raw_id).map_err(|err| {
                    RpcError::new(
                        ErrorCode::InvalidParams,
                        format!("invalid plugin_id: {err}"),
                    )
                })?;
                let patch = payload
                    .get("settings")
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            "settings.patch-plugin requires object payload.settings",
                        )
                    })?;
                let mut guard = settings_ref.lock().await;
                let fresh = store_ref
                    .patch_plugin_settings(&plugin_id, patch)
                    .map_err(|err| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            format!("failed to patch plugin settings: {err}"),
                        )
                    })?;
                let plugin_value = fresh
                    .plugin_settings
                    .get(&plugin_id)
                    .map(|v| serde_json::to_value(v).expect("toml::Value serializes"))
                    .unwrap_or_else(|| json!({}));
                let _ =
                    apply_and_publish_settings(&call.hub, &mut guard, fresh, &targets, "updated")
                        .await?;
                Ok(CommandInvokeResult {
                    message: Some(format!("plugin settings updated for {plugin_id}")),
                    data: Some(json!({
                        "plugin_id": plugin_id,
                        "settings": plugin_value,
                    })),
                })
            })
        });
        hub.register_core_command(
            cmd("settings.patch-plugin"),
            "Patch one plugin's settings table in settings.toml (privileged host only)",
            handler,
        );
    }

    // state.get (public: returns non-secret summary only)
    {
        let state_ref = Arc::clone(&state_cell);
        let handler: CommandHandler = Arc::new(move |_call: CommandCall| {
            let state_ref = Arc::clone(&state_ref);
            Box::pin(async move {
                let summary = state_ref.lock().await.public_summary();
                let data = serde_json::to_value(summary).expect("PublicStateSummary serializes");
                Ok(CommandInvokeResult {
                    message: None,
                    data: Some(data),
                })
            })
        });
        hub.register_core_command(
            cmd("state.get"),
            "Return public non-secret summary of state.toml",
            handler,
        );
    }

    // state.get-table (privileged host only)
    {
        let state_ref = Arc::clone(&state_cell);
        let store_ref = Arc::clone(&store);
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let state_ref = Arc::clone(&state_ref);
            let store_ref = Arc::clone(&store_ref);
            Box::pin(async move {
                require_host_role(&call, "state.get-table")?;
                let key = call
                    .params
                    .args
                    .first()
                    .map(String::as_str)
                    .or_else(|| {
                        call.params
                            .payload
                            .as_ref()
                            .and_then(|v| v.get("key"))
                            .and_then(Value::as_str)
                    })
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            "state.get-table requires a non-empty key",
                        )
                    })?;
                let fresh = match call.params.payload.as_ref().and_then(|p| p.get("fresh")) {
                    Some(Value::Bool(fresh)) => *fresh,
                    None => false,
                    _ => {
                        return Err(RpcError::new(
                            ErrorCode::InvalidParams,
                            "fresh must be a boolean",
                        ));
                    }
                };
                let read = |state: &RuntimeState| {
                    state
                        .tables
                        .get(key)
                        .map(|v| serde_json::to_value(v).expect("toml::Value serializes"))
                };
                let value = if fresh {
                    let state = tokio::task::spawn_blocking(move || store_ref.load_state())
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .ok_or_else(|| {
                            RpcError::new(ErrorCode::Internal, "failed to read state.toml")
                        })?;
                    read(&state)
                } else {
                    read(&*state_ref.lock().await)
                };
                Ok(CommandInvokeResult {
                    message: None,
                    data: Some(json!({
                        "key": key,
                        "value": value,
                    })),
                })
            })
        });
        hub.register_core_command(
            cmd("state.get-table"),
            "Read a single owner-scoped durable state table (privileged host only)",
            handler,
        );
    }

    // state.set-table (privileged host only; serialized persist-before-commit so failure never mutates memory!)
    {
        let store_ref = Arc::clone(&store);
        let state_ref = Arc::clone(&state_cell);
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let store_ref = Arc::clone(&store_ref);
            let state_ref = Arc::clone(&state_ref);
            Box::pin(async move {
                require_host_role(&call, "state.set-table")?;
                let Some(payload) = call.params.payload else {
                    return Err(RpcError::new(
                        ErrorCode::InvalidParams,
                        "state.set-table requires a JSON object payload with 'key' and 'value'",
                    ));
                };
                let Some(key) = payload
                    .get("key")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return Err(RpcError::new(
                        ErrorCode::InvalidParams,
                        "payload.key must be a non-empty string",
                    ));
                };
                if key == QUICK_TASKS_KEY {
                    return Err(RpcError::new(
                        ErrorCode::InvalidParams,
                        "use quick-tasks.apply to update Quick Tasks",
                    ));
                }
                let Some(raw_val) = payload.get("value") else {
                    return Err(RpcError::new(
                        ErrorCode::InvalidParams,
                        "payload.value is required",
                    ));
                };
                let toml_val: toml::Value =
                    serde_json::from_value(raw_val.clone()).map_err(|err| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            format!("value cannot be represented in TOML: {err}"),
                        )
                    })?;

                // Single serialized writer: persist atomically under cross-display flock BEFORE
                // swapping in-memory state or publishing a new revision.
                let mut guard = state_ref.lock().await;
                let key_owned = key.to_owned();
                let committed = store_ref
                    .update_state(move |disk_state| {
                        disk_state.tables.insert(key_owned, toml_val);
                        Ok(())
                    })
                    .map_err(|err| {
                        RpcError::new(
                            ErrorCode::Internal,
                            format!("failed to persist state.toml: {err}"),
                        )
                    })?;

                *guard = committed;
                let summary_json = serde_json::to_value(guard.public_summary())
                    .expect("PublicStateSummary serializes");
                let rev = call.hub.publish_core_topic(
                    topic(topics::STATE),
                    summary_json.clone(),
                    UpdateKind::Live,
                );
                Ok(CommandInvokeResult {
                    message: Some(format!("state table '{key}' committed (revision {rev})")),
                    data: Some(summary_json),
                })
            })
        });
        hub.register_core_command(
            cmd("state.set-table"),
            "Persist an owner-scoped table in state.toml atomically (privileged host only)",
            handler,
        );
    }

    {
        let store_ref = Arc::clone(&store);
        let state_ref = Arc::clone(&state_cell);
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let store_ref = Arc::clone(&store_ref);
            let state_ref = Arc::clone(&state_ref);
            Box::pin(async move {
                require_host_role(&call, "quick-tasks.apply")?;
                let operation = serde_json::from_value(call.params.payload.unwrap_or(Value::Null))
                    .map_err(|_| {
                        RpcError::new(
                            ErrorCode::InvalidParams,
                            "expected a Quick Tasks add or set_done operation",
                        )
                    })?;
                let mut guard = state_ref.lock().await;
                let committed = store_ref
                    .update_state(|state| apply_quick_tasks(state, operation))
                    .map_err(|err| match err {
                        z_shell_config::ConfigError::Validation(message) => {
                            RpcError::new(ErrorCode::InvalidParams, message)
                        }
                        // TOML parse errors can include the private source line.
                        _ => RpcError::new(ErrorCode::Internal, "failed to persist Quick Tasks"),
                    })?;
                let data = serde_json::to_value(&committed.tables[QUICK_TASKS_KEY])
                    .expect("Quick Tasks table serializes");
                *guard = committed;
                call.hub.publish_core_topic(
                    topic(topics::STATE),
                    serde_json::to_value(guard.public_summary())
                        .expect("PublicStateSummary serializes"),
                    UpdateKind::Live,
                );
                Ok(CommandInvokeResult {
                    message: None,
                    data: Some(data),
                })
            })
        });
        hub.register_core_command(
            cmd("quick-tasks.apply"),
            "Apply one operation to the private Quick Tasks list (privileged host only)",
            handler,
        );
    }

    // quit (privileged host only; reply flushes cleanly during bounded connection drain)
    {
        let handler: CommandHandler = Arc::new(move |call: CommandCall| {
            let shutdown = shutdown.clone();
            Box::pin(async move {
                require_host_role(&call, "quit")?;
                shutdown.shutdown();
                Ok(CommandInvokeResult {
                    message: Some("shutting down".to_owned()),
                    data: None,
                })
            })
        });
        hub.register_core_command(
            cmd("quit"),
            "Gracefully shut down z-shelld (privileged host only)",
            handler,
        );
    }
}

fn topic(name: &str) -> TopicName {
    TopicName::try_new(name).expect("hardcoded core topic name is valid")
}

fn cmd(name: &str) -> CommandName {
    CommandName::try_new(name).expect("hardcoded core command name is valid")
}

/// Initial retry delay when `systemd-logind` connection or inhibitor setup fails.
const LOGIND_BACKOFF_INITIAL: std::time::Duration = std::time::Duration::from_millis(250);
/// Upper bound on `systemd-logind` supervision exponential backoff.
const LOGIND_BACKOFF_MAX: std::time::Duration = std::time::Duration::from_secs(10);
/// Minimum healthy `monitor_events` span that resets the supervision backoff to `LOGIND_BACKOFF_INITIAL`.
const LOGIND_HEALTHY_UPTIME: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Debug)]
struct LazyLogindSleepInhibitor {
    bus: DaemonBus,
    inner: Mutex<Option<Arc<LogindSleepInhibitor>>>,
    connect_lock: AsyncMutex<()>,
}

impl LazyLogindSleepInhibitor {
    fn new(bus: DaemonBus) -> Self {
        Self {
            bus,
            inner: Mutex::new(None),
            connect_lock: AsyncMutex::new(()),
        }
    }

    fn is_disabled(&self) -> bool {
        self.bus == DaemonBus::Disabled
    }

    fn current(&self) -> Option<Arc<LogindSleepInhibitor>> {
        self.inner
            .lock()
            .expect("logind inhibitor slot poisoned")
            .clone()
    }

    async fn ensure_connected(&self) -> Result<Arc<LogindSleepInhibitor>, SleepInhibitorError> {
        if self.is_disabled() {
            return Err(SleepInhibitorError::new("systemd-logind disabled"));
        }
        if let Some(existing) = self.current()
            && existing.is_connected()
        {
            return Ok(existing);
        }
        let _guard = self.connect_lock.lock().await;
        if let Some(existing) = self.current() {
            if existing.is_connected() {
                return Ok(existing);
            }
            match &self.bus {
                DaemonBus::Default => existing.reconnect_system().await?,
                DaemonBus::Address(addr) => existing.reconnect_address(addr).await?,
                DaemonBus::Disabled => {
                    return Err(SleepInhibitorError::new("systemd-logind disabled"));
                }
            }
            return Ok(existing);
        }
        let connected = match &self.bus {
            DaemonBus::Default => LogindSleepInhibitor::connect_system().await?,
            DaemonBus::Address(addr) => LogindSleepInhibitor::connect_address(addr).await?,
            DaemonBus::Disabled => {
                return Err(SleepInhibitorError::new("systemd-logind disabled"));
            }
        };
        let shared = Arc::new(connected);
        *self.inner.lock().expect("logind inhibitor slot poisoned") = Some(Arc::clone(&shared));
        Ok(shared)
    }
}

impl SleepInhibitor for LazyLogindSleepInhibitor {
    fn acquire(&self) -> InhibitorFuture<'_> {
        Box::pin(async move { self.ensure_connected().await?.acquire().await })
    }

    fn release(&self) {
        if let Some(inhibitor) = self.current() {
            inhibitor.release();
        }
    }

    fn is_held(&self) -> bool {
        self.current().is_some_and(|inhibitor| inhibitor.is_held())
    }

    fn acquire_sleep_block(&self, reason: &str) -> InhibitorFuture<'_> {
        let reason = reason.to_owned();
        Box::pin(async move {
            self.ensure_connected()
                .await?
                .acquire_sleep_block(&reason)
                .await
        })
    }

    fn release_sleep_block(&self) {
        if let Some(inhibitor) = self.current() {
            inhibitor.release_sleep_block();
        }
    }

    fn is_sleep_block_held(&self) -> bool {
        self.current()
            .is_some_and(|inhibitor| inhibitor.is_sleep_block_held())
    }

    fn suspend(&self) -> InhibitorFuture<'_> {
        Box::pin(async move { self.ensure_connected().await?.suspend().await })
    }
}

struct SessionRuntimeDrivers {
    stop: watch::Sender<bool>,
    sleep_inhibitor: Arc<LazyLogindSleepInhibitor>,
    _wayland_idle: Option<WaylandIdleDriver>,
    polkit: Option<PolkitRegistration>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl SessionRuntimeDrivers {
    fn start(
        session: Arc<SessionService>,
        sleep_inhibitor: Arc<LazyLogindSleepInhibitor>,
        display_power: Arc<DisplayPower>,
        polkit: &Arc<PolkitService>,
        polkit_bus: DaemonBus,
    ) -> Option<Self> {
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        let (stop, stop_rx) = watch::channel(false);
        let polkit = match polkit_bus {
            DaemonBus::Default => Some(polkit.start_registration(PolkitBus::System, &runtime)),
            DaemonBus::Address(addr) => {
                Some(polkit.start_registration(PolkitBus::Address(addr), &runtime))
            }
            DaemonBus::Disabled => None,
        };

        let wayland_idle = match WaylandIdle::connect_from_env() {
            Ok(idle) => match WaylandIdleDriver::spawn(idle, Arc::clone(&session), runtime.clone())
            {
                Ok(driver) => Some(driver),
                Err(error) => {
                    tracing::warn!(%error, "failed to start Wayland idle driver");
                    session.set_idle_unavailable(format!("Wayland idle worker failed: {error}"));
                    None
                }
            },
            Err(error) => {
                tracing::info!(%error, "no Wayland ext-idle-notify-v1 compositor available");
                session.set_idle_unavailable(format!("ext-idle-notify-v1 unavailable: {error}"));
                None
            }
        };

        let mut tasks = Vec::new();

        // DPMS ScreenOff and ResumeAction use the same dispatcher as the public all-output command.
        {
            let session_weak = Arc::downgrade(&session);
            let effects = session.subscribe_idle_effects();
            let stop_dpms = stop_rx.clone();
            tasks.push(runtime.spawn(drive_dpms_idle_effects(
                stop_dpms,
                session_weak,
                effects,
                session.subscribe_screen_off_backend(),
                move |mode| {
                    let display_power = Arc::clone(&display_power);
                    async move { display_power.set_all_power(mode).await }
                },
            )));
        }

        // 2. org.freedesktop.ScreenSaver per-connection cookie inhibition server.
        {
            let session_weak = Arc::downgrade(&session);
            let mut stop_ss = stop_rx.clone();
            tasks.push(runtime.spawn(async move {
                let registry = ScreenSaverRegistry::new();
                let mut changes = registry.subscribe();
                let server = tokio::select! {
                    biased;
                    _ = stop_ss.changed() => return,
                    res = ScreenSaverServer::connect_session(registry) => match res {
                        Ok(server) => server,
                        Err(error) => {
                            tracing::info!(%error, "org.freedesktop.ScreenSaver unavailable or owned by another daemon");
                            return;
                        }
                    }
                };
                let sync_session = session_weak.clone();
                let sync_task = tokio::spawn(async move {
                    while changes.changed().await.is_ok() {
                        let list = changes.borrow_and_update().clone();
                        if let Some(svc) = sync_session.upgrade() {
                            svc.sync_screensaver_inhibitors(list).await;
                        } else {
                            break;
                        }
                    }
                });
                tokio::select! {
                    biased;
                    _ = stop_ss.changed() => {}
                    res = server.monitor_disconnects() => {
                        if let Err(error) = res {
                            tracing::info!(%error, "ScreenSaver disconnect monitor ended");
                        }
                    }
                }
                sync_task.abort();
                if let Err(error) = server.shutdown().await {
                    tracing::debug!(%error, "ScreenSaver shutdown reported D-Bus error");
                }
                if let Some(svc) = session_weak.upgrade() {
                    svc.sync_screensaver_inhibitors(Vec::new()).await;
                }
            }));
        }

        // 3. Supervised systemd-logind delay & block inhibitors + PrepareForSleep + Session.Lock monitor.
        if !sleep_inhibitor.is_disabled() {
            let session_weak = Arc::downgrade(&session);
            let sleep_inhibitor_task = Arc::clone(&sleep_inhibitor);
            let mut stop_logind = stop_rx;
            tasks.push(runtime.spawn(async move {
                let mut backoff = LOGIND_BACKOFF_INITIAL;
                loop {
                    if *stop_logind.borrow() || session_weak.strong_count() == 0 {
                        break;
                    }

                    let logind = tokio::select! {
                        biased;
                        _ = stop_logind.changed() => break,
                        res = sleep_inhibitor_task.ensure_connected() => match res {
                            Ok(logind) => logind,
                            Err(error) => {
                                tracing::debug!(%error, ?backoff, "systemd-logind unavailable; retrying with backoff");
                                tokio::select! {
                                    biased;
                                    _ = stop_logind.changed() => break,
                                    () = tokio::time::sleep(backoff) => {}
                                }
                                backoff = backoff.saturating_mul(2).min(LOGIND_BACKOFF_MAX);
                                continue;
                            }
                        }
                    };

                    let armed = if let Some(svc) = session_weak.upgrade() {
                        let delay_ok = if svc.lock_snapshot().sleep_hold {
                            true
                        } else {
                            match tokio::select! {
                                biased;
                                _ = stop_logind.changed() => break,
                                res = svc.arm_sleep_delay() => res,
                            } {
                                Ok(()) => true,
                                Err(error) => {
                                    tracing::debug!(%error, ?backoff, "could not acquire logind sleep delay inhibitor; retrying");
                                    false
                                }
                            }
                        };
                        tokio::select! {
                            biased;
                            _ = stop_logind.changed() => break,
                            () = svc.sync_sleep_block_inhibitor() => {}
                        }
                        delay_ok
                    } else {
                        break;
                    };

                    if !armed {
                        tokio::select! {
                            biased;
                            _ = stop_logind.changed() => break,
                            () = tokio::time::sleep(backoff) => {}
                        }
                        backoff = backoff.saturating_mul(2).min(LOGIND_BACKOFF_MAX);
                        continue;
                    }

                    let monitor_started = tokio::time::Instant::now();
                    let (tx, mut rx) = tokio::sync::mpsc::channel(16);
                    let monitor = logind.monitor_events(tx);
                    tokio::pin!(monitor);
                    let mut stop_requested = false;
                    loop {
                        tokio::select! {
                            biased;
                            _ = stop_logind.changed() => {
                                stop_requested = true;
                                break;
                            }
                            res = &mut monitor => {
                                if let Err(error) = res {
                                    tracing::info!(%error, "logind event monitor ended; scheduling reconnect");
                                }
                                break;
                            }
                            maybe_event = rx.recv() => {
                                let Some(event) = maybe_event else {
                                    break;
                                };
                                let Some(svc) = session_weak.upgrade() else {
                                    stop_requested = true;
                                    break;
                                };
                                match event {
                                    LogindEvent::PrepareForSleep => {
                                        svc.handle_sleep_signal(SleepSignal::PrepareForSleep).await;
                                    }
                                    LogindEvent::Wake => {
                                        svc.handle_sleep_signal(SleepSignal::Wake).await;
                                    }
                                    LogindEvent::SessionLock => {
                                        if let Err(error) = svc.request_lock().await {
                                            tracing::warn!(%error, "logind Session.Lock request failed");
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if stop_requested || *stop_logind.borrow() || session_weak.strong_count() == 0 {
                        break;
                    }
                    if monitor_started.elapsed() >= LOGIND_HEALTHY_UPTIME {
                        backoff = LOGIND_BACKOFF_INITIAL;
                    }
                    tokio::select! {
                        biased;
                        _ = stop_logind.changed() => break,
                        () = tokio::time::sleep(backoff) => {}
                    }
                    backoff = backoff.saturating_mul(2).min(LOGIND_BACKOFF_MAX);
                }
                sleep_inhibitor_task.release();
                sleep_inhibitor_task.release_sleep_block();
            }));
        }

        Some(Self {
            stop,
            sleep_inhibitor,
            _wayland_idle: wayland_idle,
            polkit,
            tasks,
        })
    }

    async fn shutdown_polkit(&mut self) {
        if let Some(polkit) = self.polkit.take() {
            polkit.shutdown().await;
        }
    }
}

impl Drop for SessionRuntimeDrivers {
    fn drop(&mut self) {
        let _ = self.stop.send(true);
        for task in &self.tasks {
            task.abort();
        }
        self.sleep_inhibitor.release();
        self.sleep_inhibitor.release_sleep_block();
    }
}

struct CrossDomainBridge {
    hub: BusHub,
    client_id: u64,
    task: tokio::task::JoinHandle<()>,
}

impl CrossDomainBridge {
    fn lock_guard(
        clipboard: Weak<ClipboardService>,
        desktop: Option<Weak<DesktopSlot>>,
        polkit: Weak<PolkitService>,
        wallpaper: Weak<WallpaperService>,
        media_registry: Weak<media::MediaSessionRegistry>,
    ) -> impl Fn(LockPhaseName) {
        // Apply privacy changes before publishing the lock transition, not through a subscriber.
        move |phase| {
            let (ime, clip, polkit_lock, wallpaper_lock, media_locked) = match phase {
                LockPhaseName::Unlocked | LockPhaseName::FallbackSpawned => (
                    ImeLockState::Unlocked,
                    LockedState::Unlocked,
                    PolkitLockState::Unlocked,
                    WallpaperLockState::Unlocked,
                    false,
                ),
                LockPhaseName::Locked | LockPhaseName::Unlocking | LockPhaseName::Engaging => (
                    ImeLockState::Locked,
                    LockedState::Locked,
                    PolkitLockState::Locked,
                    WallpaperLockState::Locked,
                    true,
                ),
            };
            if let Some(media_registry) = media_registry.upgrade() {
                media_registry.set_locked(media_locked);
            }
            if let Some(polkit) = polkit.upgrade() {
                polkit.set_locked(polkit_lock);
            }
            if let Some(slot) = desktop.as_ref().and_then(Weak::upgrade)
                && let Some(desktop) = slot.lock().expect("desktop slot mutex poisoned").as_ref()
            {
                desktop.set_locked(ime);
            }
            if let Some(clipboard) = clipboard.upgrade() {
                clipboard.set_locked(clip);
            }
            if let Some(wallpaper) = wallpaper.upgrade() {
                wallpaper.set_locked(wallpaper_lock);
            }
        }
    }

    fn start(hub: &BusHub, session: Weak<SessionService>) -> Option<Self> {
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        let (client_id, outbound) = hub.register_client(ClientRole::Public)?;
        hub.handle_inline_message(
            client_id,
            ClientMessage::request(
                RequestId::Number(1),
                methods::BUS_HELLO,
                Some(json!({ "protocol_version": PROTOCOL_VERSION })),
            ),
        );
        hub.handle_inline_message(
            client_id,
            ClientMessage::request(
                RequestId::Number(2),
                methods::TOPIC_SUBSCRIBE,
                Some(
                    serde_json::to_value(TopicSubscribeParams {
                        topic: topic("desktop.media"),
                    })
                    .expect("TopicSubscribeParams serializes"),
                ),
            ),
        );

        let task = runtime.spawn(async move {
            while let Some(line) = outbound.next_line().await {
                let Ok(message) = decode_server_line(&line) else {
                    continue;
                };
                let Some(playing) = media_playing(message) else {
                    continue;
                };
                let Some(session) = session.upgrade() else {
                    break;
                };
                session.set_media_playing(playing).await;
            }
        });

        Some(Self {
            hub: hub.clone(),
            client_id,
            task,
        })
    }
}

impl Drop for CrossDomainBridge {
    fn drop(&mut self) {
        self.task.abort();
        self.hub.retire_client(self.client_id);
    }
}

fn media_playing(message: ServerMessage) -> Option<MediaPlayback> {
    let frame = match message {
        ServerMessage::Ok { result, .. } => result,
        ServerMessage::Notification { method, params } if method == methods::TOPIC_UPDATE => params,
        _ => return None,
    };
    if frame.get("topic")?.as_str()? != "desktop.media" {
        return None;
    }
    Some(if frame.get("data")?.get("any_playing")?.as_bool()? {
        MediaPlayback::Playing
    } else {
        MediaPlayback::Idle
    })
}

struct WallpaperThemeBridge {
    theme: ThemeEngine,
    settings: Arc<AsyncMutex<UserSettings>>,
    pending: Option<watch::Receiver<Option<PathBuf>>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl WallpaperThemeBridge {
    fn start(&mut self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let Some(mut updates) = self.pending.take() else {
            return;
        };
        let theme = self.theme.clone();
        let settings = Arc::clone(&self.settings);
        self.task = Some(runtime.spawn(async move {
            // A single consumer preserves assignment order; a slow backend can coalesce
            // pending changes rather than building up one generation job per assignment.
            while updates.changed().await.is_ok() {
                let path = updates.borrow_and_update().clone();
                let Some(path) = path else { continue };
                let theme_settings = {
                    let settings = settings.lock().await;
                    if !settings.wallpaper.sync_theme || settings.theme.seed_color.is_some() {
                        continue;
                    }
                    settings.theme.clone()
                };
                if let Err(error) = theme.generate_wallpaper(path, &theme_settings).await {
                    tracing::warn!(%error, "wallpaper theme generation failed");
                }
            }
        }));
    }
}

impl Drop for WallpaperThemeBridge {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

async fn drive_dpms_idle_effects<F, Fut>(
    mut stop_dpms: watch::Receiver<bool>,
    session_weak: Weak<SessionService>,
    mut effects: tokio::sync::broadcast::Receiver<IdleEffect>,
    mut backend: watch::Receiver<ScreenOffBackend>,
    mut set_power: F,
) where
    F: FnMut(OutputPowerMode) -> Fut,
    Fut: Future<Output = Result<(), PowerFailure>>,
{
    let mut pending_wake_on = false;
    let mut max_reconciled_action_id = 0;
    loop {
        tokio::select! {
            biased;
            _ = stop_dpms.changed() => break,
            effect = effects.recv() => {
                match effect {
                    Ok(IdleEffect::RunAction {
                        action_id,
                        action: IdleAction::ScreenOff,
                        ..
                    }) if action_id > max_reconciled_action_id => {
                        pending_wake_on = false;
                        let outcome = complete_screen_off(set_power(OutputPowerMode::Off).await);
                        if let Some(svc) = session_weak.upgrade() {
                            svc.complete_idle_action(action_id, outcome).await;
                        }
                    }
                    Ok(IdleEffect::ResumeAction {
                        action: IdleAction::ScreenOff,
                        ..
                    }) => {
                        pending_wake_on = !wake_screen(set_power(OutputPowerMode::On)).await;
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        if let Some(svc) = session_weak.upgrade() {
                            let (running_ids, screen_off) = svc.reconcile_lagged_screen_off();
                            if let Some(&latest) = running_ids.iter().max() {
                                max_reconciled_action_id = max_reconciled_action_id.max(latest);
                                pending_wake_on = false;
                                tracing::warn!(
                                    skipped,
                                    count = running_ids.len(),
                                    "idle effects receiver lagged across ScreenOff RunAction; driving Off and completing"
                                );
                                let outcome = complete_screen_off(set_power(OutputPowerMode::Off).await);
                                for action_id in running_ids {
                                    svc.complete_idle_action(action_id, outcome).await;
                                }
                            } else {
                                match screen_off {
                                    ScreenOffState::Inactive => {
                                        pending_wake_on = !wake_screen(set_power(OutputPowerMode::On)).await;
                                    }
                                    ScreenOffState::Applied => {
                                        if let Err(error) = set_power(OutputPowerMode::Off).await {
                                            tracing::warn!(error = %error.into_rpc(), "DPMS lag reconciliation failed");
                                        }
                                    }
                                    ScreenOffState::Uncertain => {}
                                }
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            result = backend.changed() => {
                if result.is_err() { break; }
                let available = *backend.borrow_and_update() != ScreenOffBackend::Unavailable;
                if pending_wake_on && available {
                    pending_wake_on = !wake_screen(set_power(OutputPowerMode::On)).await;
                }
            }
        }
    }
}

async fn wake_screen(result: impl Future<Output = Result<(), PowerFailure>>) -> bool {
    if let Err(error) = result.await {
        tracing::warn!(error = %error.into_rpc(), "ScreenOff resume output-power failed");
        return false;
    }
    true
}

fn complete_screen_off(result: Result<(), PowerFailure>) -> ActionCompletion {
    match result {
        Ok(()) => ActionCompletion::Succeeded,
        Err(PowerFailure::Rejected(error)) => {
            tracing::warn!(%error, "ScreenOff output-power rejected");
            ActionCompletion::Failed
        }
        Err(PowerFailure::Uncertain(error)) => {
            tracing::warn!(%error, "ScreenOff output-power outcome uncertain");
            ActionCompletion::Uncertain
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::{broadcast, mpsc};
    use tokio::time::{Duration, timeout};
    use z_shell_bus::{CallerContext, hub::ClientOutbound};
    use z_shell_config::{IdleRuleAction, IdleRuleSettings, IdleSettings};
    use z_shell_plugins::registry::PluginManager;
    use z_shell_session::wayland_idle::WaylandIdleEvent;

    fn idle_session(resume_command: Option<Vec<String>>) -> Arc<SessionService> {
        let settings = IdleSettings {
            pre_action_fade_seconds: 0,
            fallback_locker: None,
            rules: Some(vec![IdleRuleSettings {
                name: "screen-off".into(),
                timeout_seconds: 60,
                locked_timeout_seconds: None,
                action: IdleRuleAction::ScreenOff,
                resume_command,
                pre_action_fade_seconds: Some(0),
                enabled: true,
            }]),
        };
        Arc::new(SessionService::new(
            "test-daemon",
            Arc::new(PamHelperAuthenticator::resolve(None)),
            Arc::new(LazyLogindSleepInhibitor::new(DaemonBus::Disabled)),
            &settings,
        ))
    }

    async fn idle(session: &Arc<SessionService>, rule_index: usize, token: u64, resumed: bool) {
        let ev = if resumed {
            WaylandIdleEvent::Resumed { rule_index, token }
        } else {
            WaylandIdleEvent::Idled { rule_index, token }
        };
        session.handle_wayland_idle(ev).await;
    }

    struct PowerProvider {
        _root: tempfile::TempDir,
        _plugins: Arc<plugins::PluginService>,
        hub: BusHub,
        owner: u64,
        outbound: ClientOutbound,
        scope: Value,
        power: Arc<DisplayPower>,
    }

    impl PowerProvider {
        fn new(session: &Arc<SessionService>) -> Self {
            let root = tempfile::tempdir().unwrap();
            let paths = ShellPaths::from_roots(
                root.path().join("config"),
                root.path().join("state"),
                root.path().join("run"),
                root.path().join("run/bus.sock"),
            );
            let source = root.path().join("provider");
            std::fs::create_dir(&source).unwrap();
            std::fs::write(source.join("worker.ts"), "export default 0").unwrap();
            std::fs::write(
                source.join("plugin.toml"),
                "id='test/power'\nname='Power'\nversion='1.0.0'\nplugin_api=1\n\
                 [bus_permissions]\ndisplay_power=true\n[[service]]\nid='worker'\nentry='worker.ts'\n",
            )
            .unwrap();
            let manager = PluginManager::new(paths.clone());
            let s = manager.add_path(source).unwrap();
            manager.approve(&s.id).unwrap();
            manager.enable(&s.id).unwrap();
            let hub = BusHub::new("test-version", root.path().join("media"));
            let plugins = plugins::PluginService::install(&hub, paths, &UserSettings::default());
            let power = DisplayPower::install(&hub, None, &plugins, session);
            let (owner, outbound) = hub.register_client(ClientRole::PrivilegedHost).unwrap();
            Self {
                _root: root,
                _plugins: plugins,
                hub,
                owner,
                outbound,
                scope: json!({ "plugin_id": s.id, "content_digest": s.content_digest }),
                power,
            }
        }

        async fn invoke(&self, name: &str, payload: Value) -> CommandInvokeResult {
            let ctx = CallerContext {
                client_id: self.owner,
                role: ClientRole::PrivilegedHost,
            };
            let params = z_shell_protocol::CommandInvokeParams {
                name: CommandName::try_new(name).unwrap(),
                args: vec![],
                payload: Some(payload),
            };
            self.hub.invoke_command(ctx, params).await.unwrap()
        }

        async fn register(&self) -> Value {
            self.invoke("host.display-power.register", self.scope.clone())
                .await
                .data
                .unwrap()
        }

        async fn next_dispatch(&self, mode: &str, lease: &Value) -> Value {
            let line = timeout(Duration::from_secs(1), self.outbound.next_line())
                .await
                .unwrap()
                .unwrap();
            let ServerMessage::Notification { method, params } = decode_server_line(&line).unwrap()
            else {
                panic!("expected display power notification");
            };
            assert!(
                method == "host.display-power.dispatch"
                    && params["mode"] == mode
                    && params["lease_id"] == lease["lease_id"]
            );
            params
        }

        async fn acknowledge(&self, d: Value) {
            self.invoke(
                "host.display-power.reply",
                json!({"request_id": d["request_id"], "lease_id": d["lease_id"], "ok": true}),
            )
            .await;
        }
    }

    async fn next_mode(rx: &mut mpsc::UnboundedReceiver<OutputPowerMode>) -> OutputPowerMode {
        timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap()
    }

    fn spawn_consumer<F, Fut>(
        session: &Arc<SessionService>,
        effects: broadcast::Receiver<IdleEffect>,
        handler: F,
    ) -> (watch::Sender<bool>, tokio::task::JoinHandle<()>)
    where
        F: FnMut(OutputPowerMode) -> Fut + Send + 'static,
        Fut: Future<Output = Result<(), PowerFailure>> + Send + 'static,
    {
        let (stop, stop_rx) = watch::channel(false);
        let task = tokio::spawn(drive_dpms_idle_effects(
            stop_rx,
            Arc::downgrade(session),
            effects,
            session.subscribe_screen_off_backend(),
            handler,
        ));
        (stop, task)
    }

    async fn stop_task(stop: watch::Sender<bool>, task: tokio::task::JoinHandle<()>) {
        stop.send(true).unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn dpms_consumer_reconciles_lag_without_duplicate_off_and_ignores_rejected_power() {
        // 1. Rejected display power does not apply or emit ResumeAction(ScreenOff).
        let session = idle_session(None);
        let mut observer = session.subscribe_idle_effects();
        let (power, mut rx) = mpsc::unbounded_channel();
        let (stop, task) =
            spawn_consumer(&session, session.subscribe_idle_effects(), move |mode| {
                power.send(mode).unwrap();
                std::future::ready(Err(PowerFailure::Rejected(RpcError::new(
                    ErrorCode::ResourceExhausted,
                    "full",
                ))))
            });
        let (rule, tok, _) = session.active_idle_watches()[0];
        idle(&session, rule, tok, false).await;
        assert_eq!(next_mode(&mut rx).await, OutputPowerMode::Off);
        assert_eq!(
            session.reconcile_lagged_screen_off(),
            (vec![], ScreenOffState::Inactive)
        );
        idle(&session, rule, tok, true).await;
        while let Ok(e) = observer.try_recv() {
            assert!(!matches!(
                e,
                IdleEffect::ResumeAction {
                    action: IdleAction::ScreenOff,
                    ..
                }
            ));
        }
        stop_task(stop, task).await;

        // 2. Broadcast lag reconciles dropped RunAction(Off), already-applied Off, and dropped ResumeAction(On).
        let session = idle_session(None);
        let (btx, brx) = broadcast::channel(2);
        let (power, mut rx) = mpsc::unbounded_channel();
        let (stop, task) = spawn_consumer(&session, brx, move |m| {
            power.send(m).unwrap();
            std::future::ready(Ok(()))
        });
        let overflow = || {
            for rule_index in 0..4 {
                let _ = btx.send(IdleEffect::CancelWatch {
                    rule_index,
                    token: 0,
                });
            }
        };
        let (rule, tok, _) = session.active_idle_watches()[0];
        idle(&session, rule, tok, false).await;
        assert!(!session.is_screen_off_applied());
        overflow();
        assert_eq!(next_mode(&mut rx).await, OutputPowerMode::Off);
        timeout(Duration::from_secs(1), async {
            while !session.is_screen_off_applied() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        overflow();
        assert_eq!(next_mode(&mut rx).await, OutputPowerMode::Off);

        idle(&session, rule, tok, true).await;
        assert!(!session.is_screen_off_applied());
        overflow();
        assert_eq!(next_mode(&mut rx).await, OutputPowerMode::On);
        stop_task(stop, task).await;

        // 3. Lag reconciliation must not double-dispatch a RunAction(ScreenOff) still retained in the ring.
        let session = idle_session(None);
        let (btx, brx) = broadcast::channel(2);
        let (power, mut rx) = mpsc::unbounded_channel();
        let mut policy = session.subscribe_idle_effects();
        let (rule, tok, _) = session.active_idle_watches()[0];
        idle(&session, rule, tok, false).await;
        let filler = IdleEffect::CancelWatch {
            rule_index: rule,
            token: tok,
        };
        btx.send(filler.clone()).unwrap();
        btx.send(policy.try_recv().unwrap()).unwrap();
        btx.send(filler).unwrap();

        let (stop, task) = spawn_consumer(&session, brx, move |m| {
            power.send(m).unwrap();
            std::future::ready(Ok(()))
        });
        assert_eq!(next_mode(&mut rx).await, OutputPowerMode::Off);
        idle(&session, rule, tok, true).await;
        btx.send(policy.try_recv().unwrap()).unwrap();
        assert_eq!(next_mode(&mut rx).await, OutputPowerMode::On);
        stop_task(stop, task).await;
    }

    #[tokio::test(start_paused = true)]
    async fn dpms_provider_handles_uncertain_off_timeout_and_retries_wake_on_reconnect() {
        // 1. Withheld off ack yields uncertain timeout; waking sends On without running resume_command.
        for in_flight in [true, false] {
            let session = idle_session(Some(vec!["/bin/false".into()]));
            let prov = PowerProvider::new(&session);
            let lease = prov.register().await;
            let dp = Arc::clone(&prov.power);
            let (off_tx, off_rx) = tokio::sync::oneshot::channel();
            let mut off_tx = Some(off_tx);
            let mut obs = session.subscribe_idle_effects();
            let (stop, task) = spawn_consumer(
                &session,
                session.subscribe_idle_effects(),
                move |mode| {
                    let dp = Arc::clone(&dp);
                    let tx = (mode == OutputPowerMode::Off)
                        .then(|| off_tx.take())
                        .flatten();
                    async move {
                        let res = dp.set_all_power(mode).await;
                        if let Some(tx) = tx {
                            tx.send(matches!(&res, Err(PowerFailure::Uncertain(e)) if e.code == ErrorCode::Timeout)).unwrap();
                        }
                        res
                    }
                },
            );
            let (rule, tok, _) = session.active_idle_watches()[0];
            idle(&session, rule, tok, false).await;
            let _unacked = prov.next_dispatch("off", &lease).await;
            if in_flight {
                idle(&session, rule, tok, true).await;
            }
            assert!(
                timeout(Duration::from_secs(8), off_rx)
                    .await
                    .unwrap()
                    .unwrap()
            );
            if !in_flight {
                assert!(!session.is_screen_off_applied());
                assert_eq!(
                    session.reconcile_lagged_screen_off().1,
                    ScreenOffState::Uncertain
                );
                idle(&session, rule, tok, true).await;
            }
            let wake = prov.next_dispatch("on", &lease).await;
            prov.acknowledge(wake).await;
            assert!(!session.is_screen_off_applied());
            let resumes: Vec<_> = std::iter::from_fn(|| obs.try_recv().ok())
                .filter(|e| matches!(e, IdleEffect::ResumeAction { .. }))
                .collect();
            assert_eq!(
                resumes,
                [IdleEffect::ResumeAction {
                    rule_name: "screen-off".into(),
                    action: IdleAction::ScreenOff,
                    resume_command: None
                }]
            );
            stop_task(stop, task).await;
        }

        // 2. Wake failed while provider is gone is automatically retried when provider returns.
        let session = idle_session(None);
        let prov = PowerProvider::new(&session);
        let lease = prov.register().await;
        let dp = Arc::clone(&prov.power);
        let (res_tx, mut done) = mpsc::unbounded_channel();
        let (stop, task) =
            spawn_consumer(&session, session.subscribe_idle_effects(), move |mode| {
                let (dp, tx) = (Arc::clone(&dp), res_tx.clone());
                async move {
                    let res = dp.set_all_power(mode).await;
                    tx.send((mode, res.is_ok())).unwrap();
                    res
                }
            });
        let (rule, tok, _) = session.active_idle_watches()[0];
        idle(&session, rule, tok, false).await;
        let off = prov.next_dispatch("off", &lease).await;
        prov.acknowledge(off).await;
        assert!(
            done.recv().await == Some((OutputPowerMode::Off, true))
                && session.is_screen_off_applied()
        );

        prov.invoke("host.display-power.unregister", lease).await;
        idle(&session, rule, tok, true).await;
        assert_eq!(
            timeout(Duration::from_secs(1), done.recv()).await.unwrap(),
            Some((OutputPowerMode::On, false))
        );
        let replacement = prov.register().await;
        let wake = prov.next_dispatch("on", &replacement).await;
        prov.acknowledge(wake).await;
        assert_eq!(done.recv().await, Some((OutputPowerMode::On, true)));
        stop_task(stop, task).await;
    }
}
