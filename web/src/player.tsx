import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { EntityType } from "../../shared/types";
import { YouTubePlayer } from "./PathPlayer";
import { useOverflowTitle } from "./tooltip";
import { parseOptionalBool, serializeOptionalBool, usePref } from "./prefs";
import { sameQueue } from "./queue";
import { resolveYouTubeId } from "./youtubeResolve";

export type PlayerSession = {
  source: string;
  index: number;
  /** Key of the track inside `queue`. Row highlight matches this, not the live list index. */
  trackKey: string;
  /** Copy of the queue taken when playback started. Next and previous keep using it. */
  queue: Playable[];
  videoId: string;
  paused: boolean;
  title: string;
  artists: PlayingArtist[];
  meta: string | null;
  releaseId: number | null;
  releaseName: string | null;
  canPrev: boolean;
  canNext: boolean;
  /** Graph node id of the entity whose play button started this queue, such as `label:12`. Null for the path playlist. */
  anchor: string | null;
};

export type PlayerStart = Omit<PlayerSession, "paused" | "meta" | "releaseId" | "releaseName" | "trackKey" | "queue" | "anchor"> & {
  trackKey: string;
  queue: Playable[];
  paused?: boolean;
  meta?: string | null;
  releaseId?: number | null;
  releaseName?: string | null;
  anchor?: string | null;
};

export type PlayingArtist = { id: number | null; name: string };

/** One row in a playback queue. Held on the provider so next and previous survive the list unmounting. */
export type Playable = {
  key: string;
  title: string;
  artists: PlayingArtist[];
  releaseId: number | null;
  releaseName: string | null;
  meta: string | null;
  videoSrc: string | null;
  searchQuery: string;
  /** Hop this row plays, so the path graph can pulse that edge. */
  hopIndex?: number;
};

type QueueActivity = {
  resolving: { source: string; key: string } | null;
  failed: Record<string, string[]>;
};

type PlayerApi = {
  session: PlayerSession | null;
  videoOpen: boolean;
  setVideoOpen: (open: boolean) => void;
  play: (next: PlayerStart) => void;
  setPaused: (paused: boolean) => void;
  stop: (source?: string) => void;
  setQueue: (source: string, items: Playable[], anchor?: string | null) => void;
  /** `queue` is the list this click means. Without it, the last list registered for `source` is used. */
  playAt: (source: string, index: number, queue?: Playable[], anchor?: string | null) => Promise<boolean>;
  activity: QueueActivity;
};

const PlayerContext = createContext<PlayerApi | null>(null);

