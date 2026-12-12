mod mock;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use mock::{Mock, Protocols, Request};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::broadcast::error::TryRecvError;
use wayland_protocols_wlr::output_power_management::v1::server::zwlr_output_power_v1::Mode;
use z_shell_bus::hub::ClientOutbound;
use z_shell_bus::{BusHub, CallerContext};
use z_shell_protocol::{
    ClientMessage, ClientRole, CommandInvokeParams, CommandInvokeResult, CommandName, ErrorCode,
    PROTOCOL_VERSION, RequestId, RpcError, ServerMessage, TopicUpdate, methods,
};
use z_shell_wayland::{
    FocusSnapshot, FocusedWindow, OutputPowerMode, WaylandHandle, connect_stream, install_on_bus,
    publish_disconnected_baselines, register_display_power_command,
};

const OUTPUTS: &str = "wayland.outputs";
const WORKSPACES: &str = "wayland.workspaces";
const WINDOWS: &str = "wayland.windows";
const POWER: &str = "wayland.display_power";

struct Observer {
    hub: BusHub,
    client_id: u64,
    outbound: ClientOutbound,
    _media: TempDir,
}

impl Observer {
    async fn new() -> Self {
        let media = tempfile::tempdir().unwrap();
        let hub = BusHub::new("test", media.path().to_owned());
        let (client_id, outbound) = hub.register_client(ClientRole::Public).unwrap();
        let observer = Self {
            hub,
            client_id,
            outbound,
            _media: media,
        };
        observer
            .request(
                methods::BUS_HELLO,
                json!({"protocol_version": PROTOCOL_VERSION}),
            )
            .await;
        // The hub accepts subscriptions only to existing topics.
        publish_disconnected_baselines(&observer.hub);
        for topic in [OUTPUTS, WORKSPACES, WINDOWS, POWER] {
            let snapshot = observer
                .request(methods::TOPIC_SUBSCRIBE, json!({"topic": topic}))
                .await;
            assert_eq!(snapshot["data"]["capability"], "disconnected", "{topic}");
        }
        observer
    }

    async fn next(&self) -> ServerMessage {
        let line = tokio::time::timeout(Duration::from_secs(3), self.outbound.next_line())
            .await
            .expect("no bus frame")
            .expect("bus client disconnected");
        serde_json::from_str(&line).unwrap()
    }

    async fn request(&self, method: &str, params: Value) -> Value {
        let id = RequestId::try_number(1).unwrap();
        self.hub.handle_inline_message(
            self.client_id,
            ClientMessage::request(id.clone(), method, Some(params)),
        );
        match self.next().await {
            ServerMessage::Ok { id: actual, result } if actual == id => result,
            message => panic!("{method} failed: {message:?}"),
        }
    }

    async fn update(&self, baseline: bool) -> TopicUpdate {
        let ServerMessage::Notification { method, params } = self.next().await else {
            panic!("expected topic.update notification");
        };
        assert_eq!(method, methods::TOPIC_UPDATE);
        let update: TopicUpdate = serde_json::from_value(params).unwrap();
        assert_eq!(update.source_baseline, baseline, "{update:?}");
        update
    }

    async fn updates(&self, baseline: bool, topics: &[&str]) -> HashMap<String, Value> {
        let mut updates = HashMap::new();
        for _ in topics {
            let update = self.update(baseline).await;
            assert!(
                topics.contains(&update.topic.as_str()),
                "unexpected update: {update:?}"
            );
            assert!(
                updates
                    .insert(update.topic.to_string(), update.data)
                    .is_none()
            );
        }
        updates
    }

    async fn invoke(
        &self,
        name: &str,
        args: Vec<String>,
        payload: Option<Value>,
    ) -> Result<CommandInvokeResult, RpcError> {
        tokio::time::timeout(
            Duration::from_secs(3),
            self.hub.invoke_command(
                CallerContext {
                    client_id: self.client_id,
                    role: ClientRole::Public,
                },
                CommandInvokeParams {
                    name: CommandName::try_new(name).unwrap(),
                    args,
                    payload,
                },
            ),
        )
        .await
        .expect("Wayland command did not reply")
    }

