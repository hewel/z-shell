import {
  Button,
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  focus,
  onCleanup,
  untrack,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import { ShellIcon, type ShellIconName } from "../icons.tsx";
import { createEnterProgress, sharedAxisXStyle, useMotionScheme } from "../motion.ts";
import { useShellStore } from "../store.ts";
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
import { FadeThroughPane, SingleInstanceWindowSurface, SlidingNavPill } from "./window-chrome.tsx";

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

/** M3 Shared Axis X wrapper for Settings subpage navigation. */
function SharedAxisXPane(props: {
  readonly direction: 1 | -1;
  readonly children: NativeChild;
}): NativeChild {
  const scheme = useMotionScheme();
  const progress = createEnterProgress("defaultSpatial", { scheme });
  return (
    <column
      class={styles.sharedAxisPane}
      style={sharedAxisXStyle(progress(), props.direction, scheme() === "reduced")}
    >
      {props.children}
    </column>
  );
}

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
  const activeTab = () => settingsWindowTab();
  const initialTab = untrack(activeTab);
  let hasSwitchedTab = false;
  const animatePane = createMemo(() => {
    if (activeTab() !== initialTab) hasSwitchedTab = true;
    return hasSwitchedTab;
  });
  const [returnedFromLibrary, setReturnedFromLibrary] = createSignal(false);
  const [returnedFromBarSubpage, setReturnedFromBarSubpage] = createSignal(false);
  const [selectedPluginId, setSelectedPluginId] = createSignal<string | null>(null);
  const [pluginDialog, setPluginDialog] = createSignal<SettingsPluginDialog>({ kind: "none" });
  const [pluginCatalogRefreshRev, setPluginCatalogRefreshRev] = createSignal(0);
  const dialogOpen = () => pluginDialog().kind !== "none";
  const approvalRequest = (): ApprovalReviewRequest | null => {
    const current = pluginDialog();
    return current.kind === "approval" ? current.request : null;
  };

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

  let seenInitialTab = false;
  createEffect(activeTab, () => {
    if (!seenInitialTab) {
      seenInitialTab = true;
      return;
    }
    setReturnedFromLibrary(false);
    setReturnedFromBarSubpage(false);
    if (activeTab() !== "plugins") {
      setSelectedPluginId(null);
    }
  });

  const openWallpaperLibrary = () => {
    setReturnedFromLibrary(false);
    setSettingsSubpage("wallpaper-library");
  };
  const closeWallpaperLibrary = () => {
    setReturnedFromLibrary(true);
    setSettingsSubpage(null);
  };
  const openBarSubpage = (subpage: "bar-layout" | "tray-rules" | "bar-plugins") => {
    setReturnedFromBarSubpage(false);
    setSettingsSubpage(subpage);
  };
  const closeBarSubpage = () => {
    setReturnedFromBarSubpage(true);
    setSettingsSubpage(null);
  };
  const activeSubpage = createMemo(() => {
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
  const barLayout = () => (
    <BarLayoutPane
      onOpenBarLayout={() => openBarSubpage("bar-layout")}
      onOpenTrayRules={() => openBarSubpage("tray-rules")}
      onOpenPluginWidgets={() => openBarSubpage("bar-plugins")}
    />
  );

  const activeShellIndex = () => SHELL_NAV_TABS.findIndex((tab) => tab.id === activeTab());
  const activePluginIndex = () =>
    pluginSettingsPages().findIndex(
      (page) => page.id === activeTab() || page.pluginId === activeTab(),
    );
  const activeShellTab = () =>
    activeShellIndex() >= 0 ? SHELL_NAV_TABS[activeShellIndex()] : undefined;
  const activePluginPage = () =>
    activePluginIndex() >= 0 ? pluginSettingsPages()[activePluginIndex()] : undefined;
  const heading = () =>
    activeShellTab()?.label === "Appearance"
      ? "Appearance & wallpaper"
      : (activeShellTab()?.label ?? activePluginPage()?.title ?? "Settings");
  const subtitle = () =>
    activeShellTab()?.subtitle ?? `Plugin settings · ${activePluginPage()?.pluginId ?? ""}`;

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
            <column class={styles.sidebarNav}>
              <column class={styles.navSection}>
                <box class={styles.navSectionHeader}>
                  <text class={styles.navSectionTitle}>SHELL</text>
                </box>
                <column class={styles.navTrack}>
                  <SlidingNavPill activeIndex={activeShellIndex} />
                  <For each={SHELL_NAV_TABS} keyed={(tab) => tab.id}>
                    {(tab) => {
                      const active = () => activeTab() === tab().id;
                      return (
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
                    <SlidingNavPill activeIndex={activePluginIndex} />
                    <For each={pluginSettingsPages()} keyed={(page) => page.id}>
                      {(page) => {
                        const active = () => activeTab() === page().id;
                        return (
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
                        );
                      }}
                    </For>
                  </column>
                </column>
              </Show>
            </column>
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
          <Show
            when={activeSubpage() === null}
            fallback={
              <SharedAxisXPane direction={1}>
                <Switch>
                  <Match when={activeSubpage() === "wallpaper-library"}>
                    <WallpaperLibraryView
                      onBack={closeWallpaperLibrary}
                      onCloseSettings={closeSettingsWindow}
                    />
                  </Match>
                  <Match when={activeSubpage() === "bar-layout"}>
                    <BarLayoutEditorView onBack={closeBarSubpage} onClose={closeSettingsWindow} />
                  </Match>
                  <Match when={activeSubpage() === "tray-rules"}>
                    <TrayRulesView onBack={closeBarSubpage} onClose={closeSettingsWindow} />
                  </Match>
                  <Match when={activeSubpage() === "bar-plugins"}>
                    <PluginWidgetsView
                      onBack={closeBarSubpage}
                      onOpenBarLayout={() => openBarSubpage("bar-layout")}
                      onClose={closeSettingsWindow}
                    />
                  </Match>
                </Switch>
              </SharedAxisXPane>
            }
          >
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
              <Switch
                fallback={
                  <FadeThroughPane animate={animatePane()}>
                    <AppearancePane onOpenLibrary={openWallpaperLibrary} />
                  </FadeThroughPane>
                }
              >
                <Match when={activeTab() === "appearance"}>
                  <Show
                    when={returnedFromLibrary()}
                    fallback={
                      <FadeThroughPane animate={animatePane()}>
                        <AppearancePane onOpenLibrary={openWallpaperLibrary} />
                      </FadeThroughPane>
                    }
                  >
                    <SharedAxisXPane direction={-1}>
                      <AppearancePane onOpenLibrary={openWallpaperLibrary} />
                    </SharedAxisXPane>
                  </Show>
                </Match>
                <Match when={activeTab() === "bar"}>
                  <Show
                    when={returnedFromBarSubpage()}
                    fallback={
                      <FadeThroughPane animate={animatePane()}>{barLayout()}</FadeThroughPane>
                    }
                  >
                    <SharedAxisXPane direction={-1}>{barLayout()}</SharedAxisXPane>
                  </Show>
                </Match>
                <Match when={activeTab() === "widgets"}>
                  <FadeThroughPane animate={animatePane()}>
                    <DesktopWidgetsPane />
                  </FadeThroughPane>
                </Match>
                <Match when={activeTab() === "idle"}>
                  <FadeThroughPane animate={animatePane()}>
                    <IdlePane />
                  </FadeThroughPane>
                </Match>
                <Match when={activeTab() === "power"}>
                  <FadeThroughPane animate={animatePane()}>
                    <PowerPane />
                  </FadeThroughPane>
                </Match>
                <Match when={activeTab() === "notifications"}>
                  <FadeThroughPane animate={animatePane()}>
                    <NotificationsPane />
                  </FadeThroughPane>
                </Match>
                <Match when={activeTab() === "clipboard"}>
                  <FadeThroughPane animate={animatePane()}>
                    <ClipboardPane />
                  </FadeThroughPane>
                </Match>
                <Match when={activeTab() === "plugins"}>
                  <FadeThroughPane animate={animatePane()}>
                    <PluginsPane
                      selectedPluginId={selectedPluginId}
                      onSelectPlugin={setSelectedPluginId}
                      catalogRefreshRevision={pluginCatalogRefreshRev}
                      onOpenSources={(opener) => openPluginDialog({ kind: "sources" }, opener)}
                      onOpenInstallCustom={(opener) =>
                        openPluginDialog({ kind: "install" }, opener)
                      }
                      onRequestApproval={(request, opener) =>
                        openPluginDialog({ kind: "approval", request }, opener)
                      }
                    />
                  </FadeThroughPane>
                </Match>
                <Match when={activePluginPage()}>
                  {(page) => () => (
                    <FadeThroughPane animate={animatePane()}>{page().render()}</FadeThroughPane>
                  )}
                </Match>
              </Switch>
            </scroll>
          </Show>
        </column>
      </row>

      <Show when={dialogOpen()}>
        <box testId="settings-modal-host" class={styles.modalHost}>
          <Switch>
            <Match when={pluginDialog().kind === "sources"}>
              <SourcesDialog onClose={closePluginDialog} onUpdated={bumpPluginCatalogRefresh} />
            </Match>
            <Match when={pluginDialog().kind === "install"}>
              <InstallCustomDialog
                onClose={closePluginDialog}
                onStaged={(request) => setPluginDialog({ kind: "approval", request })}
              />
            </Match>
            <Match when={approvalRequest()}>
              {(request) => (
                <ApprovalReviewDialog
                  request={request()}
                  onClose={closePluginDialog}
                  onCompleted={bumpPluginCatalogRefresh}
                />
              )}
            </Match>
          </Switch>
        </box>
      </Show>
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
