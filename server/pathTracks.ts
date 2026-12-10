import { asNumber, asString, withSession } from "../shared/db.js";
import { trackCreditsArtist } from "../shared/playback.js";
import type { Credit, EntityType, GraphLinkKind, PathTrack, Track, VideoLink } from "../shared/types.js";
import { parseJson } from "./cypher.js";
import { parseYouTubeId, titlesMatch } from "../shared/youtube.js";

const CREDIT_KINDS = new Set<GraphLinkKind>(["PRIMARY_ON", "APPEARS_ON", "REMIXED"]);

type WalkNode = { type: EntityType; id: number; name: string };
type WalkLink = { source: WalkNode; target: WalkNode; kind: GraphLinkKind; startId: number | null };

type ReleaseAudio = {
  id: number;
  albumId: number;
  main: boolean;
  title: string;
  /** How this artist meets the release. Absent for an edition loaded from a path release. */
  rel?: GraphLinkKind;
  tracklist: Track[];
  credits: Credit[];
  videos: VideoLink[];
};

type CreditRow = { hopIndex: number; mode: "credit"; artist: WalkNode; release: WalkNode; kind: GraphLinkKind };
type ReleaseRow = { hopIndex: number; mode: "release"; release: WalkNode };
type CatalogRow = { hopIndex: number; mode: "catalog"; artist: WalkNode; excludeId: number | null };
type HopRow = CreditRow | ReleaseRow | CatalogRow;

/**
 * One playlist row per hop that owns a recording, in walk order.
 * A credit hop owns that artist's track. An issued hop owns one track from the
 * release when no credit hop already claimed it. An alias or membership hop
 * owns a track from the act that hop introduces, when that act has no credit
 * on the path. `ALIAS_OF` and `MEMBER_OF` point at the alias and the group.
 */
export function assignHops(nodes: WalkNode[], links: WalkLink[]): HopRow[] {
  const rows = new Map<number, HopRow>();
  const satisfied = new Set<string>();
  const claimed = new Set<number>();
  for (let index = 0; index < links.length; index += 1) {
    const link = links[index]!;
    if (!CREDIT_KINDS.has(link.kind)) continue;
    const ends = creditEnds(link);
    if (!ends) continue;
    rows.set(index, { hopIndex: index, mode: "credit", artist: ends.artist, release: ends.release, kind: link.kind });
    satisfied.add(nodeKey(ends.artist));
    claimed.add(ends.release.id);
  }
  for (let index = 0; index < links.length; index += 1) {
    const link = links[index]!;
    if (link.kind !== "ISSUED") continue;
    const release = releaseEnd(link);
    if (!release || claimed.has(release.id)) continue;
    claimed.add(release.id);
    rows.set(index, { hopIndex: index, mode: "release", release });
  }
  const endpoints = new Set<string>();
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (first?.type === "artist") endpoints.add(nodeKey(first));
  if (last?.type === "artist") endpoints.add(nodeKey(last));
  for (let index = 0; index < links.length; index += 1) {
    const link = links[index]!;
    if (link.kind !== "ALIAS_OF" && link.kind !== "MEMBER_OF") continue;
    const open = [link.source, link.target].filter((node) => node.type === "artist" && !satisfied.has(nodeKey(node)));
    const owner = claimer(link, open, endpoints);
    if (!owner) continue;
    satisfied.add(nodeKey(owner));
    const alias = link.kind === "ALIAS_OF" ? pointedAt(link) : null;
    const other = owner.id === link.source.id ? link.target : link.source;
    const excludeId = alias && owner.id === alias.id && other.type === "artist" ? other.id : null;
    rows.set(index, { hopIndex: index, mode: "catalog", artist: owner, excludeId });
  }
  return [...rows.values()].sort((a, b) => a.hopIndex - b.hopIndex);
}

