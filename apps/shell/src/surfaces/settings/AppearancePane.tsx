import {
  Button,
  For,
  Image,
  Show,
  createEffect,
  createMemo,
  createSignal,
  cx,
  type Accessor,
  type NativeChild,
} from "@hewel/zgui";
import { M3SegmentedControl, M3Switch } from "@z-shell/sdk/primitives";
import { formatBackgroundBlurMode, useBackgroundBlurMode, useDaemonMedia } from "@z-shell/sdk/zgui";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import { THEME_SEED_SWATCHES, type UserThemeSummary } from "../../theme.ts";
import { resolveMonitorWallpaper, type CatalogEntry, type MotionScheme } from "../../topics.ts";
import styles from "./AppearancePane.module.css";
import { muted, onPrimary } from "./shared.tsx";

const VARIANTS = [
  { id: "tonal", label: "Tonal" },
  { id: "vibrant", label: "Vibrant" },
  { id: "expressive", label: "Expressive" },
  { id: "fidelity", label: "Fidelity" },
  { id: "neutral", label: "Neutral" },
  { id: "mono", label: "Mono" },
] as const;

const THEME_MODES = [
  { id: "light", label: "Light" },
  { id: "auto", label: "Auto" },
  { id: "dark", label: "Dark" },
] as const;

const MOTION_SCHEMES: readonly {
  readonly id: MotionScheme;
  readonly label: string;
  readonly testId: string;
}[] = [
  { id: "standard", label: "Standard", testId: "settings-motion-standard" },
  { id: "expressive", label: "Expressive", testId: "settings-motion-expressive" },
  { id: "reduced", label: "Reduced", testId: "settings-motion-reduced" },
];

function WallpaperCardTile(props: {
  item: Accessor<CatalogEntry>;
  active: boolean;
  onClick: () => void;
}): NativeChild {
  const { mediaClient } = useShellStore();
  const image = useDaemonMedia(mediaClient, () => props.item().thumbnail, {
    fetchCommand: "wallpaper.fetch-blob",
  });
  return (
    <Button
      testId={`settings-wp-${props.item().id}`}
      ariaLabel={props.item().name}
      selected={props.active}
      data-active={props.active ? "true" : null}
      onClick={props.onClick}
      class={cx(styles.wallpaperTile)}
    >
      <Show when={image.src()} fallback={<ShellIcon name="image" size={20} color={muted} />}>
        {(src) => <Image ariaHidden src={src()} class={cx(styles.wallpaperImage)} />}
      </Show>
      <Show when={props.active}>
        <box ariaHidden class={cx(styles.activeCheckBadge)}>
          <ShellIcon name="check" size={11} color={onPrimary} />
        </box>
      </Show>
    </Button>
  );
}

