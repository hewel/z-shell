# Config and state specification

`z-shell` separates configuration and runtime data into three tiers (`crates/z-shell-config`):

1. **User settings (`$XDG_CONFIG_HOME/z-shell/settings.toml`):** Human-editable declarative configuration. Reloaded on explicit `settings.reload` or updated via host-only `settings.patch` and `settings.patch-plugin`. There is no filesystem watcher on `settings.toml`.
2. **Durable state (`$XDG_STATE_HOME/z-shell/state.toml` and encrypted `.enc` snapshots):** Shell-owned state preserved across daemon restarts. Serialized through one writer using `0600` unique temp files, `fsync` on file and parent directory, and cross-display `flock` (`state.lock`). In-memory state and topic revisions never mutate before disk commit succeeds.
3. **Live state:** Ephemeral process-local observations and connection-scoped leases kept in memory only. Connected clients, external or indefinite inhibitors, live notification lifetimes, sleep hold, and pending unlock approvals never serialize to disk.

## User settings (`settings.toml`)

All tables enforce `deny_unknown_fields`. On invalid TOML or failed validation, `settings.reload` keeps the last valid committed configuration and emits no update. `settings.patch` edits TOML losslessly with `toml_edit` to preserve user comments and rejects direct writes to `[plugin_settings]`.

The public `settings` topic redacts plugin settings and exposes only `configured_plugins`. Host-only `settings.get-plugin` and `settings.patch-plugin` read and write `[plugin_settings."<author/plugin>"]`.

`[theme].user_theme` selects a directory ID, not a path. Omit it for the built-in Material 3 appearance. The daemon searches `$XDG_DATA_HOME/z-shell/themes` (default `~/.local/share/z-shell/themes`) before `z-shell/themes` under each absolute `$XDG_DATA_DIRS` entry (default `/usr/local/share:/usr/share`). See [User themes](theming.md) for precedence and live CSS reload.

### Default schema reference

```toml
[general]
offline_mode = false
log_level = "info"					# "error" | "warn" | "info" | "debug" | "trace"

[bar]
position = "top"					# "top" | "left" | "right"
style = "docked"					# "docked" | "floating"
gaps = 14							# 0..=64
launcher_enabled = true
dock_enabled = true
clock_24h = true
clock_seconds = false
workspace_numbers = true
workspace_style = "list"			# "list" | "rail" | "stack" (top bar only)
workspace_direction = "vertical"	# "vertical" | "horizontal" (rail and stack)
# edge_overrides = { top = 0, right = 0, bottom = 0, left = 0 }	# each 0..=512

[bar.plugins]
left = []							# EntryId string or { entry, instance, output?, settings? }
center = []
right = []
hidden = []

[bar.tray]							# omitted when default for rollback safety
default_action = "show"				# "show" | "collapse"
rules = {}							# up to 256 per-app rules ("show" | "collapse" | "hide")

[theme]
# user_theme = "catppuccin-mocha"
mode = "dark"						# "dark" | "light" | "auto"
variant = "tonal"					# "tonal" | "vibrant" | "expressive" | "fidelity" | "neutral" | "mono"
# seed_color = "#1976d2"			# optional #rrggbb override
backend = "builtin"					# "builtin" | "matugen"
motion_scheme = "standard"			# "standard" | "expressive" | "reduced"
backdrop_blur = false
gtk_linking = false

[ime]
mode = "indicator_only"				# "indicator_only" | "kimpanel" | "disabled"
candidate_layout = "auto"			# "auto" | "horizontal" | "vertical"
switch_osd = true

[polkit]
enabled = true

[wallpaper]
directories = ["~/Pictures/wallpapers"]	# max 32 directories
fit = "cover"						# "cover" | "contain" | "fill" | "center"
sync_theme = true
slideshow_seconds = 0				# 0 disables; 1..=86400 rotates global wallpaper

[clipboard]							# omitted when default
persist_history = true
max_entries = 100					# 1..=500
max_age_minutes = 0					# 0 disables; 1..=43200 expires unpinned, untagged entries
on_shutdown = "keep_all"			# "keep_all" | "keep_pinned_and_tagged" | "clear"
excluded_apps = ["org.keepassxc.KeePassXC", "KeePassXC", "Bitwarden", "1Password", "org.gnome.World.Secrets", "gcr-prompter"]

[notifications]						# omitted when default
persist_history = true
max_entries = 100					# 1..=500
output = "active"					# "active" or connector name such as "DP-1"
show_over_fullscreen = "none"		# "none" | "critical" | "all"
position = "clock"					# "clock" | "top-left" | "top-center" | "top-right" | "bottom-left" | "bottom-center" | "bottom-right"

[idle]
pre_action_fade_seconds = 2			# 0..=60
# fallback_locker = ["swaylock"]	# optional argv when no zgui-host is connected
# rules omitted => built-in disabled presets (lock 600s, screen_off 660s / 60s locked, suspend 900s)
# rules = []    => explicitly empty list retained across restarts

# [[plugins.sources]]				# optional static catalog sources
# id = "community"
# name = "Community"
# kind = "https_json"				# "https_json" | "git_json" | "local_file"
# url = "https://example.invalid/catalog-v1.json"
# enabled = true
# priority = 100

# [plugin_settings."z-shell/example"]
# refresh_seconds = 300
```

