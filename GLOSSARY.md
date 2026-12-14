# Glossary

Canonical terms for the `z-shell` codebase, specifications, and tests. Use these exact names instead of the avoided synonyms.

## Runtime and bus

**Shell daemon**
The single long-lived Rust process (`z-shelld`) that owns desktop integrations, topics, persistence, and the Unix socket bus.
Avoid: backend server, helper, service host.

**Daemon instance**
One boot incarnation of the shell daemon, identified by an opaque `daemon_instance_id` that changes on every restart.
Avoid: generation (reserved for `zgui-js` UI sessions).

**Public bus channel**
The same-UID `0600` Unix socket (`bus-<display>.sock`) used by `z-shell`, observers, and non-privileged clients.
Avoid: host socket, control pipe.

**Host control channel**
The same-UID `0600` Unix socket (`host-<display>.sock`) reserved for the trusted `zgui-js` native host to send lock acknowledgements, unlock approvals, Polkit replies, Wi-Fi secrets, KDL operations, and privileged writes.
Avoid: admin socket, public bus.

**Media transfer channel**
The same-UID `0600` length-framed Unix socket (`media-<display>.sock`) authenticated by an ephemeral `media_ticket` from `host.session-register`, delivering `0x00` control frames and `0x01` raw binary image frames directly to `zgui-host` without blocking the host control channel.
Avoid: image socket, blob bus.

**Bus**
The bidirectional NDJSON JSON-RPC 2.0 protocol over the public bus channel and the host control channel.
Avoid: IPC pipe, message queue.

**Topic**
A named state stream on the bus that delivers a subscription snapshot followed by strictly ordered monotonic revision updates.
Avoid: channel, store, feed.

**Topic instance**
One lifecycle incarnation of a topic (`topic_instance_id`). Unregistering and re-registering a plugin topic allocates a new topic instance so subscribers never confuse recycled revisions.
Avoid: generation, version.

**Source baseline**
The first settled state emitted when an external data source (such as D-Bus, PulseAudio, or Wayland) connects or re-syncs. UI consumers suppress transient notifications such as OSDs on a source baseline.
Avoid: subscription snapshot, startup event.

**Subscription snapshot**
The current committed topic state returned when a client subscribes to an active topic, ordered ahead of any subsequent updates on that connection.
Avoid: source baseline, initial event.

**Control command**
A named action invoked via `z-shell msg` or bus clients, routed either to a daemon handler or to a plugin handler under `plugin.`.
Avoid: IPC line, subcommand, trigger.

**Daemon media token**
A short-lived reference (`MediaRef`) emitted by the shell daemon pointing either to a restricted runtime cache file or to a revocable out-of-band binary blob handle.
Avoid: image URL, data URI, image handle.

**Host image handle**
A session-scoped opaque `zgui-blob://<id>` reference owned by `zgui-host` after fetching and validating bytes from a daemon media token outside the JS heap.
Avoid: media token, blob URL.

**Shell bundle**
The compiled `zgui-js` application directory (`manifest.json` and built UI modules in `apps/shell/dist`) loaded by `zgui-host`.
Avoid: frontend dist, app build, client package.

**Session launcher**
The installed launcher script (`z-shell-session`) that prepares per-display runtime paths, starts `z-shelld` when running standalone, runs `zgui-host`, or forwards UI control commands.
Avoid: dev script, startup wrapper, UI daemon.

## Configuration and state

**User settings**
Human-editable declarative configuration in `$XDG_CONFIG_HOME/z-shell/settings.toml`, reloaded on explicit `settings.reload` or updated via `settings.patch`.
Avoid: preferences, config state.

**Durable state**
Shell-owned recoverable state in `$XDG_STATE_HOME/z-shell/state.toml` and encrypted history snapshots. Examples include pinned apps, wallpaper assignments, Do Not Disturb, Keep awake presets and boot-scoped timed leases, plugin registrations, and encrypted clipboard or notification histories.
Avoid: settings, config, live state.

**Live state**
Process-local ephemeral observations and connection-scoped leases kept in memory only. Examples include connected clients, external or indefinite inhibitors, live popup lifetimes, sleep hold, and pending unlock approvals.
Avoid: durable state, state file.

**Managed drop-in**
A dedicated external configuration fragment written by an enabled plugin and explicitly included by the target compositor or app, keeping shell-managed settings out of user-authored config files.
Avoid: dotfile override, in-place config patch.

## Plugins

