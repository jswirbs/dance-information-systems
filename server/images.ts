import type { ManagedTransaction, Session } from "neo4j-driver";
import { asNumber, asString, write, withSession } from "../shared/db.js";
import type {
  EntityType,
  GraphNode,
  ImageBatch,
  ImageNodeResult,
  ImageNodeStatus,
  ImageRequestNode,
  ImageResult,
} from "../shared/types.js";

const WINDOW_MS = 60_000;
const COOL_MS = 60_000;
const MAX_BATCH = 500;
// Several calls at once, never more than the trailing one-minute window.
const CONCURRENCY = 10;

type Parent = { type: "artist" | "label"; id: number };
type ReleaseGroup = { type: "artist" | "label"; id: number; releaseIds: number[] };
type Stored = { imageUrl: string | null; thumbUrl: string | null; checked: boolean };

let pauseUntil = 0;
let maxInWindow = 60;
let activeHttp = 0;
const sentAt: number[] = [];
const queue: Array<() => Promise<void>> = [];
const jobs = new Map<string, Promise<void>>();
const cooldown = new Map<string, number>();
// Releases a discography call is already covering, so a list row does not spend a second request.
const groupedReleaseIds = new Set<number>();
let planning: Promise<void> = Promise.resolve();

/**
 * One parent per release, largest discography first.
 * A tie prefers an artist, then the lower id, so the grouping stays stable.
 */
export function groupReleases(
  releaseIds: number[],
  parentsOf: Map<number, Parent[]>,
): { groups: ReleaseGroup[]; leftover: number[] } {
  const remaining = new Set(releaseIds);
  const groups: ReleaseGroup[] = [];
  while (remaining.size > 0) {
    const coverage = new Map<string, ReleaseGroup>();
    for (const id of remaining) {
      for (const parent of parentsOf.get(id) ?? []) {
        const key = `${parent.type}:${parent.id}`;
        const bucket = coverage.get(key);
        if (bucket) bucket.releaseIds.push(id);
        else coverage.set(key, { type: parent.type, id: parent.id, releaseIds: [id] });
      }
    }
    let best: ReleaseGroup | null = null;
    for (const bucket of coverage.values()) {
      if (!best || betterGroup(bucket, best)) best = bucket;
    }
    if (!best || best.releaseIds.length === 0) break;
    groups.push(best);
    for (const id of best.releaseIds) remaining.delete(id);
  }
  return { groups, leftover: [...remaining] };
}

function betterGroup(next: ReleaseGroup, current: ReleaseGroup): boolean {
  if (next.releaseIds.length !== current.releaseIds.length) return next.releaseIds.length > current.releaseIds.length;
  if (next.type !== current.type) return next.type === "artist";
  return next.id < current.id;
}

export async function ensureImage(type: EntityType, id: number): Promise<ImageResult> {
  const batch = await fetchImages([{ type, id }], true);
  const item = batch.images[0];
  return {
    imageUrl: item?.imageUrl ?? null,
    thumbUrl: item?.thumbUrl ?? null,
    fetched: item?.status === "ready" || item?.status === "miss",
  };
}

export function fetchImages(input: ImageRequestNode[], wait = false, priority = false): Promise<ImageBatch> {
  const run = planning.then(() => planImages(input, priority));
  planning = run.then(
    () => undefined,
    () => undefined,
  );
  if (!wait) return run.then((planned) => planned.batch);
  return run.then(async (planned) => {
    if (planned.waiters.length === 0) return planned.batch;
    await Promise.all(planned.waiters);
    const again = await readMany(planned.needs);
    const images = planned.batch.images.map((item) => {
      const row = again.get(`${item.type}:${item.id}`);
      if (!row) return item;
      if (row.imageUrl || row.thumbUrl) return resultOf(item, "ready", row.imageUrl, row.thumbUrl);
      if (row.checked) return resultOf(item, "miss", null, null);
      if (cooled(`${item.type}:${item.id}`)) return resultOf(item, "limited", null, null);
      return resultOf(item, "unavailable", null, null);
    });
    return { images };
  });
}

