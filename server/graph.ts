import { asNumber, asString, asStrings, withSession } from "../shared/db.js";
import { keepSeedComponent } from "../shared/connected.js";
import { DEFAULT_NODE_CAP, IDENTITY_CAP, MAX_NODE_CAP, MIN_NODE_CAP, RELATED_LIST_LIMIT } from "../shared/constants.js";
import type { EntityType, ExploreMode, GraphLink, GraphNode, GraphPayload, Seed } from "../shared/types.js";
import { catalog as listed, neoLabel } from "./cypher.js";
import { packConnections, seedFullyPacked, type BridgedPiece, type CatalogPiece, type SeedCatalog } from "./packGraph.js";
import { relatedDetailed, resolveSeed, uniqueSeeds, type DetailedRow } from "./queries.js";
import { attachGraphThumbs } from "./images.js";
import { bridgeReleases, CATALOG_CAP, newest, strongest } from "./rank.js";

/** Connections draws the one-hop catalog. Related draws one neighborhood for the selected target. */
export async function graphFor(
  seeds: Seed[],
  mode: ExploreMode,
  nodeCap = DEFAULT_NODE_CAP,
  target?: EntityType,
): Promise<GraphPayload> {
  const cap = Math.min(MAX_NODE_CAP, Math.max(MIN_NODE_CAP, Math.round(nodeCap)));
  seeds = uniqueSeeds(await Promise.all(seeds.map(resolveSeed)));
  if (seeds.length === 0) return { nodes: [], links: [] };
  if (mode !== "connections") {
    const chosen = target && seeds.some((seed) => seed.type === target) ? target : seeds[0]!.type;
    const payload = await relatedGraph(seeds, chosen, cap);
    const kept = keepSeedComponent(payload.nodes, payload.links);
    await attachGraphExtras(kept.nodes);
    return kept;
  }
  const { payload, catalogs } = await connectionsGraph(seeds, cap);
  const kept = keepSeedComponent(payload.nodes, payload.links);
  await attachGraphExtras(kept.nodes);
  const keptIds = new Set(kept.nodes.map((node) => node.id));
  const closedSeeds = catalogs
    .filter((catalog) => seedFullyPacked(catalog, keptIds, cap))
    .map((catalog) => `${catalog.seed.type}:${catalog.seed.id}`);
  return { ...kept, closedSeeds };
}

/** Thumbnails plus the short fields the hover label needs. */
export async function attachGraphExtras(nodes: GraphNode[]): Promise<void> {
  await Promise.all([attachGraphThumbs(nodes), attachGraphCaptions(nodes)]);
}

/** Release styles and artist/label profiles for the hover label subtext. */
export async function attachGraphCaptions(nodes: GraphNode[]): Promise<void> {
  if (nodes.length === 0) return;
  const ids: Record<EntityType, number[]> = { artist: [], label: [], release: [] };
  for (const node of nodes) ids[node.entityType].push(node.discogsId);
  const profiles = new Map<string, string | null>();
  const styles = new Map<string, string[]>();
  await withSession(async (session) => {
    if (ids.artist.length > 0) {
      const result = await session.run(
        `UNWIND $ids AS id MATCH (n:Artist {discogsId: id}) RETURN id, n.profile AS profile`,
        { ids: ids.artist },
      );
      for (const record of result.records) {
        const id = asNumber(record.get("id"));
        if (id == null) continue;
        profiles.set(`artist:${id}`, plainBlurb(asString(record.get("profile"))));
      }
    }
    if (ids.label.length > 0) {
      const result = await session.run(
        `UNWIND $ids AS id MATCH (n:Label {discogsId: id}) RETURN id, n.profile AS profile`,
        { ids: ids.label },
      );
      for (const record of result.records) {
        const id = asNumber(record.get("id"));
        if (id == null) continue;
        profiles.set(`label:${id}`, plainBlurb(asString(record.get("profile"))));
      }
    }
    if (ids.release.length > 0) {
      const result = await session.run(
        `UNWIND $ids AS id MATCH (n:Release {discogsId: id}) RETURN id, n.styles AS styles`,
        { ids: ids.release },
      );
      for (const record of result.records) {
        const id = asNumber(record.get("id"));
        if (id == null) continue;
        styles.set(`release:${id}`, asStrings(record.get("styles")));
      }
    }
  });
  for (const node of nodes) {
    const key = `${node.entityType}:${node.discogsId}`;
    if (node.entityType === "release") node.styles = styles.get(key) ?? [];
    else node.profile = profiles.get(key) ?? null;
  }
}

