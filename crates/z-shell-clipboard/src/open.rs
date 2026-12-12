//! Safe host-only external URI and local file opening via XDG Desktop Portal.

use crate::classify::{is_safe_local_path, parse_http_link};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::future::poll_fn;
use std::os::fd::OwnedFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use z_shell_protocol::{ErrorCode, RpcError};
use zbus::export::futures_core::Stream;
use zbus::message::Type;
use zbus::zvariant::{Fd, OwnedObjectPath, OwnedValue, Value};
use zbus::{Connection, MatchRule, MessageStream};

const PORTAL_DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const PORTAL_INTERFACE: &str = "org.freedesktop.portal.OpenURI";
const REQUEST_INTERFACE: &str = "org.freedesktop.portal.Request";
const PORTAL_RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);

/// Opens a validated `http://` or `https://` URI using the XDG Desktop Portal `OpenURI` method,
/// falling back to `xdg-open` only when the portal service itself is unavailable.
///
/// # Errors
///
/// Returns [`RpcError`] if the URL is invalid, denied/cancelled by the portal, or cannot be launched.
pub async fn open_http_uri(raw_url: &str) -> Result<(), RpcError> {
    let link = parse_http_link(raw_url.trim()).ok_or_else(|| {
        RpcError::new(
            ErrorCode::InvalidParams,
            "clipboard entry is not a valid http or https link",
        )
    })?;

    match portal_open("OpenURI", link.url.as_str()).await {
        Ok(()) => Ok(()),
        Err(PortalError::Unavailable) => spawn_xdg_open(&link.url).await,
        Err(PortalError::Rejected(message)) => {
            Err(RpcError::new(ErrorCode::PermissionDenied, message))
        }
        Err(PortalError::Failed(message)) => Err(RpcError::new(ErrorCode::Internal, message)),
    }
}

/// Opens a validated local file or reveals it in the user's file manager by passing an already
/// opened file descriptor (`O_RDONLY | O_CLOEXEC`) to `org.freedesktop.portal.OpenURI`.
///
/// Requires the portal: passing the original pathname to a fallback opener would bypass the
/// descriptor validation.
///
/// # Errors
///
/// Returns [`RpcError`] if the path is unsafe, does not exist, or the portal fails or is absent.
pub async fn open_local_file(path: &Path, reveal: bool) -> Result<(), RpcError> {
    if !is_safe_local_path(path) {
        return Err(RpcError::new(
            ErrorCode::InvalidParams,
            "refusing to open relative or parent-traversing path",
        ));
    }
    let path_owned = path.to_path_buf();
    let opened = tokio::task::spawn_blocking(move || {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc_o_cloexec() | libc_o_nonblock())
            .open(&path_owned)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() && !metadata.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "clipboard target is neither a regular file nor a directory",
            ));
        }
        Ok(file)
    })
    .await
    .map_err(|error| {
        RpcError::new(
            ErrorCode::Internal,
            format!("file open task failed: {error}"),
        )
    })?
    .map_err(|error| {
        RpcError::new(
            ErrorCode::NotFound,
            format!("clipboard file could not be opened: {error}"),
        )
    })?;

    let owned_fd: OwnedFd = opened.into();
    let method = if reveal { "OpenDirectory" } else { "OpenFile" };
    match portal_open(method, Fd::from(&owned_fd)).await {
        Ok(()) => Ok(()),
        Err(PortalError::Unavailable) => Err(RpcError::new(
            ErrorCode::Disabled,
            "desktop portal OpenURI is unavailable for local files",
        )),
        Err(PortalError::Rejected(message)) => {
            Err(RpcError::new(ErrorCode::PermissionDenied, message))
        }
        Err(PortalError::Failed(message)) => Err(RpcError::new(ErrorCode::Internal, message)),
    }
}

fn libc_o_cloexec() -> i32 {
    0o2000000
}

fn libc_o_nonblock() -> i32 {
    0o4000
}

#[derive(Debug)]
enum PortalError {
    Unavailable,
    Rejected(String),
    Failed(String),
}

fn classify_zbus_error(error: zbus::Error) -> PortalError {
    match error {
        zbus::Error::MethodError(name, _, _)
            if matches!(
                name.as_str(),
                "org.freedesktop.DBus.Error.ServiceUnknown"
                    | "org.freedesktop.DBus.Error.NameHasNoOwner"
            ) =>
        {
            PortalError::Unavailable
        }
        zbus::Error::MethodError(name, detail, _)
            if matches!(
                name.as_str(),
                "org.freedesktop.DBus.Error.AccessDenied"
                    | "org.freedesktop.DBus.Error.Cancelled"
                    | "org.freedesktop.portal.Error.AccessDenied"
                    | "org.freedesktop.portal.Error.Cancelled"
                    | "org.freedesktop.portal.Error.NotAllowed"
            ) =>
        {
            PortalError::Rejected(
                detail.unwrap_or_else(|| "desktop portal rejected open request".to_owned()),
            )
        }
        zbus::Error::Address(_) => PortalError::Unavailable,
        _ => portal_failure(error),
    }
}

