import type { Record as NeoRecord } from "neo4j-driver";
import { asNumber, asString, asStrings, withSession } from "../shared/db.js";
import type { EntityDetail, EntitySummary, EntityType, ExploreMode, IssuedLabel, RelatedRow, ReleaseEdition, SearchHit, Seed } from "../shared/types.js";
import { aboutFromDiscogs } from "./discogsText.js";
import { catalog, neoLabel, parseJson } from "./cypher.js";
import { IDENTITY_CAP } from "../shared/constants.js";
import { catalogScore, orderConnectionReleases, releaseTieScore, type TieRole } from "./rank.js";
import {
  catalogLine,
  creditSentence,
  formatReasons,
  releaseSpan,
  type NameBridge,
  type ReasonInput,
  type ReleaseBridge,
  type ScoreInput,
} from "./reasons.js";

export type DetailedRow = RelatedRow & {
  bridges: { type: EntityType; id: number; name: string; weight: number }[];
  sharedReleases: ReleaseBridge[];
  partials: { seed: Seed; score: number; similar: boolean }[];
};

type Hit = {
  type: EntityType;
  id: number;
  name: string;
  score: number;
  thumbUrl: string | null;
  year: number | null;
  country: string | null;
  genres: string[];
  styles: string[];
  reason: ReasonInput;
  bridges: { type: EntityType; id: number; name: string; weight?: number }[];
};

const EMPTY_CARD = { year: null, country: null, genres: [] as string[], styles: [] as string[] };

export async function search(q: string): Promise<SearchHit[]> {
  const term = q.trim();
  if (!term) return [];
  const lucene = toLucene(term);
  const [artists, labels, releases] = await Promise.all([
    fulltext("artistSearch", lucene, "artist"),
    fulltext("labelSearch", lucene, "label"),
    fulltext("releaseSearch", lucene, "release"),
  ]);
  const needle = term.toLowerCase();
  const pools = { artist: artists, label: labels, release: releases };
  const exact = (hit: { name: string }) => hit.name.trim().toLowerCase() === needle;
  const pinned = (["artist", "label", "release"] as const).flatMap((type) => {
    const matches = pools[type].filter(exact).sort((a, b) => b.rank - a.rank);
    return type === "artist" ? matches : matches.slice(0, 1);
  });
  const seen = new Set(pinned.map((hit) => `${hit.type}:${hit.id}`));
  const rest = (["artist", "label", "release"] as const)
    .flatMap((type) =>
      pools[type]
        .filter((hit) => !seen.has(`${hit.type}:${hit.id}`))
        .sort((a, b) => b.rank - a.rank)
        .slice(0, 8),
    )
    .sort((a, b) => b.rank - a.rank);
  return [...pinned, ...rest].slice(0, 12).map(({ rank: _rank, ...hit }) => hit);
}

export async function related(seeds: Seed[], target: EntityType, limit = 25): Promise<RelatedRow[]> {
  const detailed = await relatedDetailed(seeds, target, limit);
  return detailed.map(withoutGraphFields);
}

type Bucket = {
  type: EntityType;
  id: number;
  name: string;
  score: number;
  thumbUrl: string | null;
  year: number | null;
  country: string | null;
  genres: string[];
  styles: string[];
  bridges: DetailedRow["bridges"];
  sharedReleases: ReleaseBridge[];
  inputs: ReasonInput[];
  partials: { seed: Seed; score: number; similar: boolean }[];
};

/** Merge one neighborhood per seed. Direct release lists score 1 per seed and then sort by year. */
export async function resolveSeed(seed: Seed): Promise<Seed> {
  if (seed.type !== "release") return seed;
  const records = await run(
    `OPTIONAL MATCH (pressed:Edition {discogsId: $id})-[:OF]->(album:Release)
     OPTIONAL MATCH (direct:Release {discogsId: $id})
     RETURN coalesce(album.discogsId, direct.discogsId) AS id`,
    { id: seed.id },
  );
  const id = records[0] ? asNumber(records[0].get("id")) : null;
  return id == null ? seed : { type: "release", id };
}

export async function relatedDetailed(seeds: Seed[], target: EntityType, limit = 25): Promise<DetailedRow[]> {
  seeds = uniqueSeeds(await Promise.all(seeds.map(resolveSeed)));
  // The seed stays out of its own list. An alias or membership stays in and scores only through the catalog.
  const excluded = await excludedKeys(seeds);
  const drop = exclusionsFor(seeds);
  const tagged: TaggedHit[] = [];
  for (const seed of seeds) {
    const seedName = await lookupName(seed);
    const similar = seed.type === target;
    const hits = similar ? await walk(seed, seedName, target, undefined, drop) : await catalogToward(seed, seedName, target);
    for (const hit of hits) tagged.push({ ...hit, seed, similar });
  }
  return rowsFromTagged(
    tagged.filter((hit) => !excluded.has(`${hit.type}:${hit.id}`)),
    limit,
    "score",
  );
}

/** Side list for explore. Connections is each seed's catalog. Related scores every seed toward one target type. */
export async function exploreRows(seeds: Seed[], mode: ExploreMode, limit = 25, target?: EntityType): Promise<RelatedRow[]> {
  seeds = uniqueSeeds(await Promise.all(seeds.map(resolveSeed)));
  if (seeds.length === 0) return [];
  const excluded = await excludedKeys(seeds);
  if (mode === "related") {
    const chosen = target && seeds.some((seed) => seed.type === target) ? target : seeds[0]!.type;
    return (await relatedDetailed(seeds, chosen, limit)).map(withoutGraphFields);
  }
  const shared = seeds.length >= 2 ? await sharedConnectionReleases(seeds, excluded) : [];
  const sharedIds = new Set(shared.map((row) => `release:${row.id}`));
  const room = Math.max(0, limit - seeds.length - shared.length);
  const budgets = splitShares(room, seeds.length);
  const groups = await Promise.all(
    seeds.map((seed, index) => connectionHits(seed, (budgets[index] ?? 0) + shared.length, excluded)),
  );
  const tagged = groups.flatMap((hits, index) =>
    hits
      .filter((hit) => !sharedIds.has(`${hit.type}:${hit.id}`))
      .slice(0, budgets[index])
      .map((hit) => ({ ...hit, seed: seeds[index]! })),
  );
  const rest = rowsFromTagged(tagged, room, "seen").map(withoutGraphFields);
  return [...shared, ...rest].slice(0, limit);
}

function exclusionsFor(seeds: Seed[]): { labelIds: number[]; artistIds: number[] } {
  return {
    labelIds: seeds.filter((seed) => seed.type === "label").map((seed) => seed.id),
    artistIds: seeds.filter((seed) => seed.type === "artist").map((seed) => seed.id),
  };
}

async function connectionHits(seed: Seed, limit: number, excluded: Set<string>): Promise<Hit[]> {
  if (limit <= 0) return [];
  const seedName = await lookupName(seed);
  const targets: EntityType[] =
    seed.type === "artist" ? ["label", "release"] : seed.type === "label" ? ["artist", "release"] : ["artist", "label"];
  const [groups, aliases, members] = await Promise.all([
    Promise.all(targets.map((target) => walk(seed, seedName, target, limit))),
    seed.type === "artist" ? artistAliasHits(seed.id, seedName) : Promise.resolve([]),
    seed.type === "artist" ? artistMemberHits(seed.id, seedName) : Promise.resolve([]),
  ]);
  const identity = mergeIdentityHits(aliases, members);
  const listed = new Set(identity.map((hit) => `artist:${hit.id}`));
  const visible = (hit: Hit) => !excluded.has(`${hit.type}:${hit.id}`);
  const rest = orderConnections(
    seed.type,
    groups.flat().filter((hit) => visible(hit) && !listed.has(`${hit.type}:${hit.id}`)),
  );
  return [...identity.filter(visible), ...rest].slice(0, limit);
}

function mergeIdentityHits(aliases: Hit[], members: Hit[]): Hit[] {
  const byId = new Map<number, Hit>();
  for (const hit of [...aliases, ...members]) {
    const existing = byId.get(hit.id);
    if (!existing) {
      byId.set(hit.id, hit);
      continue;
    }
    const identity = [...(existing.reason.identity ?? [])];
    for (const kind of hit.reason.identity ?? []) {
      if (!identity.includes(kind)) identity.push(kind);
    }
    const direct = [existing.reason.direct, hit.reason.direct].filter((line): line is string => line != null && line.length > 0);
    existing.reason = { ...existing.reason, identity, direct: direct.join(". ") };
  }
  return [...byId.values()];
}

