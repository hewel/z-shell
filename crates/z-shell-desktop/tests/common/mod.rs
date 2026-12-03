#![allow(
    dead_code,
    reason = "integration test binaries use different parts of this fixture"
)]

use serde_json::{Value, json};
use std::future::poll_fn;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use z_shell_bus::{BusHub, CallerContext, hub::ClientOutbound};
use z_shell_config::ShellPaths;
use z_shell_protocol::{
    ClientMessage, ClientRole, CommandInvokeParams, CommandName, ErrorCode, PROTOCOL_VERSION,
    RequestId, RpcError, TopicUpdate,
};
use zbus::{Connection, connection::Builder, export::futures_core::Stream};

pub const TIMEOUT: Duration = Duration::from_secs(5);

pub fn paths(root: &Path) -> ShellPaths {
    let paths = ShellPaths::from_roots(
        root.join("config"),
        root.join("state"),
        root.join("runtime"),
        root.join("runtime/bus.sock"),
    );
    paths.ensure_dirs().expect("prepare isolated ShellPaths");
    paths
}

pub async fn invoke(
    hub: &BusHub,
    role: ClientRole,
    name: &str,
    payload: Value,
) -> Result<Value, RpcError> {
    hub.invoke_command(
        CallerContext { client_id: 1, role },
        CommandInvokeParams {
            name: CommandName::try_new(name).expect("valid command name"),
            args: Vec::new(),
            payload: Some(payload),
        },
    )
    .await
    .map(|result| result.data.unwrap_or(Value::Null))
}

pub async fn pub_ok(hub: &BusHub, name: &str, payload: Value) -> Value {
    invoke(hub, ClientRole::Public, name, payload)
        .await
        .unwrap()
}

pub async fn pub_err(hub: &BusHub, name: &str, payload: Value) -> ErrorCode {
    invoke(hub, ClientRole::Public, name, payload)
        .await
        .unwrap_err()
        .code
}

pub async fn host_ok(hub: &BusHub, name: &str, payload: Value) -> Value {
    invoke(hub, ClientRole::PrivilegedHost, name, payload)
        .await
        .unwrap()
}

pub async fn host_err(hub: &BusHub, name: &str, payload: Value) -> ErrorCode {
    invoke(hub, ClientRole::PrivilegedHost, name, payload)
        .await
        .unwrap_err()
        .code
}

async fn next_frame(outbound: &ClientOutbound) -> Value {
    let line = tokio::time::timeout(TIMEOUT, outbound.next_line())
        .await
        .expect("expected outbound bus frame within 5s")
        .expect("connection remains live");
    serde_json::from_str(&line).expect("valid outbound JSON")
}

pub async fn subscribe(hub: &BusHub, topic: &str) -> (Value, ClientOutbound) {
    let (id, outbound) = hub
        .register_client(ClientRole::Public)
        .expect("connect observer");
    hub.handle_inline_message(
        id,
        ClientMessage::request(
            RequestId::Number(1),
            "bus.hello",
            Some(json!({"protocol_version": PROTOCOL_VERSION})),
        ),
    );
    assert!(
        next_frame(&outbound).await.get("result").is_some(),
        "handshake succeeds"
    );
    hub.handle_inline_message(
        id,
        ClientMessage::request(
            RequestId::Number(2),
            "topic.subscribe",
            Some(json!({"topic": topic})),
        ),
    );
    let snapshot = next_frame(&outbound).await;
    assert_eq!(
        snapshot["result"]["topic"], topic,
        "subscription succeeds: {snapshot}"
    );
    (snapshot["result"]["data"].clone(), outbound)
}

pub async fn next_topic_update(outbound: &ClientOutbound) -> TopicUpdate {
    let frame = next_frame(outbound).await;
    assert_eq!(
        frame["method"], "topic.update",
        "expected topic update: {frame}"
    );
    serde_json::from_value(frame["params"].clone()).expect("valid topic update")
}

pub async fn next_update(outbound: &ClientOutbound) -> Value {
    next_topic_update(outbound).await.data
}

pub async fn wait_for_topic(
    mut snapshot: Value,
    outbound: &ClientOutbound,
    ready: impl Fn(&Value) -> bool,
) -> Value {
    tokio::time::timeout(TIMEOUT, async {
        while !ready(&snapshot) {
            snapshot = next_update(outbound).await;
        }
        snapshot
    })
    .await
    .expect("expected matching topic state within 5s")
}

pub async fn wait_update(outbound: &ClientOutbound, ready: impl Fn(&Value) -> bool) -> TopicUpdate {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            let upd = next_topic_update(outbound).await;
            if ready(&upd.data) {
                break upd;
            }
        }
    })
    .await
    .expect("expected matching topic update within 5s")
}

pub async fn subscribe_ready(hub: &BusHub, topic: &str) -> (Value, ClientOutbound) {
    let (snap, out) = subscribe(hub, topic).await;
    let ready = wait_for_topic(snap, &out, |v| v["available"] == true).await;
    (ready, out)
}

pub async fn next_stream_item<S: Stream + Unpin>(stream: &mut S) -> S::Item {
    tokio::time::timeout(TIMEOUT, poll_fn(|cx| Pin::new(&mut *stream).poll_next(cx)))
        .await
        .expect("stream item within 5s")
        .expect("stream remained open")
}

pub async fn wait_file(path: &Path) -> String {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            if let Ok(got) = std::fs::read_to_string(path)
                && got.ends_with('\n')
            {
                break got;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("expected file {} within 5s", path.display()))
}

pub struct TestBus {
    child: Child,
    address: String,
}

impl TestBus {
    pub fn new() -> Self {
        let mut child = Command::new("dbus-daemon")
            .args(["--session", "--nofork", "--nosyslog", "--print-address=1"])
            .stdout(Stdio::piped())
            .spawn()
            .expect("start isolated dbus-daemon");
        let mut address = String::new();
        BufReader::new(child.stdout.take().expect("pipe D-Bus stdout"))
            .read_line(&mut address)
            .expect("read private D-Bus address");
        let bus = Self {
            child,
            address: address.trim().to_owned(),
        };
        assert!(
            !bus.address.is_empty(),
            "dbus-daemon did not report an address"
        );
        bus
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub async fn connection(&self) -> Connection {
        tokio::time::timeout(
            TIMEOUT,
            Builder::address(self.address())
                .expect("valid D-Bus address")
                .build(),
        )
        .await
        .expect("connect to private D-Bus within 5s")
        .expect("D-Bus connection succeeds")
    }
}

impl Drop for TestBus {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
