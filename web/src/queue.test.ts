import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlaybackRelease } from "../../shared/types";
import { entityQueue, playablesFromRelease, sameQueue } from "./queue";

function release(): PlaybackRelease {
  return {
    id: 50,
    name: "DJ-Kicks",
    tracklist: [
      { position: "1", title: "Palace", duration: "4:10", artists: [{ id: 2, name: "JJ Whitefield", anv: "" }] },
      { position: "2", title: "", duration: "", artists: [] },
      { position: "12", title: "Covent Garden", duration: "3:32", artists: [{ id: 9, name: "The Maghreban", anv: "" }] },
    ],
    credits: [],
    videos: [],
  };
}

test("an appearance keeps the track's place in the full tracklist", () => {
  const album = release();
  const queued = entityQueue("artist", 9, { release: album, lead: false });
  assert.deepEqual(
    queued.items.map((item) => item.key),
    ["50:2:Covent Garden"],
  );
  assert.equal(queued.start, 0);
  const full = playablesFromRelease(album);
  assert.equal(full[2]?.key, queued.items[0]?.key);
  assert.equal(sameQueue(queued.items, full), false);
});

test("a lead plays the whole release, headings and all", () => {
  const album = release();
  const queued = entityQueue("artist", 2, { release: album, lead: true });
  assert.deepEqual(
    queued.items.map((item) => item.title),
    ["Palace", "", "Covent Garden"],
  );
  assert.equal(queued.start, 0);
  assert.equal(sameQueue(queued.items, playablesFromRelease(album)), true);
});

test("heading rows do not make two copies of the same tracks differ", () => {
  const album = release();
  const full = playablesFromRelease(album);
  const titled = full.filter((item) => item.title.trim());
  assert.equal(sameQueue(titled, full), true);
  assert.equal(sameQueue([...titled].reverse(), full), false);
});
