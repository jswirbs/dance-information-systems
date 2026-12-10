import { asNumber, asString, withSession } from "../shared/db.js";
import type { Credit, EntityType, PlaybackPayload, PlaybackRelease, Track, VideoLink } from "../shared/types.js";
import { parseJson } from "./cypher.js";

const RELEASE_FIELDS = `e.discogsId AS id, coalesce(e.title, "") AS name, e.tracklist AS tracklist, e.credits AS credits, e.videos AS videos`;

/** Newest year, then the Discogs id. Null relationships sort last. */
const LATEST = `r IS NULL, coalesce(r.year, -1) DESC, r.discogsId DESC`;
/** Same order, but a record the artist leads beats a remix or an appearance from that year. */
const LATEST_CREDIT = `r IS NULL, coalesce(r.year, -1) DESC, CASE type(c) WHEN 'PRIMARY_ON' THEN 3 WHEN 'REMIXED' THEN 2 ELSE 1 END DESC, r.discogsId DESC`;

export async function playbackFor(type: EntityType, id: number): Promise<PlaybackPayload | null> {
  const query =
    type === "release"
      ? `MATCH (e:Edition {discogsId: $id}) RETURN ${RELEASE_FIELDS}`
      : type === "label"
        ? `MATCH (seed:Label {discogsId: $id})
           OPTIONAL MATCH (seed)-[:ISSUED]->(r:Release)<-[:OF]-(e:Edition {discogsId: r.discogsId})
           RETURN ${RELEASE_FIELDS}
           ORDER BY ${LATEST}
           LIMIT 1`
        : `MATCH (artist:Artist {discogsId: $id})
           OPTIONAL MATCH (artist)-[c:PRIMARY_ON|APPEARS_ON|REMIXED]->(r:Release)<-[:OF]-(e:Edition {discogsId: r.discogsId})
           RETURN ${RELEASE_FIELDS}, type(c) AS rel
           ORDER BY ${LATEST_CREDIT}
           LIMIT 1`;
  const records = await withSession(async (session) => {
    const result = await session.run(query, { id });
    return result.records;
  });
  const record = records[0];
  if (!record) return null;
  const releaseId = asNumber(record.get("id"));
  if (releaseId == null) return { error: "no_release" };
  const release: PlaybackRelease = {
    id: releaseId,
    name: asString(record.get("name")) ?? "",
    tracklist: parseJson<Track[]>(record.get("tracklist"), []),
    credits: parseJson<Credit[]>(record.get("credits"), []),
    videos: parseJson<VideoLink[]>(record.get("videos"), []),
  };
  if (type !== "artist") return { release };
  return { release, lead: record.get("rel") === "PRIMARY_ON" };
}