function orderConnections(seedType: EntityType, hits: Hit[]): Hit[] {
  const releases: Hit[] = [];
  const others: Hit[] = [];
  for (const hit of hits) (hit.type === "release" ? releases : others).push(hit);
  others.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  releases.sort((a, b) => (b.year ?? -1) - (a.year ?? -1) || a.name.localeCompare(b.name));
  return seedType === "release" ? others : [...others, ...releases];
}

function splitShares(total: number, count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(total / count);
  const extra = total % count;
  return Array.from({ length: count }, (_, index) => base + (index < extra ? 1 : 0));
}

type TaggedHit = Hit & { seed: Seed; similar?: boolean };

function rowsFromTagged(tagged: TaggedHit[], limit: number, order: "score" | "seen"): DetailedRow[] {
  const merged = new Map<string, Bucket>();
  for (const hit of tagged) {
    const key = `${hit.type}:${hit.id}`;
    const current = merged.get(key);
    if (!current) {
      merged.set(key, {
        type: hit.type,
        id: hit.id,
        name: hit.name,
        score: hit.score,
        thumbUrl: hit.thumbUrl,
        year: hit.year,
        country: hit.country,
        genres: hit.genres,
        styles: hit.styles,
        bridges: hit.bridges.map((bridge) => ({ ...bridge, weight: bridge.weight ?? 0 })),
        sharedReleases: [...(hit.reason.sharedReleases ?? [])],
        inputs: [hit.reason],
        partials: [{ seed: hit.seed, score: hit.score, similar: hit.similar !== false }],
      });
    } else {
      current.score += hit.score;
      current.bridges.push(...hit.bridges.map((bridge) => ({ ...bridge, weight: bridge.weight ?? 0 })));
      current.sharedReleases.push(...(hit.reason.sharedReleases ?? []));
      current.inputs.push(hit.reason);
      current.partials.push({ seed: hit.seed, score: hit.score, similar: hit.similar !== false });
    }
  }

  const rows = [...merged.values()].map((row) => {
    const { reason, reasons, scoreNote } = formatReasons(row.inputs);
    return {
      type: row.type,
      id: row.id,
      name: row.name,
      score: round(row.score),
      reason,
      reasons,
      scoreNote,
      thumbUrl: row.thumbUrl,
      year: row.year,
      country: row.country,
      genres: row.genres,
      styles: row.styles,
      bridges: uniqueBridges(row.bridges)
        .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name))
        .slice(0, 6),
      sharedReleases: uniqueReleases(row.sharedReleases),
      partials: row.partials.filter((partial) => partial.score > 0),
      ...rowFlags(row.inputs),
    };
  });
  if (order === "score") {
    rows.sort((a, b) => b.score - a.score || (b.year ?? -1) - (a.year ?? -1) || a.name.localeCompare(b.name));
  }
  return rows.slice(0, limit);
}

function withoutGraphFields(row: DetailedRow): RelatedRow {
  const { bridges: _bridges, partials: _partials, sharedReleases: _sharedReleases, ...rest } = row;
  return rest;
}

async function walk(
  seed: Seed,
  seedName: string,
  target: EntityType,
  limit?: number,
  drop?: { labelIds: number[]; artistIds: number[] },
): Promise<Hit[]> {
  const labelIds = drop?.labelIds ?? [];
  const artistIds = drop?.artistIds ?? [];
  if (seed.type === "label" && target === "label") return similarLabels(seed.id, seedName, artistIds);
  if (seed.type === "artist" && target === "artist") return similarArtists(seed.id, seedName, labelIds);
  if (seed.type === "release" && target === "release") return similarReleases(seed.id, seedName, labelIds, artistIds);
  if (seed.type === "label" && target === "artist") return artistsOnLabel(seed.id, seedName, limit);
  if (seed.type === "label" && target === "release") return releasesOnLabel(seed.id, seedName, limit);
  if (seed.type === "artist" && target === "label") return labelsForArtist(seed.id, seedName, limit);
  if (seed.type === "artist" && target === "release") return releasesForArtist(seed.id, seedName, limit);
  if (seed.type === "release" && target === "artist") return artistsOnRelease(seed.id, seedName);
  return labelsOnRelease(seed.id, seedName);
}

async function similarLabels(id: number, seedName: string, excludedArtistIds: number[] = []): Promise<Hit[]> {
  const shared = await run(
    `MATCH (seed:Label {discogsId: $id})-[:ISSUED]->(r:Release)<-[c:PRIMARY_ON|APPEARS_ON]-(a:Artist)
     WHERE ${catalog("a")} AND NOT a.discogsId IN $excludedArtistIds
     WITH seed, a, count(DISTINCT CASE WHEN c:PRIMARY_ON THEN r END) AS primaryHere
     WITH seed, a, primaryHere > 0 AS seedPrimary
     MATCH (a)-[c2:PRIMARY_ON|APPEARS_ON]->(r2:Release)<-[:ISSUED]-(other:Label)
     WHERE other <> seed AND ${catalog("other")}
     WITH other, a, seedPrimary,
          count(DISTINCT CASE WHEN c2:PRIMARY_ON THEN r2 END) AS primaryThere
     WITH other, a,
          CASE WHEN seedPrimary AND primaryThere > 0
            THEN 1.0 / log(2.0 + toFloat(coalesce(a.labelCount, 0)))
            ELSE 0.25 / log(2.0 + toFloat(coalesce(a.labelCount, 0)))
          END AS weight
     RETURN other.discogsId AS id, other.name AS name, other.thumbUrl AS thumbUrl,
            collect({id: a.discogsId, name: a.name, weight: weight}) AS bridges,
            sum(weight) AS score
     ORDER BY score DESC
     LIMIT 40`,
    { id, excludedArtistIds },
  );
  const family = await run(
    `MATCH (seed:Label {discogsId: $id})
     MATCH (other:Label)
     WHERE ${catalog("other")}
       AND ((other)-[:SUBLABEL_OF]->(seed) OR (seed)-[:SUBLABEL_OF]->(other))
     RETURN other.discogsId AS id, other.name AS name, other.thumbUrl AS thumbUrl,
            CASE WHEN (other)-[:SUBLABEL_OF]->(seed) THEN 'sublabel' ELSE 'parent' END AS relation`,
    { id },
  );

  const hits = new Map<number, Hit>();
  for (const record of shared) {
    const bridges = nameBridges(record.get("bridges"));
    const hit = baseHit("label", record, num(record, "score"), {
      seedName,
      sharedArtists: bridges,
      score: { kind: "roster", artistCount: bridges.length, artistPoints: num(record, "score"), family: null },
    });
    hit.bridges = bridges.map((bridge) => ({ type: "artist", id: bridge.id, name: bridge.name, weight: bridge.weight }));
    hits.set(hit.id, hit);
  }
  for (const record of family) {
    const relation = String(record.get("relation")) === "parent" ? "parent" : "sublabel";
    const existing = hits.get(num(record, "id"));
    const sublabel = { relation, otherName: seedName } as const;
    if (existing) {
      existing.score += 1.5;
      const current = existing.reason.score;
      existing.reason = {
        ...existing.reason,
        sublabel,
        score:
          current?.kind === "roster"
            ? { ...current, family: relation }
            : { kind: "roster", artistCount: 0, artistPoints: 0, family: relation },
      };
    } else {
      const hit = baseHit("label", record, 1.5, {
        seedName,
        sublabel,
        score: { kind: "roster", artistCount: 0, artistPoints: 0, family: relation },
      });
      hits.set(hit.id, hit);
    }
  }
  return [...hits.values()];
}

