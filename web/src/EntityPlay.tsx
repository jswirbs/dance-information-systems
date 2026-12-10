import { useEffect, useMemo, useState } from "react";
import { artistPlayTracks, firstTitledTrackIndex, playbackProblemMessage, type PlaybackProblem } from "../../shared/playback";
import type { EntityDetail, EntityType, PlaybackPayload, PlaybackRelease } from "../../shared/types";
import { api } from "./api";
import { PlayToggle } from "./PlayToggle";
import { warmupYouTube } from "./PathPlayer";
import { playablesFromRelease, releaseSource } from "./queue";
import { usePlayer } from "./player";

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

/** An appearance or remix queues that artist's tracks. A release they lead plays through. */
function queueFor(
  type: EntityType,
  artistId: number,
  payload: Extract<PlaybackPayload, { release: PlaybackRelease }>,
): { release: PlaybackRelease; start: number } {
  if (type === "artist" && payload.lead === false) {
    const tracks = artistPlayTracks(payload.release, artistId);
    return { release: { ...payload.release, tracklist: tracks }, start: tracks.length > 0 ? 0 : -1 };
  }
  return { release: payload.release, start: firstTitledTrackIndex(payload.release.tracklist) };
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
  const queued = useMemo(() => (payload && "release" in payload ? queueFor(type, id, payload) : null), [payload, type, id]);
  const release = queued?.release ?? null;
  const items = useMemo(
    () => (release ? playablesFromRelease(release, albumId ?? release.id) : []),
    [release, albumId],
  );
  const start = queued ? queued.start : -1;
  const source = type === "release" ? releaseSource(id) : release ? releaseSource(release.id) : null;
  const anchor = `${type}:${type === "release" ? (albumId ?? id) : id}`;
  const { setQueue } = player;

  useEffect(() => {
    if (!source || start < 0) return;
    setQueue(source, items, anchor);
  }, [source, items, start, setQueue, anchor]);

  useEffect(() => {
    if (start >= 0) warmupYouTube();
  }, [start]);

  const session = source != null && player.session?.source === source ? player.session : null;
  const resolving = source != null && player.activity.resolving?.source === source ? player.activity.resolving.index : null;
  const failed = source != null ? (player.activity.failed[source] ?? []) : [];

  let problem: PlaybackProblem | null = null;
  if (missing) problem = "unavailable";
  else if (payload && "error" in payload) problem = "no_release";
  else if (release && start < 0) problem = "no_tracks";
  else if (session == null && start >= 0 && failed.includes(start)) problem = "no_video";

  const error = problem ? playbackProblemMessage(type, problem) : null;
  const retry = problem === "no_video" || problem === "unavailable";
  const showPause = session != null && !session.paused;
  const busy = starting || (session == null && resolving === start) || (session != null && resolving === session.index);

  async function toggle() {
    if (problem === "no_release" || problem === "no_tracks") return;
    const playing = player.session?.source === source ? player.session : null;
    if (playing && source) {
      const index = items.findIndex((item) => item.key === playing.trackKey);
      await player.playAt(source, index >= 0 ? index : playing.index);
      return;
    }
    setStarting(true);
    try {
      const next = payload ?? (await loadPlayback(type, id).catch(() => null));
      if (!next) {
        setMissing(true);
        return;
      }
      if ("error" in next) {
        setRemote(next);
        return;
      }
      const chosen = queueFor(type, id, next);
      if (chosen.start < 0) {
        setRemote(next);
        return;
      }
      const queue = playablesFromRelease(chosen.release, albumId ?? chosen.release.id);
      const index = chosen.start;
      const queueSource = releaseSource(chosen.release.id);
      setQueue(queueSource, queue, anchor);
      await player.playAt(queueSource, index);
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
