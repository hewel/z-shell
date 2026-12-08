import { Show, createMemo, cx, type NativeChild } from "@hewel/zgui";
import { M3IconButton } from "@z-shell/sdk/primitives";
import { AreaLineChart } from "../charts/TelemetryCharts.tsx";
import { ShellIcon, type ShellIconName } from "../icons.tsx";
import { useShellStore } from "../store.ts";
import {
  PANEL_MAX_HEIGHTS,
  computeMemoryBreakdown,
  formatBytesGiB,
  formatFrequencyMhz,
  formatPollInterval,
  formatRateBytesPerSec,
  formatUptimeCompact,
  selectHeadlineTempCelsius,
  selectNetworkDisplay,
  selectPrimaryGpu,
  selectTelemetryHistoryWindow,
  type TelemetryThermalSensor,
} from "../topics.ts";
import styles from "./SystemMonitorPanel.module.css";

const primary = "var(--color-primary)";
const onPrimaryContainer = "var(--color-on-primary-container)";
const onSurface = "var(--color-on-surface)";
const muted = "var(--color-on-surface-variant)";

interface ThermalDetailItem {
  readonly label: string;
  readonly tempC: number;
  readonly icon: ShellIconName;
}

function sensorCategoryIcon(category: TelemetryThermalSensor["category"]): ShellIconName {
  switch (category) {
    case "cpu":
      return "cpu";
    case "gpu":
      return "gpu";
    case "nvme":
      return "storage";
    case "battery":
      return "battery";
    default:
      return "thermometer";
  }
}

function formatGiBRatio(usedBytes: number, totalBytes: number): string {
  return `${(Math.max(0, usedBytes) / 1024 ** 3).toFixed(1)} / ${formatBytesGiB(totalBytes)}`;
}

function formatVramGiB(
  usedBytes: number | null | undefined,
  totalBytes: number | null | undefined,
): string {
  if (totalBytes == null || !Number.isFinite(totalBytes) || totalBytes <= 0) return "—";
  if (usedBytes == null || !Number.isFinite(usedBytes) || usedBytes < 0) {
    return formatBytesGiB(totalBytes);
  }
  const usedGiB = (usedBytes / 1024 ** 3).toFixed(1);
  const totalVal = totalBytes / 1024 ** 3;
  const totalStr =
    Math.abs(totalVal - Math.round(totalVal)) < 0.05
      ? `${Math.round(totalVal)}`
      : totalVal.toFixed(1);
  return `${usedGiB}/${totalStr} GiB`;
}

/**
 * Zine `04C · System Monitor` (`396px`) icon-first hardware telemetry popover.
 * Renders a stable header, CPU/Memory bands, and fixed 2×2 hardware matrix where missing
 * sensors display `—` without shifting cells or fabricating zeros.
 */
