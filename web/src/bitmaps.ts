// Decoded image bytes, shared by the info panel, the lists, and the graph.
// A url already in this map can be shown at once. A url that arrives through
// onload starts the short reveal clock the graph paints while the picture appears.

import { IMAGE_WAIT_MS } from "./images";

const BITMAP_LIMIT = 24;
// Matches the img-fx reveal duration set on the pixels-organic preset (2.25s).
export const IMAGE_REVEAL_MS = 2250;

const bitmaps = new Map<string, HTMLImageElement | "error">();
const queued = new Set<string>();
const queue: string[] = [];
const askedAt = new Map<string, number>();
const listeners = new Set<() => void>();
const revealStarts = new Map<string, number>();
let active = 0;

export function subscribeBitmaps(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function bitmapOf(url: string): HTMLImageElement | "error" | null {
  return bitmaps.get(url) ?? null;
}

export function revealActive(url: string, now = performance.now()): boolean {
  const start = revealStarts.get(url);
  return start != null && now - start < IMAGE_REVEAL_MS;
}

export function revealAmount(url: string, now = performance.now()): number {
  const start = revealStarts.get(url);
  if (start == null) return 1;
  const t = (now - start) / IMAGE_REVEAL_MS;
  if (t >= 1) {
    revealStarts.delete(url);
    return 1;
  }
  return t;
}

function emit() {
  for (const listener of listeners) listener();
}

export function bitmapSlow(url: string, now = performance.now()): boolean {
  const asked = askedAt.get(url);
  if (asked == null) return false;
  return now - asked >= IMAGE_WAIT_MS;
}

export function requestBitmap(url: string): HTMLImageElement | null {
  const hit = bitmaps.get(url);
  if (hit instanceof HTMLImageElement) return hit;
  if (hit === "error") return null;
  if (!askedAt.has(url)) {
    const asked = performance.now();
    askedAt.set(url, asked);
    window.setTimeout(() => {
      if (bitmaps.get(url) == null) emit();
    }, IMAGE_WAIT_MS);
  }
  if (!queued.has(url)) {
    queued.add(url);
    queue.push(url);
    pumpBitmaps();
  }
  return null;
}

function pumpBitmaps() {
  while (active < BITMAP_LIMIT && queue.length > 0) {
    const url = queue.shift();
    if (!url) break;
    active += 1;
    const image = new Image();
    image.onload = () => {
      bitmaps.set(url, image);
      if (!revealStarts.has(url)) {
        const slow = bitmapSlow(url);
        revealStarts.set(url, slow ? performance.now() - IMAGE_REVEAL_MS : performance.now());
      }
      queued.delete(url);
      active -= 1;
      emit();
      pumpBitmaps();
    };
    image.onerror = () => {
      bitmaps.set(url, "error");
      queued.delete(url);
      active -= 1;
      emit();
      pumpBitmaps();
    };
    image.src = url;
  }
}
