# User themes

A User theme is a directory of CSS and an optional palette manifest. It needs no plugin, build step or restart. Start with a new directory and a single rule:

```bash
dir="${XDG_DATA_HOME:-$HOME/.local/share}/z-shell/themes/ink"
mkdir -p "$dir"
cat > "$dir/theme.css" <<'CSS'
.zs-popover {
  border: 1px solid var(--color-primary);
  border-radius: 6px;
}
CSS
z-shell theme validate "$dir"
z-shell theme use ink
```

Open **Settings → Appearance → Shell theme** to select a theme, inspect diagnostics or **Rescan** after adding directories. **Default** restores Material 3. If a style makes Settings hard to use, run `z-shell theme reset` from a terminal.

## Discovery and layout

1. `$XDG_DATA_HOME/z-shell/themes` (default `$HOME/.local/share/z-shell/themes`) supplies `user` entries.
2. Append `/z-shell/themes` to each absolute, colon-separated `$XDG_DATA_DIRS` entry in order (default `/usr/local/share:/usr/share`) for `system` entries. Ignore relative and repeated roots.

Only direct, real subdirectories qualify. The directory name is the ID: 1–64 ASCII lowercase letters, digits, hyphens or underscores, starting and ending with a letter or digit. `default` and `builtin` are reserved. The first occurrence wins even when invalid; `shadows_system` marks a lower-priority system copy. The catalog admits up to 256 IDs in root priority then lexical order, and displays them sorted by ID. A user-installed bundled theme has source `user`.

```text
ink/
  theme.css          shared rules
  theme.toml         optional manifest
  dark.css           appended in dark mode
  light.css          appended in light mode
  parts/chrome.css   imported explicitly
```

Without a manifest, `theme.css` is required, the name is the ID, both modes are supported and the palette is adaptive. With a manifest, at least one of the three stylesheet paths must exist. Missing entry sheets are skipped; missing imports are errors. All present sheets are validated, even for an inactive mode.

## Manifest v1 and v2

`theme.toml` is UTF-8, at most 64 KiB. Unknown fields are errors. Only `schema_version` is required. Example with a partial static palette:

```toml
schema_version = 1
selector_api = 1
name = "Ink"
description = "Blue accents on paper and slate"
author = "Example Studio"
version = "1.0.0"
license = "MIT"
modes = ["dark", "light"]

[stylesheets]
base = "theme.css"
dark = "dark.css"
light = "light.css"

[palette]
mode = "static"
seed_color = "#425da9"
variant = "tonal"
allow_wallpaper_override = false

[palette.dark]
primary = "#b5c5ff"
on_primary = "#09265b"

[palette.light]
primary = "#304d95"
on_primary = "#ffffff"

[defaults]
backdrop_blur = false
```

- `schema_version` is `1` or `2`. `selector_api` remains `1` (the default). The five descriptive fields are strings; `name` defaults to the directory ID.
- `modes` is a nonempty array of `dark` and/or `light`, defaulting to both. If the requested mode is unsupported, the effective `theme.dark` and appended sheet follow the supported mode. `theme.user_theme.mode_coerced` is true. This never changes the saved preference.
- `[stylesheets]` contains relative path strings. Each key defaults independently to the filename above. `[defaults].backdrop_blur` is an optional boolean hint, not a change to the user's blur setting.
- `[palette].mode` is `adaptive` by default. `seed_color` and every role value are `#RRGGBB` strings. `variant` is `tonal`, `vibrant`, `expressive`, `fidelity`, `neutral` or `mono`. `allow_wallpaper_override` is a boolean, default `false`.

| Palette mode | How the daemon resolves the scheme |
| --- | --- |
| `adaptive` | Keep the configured generator, wallpaper or manual seed and variant. Manifest colors do not replace generated roles. |
| `seed` | Generate built-in HCT colors from the theme seed (fallback `#6750a4`) and theme variant (fallback configured variant). With `allow_wallpaper_override = true`, an explicit wallpaper or manual seed uses the normal generator instead. |
| `static` | Generate built-in HCT from `seed_color`, otherwise the effective mode's `primary`, otherwise `#6750a4`. The variant defaults to `tonal`. Overlay only the supplied roles from `[palette.dark]` or `[palette.light]`; omitted roles retain their generated values. |

The resulting 31 roles are shared with enabled GTK 3/4 linking, Niri and theme-bridges integrations. CSS changes affect only the shell. To synchronize a color, set it in the manifest, not just on `:root`. Check contrast for each foreground/background pair you override.