    fn install(&self, stream: std::os::unix::net::UnixStream) -> Arc<WaylandHandle> {
        let handle = Arc::new(install_on_bus(&self.hub, connect_stream(stream).unwrap()));
        let weak = Arc::downgrade(&handle);
        register_display_power_command(&self.hub, Some(&handle), move |mode| {
            let handle = weak.upgrade();
            async move {
                let handle =
                    handle.ok_or_else(|| RpcError::new(ErrorCode::Disabled, "disconnected"))?;
                handle.set_all_outputs_power(mode).await
            }
        });
        handle
    }

    async fn add_second_output_and_wait(&self, compositor: &mut Mock) -> Value {
        compositor.act(|state, handle| state.add_second_output(handle));
        let mut output_update = None;
        let mut power_ready = false;
        while output_update.is_none() || !power_ready {
            let update = self.update(false).await;
            match update.topic.as_str() {
                OUTPUTS => output_update = Some(update.data),
                POWER => power_ready = update.data["outputs"][1]["mode"] == "on",
                _ => panic!("unexpected update: {update:?}"),
            }
        }
        output_update.unwrap()
    }
}

#[tokio::test]
async fn full_compositor_settles_then_publishes_live_changes_and_forwards_controls() {
    let observer = Observer::new().await;
    let (mut compositor, stream) = Mock::start(Protocols::Full);
    let _service = observer.install(stream);
    let baseline = observer
        .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await;
    assert_eq!(baseline[OUTPUTS]["capability"], "readable");
    for topic in [WORKSPACES, WINDOWS, POWER] {
        assert_eq!(baseline[topic]["capability"], "controllable", "{topic}");
    }
    let output = &baseline[OUTPUTS]["outputs"][0];
    let output_id = output["output_instance_id"].as_u64().unwrap();
    assert_eq!(
        *output,
        json!({
            "output_instance_id": output_id, "name": "DP-1", "description": "Mock monitor 1",
            "make": "Mock Make", "model": "Mock Model", "x": -200, "y": 30, "width": 1500,
            "height": 840, "mode_width": 3200, "mode_height": 1800, "refresh_mhz": 59950,
            "scale": 2, "physical_width_mm": 520, "physical_height_mm": 290
        })
    );
    let group = &baseline[WORKSPACES]["groups"][0];
    assert_eq!(group["output_instance_ids"], json!([output_id]));
    let workspace = &baseline[WORKSPACES]["workspaces"][0];
    let workspace_id = workspace["workspace_id"].as_u64().unwrap();
    assert_eq!(
        *workspace,
        json!({
            "workspace_id": workspace_id, "group_id": group["group_id"], "name": "One",
            "id_str": "mock:one", "coordinates": [2, 3], "active": true, "urgent": true,
            "hidden": false, "capabilities": ["activate"]
        })
    );
    let window = &baseline[WINDOWS]["windows"][0];
    let window_id = window["window_id"].as_u64().unwrap();
    assert_eq!(
        *window,
        json!({
            "window_id": window_id, "title": "Document", "app_id": "com.example.Editor",
            "output_instance_ids": [output_id], "activated": true, "minimized": false,
            "maximized": true, "fullscreen": true
        })
    );
    assert_eq!(
        baseline[POWER]["outputs"],
        json!([{"output_instance_id": output_id, "mode": "on"}])
    );

    compositor.act(|state, _| state.stage_changes());
    let power = observer.update(false).await;
    assert_eq!(
        power.topic.as_str(),
        POWER,
        "uncommitted protocol state leaked"
    );
    assert_eq!(power.data["outputs"][0]["mode"], "off");
    compositor.act(|state, _| state.finish_changes());
    let live = observer
        .updates(false, &[OUTPUTS, WORKSPACES, WINDOWS])
        .await;
    assert_eq!(live[OUTPUTS]["outputs"][0]["x"], -500);
    assert_eq!(live[WORKSPACES]["workspaces"][0]["hidden"], true);
    assert_eq!(live[WORKSPACES]["workspaces"][0]["active"], false);
    assert_eq!(live[WINDOWS]["windows"][0]["title"], "Edited document");
    assert_eq!(live[WINDOWS]["windows"][0]["minimized"], true);
    assert_eq!(live[WINDOWS]["windows"][0]["activated"], false);

    observer
        .invoke(
            "wayland.workspace.activate",
            vec![],
            Some(json!({"workspace_id": workspace_id})),
        )
        .await
        .unwrap();
    compositor.expect(Request::ActivateWorkspace).await;
    compositor.expect(Request::CommitWorkspaces).await;
    observer
        .invoke("wayland.window.activate", vec![window_id.to_string()], None)
        .await
        .unwrap();
    compositor.expect(Request::ActivateWindow).await;
    observer
        .invoke(
            "wayland.window.close",
            vec![],
            Some(json!({"window_id": window_id})),
        )
        .await
        .unwrap();
    compositor.expect(Request::CloseWindow).await;
    assert_eq!(
        observer.updates(false, &[WINDOWS]).await[WINDOWS]["windows"],
        json!([])
    );
    let closed = observer
        .invoke("wayland.window.close", vec![window_id.to_string()], None)
        .await
        .unwrap_err();
    assert_eq!(closed.code, ErrorCode::NotFound);
    observer
        .invoke(
            "wayland.display_power.set",
            vec![],
            Some(json!({"output_instance_id": output_id, "mode": "on"})),
        )
        .await
        .unwrap();
    compositor.expect(Request::SetPower(1, Mode::On)).await;
    assert_eq!(
        observer.updates(false, &[POWER]).await[POWER]["outputs"][0]["mode"],
        "on"
    );

    compositor.act(|state, _| state.remove_workspace());
    let removed = observer.updates(false, &[WORKSPACES]).await;
    assert_eq!(removed[WORKSPACES]["workspaces"], json!([]));
    assert_eq!(removed[WORKSPACES]["groups"], json!([]));
    assert_eq!(removed[WORKSPACES]["capability"], "readable");
    let removed = observer
        .invoke(
            "wayland.workspace.activate",
            vec![workspace_id.to_string()],
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(removed.code, ErrorCode::NotFound);

    compositor.act(|state, _| state.fail_power());
    let unavailable = observer.updates(false, &[POWER]).await;
    assert_eq!(unavailable[POWER]["capability"], "readable");
    assert_eq!(unavailable[POWER]["outputs"][0]["mode"], "unknown");
    let unavailable = observer
        .invoke(
            "wayland.display_power.set",
            vec![output_id.to_string(), "off".into()],
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(unavailable.code, ErrorCode::Disabled);

    compositor.stop().await;
    for (topic, data) in observer
        .updates(false, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await
    {
        assert_eq!(data["capability"], "disconnected", "{topic}");
    }
}

#[tokio::test]
async fn focus_observer_runs_before_watch_publication_and_reports_baseline_completion() {
    for protocols in [Protocols::Full, Protocols::NoToplevel] {
        let observer = Observer::new().await;
        let (compositor, stream) = Mock::start(protocols);
        let service = connect_stream(stream).unwrap();
        let latest = service.focused_window();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        service.set_focus_observer(Arc::new(move |snapshot| {
            let published = latest.borrow().generation;
            let _ = tx.send((published, snapshot.clone()));
        }));
        assert_eq!(rx.try_recv().unwrap(), (0, FocusSnapshot::default()));
        let service = install_on_bus(&observer.hub, service);
        observer
            .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
            .await;
        let (published, first) = rx.try_recv().unwrap();
        assert_eq!(published + 1, first.generation);
        let baseline = if matches!(protocols, Protocols::Full) {
            assert!(!first.baseline_ready);
            assert_eq!(
                first.window.as_ref().unwrap().app_id.as_deref(),
                Some("com.example.Editor")
            );
            let (published, baseline) = rx.try_recv().unwrap();
            assert_eq!(published, first.generation);
            assert_eq!(baseline.window, first.window);
            baseline
        } else {
            assert!(first.window.is_none());
            first
        };
        assert!(baseline.baseline_ready);
        assert_eq!(*service.focused_window().borrow(), baseline);

        compositor.stop().await;
        observer
            .updates(false, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
            .await;
        let (published, disconnected) = rx.try_recv().unwrap();
        assert_eq!(published, baseline.generation);
        assert_eq!(disconnected.generation, baseline.generation + 1);
        assert!(disconnected.baseline_ready);
        assert!(disconnected.window.is_none());
    }
}

#[tokio::test]
async fn focus_stream_commits_on_done_and_preserves_brief_focus_switches() {
    let observer = Observer::new().await;
    let (compositor, stream) = Mock::start(Protocols::Full);
    let service = observer.install(stream);
    observer
        .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await;
    let (editor, mut transitions) = service.subscribe_focus();
    let mut latest = service.focused_window();
    let editor_id = editor.window.as_ref().unwrap().window_id;
    assert_eq!(*latest.borrow_and_update(), editor);

    compositor.act(|state, handle| state.stage_second_window(handle));
    let staged = observer.update(false).await;
    assert_eq!(staged.topic.as_str(), POWER);
    assert_eq!(staged.data["outputs"][0]["mode"], "off");
    assert!(!latest.has_changed().unwrap());
    assert_eq!(transitions.try_recv(), Err(TryRecvError::Empty));

    compositor.act(|state, _| state.commit_second_window_then_restore_focus());
    let mut prompt_id = None;
    loop {
        let update = observer.update(false).await;
        if update.topic.as_str() == POWER {
            break;
        }
        assert_eq!(update.topic.as_str(), WINDOWS);
        prompt_id = update.data["windows"][1]["window_id"].as_u64();
    }
    assert_ne!(prompt_id, Some(editor_id));
    assert_eq!(
        transitions.try_recv().unwrap(),
        FocusSnapshot {
            window: Some(FocusedWindow {
                window_id: prompt_id.expect("prompt committed to the windows topic"),
                app_id: Some("gcr-prompter".into()),
                title: Some("Password prompt".into()),
            }),
            generation: editor.generation + 1,
            baseline_ready: true,
        }
    );
    let restored = FocusSnapshot {
        generation: editor.generation + 2,
        ..editor
    };
    assert_eq!(transitions.try_recv().unwrap(), restored);
    assert_eq!(transitions.try_recv(), Err(TryRecvError::Empty));
    assert!(latest.has_changed().unwrap());
    assert_eq!(*latest.borrow_and_update(), restored);

    compositor.act(|state, _| state.change_focused_window_metadata());
    observer.updates(false, &[WINDOWS]).await;
    let updated = FocusSnapshot {
        window: Some(FocusedWindow {
            window_id: editor_id,
            app_id: Some("com.example.Editor.Private".into()),
            title: Some("Private document".into()),
        }),
        generation: restored.generation + 1,
        baseline_ready: true,
    };
    assert_eq!(transitions.try_recv().unwrap(), updated);
    assert_eq!(*latest.borrow_and_update(), updated);

    observer
        .invoke("wayland.window.close", vec![editor_id.to_string()], None)
        .await
        .unwrap();
    observer.updates(false, &[WINDOWS]).await;
    let cleared = FocusSnapshot {
        window: None,
        generation: updated.generation + 1,
        baseline_ready: true,
    };
    assert_eq!(transitions.try_recv().unwrap(), cleared);
    assert_eq!(*latest.borrow_and_update(), cleared);
}

#[tokio::test]
async fn focus_stream_clears_on_manager_loss_or_disconnect() {
    enum Loss {
        Finished,
        GlobalRemoval,
        Disconnect,
    }

    for loss in [Loss::Finished, Loss::GlobalRemoval, Loss::Disconnect] {
        let observer = Observer::new().await;
        let (compositor, stream) = Mock::start(Protocols::Full);
        let service = observer.install(stream);
        observer
            .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
            .await;
        let (before, mut transitions) = service.subscribe_focus();
        assert!(before.window.is_some());
        let mut latest = service.focused_window();
        latest.borrow_and_update();

        match loss {
            Loss::Finished => compositor.act(|state, _| state.finish_window_manager()),
            Loss::GlobalRemoval => {
                compositor.act(|state, handle| state.remove_window_manager(handle))
            }
            Loss::Disconnect => compositor.stop().await,
        }
        tokio::time::timeout(Duration::from_secs(3), latest.changed())
            .await
            .expect("focus was not cleared")
            .expect("watch closed before emitting focus loss");
        let cleared = FocusSnapshot {
            window: None,
            generation: before.generation + 1,
            baseline_ready: true,
        };
        assert_eq!(*latest.borrow_and_update(), cleared);
        assert_eq!(transitions.try_recv().unwrap(), cleared);
    }
}

#[tokio::test]
async fn hotplug_does_not_retarget_stale_output_ids() {
    let observer = Observer::new().await;
    let (mut compositor, stream) = Mock::start(Protocols::Full);
    let service = observer.install(stream);
    let baseline = observer
        .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await;
    let first = baseline[OUTPUTS]["outputs"][0]["output_instance_id"]
        .as_u64()
        .unwrap();
    let output_update = observer.add_second_output_and_wait(&mut compositor).await;
    let outputs = output_update["outputs"].as_array().unwrap();
    assert_eq!(outputs.len(), 2);
    assert_eq!(outputs[0]["output_instance_id"], first);
    assert_eq!(outputs[1]["name"], "DP-2");
    let second = outputs[1]["output_instance_id"].as_u64().unwrap();
    assert!(second > first, "instance IDs must increase across hotplug");

    observer
        .invoke(
            "wayland.display_power.set",
            vec!["all".into(), "off".into()],
            None,
        )
        .await
        .unwrap();
    compositor.expect(Request::SetPower(1, Mode::Off)).await;
    compositor.expect(Request::SetPower(2, Mode::Off)).await;
    loop {
        let update = observer.update(false).await;
        assert_eq!(update.topic.as_str(), POWER);
        if update.data["outputs"][1]["mode"] == "off" {
            assert_eq!(update.data["outputs"][0]["mode"], "off");
            break;
        }
    }

    compositor.act(|state, handle| state.remove_first_output(handle));
    let removed = observer
        .updates(false, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await;
    assert_eq!(removed[OUTPUTS]["outputs"].as_array().unwrap().len(), 1);
    assert_eq!(removed[OUTPUTS]["outputs"][0]["output_instance_id"], second);
    assert_eq!(
        removed[WORKSPACES]["groups"][0]["output_instance_ids"],
        json!([])
    );
    assert_eq!(
        removed[WINDOWS]["windows"][0]["output_instance_ids"],
        json!([])
    );
    assert_eq!(
        removed[POWER]["outputs"],
        json!([{"output_instance_id": second, "mode": "off"}])
    );

    let stale = observer
        .invoke(
            "wayland.display_power.set",
            vec![first.to_string(), "on".into()],
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(stale.code, ErrorCode::NotFound);
    assert!(stale.message.starts_with("output_gone: "), "{stale:?}");
    observer
        .invoke(
            "wayland.display_power.set",
            vec![second.to_string(), "on".into()],
            None,
        )
        .await
        .unwrap();
    compositor.expect(Request::SetPower(2, Mode::On)).await;
    assert_eq!(
        observer.updates(false, &[POWER]).await[POWER]["outputs"][0]["mode"],
        "on"
    );

    drop(service);
    for data in observer
        .updates(false, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await
        .values()
    {
        assert_eq!(data["capability"], "disconnected");
    }
    compositor.stop().await;
}

#[tokio::test]
async fn missing_extensions_and_seat_do_not_disable_supported_domains() {
    let observer = Observer::new().await;
    let (mut compositor, stream) = Mock::start(Protocols::Partial);
    let _service = observer.install(stream);
    let baseline = observer
        .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await;
    assert_eq!(baseline[WORKSPACES]["capability"], "unsupported");
    assert_eq!(baseline[POWER]["capability"], "unsupported");
    assert_eq!(baseline[OUTPUTS]["capability"], "readable");
    assert_eq!(baseline[WINDOWS]["capability"], "controllable");
    let output = &baseline[OUTPUTS]["outputs"][0];
    assert_eq!(output["name"], "DP-1");
    assert_eq!(output["width"], 1600);
    assert_eq!(output["height"], 900);
    let window = &baseline[WINDOWS]["windows"][0];
    assert_eq!(
        window["output_instance_ids"],
        json!([output["output_instance_id"]])
    );
    let window_id = window["window_id"].as_u64().unwrap().to_string();
    let error = observer
        .invoke("wayland.window.activate", vec![window_id.clone()], None)
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Disabled);
    assert!(error.message.contains("seat"), "{error:?}");
    let error = observer
        .invoke("wayland.workspace.activate", vec!["1".into()], None)
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Disabled);
    let error = observer
        .invoke(
            "wayland.display_power.set",
            vec!["all".into(), "off".into()],
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Disabled);
    observer
        .invoke("wayland.window.close", vec![window_id], None)
        .await
        .unwrap();
    compositor.expect(Request::CloseWindow).await;
    assert_eq!(
        observer.updates(false, &[WINDOWS]).await[WINDOWS]["windows"],
        json!([])
    );
    compositor.stop().await;
}

#[tokio::test]
async fn stalled_registry_does_not_block_controls_or_shutdown() {
    use std::os::unix::net::UnixStream;

    let observer = Observer::new().await;
    let (client, _unresponsive_peer) = UnixStream::pair().unwrap();
    let service = observer.install(client);

    let error = observer
        .invoke("wayland.window.close", vec!["1".into()], None)
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Disabled);
    assert!(error.message.contains("initializing"), "{error:?}");

    let (stopped, stop) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        drop(service);
        stopped.send(()).ok();
    });
    tokio::time::timeout(Duration::from_secs(3), stop)
        .await
        .expect("worker did not stop while waiting for the registry")
        .unwrap();
    for data in observer
        .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await
        .values()
    {
        assert_eq!(data["capability"], "disconnected");
    }
}

#[tokio::test]
async fn all_output_power_ignores_a_live_power_object_before_output_done() {
    let observer = Observer::new().await;
    let (mut compositor, stream) = Mock::start(Protocols::FullWithoutOutputDone);
    let service = observer.install(stream);
    let baseline = observer
        .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await;
    assert_eq!(baseline[POWER]["capability"], "readable");
    assert_eq!(
        service
            .set_all_outputs_power(OutputPowerMode::Off)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Disabled
    );

    compositor.act(|state, _| state.finish_first_output());
    let ready = observer.updates(false, &[OUTPUTS, POWER]).await;
    assert_eq!(ready[POWER]["capability"], "controllable");
    service
        .set_all_outputs_power(OutputPowerMode::On)
        .await
        .unwrap();
    compositor.expect(Request::SetPower(1, Mode::On)).await;
    compositor.stop().await;
}

#[tokio::test]
async fn all_outputs_power_isolates_failed_output_and_wakes_healthy_outputs() {
    let observer = Observer::new().await;
    let (mut compositor, stream) = Mock::start(Protocols::Full);
    let service = observer.install(stream);
    let _baseline = observer
        .updates(true, &[OUTPUTS, WORKSPACES, WINDOWS, POWER])
        .await;

    observer.add_second_output_and_wait(&mut compositor).await;

    // Fail DP-1's zwlr_output_power_v1 handle while DP-2 remains controllable.
    compositor.act(|state, _| state.fail_power());
    let after_fail = observer.updates(false, &[POWER]).await;
    assert_eq!(after_fail[POWER]["capability"], "controllable");
    assert_eq!(after_fail[POWER]["outputs"][0]["mode"], "unknown");
    assert_eq!(after_fail[POWER]["outputs"][1]["mode"], "on");

    // `wayland.display_power.set` ("all", "off") must succeed for healthy DP-2 instead of aborting!
    observer
        .invoke(
            "wayland.display_power.set",
            vec!["all".into(), "off".into()],
            None,
        )
        .await
        .expect("PowerTarget::All Off must succeed when >= 1 output is controllable");
    compositor.expect(Request::SetPower(2, Mode::Off)).await;
    let powered_off = observer.updates(false, &[POWER]).await;
    assert_eq!(powered_off[POWER]["outputs"][0]["mode"], "unknown");
    assert_eq!(powered_off[POWER]["outputs"][1]["mode"], "off");

    // Waking via `set_all_outputs_power(OutputPowerMode::On)` must wake healthy DP-2!
    service
        .set_all_outputs_power(OutputPowerMode::On)
        .await
        .expect("set_all_outputs_power(On) must wake healthy outputs");
    compositor.expect(Request::SetPower(2, Mode::On)).await;
    let powered_on = observer.updates(false, &[POWER]).await;
    assert_eq!(powered_on[POWER]["outputs"][0]["mode"], "unknown");
    assert_eq!(powered_on[POWER]["outputs"][1]["mode"], "on");

    // Once DP-2 is also removed so zero controllable outputs remain, "all" returns Disabled.
    compositor.act(|state, handle| state.remove_second_output(handle));
    let _removed = observer.updates(false, &[OUTPUTS, POWER]).await;
    let none_left = service
        .set_all_outputs_power(OutputPowerMode::Off)
        .await
        .expect_err("zero controllable outputs must return Disabled");
    assert_eq!(none_left.code, ErrorCode::Disabled);

    drop(service);
    compositor.stop().await;
}
