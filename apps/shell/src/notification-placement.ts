import type { NativeWindowRect } from "@hewel/zgui";
import {
  groupNotificationPopups,
  type NotificationFullscreenPolicy,
  type NotificationItem,
  type NotificationPopupGroup,
  type ResolvedBarLayout,
} from "./topics.ts";

export function notificationDecks(
  popups: readonly NotificationItem[],
  policy: NotificationFullscreenPolicy,
): {
  regular: readonly NotificationPopupGroup[];
  layer: "top" | "overlay";
  critical: readonly NotificationPopupGroup[];
} {
  if (policy !== "critical") {
    return {
      layer: policy === "all" ? "overlay" : "top",
      regular: groupNotificationPopups(popups).groups,
      critical: [],
    };
  }
  // Partition before grouping: a normal update must not ride its app's critical alert over fullscreen.
  const urgent: NotificationItem[] = [];
  const normal: NotificationItem[] = [];
  for (const popup of popups) (popup.urgency === 2 ? urgent : normal).push(popup);
  const critical = groupNotificationPopups(urgent).groups;
  return {
    layer: "top",
    regular: groupNotificationPopups(normal, 3 - critical.length).groups,
    critical,
  };
}

/** The clock rectangle is local to its bar surface; layer margins are relative to the output. */
export function notificationPlacement(
  size: { width: number; height: number },
  bar: ResolvedBarLayout,
  clock?: NativeWindowRect,
) {
  const width = Math.min(396, size.width);
  if (!clock || clock.width <= 0 || clock.height <= 0) {
    return { left: size.width - width, top: 0, width, height: size.height };
  }
  // Align the visible card, not the transparent shadow padding around the toast list.
  const beside = bar.exclusiveZone + (bar.style === "docked" ? 10 : 12);
  const x =
    bar.position === "top"
      ? bar.margin.left + clock.x + clock.width / 2 - width / 2
      : bar.position === "left"
        ? beside - 22
        : size.width - width - beside + 14;
  const y = bar.position === "top" ? beside - 12 : bar.margin.top + clock.y - 12;
  return {
    left: Math.round(Math.max(0, Math.min(size.width - width, x))),
    top: Math.round(Math.max(0, Math.min(size.height - 240, y))),
    width,
    height: size.height,
  };
}
