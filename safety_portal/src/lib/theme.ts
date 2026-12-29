import { useSyncExternalStore } from "react";

/**
 * The colour theme: light, dark, or whatever the device says.
 *
 * There is one switch in the header and it only ever offers the OTHER theme. Choosing the
 * theme the device is already set to clears the override instead of storing it, so the app
 * goes back to following the device; choosing the opposite one is remembered. That gives the
 * two things people need — "it follows my phone" and "it's too bright out here, give me the
 * light one" — without a third "System" state to explain.
 *
 * public/theme-init.js applies the same rule before the first paint. Keep the two in step;
 * __tests__/theme.test.ts fails if they disagree.
 */
export type Theme = "light" | "dark";

const STORAGE_KEY = "its-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

function readSaved(): Theme | null {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null; // storage blocked (private browsing, locked-down profile)
  }
}

/** Kept in memory too, so the switch still works for this visit when storage is blocked. */
let override: Theme | null = null;
const listeners = new Set<() => void>();

function deviceTheme(): Theme {
  return typeof window.matchMedia === "function" && window.matchMedia(DARK_QUERY).matches
    ? "dark"
    : "light";
}

export function getTheme(): Theme {
  return override ?? deviceTheme();
}

function apply(): void {
  document.documentElement.setAttribute("data-theme", getTheme());
  listeners.forEach((l) => l());
}

export function setTheme(next: Theme): void {
  override = next === deviceTheme() ? null : next;
  try {
    if (override) window.localStorage.setItem(STORAGE_KEY, override);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not saved, but `override` holds it until the tab closes.
  }
  apply();
}

/** Called once from main.tsx. */
export function startTheme(): void {
  override = readSaved();
  apply();
  if (typeof window.matchMedia === "function") {
    // Optional call: Safari before 14 has matchMedia but no addEventListener on it.
    window.matchMedia(DARK_QUERY).addEventListener?.("change", apply);
  }
  // Another tab changed it.
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY && e.key !== null) return;
    override = readSaved();
    apply();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, getTheme);
}
