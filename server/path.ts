import { asNumber, asString, asStrings, withSession } from "../shared/db.js";
import { PATH_MAX_HOPS } from "../shared/constants.js";
import type {
  EntityType,
  GraphLink,
  GraphLinkKind,
  GraphNode,
  PathKind,
  PathPayload,
  RelatedRow,
  Seed,
} from "../shared/types.js";
import { catalog, isCatalogNode, neoLabel } from "./cypher.js";
import { attachGraphCaptions } from "./graph.js";
import { tracksForWalk } from "./pathTracks.js";
import { resolveSeed } from "./queries.js";
import { joinWalks, type Walk } from "./walkJoin.js";

const RELS = "ISSUED|PRIMARY_ON|APPEARS_ON|REMIXED|ALIAS_OF|SUBLABEL_OF|MEMBER_OF";

export type PathAllow = {
  artist: boolean;
  label: boolean;
  release: boolean;
  alias: boolean;
  member: boolean;
  sublabel: boolean;
  remix: boolean;
  compilation: boolean;
};

export const PATH_ALLOW_ALL: PathAllow = {
  artist: true,
  label: true,
  release: true,
  alias: true,
  member: true,
  sublabel: true,
  remix: true,
  compilation: true,
};

/** Missing keys stay allowed. An explicit false is the only way to close a hop. */
export function pathAllowFrom(value: unknown): PathAllow {
  const allow = { ...PATH_ALLOW_ALL };
  if (!value || typeof value !== "object") return allow;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(allow) as (keyof PathAllow)[]) {
    if (record[key] === false) allow[key] = false;
  }
  return allow;
}

/** Edge filters apply on the hop into a stop. Node filters leave every stop in place. */
export function neighborAllowed(
  kind: GraphLinkKind,
  to: { type: EntityType; id: number; compilation?: boolean },
  stops: Set<string>,
  allow: PathAllow,
): boolean {
  if (kind === "REMIXED" && !allow.remix) return false;
  if (kind === "ALIAS_OF" && !allow.alias) return false;
  if (kind === "MEMBER_OF" && !allow.member) return false;
  if (kind === "SUBLABEL_OF" && !allow.sublabel) return false;
  if (stops.has(`${to.type}:${to.id}`)) return true;
  if (to.type === "artist" && !allow.artist) return false;
  if (to.type === "label" && !allow.label) return false;
  if (to.type === "release" && !allow.release) return false;
  if (to.compilation && !allow.compilation) return false;
  return true;
}

export class PathRequestError extends Error {
  constructor(
    readonly code: "same_artist" | "same_label" | "same_release" | "need_stops",
    message: string,
  ) {
    super(message);
  }
}

export function isQueryTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? String(error.code) : "";
  if (code.includes("TimedOut") || code.includes("Timeout")) return true;
  const message = "message" in error ? String(error.message) : "";
  return /timed?\s*out/i.test(message);
}

type WalkNode = {
  type: EntityType;
  id: number;
  name: string;
  thumbUrl: string | null;
  year: number | null;
  country: string | null;
  genres: string[];
  styles: string[];
  compilation?: boolean;
};

type CatalogWalk = Walk<WalkNode>;
type WalkLink = CatalogWalk["links"][number];

/**
 * Shortest catalog walk between the stops, or a longer one when kind is random.
 * Row `score` is the 1-based position along the walk.
 */
