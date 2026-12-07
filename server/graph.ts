import { asNumber, asString, withSession } from "../shared/db.js";
import { keepSeedComponent } from "../shared/connected.js";
import { DEFAULT_NODE_CAP, MAX_NODE_CAP, MIN_NODE_CAP } from "../shared/constants.js";
import type { EntityType, ExploreMode, GraphLink, GraphNode, GraphPayload, Seed } from "../shared/types.js";
import { neoLabel } from "./cypher.js";
import { packConnections, seedFullyPacked, splitShares, type BridgedPiece, type CatalogPiece, type SeedCatalog } from "./packGraph.js";
import { relatedDetailed, resolveSeed, uniqueSeeds } from "./queries.js";

/** Connections draws the one-hop catalog. Related unions one same-type neighborhood per seed. */
export async function graphFor(seeds: Seed[], mode: ExploreMode, nodeCap = DEFAULT_NODE_CAP): Promise<GraphPayload> {
  const cap = Math.min(MAX_NODE_CAP, Math.max(MIN_NODE_CAP, Math.round(nodeCap)));
  seeds = uniqueSeeds(await Promise.all(seeds.map(resolveSeed)));
  if (seeds.length === 0) return { nodes: [], links: [] };
  if (mode !== "connections") {
    const payload = await relatedGraph(seeds, cap);
    return keepSeedComponent(payload.nodes, payload.links);
  }
  const { payload, catalogs } = await connectionsGraph(seeds, cap);
  const kept = keepSeedComponent(payload.nodes, payload.links);
  const keptIds = new Set(kept.nodes.map((node) => node.id));
  const closedSeeds = catalogs
    .filter((catalog) => seedFullyPacked(catalog, keptIds, cap))
    .map((catalog) => `${catalog.seed.type}:${catalog.seed.id}`);
  return { ...kept, closedSeeds };
}

async function connectionsGraph(seeds: Seed[], cap: number): Promise<{ payload: GraphPayload; catalogs: SeedCatalog[] }> {
  const catalogs = await Promise.all(seeds.map((seed) => seedCatalog(seed, cap)));
  const nodes = new Map(packConnections(catalogs, cap).map((node) => [node.id, node]));
  const links: GraphLink[] = [];
  await linkAmong(nodes, links);
  return { payload: { nodes: [...nodes.values()], links }, catalogs };
}

async function relatedGraph(seeds: Seed[], cap: number): Promise<GraphPayload> {
  const shares = splitShares(cap, seeds.length);
  const parts = await Promise.all(seeds.map((seed, index) => neighborhood([seed], seed.type, shares[index])));
  const { nodes, links } = unionGraphs(parts);
  await linkAmong(nodes, links);
  return { nodes: [...nodes.values()], links };
}

/** One seed's related neighborhood, the way a single related query draws it today. `cap` counts the seed. */
async function neighborhood(seeds: Seed[], target: EntityType, cap: number): Promise<GraphPayload> {
  const rows = await relatedDetailed(seeds, target, 12);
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
  for (const row of rows) {
    for (const bridge of row.bridges) add(bridge.type, bridge.id, bridge.name, false);
  }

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
      const source = `${partial.seed.type}:${partial.seed.id}`;
      if (!nodes.has(source) || partial.score <= 0) continue;
      pushLink({ source, target: targetId, kind: "SIMILAR", score: roundScore(partial.score) });
    }
  }

  await addStructuralLinks(nodes, links, cap, seeds.filter((seed) => seed.type === "release").map((seed) => seed.id));
  return { nodes: [...nodes.values()], links };
}

async function addStructuralLinks(
  nodes: Map<string, GraphNode>,
  links: GraphLink[],
  cap: number,
  seedReleaseIds: number[],
): Promise<void> {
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

  await withSession(async (session) => {
    if (artistIds.length > 0 && labelIds.length > 0) {
      const paths = await session.run(
        `MATCH (shown:Artist)-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label)
         WHERE shown.discogsId IN $artistIds AND l.discogsId IN $labelIds
         WITH shown, l, r, collect(DISTINCT type(c)) AS credits
         ORDER BY CASE WHEN r.discogsId IN $seedReleaseIds THEN 1 ELSE 0 END DESC, coalesce(r.year, 0) DESC
         UNWIND credits AS credit
         RETURN shown.discogsId AS artistId, r.discogsId AS releaseId, r.title AS title, r.year AS year,
                l.discogsId AS labelId, credit
         LIMIT ${Math.max(80, cap * 2)}`,
        { artistIds, labelIds, seedReleaseIds },
      );
      for (const record of paths.records) {
        const artist = nodeKey(nodes, "artist", asNumber(record.get("artistId")));
        const label = nodeKey(nodes, "label", asNumber(record.get("labelId")));
        const release = addIfRoom(
          nodes,
          cap,
          "release",
          asNumber(record.get("releaseId")),
          asString(record.get("title")),
          asNumber(record.get("year")),
        );
        const credit = String(record.get("credit"));
        if (release && label) pushLink({ source: label, target: release, kind: "ISSUED" });
        if (release && artist && isCredit(credit)) pushLink({ source: artist, target: release, kind: credit });
      }
    }

    if (artistIds.length > 0) {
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

    if (labelIds.length > 0) {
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

function unionGraphs(parts: GraphPayload[]): { nodes: Map<string, GraphNode>; links: GraphLink[] } {
  const nodes = new Map<string, GraphNode>();
  const links: GraphLink[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    for (const node of part.nodes) {
      const existing = nodes.get(node.id);
      if (!existing) {
        nodes.set(node.id, { ...node });
        continue;
      }
      existing.seed = existing.seed || node.seed;
      if (existing.year == null && node.year != null) existing.year = node.year;
    }
    for (const link of part.links) {
      const key = `${link.kind}|${link.source}|${link.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push(link);
    }
  }
  return { nodes, links };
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
      bridged: [],
      releases: [],
      directs: [],
    };
    if (seed.type === "artist") {
      catalog.aliases = pieces(await session.run(
        `MATCH (seed:Artist {discogsId: $id})-[:ALIAS_OF]-(alias:Artist)
         WHERE alias <> seed
         RETURN DISTINCT alias.discogsId AS id, alias.name AS name
         ORDER BY alias.name
         LIMIT ${take}`,
        { id: seed.id },
      ), "artist");
      catalog.bridged = bridges(await session.run(
        `MATCH (seed:Artist {discogsId: $id})-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label)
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
         WHERE coalesce(a.bridge, false) = false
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
         WHERE coalesce(a.bridge, false) = false
         RETURN DISTINCT a.discogsId AS id, a.name AS name`,
        { id: seed.id },
      );
      const labels = await session.run(
        `MATCH (l:Label)-[:ISSUED]->(r:Release {discogsId: $id})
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