export async function tracksForWalk(nodes: WalkNode[], links: WalkLink[]): Promise<PathTrack[]> {
  const plan = assignHops(nodes, links);
  if (plan.length === 0) return [];
  const releaseIds = plan.flatMap((row) => (row.mode === "catalog" ? [] : [row.release.id]));
  const artistIds = plan.flatMap((row) => (row.mode === "catalog" ? [row.artist.id] : []));
  const [editions, catalogs] = await Promise.all([
    releaseIds.length > 0 ? loadEditions(releaseIds) : Promise.resolve(new Map<number, ReleaseAudio[]>()),
    artistIds.length > 0 ? loadCatalog(artistIds) : Promise.resolve(new Map<number, ReleaseAudio[]>()),
  ]);
  const used = new Set<string>();
  const tracks: PathTrack[] = [];
  for (const row of plan) {
    const picked = row.mode === "catalog" ? pickCatalog(catalogs.get(row.artist.id) ?? [], row) : pickPath(editions, row, used);
    if (!picked) continue;
    const key = `${picked.releaseId}:${picked.title}`;
    if (used.has(key)) continue;
    used.add(key);
    tracks.push(picked);
  }
  return tracks;
}

function pickPath(editions: Map<number, ReleaseAudio[]>, row: CreditRow | ReleaseRow, used: Set<string>): PathTrack | null {
  const releaseId = row.release.id;
  const edition =
    row.mode === "credit"
      ? pickEdition(editions.get(releaseId) ?? [], row.artist.id, row.kind)
      : mainEdition(editions.get(releaseId) ?? []);
  if (!edition) return null;
  const avoid = row.mode === "credit" ? used : undefined;
  const picked =
    row.mode === "credit" ? pickTrack(edition, row.artist.id, row.kind, avoid) : pickTrack(edition, -1, null, avoid);
  if (!picked) return null;
  const artist =
    row.mode === "credit"
      ? row.artist
      : picked.artists[0]
        ? { id: picked.artists[0].id, name: picked.artists[0].anv || picked.artists[0].name }
        : null;
  return trackRow(row.hopIndex, edition, row.release.name, picked, artist?.id ?? null, artist?.name ?? null);
}

function pickCatalog(editions: ReleaseAudio[], row: CatalogRow): PathTrack | null {
  let fallback: { edition: ReleaseAudio; track: Track } | null = null;
  for (const edition of editions) {
    const listed = edition.tracklist.filter((track) => track.title?.trim());
    const eligible = (track: Track) => row.excludeId == null || !trackCreditsArtist(track, edition.credits, row.excludeId);
    const own = listed.filter((track) => eligible(track) && trackCreditsArtist(track, edition.credits, row.artist.id));
    const track = own[0];
    if (track) return trackRow(row.hopIndex, edition, edition.title, track, row.artist.id, row.artist.name);
    if (edition.rel !== "PRIMARY_ON") continue;
    const open = listed.filter(eligible);
    const unnamed = open.length > 0 && open.every((item) => item.artists.every((artist) => artist.id == null));
    const first = open[0];
    if (unnamed && first) return trackRow(row.hopIndex, edition, edition.title, first, row.artist.id, row.artist.name);
    if (!fallback && first) fallback = { edition, track: first };
  }
  return fallback ? trackRow(row.hopIndex, fallback.edition, fallback.edition.title, fallback.track, row.artist.id, row.artist.name) : null;
}

function trackRow(
  hopIndex: number,
  edition: ReleaseAudio,
  releaseName: string,
  picked: Track,
  artistId: number | null,
  artistName: string | null,
): PathTrack {
  const name = artistName?.trim() ? artistName : null;
  return {
    releaseId: edition.albumId,
    releaseName: edition.title || releaseName,
    artistId,
    artistName: name,
    title: picked.title,
    position: picked.position,
    duration: picked.duration,
    hopIndex,
    videoSrc: matchingVideoSrc(edition.videos, picked.title),
    searchQuery: `${name ?? ""} ${picked.title}`.trim(),
  };
}