async function similarArtists(id: number, seedName: string, excludedLabelIds: number[] = []): Promise<Hit[]> {
  const labels = await run(
    `MATCH (seed:Artist {discogsId: $id})-[c:PRIMARY_ON|APPEARS_ON]->(r:Release)<-[:ISSUED]-(l:Label)
     WHERE ${catalog("l")} AND NOT l.discogsId IN $excludedLabelIds
     WITH seed, l, count(DISTINCT CASE WHEN c:PRIMARY_ON THEN r END) AS seedPrimary
     WITH seed, l, seedPrimary > 0 AS seedHasPrimary
     MATCH (other:Artist)-[c2:PRIMARY_ON|APPEARS_ON]->(r2:Release)<-[:ISSUED]-(l)
     WHERE other <> seed AND ${catalog("other")}
     WITH other, l, seedHasPrimary,
          count(DISTINCT CASE WHEN c2:PRIMARY_ON THEN r2 END) AS otherPrimary,
          count(DISTINCT r2) AS masters
     WITH other, l,
          CASE WHEN seedHasPrimary AND otherPrimary > 0 THEN 1.0 ELSE 0.25 END AS points,
          masters
     RETURN other.discogsId AS id, other.name AS name, other.thumbUrl AS thumbUrl,
            collect({id: l.discogsId, name: l.name, weight: masters}) AS bridges,
            sum(points) AS score,
            sum(CASE WHEN points >= 1.0 THEN 1 ELSE 0 END) AS primaryLabels,
            sum(CASE WHEN points < 1.0 THEN 1 ELSE 0 END) AS appearLabels
     ORDER BY score DESC
     LIMIT 80`,
    { id, excludedLabelIds },
  );
  const sharedReleases = await run(
    `MATCH (seed:Artist {discogsId: $id})-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[c2:PRIMARY_ON|APPEARS_ON|REMIXED]-(other:Artist)
     WHERE other <> seed AND ${catalog("other")}
     WITH other, r,
          max(CASE WHEN (c:REMIXED AND c.role = 'Remix') OR (c2:REMIXED AND c2.role = 'Remix') THEN 1 ELSE 0 END) AS remix
     OPTIONAL MATCH (l:Label)-[:ISSUED]->(r)
     WHERE ${catalog("l")}
     WITH other, r, remix, collect(DISTINCT l.discogsId) AS labelIds
     WITH other, collect({id: r.discogsId, title: r.title, remix: remix = 1, year: r.year, labelIds: labelIds}) AS releases
     RETURN other.discogsId AS id, other.name AS name, other.thumbUrl AS thumbUrl,
            releases, toFloat(size(releases)) * 2.0 AS score
     ORDER BY score DESC
     LIMIT 80`,
    { id },
  );

  const hits = new Map<number, Hit>();
  for (const record of labels) {
    const bridges = nameBridges(record.get("bridges"));
    const hit = baseHit("artist", record, num(record, "score"), {
      seedName,
      sharedLabels: bridges,
      score: {
        kind: "catalog",
        primaryLabels: num(record, "primaryLabels"),
        appearLabels: num(record, "appearLabels"),
        sharedReleases: 0,
      },
    });
    hit.bridges = bridges.map((bridge) => ({ type: "label", id: bridge.id, name: bridge.name, weight: bridge.weight }));
    hits.set(hit.id, hit);
  }
  for (const record of sharedReleases) {
    const releases = releaseBridges(record.get("releases"));
    const existing = hits.get(num(record, "id"));
    if (existing) {
      existing.score += num(record, "score");
      const current = existing.reason.score;
      existing.reason = {
        ...existing.reason,
        sharedReleases: releases,
        score:
          current?.kind === "catalog"
            ? { ...current, sharedReleases: releases.length }
            : { kind: "catalog", primaryLabels: 0, appearLabels: 0, sharedReleases: releases.length },
      };
    } else {
      const hit = baseHit("artist", record, num(record, "score"), {
        seedName,
        sharedReleases: releases,
        score: { kind: "catalog", primaryLabels: 0, appearLabels: 0, sharedReleases: releases.length },
      });
      hits.set(hit.id, hit);
    }
  }
  const found = [...hits.values()];
  // An alias or a membership is named on the row. It does not change the score.
  await markIdentity(id, found);
  return found;
}

// Points: shared label 2, shared primary artist 4, shared track or remix artist 1 (cap 3),
// shared style 1 (cap 3), and 1 when the years fall within three of each other.
const RELEASE_STYLE_CAP = 3;
const RELEASE_CREDIT_CAP = 3;
const RELEASE_YEAR_WINDOW = 3;

async function similarReleases(id: number, seedName: string, excludedLabelIds: number[] = [], excludedArtistIds: number[] = []): Promise<Hit[]> {
  const [seed, byLabel, byArtist, byCredit] = await Promise.all([
    releaseFacts(id),
    run(
      `MATCH (seed:Release {discogsId: $id})<-[:ISSUED]-(l:Label)
       WHERE ${catalog("l")} AND NOT l.discogsId IN $excludedLabelIds
       MATCH (l)-[:ISSUED]->(other:Release)
       WHERE other <> seed
       WITH other, collect(DISTINCT {id: l.discogsId, name: l.name, weight: 1}) AS labels
       WITH other, labels, toFloat(size(labels)) * 2.0 AS score
       ORDER BY score DESC, other.discogsId ASC
       LIMIT 80
       RETURN other.discogsId AS id, other.title AS name, other.thumbUrl AS thumbUrl,
              other.year AS year, other.country AS country, other.genres AS genres, other.styles AS styles,
              labels, score`,
      { id, excludedLabelIds },
    ),
    run(
      `MATCH (seed:Release {discogsId: $id})<-[:PRIMARY_ON]-(a:Artist)
       WHERE ${catalog("a")} AND NOT a.discogsId IN $excludedArtistIds
       MATCH (a)-[:PRIMARY_ON]->(other:Release)
       WHERE other <> seed
       WITH other, collect(DISTINCT {id: a.discogsId, name: a.name, weight: 1}) AS artists
       WITH other, artists, toFloat(size(artists)) * 4.0 AS score
       ORDER BY score DESC, other.discogsId ASC
       LIMIT 80
       RETURN other.discogsId AS id, other.title AS name, other.thumbUrl AS thumbUrl,
              other.year AS year, other.country AS country, other.genres AS genres, other.styles AS styles,
              artists, score`,
      { id, excludedArtistIds },
    ),
    // Degree weight only decides which credit-neighbors fit in the window. Points are the capped artist count.
    run(
      `MATCH (seed:Release {discogsId: $id})<-[:APPEARS_ON|REMIXED]-(a:Artist)
       WHERE ${catalog("a")} AND NOT a.discogsId IN $excludedArtistIds AND NOT (a)-[:PRIMARY_ON]->(seed)
       WITH seed, a, 1.0 / log(2.0 + toFloat(coalesce(a.releaseCount, 0))) AS weight
       MATCH (a)-[:APPEARS_ON|PRIMARY_ON|REMIXED]->(other:Release)
       WHERE other <> seed
       WITH seed, other, a, weight
       WITH seed, other, collect({id: a.discogsId, name: a.name, weight: weight}) AS artists, sum(weight) AS rank
       WITH other, artists, rank,
            size([style IN coalesce(seed.styles, []) WHERE style IN coalesce(other.styles, [])]) AS styleOverlap,
            CASE WHEN seed.year IS NULL OR other.year IS NULL OR abs(seed.year - other.year) > 3 THEN 0 ELSE 1 END AS yearClose
       ORDER BY rank + toFloat(styleOverlap) DESC, yearClose DESC, other.discogsId ASC
       LIMIT 40
       RETURN other.discogsId AS id, other.title AS name, other.thumbUrl AS thumbUrl,
              other.year AS year, other.country AS country, other.genres AS genres, other.styles AS styles,
              artists`,
      { id, excludedArtistIds },
    ),
  ]);

  const hits = new Map<number, Hit>();
  for (const record of byLabel) {
    const labels = nameBridges(record.get("labels"));
    const hit = releaseHit(record, num(record, "score"), {
      seedName,
      sameLabels: labels.map((label) => label.name),
      score: releaseScore({ labels: labels.length }),
    });
    hit.bridges = labels.map((label) => ({ type: "label", id: label.id, name: label.name, weight: label.weight || 2 }));
    rememberRelease(hits, hit);
  }
  for (const record of byArtist) {
    const artists = nameBridges(record.get("artists"));
    const hit = releaseHit(record, num(record, "score"), {
      seedName,
      sameArtists: artists.map((artist) => artist.name),
      score: releaseScore({ primaryArtists: artists.length }),
    });
    hit.bridges = artists.map((artist) => ({ type: "artist" as const, id: artist.id, name: artist.name, weight: artist.weight || 4 }));
    rememberRelease(hits, hit);
  }
  for (const record of byCredit) {
    const artists = nameBridges(record.get("artists"));
    if (artists.length === 0) continue;
    const hit = releaseHit(record, Math.min(artists.length, RELEASE_CREDIT_CAP), {
      seedName,
      sameArtists: artists.map((artist) => artist.name),
      score: releaseScore({ creditPoints: Math.min(artists.length, RELEASE_CREDIT_CAP) }),
    });
    hit.bridges = artists.map((artist) => ({ type: "artist" as const, id: artist.id, name: artist.name, weight: artist.weight || 1 }));
    rememberRelease(hits, hit);
  }
  for (const hit of hits.values()) applyReleaseAffinity(hit, seed);
  return [...hits.values()];
}