### Special serialization and settings rules

- **Omitted defaults:** `[bar.tray]`, `[clipboard]`, and `[notifications]` are omitted when all of their fields equal defaults so older binaries can read the file cleanly.
- **Workspace style:** On the top bar, **List** shows individual workspace buttons. **Rail** and **Stack** show the active workspace; scroll to switch or click to open Overview. **Rail & stack direction** sets where the next workspace appears: below (**Vertical**, default) or to the right (**Horizontal**). This only changes the bar, not compositor bindings or workspace order. Side bars always show the list without changing either preference. Choosing each default in Settings removes its key for compatibility with older daemons.
- **Clipboard retention and exclusions:** On clean daemon shutdown, `keep_all` leaves history intact, `keep_pinned_and_tagged` keeps entries that are pinned or tagged, and `clear` removes all entries. `excluded_apps` defaults to known password managers and secret prompts; `[]` disables app ID exclusions.
- **Clipboard settings rollback:** `settings.patch` prunes default `max_age_minutes`, `on_shutdown`, and `excluded_apps` values from the candidate TOML before validation and atomic commit. Failed patches leave the existing file intact, and reverting these fields to defaults removes keys older binaries reject.
- **Idle rules single source of truth:** `[idle].rules` distinguishes omitted `None` (built-in disabled presets) from explicit `Some([])` (`rules = []`). Up to 64 rules are allowed. Valid actions are `lock`, `screen_off`, `suspend`, `lock_and_suspend`, and `custom_command` with an explicit argv list.
- **Per-instance bar plugin settings:** `[bar.plugins]` entries accept either a shorthand `EntryId` string or an inline object `{ entry, instance, output?, settings? }`. `settings.patch` preserves private per-instance `settings` when moving or reordering widgets across zones, and the public `settings` topic redacts per-instance `settings`.
- **Explicit bar layout:** `[bar.layout]` requires `left`, `center`, and `right`. Missing means legacy layout; `[]` leaves that zone without built-ins or spacers. Built-ins are `launcher`, `workspaces`, `active_window`, `clock`, `media`, `sysmon`, `tray`, `system`, `keep_awake`, `ime`, `privacy`, and `clipboard`. Repeatable items: `"blank_spacer"` or `{ kind = "blank_spacer", width = 12 | 24 | 48 }` (default 24), `"flex_spacer"`, and `"separator"`. Reference plugin instances with `"plugin:author/plugin:entry"` for the unscoped `default` instance, or `{ plugin = "author/plugin:entry", instance, output? }`. Built-ins and plugin identities cannot repeat across zones. `[bar.plugins]` still owns membership, hidden state, order, and private settings; layout only positions eligible slots among other items. Reset with `settings.patch` payload `{ "bar": { "layout": null } }` without removing plugin or tray rules.
- **Desktop widgets:** `[desktop_widgets]` defaults to disabled, `tonal` (`frosted` and `minimal` are also valid), and the built-in template: left rows 0–2 contain `clock-weather`, `now-playing`, and `ai-quota` beside `keep-awake`; right rows 0–2 contain `system-telemetry`, `calendar-agenda`, and `quick-tasks`. Items use `{ id, side = "left" | "right", row = 0..31, col = 0 | 1 }`. AI quota and Keep awake occupy one column; others occupy both from column 0. Duplicate IDs and overlapping cells are invalid within each layout. `[desktop_widgets.outputs."<connector>"]` replaces the template for that output, even when `items = []`; removing the override restores inheritance.
- **Desktop Bento:** `[desktop_widgets].layout_mode` defaults to `classic`. In `bento`, placements in `bento_items` have a unique `instance_id`, `content`, optional `face` and `asset`, zero-based `x`, `y`, spans `w`, `h`, `shape` and `polarity`. Up to 48 non-overlapping placements fit a 12×12 grid. Content may repeat. An omitted connector grid inherits the global grid; `bento_items = []` on a connector suppresses it. An empty global grid derives placements from the effective classic items without rewriting them.
- **Quick Settings:** `[quick_settings].layout` is `classic` (default) or `bento`. An empty `tiles` list uses the built-in arrangement. Custom tiles use the same geometry on a 4×8 grid with a unique `id` instead of `instance_id` and `content`. IDs: `wifi`, `bluetooth`, `keep-awake`, `power-profile`, `dnd`, `wallpaper`, `clipboard`, `night-light` (unavailable without a provider).
- **Lock screen:** `[lock]` defaults to `clock_face = "minimal"`, `clock_align = "center"`, `clock_weight = "regular"` and `widgets = ["date", "battery", "media"]`. Other faces: `modular`, `serif`, `dot`, `analog`, `stacked`. Alignment can also be `left` or `right`, weight `medium` or `bold`. Use any ordered subset of the default slots and `weather`, without duplicates.
- **Appearance:** `[theme].icon_pack`, `motion_profile` and `shape_recipe` override theme defaults. [Look & Feel presets](theming.md) patch selected fields together, including enabling Desktop Widgets when that section is selected. Undo restores prior values and clears previously absent overrides.
- **Downgrade:** Remove unsupported `[bar.layout]`, `[desktop_widgets]`, `[quick_settings]`, `[lock]`, their nested tables and new theme overrides before using older binaries that reject unknown fields.
- **Retired Niri key compatibility:** When resolving settings for `z-shell/niri`, `enable_chrome_blur` is dropped once with a warning rather than failing strict validation or enabling `disable_chrome_xray`. All other undeclared plugin keys fail validation.

