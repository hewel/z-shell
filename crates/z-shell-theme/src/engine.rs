//! Palette backends and committed-only request sequencing.

use crate::{
    ActiveUserThemeSnapshot, ThemeCatalog, ThemePresetPayload, ThemeStylesheetPayload, user_theme,
};
use crate::{
    ColorScheme, GtkLinkStatus, GtkLinker, Rgb, ThemeError, dominant_color,
    dominant_color_from_path, is_dark_at, parse_seed,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::{Mutex as AsyncMutex, watch};
use z_shell_bus::{BusHub, UpdateKind};
use z_shell_config::{
    ThemeBackend, ThemeMode, ThemeSearchDir, ThemeSettings, ThemeVariant, xdg_theme_search_dirs,
};
use z_shell_protocol::TopicName;

/// Seed or wallpaper input used to generate a palette.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum ThemeSource {
    /// Explicit `#rrggbb` seed.
    Seed(String),
    /// PNG, JPEG, or WebP file.
    WallpaperPath(PathBuf),
    /// Encoded in-memory PNG, JPEG, or WebP bytes.
    WallpaperBytes(Vec<u8>),
    /// Theme-owned seed or static palette.
    UserTheme(String),
}

impl Default for ThemeSource {
    fn default() -> Self {
        Self::Seed("#6750a4".to_owned())
    }
}

/// One sequenced generation request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GenerationRequest {
    /// Caller-provided monotonically increasing sequence number.
    pub request_seq: u64,
    /// Seed or wallpaper input.
    pub source: ThemeSource,
    /// Light, dark, or scheduled mode.
    pub mode: ThemeMode,
    /// Material scheme variant.
    pub variant: ThemeVariant,
    /// Built-in or optional Matugen backend.
    pub backend: ThemeBackend,
    /// Whether reversible GTK files should be synchronized.
    pub gtk_linking: bool,
    /// Injected local hour used by [`ThemeMode::Auto`].
    pub local_hour: u8,
}

impl Default for GenerationRequest {
    fn default() -> Self {
        Self {
            request_seq: 0,
            source: ThemeSource::default(),
            mode: ThemeMode::Dark,
            variant: ThemeVariant::Tonal,
            backend: ThemeBackend::Builtin,
            gtk_linking: false,
            local_hour: 12,
        }
    }
}

/// Last committed palette and its export diagnostics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeSnapshot {
    /// Committed stylesheet identity, never the stylesheet itself.
    #[serde(default)]
    pub user_theme: Option<ActiveUserThemeSnapshot>,
    /// Last successfully generated and committed color scheme.
    pub scheme: ColorScheme,
    /// Whether the committed scheme is dark.
    pub dark: bool,
    /// Source associated with the committed scheme.
    pub source: ThemeSource,
    /// Variant associated with the committed scheme.
    pub variant: ThemeVariant,
    /// Backend associated with the committed scheme.
    pub backend: ThemeBackend,
    /// Latest GTK export outcome for this scheme.
    pub gtk_status: GtkLinkStatus,
    /// Latest current-generation diagnostic; the scheme remains last-good.
    pub last_error: Option<String>,
}

/// Result of a sequenced generation request.
#[derive(Debug, Clone, PartialEq, Eq)]
#[expect(
    clippy::large_enum_variant,
    reason = "committed snapshots are returned without an additional heap allocation"
)]
pub enum GenerationOutcome {
    /// This request remains current and its palette is committed.
    Committed(ThemeSnapshot),
    /// A newer request was registered before this result could commit.
    Superseded,
}

#[derive(Debug, Clone)]
pub(crate) struct Selection {
    pub id: Option<String>,
    pub explicit_source: bool,
}

#[derive(Debug)]
struct ActiveStylesheet {
    preset: Option<ThemePresetPayload>,
    assets: BTreeMap<String, user_theme::Asset>,
    payload: ThemeStylesheetPayload,
    watched_dirs: BTreeSet<PathBuf>,
}