export async function catalogPath(
  stops: Seed[],
  kind: PathKind,
  seed = Date.now(),
  avoid?: string,
  allow: PathAllow = PATH_ALLOW_ALL,
): Promise<PathPayload> {
  if (stops.length < 2) throw new PathRequestError("need_stops", "at least two stops are required");
  stops = await Promise.all(stops.map(resolveSeed));
  for (let i = 0; i < stops.length; i += 1) {
    for (let j = i + 1; j < stops.length; j += 1) {
      if (stops[i]!.type !== stops[j]!.type || stops[i]!.id !== stops[j]!.id) continue;
      if (stops[i]!.type === "release") throw new PathRequestError("same_release", "stops are the same release");
      if (stops[i]!.type === "label") throw new PathRequestError("same_label", "stops are the same label");
      throw new PathRequestError("same_artist", "stops are the same artist");
    }
  }

  const empty = emptyPath(seed);
  const shortestSegments: CatalogWalk[] = [];
  for (let i = 0; i < stops.length - 1; i += 1) {
    const pair = await shortestPair(stops[i]!, stops[i + 1]!, allow);
    if (!pair) return empty;
    shortestSegments.push(pair);
  }
  const shortestJoined = joinWalks(shortestSegments);
  if (!shortestJoined) return empty;
  if (kind !== "random") return toPayload(shortestJoined, shortestJoined.links.length, stops, seed);

  const chosen: CatalogWalk[] = [];
  let fellBack = false;
  let unchanged = false;
  let appliedSeed = seed;
  for (let i = 0; i < shortestSegments.length; i += 1) {
    const alternate = await alternatePair(
      shortestSegments[i]!,
      seed + i * 997,
      allow,
      shortestSegments.length === 1 ? avoid : undefined,
    );
    chosen.push(alternate.walk);
    if (alternate.fallback) fellBack = true;
    if (alternate.unchanged) unchanged = true;
    appliedSeed = alternate.appliedSeed;
  }
  const chosenJoined = joinWalks(chosen);
  if (!chosenJoined || fellBack) return toPayload(shortestJoined, shortestJoined.links.length, stops, seed, "shortest");
  const signature = chosenJoined.nodes.map((node) => keyOf(node)).join(">");
  return toPayload(
    chosenJoined,
    shortestJoined.links.length,
    stops,
    appliedSeed,
    undefined,
    unchanged || (avoid != null && signature === avoid),
  );
}

/**
 * A walk other than the shortest one. Searches block one stop on every short
 * walk found so far. Longer walks are kept, and so is every other walk of the
 * same length, so there is more than one route to land on. The same seed
 * always picks the same result. `avoid` skips the walk already on screen.
 */
async function alternatePair(
  shortest: CatalogWalk,
  seed: number,
  allow: PathAllow,
  avoid?: string,
): Promise<{ walk: CatalogWalk; fallback: boolean; unchanged?: boolean; appliedSeed: number }> {
  const start = shortest.nodes[0];
  const end = shortest.nodes[shortest.nodes.length - 1];
  if (!start || !end || shortest.nodes.length < 3) return { walk: shortest, fallback: true, appliedSeed: seed };
  const routes = await detours(start, end, shortest, allow);
  const pool = [...routes.longer, ...routes.other];
  if (pool.length === 0) return { walk: shortest, fallback: true, appliedSeed: seed };
  const origin = mod(seed, pool.length);
  let repeated: { walk: CatalogWalk; appliedSeed: number } | null = null;
  for (let step = 0; step < pool.length; step += 1) {
    const index = (origin + step) % pool.length;
    const walk = pool[index];
    if (!walk) continue;
    if (avoid && signatureOf(walk) === avoid) {
      repeated = { walk, appliedSeed: index };
      continue;
    }
    return { walk, fallback: false, appliedSeed: index };
  }
  if (repeated) return { walk: repeated.walk, fallback: false, unchanged: true, appliedSeed: repeated.appliedSeed };
  return { walk: shortest, fallback: true, appliedSeed: seed };
}

