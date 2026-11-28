# z-shell

The UI-independent daemon, bus protocol, and TSX plugin ecosystem powering the z-shell Wayland desktop shell.

## Language

### Runtime & Bus

**Shell daemon**:
The single long-lived process (`z-shelld`) that owns desktop service integrations, state topics, persistence, and the Unix domain socket bus.
_Avoid_: Backend server, helper, service host

**Daemon instance**:
One boot incarnation of the shell daemon, identified by an opaque `daemon_instance_id` that changes on every restart.
_Avoid_: Generation (reserved for `zgui-js` UI session incarnations)

**Public bus channel**:
The same-UID Unix domain socket (`bus-<display>.sock`) used by ordinary CLI invocations, observers, and non-privileged bus clients.
_Avoid_: Host socket, control pipe

**Host control channel**:
The dedicated same-UID Unix domain socket (`host-<display>.sock`) reserved exclusively for the trusted `zgui-js` native host to exchange lock acknowledgements, unlock approvals, and privileged lifecycle commands.
_Avoid_: Admin socket, public bus

**Bus**:
The bidirectional NDJSON Unix domain socket protocol spanning the public bus channel and host control channel.
_Avoid_: IPC pipe, message queue

**Topic**:
A named, versioned state stream published on the bus, delivering a subscription snapshot followed by strictly ordered monotonic revision updates.
_Avoid_: Channel, store, feed

**Topic instance**:
One lifecycle incarnation of a topic (`topic_instance_id`); unregistering and re-registering a plugin topic allocates a new topic instance so subscribers never confuse recycled revisions.
_Avoid_: Generation, version

**Source baseline**:
The first settled state emitted when an external desktop data source (such as D-Bus, PulseAudio, or Wayland) connects or re-syncs; consumers suppress user-visible transitions such as OSDs or hooks on it.
_Avoid_: Subscription snapshot, startup event

**Subscription snapshot**:
The current committed topic state returned synchronously when a client subscribes to an already-active topic; ordered atomically ahead of any subsequent updates on that connection.
_Avoid_: Source baseline, initial event

**Control command**:
A named action invokable from the CLI (`z-shell msg`), hooks, or bus clients, routed either to a daemon core handler or to a plugin-owned handler in the `plugin.` namespace.
_Avoid_: IPC line, subcommand, trigger

**Daemon media token**:
A short-lived, scope-limited reference (`MediaRef`) emitted by the shell daemon pointing either to a restricted runtime cache file or an out-of-band binary pull handle.
_Avoid_: Image URL, data URI, image handle

**Host image handle**:
A session-scoped opaque `zgui-blob://<id>` reference owned by the `zgui-js` native host after fetching and validating bytes from a daemon media token outside the QuickJS heap.
_Avoid_: Media token, blob URL

**Shell bundle**:
The compiled, self-contained `zgui-js` application artifact directory (`manifest.json` and prebuilt UI modules) mounted by `zgui-host` at runtime.
_Avoid_: Frontend dist, app build, client package

**Session launcher**:
The installed session entrypoint (`z-shell-session`) that prepares per-display runtime paths, ensures a running shell daemon when launching standalone, and execs `zgui-host` or forwards UI control commands.
_Avoid_: Dev script, startup wrapper, UI daemon

### Configuration & State

**User settings**:
Human-editable declarative configuration stored in `settings.toml` under `$XDG_CONFIG_HOME/z-shell/`, supporting live reload and UI overrides.
_Avoid_: Preferences, config state

**Durable state**:
Recoverable shell-owned state preserved across daemon restarts—such as pinned apps, wallpaper assignments, Do Not Disturb, Keep awake presets and boot-scoped timed leases, plugin registrations, and encrypted clipboard or notification histories.
_Avoid_: Settings, config, live state

**Live state**:
Process-local ephemeral observations and connection-scoped leases—such as connected clients, external or indefinite inhibitors, open notification lifetimes, sleep hold, and pending unlock approvals—that never survive a daemon restart.
_Avoid_: Durable state, state file

**Hook**:
A user-configured automation rule binding a committed shell event to a registered control command or allowlisted executable argv.
_Avoid_: Plugin lifecycle callback

**Managed drop-in**:
A dedicated external configuration fragment owned by an enabled plugin and explicitly included by a target compositor or application, keeping shell-linked configuration isolated from user-authored dotfiles.
_Avoid_: Dotfile override, in-place config patch

### Plugins

**Plugin**:
A distributable prebuilt ES2022 and optional Lightning CSS package identified by `author/plugin` with a static `plugin.toml` manifest declaring its `plugin_api` level, entries, config schema/defaults, and required capabilities.
_Avoid_: Extension, addon, module