struct Generated {
    request: GenerationRequest,
    scheme: ColorScheme,
    dark: bool,
    stylesheet: Option<(ActiveUserThemeSnapshot, ActiveStylesheet)>,
}

#[derive(Debug)]
struct State {
    snapshot: ThemeSnapshot,
    latest_requested: Option<u64>,
    last_request: GenerationRequest,
    selection: Selection,
    stylesheet: Option<ActiveStylesheet>,
}

pub(crate) struct EngineInner {
    state: AsyncMutex<State>,
    dirs: Vec<ThemeSearchDir>,
    targets: watch::Sender<BTreeSet<PathBuf>>,
    gtk: GtkLinker,
    hub: Mutex<Option<BusHub>>,
}

#[derive(Clone)]
pub(crate) struct WeakThemeEngine {
    inner: Weak<EngineInner>,
    matugen_program: PathBuf,
}

impl WeakThemeEngine {
    pub(crate) fn upgrade(&self) -> Option<ThemeEngine> {
        Some(ThemeEngine {
            inner: self.inner.upgrade()?,
            matugen_program: self.matugen_program.clone(),
        })
    }
}

/// Cloneable theme engine with stale-result rejection and last-good commits.
#[derive(Clone)]
pub struct ThemeEngine {
    inner: Arc<EngineInner>,
    matugen_program: PathBuf,
}

impl std::fmt::Debug for ThemeEngine {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ThemeEngine")
            .field("matugen_program", &self.matugen_program)
            .finish_non_exhaustive()
    }
}

const _: () = {
    const fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<ThemeEngine>();
};

impl Default for ThemeEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl ThemeEngine {
    /// Creates an engine using process XDG paths and `matugen` from `PATH`.
    #[must_use]
    pub fn new() -> Self {
        Self::with_gtk(GtkLinker::from_environment())
    }

    /// Creates an engine with an isolated or preconfigured GTK linker.
    #[must_use]
    pub fn with_gtk(gtk: GtkLinker) -> Self {
        Self::with_initial_settings(gtk, &ThemeSettings::default())
    }

    /// Creates an engine seeded synchronously from startup [`ThemeSettings`].
    #[must_use]
    pub fn with_initial_settings(gtk: GtkLinker, settings: &ThemeSettings) -> Self {
        Self::with_initial_settings_and_dirs(gtk, settings, xdg_theme_search_dirs())
    }

    /// Constructs an isolated engine with explicitly ordered search directories.
    pub fn with_theme_search_dirs(gtk: GtkLinker, dirs: Vec<ThemeSearchDir>) -> Self {
        Self::with_initial_settings_and_dirs(gtk, &ThemeSettings::default(), dirs)
    }

    /// Seeds the built-in fallback. Call `initialize` in the runtime to load external inputs.
    pub fn with_initial_settings_and_dirs(
        gtk: GtkLinker,
        settings: &ThemeSettings,
        dirs: Vec<ThemeSearchDir>,
    ) -> Self {
        let mut last_request = GenerationRequest {
            mode: settings.mode,
            variant: settings.variant,
            backend: settings.backend,
            gtk_linking: settings.gtk_linking,
            ..GenerationRequest::default()
        };
        if let Some(seed) = &settings.seed_color {
            last_request.source = ThemeSource::Seed(seed.clone());
        }
        let default_seed = Rgb::new(0x67, 0x50, 0xa4);
        let resolved_seed = match &last_request.source {
            ThemeSource::Seed(hex) => parse_seed(hex).unwrap_or(default_seed),
            _ => default_seed,
        };
        let dark = is_dark_at(last_request.mode, last_request.local_hour);
        let scheme = ColorScheme::generate(resolved_seed, settings.variant, dark);
        let gtk_status = if settings.gtk_linking {
            gtk.link(&scheme, dark)
        } else {
            GtkLinkStatus::Disabled
        };
        let snapshot = ThemeSnapshot {
            user_theme: None,
            scheme,
            dark,
            source: last_request.source.clone(),
            variant: settings.variant,
            backend: ThemeBackend::Builtin,
            gtk_status,
            last_error: None,
        };
        Self {
            inner: Arc::new(EngineInner {
                dirs,
                targets: watch::Sender::new(BTreeSet::new()),
                state: AsyncMutex::new(State {
                    snapshot,
                    latest_requested: None,
                    selection: Selection {
                        id: settings.user_theme.clone(),
                        explicit_source: settings.seed_color.is_some(),
                    },
                    stylesheet: None,
                    last_request,
                }),
                gtk,
                hub: Mutex::new(None),
            }),
            matugen_program: PathBuf::from("matugen"),
        }
    }