/** Longer walks, plus any other shortest-length walks found while looking. */
async function detours(
  start: WalkNode,
  end: WalkNode,
  shortest: CatalogWalk,
  allow: PathAllow,
): Promise<{ longer: CatalogWalk[]; other: CatalogWalk[] }> {
  const longer: CatalogWalk[] = [];
  const other: CatalogWalk[] = [];
  const short = [shortest];
  const seen = new Set<string>([signatureOf(shortest)]);
  const hops = shortest.links.length;

  for (let attempt = 0; attempt < 6 && longer.length < 4; attempt += 1) {
    const forbid = new Set<string>();
    for (const [index, path] of short.entries()) {
      const block = blockedStop(path, index + attempt, forbid);
      if (block) forbid.add(block);
    }
    for (const [index, path] of longer.entries()) {
      const block = blockedStop(path, index + attempt + 1, forbid);
      if (block) forbid.add(block);
    }
    if (forbid.size === 0) break;
    const walk = await bidirectionalShortest([start], [end], allow, forbid);
    if (!walk || walk.nodes.length < 2) continue;
    const signature = signatureOf(walk);
    if (seen.has(signature)) continue;
    seen.add(signature);
    if (walk.links.length <= hops) other.push(walk);
    else longer.push(walk);
    if (walk.links.length <= hops) short.push(walk);
  }
  if (longer.length === 0 && short.length > 1) {
    const forbid = new Set<string>();
    for (const path of short) for (const node of path.nodes.slice(1, -1)) forbid.add(keyOf(node));
    const walk = await bidirectionalShortest([start], [end], allow, forbid);
    if (walk && walk.nodes.length >= 2 && walk.links.length > hops && !seen.has(signatureOf(walk))) longer.push(walk);
  }
  return { longer, other };
}

function blockedStop(path: CatalogWalk, salt: number, forbid: ReadonlySet<string>): string | null {
  const choices = path.nodes.slice(1, -1).map((node) => keyOf(node)).filter((key) => !forbid.has(key));
  if (choices.length === 0) return null;
  return choices[mod(salt, choices.length)] ?? null;
}

function signatureOf(walk: CatalogWalk): string {
  return walk.nodes.map((node) => keyOf(node)).join(">");
}

function mod(value: number, size: number): number {
  if (size <= 0) return 0;
  const index = Math.trunc(value) % size;
  return index < 0 ? index + size : index;
}

function emptyPath(appliedSeed: number): PathPayload {
  return { hops: null, shortestHops: null, limit: PATH_MAX_HOPS, nodes: [], links: [], rows: [], tracks: [], appliedSeed };
}

async function shortestPair(from: Seed, to: Seed, allow: PathAllow): Promise<CatalogWalk | null> {
  const [starts, ends] = await Promise.all([describeIds(from.type, [from.id]), describeIds(to.type, [to.id])]);
  if (starts.length === 0 || ends.length === 0) return null;
  return bidirectionalShortest(starts, ends, allow);
}

type SearchSide = {
  depth: Map<string, number>;
  parent: Map<string, string | null>;
  hop: Map<string, { kind: GraphLinkKind; startId: number | null }>;
  nodes: Map<string, WalkNode>;
  frontier: string[];
};

type SearchEdge = { from: string; to: WalkNode; kind: GraphLinkKind; startId: number | null; blocked: boolean };

function searchSide(roots: WalkNode[]): SearchSide {
  const side: SearchSide = { depth: new Map(), parent: new Map(), hop: new Map(), nodes: new Map(), frontier: [] };
  for (const node of roots) {
    const key = keyOf(node);
    if (side.depth.has(key)) continue;
    side.depth.set(key, 0);
    side.parent.set(key, null);
    side.nodes.set(key, node);
    side.frontier.push(key);
  }
  return side;
}

/** Reconstruct one shortest meeting of the two searches. Exported for the unit test. */
export function traceMeet(
  meet: string,
  stepFrom: string,
  towardStart: Map<string, string | null>,
  towardEnd: Map<string, string | null>,
): string[] | null {
  const left: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = stepFrom;
  while (cursor != null) {
    if (seen.has(cursor)) return null;
    seen.add(cursor);
    left.push(cursor);
    if (!towardStart.has(cursor)) return null;
    cursor = towardStart.get(cursor) ?? null;
  }
  left.reverse();
  const right: string[] = [];
  cursor = meet;
  while (cursor != null) {
    if (seen.has(cursor)) return null;
    seen.add(cursor);
    right.push(cursor);
    if (!towardEnd.has(cursor)) return null;
    cursor = towardEnd.get(cursor) ?? null;
  }
  return [...left, ...right];
}

