import { createMemo, cx } from "@hewel/zgui";
import { THROUGHPUT_SCALE_FLOOR_BPS } from "../../charts.ts";
import { DualLineChart } from "../../charts/TelemetryCharts.tsx";
import { ShellIcon, type ShellIconName } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  computeMemoryBreakdown,
  formatRateBytesPerSec,
  selectHeadlineTempCelsius,
  selectNetworkDisplay,
  selectPrimaryGpu,
  selectTelemetryHistoryWindow,
} from "../../topics.ts";
import styles from "./Widgets.module.css";

function Metric(props: {
  readonly icon: ShellIconName;
  readonly label: string;
  readonly value: number | null | undefined;
  readonly unit: string;
  readonly accent?: string;
}) {
  const value = () =>
    props.value != null && Number.isFinite(props.value)
      ? `${Math.round(props.value)}${props.unit}`
      : "—";
  return (
    <row class={styles.inline} ariaLabel={`${props.label}: ${value()}`}>
      <ShellIcon name={props.icon} size={14} color={props.accent ?? "var(--widget-muted)"} />
      <text class={cx("zs-widget-metric", styles.metric)} data-tabular="true">
        {value()}
      </text>
    </row>
  );
}

function rate(value: number | null | undefined) {
  return value == null || !Number.isFinite(value) ? "—" : formatRateBytesPerSec(value);
}

// Place 0–100% inside the shared chart's first scale rung to keep a fixed utilization axis.
function utilizationSeries(samples: readonly (number | null)[] | undefined) {
  return samples?.map((value) =>
    value === null ? null : (Math.min(100, Math.max(0, value)) / 100) * THROUGHPUT_SCALE_FLOOR_BPS,
  );
}

export function SystemTelemetry() {
  const { telemetry } = useShellStore();
  const snap = telemetry.data;
  const memory = createMemo(() => computeMemoryBreakdown(snap()?.memory));
  const gpu = createMemo(() => selectPrimaryGpu(snap()?.gpus));
  const history = createMemo(() => selectTelemetryHistoryWindow(snap(), "60s"));
  const cpuSeries = createMemo(() => utilizationSeries(history()?.cpu_percent));
  const ramSeries = createMemo(() => utilizationSeries(history()?.memory_percent));
  const net = createMemo(() => selectNetworkDisplay(snap()?.network, history()));
  return (
    <column class={styles.stack}>
      <row class={cx("zs-widget-header", styles.between)} ariaLabel="System telemetry">
        <Metric
          icon="cpu"
          label="CPU"
          value={snap()?.cpu_usage_percent}
          unit="%"
          accent="var(--color-primary)"
        />
        <Metric
          icon="memory"
          label="RAM"
          value={memory()?.usedPercent}
          unit="%"
          accent="var(--color-tertiary)"
        />
        <Metric icon="gpu" label="GPU" value={gpu()?.utilization_percent} unit="%" />
        <Metric
          icon="thermometer"
          label="Temperature"
          value={selectHeadlineTempCelsius(snap())}
          unit="°C"
        />
      </row>
      <box class={styles.chart} role="group" ariaLabel="CPU and RAM history">
        <DualLineChart
          testId="widget-telemetry-history"
          primarySeries={cpuSeries()}
          secondarySeries={ramSeries()}
          primaryColor="var(--color-primary)"
          secondaryColor="var(--color-tertiary)"
          bucketSeconds={history()?.bucket_seconds}
          latestBucketId={history()?.latest_bucket_id}
          revision={telemetry.revision()}
          sourceBaseline={telemetry.sourceBaseline()}
          emptyLabel="No telemetry history"
        />
      </box>
      <row class={styles.between}>
        <text class={styles.rate} data-tabular="true">
          Net {rate(net()?.rxBytesPerSec)} / {rate(net()?.txBytesPerSec)}
        </text>
        <text class={styles.rate} data-tabular="true">
          Disk {rate(snap()?.storage?.read_bytes_per_sec)} /{" "}
          {rate(snap()?.storage?.write_bytes_per_sec)}
        </text>
      </row>
    </column>
  );
}
