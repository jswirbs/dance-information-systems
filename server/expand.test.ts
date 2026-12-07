import assert from "node:assert/strict";
import test from "node:test";
import { composeCluster, type Neighbor } from "./expand.js";

function node(type: Neighbor["type"], id: number): Neighbor {
  return { type, id, name: `${type}${id}`, year: null };
}

test("a batch leads with a few close neighbors and fills the rest with releases", () => {
  const labels = [1, 2, 3, 4, 5].map((id) => node("label", id));
  const releases = [1, 2, 3, 4, 5, 6].map((id) => node("release", id));
  assert.deepEqual(
    composeCluster(labels, () => null, releases, 8).map((item) => item.name),
    ["label1", "label2", "label3", "release1", "release2", "release3", "release4", "release5"],
  );
});

test("a close neighbor with no drawn release brings one connecting release", () => {
  const labels = [1, 2].map((id) => node("label", id));
  const bridges = new Map([
    [1, node("release", 10)],
    [2, node("release", 11)],
  ]);
  const releases = [20, 21, 22].map((id) => node("release", id));
  assert.deepEqual(
    composeCluster(labels, (label) => bridges.get(label.id) ?? null, releases, 8).map((item) => item.name),
    ["label1", "release10", "label2", "release11", "release20", "release21", "release22"],
  );
});

test("a bridge already in the recent releases is not added twice", () => {
  const labels = [node("label", 1)];
  const bridge = node("release", 20);
  const releases = [bridge, node("release", 21)];
  assert.deepEqual(
    composeCluster(labels, () => bridge, releases, 4).map((item) => item.id),
    [1, 20, 21],
  );
});

test("missing releases let more close neighbors into the same batch", () => {
  const artists = [1, 2, 3, 4, 5].map((id) => node("artist", id));
  assert.deepEqual(
    composeCluster(artists, () => null, [], 4).map((item) => item.name),
    ["artist1", "artist2", "artist3", "artist4"],
  );
});
