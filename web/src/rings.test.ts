// Excluded from the web tsconfig, so the editor checks this file on its own.
/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { forceCollide, forceManyBody, forceRadial, forceSimulation, forceCenter } from "d3-force";
import type { EntityType, GraphLinkKind } from "../../shared/types";
import { ringRadii, ringRadius, scatterRings, seatRingNode, type RingBody, type RingLink } from "./rings";

function entity(type: EntityType, name: string, seed = false): RingBody {
  return {
    id: `${type}:${name}`,
    name,
    entityType: type,
    seed,
    x: seed ? 0 : undefined,
    y: seed ? 0 : undefined,
    fx: seed ? 0 : undefined,
    fy: seed ? 0 : undefined,
  };
}

function edge(source: RingBody, target: RingBody, kind: GraphLinkKind): RingLink {
  return { source: source.id, target: target.id, kind };
}

function angle(node: RingBody): number {
  return Math.atan2(node.y ?? 0, node.x ?? 0);
}

function gap(a: number, b: number): number {
  const turn = Math.abs(a - b) % (Math.PI * 2);
  return Math.min(turn, Math.PI * 2 - turn);
}

function mean(nodes: RingBody[]): number {
  let x = 0;
  let y = 0;
  for (const node of nodes) {
    x += Math.cos(angle(node));
    y += Math.sin(angle(node));
  }
  return Math.atan2(y, x);
}

function arrange(focus: EntityType | undefined, nodes: RingBody[], links: RingLink[]) {
  scatterRings(nodes, links, focus);
  return nodes;
}

function settle(nodes: RingBody[], focus?: EntityType) {
  const radii = ringRadii(nodes, focus);
  const simulation = forceSimulation(nodes)
    .alpha(1)
    .alphaDecay(0.032)
    .force("link", null)
    .force("charge", forceManyBody().strength(-4))
    .force("center", forceCenter(0, 0).strength(1))
    .force("radial", forceRadial<RingBody>((node) => ringRadius(node, radii), 0, 0).strength(0.95))
    .force("collide", forceCollide(14))
    .stop();
  for (let tick = 0; tick < 130; tick++) simulation.tick();
  for (const node of nodes) {
    if (node.seed) continue;
    assert.ok(Math.abs(Math.hypot(node.x ?? 0, node.y ?? 0) - ringRadius(node, radii)) < 30, `${node.name} left its ring`);
  }
}

function turns(node: RingBody): number {
  const value = Math.atan2(node.y ?? 0, node.x ?? 0);
  return value < 0 ? value + Math.PI * 2 : value;
}

function circularRuns(marks: { key: string; angle: number }[]): number {
  if (marks.length === 0) return 0;
  const sorted = [...marks].sort((a, b) => a.angle - b.angle || a.key.localeCompare(b.key));
  let runs = 1;
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index]?.key !== sorted[index - 1]?.key) runs++;
  }
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (runs > 1 && first != null && last != null && first.key === last.key) runs--;
  return runs;
}