export function PlayerProvider({
  children,
  onOpen,
}: {
  children: ReactNode;
  onOpen: (type: EntityType, id: number) => void;
}) {
  const [session, setSession] = useState<PlayerSession | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [storedVideo, setStoredVideo] = usePref<boolean | null>("dis-player-video", null, parseOptionalBool, serializeOptionalBool);
  const [videoOpen, setVideoOpenState] = useState(() => storedVideo ?? defaultVideoOpen());
  useEffect(() => {
    if (storedVideo != null) setVideoOpenState(storedVideo);
  }, [storedVideo]);
  const setVideoOpen = useCallback(
    (open: boolean) => {
      setStoredVideo(open);
      setVideoOpenState(open);
    },
    [setStoredVideo],
  );
  const [activity, setActivity] = useState<QueueActivity>({ resolving: null, failed: {} });
  const queues = useRef(new Map<string, Playable[]>());
  const anchors = useRef(new Map<string, string | null>());
  const videoCache = useRef(new Map<string, string>());
  const loadToken = useRef(0);
  const resolvingRef = useRef<{ source: string; key: string } | null>(null);

  const play = useCallback((next: PlayerStart) => {
    setSession({
      source: next.source,
      index: next.index,
      trackKey: next.trackKey,
      queue: next.queue,
      videoId: next.videoId,
      paused: next.paused ?? false,
      title: next.title,
      artists: next.artists,
      meta: next.meta ?? null,
      releaseId: next.releaseId ?? null,
      releaseName: next.releaseName ?? null,
      canPrev: next.canPrev,
      canNext: next.canNext,
      anchor: next.anchor ?? null,
    });
  }, []);

  const setPaused = useCallback((paused: boolean) => {
    setSession((current) => (current ? { ...current, paused } : current));
  }, []);

  const stop = useCallback((source?: string) => {
    setSession((current) => {
      if (!current || source == null || current.source === source) return null;
      return current;
    });
  }, []);

  const setQueue = useCallback((source: string, items: Playable[], anchor?: string | null) => {
    queues.current.set(source, items);
    if (anchor === undefined) return;
    const live = sessionRef.current;
    // Hovering another play button registers its queue immediately. That must not
    // retarget the entity that already started the session on this source.
    const owner = live?.source === source ? live.anchor : null;
    anchors.current.set(source, owner ?? anchor);
  }, []);

  const playAt = useCallback(
    async (source: string, index: number, queue?: Playable[], anchor?: string | null): Promise<boolean> => {
      const current = sessionRef.current;
      const items = queue ?? queues.current.get(source) ?? [];
      const track = items[index];
      if (track && resolvingRef.current?.source === source && resolvingRef.current.key === track.key) return false;
      // Pause when this click is the program already playing. A different program that happens
      // to be on the same track takes over the queue instead, so next follows the new list.
      if (current?.source === source && track && current.trackKey === track.key && sameQueue(current.queue, items)) {
        setPaused(!current.paused);
        return true;
      }
      if (current?.source === source && track && current.trackKey === track.key) {
        if (anchor !== undefined) anchors.current.set(source, anchor);
        const next = items.slice();
        setSession({
          ...current,
          paused: false,
          index,
          queue: next,
          releaseId: track.releaseId,
          releaseName: track.releaseName,
          meta: track.meta,
          canPrev: index > 0,
          canNext: index < next.length - 1,
          anchor: anchor !== undefined ? anchor : current.anchor,
        });
        return true;
      }
      return loadFrom(source, items, index, anchor);
    },
    [setPaused],
  );

  async function loadFrom(source: string, items: Playable[], index: number, anchor?: string | null): Promise<boolean> {
    const track = items[index];
    if (!track || (!track.videoSrc && !track.searchQuery)) return false;
    const owner = anchor !== undefined ? anchor : (anchors.current.get(source) ?? null);
    const token = ++loadToken.current;
    resolvingRef.current = { source, key: track.key };
    setActivity((current) => ({ ...current, resolving: { source, key: track.key } }));
    const videoId = await resolveCached(track);
    if (token !== loadToken.current) return false;
    resolvingRef.current = null;
    if (!videoId) {
      setActivity((current) => {
        const failed = current.failed[source] ?? [];
        return {
          resolving: null,
          failed: { ...current.failed, [source]: failed.includes(track.key) ? failed : [...failed, track.key] },
        };
      });
      return false;
    }
    setActivity((current) => {
      const failed = current.failed[source] ?? [];
      return {
        resolving: null,
        failed: failed.includes(track.key)
          ? { ...current.failed, [source]: failed.filter((key) => key !== track.key) }
          : current.failed,
      };
    });
    if (anchor !== undefined) anchors.current.set(source, anchor);
    const queue = items.slice();
    play({
      source,
      index,
      trackKey: track.key,
      queue,
      videoId,
      title: track.title,
      artists: track.artists,
      releaseId: track.releaseId,
      releaseName: track.releaseName,
      meta: track.meta,
      canPrev: index > 0,
      canNext: index < queue.length - 1,
      anchor: owner,
    });
    return true;
  }

  async function resolveCached(track: Playable): Promise<string | null> {
    const cached = videoCache.current.get(track.key);
    if (cached) return cached;
    const videoId = await resolveYouTubeId(track.videoSrc, track.searchQuery);
    if (videoId) videoCache.current.set(track.key, videoId);
    return videoId;
  }

  async function skip(step: 1 | -1, closeIfNone: boolean) {
    const current = sessionRef.current;
    if (!current) return;
    const items = current.queue;
    for (let index = current.index + step; index >= 0 && index < items.length; index += step) {
      if (await loadFrom(current.source, items, index)) return;
    }
    if (closeIfNone) stop();
  }

  const value = useMemo(
    () => ({ session, videoOpen, setVideoOpen, play, setPaused, stop, setQueue, playAt, activity }),
    [session, videoOpen, play, setPaused, stop, setQueue, playAt, activity],
  );

  useEffect(() => {
    document.body.classList.toggle("has-player", session != null);
    document.body.classList.toggle("player-video-open", session != null && videoOpen);
    return () => {
      document.body.classList.remove("has-player", "player-video-open");
    };
  }, [session, videoOpen]);

  return (
    <PlayerContext.Provider value={value}>
      {children}
      {session && (
        <NowPlaying
          session={session}
          videoOpen={videoOpen}
          onVideoOpen={setVideoOpen}
          onOpen={onOpen}
          onClose={() => stop()}
          onPaused={() => setPaused(true)}
          onPlaying={() => setPaused(false)}
          onPrev={() => void skip(-1, false)}
          onNext={() => void skip(1, false)}
          onEnded={() => void skip(1, true)}
        />
      )}
    </PlayerContext.Provider>
  );
}

