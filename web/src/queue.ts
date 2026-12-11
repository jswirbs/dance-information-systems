import { artistPlayTracks, firstTitledTrackIndex } from "../../shared/playback";
import type { Credit, EntityType, PlaybackPayload, PlaybackRelease, Track, VideoLink } from "../../shared/types";
import { titlesMatch } from "../../shared/youtube";
import type { Playable, PlayingArtist } from "./player";

/** Queue source for one pressing. A different edition does not share the playing session. */
export function releaseSource(editionId: number): string {
  return `edition:${editionId}`;
}

/**
 * What this entity plays from a release.
 * An appearance keeps the full tracklist's keys, so the release row for that track still matches.
 */
export function entityQueue(
  type: EntityType,
  entityId: number,
  payload: Extract<PlaybackPayload, { release: PlaybackRelease }>,
  albumId = payload.release.id,
): { items: Playable[]; start: number } {
  const release = payload.release;
  const all = playablesFromRelease(release, albumId);
  if (type === "artist" && payload.lead === false) {
    const owned = new Set(artistPlayTracks(release, entityId));
    const items = all.filter((_, index) => {
      const track = release.tracklist[index];
      return track != null && owned.has(track);
    });
    return { items, start: items.length > 0 ? 0 : -1 };
  }
  return { items: all, start: firstTitledTrackIndex(release.tracklist) };
}

/** Same audible tracks in the same order. Blank heading rows are not part of the program. */
export function sameQueue(
  playing: readonly { key: string; videoSrc: string | null; searchQuery: string }[],
  items: readonly { key: string; videoSrc: string | null; searchQuery: string }[],
): boolean {
  const left = playing.filter(canPlay);
  const right = items.filter(canPlay);
  return left.length === right.length && left.every((item, index) => item.key === right[index]?.key);
}

function canPlay(item: { videoSrc: string | null; searchQuery: string }): boolean {
  return Boolean(item.videoSrc || item.searchQuery);
}

export function playablesFromRelease(release: PlaybackRelease, albumId = release.id): Playable[] {
  return release.tracklist.map((track, index) => ({
    key: `${release.id}:${index}:${track.title}`,
    title: track.title,
    artists: trackArtists(release, track),
    releaseId: albumId,
    releaseName: release.name,
    meta: [track.position, track.duration].filter(Boolean).join(" · ") || null,
    videoSrc: matchingVideoSrc(release.videos, track),
    searchQuery: track.title.trim() ? searchQuery(release, track) : "",
  }));
}

function trackArtists(release: PlaybackRelease, track: Track): PlayingArtist[] {
  if (track.artists.length > 0) {
    return track.artists.map((artist) => ({ id: artist.id, name: artist.anv || artist.name })).filter((artist) => artist.name);
  }
  return release.credits
    .filter((credit) => credit.scope === "release" && credit.role === "Main")
    .map((credit) => ({ id: credit.id, name: credit.anv || credit.name }))
    .filter((artist) => artist.name);
}

function matchingVideoSrc(videos: VideoLink[], track: Track): string | null {
  for (const video of videos) {
    if (titlesMatch(track.title, video.title)) return video.src;
  }
  return null;
}

function searchQuery(release: PlaybackRelease, track: Track): string {
  const artists = track.artists.map((artist) => artist.anv || artist.name).filter(Boolean);
  const mains = mainCredits(release.credits);
  const who = artists.length > 0 ? artists.join(" ") : mains.join(" ");
  return [who || release.name, track.title].filter(Boolean).join(" ");
}

function mainCredits(credits: Credit[]): string[] {
  return credits
    .filter((credit) => credit.scope === "release" && credit.role === "Main")
    .map((credit) => credit.anv || credit.name)
    .filter(Boolean);
}
