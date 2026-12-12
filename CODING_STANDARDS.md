# Coding standards

Apply these rules during code review. Mechanical checks live in `tools/oxlint-design-plugin.mjs`, `.oxlintrc.json`, `tsconfig*.json`, and `cargo clippy`. Do not repeat mechanical checks here.

## UI semantics and chrome

- **Match every icon to its wired action.** Do not display a glyph whose meaning differs from the `onClick` handler, such as showing `shuffle` or `repeat` on seek buttons.
- **Delete retired UI paths in the same change.** When a flow moves to another window or pane, remove the superseded component and its constants immediately.
- **Keep `xdg_toplevel` windows free of client-side outer chrome.** `WindowSurface` fills its frame opaquely and leaves outer corners, borders, and shadows to the Wayland compositor.
- **Share popover geometry and chrome helpers.** Reuse `resolvePopoverGeometry`, `POPOVER_SHADOW_INSETS`, and shared stylesheet classes across shell panels and plugin panels instead of copying placement tables.

## Material and motion judgement

Verify animated controls and frosted glass against [UI design specification](DESIGN.md):

- **Preserve the four-tier material ladder when backdrop blur is enabled.** Keep Dock (`40%` to `42%`) more translucent than floating bar islands (`52%` to `62%`), floating bar islands more translucent than transient popovers (`78%`), and docked bars, `SettingsWindow`, and unmasked scrim dialogs `100%` solid. Pair every translucent panel with an explicit `blurRegion`.
- **Animate the visible box, not every wrapper.** Use native `layout` for changing geometry and `M3Collapsible` for inline expansion. Opt in displaced siblings. Do not drive the same geometry with CSS, estimated heights, manual measurement or a second spring. Keep direct manipulation and live samples immediate.
- **Keep one live page per slot.** Use a stable `Transition` keyed by page identity, not by changing data. Only paint may outlive an outgoing page. Scope shared `layoutId` values to one `LayoutGroup` and one surface. Keep presence for actual surface entry and dismissal, separate from navigation.
- **Slide mutually exclusive selection indicators and compress inner children on press.** Workspace pills, `M3SegmentedControl`, `SettingsWindow` navigation, and launcher or clipboard highlights slide continuously with `fast.spatial`. Apply press scale and toggle icon pop strictly to inner visual children so hit targets do not move.

## Tests and fixtures

- **Test observable behavior, not implementation details.** Drive code through its public boundary, derive expected values from requirements, and delete tests that mirror literals, re-test compiler or linter guarantees, or break on harmless refactors.
- **Derive preview timestamps from `createVirtualTimeline`.** Do not hardcode cumulative `atMs` numbers that break when an earlier clock step changes.
- **Keep tests portable across hosts.** Run commands directly when optional wrappers such as `nix-shell` are absent.
- **Display only real daemon or plugin data in UI chrome.** Do not hardcode compositor names, fake uptimes, or stubbed hardware states.