/** Queue key for the pathfinder playlist. */
export const PATH_SOURCE = "path";

export function usePlayer(): PlayerApi {
  const value = useContext(PlayerContext);
  if (!value) throw new Error("usePlayer requires PlayerProvider");
  return value;
}

export function usePlayback(source: string, items: Playable[], anchor?: string | null) {
  const player = usePlayer();
  const { setQueue, setPaused } = player;
  useEffect(() => {
    setQueue(source, items, anchor);
  }, [source, items, setQueue, anchor]);
  const session = player.session?.source === source ? player.session : null;
  return {
    session,
    resolving: player.activity.resolving?.source === source ? player.activity.resolving.key : null,
    failed: player.activity.failed[source] ?? [],
    playAt: (index: number) => player.playAt(source, index, items, anchor),
    setPaused,
  };
}

const GENERIC_ARTIST = /^(various(\s+artists)?|unknown artist)$/i;

export type PlayingHeading = {
  artists: { id: number | null; label: string }[];
  separator: string;
  title: string;
};

/** Artist links, then the track title. A title that already starts with the artist keeps that prefix instead of repeating the name. */
export function playingHeading(trackTitle: string, artists: PlayingArtist[]): PlayingHeading {
  const title = trackTitle.trim();
  const named = artists
    .map((artist) => ({ id: artist.id, name: artist.name.trim() }))
    .filter((artist) => artist.name.length > 0 && !GENERIC_ARTIST.test(artist.name));
  if (named.length === 0) return { artists: [], separator: "", title };

  const joined = named.map((artist) => artist.name).join(", ");
  const group = named.length > 1 ? splitArtistPrefix(title, joined) : null;
  if (group) {
    return {
      artists: named.map((artist) => ({ id: artist.id, label: artist.name })),
      separator: group.separator,
      title: group.rest,
    };
  }
  for (const artist of named) {
    const names = [artist.name, ...artist.name.split(/[,&/]/)];
    for (const name of names) {
      const embedded = splitArtistPrefix(title, name);
      if (!embedded) continue;
      return { artists: [{ id: artist.id, label: embedded.matched }], separator: embedded.separator, title: embedded.rest };
    }
  }
  if (!title) return { artists: named.map((artist) => ({ id: artist.id, label: artist.name })), separator: "", title: "" };
  return { artists: named.map((artist) => ({ id: artist.id, label: artist.name })), separator: " – ", title };
}

