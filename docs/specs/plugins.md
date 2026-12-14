# Plugin specification

This specification defines the manifest format, content digest, registry v2, catalog sources, capability approval model, build-time composition, KDL bus service, and first-party plugins.

## `plugin.toml` manifest

Every plugin directory has one static `plugin.toml` parsed without executing plugin code. All manifest tables enforce `deny_unknown_fields`.

```toml
id = "z-shell/example"				# <author>/<plugin>, <= 128 bytes
name = "Example Plugin"
version = "1.0.0"					# strict MAJOR.MINOR.PATCH
plugin_api = 1						# 1 (composed source) or 2 (prebuilt metadata in Rust registry)
author = "z-shell"					# optional
license = "MIT"						# optional, default "MIT"
description = "..."					# optional
min_shell_version = "0.1.0"			# optional informational display text
dependencies = ["tool"]				# optional informational list

[store]								# optional catalog display metadata (Rust registry)
category = "widgets"				# "widgets" | "productivity" | "system" | "appearance" | "compositor" | "launcher"
tags = ["example"]
homepage = "https://example.invalid/plugin"
repository = "https://example.invalid/plugin.git"
icon = "assets/icon.svg"
screenshots = ["assets/bar.png"]

[build]								# required when plugin_api == 2
manifest = "dist/manifest.build.json"
shared_runtime_abi = "1.0"			# host.major == plugin.major && host.minor >= plugin.minor

[host_capabilities]					# session_lock is permanently forbidden
commands = ["tool"]
image_prefixes = []					# canonical abs paths or $XDG_RUNTIME_DIR, $HOME, $XDG_DATA_HOME, ${WAYLAND_DISPLAY}
unix_sockets = []					# same path rules as image_prefixes
named_sockets = []					# ^[A-Za-z][A-Za-z0-9_-]{0,63}$
shell_surfaces = false
control_channel = false
# Extended Rust v2 fields (not yet accepted by packages/composer):
# clipboard = { read_outside_gesture = false }
# sqlite = { databases = [] }
# files = { directories = [] }
# [[host_capabilities.network_origins]]
# origin = "https://api.example.invalid"
# allow_insecure_http = false
# allow_private_networks = false

[bus_permissions]
topics_read = ["settings"]
topics_publish = ["plugin.z-shell.example.state"]
commands_register = ["plugin.z-shell.example.ping"]
inhibitors = false
display_power = false
kdl_read = ["niri"]
kdl_manage = ["niri"]
launcher_providers = ["z-shell/example:search"]

[[setting]]							# optional plugin-level setting schema
key = "refresh_seconds"
type = "integer"					# "string" | "integer" | "number" | "boolean"
default = 300
min = 30
max = 3600
secret = false						# secrets are redacted from public topics and error messages

# Seven entry tables:
# [[widget]], [[shortcut]], [[panel]], [[service]], [[launcher_provider]], [[settings_page]], [[layer]]
[[service]]
id = "worker"
entry = "src/worker.ts"				# regular file strictly inside canonical plugin root
title = "Background Worker"

[[widget]]
id = "indicator"
entry = "src/indicator.tsx"
title = "Bar Indicator"
# default_zone = "right"			# optional ("left" | "center" | "right")

	[[widget.setting]]
	key = "compact"
	type = "boolean"
	default = true

[[panel]]
id = "details"
entry = "src/panel.tsx"
width_tier = "standard"				# optional on [[panel]] only ("compact" 360px | "standard" 396px)
```

### Manifest validation rules

- Entry IDs (`author/plugin:entry`) must be unique within a plugin and at most `128` bytes.
- Every `entry` file (and `bundle`, `styles`, `icon`, `screenshots` when set) must be a regular file whose canonical path stays inside the canonical plugin root. `..`, absolute paths, and escaping symlinks are rejected.
- `session_lock` and `sessionLock` are permanently rejected.
- Every `topics_publish` and `commands_register` name must start with `plugin.`.
- `kdl_read` and `kdl_manage` accept lowercase target slugs (currently `niri`) and grant independent permissions.
- `launcher_providers` entries must reference `[[launcher_provider]]` entries declared by the same plugin.
- Empty `kdl_read`, `kdl_manage`, `launcher_providers`, and `false` `display_power` are omitted from serialized bus approvals and capability diffs.
- Precompiled bytecode and host cache files (`.ibc`, `.qjsb`, `.v8bc`, `.zv8r`) are rejected in manifests, bundles, and archives.