test("releases on one label share that label's ray", () => {
  const artist = entity("artist", "Aurora", true);
  const label = entity("label", "Mutual Dreaming");
  const releases = ["Bushwick", "Red Alert", "Joey", "Day After", "Passageway"].map((name) => entity("release", name));
  const links = releases.flatMap((release) => [edge(label, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]);
  arrange("artist", [artist, label, ...releases], links);

  const center = mean(releases);
  assert.ok(gap(center, angle(label)) < 0.2, `fan center drifted ${gap(center, angle(label))} from the label`);
  for (const release of releases) {
    assert.ok(gap(angle(release), angle(label)) < 0.55, `${release.name} left the label's ray`);
  }
});

test("two labels keep their releases apart", () => {
  const artist = entity("artist", "Aurora", true);
  const mutual = entity("label", "Mutual Dreaming");
  const dekmantel = entity("label", "Dekmantel");
  const mutualReleases = ["Bushwick", "Red Alert", "Joey"].map((name) => entity("release", name));
  const dekmantelReleases = ["Fabric", "XOXO"].map((name) => entity("release", name));
  const links = [
    ...mutualReleases.flatMap((release) => [edge(mutual, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
    ...dekmantelReleases.flatMap((release) => [edge(dekmantel, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
  ];
  arrange("artist", [artist, mutual, dekmantel, ...mutualReleases, ...dekmantelReleases], links);

  assert.ok(gap(angle(mutual), angle(dekmantel)) > 1.2, "labels collapsed together");
  for (const release of mutualReleases) {
    assert.ok(gap(angle(release), angle(mutual)) < gap(angle(release), angle(dekmantel)), `${release.name} sat closer to the other label`);
  }
  for (const release of dekmantelReleases) {
    assert.ok(gap(angle(release), angle(dekmantel)) < gap(angle(release), angle(mutual)), `${release.name} sat closer to the other label`);
  }
});

test("neighboring labels keep each label's releases in one block", () => {
  const artist = entity("artist", "Aurora", true);
  const mutual = entity("label", "Mutual Dreaming");
  const bakk = entity("label", "BAKK");
  const guest = entity("artist", "Guest");
  const mutualReleases = ["Passageway", "Red Alert", "XOXO"].map((name) => entity("release", name));
  const bakkReleases = ["Shapeshifter", "Smoke", "Tower B"].map((name) => entity("release", name));
  const torn = mutualReleases[1];
  if (torn == null) throw new Error("missing release");
  const links = [
    ...mutualReleases.flatMap((release) => [edge(mutual, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
    ...bakkReleases.flatMap((release) => [edge(bakk, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
    edge(guest, torn, "PRIMARY_ON"),
  ];
  const nodes = [artist, mutual, bakk, guest, ...mutualReleases, ...bakkReleases];
  arrange("artist", nodes, links);
  settle(nodes, "artist");

  const marks = [
    ...mutualReleases.map((release) => ({ key: mutual.id, angle: turns(release) })),
    ...bakkReleases.map((release) => ({ key: bakk.id, angle: turns(release) })),
  ];
  assert.equal(circularRuns(marks), 2, "releases of neighboring labels interleaved");
  for (const release of mutualReleases) {
    assert.ok(gap(angle(release), angle(mutual)) < gap(angle(release), angle(bakk)), `${release.name} left Mutual Dreaming`);
  }
  for (const release of bakkReleases) {
    assert.ok(gap(angle(release), angle(bakk)) < gap(angle(release), angle(mutual)), `${release.name} left BAKK`);
  }
});

test("a crowded ring keeps every label's releases contiguous", () => {
  const artist = entity("artist", "Aurora", true);
  const labels = ["Mutual Dreaming", "BAKK", "Lovers Rock", "Dekmantel"].map((name) => entity("label", name));
  const releases = labels.flatMap((label) => ["One", "Two", "Three", "Four"].map((name) => ({ label, node: entity("release", `${label.name} ${name}`) })));
  const links = releases.flatMap(({ label, node }) => [edge(label, node, "ISSUED"), edge(artist, node, "PRIMARY_ON")]);
  arrange("artist", [artist, ...labels, ...releases.map((item) => item.node)], links);

  const marks = releases.map(({ label, node }) => ({ key: label.id, angle: turns(node) }));
  assert.equal(circularRuns(marks), labels.length, "label blocks interleaved on a crowded ring");
  for (const { label, node } of releases) {
    const own = gap(angle(node), angle(label));
    for (const other of labels) {
      if (other === label) continue;
      assert.ok(own < gap(angle(node), angle(other)), `${node.name} sat closer to ${other.name}`);
    }
  }
});

test("aliases stay on their ring while their releases stay with each label", () => {
  const seed = entity("artist", "Rhyw", true);
  const aliases = ["Alex", "Poison"].map((name) => entity("artist", name));
  const labels = ["Avian", "Fever", "Seilscheiben"].map((name) => entity("label", name));
  const releases = labels.flatMap((label, index) =>
    ["One", "Two", "Three"].map((name) => ({
      label,
      artist: aliases[index % aliases.length] ?? aliases[0],
      node: entity("release", `${label.name} ${name}`),
    })),
  );
  const links = [
    edge(aliases[0], seed, "ALIAS_OF"),
    edge(aliases[1], seed, "ALIAS_OF"),
    edge(aliases[0], aliases[1], "ALIAS_OF"),
    ...releases.flatMap(({ label, artist, node }) => [edge(label, node, "ISSUED"), edge(artist, node, "PRIMARY_ON"), edge(seed, node, "APPEARS_ON")]),
  ];
  const nodes = [seed, ...aliases, ...labels, ...releases.map((item) => item.node)];
  arrange("artist", nodes, links);
  assert.ok(gap(angle(aliases[0]), angle(aliases[1])) < 0.5, "aliases were split across the ring");
  for (const { label, node } of releases) {
    assert.ok(gap(angle(node), angle(label)) < 0.55, `${node.name} missed ${label.name}`);
  }
  settle(nodes, "artist");
});

test("related artists stay on their ring through the simulation", () => {
  const seed = entity("artist", "Aurora", true);
  const artists = ["Python", "Legowelt", "Ital", "Joey"].map((name) => entity("artist", name));
  const labels = artists.map((artist) => entity("label", `${artist.name} Records`));
  const releases = labels.flatMap((label) => ["One", "Two"].map((name) => ({ label, node: entity("release", `${label.name} ${name}`) })));
  const links = [
    ...artists.map((artist) => ({ source: seed.id, target: artist.id, kind: "SIMILAR" as const, score: 2 })),
    ...releases.flatMap(({ label, node }) => {
      const artist = artists[labels.indexOf(label)];
      if (!artist) return [];
      return [edge(label, node, "ISSUED"), edge(artist, node, "PRIMARY_ON")];
    }),
  ];
  const nodes = [seed, ...artists, ...labels, ...releases.map((item) => item.node)];
  arrange("artist", nodes, links);
  const radii = ringRadii(nodes, "artist");
  for (const artist of artists) {
    assert.ok(Math.abs(Math.hypot(artist.x ?? 0, artist.y ?? 0) - ringRadius(artist, radii)) < 1, `${artist.name} missed the artist ring`);
  }
  settle(nodes, "artist");
  for (const { label, node } of releases) {
    assert.ok(gap(angle(node), angle(label)) < 0.45, `${node.name} left ${label.name}`);
  }
});

test("a release with ties on opposite sides stays with its label", () => {
  const seed = entity("artist", "Aurora", true);
  const label = entity("label", "Mutual Dreaming");
  const other = entity("artist", "Other");
  const onLabel = ["a", "b", "c", "d"].map((name) => entity("release", name));
  const onArtist = ["e", "f", "g", "h"].map((name) => entity("release", name));
  const torn = entity("release", "Torn");
  const links = [
    ...onLabel.flatMap((release) => [edge(label, release, "ISSUED"), edge(seed, release, "PRIMARY_ON")]),
    ...onArtist.map((release) => edge(other, release, "PRIMARY_ON")),
    edge(label, torn, "ISSUED"),
    edge(other, torn, "PRIMARY_ON"),
  ];
  arrange("artist", [seed, label, other, ...onLabel, ...onArtist, torn], links);

  assert.ok(gap(angle(label), angle(other)) > 0.5, "the two hubs ended on the same ray");
  assert.ok(gap(angle(torn), angle(label)) < gap(angle(torn), angle(other)), "torn release followed the lighter tie");
});

test("a sublabel sits beside its parent", () => {
  const parent = entity("label", "Fabric");
  const child = entity("label", "Houndstooth");
  arrange("artist", [parent, child], [edge(child, parent, "SUBLABEL_OF")]);
  assert.ok(gap(angle(parent), angle(child)) < 0.4, `sublabel drifted ${gap(angle(parent), angle(child))}`);
});

test("two artist seeds with disjoint labels keep two clusters", () => {
  const east = entity("artist", "East", true);
  const west = entity("artist", "West", true);
  const eastLabel = entity("label", "East Label");
  const westLabel = entity("label", "West Label");
  const eastReleases = ["E1", "E2"].map((name) => entity("release", name));
  const westReleases = ["W1", "W2"].map((name) => entity("release", name));
  const links = [
    ...eastReleases.flatMap((release) => [edge(eastLabel, release, "ISSUED"), edge(east, release, "PRIMARY_ON")]),
    ...westReleases.flatMap((release) => [edge(westLabel, release, "ISSUED"), edge(west, release, "PRIMARY_ON")]),
  ];
  arrange("artist", [east, west, eastLabel, westLabel, ...eastReleases, ...westReleases], links);

  assert.ok(gap(mean(eastReleases), mean(westReleases)) > 1.2, "the two seeds' releases mixed");
  for (const release of eastReleases) assert.ok(gap(angle(release), angle(eastLabel)) < 0.5);
  for (const release of westReleases) assert.ok(gap(angle(release), angle(westLabel)) < 0.5);
});

test("two artist seeds that share a label keep that label's releases together", () => {
  const east = entity("artist", "East", true);
  const west = entity("artist", "West", true);
  const label = entity("label", "Shared");
  const releases = [
    { name: "From East", artist: east },
    { name: "From West", artist: west },
    { name: "Both", artist: east },
  ].map(({ name, artist }) => ({ node: entity("release", name), artist }));
  const links = releases.flatMap(({ node, artist }) => [edge(label, node, "ISSUED"), edge(artist, node, "PRIMARY_ON")]);
  links.push(edge(west, releases[2].node, "APPEARS_ON"));
  arrange("artist", [east, west, label, ...releases.map((item) => item.node)], links);

  for (const { node } of releases) {
    assert.ok(gap(angle(node), angle(label)) < 0.5, `${node.name} left the shared label`);
  }
});

test("two label seeds keep their releases in separate arcs", () => {
  const first = entity("label", "First", true);
  const second = entity("label", "Second", true);
  const firstReleases = ["Alpha", "Cedar"].map((name) => entity("release", name));
  const secondReleases = ["Birch", "Delta"].map((name) => entity("release", name));
  const links = [
    ...firstReleases.map((release) => edge(first, release, "ISSUED")),
    ...secondReleases.map((release) => edge(second, release, "ISSUED")),
  ];
  arrange("label", [first, second, ...firstReleases, ...secondReleases], links);

  const firstMean = mean(firstReleases);
  const secondMean = mean(secondReleases);
  assert.ok(gap(firstMean, secondMean) > 1.5, "label seeds interleaved their releases");
  for (const release of firstReleases) assert.ok(gap(angle(release), firstMean) < gap(angle(release), secondMean));
  for (const release of secondReleases) assert.ok(gap(angle(release), secondMean) < gap(angle(release), firstMean));
});

test("a label seed lines releases up with the artists on them", () => {
  const label = entity("label", "Workshop", true);
  const one = entity("artist", "One");
  const two = entity("artist", "Two");
  const ones = ["A", "B"].map((name) => entity("release", name));
  const twos = ["C"].map((name) => entity("release", name));
  const links = [
    ...ones.flatMap((release) => [edge(label, release, "ISSUED"), edge(one, release, "PRIMARY_ON")]),
    ...twos.flatMap((release) => [edge(label, release, "ISSUED"), edge(two, release, "PRIMARY_ON")]),
  ];
  arrange("label", [label, one, two, ...ones, ...twos], links);

  assert.ok(gap(angle(one), angle(two)) > 0.8, "artists collapsed");
  for (const release of ones) assert.ok(gap(angle(release), angle(one)) < gap(angle(release), angle(two)));
  for (const release of twos) assert.ok(gap(angle(release), angle(two)) < gap(angle(release), angle(one)));
});

test("mixed seeds keep a free label's releases on its ray and the seed label's releases together", () => {
  const artist = entity("artist", "Aurora", true);
  const seedLabel = entity("label", "Seed Label", true);
  const other = entity("label", "Other Label");
  const onSeed = ["Seed One", "Seed Two"].map((name) => entity("release", name));
  const onOther = ["Other One", "Other Two"].map((name) => entity("release", name));
  const links = [
    ...onSeed.flatMap((release) => [edge(seedLabel, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
    ...onOther.flatMap((release) => [edge(other, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
  ];
  arrange(undefined, [artist, seedLabel, other, ...onSeed, ...onOther], links);

  for (const release of onOther) {
    assert.ok(gap(angle(release), angle(other)) < 0.45, `${release.name} left its label`);
  }
  assert.ok(gap(mean(onSeed), angle(other)) > 0.8, "seed-label releases joined the other label");
  assert.ok(gap(angle(onSeed[0]), angle(onSeed[1])) < 1.2, "seed-label releases were split apart");
});

test("a release added later sits on its label's ray", () => {
  const artist = entity("artist", "Aurora", true);
  const label = entity("label", "Mutual Dreaming");
  const kept = ["Bushwick", "Joey"].map((name) => entity("release", name));
  const nodes = [artist, label, ...kept];
  const links = kept.flatMap((release) => [edge(label, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]);
  arrange("artist", nodes, links);

  const added = entity("release", "Red Alert");
  nodes.push(added);
  links.push(edge(label, added, "ISSUED"), edge(artist, added, "PRIMARY_ON"));
  const radii = ringRadii(nodes, "artist");
  assert.equal(seatRingNode(added, nodes, links, radii, "artist"), true);
  assert.ok(gap(angle(added), angle(label)) < 0.45, "newcomer missed the label");
});

test("a released node settles back onto its ring", () => {
  const artist = entity("artist", "Aurora", true);
  const label = entity("label", "Mutual Dreaming");
  const releases = ["Bushwick", "Red Alert", "Joey"].map((name) => entity("release", name));
  const dragged = releases[0];
  if (dragged == null) throw new Error("missing release");
  const links = releases.flatMap((release) => [edge(label, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]);
  const nodes = [artist, label, ...releases];
  arrange("artist", nodes, links);

  const radii = ringRadii(nodes, "artist");
  const radius = ringRadius(dragged, radii);
  const dropped = angle(dragged) + 0.8;
  const offRing = radius + 120;
  const simulation = forceSimulation(nodes)
    .alpha(0.3)
    .alphaDecay(0.032)
    .force("charge", forceManyBody().strength(-4))
    .force("center", forceCenter(0, 0).strength(1))
    .force("radial", forceRadial<RingBody>((node) => ringRadius(node, radii), 0, 0).strength(0.95))
    .force("collide", forceCollide(14))
    .stop();
  dragged.fx = Math.cos(dropped) * offRing;
  dragged.fy = Math.sin(dropped) * offRing;
  dragged.x = dragged.fx;
  dragged.y = dragged.fy;
  simulation.tick();
  delete dragged.fx;
  delete dragged.fy;
  for (let tick = 0; tick < 80; tick++) simulation.tick();

  assert.equal(dragged.fx, undefined);
  assert.equal(dragged.fy, undefined);
  assert.ok(Math.abs(Math.hypot(dragged.x ?? 0, dragged.y ?? 0) - radius) < 40, "released node did not settle back onto its ring");
});

test("alignment holds a label's releases on its ray after the simulation", () => {
  const artist = entity("artist", "Aurora", true);
  const mutual = entity("label", "Mutual Dreaming");
  const dekmantel = entity("label", "Dekmantel");
  const mutualReleases = ["Bushwick", "Red Alert", "Joey", "Day After"].map((name) => entity("release", name));
  const dekmantelReleases = ["Fabric", "XOXO"].map((name) => entity("release", name));
  const nodes = [artist, mutual, dekmantel, ...mutualReleases, ...dekmantelReleases];
  const links = [
    ...mutualReleases.flatMap((release) => [edge(mutual, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
    ...dekmantelReleases.flatMap((release) => [edge(dekmantel, release, "ISSUED"), edge(artist, release, "PRIMARY_ON")]),
  ];
  arrange("artist", nodes, links);
  for (const release of mutualReleases) {
    assert.ok(gap(angle(release), angle(mutual)) < 0.55, `${release.name} missed Mutual Dreaming`);
  }
  for (const release of dekmantelReleases) {
    assert.ok(gap(angle(release), angle(dekmantel)) < 0.55, `${release.name} missed Dekmantel`);
  }
  settle(nodes, "artist");
});
