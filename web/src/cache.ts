import type { EntityDetail, GraphPayload, PathPayload, RelatedRow } from "../../shared/types";

export type GraphGrowth = {
  extra: GraphPayload;
  exhausted: Set<string>;
  /** Nodes removed from this neighborhood. Anything that then cannot reach a seed leaves with them. */
  removed: Set<string>;
};

export const EMPTY_GROWTH: GraphGrowth = {
  extra: { nodes: [], links: [] },
  exhausted: new Set(),
  removed: new Set(),
};

export type ExploreCacheEntry = {
  rows: RelatedRow[];
  graph: GraphPayload;
  growth: GraphGrowth;
};

export function createLru<T>(limit: number) {
  const map = new Map<string, T>();
  return {
    get(key: string): T | undefined {
      const value = map.get(key);
      if (value === undefined) return undefined;
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key: string, value: T) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
  };
}

export const exploreCache = createLru<ExploreCacheEntry>(24);
export const pathCache = createLru<PathPayload>(24);

const details = new Map<string, EntityDetail>();

export function cachedDetail(key: string) {
  return details.get(key);
}

export function storeDetail(key: string, detail: EntityDetail) {
  details.set(key, detail);
}
