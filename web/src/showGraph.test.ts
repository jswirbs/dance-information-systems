import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphNode, GraphPayload, RelatedRow } from "../../shared/types";
import { DEFAULT_SHOW, keepRow, showGraph, withoutNodes, type GraphShow } from "./showGraph";

function node(id: string, seed = false): GraphNode {
  const [entityType, discogs] = id.split(":");
  return {
    id,
    entityType: entityType as GraphNode["entityType"],
    discogsId: Number(discogs),
    name: id,
    seed,
  };
}

function payload(nodes: GraphNode[], links: GraphPayload["links"]): GraphPayload {
  return { nodes, links };
}

function row(partial: Pick<RelatedRow, "type" | "id"> & Partial<RelatedRow>): RelatedRow {
  return {
    name: `${partial.type}:${partial.id}`,
    score: 1,
    reason: "",
    reasons: [],
    scoreNote: "",
    thumbUrl: null,
    year: null,
    country: null,
    genres: [],
    styles: [],
    ...partial,
  };
}

test("a similarity edge names an alias and drops the second line", () => {
  const graph = showGraph(
    payload(
      [node("artist:1", true), node("artist:2")],
      [
        { source: "artist:1", target: "artist:2", kind: "SIMILAR", score: 2 },
        { source: "artist:2", target: "artist:1", kind: "ALIAS_OF" },
        { source: "artist:1", target: "artist:2", kind: "MEMBER_OF" },
      ],
    ),
    DEFAULT_SHOW,
  );
  assert.deepEqual(
    graph.links.map((link) => `${link.kind}${link.note ? ` ${link.note}` : ""}`),
    ["SIMILAR alias of · member of"],
  );
});

test("alias and membership toggles hide those neighbors and keep a plain one", () => {
  const graph = payload(
    [node("artist:1", true), node("artist:2"), node("artist:3"), node("artist:4")],
    [
      { source: "artist:1", target: "artist:2", kind: "ALIAS_OF" },
      { source: "artist:3", target: "artist:1", kind: "MEMBER_OF" },
      { source: "artist:1", target: "artist:4", kind: "SIMILAR", score: 1 },
    ],
  );
  const hidden = showGraph(graph, { ...DEFAULT_SHOW, alias: false, member: false });
  assert.deepEqual(hidden.nodes.map((item) => item.id).sort(), ["artist:1", "artist:4"]);
  const aliasOnly = showGraph(graph, { ...DEFAULT_SHOW, member: false });
  assert.deepEqual(aliasOnly.nodes.map((item) => item.id).sort(), ["artist:1", "artist:2", "artist:4"]);
});

test("an artist who is both an alias and a member stays while either toggle is on", () => {
  const graph = payload(
    [node("artist:1", true), node("artist:2")],
    [
      { source: "artist:1", target: "artist:2", kind: "ALIAS_OF" },
      { source: "artist:2", target: "artist:1", kind: "MEMBER_OF" },
    ],
  );
  assert.equal(showGraph(graph, { ...DEFAULT_SHOW, alias: false }).nodes.length, 2);
  assert.equal(showGraph(graph, { ...DEFAULT_SHOW, alias: false, member: false }).nodes.length, 1);
});

test("remix and compilation toggles hide those releases and keep a primary, a similar release, and an issued release", () => {
  const graph = payload(
    [node("artist:1", true), node("release:2"), node("release:3"), node("release:4"), node("release:5"), node("label:6")],
    [
      { source: "artist:1", target: "release:2", kind: "REMIXED" },
      { source: "artist:1", target: "release:3", kind: "APPEARS_ON" },
      { source: "artist:1", target: "release:4", kind: "PRIMARY_ON" },
      { source: "artist:1", target: "release:5", kind: "SIMILAR", score: 3 },
      { source: "artist:1", target: "release:5", kind: "REMIXED" },
      { source: "label:6", target: "release:4", kind: "ISSUED" },
    ],
  );
  const hidden = showGraph(graph, { ...DEFAULT_SHOW, remix: false, compilation: false });
  assert.deepEqual(hidden.nodes.map((item) => item.id).sort(), ["artist:1", "label:6", "release:4", "release:5"]);
});

test("an issued compilation stays a compilation when an appearance edge is drawn", () => {
  const graph = payload(
    [node("label:1", true), node("artist:2"), node("release:3"), node("release:4")],
    [
      { source: "label:1", target: "release:3", kind: "ISSUED" },
      { source: "artist:2", target: "release:3", kind: "APPEARS_ON" },
      { source: "label:1", target: "release:4", kind: "ISSUED" },
      { source: "artist:2", target: "release:4", kind: "PRIMARY_ON" },
    ],
  );
  const hidden = showGraph(graph, { ...DEFAULT_SHOW, compilation: false });
  assert.deepEqual(hidden.nodes.map((item) => item.id).sort(), ["artist:2", "label:1", "release:4"]);
});