function splitArtistPrefix(title: string, name: string): { matched: string; separator: string; rest: string } | null {
  const trimmed = name.trim();
  if (trimmed.length <= 1) return null;
  const pattern = new RegExp(`^(${escapeRegExp(trimmed).replace(/\s+/g, "\\s+")})(\\s+[-–]\\s*|\\s*:\\s*)`, "i");
  const match = pattern.exec(title);
  if (!match) return null;
  return { matched: match[1] ?? "", separator: match[2] ?? "", rest: title.slice(match[0].length) };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function playingLine(heading: PlayingHeading): string {
  return `${heading.artists.map((artist) => artist.label).join(", ")}${heading.separator}${heading.title}`;
}

function nowPlayingDetail(releaseName: string | null, meta: string | null): string {
  if (releaseName && meta) return `${releaseName} · ${meta}`;
  return releaseName || meta || "";
}

function PlayingTitle({
  title,
  artists,
  onOpen,
}: {
  title: string;
  artists: PlayingArtist[];
  onOpen: (type: EntityType, id: number) => void;
}) {
  const heading = playingHeading(title, artists);
  return (
    <>
      {heading.artists.map((artist, index) => (
        <Fragment key={`${artist.id ?? "name"}-${index}`}>
          {index > 0 ? ", " : null}
          {artist.id != null && artist.id > 0 ? (
            <button type="button" className="text-button" onClick={() => onOpen("artist", artist.id!)}>
              {artist.label}
            </button>
          ) : (
            artist.label
          )}
        </Fragment>
      ))}
      {heading.separator}
      {heading.title}
    </>
  );
}

function NowPlaying({
  session,
  videoOpen,
  onVideoOpen,
  onOpen,
  onClose,
  onPaused,
  onPlaying,
  onPrev,
  onNext,
  onEnded,
}: {
  session: PlayerSession;
  videoOpen: boolean;
  onVideoOpen: (open: boolean) => void;
  onOpen: (type: EntityType, id: number) => void;
  onClose: () => void;
  onPaused: () => void;
  onPlaying: () => void;
  onPrev: () => void;
  onNext: () => void;
  onEnded: () => void;
}) {
  const titleText = playingLine(playingHeading(session.title, session.artists));
  const detailText = nowPlayingDetail(session.releaseName, session.meta);
  const titleTip = useOverflowTitle<HTMLElement>(titleText);
  const detailTip = useOverflowTitle<HTMLElement>(detailText);
  return (
    <div className={`now-playing${videoOpen ? " video-open" : ""}`}>
      <div className="now-playing-head">
        <span className="now-playing-copy">
          <strong ref={titleTip.ref} title={titleTip.title}>
            <PlayingTitle title={session.title} artists={session.artists} onOpen={onOpen} />
          </strong>
          {detailText && (
            <small ref={detailTip.ref} title={detailTip.title}>
              {session.releaseName && session.releaseId != null ? (
                <button type="button" className="text-button" onClick={() => onOpen("release", session.releaseId!)}>
                  {session.releaseName}
                </button>
              ) : (
                session.releaseName
              )}
              {session.releaseName && session.meta ? " · " : null}
              {session.meta}
            </small>
          )}
        </span>
        <button
          type="button"
          className="now-playing-tool"
          aria-label={videoOpen ? "Hide video" : "Show video"}
          aria-expanded={videoOpen}
          onClick={() => onVideoOpen(!videoOpen)}
        >
          {videoOpen ? <CollapseVideoIcon /> : <ExpandVideoIcon />}
        </button>
        <button type="button" className="now-playing-tool" aria-label="Stop playback" onClick={onClose}>
          ×
        </button>
      </div>
      <YouTubePlayer
        videoId={session.videoId}
        paused={session.paused}
        canPrev={session.canPrev}
        canNext={session.canNext}
        frameHidden={!videoOpen}
        onEnded={onEnded}
        onPrev={onPrev}
        onNext={onNext}
        onPaused={onPaused}
        onPlaying={onPlaying}
      />
    </div>
  );
}

function ExpandVideoIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8 4H4v4M16 4h4v4M4 16v4h4M20 16v4h-4" />
    </svg>
  );
}

function defaultVideoOpen(): boolean {
  return typeof window === "undefined" ? true : window.matchMedia("(min-width: 901px)").matches;
}

function CollapseVideoIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8 4v4H4M16 4v4h4M4 16h4v4M20 16h-4v4" />
    </svg>
  );
}
