import type { EntityType } from "../shared/types.js";

/**
 * A node that can appear as a neighbor or a search hit.
 * Ingest marks placeholder artists `bridge` and placeholder labels `denied`.
 */
export function catalog(alias: string): string {
  return `coalesce(${alias}.bridge, false) = false AND coalesce(${alias}.denied, false) = false`;
}

export function isCatalogNode(flags: { bridge?: unknown; denied?: unknown }): boolean {
  return flags.bridge !== true && flags.denied !== true;
}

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