fn portal_failure(error: zbus::Error) -> PortalError {
    PortalError::Failed(error.to_string())
}

fn sanitize_unique_name(name: &str) -> String {
    name.strip_prefix(':').unwrap_or(name).replace('.', "_")
}

async fn portal_open(
    method: &str,
    target: impl serde::Serialize + zbus::zvariant::Type,
) -> Result<(), PortalError> {
    let connection = Connection::session().await.map_err(classify_zbus_error)?;
    portal_open_on(&connection, method, target).await
}

async fn portal_open_on(
    connection: &Connection,
    method: &str,
    target: impl serde::Serialize + zbus::zvariant::Type,
) -> Result<(), PortalError> {
    let sender = connection
        .unique_name()
        .ok_or_else(|| PortalError::Failed("session bus did not assign a unique name".into()))?;
    let mut random = [0; 8];
    getrandom::fill(&mut random).map_err(|error| {
        PortalError::Failed(format!("could not generate portal request token: {error}"))
    })?;
    let handle_token = format!("zshell_open_{:016x}", u64::from_be_bytes(random));
    let expected_path = format!(
        "{PORTAL_PATH}/request/{}/{handle_token}",
        sanitize_unique_name(sender.as_str()),
    );

    // A fast portal can emit Response before the method reply arrives.
    let rule = MatchRule::builder()
        .msg_type(Type::Signal)
        .sender(PORTAL_DESTINATION)
        .and_then(|rule| rule.interface(REQUEST_INTERFACE))
        .and_then(|rule| rule.member("Response"))
        .and_then(|rule| rule.path(expected_path.as_str()))
        .map_err(portal_failure)?
        .build();
    let stream = MessageStream::for_match_rule(rule, connection, None)
        .await
        .map_err(portal_failure)?;
    let options = HashMap::from([("handle_token", Value::from(handle_token))]);
    let reply = connection
        .call_method(
            Some(PORTAL_DESTINATION),
            PORTAL_PATH,
            Some(PORTAL_INTERFACE),
            method,
            &("", target, options),
        )
        .await
        .map_err(classify_zbus_error)?;
    let actual_path: OwnedObjectPath = reply.body().deserialize().map_err(portal_failure)?;
    if actual_path.as_str() != expected_path {
        return Err(PortalError::Failed(
            "desktop portal returned an unexpected request path".into(),
        ));
    }
    let reply_header = reply.header();
    let portal_sender = reply_header
        .sender()
        .ok_or_else(|| PortalError::Failed("desktop portal reply has no sender".into()))?;
    let mut stream = std::pin::pin!(stream);
    let response = tokio::time::timeout(PORTAL_RESPONSE_TIMEOUT, async {
        while let Some(message) = poll_fn(|context| stream.as_mut().poll_next(context)).await {
            let message = message.map_err(portal_failure)?;
            let header = message.header();
            if header.path() == Some(&*actual_path) && header.sender() == Some(portal_sender) {
                return Ok(message);
            }
        }
        Err(PortalError::Failed(
            "desktop portal closed the response stream".into(),
        ))
    })
    .await
    .map_err(|_| PortalError::Failed("desktop portal open request timed out".into()))??;

    let (code, _): (u32, HashMap<String, OwnedValue>) =
        response.body().deserialize().map_err(portal_failure)?;
    match code {
        0 => Ok(()),
        1 => Err(PortalError::Rejected("open request was cancelled".into())),
        _ => Err(PortalError::Rejected(
            "desktop portal denied open request".into(),
        )),
    }
}

