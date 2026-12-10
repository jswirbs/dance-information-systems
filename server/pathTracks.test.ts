import assert from "node:assert/strict";
import { test } from "node:test";
import { assignHops } from "./pathTracks.js";

const artist = (id: number, name: string) => ({ type: "artist" as const, id, name });
const release = (id: number, name: string) => ({ type: "release" as const, id, name });
const label = (id: number, name: string) => ({ type: "label" as const, id, name });

test("membership hops play the endpoint, then the group, and a credit keeps its release", () => {
  const aurora = artist(1, "Aurora Halal");
  const innergaze = artist(2, "Innergaze");
  const steve = artist(3, "Steve Summers (3)");
  const loss = release(4, "Generation Loss");
  const lies = label(5, "L.I.E.S. Records");
  const beyond = release(6, "Beyond The Garage");
  const city = label(7, "City Fire");
  const spiral = release(8, "Spiralling");
  const rhyw = artist(9, "Rhyw");
  const rows = assignHops(
    [aurora, innergaze, steve, loss, lies, beyond, city, spiral, rhyw],
    [
      { source: aurora, target: innergaze, kind: "MEMBER_OF", startId: aurora.id },
      { source: innergaze, target: steve, kind: "MEMBER_OF", startId: steve.id },
      { source: steve, target: loss, kind: "PRIMARY_ON", startId: steve.id },
      { source: loss, target: lies, kind: "ISSUED", startId: lies.id },
      { source: lies, target: beyond, kind: "ISSUED", startId: lies.id },
      { source: beyond, target: city, kind: "ISSUED", startId: city.id },
      { source: city, target: spiral, kind: "ISSUED", startId: city.id },
      { source: spiral, target: rhyw, kind: "PRIMARY_ON", startId: rhyw.id },
    ],
  );
  assert.deepEqual(
    rows.map((row) => [row.hopIndex, row.mode, row.mode === "release" ? row.release.name : row.artist.name]),
    [
      [0, "catalog", "Aurora Halal"],
      [1, "catalog", "Innergaze"],
      [2, "credit", "Steve Summers (3)"],
      [4, "release", "Beyond The Garage"],
      [7, "credit", "Rhyw"],
    ],
  );
  assert.equal(rows[0]?.mode === "catalog" ? rows[0].excludeId : null, null);
});

test("an alias hop plays the alias and excludes the other artist", () => {
  const primary = artist(1, "Primary");
  const alias = artist(2, "Alias");
  const rows = assignHops(
    [primary, alias],
    [{ source: primary, target: alias, kind: "ALIAS_OF", startId: primary.id }],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.mode, "catalog");
  if (rows[0]?.mode !== "catalog") return;
  assert.equal(rows[0].artist.name, "Alias");
  assert.equal(rows[0].excludeId, primary.id);
});
