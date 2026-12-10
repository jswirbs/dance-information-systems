// Excluded from the web tsconfig, so the editor checks this file on its own.
/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from "d3-force";
import { openSeedChain, pointPastNeighbor, proximityCenterStrength } from "./proximity";

type Body = { id: string; seed?: boolean; x?: number; y?: number; fx?: number; fy?: number };
type Edge = { source: string | Body; target: string | Body; kind: string };

function node(id: string, seed = false): Body {
  return { id, seed };
}

function edge(source: string, target: string, kind = "PRIMARY_ON"): Edge {
  return { source, target, kind };
}

// Rest lengths and strengths match the proximity forces in GraphView.
function linkDistance(link: Edge): number {
  if (link.kind === "ISSUED" || link.kind === "SUBLABEL_OF") return 42;
  if (link.kind === "ALIAS_OF" || link.kind === "MEMBER_OF") return 36;
  return 120;
}

function linkStrength(link: Edge): number {
  if (link.kind === "SIMILAR") return 1;
  if (link.kind === "ISSUED" || link.kind === "SUBLABEL_OF") return 0.5;
  if (link.kind === "ALIAS_OF" || link.kind === "MEMBER_OF") return 0.55;
  return 0.05;
}

function angleBetween(a: Body, b: Body): number {
  const dot = (a.x ?? 0) * (b.x ?? 0) + (a.y ?? 0) * (b.y ?? 0);
  const cross = (a.x ?? 0) * (b.y ?? 0) - (a.y ?? 0) * (b.x ?? 0);
  return Math.atan2(cross, dot);
}

function radius(body: Body): number {
  return Math.hypot(body.x ?? 0, body.y ?? 0);
}

test("a seed with one neighbor, and that neighbor's one neighbor, is a chain", () => {
  const nodes = [node("artist:1", true), node("release:2"), node("label:3")];
  const links = [edge("artist:1", "release:2", "PRIMARY_ON"), edge("label:3", "release:2", "ISSUED")];
  const chain = openSeedChain(nodes, links);
  assert.equal(chain?.seed.id, "artist:1");
  assert.equal(chain?.mid.id, "release:2");
  assert.equal(chain?.outer.id, "label:3");
  assert.equal(proximityCenterStrength(nodes, links), 0);
});

test("link ends that the simulation has turned into nodes still count", () => {
  const nodes = [node("artist:1", true), node("release:2"), node("label:3")];
  const links = [
    { source: nodes[0], target: nodes[1] },
    { source: nodes[1], target: nodes[2] },
  ];
  assert.equal(proximityCenterStrength(nodes, links), 0);
});

test("anything past this chain keeps the centering force", () => {
  const chain = [node("artist:1", true), node("release:2"), node("label:3")];
  assert.equal(proximityCenterStrength(chain, [edge("artist:1", "release:2"), edge("release:2", "label:3"), edge("label:3", "artist:1")]), 1);
  assert.equal(proximityCenterStrength([node("artist:1", true), node("release:2")], [edge("artist:1", "release:2")]), 1);
  const fan = [node("artist:1", true), node("release:2"), node("release:3"), node("label:4")];
  assert.equal(
    proximityCenterStrength(fan, [edge("artist:1", "release:2"), edge("artist:1", "release:3"), edge("label:4", "release:2", "ISSUED")]),
    1,
  );
  const longer = [node("artist:1", true), node("release:2"), node("label:3"), node("artist:4")];
  assert.equal(
    proximityCenterStrength(longer, [edge("artist:1", "release:2"), edge("label:3", "release:2", "ISSUED"), edge("artist:4", "release:2")]),
    1,
  );
  assert.equal(proximityCenterStrength([node("a", true), node("b", true), node("c")], [edge("a", "c"), edge("b", "c")]), 1);
});

test("the far node is seated past its neighbor, away from the seed", () => {
  const at = pointPastNeighbor({ x: 0, y: 0 }, { x: 0, y: -152 }, 42);
  assert.ok(Math.abs(at.x) < 0.001);
  assert.ok(at.y < -152);
  assert.ok(Math.abs(Math.hypot(at.x, at.y) - (152 + 42)) < 0.001);
  const aside = pointPastNeighbor({ x: 0, y: 0 }, { x: 80, y: 0 }, 42);
  assert.ok(Math.abs(aside.x - 122) < 0.001);
  assert.ok(Math.abs(aside.y) < 0.001);
});

test("the chain stays in a line past the seed, and centering folds it", () => {
  const settled = settle(0);
  assert.ok(radius(settled.label) > radius(settled.release) + 20, "the label sits further from the seed than the release");
  assert.ok(Math.abs(angleBetween(settled.release, settled.label)) < Math.PI / 4, "the two edges do not leave on opposite sides");

  const folded = settle(1);
  assert.ok(Math.abs(Math.abs(angleBetween(folded.release, folded.label)) - Math.PI) < 0.2);
});

test("dragging the far node does not spring it back across the seed", () => {
  const settled = settle(0, { release: { x: 30, y: -110 }, label: { x: 140, y: -40 } });
  assert.ok(Math.abs(angleBetween(settled.release, settled.label)) < Math.PI / 2);
  assert.ok(radius(settled.label) > 60);
});

function settle(center: number, start?: { release: { x: number; y: number }; label: { x: number; y: number } }) {
  const release = start?.release ?? { x: 0, y: -152 };
  const label = start?.label ?? pointPastNeighbor({ x: 0, y: 0 }, release, 42);
  const nodes: Body[] = [
    { id: "artist:1", seed: true, fx: 0, fy: 0, x: 0, y: 0 },
    { id: "release:2", ...release },
    { id: "label:3", ...label },
  ];
  const links: Edge[] = [edge("artist:1", "release:2", "PRIMARY_ON"), edge("label:3", "release:2", "ISSUED")];
  const simulation = forceSimulation(nodes)
    .alpha(1)
    .alphaDecay(0.032)
    .force("link", forceLink(links).id((body) => body.id).distance(linkDistance).strength(linkStrength))
    .force("charge", forceManyBody().strength(-12))
    .force("center", forceCenter(0, 0).strength(center))
    .force("collide", forceCollide(14))
    .stop();
  for (let tick = 0; tick < 68; tick++) simulation.tick();
  return { release: nodes[1], label: nodes[2] };
}
