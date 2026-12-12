import {
  Button,
  For,
  LayoutGroup,
  Show,
  Transition,
  createEffect,
  createMemo,
  createSignal,
  focus,
  onCleanup,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import { ShellIcon, type ShellIconName } from "../icons.tsx";
import { M3_DURATIONS } from "../motion.ts";
import { useShellStore, type SettingsSubpage } from "../store.ts";
import { useShellTheme } from "../theme.ts";
import { AppearancePane } from "./settings/AppearancePane.tsx";
import { BarLayoutEditorView } from "./settings/BarLayoutEditorView.tsx";
import { BarLayoutPane } from "./settings/BarLayoutPane.tsx";
import { ClipboardPane } from "./settings/ClipboardPane.tsx";
import { DesktopWidgetsPane } from "./settings/DesktopWidgetsPane.tsx";
import { IdlePane } from "./settings/IdlePane.tsx";
import { NotificationsPane } from "./settings/NotificationsPane.tsx";
import {
  ApprovalReviewDialog,
  InstallCustomDialog,
  SourcesDialog,
  type ApprovalReviewRequest,
} from "./settings/PluginDialogs.tsx";
import { PluginWidgetsView } from "./settings/PluginWidgetsView.tsx";
import { PluginsPane } from "./settings/PluginsPane.tsx";
import { PowerPane } from "./settings/PowerPane.tsx";
import { SettingsCloseButton } from "./settings/SettingsCloseButton.tsx";
import { TrayRulesView } from "./settings/TrayRulesView.tsx";
import { WallpaperLibraryView } from "./settings/WallpaperLibraryView.tsx";
import styles from "./SettingsWindow.module.css";
import { SingleInstanceWindowSurface, WindowNavItem } from "./window-chrome.tsx";

type SettingsPluginDialog =
  | { readonly kind: "none" }
  | { readonly kind: "sources" }
  | { readonly kind: "install" }
  | { readonly kind: "approval"; readonly request: ApprovalReviewRequest };

type ShellNavTab = {
  readonly id:
    | "appearance"
    | "bar"
    | "widgets"
    | "idle"
    | "power"
    | "notifications"
    | "clipboard"
    | "plugins";
  readonly label: string;
  readonly subtitle: string;
  readonly icon: ShellIconName;
};

const SHELL_NAV_TABS: readonly ShellNavTab[] = [
  {
    id: "appearance",
    label: "Appearance",
    subtitle: "Dynamic Material 3 HCT palette & motion physics synced to settings.toml",
    icon: "palette",
  },
  {
    id: "bar",
    label: "Bar & layout",
    subtitle: "Wayland layer-shell edge strut, spacing rhythm, and visible modules",
    icon: "overview",
  },
  {
    id: "widgets",
    label: "Desktop widgets",
    subtitle: "Bottom-layer desktop cards, glass material, and per-display placement",
    icon: "desktop",
  },
  {
    id: "idle",
    label: "Idle & sleep",
    subtitle: "Automatic actions pause while media is playing · Declarative rules",
    icon: "sleep",
  },
  {
    id: "power",
    label: "Power & battery",
    subtitle: "UPower telemetry, power-profiles-daemon switching, and system load",
    icon: "batteryCharging",
  },
  {
    id: "notifications",
    label: "Notifications",
    subtitle: "Toast placement, fullscreen policy, Do Not Disturb, and encrypted disk history",
    icon: "bell",
  },
  {
    id: "clipboard",
    label: "Clipboard history",
    subtitle: "Encrypted persistence, retention limit, and pinned item cleanup",
    icon: "copy",
  },
  {
    id: "plugins",
    label: "Plugins",
    subtitle: "Installed plugins, catalog sources, capability review, and build state",
    icon: "extension",
  },
];

type WindowSubpage = Exclude<SettingsSubpage, "plugin-detail">;

function SettingsWindowContent(): NativeChild {
  const {
    theme,
    backdropBlurEnabled,
    pluginSettingsPages,
    pluginUpdatesCount,
    settingsWindowTab,
    settingsSubpage,
    setSettingsSubpage,
    openSettingsWindow,
    closeSettingsWindow,
    invokePublic,
  } = useShellStore();
  useShellTheme(theme.data, backdropBlurEnabled);
  const activeTab = settingsWindowTab;
  const [selectedPluginId, setSelectedPluginId] = createSignal<string | null>(null);
  const [pluginDialog, setPluginDialog] = createSignal<SettingsPluginDialog>({ kind: "none" });
  const [pluginCatalogRefreshRev, setPluginCatalogRefreshRev] = createSignal(0);
  const dialogOpen = () => pluginDialog().kind !== "none";
  const approvalRequest = createMemo(() => {
    const dialog = pluginDialog();
    return dialog.kind === "approval" ? dialog.request : null;
  });

  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  let lastShellFocus: NativeNode | null = null;
  let dialogOpener: NativeNode | null = null;
  let wasDialogOpen = false;

  const openPluginDialog = (
    next: Exclude<SettingsPluginDialog, { kind: "none" }>,
    opener?: NativeNode | null,
  ) => {
    if (pluginDialog().kind === "none") {
      dialogOpener = opener ?? lastShellFocus;
    }
    setPluginDialog(next);
  };
  const closePluginDialog = () => {
    setPluginDialog({ kind: "none" });
  };
  const bumpPluginCatalogRefresh = () => {
    setPluginCatalogRefreshRev((rev) => rev + 1);
  };

  createEffect(dialogOpen, (open) => {
    if (open) {
      wasDialogOpen = true;
      return;
    }
    if (!wasDialogOpen) return;
    wasDialogOpen = false;
    const target = dialogOpener;
    dialogOpener = null;
    if (!target) return;
    queueMicrotask(() => {
      if (!alive || pluginDialog().kind !== "none") return;
      try {
        focus(target);
      } catch {
        // Opener node may have been unmounted while the dialog was open.
      }
    });
  });

  createEffect(activeTab, (tab) => {
    if (tab !== "plugins") setSelectedPluginId(null);
  });

  const openWallpaperLibrary = () => setSettingsSubpage("wallpaper-library");
  const closeSubpage = () => setSettingsSubpage(null);
  const activeSubpage = createMemo<WindowSubpage | null>(() => {
    const subpage = settingsSubpage();
    switch (subpage) {
      case "wallpaper-library":
        return activeTab() === "appearance" ? subpage : null;
      case "bar-layout":
      case "tray-rules":
      case "bar-plugins":
        return activeTab() === "bar" ? subpage : null;
      default:
        return null;
    }
  });
  const pageRoute = createMemo<{
    tab: string;
    subpage: WindowSubpage | null;
    mode: "slide" | "fade-through";
  }>((previous) => {
    const tab = activeTab();
    const subpage = activeSubpage();
    if (previous?.tab === tab && previous.subpage === subpage) return previous;
    const changesDepth = previous?.tab === tab && (previous.subpage === null || subpage === null);
    return { tab, subpage, mode: changesDepth ? "slide" : "fade-through" };
  });

  const activeShellTab = createMemo(() => SHELL_NAV_TABS.find((tab) => tab.id === activeTab()));
  const activePluginPage = createMemo(() => {
    const tab = activeTab();
    const pages = pluginSettingsPages();
    return pages.find((page) => page.id === tab) ?? pages.find((page) => page.pluginId === tab);
  });
  const heading = () =>
    activeShellTab()?.label === "Appearance"
      ? "Appearance & wallpaper"
      : (activeShellTab()?.label ?? activePluginPage()?.title ?? "Settings");
  const subtitle = () =>
    activeShellTab()?.subtitle ?? `Plugin settings · ${activePluginPage()?.pluginId ?? ""}`;

  const renderTab = (tab: string) => {
    switch (tab) {
      case "appearance":
        return <AppearancePane onOpenLibrary={openWallpaperLibrary} />;
      case "bar":
        return (
          <BarLayoutPane
            onOpenBarLayout={() => setSettingsSubpage("bar-layout")}
            onOpenTrayRules={() => setSettingsSubpage("tray-rules")}
            onOpenPluginWidgets={() => setSettingsSubpage("bar-plugins")}
          />
        );
      case "widgets":
        return <DesktopWidgetsPane />;
      case "idle":
        return <IdlePane />;
      case "power":
        return <PowerPane />;
      case "notifications":
        return <NotificationsPane />;
      case "clipboard":
        return <ClipboardPane />;
      case "plugins":
        return (
          <PluginsPane
            selectedPluginId={selectedPluginId}
            onSelectPlugin={setSelectedPluginId}
            catalogRefreshRevision={pluginCatalogRefreshRev}
            onOpenSources={(opener) => openPluginDialog({ kind: "sources" }, opener)}
            onOpenInstallCustom={(opener) => openPluginDialog({ kind: "install" }, opener)}
            onRequestApproval={(request, opener) =>
              openPluginDialog({ kind: "approval", request }, opener)
            }
          />
        );
      default:
        return (
          <Show
            when={activePluginPage()}
            fallback={<AppearancePane onOpenLibrary={openWallpaperLibrary} />}
          >
            {(page) => () => page().render()}
          </Show>
        );
    }
  };

  const renderPage = (subpage: WindowSubpage | null) => {
    switch (subpage) {
      case "wallpaper-library":
        return <WallpaperLibraryView onBack={closeSubpage} onCloseSettings={closeSettingsWindow} />;
      case "bar-layout":
        return <BarLayoutEditorView onBack={closeSubpage} onClose={closeSettingsWindow} />;
      case "tray-rules":
        return <TrayRulesView onBack={closeSubpage} onClose={closeSettingsWindow} />;
      case "bar-plugins":
        return (
          <PluginWidgetsView
            onBack={closeSubpage}
            onOpenBarLayout={() => setSettingsSubpage("bar-layout")}
            onClose={closeSettingsWindow}
          />
        );
      case null:
        return (
          <column class={styles.topPage}>
            <row class={styles.contentHeader}>
              <column class={styles.headerTextCol}>
                <text role="heading" class={styles.headerTitle}>
                  {heading()}
                </text>
                <text class={styles.headerSubtitle}>{subtitle()}</text>
              </column>
              <SettingsCloseButton onClose={closeSettingsWindow} />
            </row>
            <scroll class={styles.contentScroll}>
              {/* Tab switches share the scroll viewport; drill-downs own their own. */}
              <Transition
                value={activeTab()}
                mode="fade-through"
                duration={M3_DURATIONS.short4}
                layout={false}
                class={styles.tabSlot}
              >
                {renderTab}
              </Transition>
            </scroll>
          </column>
        );
    }
  };

  const renderDialog = (kind: SettingsPluginDialog["kind"]) => {
    if (kind === "none") return null;
    return (
      <box testId="settings-modal-host" class={styles.modalHost}>
        {kind === "sources" ? (
          <SourcesDialog onClose={closePluginDialog} onUpdated={bumpPluginCatalogRefresh} />
        ) : kind === "install" ? (
          <InstallCustomDialog
            onClose={closePluginDialog}
            onStaged={(request) => setPluginDialog({ kind: "approval", request })}
          />
        ) : (
          <Show when={approvalRequest()}>
            {(request) => (
              <ApprovalReviewDialog
                request={request()}
                onClose={closePluginDialog}
                onCompleted={bumpPluginCatalogRefresh}
              />
            )}
          </Show>
        )}
      </box>
    );
  };

  return (
    <box
      testId="settings-window-root"
      data-theme-rev={String(theme.revision())}
      class={styles.windowRoot}
    >
      <row
        testId="settings-window-shell"
        inert={dialogOpen()}
        onFocus={(ev) => {
          if (!dialogOpen()) lastShellFocus = ev.target;
        }}
        class={styles.root}
      >
        <column testId="settings-sidebar" class={styles.sidebar}>
          <row class={styles.brandHeader}>
            <box ariaHidden class={styles.brandBadge}>
              <ShellIcon name="shellEmblem" size={16} color="var(--color-on-primary-container)" />
            </box>
            <column class={styles.brandTextCol}>
              <text class={styles.brandTitle}>Settings</text>
              <text class={styles.brandSubtitle}>z-shell</text>
            </column>
          </row>

          <scroll testId="settings-sidebar-scroll" class={styles.sidebarScroll}>
            <LayoutGroup>
              <column class={styles.sidebarNav}>
                <column class={styles.navSection}>
                  <box class={styles.navSectionHeader}>
                    <text class={styles.navSectionTitle}>SHELL</text>
                  </box>
                  <column class={styles.navTrack}>
                    <For each={SHELL_NAV_TABS} keyed={(tab) => tab.id}>
                      {(tab) => {
                        const active = () => activeTab() === tab().id;
                        return (
                          <WindowNavItem active={active()}>
                            <Button
                              testId={`settings-nav-${tab().id}`}
                              data-qs-tile="true"
                              data-active={active() ? "true" : "false"}
                              selected={active()}
                              class={styles.navItem}
                              onClick={() => {
                                if (tab().id === "plugins") setSelectedPluginId(null);
                                openSettingsWindow(tab().id);
                              }}
                            >
                              <ShellIcon
                                name={tab().icon}
                                size={15}
                                color={
                                  active()
                                    ? "var(--color-on-primary-container)"
                                    : "var(--color-on-surface-variant)"
                                }
                              />
                              <text class={styles.navLabel}>{tab().label}</text>
                              <Show when={tab().id === "plugins" && pluginUpdatesCount() > 0}>
                                <box
                                  class={styles.updatesBadge}
                                  data-active={active() ? "true" : "false"}
                                >
                                  <text data-tabular="true" class={styles.updatesBadgeText}>
                                    {pluginUpdatesCount()}
                                  </text>
                                </box>
                              </Show>
                            </Button>
                          </WindowNavItem>
                        );
                      }}
                    </For>
                  </column>
                </column>

                <Show when={pluginSettingsPages().length > 0}>
                  <box ariaHidden class={styles.sidebarDivider} />
                  <column class={styles.navSection}>
                    <box class={styles.navSectionHeader}>
                      <text class={styles.navSectionTitle}>PLUGINS</text>
                    </box>
                    <column class={styles.navTrack}>
                      <For each={pluginSettingsPages()} keyed={(page) => page.id}>
                        {(page) => {
                          const active = () =>
                            !activeShellTab() && activePluginPage()?.id === page().id;
                          return (
                            <WindowNavItem active={active()}>
                              <Button
                                testId={`settings-nav-plugin-${page().id}`}
                                data-qs-tile="true"
                                data-active={active() ? "true" : "false"}
                                selected={active()}
                                class={styles.navItem}
                                onClick={() => openSettingsWindow(page().id)}
                              >
                                <ShellIcon
                                  name="layers"
                                  size={15}
                                  color={
                                    active()
                                      ? "var(--color-on-primary-container)"
                                      : "var(--color-on-surface-variant)"
                                  }
                                />
                                <text class={styles.navLabel}>{page().title}</text>
                                <box
                                  ariaHidden
                                  class={styles.pluginDot}
                                  data-active={active() ? "true" : "false"}
                                />
                              </Button>
                            </WindowNavItem>
                          );
                        }}
                      </For>
                    </column>
                  </column>
                </Show>
              </column>
            </LayoutGroup>
          </scroll>

          <Button
            ariaLabel="Reload settings.toml"
            class={styles.reloadButton}
            onClick={() => void invokePublic("settings.reload", {})}
          >
            <box ariaHidden class={styles.reloadDot} />
            <text class={styles.reloadLabel}>settings.toml · Live</text>
          </Button>
        </column>

        <column testId="settings-content-pane" class={styles.contentPane}>
          <Transition
            value={pageRoute().subpage}
            mode={pageRoute().mode}
            direction={pageRoute().subpage === null ? "right" : "left"}
            duration={M3_DURATIONS.short4}
            layout={false}
            class={styles.pageSlot}
          >
            {renderPage}
          </Transition>
        </column>
      </row>

      <Transition
        value={pluginDialog().kind}
        mode="fade"
        duration={M3_DURATIONS.short3}
        layout={false}
        class={styles.modalSlot}
        data-open={dialogOpen() ? "true" : "false"}
      >
        {renderDialog}
      </Transition>
    </box>
  );
}

export function SettingsWindow(): NativeChild {
  const { settingsWindowOpen, closeSettingsWindow } = useShellStore();
  return (
    <SingleInstanceWindowSurface
      open={settingsWindowOpen}
      onClose={closeSettingsWindow}
      name="settings-window"
      title="z-shell Settings"
      appId="dev.zshell.shell.settings"
      width={820}
      height={600}
    >
      <SettingsWindowContent />
    </SingleInstanceWindowSurface>
  );
}