**Plugin entry**:
One static contribution declared inside a plugin (`author/plugin:entry`) of a fixed kind: `widget`, `shortcut`, `panel`, `service`, `launcher_provider`, `settings_page`, or `layer`.
_Avoid_: Component, instance

**Entry instance**:
One concrete mounted occurrence of a plugin entry (for example, a bar widget placed on two different outputs with distinct per-instance display settings).
_Avoid_: Plugin entry, component

**Plugin bundle**:
An immutable, read-only, content-addressed directory of a plugin's verified prebuilt files stored under local state and pinned by its `content_digest`.
_Avoid_: Snapshot, working copy, source dir

**Plugin registry**:
The cross-display shared durable file (`registry.json`) recording installed plugins, source identities, capability approvals, and the monotonic `desired_revision`—distinct from per-display live runtime state.
_Avoid_: Catalog, overlay, state file

**Catalog source**:
A declarative static plugin index (remote, local file, or built-in official bundled seed) supplying release metadata, archive digests, and advisories without executing remote code.
_Avoid_: Registry, marketplace server, repo

**Display overlay**:
The per-display runtime manifest (`plugins-overlay-<display>.json`) generated by the shell daemon from the plugin registry and consumed by `zgui-host` to mount approved plugin bundles, entry instances, and merged capabilities.
_Avoid_: Global registry, plugin manifest, generation

**Safe base shell**:
The zero-third-party-plugin fallback UI session mounted by `zgui-host` when a candidate display overlay fails and no safe `last_good` overlay can be restored without resurrecting revoked plugins.
_Avoid_: Recovery mode, safe mode, dev shell

**Plugin composer**:
Legacy build-time bundler (being retired under proposed ADR-0007 in favor of runtime plugin loading and author-side prebuilding) that combined enabled plugins with the shell UI into one `zgui-js` package.
_Avoid_: Plugin loader, sandbox, dynamic evaluator

### Desktop Domains

**Sleep hold**:
A lock-screen phase during which system sleep is pending and authentication-driven unlocking is suppressed; releasing it permits a fresh authentication and never unlocks by itself.
_Avoid_: Suspend lock, auth block

**Lock acknowledgement**:
Confirmation sent over the host control channel exclusively when the compositor emits `ext_session_lock_v1.locked` for the active lock object, permitting the shell daemon to release a pending `logind` sleep delay inhibitor.
_Avoid_: Lock ready, lock started

**PAM helper**:
A short-lived dedicated child process executing `pam_authenticate` outside `z-shelld`'s address space so blocking or faulty PAM modules cannot corrupt or stall the daemon.
_Avoid_: Auth thread

**Clipboard payload**:
The original bytes of a Wayland clipboard selection paired with its advertised MIME type and encoding, preserved verbatim without lossy transcoding.
_Avoid_: Clip, snippet

**Archived notification**:
A closed desktop notification retained for read-only review in notification history without live popup, action invocation, or replacement semantics, hidden from public observers while the session is locked.
_Avoid_: History message, unread toast

**Keep awake**:
A manual sleep-only inhibition lease paired with a remembered duration preset, allowing screen-off and lock rules to proceed; timed leases survive daemon restarts within the same OS boot, whereas indefinite leases end when the daemon stops.
_Avoid_: Caffeine mode, full idle inhibit

**Input method**:
The active text-input engine state—selected layout or engine label, icon, properties, and switchable group entries—exposed on a low-frequency desktop topic for bar indicators and menus.
_Avoid_: Keyboard indicator, kimpanel status

**Input method panel**:
The high-frequency live composition view—preedit text, caret offset, auxiliary text, candidate lookup table, and compositor spot rectangle—published separately from input method status for candidate popups.
_Avoid_: Candidate bar, kimpanel window, IME popup

**Polkit agent**:
The session authentication agent registered with `polkitd` that brokers privileged authorization prompts over the host control channel using the system `polkit-agent-helper-1` subprocess without exposing cookies or credentials on the public bus.
_Avoid_: Sudo dialog, auth daemon

**Wallpaper**:
The daemon-managed desktop background catalog, multi-output assignment, bounded thumbnail and active-image media cache, and optional slideshow feeding native `zgui-js` background surfaces and dynamic theme seed extraction.
_Avoid_: Background daemon, desktop image

**System tray**:
The StatusNotifierItem application indicators watched by the shell daemon and partitioned between pinned bar icons, an on-demand overflow grid, and hidden entries under `[bar.tray]` user settings.
_Avoid_: Notification area, status icons
