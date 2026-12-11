import { Fragment, useEffect, useMemo } from "react";
import { playbackProblemMessage } from "../../shared/playback";
import type { EntityDetail, EntityType } from "../../shared/types";
import { PlayToggle } from "./PlayToggle";
import { warmupYouTube } from "./PathPlayer";
import { playablesFromRelease, releaseSource } from "./queue";
import { usePlayback } from "./player";

export function ReleaseTracks({
  record,
  onOpen,
}: {
  record: EntityDetail;
  onOpen: (type: EntityType, id: number) => void;
}) {
  const editionId = record.editionId ?? record.id;
  const source = releaseSource(editionId);
  const items = useMemo(
    () =>
      playablesFromRelease(
        {
          id: editionId,
          name: record.name,
          tracklist: record.tracklist,
          credits: record.credits,
          videos: record.videos,
        },
        record.id,
      ),
    [editionId, record],
  );
  const { session, resolving, failed, playAt, setPaused } = usePlayback(source, items, `release:${record.id}`);
  useEffect(() => {
    if (record.tracklist.length > 0) warmupYouTube();
  }, [record.tracklist.length]);

  return (
    <ol className="tracks">
      {record.tracklist.map((track, index) => {
        const playable = Boolean(track.title.trim());
        const active = session != null && items[index]?.key === session.trackKey;
        const showPause = active && !session?.paused;
        return (
          <li key={`${track.position}-${track.title}-${index}`}>
            {playable ? (
              <PlayToggle
                paused={!showPause}
                busy={resolving === items[index]?.key}
                error={items[index] != null && failed.includes(items[index].key) && !active ? playbackProblemMessage("release", "no_video") : null}
                onToggle={() => {
                  if (session != null && items[index]?.key === session.trackKey) {
                    setPaused(!session.paused);
                    return;
                  }
                  void playAt(index);
                }}
              />
            ) : (
              <span className="play-toggle-spacer" />
            )}
            <span className="track-pos">{track.position}</span>
            <span className="track-main">
              {track.artists.map((artist, artistIndex) => (
                <Fragment key={`${artist.id}-${artistIndex}`}>
                  {artistIndex > 0 ? " " : null}
                  <span className="name-with-comma">
                    {artist.id > 0 ? (
                      <button type="button" className="text-button" onClick={() => onOpen("artist", artist.id)}>
                        {artist.anv || artist.name}
                      </button>
                    ) : (
                      artist.anv || artist.name
                    )}
                    {artistIndex < track.artists.length - 1 ? "," : null}
                  </span>
                </Fragment>
              ))}
              {track.artists.length > 0 ? " – " : ""}
              {track.title}
            </span>
            {track.duration ? <span className="track-time">{track.duration}</span> : null}
          </li>
        );
      })}
    </ol>
  );
}