## Content digest algorithm

Both `crates/z-shell-plugins/src/digest.rs` and `packages/composer/src/digest.ts` compute a deterministic SHA-256 over all regular files inside the plugin root, excluding `.git/`:

1. Walk files recursively and reject any symlink resolving outside the canonical plugin root. Internal symlinks contribute at their logical relative paths.
2. Sort entries by POSIX relative path (`/` separators) in lexicographical byte order.
3. Feed `relative_path_utf8`, `\0`, `file_len_decimal`, `\0`, `raw_file_bytes`, `\0` into SHA-256 for each file.
4. Format the result as `sha256:<lowercase-64-hex>`.

## Registry v2, immutable bundles, and catalogs (`crates/z-shell-plugins`)

### Registry (`$XDG_STATE_HOME/z-shell/plugins/registry.json`)

The registry uses `schema_version = 2`, written atomically (`0600` temp file + `fsync` + `rename` + directory `fsync`) under `plugins.lock` `flock`.

- Tracks a monotonic `desired_revision`, installed plugin records (`source`, `source_identity`, `content_digest`, `shared_runtime_abi`, `enabled`, `revoked`, `authorization_epoch`, `migration_reapproval_required`), and an explicit `approval` record bound to `(content_digest, source_identity, capabilities)`.
- Supported `source` kinds are `path` (`root`, `bundle_path`), `git` (`url`, `ref_name`, optional `subdir`, pinned `rev`, `bundle_path`), `archive` (`url`, `archive_sha256`, `bundle_path`), and `catalog` (`catalog_source_id`, `catalog_source_identity`, `version`, `transport`, `bundle_path`).
- **v1 to v2 migration:** Automatically backs up v1 files to `registry.v1.bak.json` (`0600`), forces all migrated plugins to `enabled = false`, clears `approval`, and sets `migration_reapproval_required = true` so prior approvals never silently escalate.

### Immutable bundles and bounded archives

- Verified plugin files are copied into read-only content-addressed directories (`0500` directories, `0400` files) under `$XDG_STATE_HOME/z-shell/plugins/bundles/<author>__<name>/<sha256>/`.
- Uninstalling a `--path` plugin deletes only the registry entry and internal bundle copy. It never deletes the user's source directory.
- Archive unpacking (`.tar.gz`, `.tar.zst`) enforces limits (`32 MiB` archive, `64 MiB` unpacked, `2048` files, `16 MiB` per file, `20:1` compression ratio) and rejects zip-slip paths, symlinks, setuid and setgid bits, `.git/`, and `.ibc`/`.qjsb`/`.v8bc`/`.zv8r` bytecode files.

### Multi-source catalogs and offline policy

- `CatalogStore` reads static `catalog-v1.json` indexes (`schema_version = 1`) from `https_json` (with `ETag` caching and cancellation), `git_json`, `local_file`, and `local_seed_dir`.
- When multiple enabled sources publish the same `PluginId`, UI discovery aggregates all sources without shadowing, and `z-shell plugin install <id>` without `--source` fails with `AmbiguousPluginSource`.
- Cross-source overwrite of an installed plugin ID fails with `SourceConflict` until the existing plugin is removed.
- When `[general].offline_mode = true`, remote fetches, git syncs, and remote archives are blocked. Local verified bundles and `local_seed_dir` entries remain usable offline.

## Trust model and capability approval

Same-session plugins run inside `apps/shell`'s single embedded Ibex runtime alongside the shell UI and share its trust domain. Capabilities and bus permissions provide declarative auditability, least-needed host capability grants, and upgrade diff gates rather than an in-process JS sandbox.

