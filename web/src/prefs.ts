import { useCallback, useSyncExternalStore } from "react";

const LAYOUT_KEY = "dis-graph-layout";
const LEGACY_LAYOUT_KEY = "graph-explore-layout";

const values = new Map<string, unknown>();
const listeners = new Map<string, Set<() => void>>();

let storageBound = false;

function bindStorage() {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  window.addEventListener("storage", (event) => {
    if (!event.key) return;
    values.delete(event.key);
    const subs = listeners.get(event.key);
    if (!subs) return;
    for (const listener of subs) listener();
  });
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key: string, raw: string) {
  try {
    localStorage.setItem(key, raw);
  } catch {
    // Preference is optional.
  }
}

function notify(key: string) {
  const subs = listeners.get(key);
  if (!subs) return;
  for (const listener of subs) listener();
}

/** Copy the old tab-scoped layout once, so a layout chosen before this key existed survives a new session. */
function migrateLayout() {
  if (typeof window === "undefined") return;
  try {
    if (localStorage.getItem(LAYOUT_KEY) != null) return;
    const legacy = sessionStorage.getItem(LEGACY_LAYOUT_KEY);
    const mapped = legacy === "force" ? "proximity" : legacy;
    if (mapped === "rings" || mapped === "proximity") localStorage.setItem(LAYOUT_KEY, mapped);
  } catch {
    // Preference is optional.
  }
}

migrateLayout();

export function usePref<T>(
  key: string,
  fallback: T,
  parse: (raw: string) => T | null,
  serialize: (value: T) => string,
): [T, (next: T | ((current: T) => T)) => void] {
  bindStorage();

  const subscribe = useCallback((listener: () => void) => {
    let subs = listeners.get(key);
    if (!subs) {
      subs = new Set();
      listeners.set(key, subs);
    }
    subs.add(listener);
    return () => subs.delete(listener);
  }, [key]);

  const getSnapshot = useCallback(() => {
    if (values.has(key)) return values.get(key) as T;
    const raw = readRaw(key);
    const parsed = raw == null ? null : parse(raw);
    const value = parsed ?? fallback;
    values.set(key, value);
    return value;
  }, [key, fallback, parse]);

  const value = useSyncExternalStore(subscribe, getSnapshot, () => fallback);

  const setValue = useCallback(
    (next: T | ((current: T) => T)) => {
      const current = values.has(key) ? (values.get(key) as T) : fallback;
      const resolved = typeof next === "function" ? (next as (current: T) => T)(current) : next;
      values.set(key, resolved);
      writeRaw(key, serialize(resolved));
      notify(key);
    },
    [key, fallback, serialize],
  );

  return [value, setValue];
}

export function parseThemeName(raw: string): "light" | "dark" | null {
  return raw === "light" || raw === "dark" ? raw : null;
}

export function parseOptionalBool(raw: string): boolean | null {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
}

export function serializeOptionalBool(value: boolean | null): string {
  return value == null ? "" : String(value);
}