async fn spawn_xdg_open(target: &str) -> Result<(), RpcError> {
    tokio::process::Command::new("xdg-open")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            RpcError::new(
                ErrorCode::Disabled,
                format!("desktop opener is unavailable: {error}"),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct PortalBus {
        process: std::process::Child,
        address: String,
    }

    impl PortalBus {
        fn start() -> Self {
            use std::io::{BufRead, BufReader};

            let dir = tempfile::tempdir().unwrap();
            let config = dir.path().join("dbus.conf");
            std::fs::write(
                &config,
                r#"<busconfig>
                     <type>session</type>
                     <listen>unix:tmpdir=/tmp</listen>
                     <policy context="default">
                       <allow send_destination="*"/>
                       <allow receive_sender="*"/>
                       <allow own="*"/>
                     </policy>
                   </busconfig>"#,
            )
            .unwrap();
            let mut process = std::process::Command::new("dbus-daemon")
                .args(["--nofork", "--nosyslog", "--print-address=1"])
                .arg("--config-file")
                .arg(config)
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let mut address = String::new();
            BufReader::new(process.stdout.take().unwrap())
                .read_line(&mut address)
                .unwrap();
            Self {
                process,
                address: address.trim().to_owned(),
            }
        }
    }

    impl Drop for PortalBus {
        fn drop(&mut self) {
            let _ = self.process.kill();
            let _ = self.process.wait();
        }
    }

    struct TestPortal;

    #[zbus::interface(name = "org.freedesktop.portal.OpenURI")]
    impl TestPortal {
        #[zbus(name = "OpenURI")]
        async fn open_uri(
            &self,
            _parent: &str,
            uri: &str,
            options: HashMap<String, OwnedValue>,
            #[zbus(header)] header: zbus::message::Header<'_>,
            #[zbus(connection)] connection: &Connection,
        ) -> zbus::fdo::Result<OwnedObjectPath> {
            let sender = header.sender().unwrap();
            let token = <&str>::try_from(&options["handle_token"]).unwrap();
            let code = match uri {
                "https://example.org/success" => 0u32,
                "https://example.org/cancel" => 1u32,
                _ => 2u32,
            };
            let path = OwnedObjectPath::try_from(format!(
                "{PORTAL_PATH}/request/{}/{token}",
                sender.as_str().trim_start_matches(':').replace('.', "_")
            ))
            .map_err(zbus::Error::from)?;
            // Unicast the result before returning the request handle.
            connection
                .emit_signal(
                    Some(sender.as_str()),
                    &*path,
                    REQUEST_INTERFACE,
                    "Response",
                    &(code, HashMap::<String, OwnedValue>::new()),
                )
                .await?;
            Ok(path)
        }
    }

    #[tokio::test]
    async fn portal_open_waits_for_the_response_even_if_it_precedes_the_method_reply() {
        let bus = PortalBus::start();
        let client = zbus::connection::Builder::address(bus.address.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        assert!(matches!(
            portal_open_on(&client, "OpenURI", "https://example.org/").await,
            Err(PortalError::Unavailable)
        ));
        let _portal = zbus::connection::Builder::address(bus.address.as_str())
            .unwrap()
            .name(PORTAL_DESTINATION)
            .unwrap()
            .serve_at(PORTAL_PATH, TestPortal)
            .unwrap()
            .build()
            .await
            .unwrap();

        let open = |uri| {
            tokio::time::timeout(
                Duration::from_secs(2),
                portal_open_on(&client, "OpenURI", uri),
            )
        };
        open("https://example.org/success").await.unwrap().unwrap();
        for (uri, expected) in [
            ("https://example.org/cancel", "open request was cancelled"),
            (
                "https://example.org/denied",
                "desktop portal denied open request",
            ),
        ] {
            assert!(matches!(
                open(uri).await.unwrap(),
                Err(PortalError::Rejected(message)) if message == expected
            ));
        }
    }

    fn method_error(name: &str) -> zbus::Error {
        let call = zbus::Message::method_call(PORTAL_PATH, "OpenURI")
            .unwrap()
            .build(&())
            .unwrap();
        let reply = zbus::Message::error(&call.header(), name)
            .unwrap()
            .build(&"portal error")
            .unwrap();
        reply.into()
    }

    #[test]
    fn only_absence_errors_allow_an_http_fallback() {
        for name in [
            "org.freedesktop.DBus.Error.ServiceUnknown",
            "org.freedesktop.DBus.Error.NameHasNoOwner",
        ] {
            assert!(
                matches!(
                    classify_zbus_error(method_error(name)),
                    PortalError::Unavailable
                ),
                "{name}"
            );
        }
        assert!(matches!(
            classify_zbus_error(zbus::Error::Address("no session bus address".into())),
            PortalError::Unavailable
        ));
        for name in [
            "org.freedesktop.DBus.Error.UnknownMethod",
            "org.freedesktop.DBus.Error.UnknownObject",
            "org.freedesktop.DBus.Error.UnknownInterface",
            "org.freedesktop.portal.Error.ServiceUnknown",
        ] {
            assert!(
                matches!(
                    classify_zbus_error(method_error(name)),
                    PortalError::Failed(_)
                ),
                "{name}"
            );
        }
        assert!(matches!(
            classify_zbus_error(std::io::Error::from(std::io::ErrorKind::BrokenPipe).into()),
            PortalError::Failed(_)
        ));
        for name in [
            "org.freedesktop.DBus.Error.AccessDenied",
            "org.freedesktop.portal.Error.Cancelled",
        ] {
            assert!(
                matches!(
                    classify_zbus_error(method_error(name)),
                    PortalError::Rejected(_)
                ),
                "{name}"
            );
        }
    }

    #[test]
    fn unique_bus_name_becomes_one_request_path_component() {
        assert_eq!(sanitize_unique_name(":1.42"), "1_42");
        assert_eq!(sanitize_unique_name(":1.42.7"), "1_42_7");
    }
}