async function releaseFacts(id: number): Promise<{ styles: string[]; year: number | null }> {
  const records = await run(`MATCH (seed:Release {discogsId: $id}) RETURN seed.styles AS styles, seed.year AS year`, { id });
  const record = records[0];
  if (!record) return { styles: [], year: null };
  return { styles: asStrings(record.get("styles")), year: numOrNull(record, "year") };
}

function rememberRelease(hits: Map<number, Hit>, hit: Hit) {
  const existing = hits.get(hit.id);
  if (!existing) {
    hits.set(hit.id, hit);
    return;
  }
  existing.score += hit.score;
  existing.bridges.push(...hit.bridges);
  existing.reason = {
    ...existing.reason,
    sameLabels: mergeNames(existing.reason.sameLabels, hit.reason.sameLabels),
    sameArtists: mergeNames(existing.reason.sameArtists, hit.reason.sameArtists),
    score: combineReleaseScore(existing.reason.score, hit.reason.score),
  };
}

function applyReleaseAffinity(hit: Hit, seed: { styles: string[]; year: number | null }) {
  const shared = sharedNames(seed.styles, hit.styles);
  const stylePoints = Math.min(shared.length, RELEASE_STYLE_CAP);
  const yearClose = seed.year != null && hit.year != null && Math.abs(seed.year - hit.year) <= RELEASE_YEAR_WINDOW;
  if (shared.length > 0) {
    hit.score += stylePoints;
    hit.reason = { ...hit.reason, sharedStyles: shared };
  }
  if (yearClose) hit.score += 1;
  if (stylePoints > 0 || yearClose) {
    const base = hit.reason.score?.kind === "release" ? hit.reason.score : releaseScore();
    hit.reason = { ...hit.reason, score: { ...base, styles: base.styles + stylePoints, yearClose: base.yearClose || yearClose } };
  }
}

function releaseScore(
  part: Partial<Omit<Extract<ScoreInput, { kind: "release" }>, "kind">> = {},
): Extract<ScoreInput, { kind: "release" }> {
  return { kind: "release", labels: 0, primaryArtists: 0, creditPoints: 0, styles: 0, yearClose: false, ...part };
}

function combineReleaseScore(current: ScoreInput | undefined, extra: ScoreInput | undefined): ScoreInput | undefined {
  if (!extra || extra.kind !== "release") return current;
  if (!current || current.kind !== "release") return extra;
  return {
    kind: "release",
    labels: current.labels + extra.labels,
    primaryArtists: current.primaryArtists + extra.primaryArtists,
    creditPoints: current.creditPoints + extra.creditPoints,
    styles: current.styles + extra.styles,
    yearClose: current.yearClose || extra.yearClose,
  };
}

function sharedNames(left: string[], right: string[]): string[] {
  const have = new Set(right);
  const seen = new Set<string>();
  const names: string[] = [];
  for (const name of left) {
    if (!have.has(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function mergeNames(current: string[] | undefined, extra: string[] | undefined): string[] | undefined {
  if (!extra || extra.length === 0) return current;
  const names = [...(current ?? [])];
  const seen = new Set(names);
  for (const name of extra) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/** A seed of another type contributes a role-weighted catalog tie, not a second similarity. */
async function catalogToward(seed: Seed, seedName: string, target: EntityType): Promise<Hit[]> {
  if (seed.type === "label" && target === "artist") return artistsTiedToLabel(seed.id, seedName);
  if (seed.type === "artist" && target === "label") return labelsTiedToArtist(seed.id, seedName);
  if (seed.type === "artist" && target === "release") return releasesTiedToArtist(seed.id, seedName);
  if (seed.type === "label" && target === "release") return releasesTiedToLabel(seed.id, seedName);
  if (seed.type === "release" && target === "artist") return artistRolesOnRelease(seed.id, seedName);
  if (seed.type === "release" && target === "label") return labelRolesOnRelease(seed.id, seedName);
  return [];
}

async function artistsTiedToLabel(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)<-[c:PRIMARY_ON|APPEARS_ON|REMIXED]-(a:Artist)
     WHERE ${catalog("a")}
     WITH a, r, max(CASE WHEN c:PRIMARY_ON THEN 2 WHEN c:APPEARS_ON THEN 1 ELSE 0 END) AS rank
     WITH a,
          count(CASE WHEN rank = 2 THEN r END) AS primary,
          count(CASE WHEN rank = 1 THEN r END) AS appearances,
          count(CASE WHEN rank = 0 THEN r END) AS remixes
     WITH a, primary, appearances, remixes, primary + appearances * 0.5 + remixes * 0.25 AS raw
     WHERE raw > 0
     ORDER BY raw DESC
     LIMIT 80
     RETURN a.discogsId AS id, a.name AS name, a.thumbUrl AS thumbUrl, primary, appearances, remixes`,
    { id },
  );
  return records.map((record) => tieHit("artist", record, seedName));
}

async function labelsTiedToArtist(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label)
     WHERE ${catalog("l")}
     WITH l, r, max(CASE WHEN c:PRIMARY_ON THEN 2 WHEN c:APPEARS_ON THEN 1 ELSE 0 END) AS rank
     WITH l,
          count(CASE WHEN rank = 2 THEN r END) AS primary,
          count(CASE WHEN rank = 1 THEN r END) AS appearances,
          count(CASE WHEN rank = 0 THEN r END) AS remixes
     WITH l, primary, appearances, remixes, primary + appearances * 0.5 + remixes * 0.25 AS raw
     WHERE raw > 0
     ORDER BY raw DESC
     LIMIT 80
     RETURN l.discogsId AS id, l.name AS name, l.thumbUrl AS thumbUrl, primary, appearances, remixes`,
    { id },
  );
  return records.map((record) => tieHit("label", record, seedName));
}

function tieHit(type: EntityType, record: NeoRecord, seedName: string): Hit {
  const primary = num(record, "primary");
  const appearances = num(record, "appearances");
  const remixes = num(record, "remixes");
  return baseHit(type, record, catalogScore(primary, appearances, remixes), {
    seedName,
    direct: releaseSpan(primary + appearances + remixes, null, null, type === "artist"),
    score: { kind: "tie", primary, appearances, remixes },
  });
}

async function releasesTiedToArtist(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
     WITH r, max(CASE WHEN c:PRIMARY_ON THEN 2 WHEN c:APPEARS_ON THEN 1 ELSE 0 END) AS rank
     RETURN r.discogsId AS id, r.title AS name, r.thumbUrl AS thumbUrl,
            r.year AS year, r.country AS country, r.genres AS genres, r.styles AS styles,
            rank
     ORDER BY rank DESC, coalesce(r.year, 0) DESC, r.discogsId
     LIMIT 200`,
    { id },
  );
  return records.map((record) => roleReleaseHit(record, seedName, rankRole(num(record, "rank")), false));
}

async function releasesTiedToLabel(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)
     RETURN r.discogsId AS id, r.title AS name, r.thumbUrl AS thumbUrl,
            r.year AS year, r.country AS country, r.genres AS genres, r.styles AS styles
     ORDER BY coalesce(r.year, 0) DESC, r.discogsId
     LIMIT 200`,
    { id },
  );
  return records.map((record) => roleReleaseHit(record, seedName, "issued", true));
}

async function artistRolesOnRelease(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (a:Artist)-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release {discogsId: $id})
     WHERE ${catalog("a")}
     WITH a, max(CASE WHEN c:PRIMARY_ON THEN 2 WHEN c:APPEARS_ON THEN 1 ELSE 0 END) AS rank
     RETURN a.discogsId AS id, a.name AS name, a.thumbUrl AS thumbUrl, rank`,
    { id },
  );
  return records.map((record) => {
    const role = rankRole(num(record, "rank"));
    return baseHit("artist", record, releaseTieScore(role), {
      seedName,
      direct: creditSentence(role === "primary" ? ["Primary"] : role === "remix" ? ["Remix"] : ["Appears"], role === "appearance"),
      score: { kind: "role", role },
    });
  });
}

async function labelRolesOnRelease(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (l:Label)-[edge:ISSUED]->(r:Release {discogsId: $id})
     WHERE ${catalog("l")}
     RETURN l.discogsId AS id, l.name AS name, l.thumbUrl AS thumbUrl, edge.catno AS catno, r.year AS year`,
    { id },
  );
  return records.map((record) =>
    baseHit("label", record, releaseTieScore("issued"), {
      seedName,
      direct: catalogLine(asString(record.get("catno")), numOrNull(record, "year")),
      score: { kind: "role", role: "issued" },
    }),
  );
}

