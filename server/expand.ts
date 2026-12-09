import { asNumber, asString, asStrings, withSession } from "../shared/db.js";
import { catalog } from "./cypher.js";
import { attachGraphThumbs } from "./images.js";
import type { EntityType, GraphLink, GraphLinkKind, GraphNode, GraphPayload, Seed } from "../shared/types.js";

const CLUSTER_SLOTS = 3;

export type Neighbor = { type: EntityType; id: number; name: string; year: number | null };

/**
 * The next small batch around one node. Already-drawn ids are excluded, so the
 * same ordered query is the following page on the next click.
 * An artist or label leads with its closest catalog neighbors, then recent releases.
 * A release leads with credited artists, then the labels that issued it.
 */
export async function expandAround(focus: Seed, present: Seed[], limit: number): Promise<GraphPayload> {
  const exclude = idsByType(present, focus);
  const picked = await pickNeighbors(focus, exclude, limit);
  if (picked.length === 0) return { nodes: [], links: [] };

  const fresh = new Set(picked.map((node) => key(node.type, node.id)));
  const artists = unique([...exclude.artist, ...idsOf(picked, "artist")]);
  const labels = unique([...exclude.label, ...idsOf(picked, "label")]);
  const releases = unique([...exclude.release, ...idsOf(picked, "release")]);
  const links = await linksTouching(artists, labels, releases, fresh);
  const nodes: GraphNode[] = picked.map((node) => ({
    id: key(node.type, node.id),
    entityType: node.type,
    discogsId: node.id,
    name: node.name,
    seed: false,
    year: node.year,
  }));
  await attachGraphThumbs(nodes);
  return { nodes, links };
}

/**
 * Closest neighbors first. A label or artist that does not already touch a drawn
 * release brings one connecting release with it, so it stays in the same clump.
 * Recent releases fill the remaining room, then any leftover close neighbors.
 */
export function composeCluster(
  cluster: Neighbor[],
  bridgeFor: (node: Neighbor) => Neighbor | null,
  releases: Neighbor[],
  limit: number,
  clusterSlots = CLUSTER_SLOTS,
): Neighbor[] {
  const seen = new Set<string>();
  const chosen: Neighbor[] = [];
  const add = (node: Neighbor | null) => {
    if (!node || chosen.length >= limit) return;
    const id = key(node.type, node.id);
    if (seen.has(id)) return;
    seen.add(id);
    chosen.push(node);
  };
  for (const node of cluster.slice(0, clusterSlots)) {
    add(node);
    add(bridgeFor(node));
  }
  for (const release of releases) add(release);
  for (const node of cluster.slice(clusterSlots)) add(node);
  return chosen;
}

async function pickNeighbors(focus: Seed, exclude: Record<EntityType, number[]>, limit: number): Promise<Neighbor[]> {
  if (focus.type === "release") {
    const [artists, labels] = await Promise.all([
      releaseArtists(focus.id, exclude.artist, limit),
      releaseLabels(focus.id, exclude.label, limit),
    ]);
    return composeCluster(artists, () => null, labels, limit);
  }
  if (focus.type === "label") {
    const [artists, releases] = await Promise.all([
      labelArtists(focus.id, exclude.artist, limit),
      labelReleases(focus.id, exclude.release, limit),
    ]);
    const head = artists.slice(0, CLUSTER_SLOTS);
    const [linked, bridges] = await Promise.all([
      artistsOnDrawnReleases(focus.id, head.map((artist) => artist.id), exclude.release),
      bridgeReleasesForArtists(focus.id, head.map((artist) => artist.id), exclude.release),
    ]);
    return composeCluster(artists, (artist) => (linked.has(artist.id) ? null : bridges.get(artist.id) ?? null), releases, limit);
  }
  const [labels, releases] = await Promise.all([
    artistLabels(focus.id, exclude.label, limit),
    artistReleases(focus.id, exclude.release, limit),
  ]);
  const head = labels.slice(0, CLUSTER_SLOTS);
  const [linked, bridges] = await Promise.all([
    labelsOnDrawnReleases(head.map((label) => label.id), exclude.release),
    bridgeReleasesForLabels(focus.id, head.map((label) => label.id), exclude.release),
  ]);
  return composeCluster(labels, (label) => (linked.has(label.id) ? null : bridges.get(label.id) ?? null), releases, limit);
}