async function planImages(input: ImageRequestNode[], priority: boolean): Promise<{ batch: ImageBatch; waiters: Promise<void>[]; needs: ImageRequestNode[] }> {
  const nodes = dedupe(input).slice(0, MAX_BATCH);
  const failed = nodes.filter((node) => node.failed && !node.anchor);
  if (failed.length > 0) await clearImages(failed);
  const stored = await readMany(nodes);
  const auth = authorization() != null;
  const results = new Map<string, ImageNodeResult>();
  const needs: ImageRequestNode[] = [];

  for (const node of nodes) {
    const key = nodeKey(node);
    const row = stored.get(key);
    if (!row) {
      results.set(key, resultOf(node, "unavailable", null, null));
      continue;
    }
    if (row.imageUrl || row.thumbUrl) {
      results.set(key, resultOf(node, "ready", row.imageUrl, row.thumbUrl));
      continue;
    }
    if (row.checked && !node.failed) {
      results.set(key, resultOf(node, "miss", null, null));
      continue;
    }
    if (node.anchor) continue;
    if (node.type === "release" && !node.failed && groupedReleaseIds.has(node.id)) {
      results.set(key, resultOf(node, holdStatus(key), null, null));
      continue;
    }
    if (!auth) {
      results.set(key, resultOf(node, "unavailable", null, null));
      continue;
    }
    if (jobs.has(key) || cooled(key)) {
      results.set(key, resultOf(node, holdStatus(key), null, null));
      continue;
    }
    needs.push(node);
    results.set(key, resultOf(node, holdStatus(key), null, null));
  }

  const waiters = await queueNeeds(nodes, needs, priority);
  return { batch: { images: [...results.values()] }, waiters, needs };
}

export async function attachGraphThumbs(nodes: GraphNode[]): Promise<void> {
  if (nodes.length === 0) return;
  const ids: Record<EntityType, number[]> = { artist: [], label: [], release: [] };
  for (const node of nodes) ids[node.entityType].push(node.discogsId);
  const thumbs = new Map<string, string | null>();
  await withSession(async (session) => {
    if (ids.artist.length > 0) await readThumbs(session, "artist", "Artist", ids.artist, thumbs);
    if (ids.label.length > 0) await readThumbs(session, "label", "Label", ids.label, thumbs);
    if (ids.release.length > 0) {
      const result = await session.run(
        `UNWIND $ids AS id
         MATCH (r:Release {discogsId: id})
         OPTIONAL MATCH (e:Edition {discogsId: id})
         RETURN id, coalesce(r.thumbUrl, e.thumbUrl) AS thumbUrl`,
        { ids: ids.release },
      );
      for (const record of result.records) {
        const id = asNumber(record.get("id"));
        if (id == null) continue;
        thumbs.set(`release:${id}`, httpsUrl(record.get("thumbUrl")));
      }
    }
  });
  for (const node of nodes) node.thumbUrl = thumbs.get(`${node.entityType}:${node.discogsId}`) ?? null;
}

async function queueNeeds(all: ImageRequestNode[], needs: ImageRequestNode[], priority: boolean): Promise<Promise<void>[]> {
  const waiters: Promise<void>[] = [];
  const ahead: Array<() => Promise<void>> = [];
  const behind: Array<() => Promise<void>> = [];
  const failed = needs.filter((node) => node.failed);
  const releases = needs.filter((node) => node.type === "release" && !node.failed);
  const portraits = needs.filter((node) => node.type !== "release" && !node.failed);
  const place = priority ? ahead : behind;
  for (const node of failed) {
    waiters.push(track(nodeKey(node), () => loadEntity(node.type, node.id), ahead));
  }
  if (releases.length > 0) {
    const artistIds = all.filter((node) => node.type === "artist").map((node) => node.id);
    const labelIds = all.filter((node) => node.type === "label").map((node) => node.id);
    const releaseIds = releases.map((node) => node.id);
    const found = await releaseParents(releaseIds, artistIds, labelIds);
    const { groups, leftover } = groupReleases(releaseIds, found);
    for (const group of groups) {
      const key = `discog:${group.type}:${group.id}`;
      if (jobs.has(key)) {
        for (const id of group.releaseIds) {
          if (groupedReleaseIds.has(id)) continue;
          waiters.push(track(`release:${id}`, () => loadEntity("release", id), place));
        }
        continue;
      }
      for (const id of group.releaseIds) groupedReleaseIds.add(id);
      waiters.push(
        track(
          key,
          async () => {
            try {
              await loadDiscography(group);
            } finally {
              for (const id of group.releaseIds) groupedReleaseIds.delete(id);
            }
          },
          place,
        ),
      );
    }
    for (const id of leftover) waiters.push(track(`release:${id}`, () => loadEntity("release", id), place));
  }
  for (const node of portraits) {
    waiters.push(track(nodeKey(node), () => loadEntity(node.type, node.id), place));
  }
  if (ahead.length > 0) queue.unshift(...ahead);
  if (behind.length > 0) queue.push(...behind);
  kick();
  return waiters;
}

