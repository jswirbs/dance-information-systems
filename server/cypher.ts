import type { EntityType } from "../shared/types.js";

export function neoLabel(type: EntityType): "Artist" | "Label" | "Release" {
  if (type === "artist") return "Artist";
  if (type === "label") return "Label";
  return "Release";
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