**Plugin**
A package identified by `author/plugin` with a static `plugin.toml` manifest declaring `plugin_api`, entries, settings schemas, host capabilities, and bus permissions.
Avoid: extension, addon, module.

**Plugin entry**
One static contribution declared in `plugin.toml` (`author/plugin:entry`) of a fixed kind: `widget`, `shortcut`, `panel`, `service`, `launcher_provider`, `settings_page`, or `layer`.
Avoid: component, instance.

**Entry instance**
One mounted occurrence of a plugin entry, such as the same bar widget placed on two monitors with distinct per-instance settings.
Avoid: plugin entry, component.

**Plugin bundle**
An immutable, read-only, content-addressed directory of a plugin's verified files stored under `$XDG_STATE_HOME/z-shell/plugins/bundles/` and pinned by its `content_digest`.
Avoid: snapshot, working copy, source dir.

**Plugin registry**
The shared durable file (`$XDG_STATE_HOME/z-shell/plugins/registry.json`, schema v2) recording installed plugins, source identities, capability approvals, and the monotonic `desired_revision`.
Avoid: catalog, overlay, state file.

**Catalog source**
A declarative static plugin index (`https_json`, `git_json`, or `local_file`, optionally paired with a `local_seed_dir`) supplying release metadata and archive digests without running remote code.
Avoid: registry, marketplace server, repo.

**Plugin composer**
The build-time tool (`packages/composer`, `@z-shell/composer`) that validates enabled plugins from the plugin registry, checks SHA-256 content digests and approvals, seals the host capability union, and generates `apps/shell/src/plugins/composed.ts`.
Avoid: plugin loader, sandbox, dynamic evaluator.

## Desktop domains

**Sleep hold**
A lock-screen phase during which system sleep is pending and unlock approval consumption is blocked. Releasing sleep hold permits a fresh authentication and never unlocks by itself.
Avoid: suspend lock, auth block.

**Lock acknowledgement**
Confirmation sent over the host control channel strictly when the compositor emits `ext_session_lock_v1.locked` for the active lock object, allowing `z-shelld` to release a pending `logind` sleep delay inhibitor.
Avoid: lock ready, lock started.

**PAM helper**
The dedicated short-lived child binary (`z-shell-pam-helper`) that loads `libpam.so.0` and calls `pam_authenticate` outside `z-shelld`'s address space.
Avoid: auth thread.

**Clipboard payload**
The raw bytes of a Wayland clipboard selection paired with its advertised MIME type and encoding, preserved verbatim without lossy transcoding.
Avoid: clip, snippet.

**Archived notification**
A closed desktop notification retained for read-only review in notification history without live popup, action invocation, or replacement semantics, hidden from public observers while locked.
Avoid: history message, unread toast.

**Keep awake**
A manual sleep-only inhibition lease (`idle.caffeine`) paired with a saved duration preset that lets screen-off and lock rules run normally. Timed leases survive daemon restarts within one OS boot. Indefinite leases end when the daemon stops.
Avoid: caffeine mode, full idle inhibit.

**Input method**
The active text-input engine state (label, icon, properties, and switchable group entries) published on the low-frequency `desktop.ime` topic.
Avoid: keyboard indicator, kimpanel status.

**Input method panel**
The high-frequency live composition view (preedit text, caret offset, auxiliary text, candidate lookup table, and spot rectangle) published on `desktop.ime.panel`.
Avoid: candidate bar, kimpanel window, IME popup.

**Polkit agent**
The session authentication agent registered with `polkitd` that brokers authorization prompts over the host control channel using `polkit-agent-helper-1` without exposing cookies or credentials on the public bus channel.
Avoid: sudo dialog, auth daemon.

**[User theme](docs/specs/theming.md)**
A selectable set of shell styles and optional palette preferences, installed for one user or system-wide.
Avoid: plugin, wallpaper, color scheme.

**[Selector API](docs/specs/theming.md#selector-api-v1)**
The versioned set of stable classes and state attributes that User themes use to target shell surfaces and controls.
Avoid: internal class names, CSS Modules.

**Wallpaper**
The daemon-managed background catalog, global and per-output assignments, bounded runtime cache, and optional slideshow feeding `WallpaperLayer` and dynamic theme seed extraction.
Avoid: background daemon, desktop image.

**System tray**
The StatusNotifierItem application indicators watched by `z-shelld` and partitioned across pinned bar icons, an overflow grid, and hidden entries under `[bar.tray]`.
Avoid: notification area, status icons.
