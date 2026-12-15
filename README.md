# z-shell

`z-shell` is a modular Linux Wayland desktop shell. It runs desktop integrations in one Rust daemon (`z-shelld`), exposes a CLI (`z-shell`), renders the UI with Solid 2.0 and [`zgui-js`](https://github.com/hewel/zgui-js) in `apps/shell`, and composes static TypeScript plugins (`plugins/`).

![z-shell desktop with the docked vertical bar, System Monitor popover, and a notification toast](docs/assets/screenshot.webp)

## Prerequisites

Install these packages before you build `z-shell`:

- Linux running a Wayland compositor that supports `wlr-layer-shell`, such as [`niri`](https://github.com/niri-wm/niri) `v26.04` or newer.
- A working Vulkan loader (`libvulkan.so.1`) for `zgui-host`.
- Rust `1.88` or newer and Bun `1.4.4` or newer.
- Runtime libraries `libpam.so.0` for lock authentication and `polkit-agent-helper-1` for Polkit prompts.

Use the package command for your distribution:

<details open>
<summary><strong>Arch Linux</strong></summary>

```bash
sudo pacman -S --needed rustup bun base-devel pam polkit vulkan-icd-loader
rustup default stable
```

</details>

<details>
<summary><strong>Debian and Ubuntu</strong></summary>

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

Include `cargo`, `rustc` (`1.88` or newer), `bun` (`1.4.4` or newer), `linux-pam`, `polkit`, and `vulkan-loader` in your system or shell environment.

</details>

## Install from source

`./install.sh` builds `z-shell` and installs it into your XDG user directories without `sudo`.

1. Clone the repository and check your environment:

```bash
git clone https://github.com/hewel/z-shell.git
cd z-shell
./install.sh --doctor
```

2. Build and install with all three bundled plugins (`z-shell/ai-usage`, `z-shell/niri`, `z-shell/theme-bridges`) and a starter `settings.toml`:

```bash
./install.sh --enable-first-party --init-config
```

To build with your existing enabled plugin selection instead, run `./install.sh`.

3. Add `~/.local/bin` to your `PATH` if it is not already present:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

4. If you want PAM lock authentication, install the staged PAM service file:

```bash
sudo install -Dm644 "${XDG_DATA_HOME:-$HOME/.local/share}/z-shell/pam.d/z-shell" /etc/pam.d/z-shell
```

`./install.sh` builds `z-shelld`, `z-shell`, and `z-shell-pam-helper`, resolves an ABI-matched `zgui-host` from `@hewel/zgui-cli` (or a local checkout set in `ZGUI_ROOT` or `ZGUI_JS_HOST_EXECUTABLE`), composes `apps/shell/dist`, installs binaries and unit files atomically, and starts or restarts the session when run inside Wayland. Pass `--no-start` to install without starting.

Default install paths (override the prefix with `--prefix <DIR>`):

- Binaries: `${XDG_BIN_HOME:-~/.local/bin}/{z-shelld,z-shell,z-shell-pam-helper,z-shell-session}`
- Data: `${XDG_DATA_HOME:-~/.local/share}/z-shell/{bundle,libexec/zgui-host,bundled-plugins,themes,pam.d/z-shell}`
- User units: `${XDG_CONFIG_HOME:-~/.config}/systemd/user/{z-shelld.service,z-shell-ui.service}`

<details>
<summary><strong>Installer flags</strong></summary>

| Flag | Effect |
| :--- | :--- |
| `--enable-first-party` | Register, approve, and enable `z-shell/ai-usage`, `z-shell/niri`, and `z-shell/theme-bridges` before bundling. |
| `--standalone` | Build a bundle with no plugins (incompatible with `--enable-first-party`). |
| `--init-config` | Write `$XDG_CONFIG_HOME/z-shell/settings.toml` when missing. Never overwrites an existing file. |
| `--enable-systemd` | Enable `z-shelld.service` and `z-shell-ui.service` with `systemctl --user enable`. |
| `--no-systemd` | Skip installing `systemd --user` unit files. |
| `--no-start` | Skip starting or restarting an active Wayland session. |
| `--restart` | Restart an active Wayland session after installation. |
| `--prefix <DIR>` | Install under `<DIR>/bin` and `<DIR>/share/z-shell`. |
| `--skip-build` | Install existing release binaries and `apps/shell/dist` without rebuilding. |
| `--offline` | Pass `--offline` to Cargo and Bun where supported. |
| `--doctor`, `--check` | Verify build tools and runtime libraries, then exit. |
| `--uninstall`, `--purge` | Remove installed files. Add `--purge` to delete config, state, and cache directories. |

</details>

## Start on login

Use either compositor startup or `systemd --user`, not both.

- **Compositor startup:** Add `z-shell-session` to your compositor startup configuration. In `~/.config/niri/config.kdl`, add this line:

```kdl
spawn-at-startup "z-shell-session"
```

- **`systemd --user`:** Enable and start the user units, then read logs with `journalctl`:

```bash
systemctl --user enable --now z-shelld.service z-shell-ui.service
journalctl --user -u z-shelld.service -u z-shell-ui.service -n 50 --no-pager
```

## Bind compositor hotkeys

Send UI control commands from any Wayland compositor with `z-shell-session msg`:

```bash
z-shell-session msg panel launcher
z-shell-session msg panel clipboard
z-shell-session msg panel quick-settings
z-shell-session msg panel calendar
z-shell-session msg panel media
z-shell-session msg settings
z-shell-session msg monitor
z-shell-session msg power lock
```

The Quick Settings gear and `z-shell-session msg settings` reopen the last Settings page, including subpages, while the shell UI is running. To open a specific tab instead, use `z-shell-session msg settings appearance` or replace `appearance` with the tab ID.

Example Niri bindings for `~/.config/niri/config.kdl`:

```kdl
binds {
	Mod+D { spawn "z-shell-session" "msg" "panel" "launcher"; }
	Mod+V { spawn "z-shell-session" "msg" "panel" "clipboard"; }
	Mod+Comma { spawn "z-shell-session" "msg" "settings"; }
	Mod+Alt+L { spawn "z-shell-session" "msg" "power" "lock"; }
}
```

## Connect Niri managed drop-ins

`z-shell/niri` targets upstream `niri-wm/niri` `v26.04` or newer and never edits user KDL files.

1. Enable `z-shell/niri` with `./install.sh --enable-first-party`, **Settings > Plugins**, or `z-shell plugin`.
2. Add this line to `~/.config/niri/config.kdl`:

```kdl
include optional=true "z-shell.kdl"
```

Place this include after user theme and input blocks and before user `output` blocks. Niri applies the first matching `output` block and merges `theme`, `input`, and `layer-rule` blocks in later-wins order.
3. Open **Settings > Niri** to configure displays, theme linkage, input overrides, and rules. Display edits revert automatically after 15 seconds unless you confirm them.

## Manage plugins and configuration

User settings live in `$XDG_CONFIG_HOME/z-shell/settings.toml`. Edit the file and run `z-shell msg settings.reload`, or edit live in **Settings**. Shell durable state lives in `$XDG_STATE_HOME/z-shell/state.toml`. See [Config and state specification](docs/specs/config-and-state.md) for the complete schema and defaults.

Manage plugins from **Settings > Plugins** or with `z-shell plugin`:

```bash
z-shell plugin add --path ./plugins/ai-usage
z-shell plugin audit z-shell/ai-usage
z-shell plugin approve z-shell/ai-usage
z-shell plugin enable z-shell/ai-usage
z-shell plugin list
```

After changing enabled plugins, run `./install.sh` or `bun run build:shell` to rebuild `apps/shell/dist`.

## Choose a shell theme

For the full **Nothing OS** layout, select the theme, then open **Look & Feel preset**. Preview the clocks and controls, choose which sections to replace and click **Apply preset**. **Undo preset** restores those settings together during this shell session. Selecting or resetting a theme alone does not overwrite your layouts. **Surfaces & Lock clock** switches Quick Settings and Desktop Widgets between Classic and Bento independently and lets you pick a trusted lock clock and alignment.

Open **Settings → Appearance → Shell theme**. **Sharp Minimal** follows your wallpaper and mode. **Catppuccin Mocha** supplies a dark palette. [**Nothing OS**](themes/nothing-os/) pairs light or dark monochrome surfaces with red indicators and bundled Doto dot-matrix clocks (`z-shell theme use nothing-os`). Choose **Default** to return to Material 3, or run `z-shell theme reset`.

To [write a User theme](docs/specs/theming.md), put `theme.css` in a new directory under `~/.local/share/z-shell/themes/` and click **Rescan**. Use a distinct directory name: updates replace `sharp-minimal`, `catppuccin-mocha` and `nothing-os` using GNU `mv --exchange`, and uninstall removes those bundled directories. The [Selector API v1](docs/specs/theming.md#selector-api-v1) covers widget IDs, Lock Screen, Quick Settings, sliders and icons. Set `--font-display` to change hero clocks independently of body text.

## Update and uninstall

Use `./install.sh` to update or remove an installation:

```bash
git pull
./install.sh
./install.sh --skip-build --restart
./install.sh --uninstall
./install.sh --uninstall --purge
```

## Develop and test

Run the full verification suite from the repository root:

```bash
bun install --frozen-lockfile
bun run check
```

Common targeted commands:

```bash
cargo build --bins
bun run build:shell
bun run dev:local
bun run lint
bun run typecheck
bun run test:rust
bun run test:ui
bun run test:ts
```

Inspect a running daemon over the bus:

```bash
z-shell status
z-shell topics
z-shell commands
z-shell watch desktop.ime
z-shell msg settings.reload
z-shell msg idle.caffeine --payload '{"enabled":true}'
```

## Specifications and guides

Every contract for `z-shell` lives in these documents:

- [Architecture and bus specification](docs/specs/architecture.md): system boundaries, dual-socket trust model, wire protocol, Effect service layer, and topic directory.
- [Config and state specification](docs/specs/config-and-state.md): `settings.toml` schema, `state.toml` persistence, encrypted histories, and boot-scoped Keep awake leases.
- [Desktop and session specification](docs/specs/desktop-and-session.md): Wayland protocols, system hardware services, desktop services, theme and wallpaper, and session lock, idle, PAM, and Polkit invariants.
- [Plugin specification](docs/specs/plugins.md): `plugin.toml` manifest, SHA-256 content digest, `registry.json` v2, catalog sources, build-time composition, KDL bus service, and first-party plugins.
- [User themes](docs/specs/theming.md): authoring guide, palette modes, Selector API, and CLI.
- [UI design specification](DESIGN.md): Material 3 color tokens, typography, layout tiers, elevation, shapes, icons, component primitives, motion physics, and Wayland surface chrome.
- [Development guide](docs/guides/development.md): local `zgui-host` resolution, headless previews, visual comparison, and embedded runtime pitfalls.
- [Coding standards](CODING_STANDARDS.md): review rules that static linters do not enforce.
- [Glossary](GLOSSARY.md): canonical domain terms.

## License

Dual-licensed under `MIT OR Apache-2.0`.
