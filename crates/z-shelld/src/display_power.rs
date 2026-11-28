use std::collections::BTreeMap;
use std::future;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::json;
use tokio::sync::{broadcast, oneshot, watch};
use z_shell_bus::{BusHub, CommandCall};
use z_shell_protocol::{
    ClientRole, CommandInvokeResult, CommandName, ErrorCode, MAX_SAFE_JS_INT, PluginId, RpcError,
    ServerMessage,
};
use z_shell_session::{idle::ScreenOffBackend, service::SessionService};
use z_shell_wayland::{CapabilityState, OutputPowerMode, WaylandHandle};

use crate::plugins::PluginService;

// The Niri socket request can take 5 seconds before the Host reports its result.
const REPLY_TIMEOUT: Duration = Duration::from_secs(7);
const ACK: CommandInvokeResult = CommandInvokeResult {
    message: None,
    data: None,
};

#[derive(Debug)]
pub(super) enum PowerFailure {
    Rejected(RpcError),
    Uncertain(RpcError),
}

impl PowerFailure {
    pub(super) fn into_rpc(self) -> RpcError {
        match self {
            Self::Rejected(error) | Self::Uncertain(error) => error,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(transparent)]
struct LeaseId(u64);

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, serde::Serialize)]
#[serde(transparent)]
struct RequestId(u64);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scope {
    plugin_id: PluginId,
    content_digest: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Unregister {
    lease_id: LeaseId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    request_id: RequestId,
    lease_id: LeaseId,
    ok: bool,
    error: Option<String>,
}

struct Lease {
    id: LeaseId,
    owner: u64,
    scope: Arc<Scope>,
    epoch: u64,
    approval_readable: bool,
    pending: BTreeMap<RequestId, oneshot::Sender<Result<(), RpcError>>>,
}

#[derive(Default)]
struct State {
    next_id: u64,
    lease: Option<Lease>,
}

impl State {
    fn allocate_id(&mut self) -> Result<u64, RpcError> {
        if self.next_id == MAX_SAFE_JS_INT {
            return Err(RpcError::new(
                ErrorCode::ResourceExhausted,
                "display power IDs exhausted",
            ));
        }
        self.next_id += 1;
        Ok(self.next_id)
    }
}

pub(super) struct DisplayPower {
    hub: BusHub,
    native: Option<Weak<WaylandHandle>>,
    native_capability: Option<watch::Receiver<CapabilityState>>,
    plugins: Weak<PluginService>,
    session: Weak<SessionService>,
    state: Mutex<State>,
}

impl DisplayPower {
    pub(super) fn install(
        hub: &BusHub,
        native: Option<&Arc<WaylandHandle>>,
        plugins: &Arc<PluginService>,
        session: &Arc<SessionService>,
    ) -> Arc<Self> {
        let power = Arc::new(Self {
            hub: hub.clone(),
            native: native.map(Arc::downgrade),
            native_capability: native.map(|handle| handle.display_power_capability()),
            plugins: Arc::downgrade(plugins),
            session: Arc::downgrade(session),
            state: Mutex::new(State::default()),
        });
        let weak = Arc::downgrade(&power);
        z_shell_wayland::register_display_power_command(
            hub,
            native.map(Arc::as_ref),
            move |mode| {
                let power = weak.upgrade();
                async move {
                    power
                        .ok_or_else(unavailable)?
                        .set_all_power(mode)
                        .await
                        .map_err(PowerFailure::into_rpc)
                }
            },
        );
        power.register_command(
            "host.display-power.register",
            "Register display power fallback",
            Self::register,
        );
        power.register_command(
            "host.display-power.unregister",
            "Release display power fallback",
            |power, owner, params| future::ready(power.unregister(owner, params)),
        );
        power.register_command(
            "host.display-power.reply",
            "Reply to a display power request",
            Self::reply,
        );
        power
    }

