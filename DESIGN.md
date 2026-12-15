---
name: z-shell
description: Modular Linux Wayland desktop shell combining Material 3 HCT dynamic color tokens with desktop productivity density and keyboard ergonomics.
colors:
  surface: "#111318"
  surface-container: "#1D2024"
  surface-container-high: "#272A2F"
  surface-container-highest: "#32353A"
  on-surface: "#E2E2E9"
  on-surface-variant: "#C3C6CF"
  outline: "#8D9199"
  outline-variant: "#43474E"
  primary: "#A6C8FF"
  on-primary: "#08305F"
  primary-container: "#254777"
  on-primary-container: "#D4E3FF"
  secondary-container: "#3C4759"
  on-secondary-container: "#D6E3F8"
  error: "#FFB4AB"
  error-container: "#93000A"
  on-error-container: "#FFDAD6"
typography:
  display:
    fontFamily: "\"Roboto Flex\", sans-serif"
    fontSize: "44px"
    fontWeight: 400
    lineHeight: "52px"
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "\"Roboto Flex\", sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: "28px"
    letterSpacing: "-0.015em"
  title:
    fontFamily: "\"Roboto Flex\", sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: "22px"
    letterSpacing: "0em"
  body:
    fontFamily: "\"Roboto Flex\", sans-serif"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: "20px"
    letterSpacing: "0em"
  label:
    fontFamily: "\"Roboto Flex\", sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: "16px"
    letterSpacing: "0em"
  mono:
    fontFamily: "\"JetBrains Mono\", monospace"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: "16px"
    letterSpacing: "0em"
rounded:
  xs: "6px"
  sm: "8px"
  md: "10px"
  tile: "14px"
  card: "16px"
  panel: "22px"
  pill: "999px"
spacing:
  2xs: "4px"
  xs: "6px"
  sm: "8px"
  md: "10px"
  lg: "12px"
  xl: "14px"
  2xl: "16px"
components:
  bar-island:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label}"
    rounded: "{rounded.card}"
    padding: "0 12px"
    height: "32px"
  quick-tile-active:
    backgroundColor: "{colors.primary-container}"
    textColor: "{colors.on-primary-container}"
    typography: "{typography.body}"
    rounded: "{rounded.tile}"
    padding: "0 10px"
    height: "50px"
  quick-tile-inactive:
    backgroundColor: "{colors.surface-container-high}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body}"
    rounded: "{rounded.tile}"
    padding: "0 10px"
    height: "50px"
  popover-standard:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.panel}"
    padding: "14px"
    width: "396px"
  settings-window:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.panel}"
    width: "820px"
    height: "600px"
  button-destructive:
    backgroundColor: "{colors.error-container}"
    textColor: "{colors.on-error-container}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
---

# UI design specification

`z-shell` uses Material Design 3 color roles, tonal elevation, state layers, and spring motion adapted to Linux tiling desktop density and WCAG 2.2 accessibility thresholds.

- By default, `crates/z-shell-theme` computes 31 Material 3 HCT roles from the wallpaper or `[theme].seed_color`. A [User theme](docs/specs/theming.md) can supply a seed or override roles. Keep component styles in `z-shell.components` and preserve Selector API v1 hooks so unlayered theme CSS can override the defaults.
- Information architecture assigns one owner per area: the clock opens Calendar and Notifications together, with Do Not Disturb in Notifications. Hardware quick controls live in Control Center, and multi-field settings and plugin `settings_page` entries live in the `820x600` `SettingsWindow`.
- Expressive shapes are reserved for the lock screen password dots, the `z-shell` brand mark, and avatar badges. The shared wavy progress track is reserved for media playback.

## Colors

The theme engine generates 31 semantic CSS custom properties (`--color-*`) across six variants (`tonal`, `vibrant`, `expressive`, `fidelity`, `neutral`, `mono`) and three modes (`dark`, `light`, `auto`). The YAML frontmatter lists the default dark `tonal` reference values.