    /// Loads external startup inputs unless a newer request already took precedence.
    pub async fn initialize(&self, wallpaper: Option<PathBuf>) -> Result<(), ThemeError> {
        let (request, selection) = {
            let mut state = self.inner.state.lock().await;
            if state.latest_requested.is_some()
                || (state.selection.id.is_none()
                    && state.last_request.backend != ThemeBackend::Matugen)
            {
                return Ok(());
            }
            if !state.selection.explicit_source
                && let Some(path) = wallpaper
            {
                state.last_request.source = ThemeSource::WallpaperPath(path);
                state.selection.explicit_source = true;
            }
            state.latest_requested = Some(0);
            (state.last_request.clone(), state.selection.clone())
        };
        self.generate_started(request, selection, false)
            .await
            .map(|_| ())
    }

    /// Active and pending import directories, including paths needed to recover from errors.
    pub fn active_theme_watch_targets(&self) -> watch::Receiver<BTreeSet<PathBuf>> {
        self.inner.targets.subscribe()
    }

    pub async fn list_themes(&self) -> Result<ThemeCatalog, ThemeError> {
        let engine = self.clone();
        tokio::task::spawn_blocking(move || user_theme::discover_themes(&engine.inner.dirs))
            .await
            .map_err(|e| ThemeError::GenerationTask(e.to_string()))
    }

    /// Re-resolves the selected ID, retaining the last good commit on error.
    pub async fn rescan_and_reload(&self) -> Result<(), ThemeError> {
        self.generate_next_inner(|_, _| {}, true).await.map(|_| ())
    }

    /// Reads the committed CSS or validates an inactive theme for preview (revision zero).
    pub async fn stylesheet(
        &self,
        id: Option<String>,
    ) -> Result<Option<ThemeStylesheetPayload>, ThemeError> {
        let state = self.inner.state.lock().await;
        if let Some(active) = &state.stylesheet
            && id.as_ref().is_none_or(|id| *id == active.payload.id)
        {
            return Ok(Some(active.payload.clone()));
        }
        let Some(id) = id else { return Ok(None) };
        let dark = is_dark_at(state.last_request.mode, state.last_request.local_hour);
        drop(state);
        let engine = self.clone();
        tokio::task::spawn_blocking(move || {
            let (_, theme) = user_theme::load(&engine.inner.dirs, &id, &mut BTreeSet::new())?;
            let dark = theme.effective_dark(dark);
            Ok(Some(theme.stylesheet(dark, 0)))
        })
        .await
        .map_err(|e| ThemeError::GenerationTask(e.to_string()))?
    }

    /// Reads the committed recommendations or validates an inactive theme by ID.
    pub async fn preset(
        &self,
        id: Option<String>,
    ) -> Result<Option<ThemePresetPayload>, ThemeError> {
        let state = self.inner.state.lock().await;
        if let Some(active) = &state.stylesheet
            && id.as_ref().is_none_or(|id| *id == active.payload.id)
        {
            return Ok(active.preset.clone());
        }
        let Some(id) = id else { return Ok(None) };
        drop(state);
        let engine = self.clone();
        tokio::task::spawn_blocking(move || {
            let (_, theme) = user_theme::load(&engine.inner.dirs, &id, &mut BTreeSet::new())?;
            Ok(theme.preset.map(|preset| ThemePresetPayload {
                id,
                name: user_theme::compact(theme.name),
                preset,
            }))
        })
        .await
        .map_err(|e| ThemeError::GenerationTask(e.to_string()))?
    }

