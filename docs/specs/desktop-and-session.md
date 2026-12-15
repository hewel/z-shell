# Desktop and session specification

`z-shelld` aggregates Wayland, hardware, desktop, theme, wallpaper, and session security services into typed bus topics and control commands.

## Generic Wayland (`crates/z-shell-wayland`)

`z-shelld` binds only compositor-agnostic Wayland protocols:

- `wl_output` and `xdg-output-v1` (`wayland.outputs`)
- `ext-workspace-v1` (`wayland.workspaces`)
- `zwlr_foreign_toplevel_manager_v1` (`wayland.windows`)
- `zwlr_output_power_manager_v1` (`wayland.display_power`)

Each domain reports an explicit capability state: `readable`, `controllable`, `unsupported`, or `disconnected`. Missing protocols degrade cleanly without affecting other domains, and compositor restarts reset subscriptions.

Because `z-shelld` and `zgui-host` hold separate Wayland connections, outputs carry a monotonic `output_instance_id`. Targeting a removed or replaced output returns an `output_gone` `NotFound` error rather than acting on another monitor.

## System and hardware services (`crates/z-shell-system`)

- **Audio (`system.audio`) and privacy (`system.privacy`):** Speaks the PulseAudio native Unix socket protocol directly in pure Rust against `pipewire-pulse` (sinks, sources, default routing, per-app streams, and event subscriptions). Privacy telemetry reports observed audio capture streams and reports `unknown` for unobservable camera and Wayland screencast activity instead of claiming they are inactive.
- **Network (`system.network`):** Connects to NetworkManager over system D-Bus for Wi-Fi, Ethernet, and VPN state. `network.wifi.connect` with a password requires the host control channel, uses a volatile secret agent pinned to the exact NetworkManager sender and profile UUID, releases the PSK once, and never writes credentials to settings or topics.
- **Bluetooth (`system.bluetooth`):** Manages BlueZ adapters, discovery, device connection, pairing, trust, and removal, preferring non-default aliases over raw addresses.
- **Power (`system.power`):** Combines UPower battery metrics (weighted design energy across system battery packs), `power-profiles-daemon` profiles, and `logind` lifecycle actions (`power.reboot`, `power.poweroff`, `power.logout` require the host control channel).
- **Backlight (`system.brightness`):** Reads sysfs backlight devices, rejects path traversal in device names, and probes direct sysfs write or `logind` `SetBrightness` capability.
- **Telemetry (`system.telemetry`):** Samples CPU, per-core frequency, memory, swap, multi-GPU DRM and hwmon sensors, single-layer disk throughput (excluding partitions and stacked `dm` and `md` slaves), local mount capacities (deduplicating shared btrfs filesystems), and multi-NIC network throughput with bounded 15-minute history frames under `32 KiB`.
- **User (`system.user`):** Reads AccountsService and `passwd` metadata and stages avatar files into `$XDG_RUNTIME_DIR/z-shell/media/` with `0700`/`0600` confinement and symlink checks.

## Desktop services (`crates/z-shell-desktop`)

