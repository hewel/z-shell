use std::collections::BTreeSet;
use z_shell_plugins::capabilities::{
    BusPermissions, CapabilityBundle, CapabilityMergeError, ClipboardCapabilities,
    FilesCapabilities, HostCapabilities, NetworkOriginRule, SqliteCapabilities,
    merge_host_capabilities, net_added_host_capabilities,
};

#[test]
fn empty_extended_capabilities_preserve_legacy_json_shape() {
    let caps = HostCapabilities {
        commands: BTreeSet::from(["ai-usagebar".to_owned()]),
        control_channel: true,
        ..HostCapabilities::default()
    };
    let json = serde_json::to_value(&caps).unwrap();
    let obj = json.as_object().unwrap();
    assert_eq!(obj.len(), 6);
    for expected in [
        "commands",
        "imagePrefixes",
        "unixSockets",
        "namedSockets",
        "shellSurfaces",
        "controlChannel",
    ] {
        assert!(obj.contains_key(expected), "missing {expected}");
    }
    for omitted in ["clipboard", "sqlite", "files", "networkOrigins"] {
        assert!(!obj.contains_key(omitted), "unexpected {omitted}");
    }
    assert_eq!(
        serde_json::to_value(BusPermissions::default()).unwrap(),
        serde_json::json!({
            "topicsRead": [], "topicsPublish": [], "commandsRegister": [], "inhibitors": false
        })
    );
}

#[test]
fn coverage_diff_and_net_added_track_extended_host_and_bus_capabilities() {
    let baseline_host = HostCapabilities {
        commands: BTreeSet::from(["existing-cmd".to_owned()]),
        files: FilesCapabilities {
            directories: BTreeSet::from(["$HOME/.config/zen".to_owned()]),
        },
        network_origins: BTreeSet::from([NetworkOriginRule {
            origin: "https://api.open-meteo.com".to_owned(),
            allow_insecure_http: false,
            allow_private_networks: false,
        }]),
        ..HostCapabilities::default()
    };
    let requested_host = HostCapabilities {
        commands: BTreeSet::from(["existing-cmd".to_owned(), "new-cmd".to_owned()]),
        clipboard: ClipboardCapabilities {
            read_outside_gesture: true,
        },
        sqlite: SqliteCapabilities {
            databases: BTreeSet::from(["weather-cache".to_owned()]),
        },
        files: baseline_host.files.clone(),
        network_origins: BTreeSet::from([
            NetworkOriginRule {
                origin: "https://api.open-meteo.com".to_owned(),
                allow_insecure_http: false,
                allow_private_networks: false,
            },
            NetworkOriginRule {
                origin: "https://api.github.com".to_owned(),
                allow_insecure_http: false,
                allow_private_networks: false,
            },
        ]),
        ..HostCapabilities::default()
    };

    let net = net_added_host_capabilities(&baseline_host, &requested_host);
    assert_eq!(net.commands, BTreeSet::from(["new-cmd".to_owned()]));
    assert!(net.clipboard.read_outside_gesture);
    assert_eq!(
        net.sqlite.databases,
        BTreeSet::from(["weather-cache".to_owned()])
    );
    assert!(net.files.directories.is_empty());
    assert_eq!(net.network_origins.len(), 1);
    assert!(
        net.network_origins
            .iter()
            .any(|r| r.origin == "https://api.github.com")
    );

    // Bus extensions (kdl_read, kdl_manage, launcher_providers) require independent approval.
    let base_bus = BusPermissions {
        kdl_read: BTreeSet::from(["niri".to_owned()]),
        ..BusPermissions::default()
    };
    let req_bus = BusPermissions {
        kdl_read: BTreeSet::from(["niri".to_owned()]),
        kdl_manage: BTreeSet::from(["niri".to_owned()]),
        launcher_providers: BTreeSet::from(["z-shell/example:search".parse().unwrap()]),
        ..BusPermissions::default()
    };
    let base_bundle = CapabilityBundle {
        host: baseline_host,
        bus: base_bus,
    };
    let req_bundle = CapabilityBundle {
        host: requested_host,
        bus: req_bus,
    };
    assert!(!req_bundle.is_covered_by(&base_bundle));
    assert!(base_bundle.is_covered_by(&req_bundle));
    let diff = req_bundle.diff(Some(&base_bundle));
    assert!(diff.requires_approval());
    assert_eq!(
        serde_json::to_value(&diff.added.bus).unwrap(),
        serde_json::json!({
            "topicsRead": [], "topicsPublish": [], "commandsRegister": [], "inhibitors": false,
            "kdlManage": ["niri"], "launcherProviders": ["z-shell/example:search"]
        })
    );
}

#[test]
fn per_origin_merge_is_lossless_and_rejects_conflicting_same_origin_policies() {
    let public_plugin = HostCapabilities {
        network_origins: BTreeSet::from([NetworkOriginRule {
            origin: "https://public.example".to_owned(),
            allow_insecure_http: false,
            allow_private_networks: false,
        }]),
        ..HostCapabilities::default()
    };
    let local_plugin = HostCapabilities {
        network_origins: BTreeSet::from([NetworkOriginRule {
            origin: "http://127.0.0.1:8080".to_owned(),
            allow_insecure_http: true,
            allow_private_networks: true,
        }]),
        ..HostCapabilities::default()
    };

    let merged = merge_host_capabilities(&[public_plugin.clone(), local_plugin]).unwrap();
    assert_eq!(merged.network_origins.len(), 2);
    let public_rule = merged
        .network_origins
        .iter()
        .find(|r| r.origin == "https://public.example")
        .unwrap();
    assert!(!public_rule.allow_insecure_http && !public_rule.allow_private_networks);

    let conflicting_public = HostCapabilities {
        network_origins: BTreeSet::from([NetworkOriginRule {
            origin: "https://public.example".to_owned(),
            allow_insecure_http: false,
            allow_private_networks: true,
        }]),
        ..HostCapabilities::default()
    };
    let err = merge_host_capabilities(&[public_plugin, conflicting_public]).unwrap_err();
    assert!(matches!(
        err,
        CapabilityMergeError::ConflictingOriginPolicy { ref origin } if origin == "https://public.example"
    ));
}