function claimer(link: WalkLink, open: WalkNode[], endpoints: Set<string>): WalkNode | null {
  if (open.length === 0) return null;
  if (open.length === 1) return open[0]!;
  if (link.kind === "ALIAS_OF") {
    const alias = pointedAt(link);
    const match = alias && open.find((node) => node.id === alias.id);
    if (match) return match;
  }
  const endpoint = open.find((node) => endpoints.has(nodeKey(node)));
  const interior = open.find((node) => !endpoints.has(nodeKey(node)));
  if (endpoint && interior) return endpoint;
  if (link.kind === "MEMBER_OF") {
    const group = pointedAt(link);
    const match = group && open.find((node) => node.id === group.id);
    if (match) return match;
  }
  return open.find((node) => node.id === link.source.id) ?? open[0]!;
}

/** The node an alias or membership edge points at. `startId` is the node the relationship leaves. */
function pointedAt(link: WalkLink): WalkNode | null {
  if (link.startId == null) return null;
  if (link.source.id === link.startId) return link.target;
  if (link.target.id === link.startId) return link.source;
  return null;
}

function releaseEnd(link: WalkLink): WalkNode | null {
  if (link.source.type === "release") return link.source;
  if (link.target.type === "release") return link.target;
  return null;
}

function nodeKey(node: WalkNode): string {
  return `${node.type}:${node.id}`;
}

function creditEnds(link: WalkLink): { artist: WalkNode; release: WalkNode } | null {
  const { source, target } = link;
  if (source.type === "artist" && target.type === "release") return { artist: source, release: target };
  if (source.type === "release" && target.type === "artist") return { artist: target, release: source };
  return null;
}

async function loadEditions(ids: number[]): Promise<Map<number, ReleaseAudio[]>> {
  const records = await withSession(async (session) => {
    const result = await session.run(
      `MATCH (e:Edition)-[:OF]->(r:Release)
       WHERE r.discogsId IN $ids
       RETURN r.discogsId AS albumId, e.discogsId AS id, e.discogsId = r.discogsId AS main,
              coalesce(e.title, "") AS title, e.tracklist AS tracklist, e.credits AS credits, e.videos AS videos`,
      { ids: [...new Set(ids)] },
    );
    return result.records;
  });
  return groupEditions(records, null);
}

async function loadCatalog(ids: number[]): Promise<Map<number, ReleaseAudio[]>> {
  const records = await withSession(async (session) => {
    const result = await session.run(
      `UNWIND $ids AS id
       MATCH (artist:Artist {discogsId: id})-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:OF]-(e:Edition {discogsId: r.discogsId})
       WITH id, e, r, type(c) AS rel
       ORDER BY id, coalesce(r.year, -1) DESC,
         CASE rel WHEN 'PRIMARY_ON' THEN 3 WHEN 'REMIXED' THEN 2 ELSE 1 END DESC,
         r.discogsId DESC
       WITH id, collect({
         albumId: r.discogsId, id: e.discogsId, title: coalesce(e.title, ""), rel: rel,
         tracklist: e.tracklist, credits: e.credits, videos: e.videos
       })[0..8] AS editions
       RETURN id, editions`,
      { ids: [...new Set(ids)] },
    );
    return result.records;
  });
  const map = new Map<number, ReleaseAudio[]>();
  for (const record of records) {
    const id = asNumber(record.get("id"));
    const editions = record.get("editions");
    if (id == null || !Array.isArray(editions)) continue;
    const list: ReleaseAudio[] = [];
    for (const edition of editions) {
      const parsed = editionFromMap(edition);
      if (parsed) list.push(parsed);
    }
    map.set(id, list);
  }
  return map;
}

function groupEditions(
  records: { get: (key: string) => unknown }[],
  rel: GraphLinkKind | null,
): Map<number, ReleaseAudio[]> {
  const map = new Map<number, ReleaseAudio[]>();
  for (const record of records) {
    const albumId = asNumber(record.get("albumId"));
    const id = asNumber(record.get("id"));
    if (albumId == null || id == null) continue;
    const edition: ReleaseAudio = {
      id,
      albumId,
      main: record.get("main") === true,
      title: asString(record.get("title")) ?? "",
      ...(rel ? { rel } : {}),
      tracklist: parseJson(record.get("tracklist"), []),
      credits: parseJson(record.get("credits"), []),
      videos: parseJson(record.get("videos"), []),
    };
    const list = map.get(albumId) ?? [];
    list.push(edition);
    map.set(albumId, list);
  }
  return map;
}

