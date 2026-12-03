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
- **Animate inline expansion with clip height and exit retention.** Expandable sections such as the power menu bar, Wi-Fi password row, and AI usage accordions must animate outer clip height (`overflow: hidden`) with `createPresence` exit retention and `0deg` to `180deg` chevron rotation rather than popping in or snapping shut on unmount.
- **Overlap drill-down navigation and separate shell from content settle.** Sub-panel drill-down retains the outgoing view briefly while interpolating container height. Popovers and modals delay inner content settle by `20ms` to `30ms` behind outer shell unfold.
- **Slide mutually exclusive selection indicators and compress inner children on press.** Workspace pills, `M3SegmentedControl`, `SettingsWindow` navigation, and launcher or clipboard highlights slide continuously with `fast.spatial`. Apply press scale and toggle icon pop strictly to inner visual children so hit targets do not move.

## Tests and fixtures

- **Test observable behavior, not implementation details.** Drive code through its public boundary, derive expected values from requirements, and delete tests that mirror literals, re-test compiler or linter guarantees, or break on harmless refactors.
- **Derive preview timestamps from `createVirtualTimeline`.** Do not hardcode cumulative `atMs` numbers that break when an earlier clock step changes.
- **Keep tests portable across hosts.** Run commands directly when optional wrappers such as `nix-shell` are absent.
- **Display only real daemon or plugin data in UI chrome.** Do not hardcode compositor names, fake uptimes, or stubbed hardware states.