export function SystemMonitorPanel(): NativeChild {
  const { telemetry, openSystemMonitorWindow } = useShellStore();
  const snap = () => telemetry.data();

  const cpuPct = () => snap()?.cpu_usage_percent ?? null;
  const cpuPctLabel = () => (cpuPct() === null ? "—" : `${Math.round(cpuPct()!)}%`);
  const mem = createMemo(() => computeMemoryBreakdown(snap()?.memory));
  const primaryGpu = createMemo(() => selectPrimaryGpu(snap()?.gpus));
  const headlineTemp = createMemo(() => selectHeadlineTempCelsius(snap()));
  const pollLabel = createMemo(() => formatPollInterval(snap()?.poll_interval_ms));
  const history60s = createMemo(() => selectTelemetryHistoryWindow(snap(), "60s"));
  const cpuHistory = createMemo(() => {
    const win = history60s();
    return win?.cpu_percent && win.cpu_percent.length > 0 ? win.cpu_percent : null;
  });

  const loadLabel = createMemo(() => {
    const load1 = snap()?.cpu?.load_average?.[0];
    return load1 !== undefined && load1 !== null && Number.isFinite(load1) ? load1.toFixed(2) : "—";
  });

  const uptimeLabel = createMemo(() => formatUptimeCompact(snap()?.cpu?.uptime_seconds) || "—");

  const headlineTempCompact = createMemo(() => {
    const temp = headlineTemp();
    return temp !== null ? `${temp}°` : "—";
  });

  const cpuCoresLabel = createMemo(() => {
    const cores = snap()?.cpu?.core_count;
    return cores != null && cores > 0 ? `${cores}c` : "—";
  });

  const cpuFreqLabel = createMemo(() => formatFrequencyMhz(snap()?.cpu?.frequency_mhz, 1) || "—");

  const cpuTempCelsius = createMemo(() => {
    const cpuSensor = snap()?.sensors?.find((sensor) => sensor.category === "cpu");
    if (cpuSensor) return Math.round(cpuSensor.temperature_millicelsius / 1000);
    return headlineTemp();
  });

  const cpuTempLabel = createMemo(() => {
    const temp = cpuTempCelsius();
    return temp !== null ? `${temp}°` : "—";
  });

  const memoryRatioLabel = createMemo(() => {
    const breakdown = mem();
    if (!breakdown) return "—";
    return formatGiBRatio(breakdown.usedBytes, breakdown.totalBytes);
  });

  const memoryPercentLabel = createMemo(() => {
    const breakdown = mem();
    return breakdown ? `${Math.round(breakdown.usedPercent)}%` : "—";
  });

  const memoryActiveLabel = createMemo(() => {
    const breakdown = mem();
    return breakdown ? formatBytesGiB(breakdown.usedBytes) : "—";
  });

  const memoryCacheLabel = createMemo(() => {
    const breakdown = mem();
    if (!breakdown || breakdown.cacheBytes === null) return "—";
    return formatBytesGiB(breakdown.cacheBytes);
  });

  const swapLabel = createMemo(() => {
    const swap = snap()?.swap;
    if (!swap || swap.total_bytes <= 0) return "—";
    return formatGiBRatio(swap.used_bytes, swap.total_bytes);
  });

  const gpuUtil = createMemo(() => {
    const util = primaryGpu()?.utilization_percent;
    return util != null && Number.isFinite(util) ? Math.max(0, Math.min(100, util)) : null;
  });

  const gpuVramLabel = createMemo(() => {
    const gpu = primaryGpu();
    if (!gpu) return "—";
    return formatVramGiB(gpu.vram_used_bytes, gpu.vram_total_bytes);
  });

  const gpuTempLabel = createMemo(() => {
    const temp = primaryGpu()?.temperature_millicelsius;
    return temp != null && Number.isFinite(temp) ? `${Math.round(temp / 1000)}°` : "—";
  });

  const thermalBarPercent = createMemo(() => {
    const temp = headlineTemp();
    return temp !== null ? Math.max(0, Math.min(100, temp)) : 0;
  });

  const thermalDetails = createMemo((): readonly ThermalDetailItem[] => {
    const sensors = snap()?.sensors ?? [];
    if (sensors.length > 0) {
      return sensors.slice(0, 2).map((sensor) => ({
        label: sensor.label,
        tempC: Math.round(sensor.temperature_millicelsius / 1000),
        icon: sensorCategoryIcon(sensor.category),
      }));
    }
    const zones = snap()?.temperatures ?? [];
    return zones.slice(0, 2).map((zone) => ({
      label: zone.kind,
      tempC: Math.round(zone.temperature_millicelsius / 1000),
      icon: "thermometer",
    }));
  });

  const netDisplay = createMemo(() => selectNetworkDisplay(snap()?.network, history60s()));

  const netRxLabel = createMemo(() => {
    const rx = netDisplay()?.rxBytesPerSec;
    return rx != null ? `↓ ${formatRateBytesPerSec(rx)}` : "—";
  });

  const netTxLabel = createMemo(() => {
    const tx = netDisplay()?.txBytesPerSec;
    return tx != null ? `↑ ${formatRateBytesPerSec(tx)}` : "—";
  });

  const netIfaceLabel = createMemo(() => netDisplay()?.label || "—");

  const diskReadLabel = createMemo(() => {
    const read = snap()?.storage?.read_bytes_per_sec;
    return read != null ? `↓ ${formatRateBytesPerSec(read)}` : "—";
  });

  const diskWriteLabel = createMemo(() => {
    const write = snap()?.storage?.write_bytes_per_sec;
    return write != null ? `↑ ${formatRateBytesPerSec(write)}` : "—";
  });

  const diskRootPercentLabel = createMemo(() => {
    const mounts = snap()?.storage?.mounts ?? [];
    const rootMount = mounts.find((mount) => mount.mount_point === "/") ?? mounts[0];
    if (!rootMount || rootMount.total_bytes <= 0) return "—";
    return `${Math.round((rootMount.used_bytes / rootMount.total_bytes) * 100)}%`;
  });

  const sensorPrimary = () => thermalDetails()[0] ?? null;
  const sensorSecondary = () => thermalDetails()[1] ?? null;

  return (
    <scroll
      testId="panel-system-monitor"
      class={styles.panelScroll}
      style={{ maxHeight: `${PANEL_MAX_HEIGHTS["system-monitor"]}px` }}
    >
      <column class={styles.panelBody}>
        {/* Compact Icon-First Header Strip */}
        <row testId="sysmon-header" class={styles.headerStrip}>
          <row class={styles.headerMetrics}>
            <box ariaHidden class={styles.emblemWell}>
              <ShellIcon name="pulse" size={16} color={onPrimaryContainer} />
            </box>
            <row
              testId="sysmon-header-load"
              ariaLabel={`1 minute load average ${loadLabel()}`}
              class={styles.metricChip}
            >
              <ShellIcon name="gauge" size={13} color={muted} />
              <text data-tabular="true" class={styles.headerLoadText}>
                {loadLabel()}
              </text>
            </row>
            <row
              testId="sysmon-header-uptime"
              ariaLabel={`System uptime ${uptimeLabel()}`}
              class={styles.metricChip}
            >
              <ShellIcon name="clock" size={13} color={muted} />
              <text data-tabular="true" class={cx(styles.clipped, styles.headerMetaText)}>
                {uptimeLabel()}
              </text>
            </row>
            <row
              testId="sysmon-header-temp"
              ariaLabel={`Headline temperature ${headlineTempCompact()}`}
              class={styles.metricChip}
            >
              <ShellIcon name="thermometer" size={13} color={muted} />
              <text data-tabular="true" class={styles.headerMetaText}>
                {headlineTempCompact()}
              </text>
            </row>
          </row>
          <row class={styles.headerActions}>
            <Show when={pollLabel()}>
              {(cadence) => (
                <row
                  testId="sysmon-poll-pill"
                  ariaLabel={`Polling interval ${cadence()}`}
                  class={styles.pollPill}
                >
                  <box ariaHidden class={styles.pollDot} />
                  <text data-tabular="true" class={styles.pollText}>
                    {cadence()}
                  </text>
                </row>
              )}
            </Show>
            <M3IconButton
              testId="sysmon-popout"
              ariaLabel="Open detailed system monitor"
              variant="filled-tonal"
              size="sm"
              onClick={() => openSystemMonitorWindow("overview")}
            >
              <ShellIcon name="openInNew" size={16} color={onSurface} />
            </M3IconButton>
          </row>
        </row>

        {/* CPU Telemetry Band */}
        <column testId="sysmon-cpu-card" class={styles.band}>
          <row class={styles.bandHeaderRow}>
            <row class={styles.specGroup}>
              <row
                testId="sysmon-cpu-cores"
                ariaLabel={`CPU cores ${cpuCoresLabel()}`}
                class={styles.metricChip}
              >
                <ShellIcon name="cpu" size={16} color={primary} />
                <text data-tabular="true" class={styles.specPrimaryText}>
                  {cpuCoresLabel()}
                </text>
              </row>
              <row
                testId="sysmon-cpu-freq"
                ariaLabel={`CPU frequency ${cpuFreqLabel()}`}
                class={styles.metricChip}
              >
                <ShellIcon name="bolt" size={13} color={muted} />
                <text data-tabular="true" class={styles.specMetaText}>
                  {cpuFreqLabel()}
                </text>
              </row>
              <row
                testId="sysmon-cpu-temp"
                ariaLabel={`CPU temperature ${cpuTempLabel()}`}
                class={styles.metricChip}
              >
                <ShellIcon name="thermometer" size={13} color={muted} />
                <text data-tabular="true" class={styles.specMetaText}>
                  {cpuTempLabel()}
                </text>
              </row>
            </row>
            <text
              testId="sysmon-cpu-percent"
              ariaLabel={`CPU utilization ${cpuPctLabel()}`}
              data-tabular="true"
              class={styles.cpuPercent}
            >
              {cpuPctLabel()}
            </text>
          </row>
          <Show when={cpuHistory()}>
            {(series) => (
              <box class={styles.chartWell}>
                <AreaLineChart
                  testId="sysmon-popover-cpu-chart"
                  variant="popover"
                  values={series()}
                  maxValue={100}
                  bucketSeconds={history60s()?.bucket_seconds}
                  latestBucketId={history60s()?.latest_bucket_id}
                  sourceBaseline={telemetry.sourceBaseline()}
                  revision={telemetry.revision()}
                />
              </box>
            )}
          </Show>
        </column>

        {/* Memory Telemetry Band */}
        <column testId="sysmon-memory-card" class={styles.band}>
          <row class={styles.bandHeaderRow}>
            <row
              testId="sysmon-memory-ratio"
              ariaLabel={`Memory usage ${memoryRatioLabel()}`}
              class={styles.metricChip}
            >
              <ShellIcon name="memory" size={16} color={primary} />
              <text data-tabular="true" class={cx(styles.clipped, styles.specPrimaryText)}>
                {memoryRatioLabel()}
              </text>
            </row>
            <text
              testId="sysmon-memory-percent"
              ariaLabel={`Memory percent ${memoryPercentLabel()}`}
              data-tabular="true"
              class={styles.memoryPercent}
            >
              {memoryPercentLabel()}
            </text>
          </row>

          <row ariaLabel="Memory usage breakdown" class={styles.memoryBarTrack}>
            <Show when={(mem()?.activePercent ?? 0) > 0.5}>
              <box
                data-percent-fill="true"
                ariaHidden
                class={styles.memoryBarActive}
                style={{ width: `${(mem()?.activePercent ?? 0).toFixed(2)}%` }}
              />
            </Show>
            <Show when={(mem()?.cachePercent ?? 0) > 0.5}>
              <box
                data-percent-fill="true"
                ariaHidden
                class={styles.memoryBarCache}
                style={{ width: `${(mem()?.cachePercent ?? 0).toFixed(2)}%` }}
              />
            </Show>
          </row>

          <row class={styles.bandHeaderRow}>
            <row class={styles.legendGroup}>
              <row
                testId="sysmon-memory-active"
                ariaLabel={`Active memory ${memoryActiveLabel()}`}
                class={styles.legendItem}
              >
                <box ariaHidden class={styles.activeDot} />
                <text data-tabular="true" class={styles.specMetaText}>
                  {memoryActiveLabel()}
                </text>
              </row>
              <row
                testId="sysmon-memory-cache"
                ariaLabel={`Cached memory ${memoryCacheLabel()}`}
                class={styles.legendItem}
              >
                <box ariaHidden class={styles.cacheDot} />
                <text data-tabular="true" class={styles.specMetaText}>
                  {memoryCacheLabel()}
                </text>
              </row>
            </row>
            <row
              testId="sysmon-memory-swap"
              ariaLabel={`Swap memory ${swapLabel()}`}
              class={styles.metricChip}
            >
              <ShellIcon name="swap" size={13} color={muted} />
              <text data-tabular="true" class={styles.specMetaText}>
                {swapLabel()}
              </text>
            </row>
          </row>
        </column>

        {/* Stable 2x2 Hardware Matrix */}
        <column testId="sysmon-hardware-grid" class={styles.matrix}>
          <row class={cx(styles.matrixRow, styles.matrixRowTop)}>
            <column
              testId="sysmon-tile-gpu"
              ariaLabel={`GPU utilization ${gpuUtil() !== null ? `${Math.round(gpuUtil()!)}%` : "unavailable"}`}
              class={cx(styles.matrixCell, styles.matrixCellLeft)}
            >
              <row class={styles.bandHeaderRow}>
                <ShellIcon name="gpu" size={16} color={primary} />
                <text
                  testId="sysmon-gpu-value"
                  data-tabular="true"
                  class={styles.matrixValue}
                  data-accent={gpuUtil() !== null ? "true" : "false"}
                >
                  {gpuUtil() !== null ? `${Math.round(gpuUtil()!)}%` : "—"}
                </text>
              </row>
              <row ariaHidden class={styles.miniBarTrack}>
                <Show when={(gpuUtil() ?? 0) > 0.5}>
                  <box
                    data-percent-fill="true"
                    class={styles.miniBarPrimary}
                    style={{ width: `${(gpuUtil() ?? 0).toFixed(1)}%` }}
                  />
                </Show>
              </row>
              <row class={styles.matrixDetailRow}>
                <row
                  testId="sysmon-gpu-vram"
                  ariaLabel={`GPU VRAM ${gpuVramLabel()}`}
                  class={styles.detailChip}
                >
                  <ShellIcon name="layers" size={12} color={muted} />
                  <text data-tabular="true" class={cx(styles.clipped, styles.detailText)}>
                    {gpuVramLabel()}
                  </text>
                </row>
                <row
                  testId="sysmon-gpu-temp"
                  ariaLabel={`GPU temperature ${gpuTempLabel()}`}
                  class={styles.detailChipEnd}
                >
                  <ShellIcon name="thermometer" size={12} color={muted} />
                  <text data-tabular="true" class={styles.detailText}>
                    {gpuTempLabel()}
                  </text>
                </row>
              </row>
            </column>

            <column
              testId="sysmon-tile-thermal"
              ariaLabel={`Thermal ${headlineTemp() !== null ? `${headlineTemp()}°C` : "unavailable"}`}
              class={cx(styles.matrixCell, styles.matrixCellRight)}
            >
              <row class={styles.bandHeaderRow}>
                <ShellIcon name="thermometer" size={16} color={primary} />
                <text testId="sysmon-thermal-value" data-tabular="true" class={styles.matrixValue}>
                  {headlineTemp() !== null ? `${headlineTemp()}°C` : "—"}
                </text>
              </row>
              <row ariaHidden class={styles.miniBarTrack}>
                <Show when={thermalBarPercent() > 0.5}>
                  <box
                    data-percent-fill="true"
                    class={styles.miniBarTertiary}
                    style={{ width: `${thermalBarPercent().toFixed(1)}%` }}
                  />
                </Show>
              </row>
              <row class={styles.matrixDetailRow}>
                <row
                  testId="sysmon-thermal-sensor-1"
                  ariaLabel={
                    sensorPrimary()
                      ? `${sensorPrimary()!.label} temperature ${sensorPrimary()!.tempC}°`
                      : "Primary thermal sensor unavailable"
                  }
                  class={styles.detailChip}
                >
                  <ShellIcon name={sensorPrimary()?.icon ?? "cpu"} size={12} color={muted} />
                  <text data-tabular="true" class={styles.detailText}>
                    {sensorPrimary() ? `${sensorPrimary()!.tempC}°` : "—"}
                  </text>
                </row>
                <row
                  testId="sysmon-thermal-sensor-2"
                  ariaLabel={
                    sensorSecondary()
                      ? `${sensorSecondary()!.label} temperature ${sensorSecondary()!.tempC}°`
                      : "Secondary thermal sensor unavailable"
                  }
                  class={styles.detailChipEnd}
                >
                  <ShellIcon name={sensorSecondary()?.icon ?? "storage"} size={12} color={muted} />
                  <text data-tabular="true" class={styles.detailText}>
                    {sensorSecondary() ? `${sensorSecondary()!.tempC}°` : "—"}
                  </text>
                </row>
              </row>
            </column>
          </row>

          <row class={cx(styles.matrixRow, styles.matrixRowBottom)}>
            <column
              testId="sysmon-tile-network"
              ariaLabel={`Network receive ${netRxLabel()}, transmit ${netTxLabel()}`}
              class={cx(styles.matrixCell, styles.matrixCellLeft)}
            >
              <row class={styles.bandHeaderRow}>
                <ShellIcon name="ethernet" size={16} color={primary} />
                <text
                  testId="sysmon-net-rx"
                  ariaLabel={`Network download ${netRxLabel()}`}
                  data-tabular="true"
                  class={cx(styles.clipped, styles.matrixRate)}
                  data-accent={netDisplay()?.rxBytesPerSec != null ? "true" : "false"}
                >
                  {netRxLabel()}
                </text>
              </row>
              <row class={styles.matrixDetailRow}>
                <text
                  testId="sysmon-net-tx"
                  ariaLabel={`Network upload ${netTxLabel()}`}
                  data-tabular="true"
                  class={cx(styles.clipped, styles.detailText)}
                >
                  {netTxLabel()}
                </text>
                <text
                  testId="sysmon-net-iface"
                  ariaLabel={`Network interface ${netIfaceLabel()}`}
                  class={cx(styles.clipped, styles.detailIface)}
                >
                  {netIfaceLabel()}
                </text>
              </row>
            </column>

            <column
              testId="sysmon-tile-disk"
              ariaLabel={`Disk read ${diskReadLabel()}, write ${diskWriteLabel()}`}
              class={cx(styles.matrixCell, styles.matrixCellRight)}
            >
              <row class={styles.bandHeaderRow}>
                <ShellIcon name="storage" size={16} color={primary} />
                <text
                  testId="sysmon-disk-read"
                  ariaLabel={`Disk read ${diskReadLabel()}`}
                  data-tabular="true"
                  class={cx(styles.clipped, styles.matrixRate)}
                >
                  {diskReadLabel()}
                </text>
              </row>
              <row class={styles.matrixDetailRow}>
                <text
                  testId="sysmon-disk-write"
                  ariaLabel={`Disk write ${diskWriteLabel()}`}
                  data-tabular="true"
                  class={cx(styles.clipped, styles.detailText)}
                >
                  {diskWriteLabel()}
                </text>
                <row
                  testId="sysmon-disk-usage"
                  ariaLabel={`Root disk usage ${diskRootPercentLabel()}`}
                  class={styles.detailChipEnd}
                >
                  <ShellIcon name="folder" size={12} color={muted} />
                  <text data-tabular="true" class={styles.detailText}>
                    {diskRootPercentLabel()}
                  </text>
                </row>
              </row>
            </column>
          </row>
        </column>
      </column>
    </scroll>
  );
}
