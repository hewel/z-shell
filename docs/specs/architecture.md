# Architecture and bus specification

`z-shell` separates desktop service integration from UI rendering across four components:

- **`z-shelld` (`crates/z-shelld`):** A single Rust daemon that owns desktop integrations, topics, configuration, durable state, and the Unix socket bus.
- **`z-shell` (`crates/z-shell-cli`):** A CLI that queries topics, invokes control commands, and manages plugins in `registry.json`.
- **`z-shell-pam-helper` (`crates/z-shell-session`):** A short-lived child process that loads `libpam.so.0` and runs `pam_authenticate` outside `z-shelld`.
- **`apps/shell` and `plugins/`:** A Solid 2.0 UI and Effect v4 service layer built with `zgui-js` and executed by `zgui-host` on Ibex (`ibex-ibc-v1`).

## Scope boundaries

These boundaries stay fixed across the codebase:

- `z-shelld` owns no Wayland pixel or input surfaces. `zgui-host` renders all UI surfaces.
- `z-shelld` binds only standard Wayland protocols. Compositor-private IPC (such as Niri actions or ShojiWM theme sockets) lives in plugins.
- `z-shell` never modifies user-authored compositor configuration files. Compositor plugins write isolated managed drop-in files instead.
- Core Rust builds require no C development headers for audio, PAM, or GTK.
- Same-session TypeScript plugins run in one embedded Ibex runtime with the shell UI. They are trusted composed code rather than a per-plugin sandbox.
- Standalone applications such as file managers, display greeters, and screen recorders stay outside `z-shell`.

## Process and socket trust boundary

`z-shelld` creates `$XDG_RUNTIME_DIR/z-shell` with mode `0700` and refuses to fall back to `/tmp` or follow symlinks. An exclusive `flock` on `daemon-<display>.lock` guarantees one daemon per `WAYLAND_DISPLAY` so a new process never unlinks an active socket.

`z-shelld` binds three Unix domain sockets with mode `0600` and verifies same-UID peers through `SO_PEERCRED`:

1. **Public bus channel (`bus-<display>.sock`):** Assigns the `Public` trust role. Used by `z-shell`, observers, and non-privileged clients.
2. **Host control channel (`host-<display>.sock`):** Assigns the `PrivilegedHost` trust role. Reserved for `zgui-host` to send lock acknowledgements, PAM unlock approvals, Polkit replies, Wi-Fi passwords, KDL drop-in operations, durable writes, and legacy blob fallbacks.
3. **Media transfer channel (`media-<display>.sock`):** Dedicated length-framed binary channel (`0x00` UTF-8 JSON control, `0x01` raw encoded PNG/JPEG/WebP image frames) for `zgui-host` image fetches. Requires a 128-bit ephemeral `media_ticket` minted by `host.session-register` and bound to `(daemon_instance_id, host_client_id, ui_session_generation)`, revoked automatically on host disconnect or replacement.

The daemon derives the trust role strictly from the connected socket. Caller-supplied `plugin_id` fields record attribution only and never grant privilege.

```text
zgui-host (Ibex: apps/shell + composed plugins)
	|-- host-<display>.sock  (PrivilegedHost, NDJSON, 0600, SO_PEERCRED)          --> z-shelld
	|-- media-<display>.sock (Length-framed 0x00/0x01, ticket, 0600, SO_PEERCRED) --> z-shelld
	|-- bus-<display>.sock   (Public, NDJSON, 0600, SO_PEERCRED)                  --> z-shelld
z-shelld
	|-- private stdio pipe --> z-shell-pam-helper (libpam.so.0)
	|-- Wayland, PipeWire native socket, session D-Bus, system D-Bus, polkit-agent-helper-1
```

## NDJSON wire protocol

The bus uses newline-delimited JSON-RPC 2.0 (`PROTOCOL_VERSION = 1`), shared between `crates/z-shell-protocol` and `packages/sdk` and verified against `schemas/protocol-vectors.json`.

- Every frame includes `"jsonrpc": "2.0"`. Responses contain either `result` or `error`, never both.
- Parse errors that cannot be correlated return `"id": null`.
- All protocol integers stay within the JavaScript safe integer range (`<= 2^53 - 1`).
- Every client must complete `bus.hello` version negotiation before issuing any other method.
- The `plugin.` prefix is reserved for plugin-registered topics and control commands. Core topics and commands cannot collide with it.

