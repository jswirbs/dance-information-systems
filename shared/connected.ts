/** Nodes reachable from a seed. With no seed in the set, the graph is returned unchanged. */
export function keepSeedComponent<N extends { id: string; seed: boolean }, L extends { source: string; target: string }>(
  nodes: N[],
  links: L[],
): { nodes: N[]; links: L[] } {
  if (!nodes.some((node) => node.seed)) return { nodes, links };
  const adjacent = new Map<string, string[]>();
  for (const node of nodes) adjacent.set(node.id, []);
  const present = new Set(adjacent.keys());
  const attached: L[] = [];
  for (const link of links) {
    if (!present.has(link.source) || !present.has(link.target) || link.source === link.target) continue;
    adjacent.get(link.source)?.push(link.target);
    adjacent.get(link.target)?.push(link.source);
    attached.push(link);
  }
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const node of nodes) {
    if (!node.seed || seen.has(node.id)) continue;
    seen.add(node.id);
    queue.push(node.id);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index];
    if (id == null) continue;
    for (const next of adjacent.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return {
    nodes: nodes.filter((node) => seen.has(node.id)),
    links: attached.filter((link) => seen.has(link.source) && seen.has(link.target)),
  };
}