async function bidirectionalShortest(
  starts: WalkNode[],
  ends: WalkNode[],
  allow: PathAllow,
  forbid?: ReadonlySet<string>,
): Promise<CatalogWalk | null> {
  const start = searchSide(starts);
  const goal = searchSide(ends);
  const stopKeys = new Set([...starts, ...ends].map(keyOf));
  for (const key of start.depth.keys()) if (goal.depth.has(key)) return null;
  while (start.frontier.length > 0 || goal.frontier.length > 0) {
    const fromStart = goal.frontier.length === 0 || (start.frontier.length > 0 && start.frontier.length <= goal.frontier.length);
    const side = fromStart ? start : goal;
    const other = fromStart ? goal : start;
    const layer = side.frontier.splice(0, side.frontier.length);
    const found = await expandLayer(layer, side, other, fromStart, allow, stopKeys, forbid);
    if (found) return found;
  }
  return null;
}

async function expandLayer(
  layer: string[],
  side: SearchSide,
  other: SearchSide,
  fromStart: boolean,
  allow: PathAllow,
  stopKeys: Set<string>,
  forbid?: ReadonlySet<string>,
): Promise<CatalogWalk | null> {
  const incoming = new Map<string, SearchEdge>();
  for (let offset = 0; offset < layer.length; offset += 400) {
    const rows = await searchNeighbors(layer.slice(offset, offset + 400));
    for (const row of rows) {
      if (!side.depth.has(row.from)) continue;
      if (forbid?.has(row.from)) continue;
      if (!neighborAllowed(row.kind, row.to, stopKeys, allow)) continue;
      const toKey = keyOf(row.to);
      if (forbid?.has(toKey)) continue;
      if (side.depth.has(toKey)) continue;
      const current = incoming.get(toKey);
      if (!current || kindRank(row.kind) > kindRank(current.kind)) incoming.set(toKey, row);
    }
  }
  let best: { hops: number; meet: string; from: string; kind: GraphLinkKind; startId: number | null } | null = null;
  let otherMin = PATH_MAX_HOPS;
  for (const depth of other.depth.values()) if (depth < otherMin) otherMin = depth;
  for (const [toKey, edge] of incoming) {
    const nextDepth = (side.depth.get(edge.from) ?? 0) + 1;
    const otherDepth = other.depth.get(toKey);
    if (otherDepth != null) {
      const hops = nextDepth + otherDepth;
      if (hops > 0 && hops <= PATH_MAX_HOPS && (best == null || hops < best.hops)) {
        best = { hops, meet: toKey, from: edge.from, kind: edge.kind, startId: edge.startId };
      }
      continue;
    }
    if (edge.blocked || nextDepth + otherMin > PATH_MAX_HOPS) continue;
    side.depth.set(toKey, nextDepth);
    side.parent.set(toKey, edge.from);
    side.hop.set(toKey, { kind: edge.kind, startId: edge.startId });
    side.nodes.set(toKey, edge.to);
    side.frontier.push(toKey);
  }
  if (!best) return null;
  const startSide = fromStart ? side : other;
  const endSide = fromStart ? other : side;
  const keys = fromStart
    ? traceMeet(best.meet, best.from, startSide.parent, endSide.parent)
    : traceMeet(best.from, best.meet, startSide.parent, endSide.parent);
  if (!keys || keys.length < 2) return null;
  return walkFromSearch(keys, startSide, endSide, best);
}