    /// Only exact content tokens from the committed theme can resolve to bytes.
    pub async fn fetch_theme_asset(&self, token: &str) -> Option<(Vec<u8>, &'static str)> {
        let asset = self
            .inner
            .state
            .lock()
            .await
            .stylesheet
            .as_ref()?
            .assets
            .values()
            .find(|asset| asset.token == token)?
            .clone();
        tokio::task::spawn_blocking(move || asset.fetch())
            .await
            .ok()?
    }

    /// Overrides the Matugen executable, primarily for hermetic diagnostics.
    #[must_use]
    pub fn with_matugen_program(mut self, program: PathBuf) -> Self {
        self.matugen_program = program;
        self
    }

    /// Returns a clone of the latest committed state.
    pub async fn snapshot(&self) -> ThemeSnapshot {
        self.inner.state.lock().await.snapshot.clone()
    }

    pub(crate) fn try_snapshot(&self) -> Option<ThemeSnapshot> {
        self.inner
            .state
            .try_lock()
            .ok()
            .map(|guard| guard.snapshot.clone())
    }

    /// Generates and, if still current, commits and exports one palette.
    ///
    /// Generation errors preserve the previous scheme. GTK errors are reported in
    /// [`ThemeSnapshot::gtk_status`] after the new scheme has committed.
    pub async fn generate(
        &self,
        request: GenerationRequest,
    ) -> Result<GenerationOutcome, ThemeError> {
        let selection = {
            let mut state = self.inner.state.lock().await;
            if state
                .latest_requested
                .is_some_and(|latest| latest >= request.request_seq)
            {
                return Ok(GenerationOutcome::Superseded);
            }
            state.latest_requested = Some(request.request_seq);
            state.last_request = request.clone();
            state.selection.explicit_source = true;
            state.selection.clone()
        };
        self.generate_started(request, selection, false).await
    }

    /// Generates a palette for a wallpaper using the current theme settings.
    ///
    /// Shares sequencing with `theme.set` and `theme.retry`.
    ///
    /// # Errors
    ///
    /// Returns an error if the image or configured backend cannot produce a palette.
    pub async fn generate_wallpaper(
        &self,
        path: PathBuf,
        settings: &ThemeSettings,
    ) -> Result<GenerationOutcome, ThemeError> {
        self.generate_next(|request, selection| {
            selection.explicit_source = true;
            request.source = ThemeSource::WallpaperPath(path);
            request.mode = settings.mode;
            request.variant = settings.variant;
            request.backend = settings.backend;
            request.gtk_linking = settings.gtk_linking;
        })
        .await
    }

    /// Applies updated `[theme]` settings (`mode`, `variant`, `seed_color`, `backend`,
    /// `gtk_linking`) and regenerates the active color scheme.
    ///
    /// When `settings.seed_color` is cleared (`None`) while the active source is a fixed seed,
    /// switches back to `wallpaper_fallback` (when present) or [`ThemeSource::default()`].
    ///
    /// # Errors
    ///
    /// Returns an error if the configured seed or backend fails to produce a palette.
    pub async fn apply_settings(
        &self,
        settings: &ThemeSettings,
        wallpaper_fallback: Option<PathBuf>,
    ) -> Result<GenerationOutcome, ThemeError> {
        self.generate_next(|request, selection| {
            selection.id.clone_from(&settings.user_theme);
            request.mode = settings.mode;
            request.variant = settings.variant;
            request.backend = settings.backend;
            request.gtk_linking = settings.gtk_linking;
            if let Some(seed) = &settings.seed_color {
                request.source = ThemeSource::Seed(seed.clone());
            } else if matches!(request.source, ThemeSource::Seed(_)) {
                request.source = wallpaper_fallback
                    .map(ThemeSource::WallpaperPath)
                    .unwrap_or_default();
            }
            selection.explicit_source =
                settings.seed_color.is_some() || !matches!(request.source, ThemeSource::Seed(_));
        })
        .await
    }