- **Primary roles:** Reserve `primary` with `on-primary` for at most `10%` of focal indicators (active workspace capsule, today cell, slider fill, progress rings, and one Filled CTA per view). Use `primary-container` with `on-primary-container` for large active desktop controls such as quick tiles, active sidebar items, and connected device rows.
- **Secondary and error roles:** Use `secondary-container` with `on-secondary-container` for neutral tonal actions such as **Today** and notification actions. Reserve `error`, `error-container`, and `on-error-container` for destructive actions and validation errors.
- **Neutral ladder:** Step tonal containers from `surface` (lowest plane and Settings sidebar) to `surface-container` (bar islands, popovers, dialogs), `surface-container-high` (grouped cards and inactive tiles), and `surface-container-highest` (icon wells, unfilled tracks, and compact controls). Pair text with `on-surface` and `on-surface-variant`, and hairlines with `outline` and `outline-variant`.
- **Light mode reference (`#1976D2`, `tonal`, `dark = false`):** `surface: #F9F9FF`, `surface-container: #EDEDF4`, `surface-container-high: #E7E8EE`, `surface-container-highest: #E1E2E9`, `on-surface: #191C20`, `on-surface-variant: #43474E`, `outline: #74777F`, `outline-variant: #C3C6CF`, `primary: #3C6090`, `on-primary: #FFFFFF`, `primary-container: #D4E3FF`, `on-primary-container: #224876`, `secondary-container: #D8E3F8`, `on-secondary-container: #3D4758`, `error: #BA1A1A`, `error-container: #FFDAD6`, `on-error-container: #93000A`.
- **Contrast requirements:** All generated palettes satisfy WCAG 2.2 SC 1.4.3 (at least `4.5:1` for text) and SC 1.4.11 (at least `3:1` for UI elements), verified in `crates/z-shell-theme/tests/hct_palette.rs`.

## Typography

