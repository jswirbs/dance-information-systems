import assert from "node:assert/strict";
import { test } from "node:test";
import { artistPlayTracks, firstTitledTrackIndex, playbackProblemMessage } from "./playback.js";

test("the first titled track skips blank heading rows", () => {
  assert.equal(firstTitledTrackIndex([{ title: "" }, { title: "  " }, { title: "Open Eye Signal" }]), 2);
  assert.equal(firstTitledTrackIndex([{ title: "Go" }]), 0);
  assert.equal(firstTitledTrackIndex([]), -1);
});

test("an appearance queues only the tracks that credit the artist", () => {
  const release = {
    tracklist: [
      { position: "1", title: "Someone Else", duration: "", artists: [{ id: 2, name: "Other", anv: "" }] },
      { position: "2", title: "Open Eye Signal", duration: "", artists: [{ id: 1, name: "Aurora", anv: "" }] },
      { position: "3", title: "", duration: "", artists: [] },
    ],
    credits: [{ id: 1, name: "Aurora", anv: "", role: "Remix", scope: "track" as const, track: "Night" }],
  };
  release.tracklist.push({ position: "4", title: "Night", duration: "", artists: [] });
  const tracks = artistPlayTracks(release, 1);
  assert.deepEqual(tracks.map((track) => track.title), ["Open Eye Signal", "Night"]);
});

test("playback problems say why nothing can play", () => {
  assert.equal(playbackProblemMessage("artist", "no_release"), "This artist has no releases");
  assert.equal(playbackProblemMessage("label", "no_release"), "This label has no releases");
  assert.equal(playbackProblemMessage("release", "no_tracks"), "This release has no tracks");
  assert.equal(playbackProblemMessage("label", "no_tracks"), "The latest release has no tracks");
  assert.equal(playbackProblemMessage("release", "no_video"), "No video found");
  assert.equal(playbackProblemMessage("artist", "unavailable"), "Couldn't load playback");
});