function roleReleaseHit(record: NeoRecord, seedName: string, role: TieRole, fromLabel: boolean): Hit {
  const year = numOrNull(record, "year");
  const hit = baseHit("release", record, releaseTieScore(role), {
    seedName,
    direct: fromLabel ? catalogLine(null, year) : creditSentence(role === "primary" ? ["Primary"] : role === "remix" ? ["Remix"] : ["Appears"], role === "appearance"),
    score: { kind: "role", role },
  });
  hit.year = year;
  hit.country = asString(record.get("country"));
  hit.genres = asStrings(record.get("genres"));
  hit.styles = asStrings(record.get("styles"));
  return hit;
}

function rankRole(rank: number): TieRole {
  if (rank >= 2) return "primary";
  if (rank === 1) return "appearance";
  return "remix";
}

type ConnectionRelease = {
  id: number;
  name: string;
  year: number | null;
  country: string | null;
  genres: string[];
  styles: string[];
  thumbUrl: string | null;
  ties: { seedKey: string; role: TieRole }[];
  inputs: ReasonInput[];
};

/** Releases tied to two or more seeds, queried on their own so a long catalog cannot hide them. */
async function sharedConnectionReleases(seeds: Seed[], excluded: Set<string>): Promise<RelatedRow[]> {
  const artists = seeds.filter((seed) => seed.type === "artist");
  const labels = seeds.filter((seed) => seed.type === "label");
  if (artists.length + labels.length < 2) return [];
  const names = new Map<string, string>();
  await Promise.all(seeds.map(async (seed) => names.set(`${seed.type}:${seed.id}`, await lookupName(seed))));
  const found = new Map<number, ConnectionRelease>();
  const remember = (record: NeoRecord, ties: { seedKey: string; role: TieRole }[]) => {
    const id = num(record, "id");
    if (excluded.has(`release:${id}`)) return;
    const current = found.get(id) ?? {
      id,
      name: String(record.get("name")),
      year: numOrNull(record, "year"),
      country: asString(record.get("country")),
      genres: asStrings(record.get("genres")),
      styles: asStrings(record.get("styles")),
      thumbUrl: asString(record.get("thumbUrl")),
      ties: [],
      inputs: [],
    };
    for (const tie of ties) {
      if (current.ties.some((have) => have.seedKey === tie.seedKey)) continue;
      current.ties.push(tie);
      const seedName = names.get(tie.seedKey) ?? tie.seedKey;
      current.inputs.push({
        seedName,
        direct:
          tie.role === "issued"
            ? catalogLine(null, current.year)
            : creditSentence(tie.role === "primary" ? ["Primary"] : tie.role === "remix" ? ["Remix"] : ["Appears"], tie.role === "appearance"),
      });
    }
    found.set(id, current);
  };

  if (artists.length > 0) {
    const records = await run(
      `UNWIND $artistIds AS id
       MATCH (a:Artist {discogsId: id})-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
       WITH r, id, collect(DISTINCT CASE WHEN c:PRIMARY_ON THEN 'primary' WHEN c:APPEARS_ON THEN 'appearance' ELSE 'remix' END) AS roles
       WITH r, collect({
         id: id,
         role: CASE WHEN 'primary' IN roles THEN 'primary' WHEN 'appearance' IN roles THEN 'appearance' ELSE 'remix' END
       }) AS artistTies
       OPTIONAL MATCH (l:Label)-[:ISSUED]->(r)
       WHERE l.discogsId IN $labelIds
       WITH r, artistTies, [x IN collect(DISTINCT l.discogsId) WHERE x IS NOT NULL] AS labelHits
       WHERE size(artistTies) + size(labelHits) >= 2
       RETURN r.discogsId AS id, r.title AS name, r.year AS year, r.thumbUrl AS thumbUrl,
              r.country AS country, r.genres AS genres, r.styles AS styles,
              artistTies, labelHits`,
      { artistIds: artists.map((seed) => seed.id), labelIds: labels.map((seed) => seed.id) },
    );
    for (const record of records) {
      const artistTies = roleTies(record.get("artistTies"), "artist");
      const labelHits = asIdList(record.get("labelHits")).map((id) => ({ seedKey: `label:${id}`, role: "issued" as const }));
      remember(record, [...artistTies, ...labelHits]);
    }
  }
  if (labels.length >= 2) {
    const records = await run(
      `UNWIND $labelIds AS id
       MATCH (l:Label {discogsId: id})-[:ISSUED]->(r:Release)
       WITH r, collect(DISTINCT id) AS labelHits
       WHERE size(labelHits) >= 2
       RETURN r.discogsId AS id, r.title AS name, r.year AS year, r.thumbUrl AS thumbUrl,
              r.country AS country, r.genres AS genres, r.styles AS styles, labelHits`,
      { labelIds: labels.map((seed) => seed.id) },
    );
    for (const record of records) {
      remember(
        record,
        asIdList(record.get("labelHits")).map((id) => ({ seedKey: `label:${id}`, role: "issued" as const })),
      );
    }
  }

  const ranked = orderConnectionReleases([...found.values()].filter((release) => new Set(release.ties.map((tie) => tie.seedKey)).size >= 2));
  return ranked.map((release) => {
    const { reason, reasons, scoreNote } = formatReasons(release.inputs);
    return {
      type: "release" as const,
      id: release.id,
      name: release.name,
      score: round(release.ties.reduce((total, tie) => total + releaseTieScore(tie.role), 0)),
      reason,
      reasons,
      scoreNote,
      ...viaFlag(release.ties.map((tie) => tie.role)),
      thumbUrl: release.thumbUrl,
      year: release.year,
      country: release.country,
      genres: release.genres,
      styles: release.styles,
    };
  });
}

function roleTies(value: unknown, type: "artist" | "label"): { seedKey: string; role: TieRole }[] {
  if (!Array.isArray(value)) return [];
  const ties: { seedKey: string; role: TieRole }[] = [];
  for (const item of value) {
    const id = asNumber(item?.id);
    const role = item?.role;
    if (id == null || (role !== "primary" && role !== "appearance" && role !== "remix" && role !== "issued")) continue;
    ties.push({ seedKey: `${type}:${id}`, role });
  }
  return ties;
}

function asIdList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asNumber(item)).filter((id): id is number => id != null);
}

async function artistsOnLabel(id: number, seedName: string, limit?: number): Promise<Hit[]> {
  const records = await run(
    `MATCH (l:Label {discogsId: $id})-[:ISSUED]->(r:Release)<-[:PRIMARY_ON|APPEARS_ON|REMIXED]-(a:Artist)
     WHERE ${catalog("a")}
     WITH a, count(DISTINCT r) AS releases,
          min(r.year) AS fromYear, max(r.year) AS toYear
     RETURN a.discogsId AS id, a.name AS name, a.thumbUrl AS thumbUrl, releases, fromYear, toYear${limitTail(limit, "ORDER BY releases DESC")}`,
    { id },
  );
  return records.map((record) => {
    const count = num(record, "releases");
    return baseHit("artist", record, count, {
      seedName,
      direct: releaseSpan(count, numOrNull(record, "fromYear"), numOrNull(record, "toYear"), true),
      score: { kind: "releases", count, onLabel: true },
    });
  });
}

