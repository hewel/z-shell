import { createSignal, onCleanup } from "@hewel/zgui";
import {
  applyDesktopWidgetEdit,
  type DesktopWidgetEdit,
  type DesktopWidgetsSettings,
} from "../../desktop-widget-layout.ts";
import type { ShellStore } from "../../store.ts";

export function createWidgetEditor(store: ShellStore) {
  const [draft, setDraft] = createSignal<{
    readonly basis: DesktopWidgetsSettings;
    readonly value: DesktopWidgetsSettings;
  }>();
  const [saving, setSaving] = createSignal(false);
  const [failed, setFailed] = createSignal<DesktopWidgetEdit>();
  let mounted = true;
  let pendingWrite = false;
  onCleanup(() => {
    mounted = false;
  });
  const settings = () => {
    const basis = store.desktopWidgetSettings();
    const pending = draft();
    return pending?.basis === basis ? pending.value : basis;
  };

  async function apply(edit: DesktopWidgetEdit) {
    if (pendingWrite) return;
    const current = settings();
    const next = applyDesktopWidgetEdit(current, edit);
    setFailed(undefined);
    if (!next) return;
    // Native controls may fire more than once before Solid applies signal writes.
    pendingWrite = true;
    const basis = store.desktopWidgetSettings();
    setDraft({ basis, value: next.settings });
    setSaving(true);
    const reply = await store.invokeHostResult("settings.patch", next.patch);
    if (!mounted) return;
    pendingWrite = false;
    if (!reply.ok) {
      setDraft({ basis, value: current });
      setFailed(() => edit);
    }
    setSaving(false);
  }

  return { settings, saving, failed, apply, dismiss: () => setFailed(undefined) };
}