    async fn generate_started(
        &self,
        request: GenerationRequest,
        selection: Selection,
        reload: bool,
    ) -> Result<GenerationOutcome, ThemeError> {
        let engine = self.clone();
        let request_seq = request.request_seq;
        match tokio::task::spawn_blocking(move || {
            engine.generate_and_commit(request, selection, reload)
        })
        .await
        {
            Ok(result) => result,
            Err(error) => {
                let error = ThemeError::GenerationTask(error.to_string());
                let mut state = self.inner.state.lock().await;
                self.record_failure(&mut state, &error, request_seq);
                Err(error)
            }
        }
    }

    fn prepare(
        &self,
        mut request: GenerationRequest,
        selection: Selection,
        watched: &mut BTreeSet<PathBuf>,
    ) -> Result<Generated, ThemeError> {
        let requested = is_dark_at(request.mode, request.local_hour);
        let mut dark = requested;
        let mut scheme = None;
        let mut stylesheet = None;
        if let Some(id) = selection.id {
            let (source, mut theme) = user_theme::load(&self.inner.dirs, &id, watched)?;
            dark = theme.effective_dark(requested);
            scheme = theme.scheme(&mut request, dark, selection.explicit_source)?;
            if scheme.is_some() {
                request.source = ThemeSource::UserTheme(id.clone());
            }
            let name = user_theme::compact(std::mem::take(&mut theme.name));
            let palette_mode = theme.palette_mode;
            let revision = request.request_seq;
            let preset = theme.preset.take().map(|preset| ThemePresetPayload {
                id: id.clone(),
                name: name.clone(),
                preset,
            });
            let assets = std::mem::take(&mut theme.assets);
            let typography = theme.typography.take();
            let icon_pack = theme.icon_pack.take();
            let motion_profile = theme.motion_profile;
            let shapes = theme.shapes.take();
            let defaults_backdrop_blur = theme.backdrop_blur;
            let payload = theme.stylesheet(dark, revision);
            stylesheet = Some((
                ActiveUserThemeSnapshot {
                    id,
                    name,
                    source,
                    palette_mode,
                    mode_coerced: requested != dark,
                    revision,
                    css_sha256: payload.css_sha256.clone(),
                    css_bytes: payload.css.len(),
                    warnings: vec![],
                    typography,
                    icon_pack,
                    motion_profile,
                    shapes,
                    defaults_backdrop_blur,
                    has_preset: preset.is_some(),
                    assets: assets
                        .iter()
                        .map(|(id, asset)| (id.clone(), asset.media_ref()))
                        .collect(),
                },
                ActiveStylesheet {
                    payload,
                    preset,
                    assets,
                    watched_dirs: BTreeSet::new(),
                },
            ));
        }
        let scheme = match scheme {
            Some(scheme) => scheme,
            None => generate_scheme(&request, dark, &self.matugen_program)?,
        };
        Ok(Generated {
            request,
            dark,
            scheme,
            stylesheet,
        })
    }

