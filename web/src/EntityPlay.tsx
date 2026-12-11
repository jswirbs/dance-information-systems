import { useEffect, useMemo, useState } from "react";
import { playbackProblemMessage, type PlaybackProblem } from "../../shared/playback";
import type { EntityDetail, EntityType, PlaybackPayload, PlaybackRelease } from "../../shared/types";
import { api } from "./api";
import { PlayToggle } from "./PlayToggle";
import { warmupYouTube } from "./PathPlayer";
import { entityQueue, releaseSource, sameQueue } from "./queue";
import { usePlayer, type Playable } from "./player";

const EMPTY_QUEUE: Playable[] = [];
const cache = new Map<string, Promise<PlaybackPayload>>();

function loadPlayback(type: EntityType, id: number): Promise<PlaybackPayload> {
  const key = `${type}:${id}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = api.playback(type, id).catch((error: unknown) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

function rememberPlayback(type: EntityType, id: number, payload: PlaybackPayload) {
  cache.set(`${type}:${id}`, Promise.resolve(payload));
}

function releaseFromDetail(record: EntityDetail): PlaybackRelease {
  return {
    id: record.editionId ?? record.id,
    name: record.name,
    tracklist: record.tracklist,
    credits: record.credits,
    videos: record.videos,
  };
}

export function EntityPlayButton({
  type,
  id,
  name = "",
  record = null,
  className,
  titled = false,
}: {
  type: EntityType;
  id: number;
  name?: string;
  record?: EntityDetail | null;
  className?: string;
  titled?: boolean;
}) {
  const local = useMemo(() => {
    if (type !== "release" || record?.type !== "release" || (record.id !== id && record.editionId !== id)) return null;
    return { release: releaseFromDetail(record) };
  }, [type, id, record]);
  const [remote, setRemote] = useState<PlaybackPayload | null>(null);
  const [missing, setMissing] = useState(false);
  const [starting, setStarting] = useState(false);
  const player = usePlayer();

  useEffect(() => {
    if (local) {
      rememberPlayback(type, id, local);
      return;
    }
    let cancelled = false;
    setRemote(null);
    setMissing(false);
    loadPlayback(type, id).then(
      (payload) => {
        if (!cancelled) setRemote(payload);
      },
      () => {
        if (!cancelled) setMissing(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [type, id, local]);

  const payload = local ?? remote;
  const albumId = type === "release" && record?.type === "release" ? record.id : null;
  const queued = useMemo(() => {
    if (!payload || !("release" in payload)) return null;
    return entityQueue(type, id, payload, albumId ?? payload.release.id);
  }, [payload, type, id, albumId]);
  const items = queued?.items ?? EMPTY_QUEUE;
  const start = queued ? queued.start : -1;
  const releaseId = payload && "release" in payload ? payload.release.id : null;
  const source = type === "release" ? releaseSource(id) : releaseId != null ? releaseSource(releaseId) : null;
  const anchor = `${type}:${type === "release" ? (albumId ?? id) : id}`;
  const { setQueue, setPaused } = player;

  useEffect(() => {
    if (!source || start < 0) return;
    setQueue(source, items, anchor);
  }, [source, items, start, setQueue, anchor]);

  useEffect(() => {
    if (start >= 0) warmupYouTube();
  }, [start]);

  const session = source != null && player.session?.source === source ? player.session : null;
  const resolving = source != null && player.activity.resolving?.source === source ? player.activity.resolving.key : null;
  const failed = source != null ? (player.activity.failed[source] ?? []) : [];
  const startKey = start >= 0 ? (items[start]?.key ?? null) : null;
  // The edition is shared by the release and anyone on it. This button is playing only when its own queue is.
  const owns = session != null && sameQueue(session.queue, items);

  let problem: PlaybackProblem | null = null;
  if (missing) problem = "unavailable";
  else if (payload && "error" in payload) problem = "no_release";
  else if (queued && start < 0) problem = "no_tracks";
  else if (session == null && startKey != null && failed.includes(startKey)) problem = "no_video";

  const error = problem ? playbackProblemMessage(type, problem) : null;
  const retry = problem === "no_video" || problem === "unavailable";
  const showPause = Boolean(owns && session && !session.paused);
  const busy = starting || (session == null && startKey != null && resolving === startKey) || (owns && resolving === session?.trackKey);

  async function toggle() {
    if (problem === "no_release" || problem === "no_tracks") return;
    if (owns && session) {
      setPaused(!session.paused);
      return;
    }
    setStarting(true);
    try {
      let nextItems = start >= 0 ? items : null;
      let nextStart = start;
      let nextSource = source;
      if (!nextItems || !nextSource) {
        const next = payload ?? (await loadPlayback(type, id).catch(() => null));
        if (!next) {
          setMissing(true);
          return;
        }
        if ("error" in next) {
          setRemote(next);
          return;
        }
        const chosen = entityQueue(type, id, next, albumId ?? next.release.id);
        if (chosen.start < 0) {
          setRemote(next);
          return;
        }
        nextItems = chosen.items;
        nextStart = chosen.start;
        nextSource = releaseSource(type === "release" ? id : next.release.id);
      }
      await player.playAt(nextSource, nextStart, nextItems, anchor);
    } finally {
      setStarting(false);
    }
  }

  return (
    <PlayToggle
      className={className}
      name={name}
      paused={!showPause}
      busy={busy}
      error={error}
      retry={retry}
      titled={titled}
      onToggle={() => void toggle()}
    />
  );
}
