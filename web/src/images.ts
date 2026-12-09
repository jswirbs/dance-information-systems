import type { EntityType, ImageNodeResult, ImageRequestNode } from "../../shared/types";
import { api } from "./api";

const listeners = new Set<(items: ImageNodeResult[]) => void>();
const reported = new Map<string, { url: string; tries: number }>();
const pendingCount = new Map<string, number>();
const pendingSince = new Map<string, number>();
const pendingListeners = new Set<() => void>();
// A fetch that is still unresolved after this stops looking like a loader.
export const IMAGE_WAIT_MS = 4000;

export type { ImageRequestNode };

export function onImages(listener: (items: ImageNodeResult[]) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function requestImages(nodes: ImageRequestNode[], signal: AbortSignal, priority = false): Promise<void> {
  return poll(nodes, signal, priority);
}

/** One refetch after a hotlinked file 404s. A second failure of the same URL stops. */
export function reportBrokenImage(type: EntityType, id: number, url: string): void {
  const key = `${type}:${id}`;
  const prior = reported.get(key);
  if (prior?.url === url || (prior?.tries ?? 0) >= 2) return;
  reported.set(key, { url, tries: (prior?.tries ?? 0) + 1 });
  const signal = new AbortController().signal;
  void poll([{ type, id, failed: true }], signal);
}

async function poll(nodes: ImageRequestNode[], signal: AbortSignal, priority = false): Promise<void> {
  let pending = nodes;
  const shown = new Set<string>();
  let first = true;
  try {
    while (pending.length > 0) {
      if (signal.aborted) return;
      let images: ImageNodeResult[] = [];
      try {
        images = (await api.images(pending, first && priority)).images;
      } catch {
        return;
      }
      first = false;
      if (signal.aborted) return;
      if (images.length > 0) {
        for (const listener of listeners) listener(images);
      }
      const still: ImageRequestNode[] = [];
      const show: string[] = [];
      const hide: string[] = [];
      for (const item of images) {
        const key = imageKey(item.type, item.id);
        // `limited` keeps polling so a queued fetch can still land, without a loader.
        if (item.status === "pending" || item.status === "limited") still.push({ type: item.type, id: item.id });
        if (item.status === "pending") {
          if (!shown.has(key)) {
            shown.add(key);
            show.push(key);
          }
          continue;
        }
        if (shown.delete(key)) hide.push(key);
      }
      if (show.length > 0) bumpPending(show, 1);
      if (hide.length > 0) bumpPending(hide, -1);
      pending = still;
      if (pending.length === 0) return;
      await sleep(300, signal);
    }
  } finally {
    if (shown.size > 0) bumpPending([...shown], -1);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      resolve();
    }
  });
}

export function imageKey(type: EntityType, id: number): string {
  return `${type}:${id}`;
}

export function subscribeImagePending(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => pendingListeners.delete(listener);
}

export function isImagePending(type: EntityType, id: number): boolean {
  const key = imageKey(type, id);
  if (!pendingCount.has(key)) return false;
  const since = pendingSince.get(key) ?? 0;
  return performance.now() - since < IMAGE_WAIT_MS;
}

function bumpPending(keys: string[], delta: number) {
  let changed = false;
  for (const key of keys) {
    const next = (pendingCount.get(key) ?? 0) + delta;
    if (next <= 0) {
      if (pendingCount.delete(key)) changed = true;
      pendingSince.delete(key);
    } else if (!pendingCount.has(key)) {
      pendingCount.set(key, next);
      const since = performance.now();
      pendingSince.set(key, since);
      changed = true;
      window.setTimeout(() => {
        if (pendingSince.get(key) === since) {
          for (const listener of pendingListeners) listener();
        }
      }, IMAGE_WAIT_MS);
    } else {
      pendingCount.set(key, next);
    }
  }
  if (changed) {
    for (const listener of pendingListeners) listener();
  }
}

export function settledStatus(status: ImageNodeResult["status"]): boolean {
  return status === "ready" || status === "miss" || status === "unavailable";
}