function track(key: string, work: () => Promise<void>, bucket: Array<() => Promise<void>> | null): Promise<void> {
  const existing = jobs.get(key);
  if (existing) return existing;
  let settle: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  jobs.set(key, done);
  const task = async () => {
    try {
      await work();
    } catch {
      cool(key);
    } finally {
      jobs.delete(key);
      settle();
    }
  };
  if (bucket) bucket.push(task);
  else {
    queue.push(task);
    kick();
  }
  return done;
}

let running = 0;

function kick(): void {
  while (running < CONCURRENCY && queue.length > 0) {
    const task = queue.shift();
    if (!task) break;
    running += 1;
    void task().finally(() => {
      running -= 1;
      kick();
    });
  }
}

async function loadEntity(type: EntityType, id: number): Promise<void> {
  const key = `${type}:${id}`;
  if (cooled(key)) return;
  const collection = type === "artist" ? "artists" : type === "label" ? "labels" : "releases";
  const response = await discogsGet(`/${collection}/${id}`);
  if (response === "gave-up") {
    cool(key);
    return;
  }
  if (response.status === 404) {
    await storeMiss(type, id);
    return;
  }
  if (!response.ok) {
    cool(key);
    return;
  }
  const body = (await response.json().catch(() => null)) as { images?: { type?: string; uri?: string; uri150?: string }[] } | null;
  const images = body?.images ?? [];
  const primary = images.find((image) => image.type === "primary") ?? images[0];
  const imageUrl = httpsUrl(primary?.uri);
  const thumbUrl = httpsUrl(primary?.uri150) ?? imageUrl;
  if (!imageUrl && !thumbUrl) await storeMiss(type, id);
  else await storeHit(type, id, imageUrl, thumbUrl);
}

async function loadDiscography(group: ReleaseGroup): Promise<void> {
  const key = `discog:${group.type}:${group.id}`;
  const collection = group.type === "artist" ? "artists" : "labels";
  const response = await discogsGet(`/${collection}/${group.id}/releases?per_page=100`);
  if (response === "gave-up" || (response instanceof Response && response.status >= 500)) {
    for (const id of group.releaseIds) cool(`release:${id}`);
    cool(key);
    return;
  }
  if (!response.ok) {
    for (const id of group.releaseIds) track(`release:${id}`, () => loadEntity("release", id), null);
    return;
  }
  const body = (await response.json().catch(() => null)) as {
    releases?: { id?: number; thumb?: string; type?: string }[];
  } | null;
  const wanted = new Set(group.releaseIds);
  const hits: { id: number; thumbUrl: string }[] = [];
  const misses: number[] = [];
  const found = new Set<number>();
  for (const row of body?.releases ?? []) {
    if (row.type === "master" || row.id == null || !wanted.has(row.id)) continue;
    found.add(row.id);
    const thumbUrl = httpsUrl(row.thumb);
    if (thumbUrl) hits.push({ id: row.id, thumbUrl });
    else misses.push(row.id);
  }
  await storeReleaseThumbs(hits, misses);
  for (const id of group.releaseIds) {
    if (!found.has(id)) track(`release:${id}`, () => loadEntity("release", id), null);
  }
}

