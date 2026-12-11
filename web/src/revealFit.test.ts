import assert from "node:assert/strict";
import { test } from "node:test";
import { fittedRect } from "./revealFit";

test("contain letterboxes a wide picture inside the box", () => {
  const rect = fittedRect(200, 100, 100, 100, "contain");
  assert.equal(rect.x, 0);
  assert.equal(rect.y, 25);
  assert.equal(rect.width, 100);
  assert.equal(rect.height, 50);
});

test("contain pillarboxes a tall picture inside the box", () => {
  const rect = fittedRect(100, 200, 100, 100, "contain");
  assert.equal(rect.x, 25);
  assert.equal(rect.y, 0);
  assert.equal(rect.width, 50);
  assert.equal(rect.height, 100);
});

test("cover fills the box and crops the long side", () => {
  const rect = fittedRect(200, 100, 100, 100, "cover");
  assert.equal(rect.x, -50);
  assert.equal(rect.y, 0);
  assert.equal(rect.width, 200);
  assert.equal(rect.height, 100);
});
