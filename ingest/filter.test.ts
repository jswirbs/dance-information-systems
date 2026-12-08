import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReleaseRecord } from "./records.js";
import { creditRole, deniedNameCypher, isDeniedLabel, keepRelease, yearFrom, type FilterConfig } from "./filter.js";

const config: FilterConfig = {
  styles: new Set(["house", "techno"]),
  seedLabels: new Set(["workshop"]),
  deniedPrefixes: [],
};

function release(partial: Partial<ReleaseRecord>): ReleaseRecord {
  return {
    discogsId: 1,
    status: "",
    title: "t",
    country: "",
    released: "",
    notes: "",
    dataQuality: "",
    masterId: null,
    isMainRelease: false,
    artists: [],
    labels: [],
    extraartists: [],
    formats: [],
    genres: [],
    styles: [],
    tracklist: [],
    identifiers: [],
    videos: [],
    companies: [],
    imageCount: 0,
    ...partial,
  };
}

test("keepRelease keeps styled electronic releases and seed labels", () => {
  assert.equal(
    keepRelease(release({ genres: ["Electronic"], styles: ["House"] }), config),
    true,
  );
  assert.equal(
    keepRelease(release({ genres: ["Electronic"], styles: ["Ambient"] }), config),
    false,
  );
  assert.equal(
    keepRelease(release({ genres: ["Blues"], labels: [{ id: 1, name: "Workshop", catno: "1" }] }), config),
    true,
  );
  assert.equal(keepRelease(release({ status: "Deleted", genres: ["Electronic"], styles: ["House"] }), config), false);
});

test("isDeniedLabel matches a prefix exactly or with a following space or parenthesis", () => {
  const prefixes = ["not on label"];
  assert.equal(isDeniedLabel("Not On Label", prefixes), true);
  assert.equal(isDeniedLabel("Not On Label (Priori (2) Self-released)", prefixes), true);
  assert.equal(isDeniedLabel("Not On Label(Priori)", prefixes), true);
  assert.equal(isDeniedLabel("No Label", prefixes), false);
  assert.equal(isDeniedLabel("Not On Labelling", prefixes), false);
  const clause = deniedNameCypher("toLower(l.name)");
  assert.match(clause, /toLower\(l\.name\) = prefix/);
  assert.match(clause, /STARTS WITH prefix \+ ' '/);
  assert.match(clause, /STARTS WITH prefix \+ '\('/);
});

test("creditRole and yearFrom", () => {
  assert.equal(creditRole("Remix"), "remix");
  assert.equal(creditRole("Producer, Remix"), "producer");
  assert.equal(creditRole("Written-By"), null);
  assert.equal(yearFrom("1999-03-01"), 1999);
  assert.equal(yearFrom("Mar 1999"), null);
});