function walkFromSearch(
  keys: string[],
  startSide: SearchSide,
  endSide: SearchSide,
  bridge: { from: string; meet: string; kind: GraphLinkKind; startId: number | null },
): CatalogWalk | null {
  const nodes: WalkNode[] = [];
  const links: CatalogWalk["links"] = [];
  for (const key of keys) {
    const node = startSide.nodes.get(key) ?? endSide.nodes.get(key);
    if (!node) return null;
    nodes.push(node);
  }
  for (let index = 0; index < keys.length - 1; index += 1) {
    const from = keys[index]!;
    const to = keys[index + 1]!;
    const hop =
      startSide.parent.get(to) === from
        ? startSide.hop.get(to)
        : endSide.parent.get(from) === to
          ? endSide.hop.get(from)
          : from === bridge.from && to === bridge.meet
            ? bridge
            : to === bridge.from && from === bridge.meet
              ? bridge
              : null;
    if (!hop) return null;
    const source = nodes[index]!;
    const target = nodes[index + 1]!;
    links.push({ source, target, kind: hop.kind, startId: hop.startId });
  }
  return { nodes, links };
}

function recordFlag(record: { get(key: string): unknown; has?(key: string): boolean }, key: string): boolean {
  if (typeof record.has === "function" && !record.has(key)) return false;
  return record.get(key) === true;
}

function nodeFrom(type: EntityType, id: number, record: { get(key: string): unknown; has?(key: string): boolean }): WalkNode {
  return {
    type,
    id,
    name: asString(record.get("name")) ?? "",
    compilation: recordFlag(record, "compilation"),
    thumbUrl: asString(record.get("thumbUrl")),
    year: asNumber(record.get("year")),
    country: asString(record.get("country")),
    genres: asStrings(record.get("genres")),
    styles: asStrings(record.get("styles")),
  };
}

async function describeIds(type: EntityType, ids: number[]): Promise<WalkNode[]> {
  const records = await withSession(async (session) => {
    const result = await session.run(
      `MATCH (n:${neoLabel(type)}) WHERE n.discogsId IN $ids
       RETURN n.discogsId AS id, coalesce(n.name, n.title, "") AS name, n.thumbUrl AS thumbUrl,
              n.year AS year, n.country AS country, n.genres AS genres, n.styles AS styles`,
      { ids },
    );
    return result.records;
  });
  return records.flatMap((record) => {
    const id = asNumber(record.get("id"));
    if (id == null) return [];
    return [nodeFrom(type, id, record)];
  });
}

async function searchNeighbors(keys: string[]): Promise<SearchEdge[]> {
  const ids = keys.map((key) => {
    const [type, id] = key.split(":");
    return { type, id: Number(id) };
  });
  const records = await withSession(async (session) => {
    const result = await session.run(
      `UNWIND $ids AS src
       MATCH (n)
       WHERE n.discogsId = src.id
         AND ((src.type = "artist" AND n:Artist) OR (src.type = "label" AND n:Label) OR (src.type = "release" AND n:Release))
       MATCH (n)-[rel:${RELS}]-(m)
       WHERE m <> n AND (m:Artist OR m:Label OR m:Release)
       RETURN src.type AS srcType, src.id AS srcId,
              labels(m) AS labels, m.discogsId AS id, coalesce(m.name, m.title, "") AS name,
              m.thumbUrl AS thumbUrl, m.year AS year, m.country AS country, m.genres AS genres, m.styles AS styles,
              coalesce(m.bridge, false) AS bridge, coalesce(m.denied, false) AS denied,
              coalesce(m.compilation, false) AS compilation,
              type(rel) AS kind, startNode(rel).discogsId AS startId`,
      { ids },
      { timeout: 20_000 },
    );
    return result.records;
  });
  return records.flatMap((record) => {
    const srcId = asNumber(record.get("srcId"));
    const id = asNumber(record.get("id"));
    const type = typeFromLabels(record.get("labels"));
    const srcType = asString(record.get("srcType"));
    if (srcId == null || id == null || !type || !srcType) return [];
    return [
      {
        from: `${srcType}:${srcId}`,
        to: nodeFrom(type, id, record),
        kind: record.get("kind") as GraphLinkKind,
        startId: asNumber(record.get("startId")),
        blocked: !isCatalogNode({ bridge: record.get("bridge"), denied: record.get("denied") }),
      },
    ];
  });
}