Hero clocks use `--font-display` (Roboto Flex by default). Battery and OSD readouts preserve JetBrains Mono through `--font-display-numeric`. [Nothing OS](themes/nothing-os/theme.toml) pairs bundled Doto dot-matrix digits with Instrument Serif calendar dates. Use the [Selector API v1](docs/specs/theming.md#selector-api-v1) hooks, never private module classes or authentication controls.

### Bento and Faces

Classic layouts retain Material Expressive geometry. Bento uses four columns for Quick Settings and twelve for Desktop Widgets. A span of `n` cells measures `n × unit + (n − 1) × gap`; snap both edges and keep content inside the shape inset. Mix `circle`, `pill`, `rounded`, `squircle` and transparent `cutout` shapes independently of `auto`, `paper`, `ink`, `signal`, `glass` and `image` polarities. Signal red is an accent, not a system-wide error color.

The shell supplies measured boxes, appearance, data and narrow actions to clock, control, readout and media Faces. Unknown IDs fall back to Material in the requested slot. Use the same Faces with deterministic data for preset previews. Lock clocks are a separate trusted built-in set.

Use `var(--font-sans)` (`Roboto Flex`, fallback `sans-serif`) for UI copy and `var(--font-mono)` (`JetBrains Mono`, fallback `monospace`) with `tabular-nums` for live percentages, timers, paths, IDs, and shortcut hints.

| Role | Font, weight, size, line height, tracking | Usage |
| :--- | :--- | :--- |
| Display | `Roboto Flex` 400, `44px` / `52px`, `-0.02em` | Calendar clock (`64px` to `112px` on Lock Screen) |
| Headline | `Roboto Flex` 600, `22px` / `28px`, `-0.015em` | Sub-panel headers and Settings pane titles (`18px` to `22px`) |
| Title | `Roboto Flex` 600, `15px` to `16px` / `20px` to `22px` | User name, month title, card section titles |
| Body | `Roboto Flex` 500, `13px` to `14px` / `18px` to `20px` | Device rows, quick tile labels, notification bodies, sidebar links |
| Label | `Roboto Flex` 400 to 600, `11px` to `12px` / `14px` to `16px` | Subtitles, bar islands, buttons, uppercase section headers (`+0.04em`) |
| Mono | `JetBrains Mono` 500, `10px` to `12px` / `14px` to `16px` | Readouts, file paths, config keys, shortcut hints |

## Layout and surface tiers

Desktop spacing follows the `[bar].gaps = 14` (`14px`) tiling margin. Popovers must fit without vertical scrolling on a `1440x900` monitor.

| Tier | Dimensions | Behavior | Components |
| :--- | :--- | :--- | :--- |
| Bar strut (docked, default) | Top `100% x 38px`, vertical `44px x 100%` | Flush `wlr-layer-shell` exclusive strut, `1px` inner hairline | `StatusBar` docked top and vertical |
| Bar strut (floating) | Top `100% x 46px` (`32px` islands + `14px` margin), vertical `54px x 100%` (`40px` islands + `14px` margin) | Exclusive `wlr-layer-shell` strut | `StatusBar` floating top and vertical |
| Compact popover | `50px` to `360px` wide | Fit-content, no scroll | Tray overflow (`50px` to `170px`, 1 to 4 columns), `PowerDialog`, `PolkitDialog` (`360px`) |
| Standard popover | `396px` wide (`NotificationToasts`: `360px` card in `416px` shadow-bleed layer) | Max height `760px`, no scroll at `1440x900` (`NotificationToasts` expands up to `availableHeight`) | `QuickSettingsPanel`, `QuickSettingsSubpages`, `BatteryPanel`, `SystemMonitorPanel`, `NotificationToasts` (max 3 app groups), `CalendarPanel`, `NotificationsPanel`, `MediaPanel`, plugin panels |
| Centered modal | `652px` to `760px` wide | Centered over dimmed scrim | `ClipboardOverlay` (`760px x 520px` split pane), `LauncherOverlay` (`652x452px` command palette), `OverviewOverlay` (`684px`) |
| Toplevel windows | `820px x 600px` | `216px` sidebar + `604px` content pane | `SettingsWindow`, `SystemMonitorWindow` |
| Fullscreen lock | `100% x 100%` | Exclusive `ext-session-lock-v1` | `SessionLockOverlay` |

Anchoring and bar layout rules:

- **Top bar popovers:** Anchor `12px` below a floating bar (`y = 58px`) or `10px` below a docked bar (`y = 48px`), aligned to the trigger island.
- **Clock popover:** Open and dismiss Calendar and Notifications together. Center the pair below the clock, Calendar on the left; on a vertical bar keep Calendar nearest the bar. Use two separately rounded `396px × 400px` panels with a transparent `12px` gap. Stack Calendar above Notifications when the pair does not fit. Keep the notification header and Do Not Disturb fixed while the list scrolls; preserve both panels when empty. Show incoming notifications in the open panel instead of covering it with toasts on that display, including transient alerts only while live.
- **Vertical left bar popovers:** Bottom-align popovers opened from the bottom-left status cluster (`left = 66px` floating or `54px` docked, `bottom = 14px`) to reduce pointer travel.
- **Top bar fit:** Keep the center zone centered when possible. Per display, truncate window and media titles, then shorten readouts, fold excess tray icons into the tray grid, and shorten the date before shifting the center toward unused space. At the smallest sizes, keep Overview and Quick Settings reachable and put displaced modules in **More bar items**. Restore detail with a little spare space to avoid jitter. Never write automatic changes to the saved layout or tray rules.
- **Active window:** Show the active app icon and title only on displays that contain the active window. Hide the module when no active window is associated with that display.
- **System monitor:** Use the same split gauge on every edge (CPU on the left in `primary`, memory on the right in `tertiary`). The top bar adds matching tabular percentages when space permits, dropping memory text first. Show history in the System Monitor popover.
- **Status pill direct routing:** Network opens the unified Network subpage, Bluetooth opens Bluetooth, Audio and the mic indicator open Sound, Battery opens Battery and Power, Keep awake opens **Settings > Idle and sleep**, IME toggles on click and opens its menu on right-click, and the tune icon opens Quick Settings.
- **Bar modes:** Docked bars use `6px` module gaps and one divider before the status pill. Active workspace renders a solid `primary` capsule (`24x24px` docked square or `28x28px` floating circle) showing 1-based numbers when `workspace_numbers = true`, custom names when present, or a centered surface-colored dot otherwise. The clock hides seconds by default.
- **Top bar workspaces:** The default list and both side bars keep individual buttons. Rail pairs the active capsule with up to five ticks, then a proportional slider for longer lists. Stack reveals neighbors behind the active card. Both compact styles use one Overview button and keep the same label rules. The rail, exposed card edges, and label motion share one direction: vertical by default (next below), or horizontal (next to the right).
- **Floating dock (`DockSurface`):** Auto-hiding `60px` capsule (`border-radius: 22px`, `10px` inset, `exclusiveZone = 0`) holding the launcher button, pinned apps, a `1px x 30px` divider, and running-only apps.
- **Clipboard history (`ClipboardOverlay`):** Raycast-style split pane with a `54px` search bar and type dropdown, grouped history on the left, and a live detail preview and Information table on the right. The `40px` action footer exposes the Action Panel (`Ctrl+K`). The Level 3 modal stays `100%` opaque over the dimmed scrim.

## Elevation, backdrop blur, and Wayland chrome

Always use semantic shadow tokens `var(--shadow-level-1)`, `var(--shadow-level-2)`, and `var(--shadow-level-3)` from `apps/shell/src/theme.ts`.

### Material ladder and opt-in backdrop blur

`[theme].backdrop_blur` defaults to `false` because standard `ext_background_effect_v1` integer masks produce aliased rounded corners. When `[theme].backdrop_blur = false` or the compositor advertises no blur protocol, every panel renders `100%` opaque `surface-container` with a `1px solid outline-variant` hairline and `blurRegion="none"`.

When `[theme].backdrop_blur = true` and the compositor advertises `ext_background_effect_v1` or `niri_blur_shape_v1`, opacity grades by density and every translucent container binds an explicit `blurRegion`:

1. **Level 0 (Recessed):** `surface`, no shadow (`SettingsWindow` sidebar, desktop canvas).
2. **Level 1A (Floating Dock):** Dark `surface-container` at `42%` or Light `surface` at `40%`, `blur(26px) saturate(165%)`, `1px` rim, elevated shadow.
3. **Level 1B (Floating Bar Islands):** Dark `surface-container` at `52%` to `60%` or Light `surface-container-low` at `54%` to `62%`, `blur(22px) saturate(150% to 165%)`, `1px` rim. Active islands step to `primary-container` at `58%` to `66%` with a `primary` border.
4. **Level 2 (Transient Popovers and Launcher):** Dark `surface-container` or Light `surface-container-low` at `78%`, `blur(22px to 24px) saturate(135% to 140%)`, `1px` rim, `var(--shadow-level-2)` (`var(--shadow-level-3)` on `LauncherOverlay`, with `blurRegion` bound strictly to `launcher-card` and cut off on exit).
5. **Level 1C and Level 3 (Docked Bars, Settings Window, Scrim Dialogs):** Always `100%` opaque `surface-container` with `1px` `outline-variant` hairline. `ClipboardOverlay`, `OverviewOverlay`, auth/power dialogs, and idle warning pills on `z-shell-backdrop` remain solid over a dimmed scrim.

### Wayland surface chrome and layer namespaces

- **`WindowSurface` (`xdg_toplevel`):** Render opaque edge-to-edge with no client-side outer `borderRadius`, outer `border`, or root `boxShadow`. The compositor owns window corners, borders, and drop shadows (`prefer-no-csd`).
- **`PopupSurface`:** Use transparent rounded panels (`22px` for popovers, `16px` for menus) with `geometryInsets={POPOVER_SHADOW_INSETS}` (`{ top: 20, right: 28, bottom: 38, left: 28 }`), matching outer bleed padding, `var(--shadow-level-2)`, and `inputRegion` and `blurRegion` bound strictly to the inner card node. Never use `maxHeight: "100vh"` inside `height="auto"` popovers. Use pixel limits from `PANEL_MAX_HEIGHTS`.
- **`LayerSurface` with shadows:** Expand transparent buffers (`StatusBar`, `DockSurface`, `OsdOverlay`, `NotificationToasts`) with explicit `shadowBleed` padding so shadows fade to `alpha <= 8` at buffer edges while keeping `exclusiveZone`, popup anchors, and `inputRegion` on the visual bounds.
- **Role namespaces (`ShellLayerSurface`):** Mount every core layer through `ShellLayerSurface` with one of these namespaces: `z-shell-wallpaper`, `z-shell-widgets`, `z-shell-bar`, `z-shell-dock`, `z-shell-notifications`, `z-shell-overlay`, `z-shell-backdrop`, `z-shell-osd`, `z-shell-kimpanel`.

## Shapes and icons

### Concentric shape scale and corner shape

Allowed desktop radii are `6px` (`xs`), `8px` (`sm`), `10px` (`md`), `12px` (concentric dock icons), `14px` (`tile`), `16px` (`card`), `22px` (`panel`), and `999px` (`pill`).

- **Concentric formula:** Nested rounded boxes satisfy `R_inner = max(0, R_outer - p)` within `2px`.
- **Bar capsule caps:** When a circular badge or icon well of height `h` sits at the curved end of a `32px` (`R = 16px`) floating island, set that end's horizontal padding to `(32 - h) / 2`.
- **Floating dock:** Outer `R = 22px` with `10px` padding wraps `12px` app tiles concentrically.
- **Superellipse containers:** Rectangular containers (`6px` to `22px`) set `--zgui-corner-shape: superellipse(2.83)` (matching W3C CSS `corner-shape: superellipse(1.5)`).
- **Circular pills:** Full pills and circles (`border-radius: 999px`, including floating bar capsules, switches, circular icon wells, and status dots) set `--zgui-corner-shape: none` to stay strictly circular.

### Iconography

1. **System UI icons:** Generated from Tabler Icons `v3.53` (`24x24` grid, `2px` round stroke scaled by `size / 24`, plus composite `wifiLock`) into `packages/sdk/src/tabler-icons.generated.ts` via `bun run icons:sync`. Plugins can import `TABLER_ICON_PATHS` from `@z-shell/sdk`.
2. **Expressive shapes:** Analytically symmetric SVGs in `apps/shell/src/shapes.ts`, restricted to the `D8` brand emblem, avatar fallbacks, and Lock Screen password shapes (`Cookie4`, `Clover4`, `Sunny`, `Circle`, `Cookie6`, `Flower5`).
3. **Third-party app icons:** Resolved at runtime from the XDG Icon Theme (`.desktop` `Icon=`).

## Component primitives

Shared desktop controls live in `packages/sdk/src/zgui-primitives.tsx` and `packages/sdk/src/zgui-primitives.module.css` (exported as `@z-shell/sdk/primitives`): `M3Button`, `M3IconButton`, `M3Switch`, `M3Slider`, `M3SliderRow`, `M3SegmentedControl`, `M3FilterChip`, `M3LinearProgress`, `M3DialogShell`, `M3Collapsible`, `M3InteractiveCard`, and `M3CardAction`. Menus use `@hewel/zgui/primitives` (`MenuRootPrimitive`, `MenuListPrimitive`, `MenuItemPrimitive`).

### Interaction states and focus

State-layer opacities follow `material-web` `v0.192` (`_md-sys-state.scss`):

| State | Opacity | Color source | Transition |
| :--- | ---: | :--- | :--- |
| Hover | `0.08` | Control foreground | `fast.effects` (`100ms`) |
| Focus | `0.12` | Control foreground + focus ring | `fast.effects` (`100ms`) |
| Pressed | `0.12` | Control foreground | `fast.effects` (`100ms`) |
| Dragged | `0.16` | Control foreground | `fast.effects` |
| Disabled ink | `0.38` | `on-surface` | Static |
| Disabled container or outline | `0.12` | `on-surface` | Static |

- Set `cursor: pointer` on every enabled interactive element (`cursor: default` when `:disabled`).
- Apply press scale (`0.95` to `0.96` on buttons and chips, `0.975` on wide tiles) only to inner visual children so hit targets do not move.
- Use `outline: 2px solid var(--color-primary); outline-offset: 2px` on `:focus-visible`. Delegate focus on composite inputs (search bars, password pills) to `:focus-within` on the outer shell. Never animate `outline-width`.
- Use `<M3InteractiveCard>` with `<M3CardAction>` for cards that contain secondary action controls so hovering a secondary button does not double-highlight the card body.

### Desktop control specifications

- **Buttons (`M3Button`):** `34px` standard height with `10px` radius, `28px` compact height with `8px` radius, `16px` leading icon, no press corner morph. Variants: `filled` (`primary` / `on-primary`), `accent-tonal` (`primary-container` / `on-primary-container`), `neutral-tonal` (`secondary-container` / `on-secondary-container`), `outlined`, `text`, and `destructive` (`error-container` / `on-error-container`).
- **Icon buttons (`M3IconButton`):** `32x32px` standard (`28x28px` compact, minimum `24x24px` per WCAG 2.2 SC 2.5.8), `10px` radius, `16px` to `18px` icons.
- **Quick control tiles:** `50px` height, `14px` radius, two-column grid. Active uses `primary-container`, and inactive uses `surface-container-high`. Split tiles separate the toggle half from the chevron with a `1px x 22px` hairline.
- **Switch (`M3Switch`):** `44x24px` pill track (`surface-container-highest` with `1.5px outline` when off, `primary` when on), `14px` off thumb and `18px` on thumb with `11px` check icon, stretching to `20x18px` while pressed.
- **Slider (`M3Slider`, `M3SliderRow`):** M3 vertical-handle slider in a `24px` hit lane. Active track is `10px` (`8px` compact) `primary`, separated by `4px` transparent gaps from a `4x20px` handle (narrowing to `2.5x22px` on drag). Inactive track has a `4x4px` `primary` stop dot inset `3px` from the trailing edge. Do not render a floating value bubble when the row shows a tabular readout.
- **Progress indicators:** Linear progress uses `4px` to `6px` height, `4px` gap, and `4px` stop dot. `WavyProgressTrack` shares the media popover scrubber and the Now Playing read-only indicator. Its measured width preserves the `36px` wavelength, `3px` amplitude, and `9px/s` phase travel while playing; it flattens via `default.spatial` when paused or in reduced motion and omits the thumb when progress is unknown.
- **Segmented control (`M3SegmentedControl`):** `34px` recessed `10px`-radius track (`3px` padding) with an `8px`-radius `primary-container` indicator sliding via `fast.spatial`.
- **Filter chips (`M3FilterChip`):** `28px` height, `8px` radius. Unselected uses `1px solid outline`, and selected uses `primary-container` with no border and a `14px` check icon.
- **Lists, menus, and nav rail:** Standard rows are `44px` to `48px`. Connected device rows are `52px` minimum (`16px` radius) and offer **Disconnect** rather than destructive **Remove**. Menus use `34px` rows (`8px` radius). Settings navigation is `216px` wide on `surface` with a sliding `primary-container` active pill.
- **Text fields and dialogs (`M3DialogShell`):** Outlined fields are `36px` to `40px` (`10px` radius, `2px solid primary` on `:focus-within`, `2px solid error` on error). Search bars are `46px` tall (`14px` radius). Compact dialogs are `360px` wide (`22px` radius) with right-aligned `34px` buttons.

### Intentional deviations from `material-web` v0.192

| Control | `material-web` v0.192 | `z-shell` desktop rule | Reason |
| :--- | :--- | :--- | :--- |
| Slider | `20px` round thumb, `4px` track | M3 vertical `4px` handle, `4px` gaps, `10px` track, stop dot | Matches current M3 slider specs without floating drag bubbles over labeled rows. |
| Buttons and search | `999px` pills and press shape morph | `10px` buttons, `14px` search bar, no shape morph | Prevents fast-click corner flicker and keeps nested radii concentric. |
| Segmented control | Bordered segmented buttons | Recessed tonal track with sliding `primary-container` pill | Eliminates neighbor layout shift and awkward corner joins. |
| Filled tonal button | Single `secondary-container` role | Split into `primary-container` active and `secondary-container` neutral | Keeps large active desktop controls calm instead of solid `primary`. |
| Focus ring | `3px solid secondary` | `2px solid primary`, `2px` offset | Higher legibility on dense dark surfaces while meeting WCAG 2.2 SC 2.4.13. |
| Dialog container | `surface-container-high` | `surface-container` with `1px outline-variant` | Matches popovers so inner `surface-container-high` cards keep a +1 tonal step. |
| Control sizing | Mobile touch targets (`40px` to `72px`) | Desktop targets (`28px` to `52px`, all at least `24x24px`) | Fits popovers without scrolling on `1440x900` while meeting WCAG 2.2 SC 2.5.8. |

## Motion system

Motion tokens and the shared frame scheduler live in `packages/sdk/src/motion.ts` and `packages/sdk/src/zgui-motion.ts`.

Use the same bounded spatial spring for a reveal, its resizing container, and its scrollport. Keep the scheme’s stiffness and use at least critical damping so collapse never clips the remaining content through overshoot.

- **Spatial compared to effects springs:** `*.spatial` springs animate position, scale, size, and rotation. `*.effects` springs animate opacity and color and are always critically damped (`dampingRatio = 1.0`) so opacity and color never overshoot.
- **Motion schemes (`[theme].motion_scheme`):** `standard` (default, crisp `0.9` spatial damping), `expressive` (lower spatial damping `0.6` to `0.8`), and `reduced` (WCAG 2.2 SC 2.3.3: zero spatial displacement, opacity fades of at most `120ms`, flat static media wave). Host reduced-motion (`isHostReducedMotion()`) overrides the configured scheme to `reduced`. Even under `standard`, Lock Screen password shape entry and auth failure shake use `expressive.fastSpatial`.
- **Zero idle CPU:** Every animation loop unregisters when settled (`activeMotionTickerCount() === 0`). The bar media waveform runs on a throttled `42ms` timer only while audible and stops when paused, muted, or in `reduced` mode.
- **Non-blocking input:** Only the current view owns controls, keyboard focus and accessibility. Outgoing pixels cannot receive input. Hit regions, blur, clipping and shadow follow the visible card, not its final bounds.

### Container transitions

- **Keep the box; replace its contents.** Apply native `layout` to the visible surface, card or control whose position and size change. Use `layout="size"` on anchored shells and `layout="position"` for displaced siblings. Text wraps at destination width; never stretch text or icons to fill a morph. Interruptions resume at the current presentation.
- **Distinguish navigation from reflow.** Keep a stable `Transition` keyed by page identity. Peer pages fade through; drill-down travels left `24px` and Back travels right. An inline `M3Collapsible` clips to measured content and fades. Expanding one item moves its neighbors without replaying their entrances.
- **Preserve identity.** Keep persistent rows keyed by stable domain ID. For a visual that changes parents, match a single live `layoutId` inside a `LayoutGroup` on one native surface. Never pair unrelated cards or match across outputs. Native popups with the same parent and anchor can keep the existing frame and seat grab. A change of parent, output, anchor or placement family requires a separate popup.
- **Respect direct control.** Drag, resize, scroll, filtering, media progress and telemetry follow input or data immediately. Animate the resulting discrete placement or selection, not the stream of samples. `M3Motion` supplies standard or expressive spring physics; reduced motion commits native geometry and content immediately, including when enabled mid-flight.

### Spring tokens (`m = 1.0`)

| Role | Standard `(k, zeta)` | Expressive `(k, zeta)` | Usage |
| :--- | :--- | :--- | :--- |
| `fastSpatial` | `(1400, 0.9)` | `(800, 0.6)` | Switches, workspace pill, sliding nav indicators, chevrons, OSD, inline clip expansion |
| `defaultSpatial` | `(700, 0.9)` | `(380, 0.8)` | Popovers, Shared Axis X sub-panels, modals, dock slide, toast stack reflow |
| `slowSpatial` | `(300, 0.9)` | `(200, 0.8)` | Workspace overview zoom, Lock Screen entrance |
| `fastEffects` | `(3800, 1.0)` | `(3800, 1.0)` | State layers, focus ring fade, toggle fills, asymmetric exit opacity |
| `defaultEffects` | `(1600, 1.0)` | `(1600, 1.0)` | Scrim opacity, Settings tab fade-through, active row tint |
| `slowEffects` | `(800, 1.0)` | `(800, 1.0)` | Lock Screen unlock fade, wallpaper crossfade, theme commit |

### CSS easing and duration tokens

- **Easings (`M3_EASINGS`):** `emphasizedDecelerate` `cubic-bezier(0.05, 0.7, 0.1, 1.0)`, `emphasizedAccelerate` `cubic-bezier(0.3, 0.0, 0.8, 0.15)`, `standard` `cubic-bezier(0.2, 0.0, 0.0, 1.0)`, `standardDecelerate` `cubic-bezier(0.0, 0.0, 0.0, 1.0)`, `standardAccelerate` `cubic-bezier(0.3, 0.0, 1.0, 1.0)`, and `linear`.
- **Durations (`M3_DURATIONS`):** `short1`..`short4` (`50ms`, `100ms`, `150ms`, `200ms`), `medium1`..`medium4` (`250ms`, `300ms`, `350ms`, `400ms`), and `long1`..`long4` (`450ms`, `500ms`, `550ms`, `600ms`).

### Surface choreography

- **Bar popovers:** Enter with scale from `0.94` to `1.0` and an `8px` directional slide (`defaultSpatial`), opacity (`fastEffects`), and a `20ms` to `30ms` inner content settle. Programmatic dismisses (`Esc`, trigger toggle, adjacent handoff) run an asymmetric exit (scale from `1.0` to `0.96`, `4px` reverse slide, `fastEffects`). Reserve `dismissInstant()` strictly for compositor-forced `<PopupSurface onDismiss>` callbacks and session lock suppression.
- **Control Center sub-panels:** Shared Axis X on drill-down and Back, fade-through between sibling pages. Media’s Sound action keeps the Media anchor and opens Sound directly.
- **Settings and System Monitor:** Fade through the content pane on tab changes, keeping the navigation rail and its sliding `fastSpatial` indicator mounted.
- **Centered modals and dialogs:** Scrim uses `defaultEffects`. Cards enter with scale from `0.95` to `1.0` and vertical translation from `10px` to `0`. Auth failures in `PolkitDialog` and `SessionLockOverlay` run a horizontal `expressive.fastSpatial` shake.
- **OSD and notifications:** The OSD rests `80px` above the screen bottom with room for its `12px` entry slide and full Level 2 shadow. Repeating volume or brightness keys reset the `1500ms` timer and retarget the bar without replaying entrance. Live notification toasts cap at 3 distinct app groups (`app_key`), slide `4px` from their anchored side (scale and fade only when centered), and expand grouped cards in place with `M3Collapsible`.

## Mechanical enforcement

Design contracts are checked automatically rather than by hand:

- **Static AST and CSS linting (`bun run lint`):** `tools/oxlint-design-plugin.mjs` (35 `zshell/*` rules) and `@hewel/zgui/oxlint` configured in `.oxlintrc.json`.
- **Token, icon, and geometry checks (`bun test apps/shell/tests/design-lint.test.ts`):** Verifies generated Tabler icons, bundled font files, analytical symmetry of `shapes.ts`, wave continuity math, and custom `oxlint` rule diagnostics.
- **Color contrast (`cargo test -p z-shell-theme`):** Verifies WCAG 2.2 text and non-text contrast across seeds, variants, and modes.
- **Headless preview geometry and visual parity (`bun test apps/shell/tests/design-preview.test.ts` and `bun run design:compare`):** Verifies hit targets, zero-scroll heights, shadow bleed, popup corner transparency, opaque toplevel edges, hover isolation, and Light mode rendering.