## Durable state (`state.toml`)

`$XDG_STATE_HOME/z-shell/state.toml` stores shell-owned state under `state.lock`:

- `pinned_apps`: Ordered list of pinned `.desktop` IDs for `DockSurface` and `LauncherOverlay`.
- `last_wallpaper` and `output_wallpapers`: Global and per-output wallpaper paths and fit overrides.
- `dnd_enabled`: Do Not Disturb flag synchronized with `desktop.notifications`.
- `keep_awake_preset`: Remembered Keep awake duration (`{ mode = "timed", seconds }` or `{ mode = "indefinite" }`).
- `keep_awake_lease`: Optional `{ boot_id, expires_at_ms }` record written only for timed Keep awake activations.
- `tables`: Owner-scoped TOML tables read and written through host-only `state.get-table` and `state.set-table`. The public `state` topic exposes only `table_keys`.
- `[tables.quick_tasks]`: Private, unencrypted checklist shared across outputs, stored as `{ version = 1, next_id, items = [{ id, text, done }, ...] }`. `quick-tasks.apply` accepts `{ op = "add", text }` or `{ op = "set_done", id, done }`, applies the change to the latest disk table under `state.lock`, and returns the committed list on the host control channel. At most 200 tasks; trimmed text must contain 1–256 characters; IDs increase monotonically. Whole-table replacement is not allowed for Quick Tasks. Read via `state.get-table` with `{ "key": "quick_tasks", "fresh": true }`; `fresh` reads the atomic disk snapshot instead of the current daemon's cached table. After a lost acknowledgement, refresh rather than replaying an add.

### Boot-scoped Keep awake leases

Timed Keep awake leases bind to `/proc/sys/kernel/random/boot_id`.

- Restarting `z-shelld` (for example during `./install.sh`) within the same OS boot before `expires_at_ms` resumes the remaining countdown.
- Rebooting the machine, passing `expires_at_ms`, or using an indefinite (`Forever`) lease starts `Off` on the next boot so a forgotten toggle never blocks sleep permanently.
- `idle.caffeine` with `extend_seconds` updates only the live timed lease's deadline; the persisted next-activation preset does not change.
- External D-Bus `org.freedesktop.ScreenSaver` cookies, MPRIS playback, and bus plugin inhibitors stay in memory as live state.

## Encrypted domain histories

Sensitive histories persist as atomic ChaCha20-Poly1305 encrypted snapshots backed by Secret Service (`application = "z-shell"`):

| Domain | Snapshot path | Secret Service `purpose` | AEAD header |
| :--- | :--- | :--- | :--- |
| Clipboard | `$XDG_STATE_HOME/z-shell/clipboard/history.enc` | `clipboard-history-v1` | `ZSCLIP02` |
| Notifications | `$XDG_STATE_HOME/z-shell/notifications/history.enc` | `notification-history-v1` | `ZSNOTIF1` |

Persistence and redaction invariants:

- **No plaintext fallback:** When Secret Service is locked or unavailable, both services run in memory without creating `0600` plaintext files.
- **Evidence preservation on tamper or missing key:** Authentication failure or a missing key for an existing `.enc` file degrades to memory-only without overwriting or rotating the file on disk.
- **Immediate opt-out deletion:** Setting `persist_history = false` unlinks the `.enc` snapshot safely (refusing to follow symlinks) and switches the live service to memory-only.
- **Async key acquisition:** `z-shelld` acquires keyring keys asynchronously on startup and reload so a slow or absent keyring never blocks socket binding.
- **Clipboard snapshot migration:** `ZSCLIP01` remains readable for automatic migration; successful migration writes only `ZSCLIP02`. Legacy entries retain unknown capture timestamps and are not expired by age until they have a known timestamp.
- **Read-only notification archival:** Restored notifications load as archived entries (`popup = false`, `actions = []`), preserving text and icon references while dropping ephemeral inline bitmap blobs. Session D-Bus disconnects archive open notifications in place instead of clearing history.
- **Lock redaction:** While session lock or sleep hold is active, both `clipboard` and `desktop.notifications` redact history on the public bus channel and deny mutating public commands.