async function discogsGet(path: string): Promise<Response | "gave-up"> {
  const base = (process.env.DISCOGS_API_BASE ?? "https://api.discogs.com").replace(/\/$/, "");
  const headers = discogsHeaders();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await acquireHttp();
    try {
      const response = await fetch(`${base}${path}`, { headers });
      noteLimit(response);
      if (response.status !== 429) return response;
      const retry = Number(response.headers.get("Retry-After"));
      const wait = Number.isFinite(retry) && retry >= 0 ? retry * 1000 : WINDOW_MS;
      pauseUntil = Math.max(pauseUntil, Date.now() + wait);
      if (attempt === 1) return "gave-up";
    } finally {
      activeHttp -= 1;
    }
  }
  return "gave-up";
}

function tryAcquireHttp(): boolean {
  const now = Date.now();
  while (sentAt.length > 0 && now - sentAt[0] >= WINDOW_MS) sentAt.shift();
  if (now < pauseUntil || sentAt.length >= maxInWindow || activeHttp >= CONCURRENCY) return false;
  sentAt.push(now);
  activeHttp += 1;
  return true;
}

function acquireHttp(): Promise<void> {
  if (tryAcquireHttp()) return Promise.resolve();
  return new Promise((resolve) => {
    const attempt = () => {
      if (tryAcquireHttp()) {
        resolve();
        return;
      }
      const now = Date.now();
      const untilWindow = sentAt.length >= maxInWindow && sentAt[0] != null ? WINDOW_MS - (now - sentAt[0]) + 25 : 30;
      const wait = Math.max(20, Math.min(now < pauseUntil ? pauseUntil - now : untilWindow, WINDOW_MS));
      setTimeout(attempt, wait);
    };
    setTimeout(attempt, 20);
  });
}

function noteLimit(response: Response): void {
  const limit = Number(response.headers.get("X-Discogs-Ratelimit"));
  const remaining = Number(response.headers.get("X-Discogs-Ratelimit-Remaining"));
  if (Number.isFinite(limit) && limit > 0) maxInWindow = Math.min(60, Math.floor(limit));
  const now = Date.now();
  while (sentAt.length > 0 && now - sentAt[0] >= WINDOW_MS) sentAt.shift();
  if (!Number.isFinite(remaining)) return;
  if (remaining <= 0) {
    const oldest = sentAt[0] ?? now;
    pauseUntil = Math.max(pauseUntil, oldest + WINDOW_MS);
    return;
  }
  const used = maxInWindow - remaining;
  while (sentAt.length < used) sentAt.push(now);
}

function discogsHeaders(): HeadersInit {
  return {
    Authorization: authorization() ?? "",
    "User-Agent": process.env.DISCOGS_USER_AGENT ?? "DanceInformationSystems/0.1",
    Accept: "application/json",
  };
}

function authorization(): string | null {
  const key = process.env.DISCOGS_KEY?.trim();
  const secret = process.env.DISCOGS_SECRET?.trim();
  if (key && secret) return `Discogs key=${key}, secret=${secret}`;
  const token = process.env.DISCOGS_TOKEN?.trim();
  if (token) return `Discogs token=${token}`;
  return null;
}

function discogsLimited(): boolean {
  const now = Date.now();
  while (sentAt.length > 0 && now - sentAt[0] >= WINDOW_MS) sentAt.shift();
  return now < pauseUntil || sentAt.length >= maxInWindow;
}

// `pending` is a fetch actually under way. `limited` is the rate-limit window or a cooldown:
// the work may still be queued, but it is not moving, so the client should not show a loader.
function holdStatus(key: string): "pending" | "limited" {
  if (cooled(key) || discogsLimited()) return "limited";
  return "pending";
}

function cool(key: string): void {
  cooldown.set(key, Date.now() + COOL_MS);
}

function cooled(key: string): boolean {
  const until = cooldown.get(key) ?? 0;
  if (until <= Date.now()) {
    cooldown.delete(key);
    return false;
  }
  return true;
}