| Family | Accepted role keys |
| --- | --- |
| Primary | `primary`, `on_primary`, `primary_container`, `on_primary_container` |
| Secondary | `secondary`, `on_secondary`, `secondary_container`, `on_secondary_container` |
| Tertiary | `tertiary`, `on_tertiary`, `tertiary_container`, `on_tertiary_container` |
| Error | `error`, `on_error`, `error_container`, `on_error_container` |
| Surfaces | `surface`, `surface_dim`, `surface_bright`, `on_surface`, `on_surface_variant`, `inverse_surface`, `inverse_on_surface` |
| Elevation | `surface_container_lowest`, `surface_container_low`, `surface_container`, `surface_container_high`, `surface_container_highest` |
| Edges | `outline`, `outline_variant`, `scrim` |

### Design system kits (schema_version = 2)

Version 2 adds optional declarative tables. See the complete [Nothing OS manifest](../../themes/nothing-os/theme.toml). Selecting a theme never applies a preset or runs theme code.

- `[typography]`: family names for `sans`, `mono`, `display`, `display_numeric`, `dot` and `serif`. Doto and Instrument Serif ship with the shell alongside Roboto Flex and JetBrains Mono.
- `[icons].pack`, `[motion].profile` and `[shapes].default` / `avatar` select built-in recipes. Explicit user settings take precedence; reduced motion still wins.
- `[assets]`: map up to 32 IDs to relative PNG, JPEG or WebP files inside the theme (less than 8 MiB each, at most 4096 pixels per edge). The active snapshot publishes blob handles under `user_theme.assets`, not paths. `theme.fetch-blob` selects `MediaDomain::ThemeAssets` (`theme_assets`) on the media socket. Only committed assets matching their SHA-256 tokens are served.
- `[preset]`: `backdrop_blur`, `quick_settings_layout`, `quick_settings_tiles`, `desktop_layout`, `desktop_bento_items`, `lock_clock_face`, `lock_clock_align`, `lock_clock_weight` and `lock_widgets` recommend [surface settings](config-and-state.md). `user_theme.has_preset` advertises availability. **Look & Feel preset** previews built-in faces with sample data. Choose Appearance (including pack, profile and default shape), Quick Settings, Desktop Widgets or Lock screen independently. Apply writes one host `settings.patch`; Undo restores only the affected fields in one patch. The last successful snapshot lives in memory for this shell session.

## CSS and reload

Normal declarations have the following precedence, lowest first. Leave your rules unlayered: a simple public class can then override more specific layered rules. CSS Modules' generated class names are private.

| Order | Layer or sheet | Contents |
| --- | --- | --- |
| 1 | `zgui.components` | Native toolkit controls |
| 2 | `z-shell.base` | Shell defaults and common states |
| 3 | `z-shell.components` | Shell, SDK and first-party plugin components |
| 4 | `z-shell.tokens` | Current scheme, materials and shadows |
| 5 | `z-shell.motion` | Motion rules |
| 6 | `z-shell-user-theme` (unlayered) | Expanded base, then effective mode CSS |

For each role use `--color-` plus the key with underscores replaced by hyphens, e.g. `var(--color-on-primary-container)`. Other `:root` tokens (braces denote alternatives):

- `--surface-{dock,bar-floating,bar-floating-active,popover,widget-glass}`, `--surface-{overlay,overview,dialog,plugin}-scrim`, `--border-{dock,bar-floating,popover,widget-glass,hairline}`
- `--shadow-level-{1,2,3}`, `--radius-{xs,sm,md,tile,card,panel,pill}`, `--zgui-corner-shape`, `--font-{sans,mono,display,display-numeric,dot,serif}`
- `--polarity-{paper,ink,signal,glass,image}-{surface,ink,muted,accent,accent-ink,border,scrim}`, `--shape-{default,avatar}-{radius,corner}`
- `--state-{hover,focus,pressed,dragged}`, `--disabled-{ink,container}`

`--font-display` defaults to `var(--font-sans)` for the Lock Screen, Calendar and Clock & weather clocks. Battery and OSD readouts use `--font-display-numeric` (default `var(--font-mono)`). For a dot-matrix face, set `--font-display: "Doto", "JetBrains Mono", monospace; --font-display-numeric: var(--font-display);` on `:root`. Doto ships with the shell under the SIL Open Font License.

Use top-level `@import "./parts/chrome.css";` with a single quoted path and a semicolon, without conditions. The daemon expands imports in place relative to the importing file. Use regular UTF-8 files. Absolute paths, `..`, colons, backslashes, control characters, `*/` in paths, cycles and symlink escapes outside the canonical theme root are rejected. Limits per mode: 8 nested imports, 32 import statements, 128 KiB per file and 256 KiB assembled including source comments and newlines.

The preprocessor rejects unbalanced braces, unterminated strings/comments, escaped CSS identifiers, `url()`, `image-set()`, `-webkit-image-set()`, `@font-face`, `@container`, `@property` and `@media` queries using `prefers-reduced-motion`. Validation does not guarantee that zgui renders every browser CSS feature. Use the [desktop design guide](../../DESIGN.md) for supported materials and interaction states.