async function releasesOnLabel(id: number, seedName: string, limit?: number): Promise<Hit[]> {
  const records = await run(
    `MATCH (l:Label {discogsId: $id})-[edge:ISSUED]->(r:Release)
     RETURN r.discogsId AS id, r.title AS name, r.thumbUrl AS thumbUrl,
            r.year AS year, r.country AS country, r.genres AS genres, r.styles AS styles,
            edge.catno AS catno${limitTail(limit, "ORDER BY coalesce(r.year, 0) DESC, r.discogsId")}`,
    { id },
  );
  return records.map((record) => {
    const year = numOrNull(record, "year");
    const hit = baseHit("release", record, 1, {
      seedName,
      direct: catalogLine(asString(record.get("catno")), year),
    });
    hit.year = year;
    hit.country = asString(record.get("country"));
    hit.genres = asStrings(record.get("genres"));
    hit.styles = asStrings(record.get("styles"));
    return hit;
  });
}

async function labelsForArtist(id: number, seedName: string, limit?: number): Promise<Hit[]> {
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:ISSUED]-(l:Label)
     WHERE ${catalog("l")}
     WITH l, count(DISTINCT r) AS releases,
          min(r.year) AS fromYear, max(r.year) AS toYear
     RETURN l.discogsId AS id, l.name AS name, l.thumbUrl AS thumbUrl, releases, fromYear, toYear${limitTail(limit, "ORDER BY releases DESC")}`,
    { id },
  );
  return records.map((record) => {
    const count = num(record, "releases");
    return baseHit("label", record, count, {
      seedName,
      direct: releaseSpan(count, numOrNull(record, "fromYear"), numOrNull(record, "toYear"), false),
      score: { kind: "releases", count, onLabel: false },
    });
  });
}

async function releasesForArtist(id: number, seedName: string, limit?: number): Promise<Hit[]> {
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
     WITH r, collect(DISTINCT c.role) AS roles
     RETURN r.discogsId AS id, r.title AS name, r.thumbUrl AS thumbUrl,
            r.year AS year, r.country AS country, r.genres AS genres, r.styles AS styles,
            r.compilation AS compilation, roles${limitTail(limit, "ORDER BY coalesce(r.year, 0) DESC, r.discogsId")}`,
    { id },
  );
  return records.map((record) => {
    const year = numOrNull(record, "year");
    const hit = baseHit("release", record, 1, {
      seedName,
      direct: creditSentence([...new Set(asStrings(record.get("roles")))], Boolean(record.get("compilation"))),
    });
    hit.year = year;
    hit.country = asString(record.get("country"));
    hit.genres = asStrings(record.get("genres"));
    hit.styles = asStrings(record.get("styles"));
    return hit;
  });
}

async function artistsOnRelease(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (a:Artist)-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release {discogsId: $id})
     WHERE ${catalog("a")}
     WITH a, collect(DISTINCT c.role) AS roles, r.compilation AS compilation
     RETURN a.discogsId AS id, a.name AS name, a.thumbUrl AS thumbUrl, roles, compilation`,
    { id },
  );
  return records.map((record) =>
    baseHit("artist", record, 1, {
      seedName,
      direct: creditSentence(asStrings(record.get("roles")), Boolean(record.get("compilation"))),
      score: { kind: "credit" },
    }),
  );
}

async function labelsOnRelease(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (l:Label)-[edge:ISSUED]->(r:Release {discogsId: $id})
     WHERE ${catalog("l")}
     RETURN l.discogsId AS id, l.name AS name, l.thumbUrl AS thumbUrl, edge.catno AS catno, r.year AS year`,
    { id },
  );
  return records.map((record) =>
    baseHit("label", record, 1, {
      seedName,
      direct: catalogLine(asString(record.get("catno")), numOrNull(record, "year")),
      score: { kind: "issued" },
    }),
  );
}

export async function entityDetail(type: EntityType, id: number): Promise<EntityDetail | null> {
  if (type === "release") return releaseDetail(id);
  const label = neoLabel(type);
  const records = await run(`MATCH (n:${label} {discogsId: $id}) RETURN n`, { id });
  const node = records[0]?.get("n");
  if (!node) return null;
  const props = node.properties as Record<string, unknown>;
  const profile = asString(props.profile);
  const notes = asString(props.notes);
  const [aliases, parent, about] = await Promise.all([
    type === "artist" ? artistAliases(id) : Promise.resolve([]),
    type === "label" ? labelParent(id) : Promise.resolve(null),
    aboutFromDiscogs(profile || notes),
  ]);
  return {
    ...detailFrom(type, id, props, about),
    realname: asString(props.realname),
    profile,
    contactInfo: asString(props.contactInfo),
    dataQuality: asString(props.dataQuality),
    nameVariations: asStrings(props.nameVariations),
    urls: asStrings(props.urls),
    aliases: aliases.map(({ id: aliasId, name }) => ({ id: aliasId, name })),
    parent,
    labels: [],
    editionId: null,
    editions: [],
  };
}

async function releaseDetail(id: number): Promise<EntityDetail | null> {
  const records = await run(
    `OPTIONAL MATCH (pressed:Edition {discogsId: $id})-[:OF]->(fromPressing:Release)
     OPTIONAL MATCH (direct:Release {discogsId: $id})
     WITH coalesce(fromPressing, direct) AS album,
          CASE WHEN pressed IS NOT NULL THEN pressed.discogsId ELSE direct.discogsId END AS shownId
     WHERE album IS NOT NULL AND shownId IS NOT NULL
     MATCH (shown:Edition {discogsId: shownId})-[:OF]->(album)
     MATCH (e:Edition)-[:OF]->(album)
     WITH shown, album, e
     ORDER BY CASE WHEN e.discogsId = album.discogsId THEN 0 ELSE 1 END, e.discogsId
     RETURN shown, album.discogsId AS albumId, collect({
       id: e.discogsId,
       country: e.country,
       formatSummary: e.formatSummary,
       labels: e.labels,
       main: e.discogsId = album.discogsId
     }) AS editions`,
    { id },
  );
  const record = records[0];
  const shown = record?.get("shown");
  const albumId = record ? asNumber(record.get("albumId")) : null;
  if (!shown || albumId == null) return null;
  const props = shown.properties as Record<string, unknown>;
  const notes = asString(props.notes);
  const about = await aboutFromDiscogs(notes);
  const editions = editionCards(record.get("editions"));
  return unlinkPlaceholders({
    ...detailFrom("release", albumId, props, about),
    labels: labelsFrom(props.labels),
    masterId: asNumber(props.masterId),
    isMainRelease: props.isMainRelease == null ? null : Boolean(props.isMainRelease),
    editionId: asNumber(props.discogsId),
    editions,
  });
}

/** Keep a placeholder's name on the pressing, and drop the id so the panel does not open it. */
async function unlinkPlaceholders(detail: EntityDetail): Promise<EntityDetail> {
  const artistIds = [
    ...detail.credits.map((credit) => credit.id),
    ...detail.tracklist.flatMap((track) => track.artists.map((artist) => artist.id)),
  ];
  const [artists, labels] = await Promise.all([
    placeholderIds("Artist", artistIds),
    placeholderIds("Label", detail.labels.map((label) => label.id)),
  ]);
  const clear = <T extends { id: number }>(item: T, blocked: Set<number>): T =>
    blocked.has(item.id) ? { ...item, id: 0 } : item;
  return {
    ...detail,
    labels: detail.labels.map((label) => clear(label, labels)),
    credits: detail.credits.map((credit) => clear(credit, artists)),
    tracklist: detail.tracklist.map((track) => ({
      ...track,
      artists: track.artists.map((artist) => clear(artist, artists)),
    })),
  };
}

async function placeholderIds(label: "Artist" | "Label", ids: number[]): Promise<Set<number>> {
  const unique = [...new Set(ids.filter((id) => id > 0))];
  if (unique.length === 0) return new Set();
  const records = await run(
    `MATCH (n:${label}) WHERE n.discogsId IN $ids AND NOT (${catalog("n")}) RETURN n.discogsId AS id`,
    { ids: unique },
  );
  const found = new Set<number>();
  for (const record of records) {
    const id = asNumber(record.get("id"));
    if (id != null) found.add(id);
  }
  return found;
}

