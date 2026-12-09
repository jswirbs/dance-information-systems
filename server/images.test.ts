import assert from "node:assert/strict";
import { test } from "node:test";
import { groupReleases } from "./images.js";

test("each release is grouped under the parent that covers the most of them", () => {
  const parents = new Map<number, { type: "artist" | "label"; id: number }[]>([
    [1, [{ type: "artist", id: 10 }]],
    [2, [{ type: "artist", id: 10 }, { type: "label", id: 20 }]],
    [3, [{ type: "label", id: 20 }]],
    [4, [{ type: "label", id: 20 }]],
  ]);
  const { groups, leftover } = groupReleases([1, 2, 3, 4], parents);
  assert.deepEqual(leftover, []);
  assert.deepEqual(
    groups.map((group) => ({ type: group.type, id: group.id, releaseIds: [...group.releaseIds].sort() })),
    [
      { type: "label", id: 20, releaseIds: [2, 3, 4] },
      { type: "artist", id: 10, releaseIds: [1] },
    ],
  );
});

test("a release with no on-screen parent is left for its own call", () => {
  const { groups, leftover } = groupReleases([7], new Map());
  assert.deepEqual(groups, []);
  assert.deepEqual(leftover, [7]);
});