async function readMany(nodes: ImageRequestNode[]): Promise<Map<string, Stored>> {
  const ids: Record<EntityType, number[]> = { artist: [], label: [], release: [] };
  for (const node of nodes) ids[node.type].push(node.id);
  const out = new Map<string, Stored>();
  await withSession(async (session) => {
    if (ids.artist.length > 0) await readStored(session, "artist", "Artist", ids.artist, out);
    if (ids.label.length > 0) await readStored(session, "label", "Label", ids.label, out);
    if (ids.release.length > 0) {
      const result = await session.run(
        `UNWIND $ids AS id
         OPTIONAL MATCH (e:Edition {discogsId: id})
         OPTIONAL MATCH (r:Release {discogsId: id})
         WITH id, e, r
         WHERE e IS NOT NULL OR r IS NOT NULL
         RETURN id,
                coalesce(e.imageUrl, r.imageUrl) AS imageUrl,
                coalesce(e.thumbUrl, r.thumbUrl) AS thumbUrl,
                coalesce(e.imageChecked, false) OR coalesce(r.imageChecked, false) AS checked`,
        { ids: ids.release },
      );
      for (const record of result.records) remember(out, "release", record.get("id"), record.get("imageUrl"), record.get("thumbUrl"), record.get("checked"));
    }
  });
  return out;
}

async function readStored(
  session: Session,
  type: EntityType,
  label: string,
  ids: number[],
  out: Map<string, Stored>,
): Promise<void> {
  const result = await session.run(
    `UNWIND $ids AS id
     MATCH (n:${label} {discogsId: id})
     RETURN id, n.imageUrl AS imageUrl, n.thumbUrl AS thumbUrl, coalesce(n.imageChecked, false) AS checked`,
    { ids },
  );
  for (const record of result.records) remember(out, type, record.get("id"), record.get("imageUrl"), record.get("thumbUrl"), record.get("checked"));
}

async function readThumbs(
  session: Session,
  type: EntityType,
  label: string,
  ids: number[],
  out: Map<string, string | null>,
): Promise<void> {
  const result = await session.run(
    `UNWIND $ids AS id MATCH (n:${label} {discogsId: id}) RETURN id, n.thumbUrl AS thumbUrl`,
    { ids },
  );
  for (const record of result.records) {
    const id = asNumber(record.get("id"));
    if (id == null) continue;
    out.set(`${type}:${id}`, httpsUrl(record.get("thumbUrl")));
  }
}

function remember(out: Map<string, Stored>, type: EntityType, idValue: unknown, imageValue: unknown, thumbValue: unknown, checkedValue: unknown): void {
  const id = asNumber(idValue);
  if (id == null) return;
  out.set(`${type}:${id}`, {
    imageUrl: httpsUrl(imageValue),
    thumbUrl: httpsUrl(thumbValue),
    checked: checkedValue === true,
  });
}

async function releaseParents(releaseIds: number[], artistIds: number[], labelIds: number[]): Promise<Map<number, Parent[]>> {
  if (releaseIds.length === 0 || (artistIds.length === 0 && labelIds.length === 0)) return new Map();
  return withSession(async (session) => {
    const result = await session.run(
      `UNWIND $releaseIds AS id
       MATCH (r:Release {discogsId: id})
       OPTIONAL MATCH (a:Artist)-[:PRIMARY_ON|APPEARS_ON|REMIXED]->(r)
       WHERE a.discogsId IN $artistIds
       OPTIONAL MATCH (l:Label)-[:ISSUED]->(r)
       WHERE l.discogsId IN $labelIds
       RETURN id AS releaseId, collect(DISTINCT a.discogsId) AS artists, collect(DISTINCT l.discogsId) AS labels`,
      { releaseIds, artistIds, labelIds },
    );
    const parents = new Map<number, Parent[]>();
    for (const record of result.records) {
      const id = asNumber(record.get("releaseId"));
      if (id == null) continue;
      const list: Parent[] = [];
      for (const artistId of numbers(record.get("artists"))) list.push({ type: "artist", id: artistId });
      for (const labelId of numbers(record.get("labels"))) list.push({ type: "label", id: labelId });
      parents.set(id, list);
    }
    return parents;
  });
}

async function storeHit(type: EntityType, id: number, imageUrl: string | null, thumbUrl: string | null): Promise<void> {
  const label = neoLabel(type);
  await write(async (tx) => {
    await tx.run(
      `MATCH (n:${label} {discogsId: $id})
       SET n.imageUrl = $imageUrl, n.thumbUrl = $thumbUrl, n.imageChecked = true`,
      { id, imageUrl, thumbUrl },
    );
    if (type === "release") {
      await tx.run(
        `MATCH (r:Release {discogsId: $id})
         SET r.imageUrl = $imageUrl, r.thumbUrl = $thumbUrl, r.imageChecked = true`,
        { id, imageUrl, thumbUrl },
      );
    }
  });
}