### Topic ordering and backpressure

Each topic commit, revision increment, and per-subscriber enqueue runs inside one serialized critical section without holding locks across socket writes. Every topic event carries `daemon_instance_id`, `topic_instance_id`, and a strictly monotonic `revision`.

- **Subscription snapshot:** Returned synchronously when a client subscribes to an active topic, ordered ahead of all subsequent live updates on that connection.
- **Source baseline:** Marks the first settled state from an external source (such as D-Bus, PulseAudio, or Wayland) after connect or reconnect. UI consumers suppress OSDs and transient notifications on source baselines.
- **Topic lifecycle:** Unregistering a topic emits `topic.removed`. Re-registering the same name allocates a new `topic_instance_id`.
- **Slow consumers:** When a connection exceeds its outbound frame or byte budget, the broker emits `topic.reset` (or disconnects the client) instead of silently dropping updates.
- **Disconnect cleanup:** Retiring a connection happens before releasing its leases so late in-flight tasks cannot resurrect topics, commands, or inhibitors.

### Out-of-band media

The bus never base64-encodes images into topic payloads. `z-shelld` publishes a `MediaRef` token pointing either to a restricted runtime cache file under `$XDG_RUNTIME_DIR/z-shell/media/` or to a revocable binary pull handle. `zgui-host` fetches binary handles over the dedicated `media-<display>.sock` length-framed channel (`0x00` JSON metadata followed atomically by a `0x01` encoded image frame) under byte and dimension budgets, turning each frame directly into a session-scoped `zgui-blob://<id>` handle without JSON byte-array serialization or control-plane contention. Sensitive domains (`notifications`, `clipboard`) reject blob fetches on both `media-<display>.sock` and legacy `*.fetch-blob` commands whenever session lock or sleep hold is active. Legacy `*.fetch-blob` RPCs on `host-<display>.sock` remain supported only for compatibility with older daemons that do not advertise `media_ticket`.

`media-<display>.sock` serves clipboard thumbnails and previews up to `8 MiB - 1` per image. Before writing a queued clipboard response, the daemon rechecks session lock and sleep hold and verifies that the handle has not been revoked.

## Core topics and control commands

`z-shelld` publishes 30 core topics. `apps/shell/src/store.ts` subscribes eagerly to 24 of them. `PluginsPane.tsx` subscribes to `plugins` lazily, and `daemon.status`, `state`, `inhibitors`, `kdl.niri.changed`, and `wayland.display_power` are queried or subscribed on demand.