- **Install (`add`, or `stage-install` followed by `commit-install`):** Records `requested_capabilities`, `enabled = false`, and `approval = null`.
- **Audit and approve:** `audit` diffs `requested_capabilities` against `approved_capabilities` and computes `net_added` host capabilities relative to already-enabled plugins. `approve` binds the approval to the current `(content_digest, source_identity, capabilities)` and clears `revoked`.
- **Revoke:** Clears `approval`, sets `revoked = true`, and forces `enabled = false`.
- **Enable:** Succeeds only when `revoked == false`, `migration_reapproval_required == false`, `approved_capabilities` covers `requested_capabilities`, and `content_digest` matches disk.
- **Sync and upgrade:** Refuses network calls in offline mode. Capability expansion forces `enabled = false` until explicit re-approval. Reviewed upgrades and approvals reject TOCTOU mismatches if the registry changed between stage and commit.
- **Lossless origin merging:** `capabilities::merge_host_capabilities` rejects conflicting `allow_insecure_http` or `allow_private_networks` policies for the same origin instead of widening permissions with a global boolean OR.

## Current build-time composition boundary

`z-shelld` watches `registry.json` (polling metadata every `200ms`), publishes the `plugins` topic, and exposes 18 `plugins.*` commands for **Settings > Plugins** and the CLI. However, runtime dynamic overlay loading is not implemented yet:

- `z-shelld` reports `runtime_overlay_supported = false`, `applied_desired_revision = None`, and `runtime_state = "unknown"`.
- Both the CLI and **Settings > Plugins** show `Pending apply` until you rebuild `apps/shell/dist` with `bun run build:shell` or `./install.sh`.
- `@z-shell/composer` (`packages/composer`) reads both v1 and v2 registries, validates `plugin_api = 1` manifests and the 6 core host capabilities (`commands`, `imagePrefixes`, `unixSockets`, `namedSockets`, `shellSurfaces`, `controlChannel`), merges capabilities into `apps/shell/dist/manifest.json`, and generates `apps/shell/src/plugins/composed.ts`.
- `apps/shell/src/plugins/PluginHost.tsx` mounts `widget`, `panel`, `settings_page`, and `layer` entries inside `@hewel/zgui`'s `<Errored>` boundary (`GuardedPluginMount`). `apps/shell/src/plugins/services.ts` runs `service` entries under one `Scope.Closeable` per plugin. `shortcut` entries are schema-validated only and are not mounted yet.

### Bar widget density (`@z-shell/sdk/zgui`)

Widgets receive `PluginWidgetProps`, including `vertical` and a required `density: BarWidgetDensity`. For horizontal bars, the shell selects `"full"`, `"compact"`, or `"minimal"` for each output according to how much space its bar content needs. Density can change while a widget is mounted; read `props.density` reactively rather than destructuring it. It is a layout hint, not a saved setting. Vertical bars retain their orientation-specific presentations.

Use full density for the complete readout, compact to omit secondary details, and minimal for the smallest usable presentation. Keep the widget's accessible name and action available at every density. For example, AI Usage shows the quota ring, percent, and reset time when full; the ring and percent when compact; and only the ring when minimal or vertical.

Use `--bar-gauge-size` and `--bar-gauge-stroke-width` to match the system monitor's circular gauge. AI Usage shows the first available remaining percentage and its matching reset time. If the service starts late or restarts, the widget shows just the icon until a reading arrives. A depleted quota displays `0%`.

## Plugin runtime contracts (`@z-shell/plugin-api`)

Plugin services implement `definePlugin({ id, pluginApi: 1, setup(ctx) })` where `setup` returns an `Effect<void, E, R | Scope.Scope>`. All `PluginContext` registrations attach finalizers to the service `Scope` so restarts and disconnects release bus leases cleanly:

