import type { Credit, EntityType, Track } from "./types.js";
import { titlesMatch } from "./youtube.js";

export type PlaybackProblem = "no_release" | "no_tracks" | "no_video" | "unavailable";

/** First track with a title. Heading rows and blank entries are skipped. */
export function firstTitledTrackIndex(tracks: readonly { title: string }[]): number {
  return tracks.findIndex((track) => track.title.trim().length > 0);
}

/** The artist is named on this track, or credited on it by a matching track credit. */
export function trackCreditsArtist(track: Track, credits: readonly Credit[], artistId: number): boolean {
  if (track.artists.some((artist) => artist.id === artistId)) return true;
  return credits.some(
    (credit) =>
      credit.scope === "track" &&
      credit.id === artistId &&
      credit.track != null &&
      titlesMatch(track.title, credit.track),
  );
}

/** Tracks an appearing or remixing artist owns on someone else's release. */
export function artistPlayTracks(release: { tracklist: readonly Track[]; credits: readonly Credit[] }, artistId: number): Track[] {
  return release.tracklist.filter((track) => track.title.trim().length > 0 && trackCreditsArtist(track, release.credits, artistId));
}

export function playbackProblemMessage(type: EntityType, problem: PlaybackProblem): string {
  if (problem === "no_video") return "No video found";
  if (problem === "unavailable") return "Couldn't load playback";
  if (problem === "no_tracks") {
    return type === "release" ? "This release has no tracks" : "The latest release has no tracks";
  }
  if (type === "label") return "This label has no releases";
  if (type === "artist") return "This artist has no releases";
  return "Nothing to play";
}
