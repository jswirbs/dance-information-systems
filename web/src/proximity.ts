// A seed, its only neighbor, and that neighbor's only other node.
// Centering a pinned seed with two free nodes parks those nodes on opposite sides of the seed,
// so the two edges lie on one line. The seed is already pinned, so this chain skips that pull
// and the far node is seated past its neighbor instead.

type ChainNode = { id: string; seed?: boolean };
type ChainEnd = string | { id: string };
type ChainLink = { source: ChainEnd; target: ChainEnd };

export function openSeedChain<N extends ChainNode>(nodes: N[], links: ChainLink[]): { seed: N; mid: N; outer: N } | null {
  if (nodes.length !== 3) return null;
  const seeds = nodes.filter((node) => node.seed);
  if (seeds.length !== 1) return null;
  const seed = seeds[0];
  if (!seed) return null;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const neighbors = new Map<string, Set<string>>();
  for (const node of nodes) neighbors.set(node.id, new Set());
  for (const link of links) {
    const a = endId(link.source);
    const b = endId(link.target);
    if (a === b || !neighbors.has(a) || !neighbors.has(b)) continue;
    neighbors.get(a)?.add(b);
    neighbors.get(b)?.add(a);
  }
  const seedNeighbors = neighbors.get(seed.id);
  if (!seedNeighbors || seedNeighbors.size !== 1) return null;
  const midId = [...seedNeighbors][0];
  const mid = midId ? byId.get(midId) : undefined;
  const midNeighbors = midId ? neighbors.get(midId) : undefined;
  if (!mid || !midNeighbors || midNeighbors.size !== 2) return null;
  let outerId = "";
  for (const id of midNeighbors) if (id !== seed.id) outerId = id;
  const outer = byId.get(outerId);
  const outerNeighbors = neighbors.get(outerId);
  if (!outer || !outerNeighbors || outerNeighbors.size !== 1) return null;
  return { seed, mid, outer };
}

export function proximityCenterStrength(nodes: ChainNode[], links: ChainLink[]): number {
  return openSeedChain(nodes, links) ? 0 : 1;
}

// A point `gap` past mid, on the ray that leaves the seed through mid.
export function pointPastNeighbor(
  seed: { x?: number; y?: number },
  mid: { x?: number; y?: number },
  gap: number,
): { x: number; y: number } {
  const sx = seed.x ?? 0;
  const sy = seed.y ?? 0;
  const mx = mid.x ?? sx;
  const my = mid.y ?? sy;
  let dx = mx - sx;
  let dy = my - sy;
  let len = Math.hypot(dx, dy);
  if (len < 1) {
    dx = 0;
    dy = -1;
    len = 1;
  }
  return { x: mx + (dx / len) * gap, y: my + (dy / len) * gap };
}

function endId(end: ChainEnd): string {
  return typeof end === "string" ? end : end.id;
}
