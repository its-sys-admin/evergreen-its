import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import initSource from "../../../public/theme-init.js?raw";

/**
 * The theme is decided twice: public/theme-init.js before the first paint, then theme.ts for
 * the rest of the visit. If they ever disagree the page paints one theme and flips to the
 * other, so every case below runs BOTH and compares them.
 */

const root = document.documentElement;

let saved: Map<string, string>;
let storageBlocked: boolean;
let deviceDark: boolean;
let onDeviceChange: Array<() => void>;

function storageStub() {
  const guard = () => {
    if (storageBlocked) throw new DOMException("blocked", "SecurityError");
  };
  return {
    getItem: (k: string) => (guard(), saved.get(k) ?? null),
    setItem: (k: string, v: string) => (guard(), void saved.set(k, v)),
    removeItem: (k: string) => (guard(), void saved.delete(k)),
  };
}

/** What the first paint shows. */
function firstPaint(): string | null {
  root.removeAttribute("data-theme");
  new Function(initSource)();
  return root.getAttribute("data-theme");
}

/** What the running app shows: a fresh module each time, as a page load would be. */
async function boot() {
  vi.resetModules();
  const theme = await import("../theme");
  theme.startTheme();
  return theme;
}

beforeEach(() => {
  saved = new Map();
  storageBlocked = false;
  deviceDark = false;
  onDeviceChange = [];
  Object.defineProperty(window, "localStorage", { configurable: true, value: storageStub() });
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return deviceDark;
    },
    addEventListener: (_: string, fn: () => void) => onDeviceChange.push(fn),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  root.removeAttribute("data-theme");
});

describe("theme", () => {
  it.each([
    { device: "light", stored: null, blocked: false, want: "light" },
    { device: "dark", stored: null, blocked: false, want: "dark" },
    { device: "dark", stored: "light", blocked: false, want: "light" },
    { device: "light", stored: "dark", blocked: false, want: "dark" },
    { device: "dark", stored: "purple", blocked: false, want: "dark" },
    { device: "dark", stored: null, blocked: true, want: "dark" },
  ])("first paint and app agree: $device device, stored $stored, blocked $blocked", async (c) => {
    deviceDark = c.device === "dark";
    if (c.stored) saved.set("its-theme", c.stored);
    storageBlocked = c.blocked;

    expect(firstPaint()).toBe(c.want);
    const { getTheme } = await boot();
    expect(getTheme()).toBe(c.want);
    expect(root.getAttribute("data-theme")).toBe(c.want);
  });

  it("falls back to light on a browser with no matchMedia", async () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(firstPaint()).toBe("light");
    expect((await boot()).getTheme()).toBe("light");
  });

  it("remembers a choice that differs from the device", async () => {
    const { setTheme } = await boot();
    setTheme("dark");
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(firstPaint()).toBe("dark"); // the next visit
  });

  it("goes back to following the device when you pick the device's own theme", async () => {
    const { setTheme, getTheme } = await boot();
    setTheme("dark");
    setTheme("light");
    expect(saved.has("its-theme")).toBe(false);

    deviceDark = true; // sunset
    onDeviceChange.forEach((fn) => fn());
    expect(getTheme()).toBe("dark");
    expect(root.getAttribute("data-theme")).toBe("dark");
  });

  it("does not follow the device over a deliberate choice", async () => {
    deviceDark = true;
    const { setTheme, getTheme } = await boot();
    setTheme("light");
    onDeviceChange.forEach((fn) => fn());
    expect(getTheme()).toBe("light");
  });

  it("still switches for this visit when storage is blocked", async () => {
    storageBlocked = true;
    const { setTheme } = await boot();
    expect(() => setTheme("dark")).not.toThrow();
    expect(root.getAttribute("data-theme")).toBe("dark");
  });
});
