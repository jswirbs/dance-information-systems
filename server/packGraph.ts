import type { EntityType, GraphNode } from "../shared/types.js";

export type CatalogPiece = {
  type: EntityType;
  id: number;
  name: string;
  year: number | null;
};

/** A label on an artist seed, or an artist on a label seed, plus the release that joins them. */
export type BridgedPiece = {
  node: CatalogPiece;
  release: CatalogPiece;
};

/**
 * One seed's candidates, already ranked.
 * Aliases, then memberships, then bridged peers, then releases by year, then direct ends of a release seed.
 */
export type SeedCatalog = {
  seed: CatalogPiece;
  aliases: CatalogPiece[];
  members: CatalogPiece[];
  bridged: BridgedPiece[];
  releases: CatalogPiece[];
  directs: CatalogPiece[];
};

export function splitShares(total: number, count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(total / count);
  const extra = total % count;
  return Array.from({ length: count }, (_, index) => base + (index < extra ? 1 : 0));
}

/**
 * Fill `cap` with a connected neighborhood. Seeds always stay, even past the cap.
 * A bridged peer is added only together with its release, unless that release is already kept.
 * Groups that do not fit are skipped so a later, cheaper candidate can take the remaining slots.
 */
export function packConnections(catalogs: SeedCatalog[], cap: number): GraphNode[] {
  const nodes = new Map<string, GraphNode>();
  const insert = (piece: CatalogPiece, seed: boolean) => {
    const key = nodeId(piece);
    const existing = nodes.get(key);
    if (existing) {
      existing.seed = existing.seed || seed;
      if (existing.year == null && piece.year != null) existing.year = piece.year;
      return;
    }
    nodes.set(key, {
      id: key,
      entityType: piece.type,
      discogsId: piece.id,
      name: piece.name,
      seed,
      year: piece.year,
    });
  };

  for (const catalog of catalogs) insert(catalog.seed, true);
  const budgets = splitShares(Math.max(0, cap - nodes.size), catalogs.length);

  catalogs.forEach((catalog, index) => {
    let introduced = 0;
    const budget = budgets[index] ?? 0;
    const admit = (pieces: CatalogPiece[]) => {
      const missing: CatalogPiece[] = [];
      const seen = new Set<string>();
      for (const piece of pieces) {
        const key = nodeId(piece);
        if (nodes.has(key) || seen.has(key)) continue;
        seen.add(key);
        missing.push(piece);
      }
      if (missing.length === 0) return;
      if (introduced + missing.length > budget || nodes.size + missing.length > cap) return;
      for (const piece of missing) insert(piece, false);
      introduced += missing.length;
    };

    const groups: CatalogPiece[][] = [
      ...catalog.aliases.map((alias) => [alias]),
      ...catalog.members.map((member) => [member]),
      ...catalog.bridged.map((item) => [item.node, item.release]),
      ...catalog.releases.map((release) => [release]),
      ...catalog.directs.map((direct) => [direct]),
    ];
    for (const group of groups) {
      if (introduced >= budget || nodes.size >= cap) break;
      admit(group);
    }
  });

  return [...nodes.values()];
}

/**
 * The expand button draws these catalog neighbors. True when every one of them
 * is already packed and the fetch itself was not cut off by its limit.
 */
export function seedFullyPacked(catalog: SeedCatalog, packed: Set<string>, fetchedLimit: number): boolean {
  const neighbors = [...catalog.bridged.map((item) => item.node), ...catalog.releases, ...catalog.directs];
  if (neighbors.some((piece) => !packed.has(`${piece.type}:${piece.id}`))) return false;
  if (catalog.bridged.length >= fetchedLimit || catalog.releases.length >= fetchedLimit) return false;
  return true;
}

function nodeId(piece: CatalogPiece): string {
  return `${piece.type}:${piece.id}`;
}