The daemon watches discovery roots and active theme directories, including import parents, with `inotify`. It batches edits (60 ms quiet period, 250 ms maximum wait). Failed validation preserves the last good CSS and palette and reports `theme.last_error`; fix and save or rescan. The shell fetches new CSS by hash, keeps the previous sheet until replacement and removes it on reset. Editing `settings.toml` itself still requires `settings.reload`.

## Selector API v1

Theme-aware surface roots expose `data-theme-mode="dark"` or `"light"`, `data-user-theme` (active ID, omitted for Default) and `data-backdrop-blur="true"` or `"false"`. Match positive boolean states with `[data-active="true"]`, not presence: false can be omitted. Use `:hover`, `:active`, `:focus-visible` and `:disabled` on interactive controls. The table includes related child or wrapper states where indicated; not every node in a group carries every attribute.

| Area | Public classes | State and context |
| --- | --- | --- |
| Bar | `.zs-bar`, `.zs-bar-zone`, `.zs-bar-segment` | Root `data-position` (top, left, right), `data-bar-style` (floating, docked), `data-vertical`, `data-active-panel`; segments `data-bar-segment`, `data-docked`, `data-active`, `data-vertical` |
| Workspaces | `.zs-bar-workspaces`, `.zs-bar-workspace` | `data-active`, `data-urgent`, `data-wide-active`, `data-docked`, `data-vertical`; inner `data-active-indicator`, `data-summary` |
| Bar modules | `.zs-bar-window`, `.zs-bar-media`, `.zs-bar-tray`, `.zs-bar-system`, `.zs-bar-clock`, `.zs-bar-divider`, `.zs-bar-badge` | `data-density`, `data-has-ime`, `data-has-badge`, `data-short`, `data-on-active` |
| Dock | `.zs-dock`, `.zs-dock-capsule`, `.zs-dock-item`, `.zs-dock-icon`, `.zs-dock-indicator`, `.zs-dock-launcher` | Item `data-active`, fallback well `data-tint` |
| Popovers | `.zs-popover`, `.zs-popover-content`, `.zs-menu`, `.zs-menu-item`, `.zs-tray-overflow` | Frame `data-radius`, `data-theme-rev`; item `data-active`, `data-destructive`, `data-depth`, `data-expanded` |
| Quick Settings | `.zs-quick-settings`, `.zs-qs-header`, `.zs-qs-avatar`, `.zs-qs-tile`, `.zs-qs-tile-icon`, `.zs-qs-tile-label`, `.zs-qs-tile-detail`, `.zs-qs-tile-divider`, `.zs-qs-tile-expand`, `.zs-qs-battery`, `.zs-qs-subpage`, `.zs-qs-sliders`, `.zs-qs-power` | Tile `data-active`, `data-expanded`; icon and power `data-active`; inner controls `data-disabled`, `data-has-open`, `data-open`, `data-tone`, `data-layout` |
| Notifications | `.zs-notifications-panel`, `.zs-notification-toasts`, `.zs-notification-group`, `.zs-notification-card`, `.zs-notification-title`, `.zs-notification-body` | Card context `data-critical`, `data-toast`; stack `data-depth` |
| Calendar | `.zs-calendar-panel`, `.zs-calendar-clock`, `.zs-calendar-grid`, `.zs-calendar-day` | Day `data-today`, cell `data-muted`, paired layout `data-paired` |
| Status panels | `.zs-media-panel`, `.zs-battery-panel`, `.zs-sysmon-panel` | Child `data-charging`, `data-active`, `data-disabled`, `data-tabular` |
| Launcher | `.zs-overlay-backdrop`, `.zs-launcher`, `.zs-launcher-search`, `.zs-launcher-row` | Search `data-composite-input`, `data-focused`; row `data-selected` |
| Overview | `.zs-overview`, `.zs-overview-workspace`, `.zs-overview-window` | Workspace `data-active`, window `data-focused`, child `data-state`, `data-urgent` |
| Clipboard | `.zs-clipboard`, `.zs-clipboard-row`, `.zs-clipboard-preview` | Row `data-selected` |
| Dialogs | `.zs-dialog`, `.zs-power-dialog` | Child `data-tone`, `data-selected` |
| Lock screen | `.zs-lock`, `.zs-lock-scrim`, `.zs-lock-hero`, `.zs-lock-clock`, `.zs-lock-avatar`, `.zs-lock-date`, `.zs-lock-media` | Root `data-stage` (ambient, auth), `data-motion`; media `data-compact` |
| OSD | `.zs-osd`, `.zs-osd-icon`, `.zs-idle-warning` | Pill `data-mode`, icon `data-muted` |
| Desktop widgets | `.zs-widgets-layer`, `.zs-widget-tile`, `.zs-widget-editor`, `.zs-widget-header`, `.zs-widget-title`, `.zs-widget-clock`, `.zs-widget-metric`, `.zs-widget-media`, `.zs-widget-calendar` | Tile `data-widget-id` (e.g. `clock-weather`, `system-telemetry`, `now-playing`, `calendar-agenda`), `data-material`, `data-active`, `data-editing`, `data-dragging` |
| Input method | `.zs-kimpanel`, `.zs-kimpanel-candidate` | `data-layout` (vertical, horizontal), candidate `data-active` |
| Windows | `.zs-window`, `.zs-window-sidebar`, `.zs-window-nav-item`, `.zs-window-content`, `.zs-settings-window`, `.zs-sysmon-window` | Navigation item `data-active` |
| Buttons | `.zs-button`, `.zs-icon-button`, `.zs-chip` | `data-variant`, `data-size`, `data-neutral`, `data-danger`, `data-selected` |
| Switch | `.zs-switch`, `.zs-switch-thumb` | `data-checked`, `data-switch-root`, `data-switch-thumb`, thumb `data-disabled` |
| Slider | `.zs-slider`, `.zs-slider-track`, `.zs-slider-thumb`, `.zs-slider-stop`, `.zs-slider-icon`, `.zs-slider-value` | `data-slider`, `data-progress`, `data-compact`, `data-disabled`, `data-percent-fill`, `data-slider-thumb`, `data-dragging` |
| Other controls | `.zs-segmented`, `.zs-segmented-indicator`, `.zs-segmented-item`, `.zs-progress`, `.zs-card`, `.zs-input` | `data-compact`, `data-recessed`, `data-interactive`; child `data-selected`, `data-tone`; composite wrapper `data-focused` |
| Media scrubber | `.zs-wavy-progress`, `.zs-wavy-wave` | Wave `data-flat`; for a straight fill use `.zs-wavy-progress { --wavy-flat-display: flex; } .zs-wavy-wave { display: none; }` |
| Vector icons | `.zs-icon` | `--icon-stroke-width` accepts a length such as `1.5px`; omit it for size-relative strokes |
| Plugins | `.zs-plugin-widget`, `.zs-plugin-panel` | Widget `data-vertical` |