- **Notifications (`desktop.notifications`):** Claims `org.freedesktop.Notifications` without replacing an incumbent owner. Sanitizes markup in linear time, honors `transient`, `resident`, and `critical` urgency hints, groups live popups by `app_key` (capped at 3 distinct apps in `NotificationToasts`), supports atomic revision-checked `notifications.dismiss-popups`, emits `ActivationToken` strictly before `ActionInvoked`, and persists archived history encrypted when enabled.
- **System tray (`desktop.tray`):** Hosts `org.kde.StatusNotifierWatcher`, loads lazy `DBusMenu` trees with timeout isolation, forwards `ProvideXdgActivationToken`, decodes ARGB pixmaps into host-only `tray.fetch-blob` tokens, and partitions items by `[bar.tray]` rules.
- **Media (`desktop.media`):** Tracks MPRIS players, falls back from `GetAll` to `Properties.Get` and from `SetPosition` to relative `Seek`, suppresses stale cover downloads, and blocks remote cover URLs whenever `offline_mode = true`.
- **Launcher (`desktop.apps`, `launcher.*`):** Indexes XDG `.desktop` files with live directory watching, executes `DBusActivatable` apps or shell-safe `Exec` argv, forwards validated `xdg_activation_v1` tokens without mutating daemon environment variables, cancels stale searches by `query_id`, and dispatches prefixed queries to registered plugin `launcher_provider` leases.
- **Fcitx5 input method (`desktop.ime`, `desktop.ime.panel`):** Runs in three modes set by `[ime].mode`:
	- `indicator_only` (default): Does not claim `org.kde.impanel` so Fcitx5 keeps its native Wayland `zwp_input_popup_surface_v2` cursor-following popup. Reads updates via tray signals and controls `org.fcitx.Fcitx.Controller1`.
	- `kimpanel`: Claims `org.kde.impanel` with `DoNotQueue` (never stealing from an incumbent), implements `org.kde.impanel` and `org.kde.impanel2`, pins the active `org.kde.kimpanel.inputmethod` sender, clears stale candidates on disconnect, and forwards `spot_rect` verbatim.
	- `disabled`: Releases `org.kde.impanel` and publishes no active IME backend.
	- Separating low-frequency `desktop.ime` from high-frequency `desktop.ime.panel` prevents typing from waking bar widgets and lets `z-shelld` clear and suppress live composition while the session is locked.

## Clipboard (`crates/z-shell-clipboard`)

- **Capture and replay:** Binds `ext-data-control-v1` or `wlr-data-control` and tries MIME candidates in Files → Images → Text order. When LibreOffice or RTF markers accompany plain text, Text takes precedence over Images. Capture preserves MIME types and Latin-1 bytes verbatim. Replaying a historical file `cut` advertises `copy` so pasting does not move the originals.
- **Privacy:** Rejects offers advertising `x-kde-passwordManagerHint`. Capture is suppressed while an excluded `app_id` is focused and for 300 ms after focus leaves it. Incognito pauses capture without clearing history; suppressed selections do not populate the orphan backup.
- **History and opening:** Classifies entries locally as `text`, `code`, `link`, `color`, `character`, `image`, or `files`. Images stay out of band behind revocable handles. `clipboard.clear` preserves pinned entries by default, and persisted history is encrypted with ChaCha20-Poly1305. Host-only `clipboard.open` opens validated links and local files through the XDG Desktop Portal `OpenURI` interface.

## Theme and wallpaper (`crates/z-shell-theme`, `crates/z-shell-wallpaper`)

- **Theme (`theme`):** Pure-Rust Material 3 HCT generator producing 31 roles across 6 variants and `dark`, `light`, or `auto` modes, with optional `matugen` CLI backend. Rapid requests coalesce and stale completions are dropped so only committed palettes publish. Reversible GTK 3 and GTK 4 linking (`[theme].gtk_linking`, default `false`) detects external edits, keeps recovery backups, loads `libgio-2.0.so.0` dynamically for GSettings `color-scheme`, and never rolls back a committed shell palette on external input or output errors.
- **[User themes](theming.md):** The selected directory supplies unlayered CSS over the built-in components and runtime tokens. Adaptive themes retain dynamic color; seed and static themes can change the shared 31 roles consumed by GTK and enabled compositor bridges. The daemon uses `inotify` to reload the active theme and keeps the last good palette and CSS on validation failure. Settings → Appearance shows diagnostics and can reset the selection.
- **Wallpaper (`wallpaper`):** Scans configured directories non-recursively (up to 512 images, `64 MiB` and `8192px` per edge, `<= 320x320` thumbnails), stages active images under `$XDG_RUNTIME_DIR/z-shell/media/`, persists global and per-output assignments in `state.toml`, triggers theme seed extraction when `[wallpaper].sync_theme = true`, pauses slideshows while locked or sleeping, and denies mutating commands while locked.

## Session lock, idle, PAM, and Polkit (`crates/z-shell-session`)

`zgui-host` owns `ext-session-lock-v1` Wayland surfaces while `z-shelld` owns idle tracking (`ext-idle-notify-v1`, `org.freedesktop.ScreenSaver`), `logind` `PrepareForSleep` delay inhibitors, and authentication.

