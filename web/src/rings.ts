import type { EntityType, GraphLinkKind } from "../../shared/types";

// Each type sits on its own circle. Angles are chosen so a node shares a ray with
// the nodes it connects to, then a fan opens just enough that the dots do not stack.
const RING_ORDER: EntityType[] = ["artist", "label", "release"];
const RING_GAP = 175;
// Just past the collide diameter, so a fan stays put once the simulation starts.
const RING_NODE_GAP = 32;
const RING_PASSES = 10;
const RING_BLEND = 0.5;
// Neighbors inside this arc vote as one cluster. Wider than that, the heaviest side wins.
const CLUSTER_ARC = (Math.PI * 2) / 3;
const CLUSTER_SPREAD = 0.5;

export type RingBody = {
  id: string;
  name: string;
  entityType: EntityType;
  seed: boolean;
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
};

export type RingEnd = string | { id: string };

export type RingLink = {
  source: RingEnd;
  target: RingEnd;
  kind: GraphLinkKind;
  score?: number;
};

type WeightedNeighbor = { id: string; weight: number };
type Anchor = { angle: number; weight: number };

export function scatterRings(nodes: RingBody[], links: RingLink[], focus?: EntityType) {
  const radii = ringRadii(nodes, focus);
  const order = ringOrder(focus).filter((type) => radii.has(type));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const neighbors = adjacency(links);
  for (const type of order) {
    const radius = radii.get(type);
    if (radius == null) continue;
    const ring = nodes.filter((node) => !node.seed && node.entityType === type);
    ring.sort((a, b) => compareGroups(a, b, neighbors, byId));
    placeEven(ring, radius);
  }
  for (let pass = 0; pass < RING_PASSES; pass++) {
    const targets = new Map<string, number>();
    for (const node of nodes) {
      if (node.seed || !radii.has(node.entityType)) continue;
      const target = alignAngle(anchorList(node, neighbors, byId), nodeAngle(node));
      if (target != null) targets.set(node.id, target);
    }
    for (const [id, target] of targets) {
      const node = byId.get(id);
      if (!node) continue;
      const radius = ringRadius(node, radii);
      setOnRing(node, stepToward(nodeAngle(node), target, RING_BLEND), radius);
    }
  }
  // Snap each node into its anchor's fan. A weaker second tie stays with the stronger one,
  // and neighboring fans are pushed apart so their releases cannot interleave.
  seatAll(nodes, neighbors, byId, false);
}

export function ringRadii(nodes: RingBody[], focus?: EntityType): Map<EntityType, number> {
  const present = ringOrder(focus).filter((type) => nodes.some((node) => !node.seed && node.entityType === type));
  const radii = new Map<EntityType, number>();
  present.forEach((type, index) => {
    radii.set(type, (index + 1) * RING_GAP);
  });
  return radii;
}

export function ringRadius(node: RingBody, radii: Map<EntityType, number>): number {
  if (node.seed) return 0;
  return radii.get(node.entityType) ?? RING_GAP;
}

export function seatRingNode(
  node: RingBody,
  nodes: RingBody[],
  links: RingLink[],
  radii: Map<EntityType, number>,
  focus?: EntityType,
): boolean {
  const order = ringOrder(focus).filter((type) => radii.has(type));
  if (!order.includes(node.entityType)) return false;
  const radius = ringRadius(node, radii);
  const byId = new Map(nodes.map((item) => [item.id, item]));
  const neighbors = adjacency(links);
  const taken = nodes.filter((item) => item !== node && item.entityType === node.entityType && onRing(item)).map(nodeAngle);
  const target = alignAngle(anchorList(node, neighbors, byId), onRing(node) ? nodeAngle(node) : taken[0] ?? -Math.PI / 2);
  if (target != null) {
    setOnRing(node, nextFanAngle(target, taken, radius), radius);
    return true;
  }
  if (waitingOnNeighbor(node, neighbors, byId)) return false;
  const key = groupKey(node, neighbors, byId);
  const peers = nodes.filter((item) => item !== node && item.entityType === node.entityType && onRing(item) && groupKey(item, neighbors, byId) === key);
  if (peers.length > 0) {
    const mean = circularMean(peers.map((peer) => ({ angle: nodeAngle(peer), weight: 1 })));
    setOnRing(node, nextFanAngle(mean?.angle ?? nodeAngle(peers[0]), taken, radius), radius);
    return true;
  }
  setOnRing(node, gapCenter(taken), radius);
  return true;
}