function kindRank(kind: GraphLinkKind): number {
  if (kind === "PRIMARY_ON") return 3;
  if (kind === "APPEARS_ON" || kind === "REMIXED") return 2;
  return 1;
}

function typeFromLabels(value: unknown): EntityType | null {
  const labels = Array.isArray(value) ? value.map(String) : [];
  if (labels.includes("Artist")) return "artist";
  if (labels.includes("Label")) return "label";
  if (labels.includes("Release")) return "release";
  return null;
}

async function toPayload(
  walk: CatalogWalk,
  shortestHops: number,
  stops: Seed[],
  appliedSeed: number,
  fallback?: "shortest",
  unchanged = false,
): Promise<PathPayload> {
  const terminals = new Set(stops.map((stop) => `${stop.type}:${stop.id}`));
  const nodes: GraphNode[] = walk.nodes.map((node) => ({
    id: keyOf(node),
    entityType: node.type,
    discogsId: node.id,
    name: node.name,
    seed: terminals.has(keyOf(node)),
    year: node.year,
    thumbUrl: node.thumbUrl,
    styles: node.styles,
  }));
  await attachGraphCaptions(nodes);
  const links: GraphLink[] = walk.links.map((link) => ({
    source: keyOf(link.source),
    target: keyOf(link.target),
    kind: link.kind,
  }));
  const rows: RelatedRow[] = walk.nodes.map((node, index) => {
    const previous = index === 0 ? null : walk.nodes[index - 1]!;
    const kind = index === 0 ? null : walk.links[index - 1]!.kind;
    const reason = previous && kind ? hopReason(previous, node, kind, walk.links[index - 1]!.startId) : "";
    return {
      type: node.type,
      id: node.id,
      name: node.name,
      score: index + 1,
      reason,
      reasons: previous && kind ? [{ seedName: previous.name, text: reason }] : [],
      scoreNote: "",
      thumbUrl: node.thumbUrl,
      year: node.year,
      country: node.country,
      genres: node.genres,
      styles: node.styles,
    };
  });
  return {
    hops: walk.links.length,
    shortestHops,
    limit: PATH_MAX_HOPS,
    nodes,
    links,
    rows,
    tracks: await tracksForWalk(walk.nodes, walk.links),
    appliedSeed,
    ...(fallback ? { fallback } : {}),
    ...(unchanged ? { unchanged: true } : {}),
  };
}

function hopReason(previous: WalkNode, current: WalkNode, kind: GraphLinkKind, startId: number | null): string {
  if (kind === "PRIMARY_ON" || kind === "APPEARS_ON") {
    const verb = kind === "PRIMARY_ON" ? "credited on" : "appears on";
    if (current.type === "release") return `${previous.name} ${verb} this`;
    if (previous.type === "release") return `${verb} ${previous.name}`;
  }
  if (kind === "REMIXED") {
    if (current.type === "release") return `remixed by ${previous.name}`;
    if (previous.type === "release") return `remixed ${previous.name}`;
  }
  if (kind === "ISSUED") {
    if (current.type === "release") return `issued by ${previous.name}`;
    if (previous.type === "release") return `issued ${previous.name}`;
  }
  if (kind === "ALIAS_OF") return `alias of ${previous.name}`;
  if (kind === "MEMBER_OF") {
    if (startId === previous.id) return `${previous.name} is a member`;
    return `member of ${previous.name}`;
  }
  if (kind === "SUBLABEL_OF") {
    if (startId === previous.id) return `parent of ${previous.name}`;
    return `sublabel of ${previous.name}`;
  }
  return `via ${kind.toLowerCase().replaceAll("_", " ")} · ${previous.name}`;
}

function keyOf(node: { type: EntityType; id: number }): string {
  return `${node.type}:${node.id}`;
}