function detailFrom(type: EntityType, id: number, props: Record<string, unknown>, about: EntityDetail["about"]): EntityDetail {
  return {
    type,
    id,
    name: String(props.name ?? props.title ?? ""),
    imageUrl: asString(props.imageUrl),
    thumbUrl: asString(props.thumbUrl),
    imageCount: asNumber(props.imageCount) ?? 0,
    realname: null,
    profile: null,
    contactInfo: null,
    dataQuality: null,
    nameVariations: [],
    urls: [],
    country: asString(props.country),
    released: asString(props.released),
    year: asNumber(props.year),
    notes: asString(props.notes),
    genres: asStrings(props.genres),
    styles: asStrings(props.styles),
    formatNames: asStrings(props.formatNames),
    formatSummary: asStrings(props.formatSummary),
    credits: parseJson(props.credits, []),
    tracklist: parseJson(props.tracklist, []),
    companies: parseJson(props.companies, []),
    videos: parseJson(props.videos, []),
    identifiers: parseJson(props.identifiers, []),
    masterId: null,
    isMainRelease: null,
    aliases: [],
    parent: null,
    labels: [],
    creditedArtists: [],
    about,
    editionId: null,
    editions: [],
  };
}

function editionCards(value: unknown): ReleaseEdition[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const row = item as Record<string, unknown>;
    const labels = labelsFrom(row.labels);
    const label = labels[0];
    return {
      id: asNumber(row.id) ?? 0,
      country: asString(row.country),
      formatSummary: asStrings(row.formatSummary),
      label: label ? [label.name, label.catno].filter(Boolean).join(" ") : null,
      main: row.main === true,
    };
  });
}

function labelsFrom(value: unknown): IssuedLabel[] {
  return parseJson<{ id?: number; name?: string; catno?: string }[]>(value, [])
    .map((label) => ({
      id: label.id ?? 0,
      name: label.name ?? "",
      catno: catalogNumber(label.catno ?? null),
    }))
    .filter((label) => label.id > 0 && label.name.length > 0);
}

export function uniqueSeeds(seeds: Seed[]): Seed[] {
  const seen = new Set<string>();
  const unique: Seed[] = [];
  for (const seed of seeds) {
    const key = `${seed.type}:${seed.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(seed);
  }
  return unique;
}

async function excludedKeys(seeds: Seed[]): Promise<Set<string>> {
  return new Set(seeds.map((seed) => `${seed.type}:${seed.id}`));
}

function catalogNumber(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return null;
  return trimmed;
}

async function labelParent(id: number): Promise<{ id: number; name: string } | null> {
  const records = await run(
    `MATCH (:Label {discogsId: $id})-[:SUBLABEL_OF]->(parent:Label)
     RETURN parent.discogsId AS id, parent.name AS name, ${catalog("parent")} AS listed
     ORDER BY parent.name
     LIMIT 1`,
    { id },
  );
  const record = records[0];
  if (!record) return null;
  const parentId = num(record, "id");
  const name = String(record.get("name") ?? "");
  if (parentId <= 0 || name.length === 0) return null;
  // A placeholder parent stays visible and is not a link.
  return { id: record.get("listed") === true ? parentId : 0, name };
}

async function artistAliases(id: number): Promise<Array<{ id: number; name: string; thumbUrl: string | null }>> {
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[:ALIAS_OF]-(alias:Artist)
     WHERE ${catalog("alias")}
     RETURN DISTINCT alias.discogsId AS id, alias.name AS name, alias.thumbUrl AS thumbUrl
     ORDER BY alias.name`,
    { id },
  );
  return records.map((record) => ({
    id: num(record, "id"),
    name: String(record.get("name")),
    thumbUrl: asString(record.get("thumbUrl")),
  }));
}