/** Strip Discogs markup and keep the blurb short for the graph payload. */
function plainBlurb(raw: string | null): string | null {
  if (!raw) return null;
  const text = raw
    .replace(/\r\n/g, "\n")
    .replace(/\[url=[^\]]*\]([\s\S]*?)\[\/url\]/gi, "$1")
    .replace(/\[\/?(?:b|i|u|s)\]/gi, "")
    .replace(/\[(?:a|l|r|m)=([^\]]+)\]/gi, "$1")
    .replace(/\[(?:a|l|r|m)\d+\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > 240 ? `${text.slice(0, 239).trimEnd()}…` : text;
}

async function connectionsGraph(seeds: Seed[], cap: number): Promise<{ payload: GraphPayload; catalogs: SeedCatalog[] }> {
  const catalogs = await Promise.all(seeds.map((seed) => seedCatalog(seed, cap)));
  const nodes = new Map(packConnections(catalogs, cap).map((node) => [node.id, node]));
  const links: GraphLink[] = [];
  await linkAmong(nodes, links);
  return { payload: { nodes: [...nodes.values()], links }, catalogs };
}

async function relatedGraph(seeds: Seed[], target: EntityType, cap: number): Promise<GraphPayload> {
  const rows = await relatedDetailed(seeds, target, RELATED_LIST_LIMIT);
  const nodes = new Map<string, GraphNode>();
  const add = (type: EntityType, id: number, name: string, seed: boolean, year: number | null = null): string | null => {
    const key = `${type}:${id}`;
    const existing = nodes.get(key);
    if (existing) {
      existing.seed = existing.seed || seed;
      if (existing.year == null && year != null) existing.year = year;
      return key;
    }
    if (nodes.size >= cap && !seed) return null;
    nodes.set(key, { id: key, entityType: type, discogsId: id, name, seed, year });
    return key;
  };

  for (const seed of seeds) {
    const card = await lookupCard(seed);
    add(seed.type, seed.id, card.name, true, card.year);
  }
  for (const row of rows) add(row.type, row.id, row.name, false, row.year);

  const links: GraphLink[] = [];
  const seen = new Set<string>();
  const pushLink = (link: GraphLink) => {
    const key = `${link.kind}|${link.source}|${link.target}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push(link);
  };
  for (const row of rows) {
    const targetId = `${row.type}:${row.id}`;
    if (!nodes.has(targetId)) continue;
    for (const partial of row.partials) {
      if (!partial.similar || partial.score <= 0) continue;
      const source = `${partial.seed.type}:${partial.seed.id}`;
      if (!nodes.has(source)) continue;
      pushLink({ source, target: targetId, kind: "SIMILAR", score: roundScore(partial.score) });
    }
  }

  await explainRelated(nodes, rows, seeds, target, cap);
  await linkAmong(nodes, links);
  return { nodes: [...nodes.values()], links };
}

const BRIDGE_LIMIT = 3;

type ReleaseSide = { artistId: number; labelId: number; limit: number };
type FoundRelease = { id: number; title: string; year: number | null; rank: number; labelIds: number[] };
type ArtistBridge = { artistId: number; labelId: number; seedLabelIds: number[] };

/** Catalog ties draw up to four releases. A shared artist or label draws both ends of the bridge. */
async function explainRelated(
  nodes: Map<string, GraphNode>,
  rows: DetailedRow[],
  seeds: Seed[],
  target: EntityType,
  cap: number,
): Promise<void> {
  const seedLabelIds = seeds.filter((seed) => seed.type === "label").map((seed) => seed.id);
  const seedArtistIds = seeds.filter((seed) => seed.type === "artist").map((seed) => seed.id);
  const sides = new Map<string, ReleaseSide>();
  const bridges: ArtistBridge[] = [];
  const bareReleases: { releaseId: number; labelId: number | null }[] = [];
  const remember = (side: ReleaseSide) => {
    const key = `${side.artistId}:${side.labelId}`;
    const current = sides.get(key);
    if (!current || side.limit > current.limit) sides.set(key, side);
  };

  for (const row of rows) {
    if (!nodes.has(`${row.type}:${row.id}`)) continue;
    if (target === "artist" && row.type === "artist") {
      const labels = strongest(
        row.bridges.filter((bridge) => bridge.type === "label"),
        BRIDGE_LIMIT,
      );
      if (labels.length > 0) {
        for (const label of labels) {
          if (!addIfRoom(nodes, cap, "label", label.id, label.name)) continue;
          const shared = row.sharedReleases.filter((release) => (release.labelIds ?? []).includes(label.id));
          const pick = newest(shared.map((release) => ({ ...release, year: release.year ?? null })));
          if (pick) {
            addIfRoom(nodes, cap, "release", pick.id, pick.title, pick.year ?? null);
          } else {
            remember({ artistId: row.id, labelId: label.id, limit: 1 });
            for (const artistId of seedArtistIds) {
              if (artistId !== row.id) remember({ artistId, labelId: label.id, limit: 1 });
            }
          }
        }
      } else {
        const shared = [...row.sharedReleases]
          .sort((a, b) => (b.year ?? -1) - (a.year ?? -1) || a.id - b.id)
          .slice(0, BRIDGE_LIMIT);
        for (const release of shared) {
          if (!addIfRoom(nodes, cap, "release", release.id, release.title, release.year ?? null)) continue;
          const labelId = release.labelIds?.find((id) => id > 0) ?? null;
          bareReleases.push({ releaseId: release.id, labelId });
        }
      }
      for (const partial of row.partials) {
        if (partial.similar || partial.seed.type !== "label") continue;
        if (!nodes.has(`label:${partial.seed.id}`)) continue;
        remember({ artistId: row.id, labelId: partial.seed.id, limit: CATALOG_CAP });
      }
    } else if (target === "label" && row.type === "label") {
      const artists = strongest(
        row.bridges.filter((bridge) => bridge.type === "artist"),
        BRIDGE_LIMIT,
      );
      for (const artist of artists) {
        if (!addIfRoom(nodes, cap, "artist", artist.id, artist.name)) continue;
        bridges.push({ artistId: artist.id, labelId: row.id, seedLabelIds });
        remember({ artistId: artist.id, labelId: row.id, limit: 1 });
        for (const labelId of seedLabelIds) remember({ artistId: artist.id, labelId, limit: 1 });
      }
      for (const partial of row.partials) {
        if (partial.similar || partial.seed.type !== "artist") continue;
        if (!nodes.has(`artist:${partial.seed.id}`)) continue;
        remember({ artistId: partial.seed.id, labelId: row.id, limit: CATALOG_CAP });
      }
    } else if (target === "release" && row.type === "release") {
      for (const bridge of strongest(row.bridges, BRIDGE_LIMIT)) {
        addIfRoom(nodes, cap, bridge.type, bridge.id, bridge.name);
      }
    }
  }

  const found = await releasesForSides([...sides.values()]);
  const take = (artistId: number, labelId: number, limit: number) =>
    (found.get(`${artistId}:${labelId}`) ?? []).slice(0, limit);
  const drawnByBridge = new Set<string>();
  for (const bridge of bridges) {
    const related = take(bridge.artistId, bridge.labelId, 1)[0] ?? null;
    const onSeed = new Map<number, FoundRelease>();
    for (const labelId of bridge.seedLabelIds) {
      const pick = take(bridge.artistId, labelId, 1)[0];
      if (pick) onSeed.set(labelId, pick);
    }
    for (const pick of bridgeReleases(related, onSeed, bridge.seedLabelIds)) {
      addIfRoom(nodes, cap, "release", pick.id, pick.title, pick.year);
    }
    drawnByBridge.add(`${bridge.artistId}:${bridge.labelId}`);
    for (const labelId of bridge.seedLabelIds) drawnByBridge.add(`${bridge.artistId}:${labelId}`);
  }
  for (const side of sides.values()) {
    if (side.limit <= 1 && drawnByBridge.has(`${side.artistId}:${side.labelId}`)) continue;
    for (const pick of take(side.artistId, side.labelId, side.limit)) {
      addIfRoom(nodes, cap, "release", pick.id, pick.title, pick.year);
    }
  }
  if (bareReleases.length > 0) {
    const labels = await issuingLabels(bareReleases);
    for (const label of labels) addIfRoom(nodes, cap, "label", label.id, label.name);
  }
}

async function releasesForSides(sides: ReleaseSide[]): Promise<Map<string, FoundRelease[]>> {
  const found = new Map<string, FoundRelease[]>();
  if (sides.length === 0) return found;
  return withSession(async (session) => {
    const result = await session.run(
      `UNWIND $sides AS side
       CALL {
         WITH side
         MATCH (a:Artist {discogsId: side.artistId})-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label {discogsId: side.labelId})
         WITH r, max(CASE WHEN c:PRIMARY_ON THEN 2 WHEN c:APPEARS_ON THEN 1 ELSE 0 END) AS rank
         ORDER BY rank DESC, coalesce(r.year, 0) DESC, r.discogsId
         LIMIT ${CATALOG_CAP}
         OPTIONAL MATCH (issuing:Label)-[:ISSUED]->(r)
         WHERE ${listed("issuing")}
         WITH r, rank, collect(DISTINCT issuing.discogsId) AS labelIds
         RETURN r.discogsId AS id, r.title AS title, r.year AS year, rank, labelIds
       }
       RETURN side.artistId AS artistId, side.labelId AS labelId, id, title, year, rank, labelIds`,
      { sides },
    );
    for (const record of result.records) {
      const artistId = asNumber(record.get("artistId"));
      const labelId = asNumber(record.get("labelId"));
      const id = asNumber(record.get("id"));
      if (artistId == null || labelId == null || id == null) continue;
      const key = `${artistId}:${labelId}`;
      const list = found.get(key) ?? [];
      list.push({
        id,
        title: asString(record.get("title")) ?? String(id),
        year: asNumber(record.get("year")),
        rank: asNumber(record.get("rank")) ?? 0,
        labelIds: [...new Set([labelId, ...asIdList(record.get("labelIds"))])],
      });
      found.set(key, list);
    }
    for (const list of found.values()) {
      list.sort((a, b) => b.rank - a.rank || (b.year ?? -1) - (a.year ?? -1) || a.id - b.id);
    }
    return found;
  });
}

function asIdList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asNumber(item)).filter((id): id is number => id != null && id > 0);
}

async function issuingLabels(releases: { releaseId: number; labelId: number | null }[]): Promise<{ id: number; name: string }[]> {
  const prefer = new Map(releases.map((release) => [release.releaseId, release.labelId]));
  return withSession(async (session) => {
    const result = await session.run(
      `MATCH (l:Label)-[:ISSUED]->(r:Release)
       WHERE r.discogsId IN $releaseIds AND ${listed("l")}
       RETURN r.discogsId AS releaseId, l.discogsId AS id, l.name AS name
       ORDER BY l.name`,
      { releaseIds: releases.map((release) => release.releaseId) },
    );
    const chosen = new Map<number, { id: number; name: string }>();
    for (const record of result.records) {
      const releaseId = asNumber(record.get("releaseId"));
      const id = asNumber(record.get("id"));
      if (releaseId == null || id == null) continue;
      const current = chosen.get(releaseId);
      const wanted = prefer.get(releaseId);
      if (!current || id === wanted) chosen.set(releaseId, { id, name: asString(record.get("name")) ?? String(id) });
    }
    return [...chosen.values()];
  });
}

function addIfRoom(
  nodes: Map<string, GraphNode>,
  cap: number,
  type: EntityType,
  id: number | null,
  name: string | null,
  year: number | null = null,
): string | null {
  if (id == null) return null;
  const key = `${type}:${id}`;
  const existing = nodes.get(key);
  if (existing) {
    if (existing.year == null && year != null) existing.year = year;
    return key;
  }
  if (nodes.size >= cap) return null;
  nodes.set(key, { id: key, entityType: type, discogsId: id, name: name ?? String(id), seed: false, year });
  return key;
}

function nodeKey(nodes: Map<string, GraphNode>, type: EntityType, id: number | null): string | null {
  if (id == null) return null;
  const key = `${type}:${id}`;
  return nodes.has(key) ? key : null;
}

/** Catalog, alias, membership, and sublabel edges whose ends are both already plotted. */
async function linkAmong(nodes: Map<string, GraphNode>, links: GraphLink[]): Promise<void> {
  const seen = new Set(links.map((link) => `${link.kind}|${link.source}|${link.target}`));
  const pushLink = (link: GraphLink) => {
    const key = `${link.kind}|${link.source}|${link.target}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push(link);
  };
  const ids = (type: EntityType) =>
    [...nodes.values()].filter((node) => node.entityType === type).map((node) => node.discogsId);
  const artistIds = ids("artist");
  const labelIds = ids("label");
  const releaseIds = ids("release");
  if (artistIds.length === 0 && labelIds.length === 0 && releaseIds.length === 0) return;

  await withSession(async (session) => {
    if (artistIds.length > 0 && releaseIds.length > 0) {
      const credits = await session.run(
        `MATCH (shown:Artist)-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
         WHERE shown.discogsId IN $artistIds AND r.discogsId IN $releaseIds
         RETURN shown.discogsId AS artistId, r.discogsId AS releaseId, collect(DISTINCT type(c)) AS credits`,
        { artistIds, releaseIds },
      );
      for (const record of credits.records) {
        const artist = nodeKey(nodes, "artist", asNumber(record.get("artistId")));
        const release = nodeKey(nodes, "release", asNumber(record.get("releaseId")));
        const kinds = record.get("credits");
        if (!artist || !release || !Array.isArray(kinds)) continue;
        for (const credit of kinds) {
          const kind = String(credit);
          if (isCredit(kind)) pushLink({ source: artist, target: release, kind });
        }
      }
    }

    if (labelIds.length > 0 && releaseIds.length > 0) {
      const issued = await session.run(
        `MATCH (l:Label)-[:ISSUED]->(r:Release)
         WHERE l.discogsId IN $labelIds AND r.discogsId IN $releaseIds
         RETURN l.discogsId AS labelId, r.discogsId AS releaseId`,
        { labelIds, releaseIds },
      );
      for (const record of issued.records) {
        const label = nodeKey(nodes, "label", asNumber(record.get("labelId")));
        const release = nodeKey(nodes, "release", asNumber(record.get("releaseId")));
        if (label && release) pushLink({ source: label, target: release, kind: "ISSUED" });
      }
    }

    if (artistIds.length > 1) {
      const people = await session.run(
        `MATCH (a:Artist)-[rel:ALIAS_OF|MEMBER_OF]->(b:Artist)
         WHERE a.discogsId IN $artistIds AND b.discogsId IN $artistIds
         RETURN a.discogsId AS fromId, b.discogsId AS toId, type(rel) AS kind`,
        { artistIds },
      );
      for (const record of people.records) {
        const source = nodeKey(nodes, "artist", asNumber(record.get("fromId")));
        const target = nodeKey(nodes, "artist", asNumber(record.get("toId")));
        const kind = String(record.get("kind"));
        if (source && target && (kind === "ALIAS_OF" || kind === "MEMBER_OF")) pushLink({ source, target, kind });
      }
    }

    if (labelIds.length > 1) {
      const family = await session.run(
        `MATCH (child:Label)-[:SUBLABEL_OF]->(parent:Label)
         WHERE child.discogsId IN $labelIds AND parent.discogsId IN $labelIds
         RETURN child.discogsId AS childId, parent.discogsId AS parentId`,
        { labelIds },
      );
      for (const record of family.records) {
        const source = nodeKey(nodes, "label", asNumber(record.get("childId")));
        const target = nodeKey(nodes, "label", asNumber(record.get("parentId")));
        if (source && target) pushLink({ source, target, kind: "SUBLABEL_OF" });
      }
    }
  });
}