    fn generate_and_commit(
        &self,
        request: GenerationRequest,
        selection: Selection,
        reload: bool,
    ) -> Result<GenerationOutcome, ThemeError> {
        let request_seq = request.request_seq;
        let mut watched = BTreeSet::new();
        let generated = self.prepare(request, selection, &mut watched);
        // Sequence export and publication with the commit. A stale generation must not
        // overwrite GTK assets or publish after a newer commit.
        let mut state = self.inner.state.blocking_lock();
        if state.latest_requested != Some(request_seq) {
            return Ok(GenerationOutcome::Superseded);
        }
        if generated.is_err()
            && let Some(active) = &state.stylesheet
        {
            watched.extend(active.watched_dirs.iter().cloned());
        }
        self.inner.targets.send_if_modified(|dirs| {
            if *dirs == watched {
                return false;
            }
            dirs.clone_from(&watched);
            true
        });
        let Generated {
            scheme,
            dark,
            request,
            stylesheet,
        } = match generated {
            Ok(generated) => generated,
            Err(error) => {
                self.record_failure(&mut state, &error, request_seq);
                return Err(error);
            }
        };
        let user_theme = stylesheet.map(|(mut meta, mut active)| {
            if let Some(old) = &state.snapshot.user_theme {
                // Compare metadata independently of the generation sequence.
                meta.revision = old.revision;
                if meta == *old
                    && state
                        .stylesheet
                        .as_ref()
                        .is_some_and(|s| s.preset == active.preset)
                {
                    active.payload.revision = old.revision;
                } else {
                    meta.revision = active.payload.revision;
                }
            }
            active.watched_dirs = watched;
            state.stylesheet = Some(active);
            meta
        });
        if user_theme.is_none() {
            state.stylesheet = None;
        }
        if reload
            && state.snapshot.last_error.is_none()
            && state.snapshot.dark == dark
            && state.snapshot.variant == request.variant
            && state.snapshot.backend == request.backend
            && state.snapshot.source == request.source
            && state.snapshot.user_theme == user_theme
            && state.snapshot.scheme == scheme
        {
            return Ok(GenerationOutcome::Committed(state.snapshot.clone()));
        }
        let gtk_status = if request.gtk_linking {
            self.inner.gtk.link(&scheme, dark)
        } else {
            match self.inner.gtk.revert() {
                GtkLinkStatus::Unlinked => GtkLinkStatus::Disabled,
                status => status,
            }
        };
        state.snapshot = ThemeSnapshot {
            user_theme,
            scheme,
            dark,
            source: request.source,
            variant: request.variant,
            backend: request.backend,
            gtk_status,
            last_error: None,
        };
        self.publish(&state.snapshot, UpdateKind::Live);
        Ok(GenerationOutcome::Committed(state.snapshot.clone()))
    }

    fn record_failure(&self, state: &mut State, error: &ThemeError, request_seq: u64) {
        let message = error.to_string();
        if state.latest_requested == Some(request_seq)
            && state.snapshot.last_error.as_ref() != Some(&message)
        {
            state.snapshot.last_error = Some(message);
            self.publish(&state.snapshot, UpdateKind::Live);
        }
    }

    pub(crate) async fn generate_next(
        &self,
        update: impl FnOnce(&mut GenerationRequest, &mut Selection),
    ) -> Result<GenerationOutcome, ThemeError> {
        self.generate_next_inner(update, false).await
    }

    async fn generate_next_inner(
        &self,
        update: impl FnOnce(&mut GenerationRequest, &mut Selection),
        reload: bool,
    ) -> Result<GenerationOutcome, ThemeError> {
        let (request, selection) = {
            let mut state = self.inner.state.lock().await;
            if reload && state.selection.id.is_none() {
                return Ok(GenerationOutcome::Superseded);
            }
            let Some(sequence) = state.latest_requested.unwrap_or_default().checked_add(1) else {
                return Ok(GenerationOutcome::Superseded);
            };
            let mut request = state.last_request.clone();
            update(&mut request, &mut state.selection);
            request.request_seq = sequence;
            state.latest_requested = Some(sequence);
            state.last_request = request.clone();
            (request, state.selection.clone())
        };
        self.generate_started(request, selection, reload).await
    }

    pub(crate) fn downgrade(&self) -> WeakThemeEngine {
        WeakThemeEngine {
            inner: Arc::downgrade(&self.inner),
            matugen_program: self.matugen_program.clone(),
        }
    }

    pub(crate) fn attach_hub(&self, hub: BusHub) {
        *self.inner.hub.lock().expect("theme hub lock poisoned") = Some(hub);
    }

    pub(crate) fn publish(&self, snapshot: &ThemeSnapshot, kind: UpdateKind) {
        let hub = self
            .inner
            .hub
            .lock()
            .expect("theme hub lock poisoned")
            .clone();
        if let Some(hub) = hub {
            let topic = TopicName::try_new("theme").expect("static theme topic is valid");
            let data =
                serde_json::to_value(snapshot).expect("ThemeSnapshot serialization is infallible");
            hub.publish_core_topic(topic, data, kind);
        }
    }
}

