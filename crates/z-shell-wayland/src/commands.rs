use std::sync::Arc;

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use wayland_protocols_wlr::output_power_management::v1::client::zwlr_output_power_v1::Mode;
use z_shell_bus::{BusHub, CommandCall};
use z_shell_protocol::{
    CommandInvokeParams, CommandInvokeResult, CommandName, ErrorCode, MAX_SAFE_JS_INT, RpcError,
};

use crate::OutputPowerMode;
use crate::outputs::PowerTarget;
use crate::state::State;

const ACK: CommandInvokeResult = CommandInvokeResult {
    message: None,
    data: None,
};

#[derive(Clone, Copy)]
enum Action {
    ActivateWorkspace,
    ActivateWindow,
    CloseWindow,
}

impl Action {
    fn parse(self, params: &CommandInvokeParams) -> Result<Command, RpcError> {
        let selector = |name, position| selector(params, name, position);
        match self {
            Self::ActivateWorkspace => Ok(Command::ActivateWorkspace(id(
                selector("workspace_id", 0),
                "workspace_id",
            )?)),
            Self::ActivateWindow => Ok(Command::ActivateWindow(id(
                selector("window_id", 0),
                "window_id",
            )?)),
            Self::CloseWindow => Ok(Command::CloseWindow(id(
                selector("window_id", 0),
                "window_id",
            )?)),
        }
    }
}

enum Selector<'a> {
    Id(u64),
    Text(&'a str),
}

fn selector<'a>(
    params: &'a CommandInvokeParams,
    name: &str,
    position: usize,
) -> Option<Selector<'a>> {
    match params.payload.as_ref().and_then(|value| value.get(name)) {
        Some(Value::Number(id)) => id.as_u64().map(Selector::Id),
        Some(Value::String(text)) => Some(Selector::Text(text)),
        Some(_) => None,
        None => params.args.get(position).map(|text| Selector::Text(text)),
    }
}

fn id(selector: Option<Selector<'_>>, name: &str) -> Result<u64, RpcError> {
    let id = match selector {
        Some(Selector::Id(id)) => Some(id),
        Some(Selector::Text(text)) => text.parse().ok(),
        None => None,
    };
    id.filter(|&id| (1..=MAX_SAFE_JS_INT).contains(&id))
        .ok_or_else(|| {
            RpcError::new(
                ErrorCode::InvalidParams,
                format!("{name} must be a positive instance ID"),
            )
        })
}

pub(crate) enum Command {
    ActivateWorkspace(u64),
    ActivateWindow(u64),
    CloseWindow(u64),
    SetPower(PowerTarget, Mode),
}

impl Command {
    pub(crate) fn execute(self, state: &State) -> Result<(), RpcError> {
        match self {
            Self::ActivateWorkspace(id) => state.workspaces.activate(id),
            Self::ActivateWindow(id) => state.windows.activate(id),
            Self::CloseWindow(id) => state.windows.close(id),
            Self::SetPower(target, mode) => state.outputs.set_power(target, mode),
        }
    }
}

pub(crate) struct Request {
    pub(crate) command: Command,
    pub(crate) reply: oneshot::Sender<Result<(), RpcError>>,
}

pub(crate) fn register(hub: &BusHub, sender: &mpsc::Sender<Request>) {
    for (name, description, action) in [
        (
            "wayland.workspace.activate",
            "Activate a Wayland workspace",
            Action::ActivateWorkspace,
        ),
        (
            "wayland.window.activate",
            "Activate a Wayland window",
            Action::ActivateWindow,
        ),
        (
            "wayland.window.close",
            "Ask a Wayland window to close",
            Action::CloseWindow,
        ),
    ] {
        let sender = sender.clone();
        hub.register_core_command(
            CommandName::try_new(name).expect("static Wayland command name is valid"),
            description,
            Arc::new(move |call: CommandCall| {
                let command = action.parse(&call.params);
                let sender = sender.clone();
                Box::pin(async move {
                    let command = command?;
                    send(&sender, command).await?;
                    Ok(ACK)
                })
            }),
        );
    }
}

pub(crate) async fn send(sender: &mpsc::Sender<Request>, command: Command) -> Result<(), RpcError> {
    let disconnected = || RpcError::new(ErrorCode::Disabled, "wayland is disconnected");
    let all_output_power = matches!(command, Command::SetPower(PowerTarget::All, _));
    let (reply, result) = oneshot::channel();
    sender
        .send(Request { command, reply })
        .await
        .map_err(|_| disconnected())?;
    result.await.map_err(|_| {
        if all_output_power {
            // A worker can disconnect during flush, after sending some power requests.
            RpcError::new(
                ErrorCode::Internal,
                "wayland display power request was not confirmed",
            )
        } else {
            disconnected()
        }
    })?
}

pub(crate) fn register_display_power<F, Fut>(
    hub: &BusHub,
    native: Option<&mpsc::Sender<Request>>,
    set_all_power: F,
) where
    F: Fn(OutputPowerMode) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), RpcError>> + Send + 'static,
{
    let native = native.cloned();
    hub.register_core_command(
        CommandName::try_new("wayland.display_power.set").expect("static Wayland command name"),
        "Set power for one Wayland output or all outputs",
        Arc::new(move |call: CommandCall| {
            let target = selector(&call.params, "output_instance_id", 0);
            let mode = match selector(&call.params, "mode", 1) {
                Some(Selector::Text("on")) => OutputPowerMode::On,
                Some(Selector::Text("off")) => OutputPowerMode::Off,
                _ => {
                    return Box::pin(async {
                        Err(RpcError::new(
                            ErrorCode::InvalidParams,
                            "mode must be 'on' or 'off'",
                        ))
                    });
                }
            };
            if let Some(Selector::Text("all")) = target {
                let result = set_all_power(mode);
                Box::pin(async move {
                    result.await?;
                    Ok(ACK)
                })
            } else {
                let id = id(target, "output_instance_id");
                let native = native.clone();
                Box::pin(async move {
                    let target = PowerTarget::Output(id?);
                    let sender = native.as_ref().ok_or_else(|| {
                        RpcError::new(ErrorCode::Disabled, "wayland is disconnected")
                    })?;
                    send(sender, Command::SetPower(target, mode.into())).await?;
                    Ok(ACK)
                })
            }
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn all_output_power_distinguishes_missing_worker_from_missing_reply() {
        let (sender, mut receiver) = mpsc::channel(1);
        let command = || Command::SetPower(PowerTarget::All, Mode::Off);
        let (result, ()) = tokio::join!(send(&sender, command()), async {
            drop(receiver.recv().await.expect("worker received the request"));
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::Internal);

        drop(receiver);
        assert_eq!(
            send(&sender, command()).await.unwrap_err().code,
            ErrorCode::Disabled
        );
    }
}
