import type { DesktopWidgetId } from "../../desktop-widget-layout.ts";
import type { ShellIconName } from "../../icons.tsx";

export const WIDGETS = {
  "clock-weather": { label: "Clock & weather", icon: "clock" },
  "now-playing": { label: "Now playing", icon: "musicNote" },
  "system-telemetry": { label: "System telemetry", icon: "pulse" },
  "ai-quota": { label: "AI quota", icon: "gauge" },
  "keep-awake": { label: "Keep awake", icon: "coffee" },
  "calendar-agenda": { label: "Calendar & agenda", icon: "calendar" },
  "quick-tasks": { label: "Quick Tasks", icon: "checklist" },
} as const satisfies Record<DesktopWidgetId, { label: string; icon: ShellIconName }>;