    pub(super) async fn set_all_power(&self, mode: OutputPowerMode) -> Result<(), PowerFailure> {
        let native = self.native.as_ref().and_then(Weak::upgrade);
        prefer_native(
            native
                .as_ref()
                .map(|handle| handle.set_all_outputs_power(mode)),
            || self.dispatch(mode),
        )
        .await
    }

    pub(super) async fn monitor(&self, mut registry: watch::Receiver<()>) {
        let mut retired = self.hub.subscribe_client_retired();
        let mut native = self.native_capability.clone();
        {
            let state = self.state.lock().expect("display power lock poisoned");
            self.publish_backend(&state);
        }
        self.refresh_lease().await;
        loop {
            tokio::select! {
                result = retired.recv() => match result {
                    Ok(caller) if caller.role == ClientRole::PrivilegedHost => {
                        let mut state = self.state.lock().expect("display power lock poisoned");
                        if state.lease.as_ref().is_some_and(|lease| lease.owner == caller.client_id) {
                            state.lease = None;
                            self.publish_backend(&state);
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => self.refresh_lease().await,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                result = registry.changed() => {
                    if result.is_err() { break; }
                    self.refresh_lease().await;
                }
                result = async {
                    match native.as_mut() {
                        Some(rx) => rx.changed().await,
                        None => future::pending().await,
                    }
                } => {
                    if result.is_err() { native = None; }
                    let state = self.state.lock().expect("display power lock poisoned");
                    self.publish_backend(&state);
                }
            }
        }
    }

    fn register_command<T, Fut>(
        self: &Arc<Self>,
        name: &'static str,
        description: &'static str,
        run: fn(Arc<Self>, u64, T) -> Fut,
    ) where
        T: DeserializeOwned + 'static,
        Fut: Future<Output = Result<CommandInvokeResult, RpcError>> + Send + 'static,
    {
        let weak = Arc::downgrade(self);
        self.hub.register_core_command(
            CommandName::try_new(name).expect("static display power command name"),
            description,
            Arc::new(move |call: CommandCall| {
                let power = weak.upgrade();
                Box::pin(async move {
                    if call.caller.role != ClientRole::PrivilegedHost {
                        return Err(permission_denied());
                    }
                    let params = serde_json::from_value(call.params.payload.unwrap_or_default())
                        .map_err(|error| {
                            RpcError::new(ErrorCode::InvalidParams, error.to_string())
                        })?;
                    let power = power.ok_or_else(unavailable)?;
                    run(power, call.caller.client_id, params).await
                })
            }),
        );
    }

    async fn register(
        self: Arc<Self>,
        owner: u64,
        scope: Scope,
    ) -> Result<CommandInvokeResult, RpcError> {
        self.validate_lease().await?;
        let scope = Arc::new(scope);
        let epoch = self
            .approval_epoch(Arc::clone(&scope))
            .await?
            .ok_or_else(permission_denied)?;
        let mut state = self.state.lock().expect("display power lock poisoned");
        if !self.hub.is_client_active(owner) {
            return Err(permission_denied());
        }
        if state.lease.is_some() {
            return Err(RpcError::new(
                ErrorCode::AlreadyExists,
                "display power provider already registered",
            ));
        }
        let lease_id = LeaseId(state.allocate_id()?);
        state.lease = Some(Lease {
            id: lease_id,
            owner,
            scope,
            epoch,
            approval_readable: true,
            pending: BTreeMap::new(),
        });
        self.publish_backend(&state);
        Ok(CommandInvokeResult {
            data: Some(json!({ "lease_id": lease_id })),
            message: None,
        })
    }

    fn unregister(&self, owner: u64, params: Unregister) -> Result<CommandInvokeResult, RpcError> {
        let mut state = self.state.lock().expect("display power lock poisoned");
        self.prune_disconnected(&mut state);
        owned_lease(&mut state, owner, params.lease_id)?;
        state.lease = None;
        self.publish_backend(&state);
        Ok(ACK)
    }

    async fn reply(
        self: Arc<Self>,
        owner: u64,
        params: Reply,
    ) -> Result<CommandInvokeResult, RpcError> {
        self.validate_lease().await?;
        let mut state = self.state.lock().expect("display power lock poisoned");
        let lease = owned_lease(&mut state, owner, params.lease_id)?;
        let sender = lease.pending.remove(&params.request_id).ok_or_else(|| {
            RpcError::new(
                ErrorCode::NotFound,
                "display power request is no longer pending",
            )
        })?;
        let result = if params.ok {
            Ok(())
        } else {
            Err(RpcError::new(
                ErrorCode::Internal,
                params
                    .error
                    .unwrap_or_else(|| "display power provider failed".to_owned()),
            ))
        };
        let _ = sender.send(result);
        Ok(ACK)
    }

    async fn dispatch(&self, mode: OutputPowerMode) -> Result<(), PowerFailure> {
        let lease_id = self
            .validate_lease()
            .await
            .map_err(PowerFailure::Rejected)?
            .ok_or_else(|| PowerFailure::Rejected(unavailable()))?;
        let (_request, result) = {
            let mut state = self.state.lock().expect("display power lock poisoned");
            if state
                .lease
                .as_ref()
                .is_none_or(|lease| lease.id != lease_id || !lease.approval_readable)
            {
                return Err(PowerFailure::Rejected(unavailable()));
            }
            let request_id = RequestId(state.allocate_id().map_err(PowerFailure::Rejected)?);
            let lease = state.lease.as_mut().expect("validated display power lease");
            self.hub
                .try_enqueue_control(
                    lease.owner,
                    &ServerMessage::notification(
                        "host.display-power.dispatch",
                        json!({ "request_id": request_id, "lease_id": lease.id, "mode": mode }),
                    ),
                )
                .map_err(PowerFailure::Rejected)?;
            // Replies take the same lock, so only successfully queued requests need a sender.
            let (sender, result) = oneshot::channel();
            lease.pending.insert(request_id, sender);
            (
                PendingRequest {
                    power: self,
                    lease_id: lease.id,
                    request_id,
                },
                result,
            )
        };
        let reply = tokio::time::timeout(REPLY_TIMEOUT, result)
            .await
            .map_err(|_| {
                PowerFailure::Uncertain(RpcError::new(
                    ErrorCode::Timeout,
                    "display power provider did not reply",
                ))
            })?;
        reply
            .unwrap_or_else(|_| {
                Err(RpcError::new(
                    ErrorCode::Disabled,
                    "display power lease ended before replying",
                ))
            })
            .map_err(PowerFailure::Uncertain)
    }

    async fn approval_epoch(&self, scope: Arc<Scope>) -> Result<Option<u64>, RpcError> {
        let plugins = self.plugins.upgrade().ok_or_else(unavailable)?;
        tokio::task::spawn_blocking(move || {
            plugins.display_power_grant_epoch(&scope.plugin_id, &scope.content_digest)
        })
        .await
        .map_err(|_| RpcError::new(ErrorCode::Internal, "display power approval task stopped"))?
    }

    async fn refresh_lease(&self) {
        if let Err(error) = self.validate_lease().await {
            tracing::warn!(%error, "could not read display power approval");
        }
    }

    async fn validate_lease(&self) -> Result<Option<LeaseId>, RpcError> {
        loop {
            let (id, scope) = {
                let mut state = self.state.lock().expect("display power lock poisoned");
                self.prune_disconnected(&mut state);
                let Some(lease) = &state.lease else {
                    return Ok(None);
                };
                (lease.id, Arc::clone(&lease.scope))
            };
            let approved_epoch = self.approval_epoch(scope).await;
            let mut state = self.state.lock().expect("display power lock poisoned");
            self.prune_disconnected(&mut state);
            let Some(lease) = state.lease.as_mut().filter(|lease| lease.id == id) else {
                continue;
            };
            match approved_epoch {
                Ok(Some(epoch)) if epoch == lease.epoch => {
                    if !std::mem::replace(&mut lease.approval_readable, true) {
                        self.publish_backend(&state);
                    }
                    return Ok(Some(id));
                }
                Err(error) => {
                    // Pause dispatch until the next successful read without destroying the lease.
                    if std::mem::replace(&mut lease.approval_readable, false) {
                        self.publish_backend(&state);
                    }
                    return Err(error);
                }
                Ok(_) => {}
            }
            state.lease = None;
            self.publish_backend(&state);
            return Ok(None);
        }
    }

    fn prune_disconnected(&self, state: &mut State) {
        if state
            .lease
            .as_ref()
            .is_some_and(|lease| !self.hub.is_client_active(lease.owner))
        {
            state.lease = None;
            self.publish_backend(state);
        }
    }

    fn publish_backend(&self, state: &State) {
        if let Some(session) = self.session.upgrade() {
            let backend = if self
                .native_capability
                .as_ref()
                .is_some_and(|rx| *rx.borrow() == CapabilityState::Controllable)
            {
                ScreenOffBackend::Wayland
            } else if state
                .lease
                .as_ref()
                .is_some_and(|lease| lease.approval_readable)
            {
                ScreenOffBackend::Plugin
            } else {
                ScreenOffBackend::Unavailable
            };
            session.set_screen_off_backend(backend);
        }
    }
}

struct PendingRequest<'a> {
    power: &'a DisplayPower,
    lease_id: LeaseId,
    request_id: RequestId,
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        let mut state = self
            .power
            .state
            .lock()
            .expect("display power lock poisoned");
        if let Some(lease) = &mut state.lease
            && lease.id == self.lease_id
        {
            lease.pending.remove(&self.request_id);
        }
    }
}

fn owned_lease(state: &mut State, owner: u64, id: LeaseId) -> Result<&mut Lease, RpcError> {
    let missing = || {
        RpcError::new(
            ErrorCode::NotFound,
            "display power lease is no longer active",
        )
    };
    let lease = state.lease.as_mut().ok_or_else(missing)?;
    if lease.owner != owner {
        return Err(permission_denied());
    }
    if lease.id != id {
        return Err(missing());
    }
    Ok(lease)
}

fn unavailable() -> RpcError {
    RpcError::new(ErrorCode::Disabled, "no display power backend is available")
}

fn permission_denied() -> RpcError {
    RpcError::new(
        ErrorCode::PermissionDenied,
        "display power provider permission denied",
    )
}

async fn prefer_native<Fut: Future<Output = Result<(), PowerFailure>>>(
    native: Option<impl Future<Output = Result<(), RpcError>>>,
    fallback: impl FnOnce() -> Fut,
) -> Result<(), PowerFailure> {
    if let Some(native) = native {
        match native.await {
            Err(error) if error.code == ErrorCode::Disabled => {}
            Ok(()) => return Ok(()),
            Err(error) => return Err(PowerFailure::Uncertain(error)),
        }
    }
    fallback().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn native_result_only_falls_back_when_disabled() {
        for result in [
            Ok(()),
            Err(RpcError::new(ErrorCode::Internal, "native failed")),
        ] {
            let expected = result.as_ref().err().map(|error| error.code);
            let actual = prefer_native(Some(future::ready(result)), || -> future::Ready<_> {
                panic!("the plugin must not receive a native success or non-disabled error");
            })
            .await;
            assert_eq!(actual.err().map(|error| error.into_rpc().code), expected);
        }
    }

    #[tokio::test]
    async fn native_disabled_dispatches_once_to_fallback() {
        let mut dispatched = 0;
        prefer_native(Some(future::ready(Err(unavailable()))), || {
            dispatched += 1;
            future::ready(Ok(()))
        })
        .await
        .unwrap();
        assert_eq!(dispatched, 1);
    }
}
