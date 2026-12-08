import assert from "node:assert/strict";
import { test } from "node:test";
import { keepSeedComponent } from "../shared/connected.js";
import type { CatalogPiece, SeedCatalog } from "./packGraph.js";
import { packConnections, seedFullyPacked } from "./packGraph.js";

function piece(type: CatalogPiece["type"], id: number, name: string, year: number | null = null): CatalogPiece {
  return { type, id, name, year };
}

function catalog(seed: CatalogPiece, extra: Partial<Omit<SeedCatalog, "seed">> = {}): SeedCatalog {
  return { seed, aliases: [], members: [], bridged: [], releases: [], directs: [], ...extra };
}

function ids(nodes: { id: string }[]): string[] {
  return nodes.map((node) => node.id).sort();
}

test("aliases come first and a label only enters with its bridge release", () => {
  const nodes = packConnections(
    [
      catalog(piece("artist", 1, "Four Tet"), {
        aliases: [piece("artist", 2, "Percussions"), piece("artist", 3, "Kieran Hebden")],
        bridged: [
          { node: piece("label", 10, "Text"), release: piece("release", 100, "Rounds", 2001) },
          { node: piece("label", 11, "Output"), release: piece("release", 101, "New Energy", 2017) },
        ],
        releases: [
          piece("release", 102, "Sixteen Oceans", 2020),
          piece("release", 103, "There Is Love", 2012),
          piece("release", 101, "New Energy", 2017),
          piece("release", 100, "Rounds", 2001),
        ],
      }),
    ],
    7,
  );
  assert.deepEqual(ids(nodes), [
    "artist:1",
    "artist:2",
    "artist:3",
    "label:10",
    "label:11",
    "release:100",
    "release:101",
  ]);
});

test("members follow aliases and come before a label", () => {
  const nodes = packConnections(
    [
      catalog(piece("artist", 1, "Rhyw"), {
        aliases: [piece("artist", 2, "Alex")],
        members: [piece("artist", 3, "Group")],
        bridged: [{ node: piece("label", 10, "Label"), release: piece("release", 100, "EP", 2020) }],
      }),
    ],
    5,
  );
  assert.deepEqual(ids(nodes), ["artist:1", "artist:2", "artist:3", "label:10", "release:100"]);
});

test("one spare slot takes the newest release that is not already a bridge", () => {
  const nodes = packConnections(
    [
      catalog(piece("artist", 1, "Four Tet"), {
        aliases: [piece("artist", 2, "Percussions")],
        bridged: [{ node: piece("label", 10, "Text"), release: piece("release", 100, "Rounds", 2001) }],
        releases: [
          piece("release", 102, "Sixteen Oceans", 2020),
          piece("release", 103, "There Is Love", 2012),
          piece("release", 100, "Rounds", 2001),
        ],
      }),
    ],
    5,
  );
  assert.deepEqual(ids(nodes), ["artist:1", "artist:2", "label:10", "release:100", "release:102"]);
});

test("a label whose release is already kept takes a leftover slot ahead of a loose release", () => {
  const nodes = packConnections(
    [
      catalog(piece("artist", 1, "Four Tet"), {
        bridged: [
          { node: piece("label", 10, "Text"), release: piece("release", 100, "Rounds", 2001) },
          { node: piece("label", 12, "Text US"), release: piece("release", 100, "Rounds", 2001) },
        ],
        releases: [piece("release", 102, "Sixteen Oceans", 2020), piece("release", 100, "Rounds", 2001)],
      }),
    ],
    4,
  );
  assert.deepEqual(ids(nodes), ["artist:1", "label:10", "label:12", "release:100"]);
});

test("a pair that does not fit is skipped and the spare slot goes to the newest release", () => {
  const nodes = packConnections(
    [
      catalog(piece("artist", 1, "Four Tet"), {
        bridged: [
          { node: piece("label", 10, "Text"), release: piece("release", 100, "Rounds", 2001) },
          { node: piece("label", 11, "Output"), release: piece("release", 101, "New Energy", 2017) },
        ],
        releases: [piece("release", 102, "Sixteen Oceans", 2020), piece("release", 100, "Rounds", 2001)],
      }),
    ],
    4,
  );
  assert.deepEqual(ids(nodes), ["artist:1", "label:10", "release:100", "release:102"]);
});

test("each seed spends only its share of the cap", () => {
  const nodes = packConnections(
    [
      catalog(piece("artist", 1, "A"), {
        aliases: [piece("artist", 11, "A1"), piece("artist", 12, "A2"), piece("artist", 13, "A3")],
      }),
      catalog(piece("artist", 2, "B"), {
        aliases: [piece("artist", 21, "B1"), piece("artist", 22, "B2"), piece("artist", 23, "B3")],
      }),
    ],
    5,
  );
  assert.deepEqual(ids(nodes), ["artist:1", "artist:11", "artist:12", "artist:2", "artist:21"]);
});

test("seeds stay when they already fill the cap", () => {
  const nodes = packConnections(
    [catalog(piece("artist", 1, "A"), { aliases: [piece("artist", 2, "Alias")] }), catalog(piece("label", 3, "Label"))],
    1,
  );
  assert.deepEqual(ids(nodes), ["artist:1", "label:3"]);
});

test("a release seed keeps direct artists and labels in catalog order", () => {
  const nodes = packConnections(
    [
      catalog(piece("release", 9, "Rounds", 2001), {
        directs: [piece("artist", 1, "Four Tet"), piece("label", 10, "Text"), piece("artist", 4, "Someone Else")],
      }),
    ],
    3,
  );
  assert.deepEqual(ids(nodes), ["artist:1", "label:10", "release:9"]);
});

test("a seed is closed once every expand neighbor is packed and the fetch was not cut off", () => {
  const full = catalog(piece("artist", 1, "Four Tet"), {
    bridged: [{ node: piece("label", 10, "Text"), release: piece("release", 100, "Rounds", 2001) }],
    releases: [piece("release", 100, "Rounds", 2001)],
  });
  const packed = new Set(["artist:1", "label:10", "release:100"]);
  assert.equal(seedFullyPacked(full, packed, 120), true);
  assert.equal(seedFullyPacked(full, new Set(["artist:1", "release:100"]), 120), false);
  assert.equal(seedFullyPacked(full, packed, 1), false);
});

test("nodes with no path to a seed are dropped", () => {
  const kept = keepSeedComponent(
    [
      { id: "artist:1", seed: true },
      { id: "artist:2", seed: false },
      { id: "label:10", seed: false },
    ],
    [{ source: "artist:1", target: "artist:2" }],
  );
  assert.deepEqual(
    kept.nodes.map((node) => node.id),
    ["artist:1", "artist:2"],
  );
  assert.equal(kept.links.length, 1);
});

test("a graph with no seed is left as it is", () => {
  const nodes = [{ id: "label:10", seed: false }];
  const links = [{ source: "label:10", target: "label:11" }];
  assert.deepEqual(keepSeedComponent(nodes, links), { nodes, links });
});
