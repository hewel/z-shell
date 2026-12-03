import { afterEach, describe, expect, test } from "bun:test";
import { requestActivationToken } from "@hewel/zgui";
import {
  launcherActivationAppId,
  mintActivationToken,
  notificationActivationAppId,
  sanitizeActivationAppId,
  withActivationToken,
} from "../src/activation.ts";

interface MockShell {
  readonly calls: Array<{ readonly appId?: string | undefined } | undefined>;
  nextResult: () => Promise<string | null>;
}

function installMockZguiShell(): {
  readonly shell: MockShell;
  readonly restore: () => void;
} {
  const host = globalThis as Record<string, unknown>;
  const prevShell = host.__zguiShell;
  const calls: Array<{ readonly appId?: string | undefined } | undefined> = [];
  const shell: MockShell = {
    calls,
    nextResult: () => Promise.resolve("wayland-token-1"),
  };
  host.__zguiShell = {
    requestActivationToken(options?: { readonly appId?: string | undefined }) {
      calls.push(options);
      return shell.nextResult();
    },
  };
  return {
    shell,
    restore() {
      if (prevShell === undefined) {
        delete host.__zguiShell;
      } else {
        host.__zguiShell = prevShell;
      }
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("sanitizeActivationAppId", () => {
  test("strips trailing .desktop while preserving reverse-DNS case and rejects empty values", () => {
    expect(sanitizeActivationAppId("org.gnome.Nautilus.desktop")).toBe("org.gnome.Nautilus");
    expect(sanitizeActivationAppId("org.mozilla.firefox.DESKTOP")).toBe("org.mozilla.firefox");
    expect(sanitizeActivationAppId("org.kde.dolphin")).toBe("org.kde.dolphin");
    expect(sanitizeActivationAppId("org.telegram.desktop.desktop")).toBe("org.telegram.desktop");

    for (const empty of [undefined, null, "", "   ", ".desktop", "   .desktop"]) {
      expect(sanitizeActivationAppId(empty)).toBeUndefined();
    }
  });

  test("rejects control chars, unpaired surrogates, and >256 UTF-8 byte appIds so requestActivationToken never throws", () => {
    const { restore } = installMockZguiShell();
    cleanups.push(restore);

    const exact256Ascii = "a".repeat(256);
    const over257Ascii = "a".repeat(257);
    const exact256TwoByte = "é".repeat(128);
    const over258TwoByte = "é".repeat(129);
    const exact256FourByte = "🚀".repeat(64);
    const over260FourByte = "🚀".repeat(65);

    expect(sanitizeActivationAppId(`${exact256Ascii}.desktop`)).toBe(exact256Ascii);
    expect(sanitizeActivationAppId(`${over257Ascii}.desktop`)).toBeUndefined();

    const hostileInputs = [
      "org.foo\x00bar",
      "org.foo\tbar",
      "org.foo\nbar.desktop",
      "org.foo\rbar",
      "org.foo\x1fbar",
      "org.foo\x7fbar",
      "org.foo\x80bar",
      "org.foo\x9fbar",
      "evil\n.desktop",
      "unpaired-\uD800-high",
      "unpaired-\uDC00-low",
      over257Ascii,
      over258TwoByte,
      over260FourByte,
      "",
      ".desktop",
    ];
    for (const candidate of hostileInputs) {
      const sanitized = sanitizeActivationAppId(candidate);
      expect(sanitized).toBeUndefined();
      expect(() =>
        requestActivationToken(sanitized ? { appId: sanitized } : undefined),
      ).not.toThrow();
    }

    for (const valid of [
      exact256Ascii,
      exact256TwoByte,
      exact256FourByte,
      "org.gnome.Nautilus.desktop",
    ]) {
      const sanitized = sanitizeActivationAppId(valid);
      expect(sanitized).toBeDefined();
      expect(() => requestActivationToken({ appId: sanitized })).not.toThrow();
    }
  });
});

describe("domain appId selectors", () => {
  test("notificationActivationAppId uses only desktop_entry and launcherActivationAppId scopes to desktop provider", () => {
    expect(
      notificationActivationAppId({
        app_name: "Mozilla Firefox",
        desktop_entry: "org.mozilla.firefox.desktop",
      }),
    ).toBe("org.mozilla.firefox");
    expect(
      notificationActivationAppId({ app_name: "Discord Desktop", desktop_entry: null }),
    ).toBeUndefined();
    expect(notificationActivationAppId({ app_name: "Signal" })).toBeUndefined();

    expect(launcherActivationAppId({ provider_id: "desktop", item_id: "Alacritty.desktop" })).toBe(
      "Alacritty",
    );
    expect(
      launcherActivationAppId({
        provider_id: "plugin:window-switcher",
        item_id: "Alacritty.desktop",
      }),
    ).toBeUndefined();
  });
});

describe("mintActivationToken and withActivationToken", () => {
  test("invokes requestActivationToken synchronously before await and normalizes null/rejected tokens", async () => {
    const { shell, restore } = installMockZguiShell();
    cleanups.push(restore);

    let resolvePending!: (token: string | null) => void;
    shell.nextResult = () =>
      new Promise<string | null>((resolve) => {
        resolvePending = resolve;
      });

    // Must mint synchronously inside the input gesture before returning a Promise.
    const pending = mintActivationToken("org.gnome.TextEditor.desktop");
    expect(shell.calls).toEqual([{ appId: "org.gnome.TextEditor" }]);

    resolvePending("xdg-tok-42");
    const resolved = await pending;
    expect(resolved).toBe("xdg-tok-42");
    expect(withActivationToken({ id: "org.gnome.TextEditor.desktop" }, resolved)).toEqual({
      id: "org.gnome.TextEditor.desktop",
      activation_token: "xdg-tok-42",
    });

    shell.nextResult = () => Promise.resolve(null);
    const nullToken = await mintActivationToken();
    expect(shell.calls.at(-1)).toBeUndefined();
    expect(nullToken).toBeUndefined();
    const payloadWithoutToken = withActivationToken({ id: "discord" }, nullToken);
    expect(payloadWithoutToken).toEqual({ id: "discord" });
    expect("activation_token" in payloadWithoutToken).toBe(false);

    shell.nextResult = () => Promise.reject(new Error("compositor disconnected"));
    expect(await mintActivationToken("firefox.desktop")).toBeUndefined();
  });
});
