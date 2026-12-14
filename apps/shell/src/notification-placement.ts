import type { NativeWindowRect } from "@hewel/zgui";
import {
  POPOVER_SHADOW_INSETS,
  groupNotificationPopups,
  type NotificationFullscreenPolicy,
  type NotificationItem,
  type NotificationPopupGroup,
  type NotificationPosition,
  type ResolvedBarLayout,
} from "./topics.ts";

export const TOAST_CARD_WIDTH = 360;
export const TOAST_SURFACE_WIDTH =
  TOAST_CARD_WIDTH + POPOVER_SHADOW_INSETS.left + POPOVER_SHADOW_INSETS.right;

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

export interface ToastPlacement {
  readonly horizontal: "left" | "right";
  readonly origin: "left" | "center" | "right";
  readonly vertical: "top" | "bottom";
  readonly horizontalMargin: number;
  readonly verticalMargin: number;
  readonly width: number;
  readonly availableHeight: number;
}

export function notificationPlacement(
  size: { width: number; height: number },
  bar: ResolvedBarLayout,
  clock?: NativeWindowRect,
  position: NotificationPosition = "clock",
): ToastPlacement {
  if (position !== "clock") {
    // The layer ignores exclusive zones. Place its drawable area clear of the bar ourselves.
    const barLeft = bar.position === "left" ? Math.min(bar.exclusiveZone, size.width - 1) : 0;
    const barRight = bar.position === "right" ? Math.min(bar.exclusiveZone, size.width - 1) : 0;
    const barTop = bar.position === "top" ? Math.min(bar.exclusiveZone, size.height - 1) : 0;
    const width = Math.min(TOAST_SURFACE_WIDTH, size.width - barLeft - barRight);
    const bottom = position.startsWith("bottom-");
    const right = position.endsWith("-right");
    const horizontalMargin = right
      ? barRight
      : position.endsWith("-left")
        ? barLeft
        : Math.max(
            barLeft,
            Math.min(size.width - barRight - width, Math.round((size.width - width) / 2)),
          );
    return {
      horizontal: right ? "right" : "left",
      origin: right ? "right" : position.endsWith("-left") ? "left" : "center",
      vertical: bottom ? "bottom" : "top",
      horizontalMargin,
      verticalMargin: bottom ? 0 : barTop,
      width,
      availableHeight: Math.max(1, size.height - barTop - 8),
    };
  }

  const width = Math.min(TOAST_SURFACE_WIDTH, size.width);
  if (!clock || clock.width <= 0 || clock.height <= 0) {
    return {
      horizontal: "left",
      origin: "right",
      vertical: "top",
      horizontalMargin: size.width - width,
      verticalMargin: 0,
      width,
      availableHeight: Math.max(1, size.height - 8),
    };
  }
  // The clock rectangle is local to its bar surface; layer margins are output-relative.
  // Align the visible card, not the transparent shadow padding around the toast list.
  const beside = bar.exclusiveZone + (bar.style === "docked" ? 10 : 12);
  const x =
    bar.position === "top"
      ? bar.margin.left + clock.x + clock.width / 2 - width / 2
      : bar.position === "left"
        ? beside - POPOVER_SHADOW_INSETS.left
        : size.width - width - beside + POPOVER_SHADOW_INSETS.right;
  const y =
    bar.position === "top"
      ? beside - POPOVER_SHADOW_INSETS.top
      : bar.margin.top + clock.y - POPOVER_SHADOW_INSETS.top;
  const top = Math.round(Math.max(0, Math.min(size.height - 240, y)));
  return {
    horizontal: "left",
    origin: bar.position === "top" ? "center" : bar.position,
    vertical: "top",
    horizontalMargin: Math.round(Math.max(0, Math.min(size.width - width, x))),
    verticalMargin: top,
    width,
    availableHeight: Math.max(1, size.height - top - 8),
  };
}