fn generate_scheme(
    request: &GenerationRequest,
    dark: bool,
    program: &Path,
) -> Result<ColorScheme, ThemeError> {
    if request.backend == ThemeBackend::Matugen {
        return generate_matugen(request, dark, program);
    }
    let seed = match &request.source {
        ThemeSource::Seed(seed) => parse_seed(seed)?,
        ThemeSource::WallpaperPath(path) => dominant_color_from_path(path)?,
        ThemeSource::WallpaperBytes(bytes) => dominant_color(bytes)?,
        ThemeSource::UserTheme(_) => {
            return Err(ThemeError::UserTheme("select a theme by ID".into()));
        }
    };
    Ok(ColorScheme::generate(seed, request.variant, dark))
}

#[derive(Debug, Deserialize)]
struct MatugenJson {
    mode: String,
    is_dark_mode: bool,
    colors: BTreeMap<String, MatugenRole>,
}

#[derive(Debug, Deserialize)]
struct MatugenRole {
    default: MatugenColor,
    dark: MatugenColor,
    light: MatugenColor,
}

#[derive(Debug, Deserialize)]
struct MatugenColor {
    color: String,
}

fn generate_matugen(
    request: &GenerationRequest,
    dark: bool,
    program: &Path,
) -> Result<ColorScheme, ThemeError> {
    let variant = match request.variant {
        ThemeVariant::Tonal => "scheme-tonal-spot",
        ThemeVariant::Vibrant => "scheme-vibrant",
        ThemeVariant::Expressive => "scheme-expressive",
        ThemeVariant::Fidelity => "scheme-fidelity",
        ThemeVariant::Neutral => "scheme-neutral",
        ThemeVariant::Mono => "scheme-monochrome",
        _ => "scheme-tonal-spot",
    };
    let mut command = Command::new(program);
    command
        .args(["--mode", if dark { "dark" } else { "light" }])
        .args(["--type", variant])
        .args(["--source-color-index", "0", "--json", "hex", "--quiet"])
        .args(["--include-image-in-json", "false"]);
    match &request.source {
        ThemeSource::UserTheme(_) => {
            return Err(ThemeError::UserTheme("select a theme by ID".into()));
        }
        ThemeSource::Seed(seed) => {
            let seed = parse_seed(seed)?.to_hex();
            command.args(["color", "hex", &seed]);
        }
        ThemeSource::WallpaperPath(path) => {
            command.arg("image").arg("--").arg(path);
        }
        ThemeSource::WallpaperBytes(bytes) => {
            let seed = dominant_color(bytes)?.to_hex();
            command.args(["color", "hex", &seed]);
        }
    }
    let output = command.output().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            ThemeError::MatugenUnavailable
        } else {
            ThemeError::MatugenFailed(error.to_string())
        }
    })?;
    if !output.status.success() {
        return Err(ThemeError::MatugenFailed(
            String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        ));
    }
    parse_matugen(&output.stdout, dark)
}

fn parse_matugen(bytes: &[u8], dark: bool) -> Result<ColorScheme, ThemeError> {
    let json: MatugenJson = serde_json::from_slice(bytes)
        .map_err(|error| ThemeError::MatugenFailed(format!("invalid JSON: {error}")))?;
    if json.is_dark_mode != dark || json.mode != if dark { "dark" } else { "light" } {
        return Err(ThemeError::MatugenFailed(
            "returned palette has the wrong mode".to_owned(),
        ));
    }
    let mut roles = BTreeMap::new();
    for (name, role) in json.colors {
        let default = normalize_matugen_color(&role.default.color)?;
        let selected = if dark {
            &role.dark.color
        } else {
            &role.light.color
        };
        if default != normalize_matugen_color(selected)? {
            return Err(ThemeError::MatugenFailed(format!(
                "role `{name}` disagrees with the selected mode"
            )));
        }
        roles.insert(name, default);
    }
    ColorScheme::from_map(&roles)
}

fn normalize_matugen_color(value: &str) -> Result<String, ThemeError> {
    parse_seed(value)
        .map(Rgb::to_hex)
        .map_err(|error| ThemeError::MatugenFailed(error.to_string()))
}