async function storeMiss(type: EntityType, id: number): Promise<void> {
  const label = neoLabel(type);
  await write(async (tx) => {
    await tx.run(
      `MATCH (n:${label} {discogsId: $id})
       SET n.imageUrl = null, n.thumbUrl = null, n.imageChecked = true`,
      { id },
    );
    if (type === "release") {
      await tx.run(
        `MATCH (r:Release {discogsId: $id})
         SET r.imageUrl = null, r.thumbUrl = null, r.imageChecked = true`,
        { id },
      );
    }
  });
}

async function storeReleaseThumbs(hits: { id: number; thumbUrl: string }[], misses: number[]): Promise<void> {
  if (hits.length === 0 && misses.length === 0) return;
  await write(async (tx) => {
    if (hits.length > 0) {
      await tx.run(
        `UNWIND $rows AS row
         MATCH (e:Edition {discogsId: row.id})
         SET e.thumbUrl = row.thumbUrl, e.imageChecked = true`,
        { rows: hits },
      );
      await tx.run(
        `UNWIND $rows AS row
         MATCH (r:Release {discogsId: row.id})
         SET r.thumbUrl = row.thumbUrl, r.imageChecked = true`,
        { rows: hits },
      );
    }
    if (misses.length > 0) {
      await tx.run(
        `UNWIND $ids AS id
         MATCH (e:Edition {discogsId: id})
         SET e.imageUrl = null, e.thumbUrl = null, e.imageChecked = true`,
        { ids: misses },
      );
      await tx.run(
        `UNWIND $ids AS id
         MATCH (r:Release {discogsId: id})
         SET r.imageUrl = null, r.thumbUrl = null, r.imageChecked = true`,
        { ids: misses },
      );
    }
  });
}

async function clearImages(nodes: ImageRequestNode[]): Promise<void> {
  const ids: Record<EntityType, number[]> = { artist: [], label: [], release: [] };
  for (const node of nodes) {
    ids[node.type].push(node.id);
    cooldown.delete(nodeKey(node));
  }
  await write(async (tx) => {
    if (ids.artist.length > 0) await clearLabel(tx, "Artist", ids.artist);
    if (ids.label.length > 0) await clearLabel(tx, "Label", ids.label);
    if (ids.release.length > 0) {
      await clearLabel(tx, "Edition", ids.release);
      await clearLabel(tx, "Release", ids.release);
    }
  });
}

async function clearLabel(tx: ManagedTransaction, label: string, ids: number[]): Promise<void> {
  await tx.run(
    `UNWIND $ids AS id
     MATCH (n:${label} {discogsId: id})
     SET n.imageUrl = null, n.thumbUrl = null, n.imageChecked = false`,
    { ids },
  );
}

function neoLabel(type: EntityType): "Artist" | "Label" | "Edition" {
  if (type === "artist") return "Artist";
  if (type === "label") return "Label";
  return "Edition";
}

function dedupe(nodes: ImageRequestNode[]): ImageRequestNode[] {
  const map = new Map<string, ImageRequestNode>();
  for (const node of nodes) {
    if (!Number.isFinite(node.id)) continue;
    const key = nodeKey(node);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, node);
      continue;
    }
    map.set(key, {
      type: node.type,
      id: node.id,
      failed: Boolean(prev.failed || node.failed),
      anchor: Boolean(prev.anchor) && Boolean(node.anchor) && !(prev.failed || node.failed),
    });
  }
  return [...map.values()];
}

function nodeKey(node: { type: EntityType; id: number }): string {
  return `${node.type}:${node.id}`;
}

function resultOf(node: ImageRequestNode, status: ImageNodeStatus, imageUrl: string | null, thumbUrl: string | null): ImageNodeResult {
  return { type: node.type, id: node.id, imageUrl, thumbUrl, status };
}

function httpsUrl(value: unknown): string | null {
  const text = asString(value)?.trim();
  if (!text || !text.startsWith("https://")) return null;
  return text;
}

function numbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids: number[] = [];
  for (const item of value) {
    const id = asNumber(item);
    if (id != null) ids.push(id);
  }
  return ids;
}