function roundScore(score: number): number {
  return Math.round(score * 1000) / 1000;
}

function isCredit(credit: string): credit is "PRIMARY_ON" | "APPEARS_ON" | "REMIXED" {
  return credit === "PRIMARY_ON" || credit === "APPEARS_ON" || credit === "REMIXED";
}

async function lookupCard(seed: Seed): Promise<{ name: string; year: number | null }> {
  const field = seed.type === "release" ? "n.title" : "n.name";
  return withSession(async (session) => {
    const result = await session.run(
      `MATCH (n:${neoLabel(seed.type)} {discogsId: $id}) RETURN ${field} AS name, n.year AS year`,
      { id: seed.id },
    );
    const record = result.records[0];
    if (!record) return { name: String(seed.id), year: null };
    return { name: String(record.get("name")), year: asNumber(record.get("year")) };
  });
}

/** Ranked candidates for one seed. The bridge release is the newest on that artist–label pair. */
async function seedCatalog(seed: Seed, limit: number): Promise<SeedCatalog> {
  const take = Math.max(1, Math.round(limit));
  return withSession(async (session) => {
    const field = seed.type === "release" ? "n.title" : "n.name";
    const card = await session.run(
      `MATCH (n:${neoLabel(seed.type)} {discogsId: $id}) RETURN ${field} AS name, n.year AS year`,
      { id: seed.id },
    );
    const record = card.records[0];
    const catalog: SeedCatalog = {
      seed: {
        type: seed.type,
        id: seed.id,
        name: record ? String(record.get("name")) : String(seed.id),
        year: record ? asNumber(record.get("year")) : null,
      },
      aliases: [],
      members: [],
      bridged: [],
      releases: [],
      directs: [],
    };
    if (seed.type === "artist") {
      catalog.aliases = pieces(await session.run(
        `MATCH (seed:Artist {discogsId: $id})-[:ALIAS_OF]-(alias:Artist)
         WHERE alias <> seed AND ${listed("alias")}
         WITH DISTINCT alias
         OPTIONAL MATCH (alias)-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
         WITH alias, count(DISTINCT r) AS releases
         RETURN alias.discogsId AS id, alias.name AS name
         ORDER BY releases DESC, alias.name
         LIMIT ${IDENTITY_CAP}`,
        { id: seed.id },
      ), "artist");
      catalog.members = pieces(await session.run(
        `MATCH (seed:Artist {discogsId: $id})-[:MEMBER_OF]-(member:Artist)
         WHERE member <> seed AND ${listed("member")}
         WITH DISTINCT member
         OPTIONAL MATCH (member)-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
         WITH member, count(DISTINCT r) AS releases
         RETURN member.discogsId AS id, member.name AS name
         ORDER BY releases DESC, member.name
         LIMIT ${IDENTITY_CAP}`,
        { id: seed.id },
      ), "artist");
      catalog.bridged = bridges(await session.run(
        `MATCH (seed:Artist {discogsId: $id})-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label)
         WHERE ${listed("l")}
         WITH seed, l, count(DISTINCT r) AS releases
         ORDER BY releases DESC, l.name
         LIMIT ${take}
         CALL {
           WITH seed, l
           MATCH (seed)-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(bridge:Release)<-[:ISSUED]-(l)
           RETURN bridge.discogsId AS releaseId, bridge.title AS releaseName, bridge.year AS releaseYear
           ORDER BY coalesce(bridge.year, 0) DESC, bridge.discogsId
           LIMIT 1
         }
         RETURN l.discogsId AS id, l.name AS name, releaseId, releaseName, releaseYear
         ORDER BY releases DESC, l.name`,
        { id: seed.id },
      ), "label");
      catalog.releases = pieces(await session.run(
        `MATCH (seed:Artist {discogsId: $id})-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
         WITH DISTINCT r
         ORDER BY coalesce(r.year, 0) DESC, r.discogsId
         LIMIT ${take}
         RETURN r.discogsId AS id, r.title AS name, r.year AS year`,
        { id: seed.id },
      ), "release");
    } else if (seed.type === "label") {
      catalog.bridged = bridges(await session.run(
        `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)<-[:PRIMARY_ON|APPEARS_ON|REMIXED]-(a:Artist)
         WHERE ${listed("a")}
         WITH l, a, count(DISTINCT r) AS releases
         ORDER BY releases DESC, a.name
         LIMIT ${take}
         CALL {
           WITH l, a
           MATCH (l)-[:ISSUED]->(bridge:Release)<-[:PRIMARY_ON|APPEARS_ON|REMIXED]-(a)
           RETURN bridge.discogsId AS releaseId, bridge.title AS releaseName, bridge.year AS releaseYear
           ORDER BY coalesce(bridge.year, 0) DESC, bridge.discogsId
           LIMIT 1
         }
         RETURN a.discogsId AS id, a.name AS name, releaseId, releaseName, releaseYear
         ORDER BY releases DESC, a.name`,
        { id: seed.id },
      ), "artist");
      catalog.releases = pieces(await session.run(
        `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)
         WITH DISTINCT r
         ORDER BY coalesce(r.year, 0) DESC, r.discogsId
         LIMIT ${take}
         RETURN r.discogsId AS id, r.title AS name, r.year AS year`,
        { id: seed.id },
      ), "release");
    } else {
      const artists = await session.run(
        `MATCH (a:Artist)-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release {discogsId: $id})
         WHERE ${listed("a")}
         RETURN DISTINCT a.discogsId AS id, a.name AS name`,
        { id: seed.id },
      );
      const labels = await session.run(
        `MATCH (l:Label)-[:ISSUED]->(r:Release {discogsId: $id})
         WHERE ${listed("l")}
         RETURN DISTINCT l.discogsId AS id, l.name AS name`,
        { id: seed.id },
      );
      catalog.directs = [...pieces(artists, "artist"), ...pieces(labels, "label")].sort(
        (a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type) || a.id - b.id,
      );
    }
    return catalog;
  });
}

function pieces(result: { records: SessionRecord[] }, type: EntityType): CatalogPiece[] {
  const items: CatalogPiece[] = [];
  for (const record of result.records) {
    const item = catalogPiece(type, asNumber(field(record, "id")), asString(field(record, "name")), asNumber(field(record, "year")));
    if (item) items.push(item);
  }
  return items;
}

function bridges(result: { records: SessionRecord[] }, type: EntityType): BridgedPiece[] {
  const items: BridgedPiece[] = [];
  for (const record of result.records) {
    const node = catalogPiece(type, asNumber(field(record, "id")), asString(field(record, "name")), null);
    const release = catalogPiece(
      "release",
      asNumber(field(record, "releaseId")),
      asString(field(record, "releaseName")),
      asNumber(field(record, "releaseYear")),
    );
    if (node && release) items.push({ node, release });
  }
  return items;
}

function field(record: SessionRecord, key: string): unknown {
  return record.has(key) ? record.get(key) : null;
}

function catalogPiece(type: EntityType, id: number | null, name: string | null, year: number | null): CatalogPiece | null {
  if (id == null) return null;
  return { type, id, name: name ?? String(id), year };
}

type SessionRecord = { has: (key: string) => boolean; get: (key: string) => unknown };