test("hiding artists keeps the seed and drops the other artists", () => {
  const graph = payload(
    [node("artist:1", true), node("artist:2"), node("release:3")],
    [
      { source: "artist:1", target: "artist:2", kind: "SIMILAR", score: 2 },
      { source: "artist:1", target: "release:3", kind: "PRIMARY_ON" },
    ],
  );
  const hidden = showGraph(graph, { ...DEFAULT_SHOW, artist: false });
  assert.deepEqual(hidden.nodes.map((item) => item.id).sort(), ["artist:1", "release:3"]);
  const shown = new Set(hidden.nodes.map((item) => item.id));
  assert.equal(keepRow(row({ type: "artist", id: 1 }), graph, shown, { ...DEFAULT_SHOW, artist: false }), true);
  assert.equal(keepRow(row({ type: "artist", id: 2 }), graph, shown, { ...DEFAULT_SHOW, artist: false }), false);
});

test("the sublabel toggle hides a label family neighbor of the seed", () => {
  const graph = payload(
    [node("label:1", true), node("label:2"), node("label:3")],
    [
      { source: "label:2", target: "label:1", kind: "SUBLABEL_OF" },
      { source: "label:1", target: "label:3", kind: "SIMILAR", score: 1 },
    ],
  );
  const hidden = showGraph(graph, { ...DEFAULT_SHOW, sublabel: false });
  assert.deepEqual(hidden.nodes.map((item) => item.id).sort(), ["label:1", "label:3"]);
});

test("removing a bridge drops nodes that lose their path to a seed", () => {
  const graph = payload(
    [node("artist:1", true), node("release:2"), node("artist:3"), node("artist:4"), node("release:5")],
    [
      { source: "artist:1", target: "release:2", kind: "PRIMARY_ON" },
      { source: "release:2", target: "artist:3", kind: "PRIMARY_ON" },
      { source: "artist:1", target: "artist:4", kind: "SIMILAR", score: 1 },
      { source: "artist:1", target: "release:5", kind: "PRIMARY_ON" },
      { source: "release:5", target: "artist:3", kind: "PRIMARY_ON" },
    ],
  );
  const bridged = showGraph(withoutNodes(graph, new Set(["release:2"])), DEFAULT_SHOW);
  assert.deepEqual(bridged.nodes.map((item) => item.id).sort(), ["artist:1", "artist:3", "artist:4", "release:5"]);
  const cut = showGraph(withoutNodes(graph, new Set(["release:2", "release:5"])), DEFAULT_SHOW);
  assert.deepEqual(cut.nodes.map((item) => item.id).sort(), ["artist:1", "artist:4"]);
  assert.equal(withoutNodes(graph, new Set(["artist:1"]))?.nodes.length, graph.nodes.length);
});

test("a removed node leaves the list, and so does a node that lost the seed", () => {
  const graph = payload(
    [node("artist:1", true), node("release:2"), node("artist:3"), node("artist:4")],
    [
      { source: "artist:1", target: "release:2", kind: "PRIMARY_ON" },
      { source: "release:2", target: "artist:3", kind: "PRIMARY_ON" },
      { source: "artist:1", target: "artist:4", kind: "SIMILAR", score: 1 },
    ],
  );
  const shown = new Set(showGraph(withoutNodes(graph, new Set(["release:2"])), DEFAULT_SHOW).nodes.map((item) => item.id));
  assert.equal(keepRow(row({ type: "release", id: 2 }), graph, shown, DEFAULT_SHOW), false);
  assert.equal(keepRow(row({ type: "artist", id: 3 }), graph, shown, DEFAULT_SHOW), false);
  assert.equal(keepRow(row({ type: "artist", id: 4 }), graph, shown, DEFAULT_SHOW), true);
  assert.equal(keepRow(row({ type: "artist", id: 1 }), graph, shown, DEFAULT_SHOW), true);
});

test("the list follows the graph, and a row the graph never drew follows its own flag", () => {
  const graph = payload(
    [node("artist:1", true), node("artist:2"), node("release:3")],
    [
      { source: "artist:1", target: "artist:2", kind: "ALIAS_OF" },
      { source: "artist:1", target: "release:3", kind: "REMIXED" },
    ],
  );
  const show: GraphShow = { ...DEFAULT_SHOW, alias: false, remix: false };
  const shown = new Set(showGraph(graph, show).nodes.map((item) => item.id));
  assert.equal(keepRow(row({ type: "artist", id: 2, link: "alias" }), graph, shown, show), false);
  assert.equal(keepRow(row({ type: "release", id: 3, via: "remix" }), graph, shown, show), false);
  assert.equal(keepRow(row({ type: "release", id: 9, via: "remix" }), graph, shown, show), false);
  assert.equal(keepRow(row({ type: "release", id: 9, via: "remix" }), graph, shown, DEFAULT_SHOW), true);
  assert.equal(keepRow(row({ type: "artist", id: 4 }), null, null, { ...DEFAULT_SHOW, artist: false }), false);
});