export function setOnRing(node: RingBody, angle: number, radius: number) {
  node.x = Math.cos(angle) * radius;
  node.y = Math.sin(angle) * radius;
  node.vx = 0;
  node.vy = 0;
}

function ringOrder(focus?: EntityType): EntityType[] {
  // Releases sit between artists and labels, since that is the link between them.
  // Mixed seeds have no single focus and use that same order.
  if (focus == null || focus === "artist") return ["artist", "release", "label"];
  const start = RING_ORDER.indexOf(focus);
  if (start <= 0) return RING_ORDER;
  return [...RING_ORDER.slice(start), ...RING_ORDER.slice(0, start)];
}

function placeEven(nodes: RingBody[], radius: number) {
  nodes.forEach((node, index) => {
    const angle = (index / Math.max(nodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
    setOnRing(node, angle, radius);
  });
}

function compareGroups(a: RingBody, b: RingBody, neighbors: Map<string, WeightedNeighbor[]>, byId: Map<string, RingBody>): number {
  const key = groupKey(a, neighbors, byId).localeCompare(groupKey(b, neighbors, byId));
  if (key !== 0) return key;
  const name = a.name.localeCompare(b.name);
  if (name !== 0) return name;
  return a.id.localeCompare(b.id);
}

// Non-seed neighbor with the strongest tie. Nodes that only meet at a seed share that seed,
// so two seeds' catalogs start as two blocks instead of interleaving.
function groupKey(node: RingBody, neighbors: Map<string, WeightedNeighbor[]>, byId: Map<string, RingBody>): string {
  let bestId = "";
  let bestWeight = -1;
  const seeds: string[] = [];
  for (const neighbor of neighbors.get(node.id) ?? []) {
    const other = byId.get(neighbor.id);
    if (!other) continue;
    if (other.seed) {
      seeds.push(other.id);
      continue;
    }
    if (neighbor.weight > bestWeight || (neighbor.weight === bestWeight && (bestId === "" || other.id < bestId))) {
      bestWeight = neighbor.weight;
      bestId = other.id;
    }
  }
  if (bestId) return bestId;
  if (seeds.length > 0) return [...seeds].sort().join("|");
  return node.id;
}

function alignAngle(anchors: Anchor[], current: number): number | null {
  if (anchors.length === 0) return null;
  const mean = circularMean(anchors);
  if (mean == null) return null;
  if (anchors.length === 1 || mean.r >= CLUSTER_SPREAD) return mean.angle;
  let bestWeight = -1;
  let bestAngle = mean.angle;
  let bestBias = Infinity;
  const sorted = [...anchors].sort((a, b) => a.angle - b.angle);
  const extended = sorted.concat(sorted.map((anchor) => ({ angle: anchor.angle + Math.PI * 2, weight: anchor.weight })));
  let end = 0;
  for (let start = 0; start < sorted.length; start++) {
    if (end < start) end = start;
    const origin = extended[start];
    if (origin == null) continue;
    while (end < extended.length && (extended[end]?.angle ?? Infinity) <= origin.angle + CLUSTER_ARC) end++;
    let weight = 0;
    const window: Anchor[] = [];
    for (let index = start; index < end; index++) {
      const anchor = extended[index];
      if (anchor == null) continue;
      weight += anchor.weight;
      window.push(anchor);
    }
    const at = circularMean(window)?.angle ?? origin.angle;
    const bias = angleDistance(at, current);
    if (weight > bestWeight + 1e-6 || (Math.abs(weight - bestWeight) <= 1e-6 && bias < bestBias)) {
      bestWeight = weight;
      bestAngle = at;
      bestBias = bias;
    }
  }
  return bestAngle;
}

function anchorList(node: RingBody, neighbors: Map<string, WeightedNeighbor[]>, byId: Map<string, RingBody>): Anchor[] {
  const anchors: Anchor[] = [];
  for (const neighbor of neighbors.get(node.id) ?? []) {
    const other = byId.get(neighbor.id);
    if (!other || other.seed || !onRing(other)) continue;
    anchors.push({ angle: nodeAngle(other), weight: neighbor.weight });
  }
  return anchors;
}

function waitingOnNeighbor(node: RingBody, neighbors: Map<string, WeightedNeighbor[]>, byId: Map<string, RingBody>): boolean {
  for (const neighbor of neighbors.get(node.id) ?? []) {
    const other = byId.get(neighbor.id);
    if (!other || other.seed) continue;
    if (!onRing(other)) return true;
  }
  return false;
}

function circularMean(anchors: Anchor[]): { angle: number; r: number } | null {
  let x = 0;
  let y = 0;
  let weight = 0;
  for (const anchor of anchors) {
    x += Math.cos(anchor.angle) * anchor.weight;
    y += Math.sin(anchor.angle) * anchor.weight;
    weight += anchor.weight;
  }
  if (weight <= 0) return null;
  return { angle: Math.atan2(y, x), r: Math.hypot(x, y) / weight };
}

function stepToward(current: number, target: number, blend: number): number {
  const delta = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return current + delta * blend;
}

type SeatGroup = {
  key: string;
  center: number;
  half: number;
  byRing: Map<EntityType, RingBody[]>;
};

// One fan per anchor, shared across rings. A label sits on the mean of the releases
// that claim it, and a release with a lighter second tie still joins that label.
function seatAll(
  nodes: RingBody[],
  neighbors: Map<string, WeightedNeighbor[]>,
  byId: Map<string, RingBody>,
  preserveVelocity: boolean,
) {
  const ringNodes = nodes.filter((node) => !node.seed && onRing(node) && !(node.fx != null && node.fy != null));
  if (ringNodes.length === 0) return;
  const claimed = new Map<string, RingBody[]>();
  for (const node of ringNodes) {
    const key = groupKey(node, neighbors, byId);
    const list = claimed.get(key) ?? [];
    list.push(node);
    claimed.set(key, list);
  }
  const snapshot = new Map(ringNodes.map((node) => [node.id, nodeAngle(node)]));
  const byType = new Map<EntityType, RingBody[]>();
  for (const node of ringNodes) {
    const list = byType.get(node.entityType) ?? [];
    list.push(node);
    byType.set(node.entityType, list);
  }
  const ringGap = new Map<EntityType, number>();
  const ringRadiusByType = new Map<EntityType, number>();
  for (const [type, ring] of byType) {
    const radius = ring.reduce((sum, node) => sum + Math.hypot(node.x ?? 0, node.y ?? 0), 0) / ring.length;
    ringRadiusByType.set(type, radius);
    const spacing = RING_NODE_GAP / Math.max(radius, 1);
    ringGap.set(type, Math.min(spacing, (Math.PI * 2) / ring.length));
  }

  const grouped = new Map<string, RingBody[]>();
  for (const node of ringNodes) {
    const key = fanKey(node, neighbors, byId, claimed);
    const list = grouped.get(key) ?? [];
    list.push(node);
    grouped.set(key, list);
  }
  const groups: SeatGroup[] = [];
  for (const [key, members] of grouped) {
    const byRing = new Map<EntityType, RingBody[]>();
    for (const node of members) {
      const list = byRing.get(node.entityType) ?? [];
      list.push(node);
      byRing.set(node.entityType, list);
    }
    let half = 0;
    for (const [type, ring] of byRing) {
      half = Math.max(half, ((ring.length - 1) / 2) * (ringGap.get(type) ?? 0));
    }
    groups.push({ key, center: groupCenter(key, members, snapshot, claimed, byId), half, byRing });
  }
  spreadGroups(groups, ringGap);
  for (const group of groups) {
    for (const [type, members] of group.byRing) {
      const spacing = ringGap.get(type) ?? 0;
      const radius = ringRadiusByType.get(type) ?? RING_GAP;
      members.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      members.forEach((node, slot) => {
        placeAt(node, group.center + (slot - (members.length - 1) / 2) * spacing, radius, preserveVelocity);
      });
    }
  }
}

// The anchor is the strongest non-seed neighbor. A lighter node pointing back, such as
// a guest artist on one release, does not pull that release out of its label's fan.
// The label keeps the fan when the two point at each other and it has more claimants.
function fanKey(
  node: RingBody,
  neighbors: Map<string, WeightedNeighbor[]>,
  byId: Map<string, RingBody>,
  claimed: Map<string, RingBody[]>,
): string {
  const own = groupKey(node, neighbors, byId);
  const other = byId.get(own);
  const joined = other != null && other.id !== node.id && !other.seed && onRing(other);
  const mine = claimants(node.id, claimed);
  if (!joined) return mine.length > 0 ? node.id : own;
  const theirs = claimants(other.id, claimed).length;
  // More claimants wins, so a label stays over its releases and an artist with its own
  // catalog does not chase one shared release.
  if (mine.length !== theirs) return mine.length > theirs ? node.id : other.id;
  if (groupKey(other, neighbors, byId) !== node.id) return other.id;
  if (hubRank(node) !== hubRank(other)) return hubRank(node) > hubRank(other) ? node.id : other.id;
  return node.id;
}

function hubRank(node: RingBody): number {
  if (node.entityType === "label") return 3;
  if (node.entityType === "artist") return 2;
  return 1;
}

function claimants(id: string, claimed: Map<string, RingBody[]>): RingBody[] {
  return (claimed.get(id) ?? []).filter((node) => node.id !== id);
}

function groupCenter(
  key: string,
  members: RingBody[],
  snapshot: Map<string, number>,
  claimed: Map<string, RingBody[]>,
  byId: Map<string, RingBody>,
): number {
  const angleOf = (node: RingBody) => snapshot.get(node.id) ?? nodeAngle(node);
  const anchor = byId.get(key);
  if (anchor && !anchor.seed && onRing(anchor)) {
    const sats = claimants(anchor.id, claimed).filter((node) => snapshot.has(node.id));
    if (sats.length === 1) {
      const only = sats[0];
      if (only) return midpoint(angleOf(anchor), angleOf(only));
    }
    if (sats.length > 1) return circularMean(sats.map((node) => ({ angle: angleOf(node), weight: 1 })))?.angle ?? angleOf(anchor);
    return angleOf(anchor);
  }
  return circularMean(members.map((node) => ({ angle: angleOf(node), weight: 1 })))?.angle ?? 0;
}

function spreadGroups(groups: SeatGroup[], ringGap: Map<EntityType, number>) {
  if (groups.length <= 1) return;
  for (const group of groups) group.center = wrap(group.center);
  groups.sort((a, b) => a.center - b.center || a.key.localeCompare(b.key));
  let best = -1;
  let cut = 0;
  for (let i = 0; i < groups.length; i++) {
    const current = groups[i];
    const next = groups[(i + 1) % groups.length];
    if (current == null || next == null) continue;
    const sep = i + 1 < groups.length ? next.center - current.center : next.center + Math.PI * 2 - current.center;
    if (sep > best) {
      best = sep;
      cut = (i + 1) % groups.length;
    }
  }
  if (cut > 0) groups.push(...groups.splice(0, cut));
  for (let i = 1; i < groups.length; i++) {
    const prev = groups[i - 1];
    const group = groups[i];
    if (prev == null || group == null) continue;
    while (group.center < prev.center) group.center += Math.PI * 2;
  }
  const reqs: number[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const next = groups[(i + 1) % groups.length];
    if (group == null || next == null) continue;
    reqs.push(group.half + next.half + pairGap(group, next, ringGap));
  }
  const total = reqs.reduce((sum, value) => sum + value, 0);
  const origin = circularMean(groups.map((group) => ({ angle: group.center, weight: memberCount(group) })));
  if (total > Math.PI * 2 - 1e-4) {
    packGroups(groups, reqs, (Math.PI * 2) / Math.max(total, 1e-6), origin);
    return;
  }
  for (let i = 1; i < groups.length; i++) {
    const prev = groups[i - 1];
    const group = groups[i];
    if (prev == null || group == null) continue;
    const minAt = prev.center + (reqs[i - 1] ?? 0);
    if (group.center < minAt) group.center = minAt;
  }
  const first = groups[0];
  const last = groups[groups.length - 1];
  const wrapNeed = reqs[reqs.length - 1] ?? 0;
  if (first != null && last != null && first.center + Math.PI * 2 - last.center < wrapNeed - 1e-4) {
    packGroups(groups, reqs, 1, origin);
    return;
  }
  const shifted = circularMean(groups.map((group) => ({ angle: group.center, weight: memberCount(group) })));
  if (origin == null || shifted == null) return;
  const delta = Math.atan2(Math.sin(origin.angle - shifted.angle), Math.cos(origin.angle - shifted.angle));
  for (const group of groups) group.center += delta;
}

function packGroups(groups: SeatGroup[], reqs: number[], scale: number, origin: { angle: number; r: number } | null) {
  const placed = [0];
  let cursor = 0;
  for (let i = 0; i < groups.length - 1; i++) {
    cursor += (reqs[i] ?? 0) * scale;
    placed.push(cursor);
  }
  const current = circularMean(placed.map((angle, index) => ({ angle, weight: memberCount(groups[index]) })));
  const shift = origin == null || current == null ? 0 : Math.atan2(Math.sin(origin.angle - current.angle), Math.cos(origin.angle - current.angle));
  groups.forEach((group, index) => {
    group.center = (placed[index] ?? 0) + shift;
  });
}

function pairGap(a: SeatGroup, b: SeatGroup, ringGap: Map<EntityType, number>): number {
  let spacing = 0;
  for (const type of a.byRing.keys()) spacing = Math.max(spacing, ringGap.get(type) ?? 0);
  for (const type of b.byRing.keys()) spacing = Math.max(spacing, ringGap.get(type) ?? 0);
  return spacing;
}

function memberCount(group: SeatGroup | undefined): number {
  if (group == null) return 1;
  let count = 0;
  for (const members of group.byRing.values()) count += members.length;
  return Math.max(count, 1);
}

function placeAt(node: RingBody, angle: number, radius: number, preserveVelocity: boolean) {
  const placed = preserveVelocity ? Math.hypot(node.x ?? 0, node.y ?? 0) || radius : radius;
  if (!preserveVelocity) {
    setOnRing(node, angle, placed);
    return;
  }
  node.x = Math.cos(angle) * placed;
  node.y = Math.sin(angle) * placed;
  const radial = (node.vx ?? 0) * Math.cos(angle) + (node.vy ?? 0) * Math.sin(angle);
  node.vx = Math.cos(angle) * radial;
  node.vy = Math.sin(angle) * radial;
}

function midpoint(a: number, b: number): number {
  return Math.atan2(Math.sin(a) + Math.sin(b), Math.cos(a) + Math.cos(b));
}

function wrap(angle: number): number {
  const turn = angle % (Math.PI * 2);
  return turn < 0 ? turn + Math.PI * 2 : turn;
}

function adjacency(links: RingLink[]): Map<string, WeightedNeighbor[]> {
  const map = new Map<string, WeightedNeighbor[]>();
  const add = (from: string, to: string, weight: number) => {
    const list = map.get(from) ?? [];
    const found = list.find((item) => item.id === to);
    if (found) found.weight += weight;
    else list.push({ id: to, weight });
    map.set(from, list);
  };
  for (const link of links) {
    const source = endId(link.source);
    const target = endId(link.target);
    if (!source || !target || source === target) continue;
    const weight = linkWeight(link);
    add(source, target, weight);
    add(target, source, weight);
  }
  return map;
}

function linkWeight(link: RingLink): number {
  switch (link.kind) {
    case "ISSUED":
      return 4;
    case "PRIMARY_ON":
    case "SUBLABEL_OF":
    case "ALIAS_OF":
    case "MEMBER_OF":
      return 3;
    case "APPEARS_ON":
      return 1;
    case "REMIXED":
      return 0.6;
    case "SIMILAR": {
      const score = link.score ?? 0;
      // A year stuffed into the score would outweigh every real tie.
      if (score <= 0 || score > 80) return 0.8;
      return Math.min(3, score);
    }
    default:
      return 1;
  }
}

function endId(end: RingEnd): string {
  return typeof end === "string" ? end : end.id;
}

function nextFanAngle(origin: number, taken: number[], radius: number): number {
  const step = RING_NODE_GAP / Math.max(radius, 1);
  const clear = (angle: number) => taken.every((held) => angleDistance(angle, held) >= step * 0.9);
  const limit = taken.length + 1;
  for (let i = 0; i <= limit; i++) {
    const candidates = i === 0 ? [origin] : [origin + i * step, origin - i * step];
    for (const angle of candidates) {
      if (clear(angle)) return angle;
    }
  }
  return origin + limit * step;
}

function gapCenter(angles: number[]): number {
  if (angles.length === 0) return -Math.PI / 2;
  const sorted = [...angles].sort((a, b) => a - b);
  let best = -1;
  let at = sorted[0] ?? -Math.PI / 2;
  for (let i = 0; i < sorted.length; i++) {
    const current = sorted[i] ?? 0;
    const next = i + 1 < sorted.length ? (sorted[i + 1] ?? current) : (sorted[0] ?? current) + Math.PI * 2;
    const gap = next - current;
    if (gap > best) {
      best = gap;
      at = current + gap / 2;
    }
  }
  return at;
}

function onRing(node: RingBody): boolean {
  if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) return false;
  return Math.hypot(node.x ?? 0, node.y ?? 0) >= 40;
}

function nodeAngle(node: RingBody): number {
  const angle = Math.atan2(node.y ?? 0, node.x ?? 0);
  return angle < 0 ? angle + Math.PI * 2 : angle;
}

function angleDistance(a: number, b: number): number {
  const gap = Math.abs(a - b) % (Math.PI * 2);
  return Math.min(gap, Math.PI * 2 - gap);
}
