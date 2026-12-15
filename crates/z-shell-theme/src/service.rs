//! Theme topic publication and `theme.*` core control commands.

use crate::engine::WeakThemeEngine;
use crate::{GenerationOutcome, ThemeEngine, ThemeError, ThemeSnapshot, ThemeSource};
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use z_shell_bus::{BusHub, CommandCall, CommandHandler, UpdateKind};
use z_shell_config::{ThemeBackend, ThemeMode, ThemeVariant, valid_theme_id};
use z_shell_protocol::{CommandInvokeResult, CommandName, ErrorCode, RpcError};

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ThemeSetParams {
    #[serde(deserialize_with = "theme_change")]
    user_theme: Option<Option<String>>,
    mode: Option<ThemeMode>,
    variant: Option<ThemeVariant>,
    seed: Option<String>,
    wallpaper: Option<PathBuf>,
    backend: Option<ThemeBackend>,
    gtk_linking: Option<bool>,
    local_hour: Option<u8>,
}

fn theme_change<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    let value = Option::<String>::deserialize(deserializer)?;
    if value.as_deref().is_some_and(|id| !valid_theme_id(id)) {
        return Err(serde::de::Error::custom("invalid user_theme ID"));
    }
    Ok(Some(value))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ThemeIdParams {
    id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BlobParams {
    token: String,
}

impl ThemeEngine {
    /// Publishes the current theme baseline and registers core theme commands.
    pub async fn register_bus(&self, hub: &BusHub) {
        self.attach_hub(hub.clone());
        self.publish(&self.snapshot().await, UpdateKind::SourceBaseline);
        self.register_commands(hub);
    }

    /// Synchronously installs a freshly constructed [`ThemeEngine`] onto `hub` before serving clients.
    pub fn install_on_bus(&self, hub: &BusHub) {
        self.attach_hub(hub.clone());
        if let Some(snapshot) = self.try_snapshot() {
            self.publish(&snapshot, UpdateKind::SourceBaseline);
        }
        self.register_commands(hub);
    }

    fn register_commands(&self, hub: &BusHub) {
        let weak = self.downgrade();
        register_get(hub, weak.clone());
        register_set(hub, weak.clone());
        register_retry(hub, weak.clone());
        for (name, description) in [
            (
                "theme.list",
                "List installed shell themes and validation diagnostics",
            ),
            (
                "theme.rescan",
                "Rescan shell themes and reload the selected theme",
            ),
            (
                "theme.preset",
                "Fetch the active theme's layout recommendations or preview a preset by ID",
            ),
            (
                "theme.fetch-blob",
                "Fetch a small active theme image (privileged host only)",
            ),
            (
                "theme.stylesheet",
                "Fetch committed shell CSS or preview a theme by ID",
            ),
        ] {
            let weak = weak.clone();
            hub.register_core_command(
                command(name),
                description,
                Arc::new(move |call| {
                    let engine = upgrade(&weak);
                    Box::pin(async move {
                        let engine = engine?;
                        if name == "theme.fetch-blob" {
                            if call.caller.role != z_shell_protocol::ClientRole::PrivilegedHost {
                                return Err(RpcError::new(ErrorCode::PermissionDenied, "theme.fetch-blob requires the privileged host channel"));
                            }
                            let params: BlobParams = parse_params(call.params.payload)?;
                            let (bytes, mime) = engine.fetch_theme_asset(&params.token).await.ok_or_else(|| RpcError::new(ErrorCode::NotFound, "unknown theme asset"))?;
                            // JSON arrays require up to four bytes per octet plus the RPC envelope.
                            if bytes.len() > (z_shell_protocol::MAX_FRAME_BYTES - 4096) / 4 {
                                return Err(RpcError::new(ErrorCode::ResourceExhausted, "use the media socket for large theme assets"));
                            }
                            return result(serde_json::json!({"mime":mime,"byte_len":bytes.len(),"bytes":bytes}));
                        }
                        if name == "theme.preset" {
                            let params: ThemeIdParams = parse_params(call.params.payload)?;
                            return result(serde_json::json!(engine.preset(params.id).await.map_err(theme_rpc_error)?));
                        }
                        if name == "theme.stylesheet" {
                            let params: ThemeIdParams = parse_params(call.params.payload)?;
                            let payload = engine
                                .stylesheet(params.id)
                                .await
                                .map_err(theme_rpc_error)?;
                            return result(serde_json::json!(payload));
                        }
                        if name == "theme.rescan"
                            && let Err(error) = engine.rescan_and_reload().await
                        {
                            // Broken themes still appear in the catalog with their diagnostics.
                            tracing::warn!(%error, "theme reload failed");
                        }
                        result(serde_json::json!(
                            engine.list_themes().await.map_err(theme_rpc_error)?
                        ))
                    })
                }),
            );
        }
    }
}

fn register_get(hub: &BusHub, engine: WeakThemeEngine) {
    let handler: CommandHandler = Arc::new(move |_call: CommandCall| {
        let engine = engine.clone();
        Box::pin(async move {
            let engine = upgrade(&engine)?;
            result(snapshot_json(engine.snapshot().await)?)
        })
    });
    hub.register_core_command(
        command("theme.get"),
        "Return the last committed Material color scheme",
        handler,
    );
}

fn register_set(hub: &BusHub, engine: WeakThemeEngine) {
    let handler: CommandHandler = Arc::new(move |call: CommandCall| {
        let engine = engine.clone();
        Box::pin(async move {
            let engine = upgrade(&engine)?;
            let params: ThemeSetParams = parse_params(call.params.payload)?;
            if params.seed.is_some() && params.wallpaper.is_some() {
                return Err(RpcError::new(
                    ErrorCode::InvalidParams,
                    "theme.set accepts either seed or wallpaper, not both",
                ));
            }
            if params
                .wallpaper
                .as_ref()
                .is_some_and(|path| path.as_os_str().is_empty())
            {
                return Err(RpcError::new(
                    ErrorCode::InvalidParams,
                    "theme.set wallpaper must not be empty",
                ));
            }
            let outcome = engine
                .generate_next(|request, selection| {
                    if let Some(id) = params.user_theme {
                        selection.id = id;
                    }
                    if params.seed.is_some() || params.wallpaper.is_some() {
                        selection.explicit_source = true;
                    }
                    if let Some(mode) = params.mode {
                        request.mode = mode;
                    }
                    if let Some(variant) = params.variant {
                        request.variant = variant;
                    }
                    if let Some(backend) = params.backend {
                        request.backend = backend;
                    }
                    if let Some(gtk_linking) = params.gtk_linking {
                        request.gtk_linking = gtk_linking;
                    }
                    if let Some(local_hour) = params.local_hour {
                        request.local_hour = local_hour;
                    }
                    if let Some(seed) = params.seed {
                        request.source = ThemeSource::Seed(seed);
                    } else if let Some(wallpaper) = params.wallpaper {
                        request.source = ThemeSource::WallpaperPath(wallpaper);
                    }
                })
                .await;
            let snapshot = outcome_snapshot(&engine, outcome).await?;
            result(snapshot_json(snapshot)?)
        })
    });
    hub.register_core_command(
        command("theme.set"),
        "Generate a theme from updated mode, variant, source, backend, or GTK settings",
        handler,
    );
}

fn register_retry(hub: &BusHub, engine: WeakThemeEngine) {
    let handler: CommandHandler = Arc::new(move |_call: CommandCall| {
        let engine = engine.clone();
        Box::pin(async move {
            let engine = upgrade(&engine)?;
            let outcome = engine.generate_next(|_, _| {}).await;
            let snapshot = outcome_snapshot(&engine, outcome).await?;
            result(snapshot_json(snapshot)?)
        })
    });
    hub.register_core_command(
        command("theme.retry"),
        "Retry the latest generation request with a new sequence number",
        handler,
    );
}

fn upgrade(engine: &WeakThemeEngine) -> Result<ThemeEngine, RpcError> {
    engine
        .upgrade()
        .ok_or_else(|| RpcError::new(ErrorCode::Internal, "theme engine has been shut down"))
}

async fn outcome_snapshot(
    engine: &ThemeEngine,
    outcome: Result<GenerationOutcome, ThemeError>,
) -> Result<ThemeSnapshot, RpcError> {
    match outcome.map_err(theme_rpc_error)? {
        GenerationOutcome::Committed(snapshot) => Ok(snapshot),
        GenerationOutcome::Superseded => Ok(engine.snapshot().await),
    }
}

fn parse_params<T: serde::de::DeserializeOwned>(payload: Option<Value>) -> Result<T, RpcError> {
    serde_json::from_value(payload.unwrap_or_else(|| Value::Object(Default::default()))).map_err(
        |error| {
            RpcError::new(
                ErrorCode::InvalidParams,
                format!("invalid theme parameters: {error}"),
            )
        },
    )
}

fn theme_rpc_error(error: ThemeError) -> RpcError {
    let code = match &error {
        ThemeError::InvalidSeed(_) | ThemeError::InvalidPalette(_) | ThemeError::UserTheme(_) => {
            ErrorCode::InvalidParams
        }
        ThemeError::MatugenUnavailable => ErrorCode::Disabled,
        _ => ErrorCode::Internal,
    };
    RpcError::new(code, error.to_string())
}

fn snapshot_json(snapshot: ThemeSnapshot) -> Result<Value, RpcError> {
    serde_json::to_value(snapshot).map_err(|error| {
        RpcError::new(
            ErrorCode::Internal,
            format!("could not serialize theme snapshot: {error}"),
        )
    })
}

fn result(data: Value) -> Result<CommandInvokeResult, RpcError> {
    Ok(CommandInvokeResult {
        message: None,
        data: Some(data),
    })
}

fn command(name: &str) -> CommandName {
    CommandName::try_new(name).expect("static theme command name is valid")
}