- **Topics and commands:** `ctx.registerTopic`, `ctx.subscribe`, `ctx.registerCommand`, `ctx.acquireInhibitor`.
- **Launcher providers:** `[[launcher_provider]]` entries are not mounted as UI. Services call `ctx.registerLauncherProvider(entryName, handlers, prefix?)`. `z-shelld` strips the matching prefix before dispatching queries and bounds replies to 48 items.
- **Display power fallback:** Services approved for `display_power` call `ctx.registerDisplayPowerProvider(handler)` on a live compositor connection. `z-shelld` binds the lease to the verified plugin digest, `authorization_epoch`, and host connection. Native Wayland power control takes precedence, and single-output requests never use the fallback.
- **KDL bus service (`ctx.kdl`):** Four host-only commands require an enabled plugin's live `plugin_id`, `content_digest`, and `target` approval:
	- `kdl.read`: Parses KDL v1 and v2 lossless ASTs across the target's include graph, returning relative paths, `user_nodes` without managed drop-ins, and `user_revision` (which changes on user edits but not managed writes). Numbers serialize as `{ "kind": "number", "raw": "<lexeme>" }`.
	- `kdl.dropin.stage`: Validates `fragment` and `content` (`null` deletes the fragment) standalone, adding a `// Managed by z-shell` header when missing.
	- `kdl.dropin.commit`: Consumes `stage_id` only if the destination still matches its staged state and writes atomically (`0600`).
	- `kdl.dropin.rollback`: Accepts only the latest active `commit_id` for that fragment and restores prior bytes or absence if untouched on disk.
	- The public `kdl.niri.changed` topic publishes `{ revision, valid }` only and never exposes KDL file contents.

## First-party plugins (`plugins/`)

Three first-party plugins ship in this repository (all `plugin_api = 1` with `*.module.css` styles):

1. **`z-shell/niri` (`plugins/niri`):** Targets upstream `niri-wm/niri` `v26.04` or newer while preserving fork extensions (`niri_blur_shape_v1`, `is_minimized`, opaque user `liquid-glass` or `hdr` blocks).
	- Communicates over `$NIRI_SOCKET` for outputs, workspaces, windows, keyboard layouts, overview, and `ConfigLoaded` events.
	- Writes modular managed drop-ins under `$XDG_CONFIG_HOME/niri/z-shell/{theme,rules,outputs,input,binds}.kdl` included from one `z-shell.kdl` entrypoint. Never mutates user `config.kdl`.
	- Validates staged fragments standalone with `niri validate -c` and rolls back on live `ConfigLoaded { failed: true }`.
	- Reports shadowing diagnostics when user blocks override managed `output`, `theme`, `input`, or `layer-rule` settings.
	- Applies display changes transiently with a 15-second confirm-or-revert dialog before writing `outputs.kdl`, preserving sibling user output options and keeping failed restores pending across reconnects.
	- Writes `rules.kdl` with `place-within-backdrop true` for `z-shell-wallpaper` and `background-effect { xray false }` for `z-shell-overlay` (never `blur true` or top-level `blur {}`, falling back to the wallpaper rule if validation rejects `background-effect`). Optional `disable_chrome_xray` (default `false`) expands `background-effect { xray false }` to `^z-shell-(bar|dock|notifications|osd|kimpanel|overlay)$`.
	- Provides an all-output `display_power` fallback (`PowerOffMonitors` and `PowerOnMonitors`) while the Niri stream is settled.
	- Registers launcher providers prefixed with `?` (hotkey search) and `>` (windows, workspaces, and Niri actions).
2. **`z-shell/ai-usage` (`plugins/ai-usage`):** Polls the `ai-usagebar` CLI and an optional Codex Resets feed, honors `[general].offline_mode`, retains last good snapshots with exponential backoff on failure, and renders a bar widget, detail panel, and settings page.
3. **`z-shell/theme-bridges` (`plugins/theme-bridges`):** Subscribes to committed `theme` updates to push themes to ShojiWM over its Unix socket and write reversible `userChrome.css` updates for Zen Browser with external-edit conflict detection. Both bridges are disabled by default.
