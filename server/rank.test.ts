import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artistSimilarity,
  bridgeReleases,
  catalogScore,
  orderConnectionReleases,
  relatedArtistScore,
  sumScores,
} from "./rank.js";

test("a shared release counts for the artist and once on the label, with no extra shared-label point", () => {
  const score = relatedArtistScore({
    otherPrimaryLabels: 0,
    otherAppearLabels: 0,
    sharedReleases: 1,
    labelPrimary: 1,
    labelAppearances: 0,
    labelRemixes: 0,
  });
  assert.equal(artistSimilarity(0, 0, 1), 2);
  assert.equal(score, 3);
});

test("fourteen primary releases on a label still score 4", () => {
  assert.equal(catalogScore(14, 2, 2), 4);
  assert.equal(catalogScore(2, 0, 0), 2);
  assert.equal(catalogScore(1, 0, 1), 1.25);
});

test("same-type similarities add", () => {
  const first = artistSimilarity(2, 0, 1);
  const second = artistSimilarity(1, 1, 0);
  assert.equal(sumScores([first, second]), 5.25);
});

test("a release issued by both labels covers the seed end of a shared artist", () => {
  const related = { id: 10, labelIds: [2, 5] };
  const onSeed = new Map([[2, { id: 11, labelIds: [2] }]]);
  assert.deepEqual(
    bridgeReleases(related, onSeed, [2]).map((release) => release.id),
    [10],
  );
});

test("a shared artist keeps a release on the seed label when the related release is not on it", () => {
  const related = { id: 10, labelIds: [5] };
  const onSeed = new Map([[2, { id: 11, labelIds: [2] }]]);
  assert.deepEqual(
    bridgeReleases(related, onSeed, [2]).map((release) => release.id),
    [10, 11],
  );
});

test("a primary release on both seeds ranks above a remix on both, above a one-seed release", () => {
  const ranked = orderConnectionReleases([
    {
      id: 3,
      name: "Only the artist",
      year: 2024,
      ties: [{ seedKey: "artist:1", role: "primary" }],
    },
    {
      id: 2,
      name: "Remix on the label",
      year: 2020,
      ties: [
        { seedKey: "artist:1", role: "remix" },
        { seedKey: "label:2", role: "issued" },
      ],
    },
    {
      id: 1,
      name: "Primary on the label",
      year: 1998,
      ties: [
        { seedKey: "artist:1", role: "primary" },
        { seedKey: "label:2", role: "issued" },
      ],
    },
  ]);
  assert.deepEqual(
    ranked.map((release) => release.name),
    ["Primary on the label", "Remix on the label", "Only the artist"],
  );
});