function idsByType(present: Seed[], focus: Seed): Record<EntityType, number[]> {
  const ids: Record<EntityType, number[]> = { artist: [], label: [], release: [] };
  for (const seed of present) ids[seed.type].push(seed.id);
  ids[focus.type].push(focus.id);
  return { artist: unique(ids.artist), label: unique(ids.label), release: unique(ids.release) };
}

async function artistLabels(id: number, exclude: number[], limit: number): Promise<Neighbor[]> {
  return neighbors(
    "label",
    `MATCH (seed:Artist {discogsId: $id})-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label)
     WHERE ${catalog("l")} AND NOT l.discogsId IN $exclude
     WITH l, count(DISTINCT r) AS releases, max(r.year) AS year
     RETURN l.discogsId AS id, l.name AS name, year
     ORDER BY releases DESC, coalesce(year, 0) DESC, l.discogsId
     LIMIT $limit`,
    { id, exclude, limit },
  );
}

async function artistReleases(id: number, exclude: number[], limit: number): Promise<Neighbor[]> {
  return neighbors(
    "release",
    `MATCH (seed:Artist {discogsId: $id})-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
     WHERE NOT r.discogsId IN $exclude
     WITH DISTINCT r
     ORDER BY coalesce(r.year, 0) DESC, r.discogsId
     RETURN r.discogsId AS id, r.title AS name, r.year AS year
     LIMIT $limit`,
    { id, exclude, limit },
  );
}

async function labelArtists(id: number, exclude: number[], limit: number): Promise<Neighbor[]> {
  return neighbors(
    "artist",
    `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)<-[:PRIMARY_ON|APPEARS_ON|REMIXED]-(a:Artist)
     WHERE ${catalog("a")} AND NOT a.discogsId IN $exclude
     WITH a, count(DISTINCT r) AS releases, max(r.year) AS year
     RETURN a.discogsId AS id, a.name AS name, year
     ORDER BY releases DESC, coalesce(year, 0) DESC, a.discogsId
     LIMIT $limit`,
    { id, exclude, limit },
  );
}

async function labelReleases(id: number, exclude: number[], limit: number): Promise<Neighbor[]> {
  return neighbors(
    "release",
    `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)
     WHERE NOT r.discogsId IN $exclude
     RETURN r.discogsId AS id, r.title AS name, r.year AS year
     ORDER BY coalesce(r.year, 0) DESC, r.discogsId
     LIMIT $limit`,
    { id, exclude, limit },
  );
}

async function releaseArtists(id: number, exclude: number[], limit: number): Promise<Neighbor[]> {
  return neighbors(
    "artist",
    `MATCH (a:Artist)-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release {discogsId: $id})
     WHERE ${catalog("a")} AND NOT a.discogsId IN $exclude
     WITH a, collect(DISTINCT type(c)) AS credits
     RETURN a.discogsId AS id, a.name AS name, null AS year,
            CASE WHEN 'PRIMARY_ON' IN credits THEN 2 WHEN 'REMIXED' IN credits THEN 1 ELSE 0 END AS rank
     ORDER BY rank DESC, a.name
     LIMIT $limit`,
    { id, exclude, limit },
  );
}

async function labelsOnDrawnReleases(labelIds: number[], releaseIds: number[]): Promise<Set<number>> {
  if (labelIds.length === 0 || releaseIds.length === 0) return new Set();
  const records = await run(
    `MATCH (l:Label)-[:ISSUED]->(r:Release)
     WHERE l.discogsId IN $labels AND r.discogsId IN $releases
     RETURN DISTINCT l.discogsId AS id`,
    { labels: labelIds, releases: releaseIds },
  );
  return idSet(records);
}