**Ambient customization.** Settings → Appearance → Surfaces & Lock clock selects a trusted built-in face and alignment. The default minimal clock keeps the original date and media layout. Custom configurations display only ordered readouts from `[lock].widgets`. They accept no third-party Face IDs or executable theme code. The password capsule, verification, errors, power actions and Polkit prompts remain host controls, outside the Face registry. See [blocked authentication selectors](theming.md#selector-api-v1).

### Host registration and lock handshake

1. `host.session-register` binds lock ownership to a specific host control connection and `ui_session_generation`. A predecessor connection cannot mutate or disconnect its replacement even if a generation number is reused.
2. Public clients may call `lock.request`, `power.suspend`, `idle.status`, and `idle.caffeine`, but only the registered host connection may send lock acknowledgements, credentials, or unlock completions.
3. Only `ext_session_lock_v1.locked` on the active lock object produces `host.lock-ack`. Creating surfaces, painting frames, or spawning `fallback_locker` never counts as an acknowledgement.
4. Once `locked`, any JS fault, timeout, or disconnect fails closed without calling `unlock_and_destroy`. Before `locked` arrives, `z-shelld` never claims the session is locked.

### Two-step unlock and single-use approvals

1. `host.lock-authenticate` runs `z-shell-pam-helper` over a private stdio pipe (`dlopen("libpam.so.0")`, `pam_authenticate` only, enforcing a `500ms` failure floor, probing `/etc/pam.d/z-shell` and `/usr/lib/pam.d/z-shell` before falling back to `login`, rejecting mismatched usernames and unverified executable paths).
2. A successful PAM check issues one single-use approval bound to `(daemon_instance_id, ui_session_generation, lock_id, auth_attempt_id)`. Entering `sleep_hold`, reconnecting, restarting the daemon, or replacing the lock invalidates prior approvals immediately so a pre-sleep PAM result can never unlock after wake.
3. `host.lock-consume-unlock` spends the approval and transitions the daemon to `Unlocking`, which stays locked for privacy redaction and idle policy.
4. `zgui-host` calls native `unlock_and_destroy` and waits for Wayland sync, then sends `host.lock-unlock-complete` to publish `Unlocked`.
5. Disconnect, replacement registration, `PrepareForSleep`, or `host.lock-unlock-failed` before completion returns the daemon to `Locked` without restoring the spent approval.

### Idle, sleep, and display power

- `z-shelld` holds a `logind` sleep delay inhibitor before `PrepareForSleep(true)` arrives and re-acquires it on wake. External suspend may proceed if `logind`'s `InhibitDelayMaxSec` expires, in which case `z-shelld` reports an unacknowledged suspend explicitly. Shell-initiated suspend aborts if locking fails.
- `[[idle.rules]]` evaluates timeouts using `ext-idle-notify-v1`, honoring `pre_action_fade_seconds`, `locked_timeout_seconds`, and per-scope inhibitors. Keep awake (`idle.caffeine`) blocks sleep only and lets `screen_off` and `lock` proceed.
- `session.idle.caffeine_extend_supported: true` advertises lease extension. `idle.caffeine { "extend_seconds": 900 }` cannot be combined with `enabled` or `duration_seconds`. It extends only an unexpired timed lease, from its current deadline, clamped to 86,400 seconds remaining. Disabled, expired, and indefinite leases cannot be extended. The next activation preset is unchanged.
- When native `zwlr_output_power_manager_v1` is unavailable, `z-shelld` dispatches all-output `screen_off` and wake transitions through an approved plugin display power fallback lease (such as `z-shell/niri`). Uncertain timed-out off transitions still wake on activity without running an external `resume_command`, and failed wakes retry when a power backend returns.

### Polkit session agent

When `[polkit].enabled = true`, `z-shelld` registers a session authentication agent with `polkitd` (failing open on daemon startup if `polkitd` is unavailable or another agent exists), resolves concrete sessions via `logind`, and brokers `polkit-agent-helper-1` prompts over the host control channel (`host.polkit-select-identity`, `host.polkit-respond`, `host.polkit-cancel`). Prompts stay hidden and responses are rejected while locked, cookies and secrets never appear on `session.polkit`, and child helper processes are always reaped on retry exhaustion, identity switch, cancel, or shutdown.
