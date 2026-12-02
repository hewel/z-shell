# z-shell

A modular Linux Wayland desktop shell built around a single **Rust daemon** (`z-shelld`), a thin **CLI** (`z-shell`), a native GPU-rendered **Solid 2.0 TSX UI** powered by [`zgui-js`](https://github.com/hewel/zgui-js), and a statically verified **Plugin ecosystem**.

[Features](#features) · [Installation](#installation) · [Niri Integration](#niri-integration) · [Configuration](#configuration) · [Architecture](#architecture) · [Development](#development) · [Documentation](#documentation)

![z-shell desktop screenshot showing the docked vertical bar, System Monitor popover, and notification toast](docs/assets/screenshot.webp)

---

## Features

| Area | Highlights |
| :--- | :--- |
| **Wayland Shell UI (`apps/shell`)** | Docked (default) & Floating Status Bar (top/left/right), Auto-hide Dock, Control Center (Quick Settings, Wi-Fi, Bluetooth, Sound, Battery & Power), Calendar & Notifications, Media Player, App Launcher, Clipboard History, Settings Window, System Monitor, Lock Screen, Polkit Auth, Power Dialog, OSD, Fcitx5 Kimpanel, and Multi-output Wallpaper Layer. |
| **Generic Wayland** | Multi-output geometry with instance-generation IDs (`output_gone` on hotplug races), `ext-workspace-v1`, `zwlr_foreign_toplevel_manager_v1`, `zwlr_output_power_manager_v1`, and per-domain capability states (`readable`, `controllable`, `unsupported`, `disconnected`). |
| **System & Hardware** | Pure-Rust PulseAudio native client (`pipewire-pulse`), NetworkManager (privileged Wi-Fi credentials), BlueZ, UPower, Power Profiles Daemon, `logind`, sysfs backlight, CPU/memory/GPU/network/disk/thermal telemetry, and honest `system.privacy` reporting. |
| **Desktop & Fcitx5 IME** | `org.freedesktop.Notifications` (3-app grouped popups + atomic `notifications.dismiss-popups` + encrypted history + DND), SNI `StatusNotifierWatcher` + `[bar.tray]` collapse/overflow rules + async `DBusMenu`, MPRIS + bounded offline-aware cover fetching, XDG `.desktop` launcher (`query_id` cancellation + plugin providers), and dual-mode Fcitx5 IME (`indicator_only` by default, opt-in `kimpanel` via `org.kde.impanel2`). |
| **Encrypted Clipboard** | Native `ext-data-control-v1` / `wlr-data-control` with verbatim MIME/Latin-1 preservation, `x-kde-passwordManagerHint` rejection, ChaCha20-Poly1305 + Secret Service encrypted history (degrading cleanly to memory-only), revocable out-of-band media handles, and lock-screen read denial. |
| **Session, PAM, Idle & Polkit** | Isolated `z-shell-pam-helper`, fail-closed cross-process lock & `PrepareForSleep` coordinator (`ext_session_lock_v1.locked` ACK, single-use scoped unlock approvals, sleep hold, optional `fallback_locker`), declarative `[[idle.rules]]`, built-in Keep awake (`idle.caffeine`), `org.freedesktop.ScreenSaver`, `ext-idle-notify-v1`, DPMS screen-off, and session Polkit agent. |
| **Theme & Wallpaper** | Pure-Rust Material 3 HCT palette generator (31 roles, 6 variants, Dark/Light/Auto), wallpaper seed extraction, optional `matugen` CLI backend, reversible GTK 3/4 linking, opt-in backdrop blur (`[theme].backdrop_blur = false` by default), and paginated global/per-output wallpaper management with slideshow. |
| **Plugin Ecosystem** | Offline-capable `z-shell plugin` CLI + Settings Plugin Store (`https_json`, `git_json`, `local_file` sources), SHA-256 digest & capability-diff audit/approval, `@z-shell/composer`, QuickJS-safe `@z-shell/sdk` & `@z-shell/plugin-api`, and 3 first-party plugins (`z-shell/niri`, `z-shell/ai-usage`, `z-shell/theme-bridges`). |

---

## Installation

`z-shell` installs from source into your user-local XDG directories via `./install.sh` — **no `sudo` required** for installation.

### Prerequisites

- **OS & Session**: Linux running a Wayland compositor with `wlr-layer-shell` support (for example, [`niri`](https://github.com/niri-wm/niri) `v26.04+`) and a working Vulkan driver/loader.
- **Build Toolchain**: **Rust** `>= 1.88` and **Bun** `>= 1.4.4`.
- **Runtime Libraries**: `libpam.so.0` (lock screen authentication), `polkit-agent-helper-1` (Polkit prompts), and `libvulkan.so.1` (GPU rendering via `zgui-host`).

Install toolchain and runtime dependencies for your distribution:

<details open>
<summary><strong>Arch Linux / CachyOS / EndeavourOS</strong></summary>

```bash
sudo pacman -S --needed rustup bun base-devel pam polkit vulkan-icd-loader
rustup default stable
```

</details>

<details>
<summary><strong>Debian / Ubuntu</strong></summary>

```bash
sudo apt install -y libpam0g polkitd libvulkan1 curl unzip build-essential
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
curl -fsSL https://bun.sh/install | bash
```

</details>

<details>
<summary><strong>Fedora</strong></summary>

```bash
sudo dnf install -y rust cargo pam polkit vulkan-loader curl unzip
curl -fsSL https://bun.sh/install | bash
```

</details>

<details>
<summary><strong>NixOS</strong></summary>

Include `cargo`, `rustc` (`>= 1.88`), `bun` (`>= 1.4.4`), `linux-pam`, `polkit`, and `vulkan-loader` in your system or dev shell environment.

</details>

### 1. Clone and Check Your Environment

```bash
git clone https://github.com/hewel/z-shell.git
cd z-shell
./install.sh --doctor
```

`--doctor` verifies your Rust/Bun versions and checks that `libpam.so.0`, `polkit-agent-helper-1`, and `libvulkan.so.1` are present.

### 2. Build and Install

For a first-time install with all 3 first-party plugins (`z-shell/niri`, `z-shell/ai-usage`, `z-shell/theme-bridges`) and a starter `settings.toml`:

```bash
./install.sh --enable-first-party --init-config
```

Or run the standard install (uses your currently enabled plugins, or builds the core shell if none are enabled):

```bash
./install.sh
```

What `./install.sh` does:
1. Installs JS/TS workspace dependencies (`bun install`) and builds release Rust binaries (`z-shelld`, `z-shell`, `z-shell-pam-helper`).
2. Resolves an ABI-matched `zgui-host` binary automatically from `@hewel/zgui-cli` (or builds/uses a local checkout when `ZGUI_ROOT` or `ZGUI_JS_HOST_EXECUTABLE` is set).
3. Composes the sealed **Shell bundle** (`apps/shell/dist`) with your approved & enabled plugins.
4. Atomically installs binaries, bundle, private `zgui-host`, bundled plugin sources, PAM reference file, and `systemd --user` unit files.
5. Automatically starts (or smoothly restarts) `z-shell` if executed inside an active Wayland session (pass `--no-start` to skip).

<details>
<summary><strong>Installer options & installed file layout</strong></summary>

| Flag | Description |
| :--- | :--- |
| `--enable-first-party` | Register, approve, and enable `z-shell/ai-usage`, `z-shell/niri`, and `z-shell/theme-bridges` before bundling. |
| `--standalone` | Build a zero-plugin shell bundle (mutually exclusive with `--enable-first-party`). |
| `--init-config` | Create `$XDG_CONFIG_HOME/z-shell/settings.toml` if it does not exist yet (never overwrites existing config). |
| `--enable-systemd` | Enable `z-shelld.service` and `z-shell-ui.service` via `systemctl --user enable`. |
| `--no-systemd` | Skip installing `systemd --user` unit files. |
| `--no-start` | Install only; do not auto-start or restart in an active Wayland session. |
| `--restart` | Force restart/reload in an active Wayland session. |
| `--prefix <DIR>` | Override install prefix (`<DIR>/bin` and `<DIR>/share/z-shell`). |
| `--skip-build` | Install already-built release binaries and bundle without recompiling. |
| `--offline` | Pass `--offline` to Cargo and Bun where applicable. |
| `--doctor` / `--check` | Run preflight checks and exit. |
| `--uninstall` / `--purge` | Remove installed files (`--purge` also deletes config, state, and cache directories). |

**Default installed layout** (override with `--prefix <DIR>`):
- Binaries: `${XDG_BIN_HOME:-~/.local/bin}/{z-shelld,z-shell,z-shell-pam-helper,z-shell-session}`
- Bundle & private host: `${XDG_DATA_HOME:-~/.local/share}/z-shell/{bundle,libexec/zgui-host,bundled-plugins,pam.d/z-shell}`
- Systemd user units: `${XDG_CONFIG_HOME:-~/.config}/systemd/user/{z-shelld.service,z-shell-ui.service}`

</details>

Make sure `~/.local/bin` is on your `PATH` (for example in `~/.bashrc`, `~/.zshrc`, or `~/.config/fish/config.fish`):

```bash
export PATH="$HOME/.local/bin:$PATH"
```

### 3. Optional: Install PAM Service Config (Lock Screen)

For the built-in Wayland lock screen (`ext-session-lock-v1`) to authenticate via PAM, install the staged PAM service file (the installer automatically adapts it to `common-auth` on Debian/Ubuntu or `system-auth` on Arch/Fedora):

```bash
sudo install -Dm644 "${XDG_DATA_HOME:-$HOME/.local/share}/z-shell/pam.d/z-shell" /etc/pam.d/z-shell
```

### 4. Start `z-shell` on Login

Choose **either** compositor startup **or** `systemd --user` (do not enable both simultaneously):

- **Option A — Direct compositor startup** (recommended if your compositor does not manage `graphical-session.target`):
  - **Niri** (`~/.config/niri/config.kdl`):
    ```kdl
    spawn-at-startup "z-shell-session"
    ```
  - **Other Wayland compositors**: launch `z-shell-session` at session startup.
- **Option B — `systemd --user`**:
  ```bash
  systemctl --user enable --now z-shelld.service z-shell-ui.service
  ```
  Inspect logs with:
  ```bash
  journalctl --user -u z-shelld.service -u z-shell-ui.service -n 50 --no-pager
  ```

### 5. Bind Compositor Hotkeys

Trigger `z-shell` surfaces from any Wayland compositor using `z-shell-session msg`:

```bash
z-shell-session msg panel launcher        # App launcher & plugin providers
z-shell-session msg panel clipboard       # Encrypted clipboard history
z-shell-session msg panel quick-settings  # Control Center
z-shell-session msg panel calendar        # Calendar & notifications
z-shell-session msg panel media           # Media player
z-shell-session msg settings              # Settings window (or: settings appearance / niri)
z-shell-session msg monitor               # System Monitor window
z-shell-session msg power lock            # Lock session (also: suspend | reboot | poweroff | logout)
```

Example Niri `binds` snippet (`~/.config/niri/config.kdl`):

```kdl
binds {
    Mod+D { spawn "z-shell-session" "msg" "panel" "launcher"; }
    Mod+V { spawn "z-shell-session" "msg" "panel" "clipboard"; }
    Mod+Comma { spawn "z-shell-session" "msg" "settings"; }
    Mod+Alt+L { spawn "z-shell-session" "msg" "power" "lock"; }
}
```

### Updating and Uninstalling

```bash
# Update to latest main and restart active session
git pull
./install.sh

# Restart without rebuilding
./install.sh --skip-build --restart

# Uninstall (preserves ~/.config/z-shell and state)
./install.sh --uninstall

# Uninstall and remove all config, state, and cache directories
./install.sh --uninstall --purge
```

---

## Niri Integration

`z-shell/niri` targets upstream [`niri-wm/niri`](https://github.com/niri-wm/niri) **v26.04 or newer** while remaining progressively compatible with fork extensions (such as `niri_blur_shape_v1`, `is_minimized`, or user `liquid-glass`/`hdr` blocks).

1. Enable `z-shell/niri` via `./install.sh --enable-first-party`, the **Settings → Plugins** store, or `z-shell plugin` CLI.
2. Add the managed drop-in include to `~/.config/niri/config.kdl` (`z-shell` never mutates user KDL files):
   ```kdl
   include optional=true "z-shell.kdl"
   ```
   Because Niri applies the **first** matching `output` block while merging `theme`, `input`, and `layer-rule` blocks in **later-wins** order, place this line **after** user theme/input blocks and **before** user `output` blocks (or split your includes accordingly).
3. Open **Settings → Niri** for live display controls, theme/input/rules linkage, shadowing diagnostics, and reload status.

Notes:
- Display changes apply transiently until confirmed; **Revert**, **Escape**, or the 15-second timer restores the previous live configuration.
- Launcher queries prefixed with `?` search Niri hotkeys; queries prefixed with `>` search live Niri windows, workspaces, and actions.
- Backdrop blur is **off by default** (`[theme].backdrop_blur = false`, toggleable live in **Settings → Appearance**) because standard `ext_background_effect_v1` masks have aliased rounded corners. When enabled, blur geometry is requested directly over Wayland `ext_background_effect_v1` (or `niri_blur_shape_v1` when advertised), while managed `rules.kdl` only sets wallpaper `place-within-backdrop` and optional `xray` sampling policy without overriding top-level `blur {}`.
- Upstream Niri does not support disabling an inherited `focus-follows-mouse` rule from a later include (remove it in your own KDL instead), and theme color sync clears earlier `active-gradient`/`inactive-gradient` rules under upstream Niri merge semantics.

---

## Configuration

User settings live in `$XDG_CONFIG_HOME/z-shell/settings.toml` (hot-reloaded via `z-shell msg settings.reload` or edited live in **Settings**). Shell-owned durable state lives separately in `$XDG_STATE_HOME/z-shell/state.toml`.

Default-aligned `settings.toml` reference:

```toml
[general]
offline_mode = false
log_level = "info"

[bar]
position = "top"             # "top" | "left" | "right"
style = "docked"             # "docked" (default) | "floating"
gaps = 14
clock_24h = true
clock_seconds = false

[theme]
mode = "dark"                # "dark" | "light" | "auto"
variant = "tonal"            # "tonal" | "vibrant" | "expressive" | "fidelity" | "neutral" | "mono"
backend = "builtin"          # "builtin" | "matugen"
gtk_linking = false
backdrop_blur = false        # opt-in frosted glass when compositor advertises blur

[notifications]
output = "active"            # "active" or connector name, e.g. "DP-1"
position = "clock"           # "clock" | top-{left,center,right} | bottom-{left,center,right}
show_over_fullscreen = "none" # "none" | "critical" | "all"

[wallpaper]
directories = ["~/Pictures/wallpapers"]
fit = "cover"                # "cover" | "contain" | "fill" | "center"
sync_theme = true            # derive palette from global wallpaper when theme.seed_color is unset
slideshow_seconds = 0        # 0 disables rotation; positive values rotate global wallpaper

[ime]
mode = "indicator_only"      # "indicator_only" | "kimpanel" | "disabled"
candidate_layout = "auto"
switch_osd = true

[polkit]
enabled = true

[idle]
pre_action_fade_seconds = 2

[[idle.rules]]
name = "lock"
enabled = false
timeout_seconds = 600
action = "lock"

[[idle.rules]]
name = "screen-off"
enabled = false
timeout_seconds = 660
locked_timeout_seconds = 60
action = "screen_off"
```

### Bar, Notifications & Wallpaper Notes

- **Bar plugin widgets & tray rules**: Use **Settings → Bar & layout → Plugin widgets** to reorder or hide widgets (`[bar.plugins]`) and **Tray rules** to show, collapse into overflow, or hide tray icons (`[bar.tray]`). When `[bar.tray]` is at defaults (`default_action = "show"`, `rules = {}`), it is omitted from `settings.toml` for rollback safety.
- **Notifications**: **Settings → Notifications** configures popup target output (falling back to an active monitor on disconnect and returning on reconnect), global popup position (**Follow the clock** or any fixed corner/edge), and fullscreen interruption policy. Do Not Disturb and session lock always suppress popups.
- **Wallpaper CLI**:
  ```bash
  z-shell msg wallpaper.list --payload '{"offset":0,"limit":24}'
  z-shell msg wallpaper.set --payload '{"path":"/home/me/Pictures/desktop.webp"}'
  z-shell msg wallpaper.set --payload '{"path":"/home/me/Pictures/portrait.jpg","output":"DP-1","fit":"contain"}'
  z-shell msg wallpaper.clear --payload '{"output":"DP-1"}'
  z-shell msg wallpaper.rescan
  ```
  Omit `output` for the global assignment (`wallpaper.next`, `wallpaper.previous`, and `wallpaper.random` accept the same optional `output`). Scans are non-recursive (up to 512 images, 64 MiB / 8192 px per edge max; thumbnails ≤ 320×320).

### Managing Plugins

Manage plugins from **Settings → Plugins** or the CLI (rebuild the shell bundle with `./install.sh` or `bun run build:shell` after changing enabled TSX plugins):

```bash
z-shell plugin add --path ./plugins/ai-usage
z-shell plugin audit z-shell/ai-usage
z-shell plugin approve z-shell/ai-usage
z-shell plugin enable z-shell/ai-usage
z-shell plugin list
```

---

## Architecture

```text
                        ┌──────────────────────────────────────────────┐
                        │           zgui-js UI Host (QuickJS)          │
                        │   Shell Surfaces · Lock Screen · TSX Plugins │
                        │        @z-shell/sdk · @z-shell/plugin-api    │
                        └──────────┬───────────────────────┬───────────┘
                   host-<d>.sock   │ (PrivilegedHost)      │ bus-<d>.sock (Public)
                  (0600, SO_PEERCRED)                      │
                        ┌──────────▼───────────────────────▼───────────┐
                        │               z-shelld (Rust)                │
                        │  NDJSON JSON-RPC Bus · TOML Settings/State   │
                        │  Wayland · System · Desktop · IME · Theme    │
                        │  Clipboard · Idle/Lock · Polkit · Plugins    │
                        └──────────┬───────────────────────┬───────────┘
                                   │ stdin/stdout JSON     │ system/session D-Bus
                                   ▼                       ▼
                          z-shell-pam-helper       polkit-agent-helper-1
                          (isolated libpam)        Wayland · PipeWire · logind
```

### Core Design Principles

- **Dual-socket trust boundary**: `bus-<display>.sock` (`Public`) serves CLI tools, observers, and plugins; `host-<display>.sock` (`PrivilegedHost`) is reserved exclusively for the trusted UI host (lock acknowledgements, PAM unlock approvals, Polkit credentials, Wi-Fi secrets, binary media fetches, and durable state writes). Both sockets enforce `0600` permissions and `SO_PEERCRED` same-UID verification.
- **Zero-C-header core**: Audio (PipeWire/PulseAudio native protocol), Material 3 HCT palette generation, PAM authentication (`dlopen("libpam.so.0")` in an isolated child process), and Polkit (`polkit-agent-helper-1` line protocol) require no system C development headers.
- **Compositor-agnostic core, compositor-specific plugins**: `z-shelld` binds only standard Wayland protocols. Compositor-private IPC (such as Niri actions/KDL or ShojiWM theme sockets) lives in first-party plugins.
- **Static plugin composition**: Plugins declare capabilities, entries, and settings statically in `plugin.toml` without executing plugin code during audit. `@z-shell/composer` verifies SHA-256 content digests and explicit user approvals before producing a sealed capability union (never granting `sessionLock` to ordinary plugins).

### Repository Layout

```text
install.sh             User-local source installer, preflight doctor, systemd & PAM setup
apps/
  shell/               Solid 2.0 TSX + CSS Modules Wayland shell UI & headless preview suite
crates/
  z-shell-protocol/    Wire protocol types, identifier validation, shared test vectors
  z-shell-config/      XDG path security, settings.toml, state.toml, atomic persistence
  z-shell-bus/         Dual-socket NDJSON broker, SO_PEERCRED, ordered queues, inhibitors
  z-shell-plugins/     Static plugin.toml parser, SHA-256 digest, git/path PluginManager
  z-shell-wayland/     Generic Wayland outputs, workspaces, windows, and output power
  z-shell-theme/       Pure-Rust Material 3 HCT engine, wallpaper seed, Matugen, GTK linker
  z-shell-wallpaper/   Wallpaper catalog, runtime media, durable assignments, slideshow
  z-shell-system/      PulseAudio, NetworkManager, BlueZ, UPower, PPD, logind, telemetry
  z-shell-clipboard/   Wayland data-control clipboard with ChaCha20-Poly1305 persistence
  z-shell-desktop/     Notifications, SNI/DBusMenu tray, MPRIS, XDG launcher, Fcitx5 IME
  z-shell-session/     z-shell-pam-helper, ADR-0004 lock/sleep/idle coordinator, Polkit agent
  z-shelld/            Single Shell daemon binary assembling all domains & privacy guards
  z-shell-cli/         Thin CLI (z-shell) for bus queries, commands, and plugin management
packages/
  sdk/                 @z-shell/sdk (QuickJS-safe ES2022 client + @z-shell/sdk/bun transport)
  plugin-api/          @z-shell/plugin-api (scoped PluginContext & manifest types)
  composer/            @z-shell/composer (static validator, capability union, codegen)
plugins/
  niri/                z-shell/niri (Niri controls, overview, hotkeys, and managed KDL)
  ai-usage/            z-shell/ai-usage (ai-usagebar + optional Codex Resets feed)
  theme-bridges/       z-shell/theme-bridges (ShojiWM UDS + reversible Zen Browser CSS)
tools/
  build-shell.ts       Composes enabled plugins and publishes apps/shell/dist
  dev-local.sh         Runs local z-shelld + zgui-host --watch for UI development
  z-shell-session.sh   Session launcher & z-shell-session msg wrapper
  systemd/ & pam.d/    User systemd unit templates & PAM service reference
docs/
  adr/                 Architecture Decision Records (0001–0010)
  plugin-manifest-v1.md Authoritative plugin.toml, registry.json, and digest specification
schemas/
  protocol-vectors.json Shared Rust ↔ TypeScript wire-format & identifier test vectors
```

---

## Development

### Build, Lint & Test

```bash
bun install
bun run check             # Full suite: rustfmt, oxfmt, oxlint, tsrs typecheck, cargo test/clippy/doc, bun test
```

Targeted workflows:

```bash
cargo build --bins        # Build z-shelld, z-shell, and z-shell-pam-helper
bun run build:shell       # Compose and bundle apps/shell/dist
bun run dev:local         # Launch local z-shelld + zgui-host --watch in current Wayland session
bun run lint              # Type-aware Oxlint + Material 3 design rules (--deny-warnings)
bun run typecheck         # Effect/tsgo check across QuickJS, composer, and shell tsconfigs
bun run test:rust         # cargo test + clippy -D warnings + cargo doc --no-deps
bun run test:ui           # Fast UI lint + typecheck + UI/plugin tests (incl. headless previews)
bun run test:ts           # Build debug binaries + run all packages/, plugins/, apps/ Bun tests
```

### Daemon & Bus CLI Inspection

```bash
z-shell status            # Inspect daemon status, clients, topics, and commands
z-shell topics            # List active bus topics
z-shell commands          # List registered core and plugin commands
z-shell watch desktop.ime # Stream live NDJSON updates for a topic
z-shell msg settings.reload
z-shell msg ime.toggle
z-shell msg idle.caffeine --payload '{"enabled":true}'
```

---

## Documentation

- [DESIGN.md](DESIGN.md) — Visual design system, Material 3 tokens, geometry & 4-layer design lint rules
- [CODING_STANDARDS.md](CODING_STANDARDS.md) — Review & engineering standards
- [SCOPE.md](SCOPE.md) — Project scope and phase boundaries
- [GLOSSARY.md](GLOSSARY.md) — Canonical domain vocabulary
- [docs/plugin-manifest-v1.md](docs/plugin-manifest-v1.md) — `plugin.toml`, `registry.json`, and SHA-256 digest contract
- Architecture Decision Records:
  - [ADR-0001](docs/adr/0001-single-rust-daemon-and-ndjson-bus.md) — Single Rust daemon and NDJSON bus
  - [ADR-0002](docs/adr/0002-generic-wayland-and-plugin-compositor-glue.md) — Generic Wayland in core, compositor IPC as plugins
  - [ADR-0003](docs/adr/0003-pure-rust-audio-and-theme-engines.md) — Pure-Rust audio and theme engines
  - [ADR-0004](docs/adr/0004-cross-process-lock-and-idle-coordination.md) — Cross-process lock and idle coordination
  - [ADR-0005](docs/adr/0005-toml-config-state-split-and-plugin-manifest.md) — TOML config/state separation and static plugin composition
  - [ADR-0006](docs/adr/0006-fcitx5-input-method-dual-mode-and-panel-split.md) — Fcitx5 dual-mode integration and topic split
  - [ADR-0007](docs/adr/0007-runtime-plugin-loading-and-store-architecture.md) — Runtime dynamic plugin loading, explicit trust boundaries, and plugin store
  - [ADR-0008](docs/adr/0008-niri-deep-integration-and-managed-kdl-dropins.md) — Unified Niri plugin, path-scoped KDL drop-ins, and layer namespaces
  - [ADR-0009](docs/adr/0009-encrypted-domain-histories-and-boot-scoped-leases.md) — Encrypted domain histories and boot-scoped leases
  - [ADR-0010](docs/adr/0010-effect-service-layer-and-tsgo-toolchain.md) — Effect service layer and `@effect/tsgo` toolchain

## License

Dual-licensed under `MIT OR Apache-2.0`.