async function artistsOnDrawnReleases(labelId: number, artistIds: number[], releaseIds: number[]): Promise<Set<number>> {
  if (artistIds.length === 0 || releaseIds.length === 0) return new Set();
  const records = await run(
    `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)<-[:PRIMARY_ON|APPEARS_ON|REMIXED]-(a:Artist)
     WHERE a.discogsId IN $artists AND r.discogsId IN $releases
     RETURN DISTINCT a.discogsId AS id`,
    { id: labelId, artists: artistIds, releases: releaseIds },
  );
  return idSet(records);
}

async function bridgeReleasesForLabels(artistId: number, labelIds: number[], exclude: number[]): Promise<Map<number, Neighbor>> {
  if (labelIds.length === 0) return new Map();
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label)
     WHERE l.discogsId IN $labels AND NOT r.discogsId IN $exclude
     WITH l, r
     ORDER BY coalesce(r.year, 0) DESC, r.discogsId
     WITH l, head(collect(r)) AS r
     RETURN l.discogsId AS owner, r.discogsId AS id, r.title AS name, r.year AS year`,
    { id: artistId, labels: labelIds, exclude },
  );
  return bridgesFrom(records);
}

async function bridgeReleasesForArtists(labelId: number, artistIds: number[], exclude: number[]): Promise<Map<number, Neighbor>> {
  if (artistIds.length === 0) return new Map();
  const records = await run(
    `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)<-[:PRIMARY_ON|APPEARS_ON|REMIXED]-(a:Artist)
     WHERE a.discogsId IN $artists AND NOT r.discogsId IN $exclude
     WITH a, r
     ORDER BY coalesce(r.year, 0) DESC, r.discogsId
     WITH a, head(collect(r)) AS r
     RETURN a.discogsId AS owner, r.discogsId AS id, r.title AS name, r.year AS year`,
    { id: labelId, artists: artistIds, exclude },
  );
  return bridgesFrom(records);
}

function bridgesFrom(records: { get: (key: string) => unknown }[]): Map<number, Neighbor> {
  const bridges = new Map<number, Neighbor>();
  for (const record of records) {
    const owner = asNumber(record.get("owner"));
    const id = asNumber(record.get("id"));
    const name = asString(record.get("name"));
    if (owner == null || id == null || !name) continue;
    bridges.set(owner, { type: "release", id, name, year: asNumber(record.get("year")) });
  }
  return bridges;
}

function idSet(records: { get: (key: string) => unknown }[]): Set<number> {
  const ids = new Set<number>();
  for (const record of records) {
    const id = asNumber(record.get("id"));
    if (id != null) ids.add(id);
  }
  return ids;
}

async function releaseLabels(id: number, exclude: number[], limit: number): Promise<Neighbor[]> {
  return neighbors(
    "label",
    `MATCH (l:Label)-[:ISSUED]->(r:Release {discogsId: $id})
     WHERE ${catalog("l")} AND NOT l.discogsId IN $exclude
     RETURN l.discogsId AS id, l.name AS name, null AS year
     ORDER BY l.name
     LIMIT $limit`,
    { id, exclude, limit },
  );
}

async function neighbors(type: EntityType, cypher: string, params: Record<string, unknown>): Promise<Neighbor[]> {
  const limit = Math.max(1, Math.min(12, Math.round(Number(params.limit))));
  const { limit: _limit, ...rest } = params;
  const records = await run(cypher.replace("LIMIT $limit", `LIMIT ${limit}`), rest);
  const nodes: Neighbor[] = [];
  for (const record of records) {
    const id = asNumber(record.get("id"));
    const name = asString(record.get("name"));
    if (id == null || !name) continue;
    nodes.push({ type, id, name, year: asNumber(record.get("year")) });
  }
  return nodes;
}

async function linksTouching(artists: number[], labels: number[], releases: number[], fresh: Set<string>): Promise<GraphLink[]> {
  const links: GraphLink[] = [];
  const seen = new Set<string>();
  const add = (sourceType: EntityType, sourceId: number, targetType: EntityType, targetId: number, kind: GraphLinkKind) => {
    const source = key(sourceType, sourceId);
    const target = key(targetType, targetId);
    if (!fresh.has(source) && !fresh.has(target)) return;
    const id = `${source}|${kind}|${target}`;
    if (seen.has(id)) return;
    seen.add(id);
    links.push({ source, target, kind });
  };

  if (artists.length > 0 && releases.length > 0) {
    const records = await run(
      `MATCH (a:Artist)-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
       WHERE a.discogsId IN $artists AND r.discogsId IN $releases
       RETURN a.discogsId AS artist, r.discogsId AS release, collect(DISTINCT type(c)) AS kinds`,
      { artists, releases },
    );
    for (const record of records) {
      const artist = asNumber(record.get("artist"));
      const release = asNumber(record.get("release"));
      const kind = creditKind(asStrings(record.get("kinds")));
      if (artist == null || release == null || !kind) continue;
      add("artist", artist, "release", release, kind);
    }
  }

  if (labels.length > 0 && releases.length > 0) {
    const records = await run(
      `MATCH (l:Label)-[:ISSUED]->(r:Release)
       WHERE l.discogsId IN $labels AND r.discogsId IN $releases
       RETURN l.discogsId AS label, r.discogsId AS release`,
      { labels, releases },
    );
    for (const record of records) {
      const label = asNumber(record.get("label"));
      const release = asNumber(record.get("release"));
      if (label == null || release == null) continue;
      add("label", label, "release", release, "ISSUED");
    }
  }

  if (artists.length > 1) {
    const alias = await run(
      `MATCH (a:Artist)-[:ALIAS_OF]-(b:Artist)
       WHERE a.discogsId IN $artists AND b.discogsId IN $artists AND a.discogsId < b.discogsId
       RETURN a.discogsId AS left, b.discogsId AS right`,
      { artists },
    );
    for (const record of alias) {
      const left = asNumber(record.get("left"));
      const right = asNumber(record.get("right"));
      if (left == null || right == null) continue;
      add("artist", left, "artist", right, "ALIAS_OF");
    }
    const members = await run(
      `MATCH (a:Artist)-[:MEMBER_OF]->(b:Artist)
       WHERE a.discogsId IN $artists AND b.discogsId IN $artists
       RETURN a.discogsId AS member, b.discogsId AS group`,
      { artists },
    );
    for (const record of members) {
      const member = asNumber(record.get("member"));
      const group = asNumber(record.get("group"));
      if (member == null || group == null) continue;
      add("artist", member, "artist", group, "MEMBER_OF");
    }
  }

  if (labels.length > 1) {
    const records = await run(
      `MATCH (child:Label)-[:SUBLABEL_OF]->(parent:Label)
       WHERE child.discogsId IN $labels AND parent.discogsId IN $labels
       RETURN child.discogsId AS child, parent.discogsId AS parent`,
      { labels },
    );
    for (const record of records) {
      const child = asNumber(record.get("child"));
      const parent = asNumber(record.get("parent"));
      if (child == null || parent == null) continue;
      add("label", child, "label", parent, "SUBLABEL_OF");
    }
  }

  return links;
}

function creditKind(kinds: string[]): GraphLinkKind | null {
  if (kinds.includes("PRIMARY_ON")) return "PRIMARY_ON";
  if (kinds.includes("REMIXED")) return "REMIXED";
  if (kinds.includes("APPEARS_ON")) return "APPEARS_ON";
  return null;
}

function idsOf(nodes: Neighbor[], type: EntityType): number[] {
  return nodes.filter((node) => node.type === type).map((node) => node.id);
}

function unique(ids: number[]): number[] {
  return [...new Set(ids)];
}

function key(type: EntityType, id: number): string {
  return `${type}:${id}`;
}

async function run(cypher: string, params: Record<string, unknown>) {
  return withSession(async (session) => (await session.run(cypher, params)).records);
}