function editionFromMap(value: unknown): ReleaseAudio | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const albumId = asNumber(row.albumId);
  const id = asNumber(row.id);
  if (albumId == null || id == null) return null;
  const rel = row.rel === "PRIMARY_ON" || row.rel === "APPEARS_ON" || row.rel === "REMIXED" ? row.rel : undefined;
  return {
    id,
    albumId,
    main: true,
    title: asString(row.title) ?? "",
    ...(rel ? { rel } : {}),
    tracklist: parseJson(row.tracklist, []),
    credits: parseJson(row.credits, []),
    videos: parseJson(row.videos, []),
  };
}

function mainEdition(editions: ReleaseAudio[]): ReleaseAudio | null {
  if (editions.length === 0) return null;
  return [...editions].sort((a, b) => Number(b.main) - Number(a.main) || a.id - b.id)[0] ?? null;
}

function pickEdition(editions: ReleaseAudio[], artistId: number, hopKind: GraphLinkKind): ReleaseAudio | null {
  if (editions.length === 0) return null;
  const carrying = editions.filter((edition) => editionCarries(edition, artistId, hopKind));
  const pool = carrying.length > 0 ? carrying : editions;
  return [...pool].sort((a, b) => Number(b.main) - Number(a.main) || a.id - b.id)[0] ?? null;
}

function editionCarries(edition: ReleaseAudio, artistId: number, hopKind: GraphLinkKind): boolean {
  const credits = edition.credits.filter((credit) => credit.id === artistId);
  if (hopKind === "REMIXED") return credits.some((credit) => /\bremix\b/i.test(credit.role));
  if (hopKind === "PRIMARY_ON") {
    return (
      credits.some((credit) => credit.scope === "release" && (credit.role === "Main" || credit.role === "Primary")) ||
      edition.tracklist.some((track) => track.artists.some((artist) => artist.id === artistId))
    );
  }
  return (
    credits.length > 0 || edition.tracklist.some((track) => track.artists.some((artist) => artist.id === artistId))
  );
}

function pickTrack(release: ReleaseAudio, artistId: number, hopKind: GraphLinkKind | null, avoid?: Set<string>): Track | null {
  const listed = release.tracklist.filter((track) => track.title?.trim());
  const fresh = (track: Track) => !avoid?.has(`${release.albumId}:${track.title}`);
  if (listed.length === 0) {
    const title = release.title.trim();
    if (!title || (avoid && !fresh({ position: "", title, duration: "", artists: [] }))) return null;
    return { position: "", title, duration: "", artists: [] };
  }
  const remix = hopKind === "REMIXED";
  const scored = listed
    .map((track, order) => ({ track, order, score: trackScore(track, release.credits, artistId, remix) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((row) => row.track);
  const ranked = (scored.length > 0 ? scored : listed).filter(fresh);
  return ranked[0] ?? null;
}

function trackScore(track: Track, credits: Credit[], artistId: number, remix: boolean): number {
  let score = 0;
  if (track.artists.some((artist) => artist.id === artistId)) score += 3;
  const related = credits.filter(
    (credit) => credit.scope === "track" && credit.track != null && titlesMatch(track.title, credit.track) && credit.id === artistId,
  );
  if (related.length > 0) score += 2;
  if (remix && related.some((credit) => /\bremix\b/i.test(credit.role))) score += 4;
  return score;
}

function matchingVideoSrc(videos: VideoLink[], trackTitle: string): string | null {
  for (const video of videos) {
    if (!titlesMatch(trackTitle, video.title)) continue;
    if (parseYouTubeId(video.src)) return video.src;
  }
  return null;
}