function ThemeOption(props: {
  item?: UserThemeSummary;
  selected: boolean;
  onClick: () => void;
}): NativeChild {
  const name = createMemo(() => props.item?.name ?? "Default");
  const mode = () => {
    const modes = props.item?.modes;
    if (!modes?.length) return "Invalid";
    if (modes.length > 1) return "Adaptive";
    return modes[0] === "dark" ? "Dark" : "Light";
  };
  return (
    <Button
      testId={`settings-theme-${props.item?.id ?? "default"}`}
      ariaLabel={name()}
      selected={props.selected}
      disabled={props.item?.valid === false}
      data-selected={props.selected ? "true" : null}
      onClick={props.onClick}
      class={cx(styles.themeOption)}
    >
      <row data-press-visual="card" class={cx(styles.themeContent)}>
        <column class={cx(styles.cardMeta)}>
          <text class={cx(styles.themeName)}>{name()}</text>
          <text class={cx(styles.themeDetail)}>
            {props.item
              ? [
                  props.item.author,
                  props.item.version,
                  props.item.source === "user" ? "User" : "System",
                  mode(),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : "Material 3"}
          </text>
          <Show when={props.item?.error}>
            {(error) => <text class={cx(styles.themeError)}>{error()}</text>}
          </Show>
        </column>
        <For each={props.item?.preview_colors.slice(0, 5) ?? []} keyed={false}>
          {(color) => (
            <box ariaHidden class={cx(styles.themeDot)} style={{ backgroundColor: color() }} />
          )}
        </For>
        <Show when={props.selected}>
          <ShellIcon name="check" size={16} />
        </Show>
      </row>
    </Button>
  );
}

export function AppearancePane(props?: { readonly onOpenLibrary?: () => void }): NativeChild {
  const {
    hostClient,
    monitors,
    wallpaper,
    wallpaperCatalog,
    wallpaperCatalogKey,
    loadWallpaperCatalog,
    rescanWallpaperCatalog,
    publicClient,
    themeCatalog,
    loadThemeCatalog,
    rescanThemeCatalog,
    theme,
    settings,
    invokePublic,
    invokeHost,
  } = useShellStore();
  const [outputIndex, setOutputIndex] = createSignal(0);

  const outputChoices = createMemo(
    () => [null, ...monitors().map((monitor) => monitor.name)] as const,
  );
  const selectedOutput = () => outputChoices()[outputIndex() % outputChoices().length] ?? null;
  const activeWallpaper = () => {
    const name = selectedOutput();
    const snapshot = wallpaper.data();
    return name === null ? snapshot?.current : resolveMonitorWallpaper(snapshot, name);
  };

  createEffect(wallpaperCatalogKey, (key) => {
    if (!key) return;
    void loadWallpaperCatalog();
  });

  createEffect(publicClient, (client) => {
    if (client) void loadThemeCatalog();
  });

  const configuredTheme = () => settings.data()?.theme.user_theme ?? null;
  const activeTheme = () => theme.data()?.user_theme;
  function selectTheme(user_theme: string | null) {
    patchTheme({ user_theme }, { user_theme });
  }

  function patchTheme(
    patch: Record<string, unknown>,
    runtimeFallback?: Record<string, unknown>,
  ): void {
    if (hostClient()) {
      void invokeHost("settings.patch", { theme: patch });
    } else if (runtimeFallback) {
      void invokePublic("theme.set", runtimeFallback);
    }
  }

  const expectedCatalogCount = () => wallpaper.data()?.catalog_count ?? 0;
  const catalogPending = () => wallpaperCatalog() === undefined && expectedCatalogCount() > 0;
  const pendingTileCount = () => Math.min(7, expectedCatalogCount());
  const pendingRow1 = createMemo(() =>
    catalogPending() ? Array.from({ length: Math.min(4, pendingTileCount()) }, (_, i) => i) : [],
  );
  const pendingRow2 = createMemo(() =>
    catalogPending()
      ? Array.from({ length: Math.max(0, pendingTileCount() - 4) }, (_, i) => i)
      : [],
  );
  const visibleItems = () => wallpaperCatalog()?.items.slice(0, 7) ?? [];
  const showSecondRow = () => visibleItems().length > 0 || catalogPending();
  const remainingCount = () =>
    Math.max(
      0,
      (wallpaperCatalog()?.total ?? expectedCatalogCount()) -
        (catalogPending() ? pendingTileCount() : visibleItems().length),
    );
  const activeFileName = () => {
    const path = activeWallpaper()?.source_path;
    if (!path) return "No wallpaper";
    const slash = path.lastIndexOf("/");
    return slash >= 0 ? path.slice(slash + 1) : path;
  };
  const currentMode = () =>
    settings.data()?.theme.mode ?? (theme.data()?.dark === false ? "light" : "dark");
  const currentVariant = () => theme.data()?.variant ?? settings.data()?.theme.variant ?? "tonal";
  const currentMotion = (): MotionScheme => settings.data()?.theme.motion_scheme ?? "standard";
  const currentBackdropBlur = () => settings.data()?.theme.backdrop_blur === true;
  const blurMode = useBackgroundBlurMode();
  const blurSubtitle = () => {
    switch (blurMode()) {
      case "region":
        return "Frosted glass on bar, dock, and popovers · ext_background_effect_v1 uses aliased rounded masks";
      case "shape":
        return "Frosted glass on bar, dock, and popovers · smooth rounded masks via niri_blur_shape_v1";
      default:
        return "Compositor does not advertise backdrop blur · surfaces stay solid even when enabled";
    }
  };

  return (
    <column testId="settings-appearance-pane" class={cx(styles.pane)}>
      <column layout="size" class={cx(styles.card)}>
        <row class={cx(styles.cardHeaderRow)}>
          <row class={cx(styles.wallpaperTitleRow)}>
            <text class={cx(styles.sectionTitle)}>Wallpaper</text>
            <text data-tabular="true" class={cx(styles.wallpaperMeta)}>
              {`${activeFileName()} · ${wallpaper.data()?.catalog_count ?? 0} files`}
            </text>
          </row>
          <row class={cx(styles.actionRow)}>
            <Button
              ariaLabel="Cycle target output"
              onClick={() => setOutputIndex((index) => index + 1)}
              class={cx(styles.compactMutedButton)}
            >
              <text>
                {selectedOutput()
                  ? `Output (${selectedOutput()})`
                  : `All outputs (${monitors()[0]?.name ?? "default"})`}
              </text>
            </Button>
            <Button
              testId="settings-wp-rescan"
              onClick={() => {
                void rescanWallpaperCatalog();
              }}
              class={cx(styles.compactButton)}
            >
              <text>Rescan</text>
            </Button>
          </row>
        </row>
        <row class={cx(styles.gridRow)}>
          <Show
            when={!catalogPending()}
            fallback={
              <For each={pendingRow1()} keyed={(idx) => idx}>
                {() => <box ariaHidden class={cx(styles.wallpaperTile)} />}
              </For>
            }
          >
            <For
              each={visibleItems().slice(0, 4)}
              keyed={(item) => item.id}
              fallback={
                <row class={cx(styles.emptyRow)}>
                  <text class={cx(styles.emptyText)}>No wallpapers indexed</text>
                  <Button
                    testId="settings-wp-browse"
                    onClick={() => props?.onOpenLibrary?.()}
                    class={cx(styles.browseEmptyButton)}
                  >
                    <text>Browse folder</text>
                  </Button>
                </row>
              }
            >
              {(item) => (
                <WallpaperCardTile
                  item={item}
                  active={item().source_path === activeWallpaper()?.source_path}
                  onClick={() =>
                    void invokePublic("wallpaper.set", {
                      path: item().source_path,
                      output: selectedOutput(),
                      fit: wallpaper.data()?.fit ?? "cover",
                    })
                  }
                />
              )}
            </For>
          </Show>
        </row>
        <Show when={showSecondRow()}>
          <row class={cx(styles.gridRow)}>
            <Show
              when={!catalogPending()}
              fallback={
                <For each={pendingRow2()} keyed={(idx) => idx}>
                  {() => <box ariaHidden class={cx(styles.wallpaperTile)} />}
                </For>
              }
            >
              <For each={visibleItems().slice(4, 7)} keyed={(item) => item.id}>
                {(item) => (
                  <WallpaperCardTile
                    item={item}
                    active={item().source_path === activeWallpaper()?.source_path}
                    onClick={() =>
                      void invokePublic("wallpaper.set", {
                        path: item().source_path,
                        output: selectedOutput(),
                        fit: wallpaper.data()?.fit ?? "cover",
                      })
                    }
                  />
                )}
              </For>
            </Show>
            <Button
              testId="settings-wp-browse"
              onClick={() => props?.onOpenLibrary?.()}
              class={cx(styles.browseTileButton)}
            >
              <text class={cx(styles.browseTileTitle)}>
                {remainingCount() > 0 ? `+${remainingCount()} more` : "Browse folder"}
              </text>
              <text class={cx(styles.browseTileSubtitle)}>
                {remainingCount() > 0 ? "Browse folder" : "Wallpaper library"}
              </text>
            </Button>
          </row>
        </Show>
      </column>

      <column layout="size" class={cx(styles.card)}>
        <row class={cx(styles.cardHeaderRow)}>
          <column class={cx(styles.cardMeta)}>
            <text class={cx(styles.sectionTitle)}>Shell theme</text>
            <text class={cx(styles.cardSubtitle)}>
              {`${activeTheme()?.name ?? "Default · Material 3"} · ${themeCatalog()?.themes.length ?? 0} discovered`}
            </text>
          </column>
          <Button
            testId="settings-rescan-themes"
            ariaLabel="Rescan shell themes"
            onClick={() => void rescanThemeCatalog()}
            class={cx(styles.compactButton)}
          >
            <text>Rescan</text>
          </Button>
        </row>
        <Show when={configuredTheme() && theme.data()?.last_error}>
          {(error) => (
            <row class={cx(styles.themeAlert)}>
              <column class={cx(styles.cardMeta)}>
                <text>{error()}</text>
              </column>
              <Button
                testId="settings-reset-theme"
                onClick={() => selectTheme(null)}
                class={cx(styles.compactButton)}
              >
                <text>Reset to default</text>
              </Button>
            </row>
          )}
        </Show>
        <column class={cx(styles.themeList)}>
          <ThemeOption selected={configuredTheme() === null} onClick={() => selectTheme(null)} />
          <For each={themeCatalog()?.themes ?? []} keyed={(item) => item.id}>
            {(item) => (
              <ThemeOption
                item={item()}
                selected={configuredTheme() === item().id}
                onClick={() => selectTheme(item().id)}
              />
            )}
          </For>
        </column>
        <Show when={activeTheme()?.mode_coerced}>
          <text class={cx(styles.themeHint)}>
            {`${activeTheme()?.name} only supports ${theme.data()?.dark ? "dark" : "light"} mode. Your mode preference is saved.`}
          </text>
        </Show>
        <Show when={themeCatalog()?.search_dirs[0]}>
          {(path) => <text class={cx(styles.wallpaperMeta)}>{path()}</text>}
        </Show>
      </column>

      <row layout="position" class={cx(styles.splitRow)}>
        <column class={cx(styles.growCard)}>
          <row class={cx(styles.cardHeaderRow)}>
            <text class={cx(styles.sectionTitle)}>Color seed</text>
            <Show
              when={settings.data()?.theme.seed_color}
              fallback={
                <Show when={wallpaper.data()}>
                  {(snapshot) => (
                    <text class={cx(styles.cardSubtitle)}>
                      {snapshot().sync_theme ? "Wallpaper sync on" : "Wallpaper sync off"}
                    </text>
                  )}
                </Show>
              }
            >
              <Button
                onClick={() => patchTheme({ seed_color: null })}
                class={cx(styles.accentActionButton)}
              >
                <text>Use wallpaper</text>
              </Button>
            </Show>
          </row>
          <Show when={activeTheme()?.palette_mode === "static"}>
            <text class={cx(styles.emptyText)}>{`Palette set by ${activeTheme()?.name}`}</text>
          </Show>
          <row class={cx(styles.swatchRow)}>
            <For each={THEME_SEED_SWATCHES} keyed={(seed) => seed}>
              {(seed) => {
                const selected = () =>
                  settings.data()?.theme.seed_color?.toUpperCase() === seed().toUpperCase();
                return (
                  <Button
                    ariaLabel={`Set seed color ${seed()}`}
                    selected={selected()}
                    data-selected={selected() ? "true" : null}
                    onClick={() => patchTheme({ seed_color: seed() }, { seed: seed() })}
                    class={cx(styles.swatchButton)}
                  >
                    <box
                      ariaHidden
                      class={cx(styles.swatchDot)}
                      style={{ backgroundColor: seed() }}
                    />
                  </Button>
                );
              }}
            </For>
          </row>
          <M3SegmentedControl
            ariaLabel="Theme mode"
            options={THEME_MODES}
            value={currentMode()}
            onChange={(mode) => patchTheme({ mode }, { mode })}
          />
        </column>

        <column class={cx(styles.growCard)}>
          <text class={cx(styles.sectionTitle)}>HCT variant</text>
          <column class={cx(styles.variantGrid)}>
            <For
              each={[VARIANTS.slice(0, 3), VARIANTS.slice(3, 6)]}
              keyed={(group) => group[0]!.id}
            >
              {(group) => (
                <row class={cx(styles.variantRow)}>
                  <For each={group()} keyed={(variant) => variant.id}>
                    {(variant) => {
                      const active = () => currentVariant() === variant().id;
                      return (
                        <Button
                          selected={active()}
                          data-active={active() ? "true" : null}
                          onClick={() =>
                            patchTheme({ variant: variant().id }, { variant: variant().id })
                          }
                          class={cx(styles.variantButton)}
                        >
                          <text>{variant().label}</text>
                        </Button>
                      );
                    }}
                  </For>
                </row>
              )}
            </For>
          </column>
        </column>
      </row>

      <row layout="position" class={cx(styles.compactCard)}>
        <column class={cx(styles.cardMeta)}>
          <text class={cx(styles.sectionTitle)}>Motion physics scheme</text>
          <text class={cx(styles.cardSubtitle)}>M3 spring physics · Reduced honors WCAG</text>
        </column>
        <box class={cx(styles.motionSegmented)}>
          <M3SegmentedControl
            ariaLabel="Motion physics scheme"
            options={MOTION_SCHEMES}
            value={currentMotion()}
            onChange={(motion_scheme) => patchTheme({ motion_scheme })}
          />
        </box>
      </row>

      <row layout="position" class={cx(styles.bridgesCard)}>
        <column class={cx(styles.cardMeta)}>
          <text class={cx(styles.sectionTitle)}>App color bridges</text>
          <text class={cx(styles.cardSubtitle)}>Changes persist to settings.toml</text>
        </column>
        <row class={cx(styles.actionRow)}>
          <Button
            testId="settings-backend-toggle"
            onClick={() => {
              const next = settings.data()?.theme.backend === "matugen" ? "builtin" : "matugen";
              patchTheme({ backend: next }, { backend: next });
            }}
            class={cx(styles.compactButton)}
          >
            <text>{settings.data()?.theme.backend === "matugen" ? "Matugen" : "Built-in"}</text>
          </Button>
          <Button
            testId="settings-gtk-toggle"
            selected={settings.data()?.theme.gtk_linking === true}
            data-active={settings.data()?.theme.gtk_linking ? "true" : null}
            onClick={() =>
              patchTheme(
                { gtk_linking: !settings.data()?.theme.gtk_linking },
                { gtk_linking: !settings.data()?.theme.gtk_linking },
              )
            }
            class={cx(styles.gtkButton)}
          >
            <text>{settings.data()?.theme.gtk_linking ? "GTK 3/4 · On" : "GTK 3/4 · Off"}</text>
          </Button>
          <Button
            onClick={() => void invokePublic("theme.retry", {})}
            class={cx(styles.compactButton)}
          >
            <text>Reapply</text>
          </Button>
        </row>
      </row>

      <row layout="position" class={cx(styles.compactCard)}>
        <column class={cx(styles.cardMeta)}>
          <row class={cx(styles.blurTitleRow)}>
            <text class={cx(styles.sectionTitle)}>Backdrop blur</text>
            <row class={cx(styles.protocolBadge)}>
              <text testId="settings-blur-protocol" class={cx(styles.protocolText)}>
                {formatBackgroundBlurMode(blurMode())}
              </text>
            </row>
          </row>
          <text class={cx(styles.cardSubtitle)}>{blurSubtitle()}</text>
        </column>
        <M3Switch
          testId="settings-backdrop-blur-toggle"
          ariaLabel="Backdrop blur"
          checked={currentBackdropBlur()}
          onToggle={() => patchTheme({ backdrop_blur: !currentBackdropBlur() })}
        />
      </row>
    </column>
  );
}
