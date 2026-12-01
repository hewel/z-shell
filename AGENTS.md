## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`hewel/z-shell`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root). See `docs/agents/domain.md`.

### UI runtime & `zgui-js`

When editing `apps/shell/`, `plugins/*/src/`, design lints, or running local Wayland/headless previews, see `docs/agents/ui-runtime.md` and `DESIGN.md`.

### Coding standards

Judgement-call review rules live in `CODING_STANDARDS.md` (mechanical rules are enforced by `bun run lint` and `bun run typecheck`).

## Learning more about Effect

This repository uses the Effect TypeScript library in non-UI service orchestration layers (see `docs/adr/0010-effect-service-layer-and-tsgo-toolchain.md`).

Before writing any Effect code, first read `node_modules/effect/AGENTS.md` **completely**, and follow the links in the file when required.

If you need to learn more about particular Effect APIs and concepts that the guide doesn't cover, search through the source code in `node_modules/effect/src`.
