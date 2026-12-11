# Development guide

Practical steps for building `z-shell`, resolving `zgui-host`, running headless previews, and debugging UI changes.

## Install dependencies and inspect `zgui-host`

1. Install workspace packages from the repository root:

```bash
bun install --frozen-lockfile
```

On Linux x64, `@hewel/zgui-cli` ships a prebuilt `zgui-host` binary. You do not need a separate checkout of `zgui-js`.

2. Verify the host binary and ABI:

```bash
bunx zgui-js doctor --json
bun tools/resolve-zgui-host.ts
```

The default host source is `platform-package`.

To iterate against a local `../zgui-js` checkout without cutting a release:

```bash
bun run zgui:local      # link @hewel/zgui{,-services,-build} to ../zgui-js and build stale SDK dist
bun run zgui:status     # inspect active mode, manifest specs, and resolved zgui-host
bun run zgui:npm        # switch back to the pinned npm version (or pass a SemVer / dist-tag)
bun run zgui:canary     # upgrade all @hewel/zgui* packages to the latest npm canary prerelease
```

- When linked to a local `zgui-js` checkout, `tools/resolve-zgui-host.ts` picks the newer executable between `target/release/zgui-host` and `target/debug/zgui-host` (breaking ties toward `release`). Set `ZGUI_HOST_PROFILE=release|debug` (or pass `--profile release|debug`) to force one profile; `./install.sh` always passes `--profile release`.
- You can also override the host directly with `ZGUI_JS_HOST_EXECUTABLE` (highest priority) or `ZGUI_ROOT`. If no prebuilt host or override exists, `tools/resolve-zgui-host.ts` falls back to a sibling `../zgui-js` checkout.
- `.githooks/pre-commit` blocks staging `link:` / `file:` `@hewel/zgui*` entries so local link edits are not committed accidentally.

Upstream troubleshooting entry points in `zgui-js`:

- `vendor/zgui-style/src/sheets/ua.rs`: default focus styles.
- `vendor/zgui-paint/src/lower/`: paint lowering.
- `crates/zgui-host/src/main.rs`: CLI flags, `--pure-shell`, and `msg` routing.

## Iterate on the UI locally

1. Rebuild `apps/shell/dist` without running tests (takes about 4 seconds and triggers `--watch` reload):

```bash
bun run build:shell
```

2. Start a local Wayland session (cleans stale control sockets and runs `z-shelld` plus `zgui-host --watch`):

```bash
bun run dev:local
```

3. Send UI control commands to the running host:

```bash
zgui-host msg --app-id dev.zshell.shell ping
zgui-host msg --app-id dev.zshell.shell status
zgui-host msg --app-id dev.zshell.shell settings appearance
```

## Capture headless previews and compare against Paper

Use `docs/design/paper-manifest.json` and `scripts/compare-design-preview.ts` when changing UI layout, typography, colors, or elevation.

1. Run the headless preview suite and keep PNG outputs in a directory:

```bash
PREVIEW_OUT_DIR=/tmp/z-shell-preview bun test apps/shell/tests/design-preview.test.ts
```

Captures land under `$PREVIEW_OUT_DIR/<prefix>/out/captures/surfaces/<surface>/<id>.png`.

2. Generate the HTML gallery and PNG contact sheets (pass `--run-preview` to run step 1 automatically):

```bash
bun run design:compare --refs-dir /tmp/z-shell-paper-refs --preview-dir /tmp/z-shell-preview --out-dir /tmp/z-shell-compare
```

3. Inspect the generated outputs before finishing UI work:

- `/tmp/z-shell-compare/index.html` for interactive dark, light, and checker comparison.
- `/tmp/z-shell-compare/sheets/sheet-*.png` for paired Paper and preview renders.
- `/tmp/z-shell-compare/sheets/states.png` for edge and interactive states.
- `/tmp/z-shell-compare/sheets/hover-atlas.png` for rest and hover card crops with virtual pointer markers.

## Verification commands and runtime pitfalls

Run targeted checks while developing and run `bun run check` before finishing:

```bash
cargo build --bins
bun run test:ui
bun run test:ts
bun run test:rust
bun run check
```

Keep these runtime constraints in mind when editing code or tests:

- **Rebuild Rust binaries before targeted TypeScript tests:** Tests that spawn `target/debug/z-shell` or `target/debug/z-shelld` fail against stale binaries unless you run `cargo build --bins` after editing `crates/`.
- **Embedded host globals:** `tsconfig.quickjs.json` (the zero-Node/DOM/Bun-global TypeScript config for embedded runtime code) has no `performance` global (guard on `globalThis` and fall back to `Date.now()`). `Button` accepts no `role` prop. Read host reduced-motion through `isHostReducedMotion()` in `@z-shell/sdk/zgui`. Bun unit tests have no global `requestAnimationFrame`.
- **Solid 2 `<Show keyed>`:** Keyed `<Show>` render callbacks must accept a parameter (`_key => ...`) to remount on truthy-to-truthy key changes. Read non-key retained state inside `untrack(...)` so programmatic exit transitions do not remount child views.
- **Plugin UI bus subscriptions:** Plugin UIs should read shared motion state through `useGlobalMotionScheme()` from `@z-shell/sdk/zgui` instead of opening extra `settings` or `theme` subscriptions.
- **Tabler icon generation:** After changing the icon manifest in `tools/sync-tabler-icons.ts`, run `bun run icons:sync` to regenerate `apps/shell/src/tabler-icons.generated.ts`.
