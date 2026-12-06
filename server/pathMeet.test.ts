import assert from "node:assert/strict";
import test from "node:test";
import { traceMeet } from "./path.js";

test("traceMeet joins the two search trees at the crossing edge", () => {
  const towardStart = new Map<string, string | null>([
    ["artist:1", null],
    ["release:2", "artist:1"],
    ["label:3", "release:2"],
  ]);
  const towardEnd = new Map<string, string | null>([
    ["artist:9", null],
    ["release:8", "artist:9"],
    ["label:3", "release:8"],
  ]);
  assert.deepEqual(traceMeet("label:3", "release:2", towardStart, towardEnd), [
    "artist:1",
    "release:2",
    "label:3",
    "release:8",
    "artist:9",
  ]);
});

test("traceMeet rejects a parent cycle", () => {
  const towardStart = new Map<string, string | null>([
    ["a:1", "a:2"],
    ["a:2", "a:1"],
  ]);
  const towardEnd = new Map<string, string | null>([["b:1", null]]);
  assert.equal(traceMeet("b:1", "a:1", towardStart, towardEnd), null);
});
