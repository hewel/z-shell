# Agent instructions

Use these documents as the source of truth when you read, edit, or review `z-shell`.

## Specifications and conventions

- [Architecture and bus specification](docs/specs/architecture.md): daemon boundaries, dual-socket trust model, NDJSON wire protocol, 30 core topics, and TypeScript toolchain.
- [Config and state specification](docs/specs/config-and-state.md): `settings.toml`, `state.toml`, encrypted histories, and boot-scoped Keep awake leases.
- [Desktop and session specification](docs/specs/desktop-and-session.md): Wayland, hardware, desktop domains, theme, wallpaper, session lock, idle, PAM, and Polkit.
- [User themes](docs/specs/theming.md): discovery, manifests, palette resolution, CSS layers, Selector API, and hot reload.
- [Plugin specification](docs/specs/plugins.md): `plugin.toml`, SHA-256 content digest, `registry.json` v2, catalogs, build-time composition, KDL service, and first-party plugins.
- [UI design specification](DESIGN.md): color tokens, layout, elevation, shapes, components, motion, and Wayland chrome.
- [Development guide](docs/guides/development.md): `zgui-host` setup, headless previews, visual comparison, and embedded runtime constraints.
- [Coding standards](CODING_STANDARDS.md): judgement-call review rules. Mechanical checks run under `bun run lint`, `bun run typecheck`, and `cargo clippy`.
- [Glossary](GLOSSARY.md): canonical domain terms. Use these exact names in code, tests, and issues.

## Issue tracker and triage labels

Track issues in `hewel/z-shell` with the `gh` CLI. Check the target repo with `gh repo view --json nameWithOwner` before creating an issue.

Use these five triage labels:

- `needs-triage`: maintainer needs to evaluate the issue.
- `needs-info`: waiting on reporter details.
- `ready-for-agent`: specified and ready for autonomous implementation.
- `ready-for-human`: requires human implementation.
- `wontfix`: closed without action.

## Effect TypeScript rules

Non-UI service orchestration layers use Effect v4 (`packages/sdk`, `packages/plugin-api`, `apps/shell/src/store.ts`, `apps/shell/src/plugins/services.ts`, and `plugins/*/src/`).

1. Read `node_modules/effect/AGENTS.md` completely before writing Effect code, and follow the links inside it when required.
2. Search `node_modules/effect/src` directly when an Effect API is not covered by the guide.
3. Run `bun run lint` and `bun run typecheck` to invoke `@effect/tsgo` over `oxlint` and `tsrs`.

## Verification commands

- Run `cargo build --bins` after editing any crate under `crates/` before running targeted `bun test` commands that spawn `z-shelld` or `z-shell`.
- Run `bun run test:ui` while iterating on `apps/shell/` or `plugins/*/src/`.
- Run `bun run check` before handing off changes.