async function artistAliasHits(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[:ALIAS_OF]-(alias:Artist)
     WHERE alias <> seed AND ${catalog("alias")}
     WITH DISTINCT alias
     OPTIONAL MATCH (alias)-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
     WITH alias, count(DISTINCT r) AS releases
     RETURN alias.discogsId AS id, alias.name AS name, alias.thumbUrl AS thumbUrl
     ORDER BY releases DESC, alias.name
     LIMIT ${IDENTITY_CAP}`,
    { id },
  );
  return records.map((record) => ({
    type: "artist" as const,
    id: num(record, "id"),
    name: String(record.get("name")),
    score: 0,
    thumbUrl: asString(record.get("thumbUrl")),
    ...EMPTY_CARD,
    reason: { seedName, direct: `Alias of ${seedName}`, identity: ["alias" as const] },
    bridges: [],
  }));
}

async function artistMemberHits(id: number, seedName: string): Promise<Hit[]> {
  const records = await run(
    `MATCH (seed:Artist {discogsId: $id})-[rel:MEMBER_OF]-(other:Artist)
     WHERE other <> seed AND ${catalog("other")}
     WITH other,
          max(CASE WHEN startNode(rel) = other THEN 1 ELSE 0 END) AS memberOfSeed,
          max(CASE WHEN startNode(rel) = seed THEN 1 ELSE 0 END) AS seedIsMember
     OPTIONAL MATCH (other)-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)
     WITH other, memberOfSeed, seedIsMember, count(DISTINCT r) AS releases
     RETURN other.discogsId AS id, other.name AS name, other.thumbUrl AS thumbUrl, memberOfSeed, seedIsMember
     ORDER BY releases DESC, other.name
     LIMIT ${IDENTITY_CAP}`,
    { id },
  );
  return records.map((record) => {
    const identity: Array<"member" | "group"> = [];
    if (num(record, "memberOfSeed") > 0) identity.push("member");
    if (num(record, "seedIsMember") > 0) identity.push("group");
    if (identity.length === 0) identity.push("member");
    const direct = identity.map((kind) => (kind === "member" ? `Member of ${seedName}` : `${seedName} is a member`)).join(". ");
    return {
      type: "artist" as const,
      id: num(record, "id"),
      name: String(record.get("name")),
      score: 0,
      thumbUrl: asString(record.get("thumbUrl")),
      ...EMPTY_CARD,
      reason: { seedName, direct, identity },
      bridges: [],
    };
  });
}

async function markIdentity(seedId: number, hits: Hit[]): Promise<void> {
  const ids = hits.filter((hit) => hit.type === "artist").map((hit) => hit.id);
  if (ids.length === 0) return;
  const records = await run(
    `UNWIND $ids AS id
     MATCH (other:Artist {discogsId: id})
     RETURN id,
            EXISTS { MATCH (:Artist {discogsId: $seedId})-[:ALIAS_OF]-(other) } AS alias,
            EXISTS { MATCH (other)-[:MEMBER_OF]->(:Artist {discogsId: $seedId}) } AS member,
            EXISTS { MATCH (:Artist {discogsId: $seedId})-[:MEMBER_OF]->(other) } AS group`,
    { ids, seedId },
  );
  const flags = new Map<number, Array<"alias" | "member" | "group">>();
  for (const record of records) {
    const identity: Array<"alias" | "member" | "group"> = [];
    if (record.get("alias") === true) identity.push("alias");
    if (record.get("member") === true) identity.push("member");
    if (record.get("group") === true) identity.push("group");
    if (identity.length > 0) flags.set(num(record, "id"), identity);
  }
  for (const hit of hits) {
    const identity = flags.get(hit.id);
    if (identity) hit.reason.identity = identity;
  }
}

function rowFlags(inputs: ReasonInput[]): Pick<RelatedRow, "link" | "via"> {
  const scored = inputs.filter((input) => input.score != null);
  const roles = scored.flatMap((input) => (input.score?.kind === "role" ? [input.score.role] : []));
  const onlyCredit = scored.length > 0 && roles.length === scored.length;
  return { ...linkFlag(inputs), ...(onlyCredit ? viaFlag(roles) : {}) };
}

function linkFlag(inputs: ReasonInput[]): Pick<RelatedRow, "link"> {
  let alias = false;
  let member = false;
  for (const input of inputs) {
    if (input.identity?.includes("alias")) alias = true;
    if (input.identity?.includes("member") || input.identity?.includes("group")) member = true;
  }
  if (alias && member) return { link: "both" };
  if (alias) return { link: "alias" };
  if (member) return { link: "member" };
  return {};
}

function viaFlag(roles: TieRole[]): Pick<RelatedRow, "via"> {
  if (roles.length === 0 || roles.some((role) => role === "primary" || role === "issued")) return {};
  const compilation = roles.some((role) => role === "appearance");
  const remix = roles.some((role) => role === "remix");
  if (compilation && remix) return { via: "remix-compilation" };
  if (compilation) return { via: "compilation" };
  if (remix) return { via: "remix" };
  return {};
}

const SUMMARY_CAP = 32;

/** Names and thumbs for the ids in a shared link. Each result echoes the requested ref, including an edition id. */
export async function summarizeEntities(refs: Seed[]): Promise<EntitySummary[]> {
  const capped = refs.slice(0, SUMMARY_CAP);
  const artists = capped.filter((ref) => ref.type === "artist").map((ref) => ref.id);
  const labels = capped.filter((ref) => ref.type === "label").map((ref) => ref.id);
  const releases = capped.filter((ref) => ref.type === "release").map((ref) => ref.id);
  const [artistRows, labelRows, releaseRows] = await Promise.all([
    artists.length === 0
      ? Promise.resolve([])
      : run(
          `UNWIND $ids AS id
           OPTIONAL MATCH (n:Artist {discogsId: id})
           RETURN id AS id, n.name AS name, n.thumbUrl AS thumbUrl, n.realname AS realname`,
          { ids: artists },
        ),
    labels.length === 0
      ? Promise.resolve([])
      : run(
          `UNWIND $ids AS id
           OPTIONAL MATCH (n:Label {discogsId: id})
           RETURN id AS id, n.name AS name, n.thumbUrl AS thumbUrl`,
          { ids: labels },
        ),
    releases.length === 0
      ? Promise.resolve([])
      : run(
          `UNWIND $ids AS id
           OPTIONAL MATCH (e:Edition {discogsId: id})-[:OF]->(fromEdition:Release)
           OPTIONAL MATCH (direct:Release {discogsId: id})
           WITH id, e, coalesce(fromEdition, direct) AS album
           RETURN id AS id, album.title AS name,
                  coalesce(e.thumbUrl, album.thumbUrl) AS thumbUrl,
                  album.year AS year, coalesce(e.country, album.country) AS country`,
          { ids: releases },
        ),
  ]);
  const found = new Map<string, EntitySummary>();
  for (const record of artistRows) {
    const id = asNumber(record.get("id"));
    const name = asString(record.get("name"));
    if (id == null) continue;
    found.set(`artist:${id}`, {
      type: "artist",
      id,
      name: name ?? "",
      thumbUrl: asString(record.get("thumbUrl")),
      disambiguator: asString(record.get("realname")),
      missing: name == null,
    });
  }
  for (const record of labelRows) {
    const id = asNumber(record.get("id"));
    const name = asString(record.get("name"));
    if (id == null) continue;
    found.set(`label:${id}`, {
      type: "label",
      id,
      name: name ?? "",
      thumbUrl: asString(record.get("thumbUrl")),
      disambiguator: null,
      missing: name == null,
    });
  }
  for (const record of releaseRows) {
    const id = asNumber(record.get("id"));
    const name = asString(record.get("name"));
    if (id == null) continue;
    const parts = [asNumber(record.get("year")), asString(record.get("country"))].filter((part) => part != null);
    found.set(`release:${id}`, {
      type: "release",
      id,
      name: name ?? "",
      thumbUrl: asString(record.get("thumbUrl")),
      disambiguator: parts.length > 0 ? parts.join(" · ") : null,
      missing: name == null,
    });
  }
  return capped.map((ref) => {
    return (
      found.get(`${ref.type}:${ref.id}`) ?? {
        type: ref.type,
        id: ref.id,
        name: "",
        thumbUrl: null,
        disambiguator: null,
        missing: true,
      }
    );
  });
}

export async function lookupName(seed: Seed): Promise<string> {
  const field = seed.type === "release" ? "n.title" : "n.name";
  const records = await run(`MATCH (n:${neoLabel(seed.type)} {discogsId: $id}) RETURN ${field} AS name`, { id: seed.id });
  return records[0] ? String(records[0].get("name")) : String(seed.id);
}

async function fulltext(index: string, q: string, type: EntityType): Promise<Array<SearchHit & { rank: number }>> {
  const name = type === "release" ? "node.title" : "node.name";
  const records = await run(
    `CALL db.index.fulltext.queryNodes($index, $q) YIELD node, score
     WHERE ${catalog("node")}
     RETURN ${name} AS name, node.discogsId AS id, node.thumbUrl AS thumbUrl, node.realname AS realname,
            node.year AS year, node.country AS country, score
     ORDER BY score DESC
     LIMIT 40`,
    { index, q },
  );
  return records.map((record) => ({
    type,
    id: num(record, "id"),
    name: String(record.get("name")),
    thumbUrl: asString(record.get("thumbUrl")),
    disambiguator: disambiguator(type, record),
    rank: num(record, "score"),
  }));
}

function disambiguator(type: EntityType, record: NeoRecord): string | null {
  if (type === "artist") return asString(record.get("realname"));
  if (type === "release") {
    const parts = [numOrNull(record, "year"), asString(record.get("country"))].filter((part) => part != null);
    return parts.length > 0 ? parts.join(" · ") : null;
  }
  return null;
}

function releaseHit(record: NeoRecord, score: number, reason: ReasonInput): Hit {
  const hit = baseHit("release", record, score, reason);
  hit.year = numOrNull(record, "year");
  hit.country = asString(record.get("country"));
  hit.genres = asStrings(record.get("genres"));
  hit.styles = asStrings(record.get("styles"));
  return hit;
}

function baseHit(type: EntityType, record: NeoRecord, score: number, reason: ReasonInput): Hit {
  return {
    type,
    id: num(record, "id"),
    name: String(record.get("name")),
    score,
    thumbUrl: asString(record.get("thumbUrl")),
    ...EMPTY_CARD,
    reason,
    bridges: [],
  };
}

function nameBridges(value: unknown): NameBridge[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => ({
    id: asNumber(item.id) ?? 0,
    name: String(item.name ?? ""),
    weight: Number(item.weight ?? 0),
  }));
}

function releaseBridges(value: unknown): ReleaseBridge[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => ({
    id: asNumber(item.id) ?? 0,
    title: String(item.title ?? ""),
    remix: Boolean(item.remix),
    year: asNumber(item.year),
    labelIds: Array.isArray(item.labelIds)
      ? item.labelIds.map((id: unknown) => asNumber(id)).filter((id: number | null): id is number => id != null && id > 0)
      : [],
  }));
}

function uniqueBridges(bridges: DetailedRow["bridges"]): DetailedRow["bridges"] {
  const seen = new Map<string, DetailedRow["bridges"][number]>();
  for (const bridge of bridges) {
    const key = `${bridge.type}:${bridge.id}`;
    const weight = bridge.weight ?? 0;
    const current = seen.get(key);
    if (!current || weight > current.weight) seen.set(key, { ...bridge, weight });
  }
  return [...seen.values()];
}

function uniqueReleases(releases: ReleaseBridge[]): ReleaseBridge[] {
  const seen = new Set<number>();
  const out: ReleaseBridge[] = [];
  for (const release of releases) {
    if (seen.has(release.id)) continue;
    seen.add(release.id);
    out.push(release);
  }
  return out;
}

function num(record: NeoRecord, key: string): number {
  return asNumber(record.get(key)) ?? 0;
}

function numOrNull(record: NeoRecord, key: string): number | null {
  return asNumber(record.get(key));
}

function limitTail(limit: number | undefined, order: string): string {
  if (limit == null || !Number.isFinite(limit)) return "";
  return `\n${order}\nLIMIT ${Math.max(1, Math.round(limit))}`;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function toLucene(q: string): string {
  const tokens = q.trim().split(/\s+/).filter(Boolean);
  return tokens
    .map((token, index) => {
      const escaped = token.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, "\\$&");
      // The bare term keeps Lucene's relevance score. A prefix alone is a constant score, so exact names tie with longer ones and fall off the limit.
      const term = index === tokens.length - 1 ? `(${escaped} OR ${escaped}*)` : escaped;
      return `+${term}`;
    })
    .join(" ");
}

async function run(query: string, params: Record<string, unknown> = {}): Promise<NeoRecord[]> {
  return withSession(async (session) => {
    const result = await session.run(query, params);
    return result.records;
  });
}