Authentication controls are not styling hooks. Remove these blocked selectors from older themes: `.zs-polkit-dialog`, `.zs-lock-auth`, `.zs-lock-input`, `.zs-lock-capsule`, `.zs-lock-status`, `.zs-lock-dot` and `.zs-lock-power`.

## Bus and CLI

Use the [public bus](architecture.md) for runtime commands. `theme.get` reads the snapshot; `theme.retry` retries generation. The topic includes `scheme`, effective `dark`, `last_error` and nullable `user_theme` metadata (`id`, `name`, `source`, `palette_mode`, `mode_coerced`, `revision`, `css_sha256`, `css_bytes`, `warnings`), not CSS text.

| Command | Payload and result |
| --- | --- |
| `theme.list` | `{}` → `{themes, search_dirs}`. Entries include ID, name, description, author, version, source, shadowing, modes, palette mode, preview colors, `valid` and `error`. |
| `theme.rescan` | `{}` → reload the selection and return the same catalog shape, including invalid entries. |
| `theme.preset` | `{}` or `{"id":null}` → active `{id, name, preset}` or null. A named `id` reads that theme without activating it. |
| `theme.stylesheet` | `{}` → committed `{id, revision, css_sha256, css}` or null. Pass `{"id":"ink"}` to request a specific theme; inactive previews use revision zero. |
| `theme.set` | `{"user_theme":"ink"}` selects at runtime; null resets, omission preserves the selection. Other options include `mode`, `variant`, `backend`, `gtk_linking` and either `seed` or `wallpaper`. |

```bash
z-shell theme list --json
z-shell theme use sharp-minimal
z-shell theme use catppuccin-mocha --runtime
z-shell theme reset
z-shell theme reload
z-shell theme validate themes/sharp-minimal --json
```

`use` and `reset` persist via host `settings.patch` unless `--runtime` is supplied. `reload` calls `theme.rescan`. `validate` works offline; `list` and `validate` also accept human-readable output by omitting `--json`.

## Official themes

- [Sharp Minimal](../../themes/sharp-minimal/theme.toml) uses adaptive color, a relative import and narrow primary-tinted edges in both modes.
- [Catppuccin Mocha](../../themes/catppuccin-mocha/theme.toml) sets all 31 dark roles and pairs mauve accents with blue switches and pink highlights.
- [Nothing OS](../../themes/nothing-os/theme.toml) sets all 31 roles in both modes. It pairs Doto clocks with monochrome controls, red signals and flat media tracks. Select it with `z-shell theme use nothing-os`.

`install.sh` replaces each bundled directory individually under `$DATADIR/themes`. Copy an example to a different ID before customizing it so that updates and uninstall preserve your version.