| Domain | Topics | Public commands | Host-only commands |
| :--- | :--- | :--- | :--- |
| Core and config | `daemon.status`, `settings`, `state`, `inhibitors` | `status`, `settings.get`, `settings.reload`, `state.get` | `settings.get-plugin`, `settings.patch`, `settings.patch-plugin`, `state.get-table`, `state.set-table`, `quick-tasks.apply`, `quit` |
| Plugins | `plugins` | `plugins.list`, `plugins.audit`, `plugins.doctor`, `plugins.catalog.list`, `plugins.catalog.detail` | `plugins.sources.list`, `plugins.catalog.refresh`, `plugins.catalog.fetch-blob`, `plugins.stage-install`, `plugins.commit-install`, `plugins.stage-upgrade`, `plugins.commit-upgrade`, `plugins.approve`, `plugins.enable`, `plugins.disable`, `plugins.revoke`, `plugins.sync`, `plugins.remove` |
| KDL drop-ins | `kdl.niri.changed` | None | `kdl.read`, `kdl.dropin.stage`, `kdl.dropin.commit`, `kdl.dropin.rollback` |
| Theme and wallpaper | `theme`, `wallpaper` | `theme.get`, `theme.set`, `theme.retry`, `theme.list`, `theme.stylesheet`, `theme.rescan`, `wallpaper.list`, `wallpaper.set`, `wallpaper.clear`, `wallpaper.next`, `wallpaper.previous`, `wallpaper.random`, `wallpaper.rescan` | None |
| Wayland | `wayland.outputs`, `wayland.workspaces`, `wayland.windows`, `wayland.display_power` | `wayland.display_power.set`, `wayland.window.activate`, `wayland.window.close`, `wayland.workspace.activate` | `host.display-power.register`, `host.display-power.unregister`, `host.display-power.reply` |
| System | `system.audio`, `system.privacy`, `system.bluetooth`, `system.brightness`, `system.network`, `system.power`, `system.user`, `system.telemetry` | `audio.*`, `network.wifi.{set-enabled,scan,disconnect,forget}`, `network.ethernet.*`, `network.vpn.*`, `bluetooth.*`, `brightness.set`, `power.set-profile` | `network.wifi.connect` (with password), `power.reboot`, `power.poweroff`, `power.logout` |
| Clipboard | `clipboard` | `clipboard.list`, `clipboard.get`, `clipboard.copy`, `clipboard.pin`, `clipboard.unpin`, `clipboard.forget`, `clipboard.clear`, `clipboard.update-text`, `clipboard.set-title`, `clipboard.set-tag`, `clipboard.set-incognito` | `clipboard.open`, `clipboard.fetch-blob` |
| Desktop | `desktop.notifications`, `desktop.tray`, `desktop.media`, `desktop.apps`, `desktop.ime`, `desktop.ime.panel` | `notifications.{dismiss,dismiss-popups,clear,invoke-action,set-dnd,set-paused}`, `tray.{activate,context-menu,menu-item,prepare-menu,close-menu}`, `media.*`, `apps.*`, `launcher.*`, `ime.*` | `notifications.fetch-blob`, `tray.fetch-blob` |
| Session | `session.lock`, `session.idle`, `session.polkit` | `lock.request`, `idle.status`, `idle.caffeine`, `power.suspend` | `host.session-register`, `host.lock-ack`, `host.lock-failed`, `host.lock-authenticate`, `host.lock-consume-unlock`, `host.lock-unlock-complete`, `host.lock-unlock-failed`, `host.suspend`, `host.polkit-select-identity`, `host.polkit-respond`, `host.polkit-cancel` |

Bar and desktop widget layouts travel on `settings`; there is no widget-specific topic. `quick-tasks.apply` responds only on the host control channel and publishes only the usual public `state` summary. `state.get-table` optionally accepts `fresh: true` to read the current committed disk file across daemon instances.

## CLI and session launcher

### `z-shell` CLI (`crates/z-shell-cli`)

- Global flags: `--socket PATH`, `--host`, `--json`, `-h`, `--help`.
- Exit codes: `0` success, `1` plugin error, `2` usage error, `3` connection or environment error, `4` RPC error.
- Bus commands: `status`, `topics`, `commands`, `watch <topic>`, `msg <name> [args...] [--payload JSON | --payload-stdin]`.
- Local plugin commands reject `--socket` and `--host`, and accept `--config-dir`, `--state-dir`, `--cache-dir`, `--offline`, and `--json`: `plugin list`, `plugin doctor`, `plugin add`, `plugin audit`, `plugin approve`, `plugin revoke`, `plugin enable`, `plugin disable`, `plugin sync`, `plugin info`, `plugin remove`, `plugin sources list`, `plugin sources refresh`, `plugin search`, `plugin install`, `plugin upgrade`.

### `z-shell-session` (`tools/z-shell-session.sh`)

- `z-shell-session [--ui-only] [-- <zgui-host-args...>]` prepares `$XDG_RUNTIME_DIR/z-shell`, starts `z-shelld` unless `--ui-only` is passed, binds `--bind-socket niri=$NIRI_SOCKET` when `$NIRI_SOCKET` is a socket, and runs `zgui-host --pure-shell --bundle <dir> --control-socket <ui-sock> --bytecode-cache-dir $XDG_CACHE_HOME/z-shell/plugin-bytecode`.
- Exits with code `75` if a UI host is already active on that display (`z-shell-ui.service.in` sets `RestartPreventExitStatus=75` and passes `--ui-only -- --lock-fault-policy exit`).
- `z-shell-session msg <command> [args...]` forwards UI commands (`status`, `ping`, `layer-namespaces`, `panel`, `settings`, `monitor`, `power`) to `zgui-host msg`.

## Effect service layer and TypeScript toolchain

Non-UI TypeScript services use Effect v4 (`effect` `4.1.7`) with `@hewel/zgui*` `0.3.2`, `solid-js` `2.0.1`, `@effect/tsgo`, `tsrs`, `oxlint`, and `oxfmt`.

