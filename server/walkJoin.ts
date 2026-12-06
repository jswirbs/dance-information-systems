import type { EntityType, GraphLinkKind } from "../shared/types.js";

/** Join shortest-path segments that meet on the same node. */

export type WalkNodeRef = { type: EntityType; id: number };

export type WalkLink<N extends WalkNodeRef> = {
  source: N;
  target: N;
  kind: GraphLinkKind;
  startId: number | null;
};

export type Walk<N extends WalkNodeRef = WalkNodeRef> = {
  nodes: N[];
  links: WalkLink<N>[];
};

export function joinWalks<N extends WalkNodeRef>(segments: Array<Walk<N>>): Walk<N> | null {
  if (segments.length === 0) return null;
  const nodes = [...segments[0]!.nodes];
  const links = [...segments[0]!.links];
  for (const segment of segments.slice(1)) {
    const joint = nodes[nodes.length - 1];
    const head = segment.nodes[0];
    if (!joint || !head || keyOf(joint) !== keyOf(head)) return null;
    const seen = new Set(nodes.map(keyOf));
    for (const node of segment.nodes.slice(1)) {
      if (seen.has(keyOf(node))) return null;
      nodes.push(node);
    }
    links.push(...segment.links);
  }
  const seen = new Set<string>();
  for (const node of nodes) {
    const key = keyOf(node);
    if (seen.has(key)) return null;
    seen.add(key);
  }
  return { nodes, links };
}

function keyOf(node: WalkNodeRef): string {
  return `${node.type}:${node.id}`;
}