- **Effect boundaries:** `@z-shell/sdk/effect` exposes `connectClientScoped`, `invokeEffect`, `subscribeEffect`, `registerTopicScoped`, `registerCommandScoped`, `acquireInhibitorScoped`, and `runZguiEffect`. `@z-shell/plugin-api` exposes `PluginContext` and `PluginDefinition` (`setup(ctx): Effect<void, E, R | Scope.Scope>`). `apps/shell/src/plugins/services.ts` manages each plugin service under one `Scope.Closeable`.
- **Non-Effect boundaries:** Solid 2.0 UI components, the `@hewel/zgui-services` transport edge, and `packages/composer` stay non-Effect.
- **Embedded Ibex runtime discipline:** `apps/shell` runs under `zgui-js`'s `standard` resource profile (`2 MiB` bundle warning, `6 MiB` bundle cap, and `zgui-host`'s Ibex memory/stack caps with `eval`/`Function` disabled). Import Effect modules by subpath (`effect/Effect`, `effect/Schedule`) for tree-shaking. Service fibers run on `Scheduler.MixedScheduler("sync")` backed by `@hewel/zgui` timers.
- **Zero-mutation `@effect/tsgo`:** `bun run typecheck` runs `effect-tsgo tsrs` across `tsconfig.quickjs.json`, `packages/composer/tsconfig.json`, and `apps/shell/tsconfig.json`. `bun run lint` runs `effect-tsgo --tsrs-lint oxlint --deny-warnings` with `@effect/tsgo/oxlint-presets/recommended.json`, `@hewel/zgui/oxlint/recommended.json`, and `tools/oxlint-design-plugin.mjs`.

## Repository layout

Regenerate top-level crate and package directories with `ls -1 crates packages plugins apps`.

```text
apps/
	shell/               Solid 2.0 + Lightning CSS Modules Wayland shell UI
crates/
	z-shell-protocol/    NDJSON wire types, identifier checks, shared test vectors
	z-shell-config/      XDG path confinement, settings.toml, state.toml, AEAD snapshots
	z-shell-bus/         Dual-socket broker, SO_PEERCRED, ordered queues, inhibitors
	z-shell-plugins/     plugin.toml parser, SHA-256 digest, registry v2, bundles, catalogs
	z-shell-wayland/     Generic Wayland outputs, workspaces, windows, output power
	z-shell-theme/       Pure-Rust Material 3 HCT engine, wallpaper seed, Matugen, GTK linker
	z-shell-wallpaper/   Wallpaper catalog, runtime media cache, assignments, slideshow
	z-shell-system/      PulseAudio native client, NetworkManager, BlueZ, UPower, PPD, logind, sysfs, telemetry
	z-shell-clipboard/   Wayland data-control clipboard with ChaCha20-Poly1305 history
	z-shell-desktop/     Notifications, SNI/DBusMenu tray, MPRIS, XDG launcher, Fcitx5 IME
	z-shell-session/     z-shell-pam-helper, lock/sleep/idle coordinator, Polkit agent
	z-shelld/            Single daemon binary assembling all domains and KDL service
	z-shell-cli/         CLI (z-shell) for bus inspection, commands, and plugin management
packages/
	sdk/                 @z-shell/sdk (zero-global client, Bun transport, Effect, zgui hooks, M3 primitives)
	plugin-api/          @z-shell/plugin-api (scoped Effect PluginContext and manifest types)
	composer/            @z-shell/composer (build-time validator, capability union, codegen)
plugins/
	niri/                z-shell/niri (Niri IPC, KDL drop-ins, display controls, launcher)
	ai-usage/            z-shell/ai-usage (ai-usagebar CLI and optional Codex Resets feed)
	theme-bridges/       z-shell/theme-bridges (ShojiWM UDS and reversible Zen Browser CSS)
schemas/
	protocol-vectors.json Shared Rust and TypeScript wire-format test cases
tools/
	build-shell.ts       Composes enabled plugins and builds apps/shell/dist
	dev-local.sh         Runs local z-shelld and zgui-host --watch
	z-shell-session.sh   Session launcher and z-shell-session msg forwarder
	oxlint-design-plugin.mjs 35 custom zshell/* design and runtime lint rules
```
