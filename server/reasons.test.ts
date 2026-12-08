import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogLine, creditSentence, formatReasons, formatScoreNote, releaseSpan } from "./reasons.js";

test("formatReasons leads with a sublabel and the heaviest shared artists", () => {
  const labels = formatReasons([
    {
      seedName: "Warp",
      sharedArtists: [
        { id: 1, name: "Broadcast", weight: 0.2 },
        { id: 2, name: "Autechre", weight: 0.9 },
        { id: 3, name: "Boards of Canada", weight: 0.5 },
        { id: 4, name: "LFO", weight: 0.1 },
        { id: 5, name: "Nightmares on Wax", weight: 0.05 },
      ],
      sublabel: { relation: "sublabel", otherName: "Warp" },
    },
  ]);
  assert.equal(
    labels.reason,
    "Sublabel of Warp. 5 shared artists, including Autechre, Boards of Canada, and Broadcast.",
  );
  assert.equal(labels.scoreNote, "");
});

test("formatReasons names an alias on the row and leaves it out of the score", () => {
  const row = formatReasons([
    {
      seedName: "Rhyw",
      identity: ["alias"],
      sharedReleases: [{ id: 1, title: "Club", remix: false }],
      score: { kind: "catalog", primaryLabels: 0, appearLabels: 0, sharedReleases: 1 },
    },
  ]);
  assert.equal(row.reason, 'Alias of Rhyw. Together on "Club".');
  assert.equal(
    row.scoreNote,
    "Calculated from shared catalogue:\nA primary label counts 1, any other shared label 0.25, and a shared release 2.\n\n2 = 1 release × 2.",
  );
});

test("formatReasons names a group on the row and leaves it out of the score", () => {
  const row = formatReasons([
    {
      seedName: "Rhyw",
      identity: ["group"],
      sharedLabels: [{ id: 1, name: "Workshop", weight: 1 }],
      score: { kind: "catalog", primaryLabels: 1, appearLabels: 0, sharedReleases: 0 },
    },
  ]);
  assert.equal(row.reason, "Rhyw is a member. 1 shared label: Workshop.");
  assert.equal(
    row.scoreNote,
    "Calculated from shared catalogue:\nA primary label counts 1, any other shared label 0.25, and a shared release 2.\n\n1 = 1 primary × 1.",
  );
});

test("formatReasons names shared labels and a release an artist appears on", () => {
  const artists = formatReasons([
    {
      seedName: "Objekt",
      sharedLabels: [
        { id: 1, name: "Workshop", weight: 2 },
        { id: 2, name: "Dial", weight: 4 },
      ],
      sharedReleases: [{ id: 9, title: "K2", remix: true }],
    },
  ]);
  assert.equal(artists.reason, '2 shared labels: Dial and Workshop. Together on "K2" (remix).');
});

test("formatReasons attributes each seed when several are selected", () => {
  const pair = formatReasons([
    { seedName: "Objekt", sharedLabels: [{ id: 1, name: "PAN", weight: 2 }, { id: 2, name: "Leisure System", weight: 1 }] },
    { seedName: "Call Super", sharedLabels: [{ id: 3, name: "Houndstooth", weight: 1 }] },
  ]);
  assert.equal(
    pair.reason,
    "Via Objekt — 2 shared labels: PAN and Leisure System. Via Call Super — 1 shared label: Houndstooth.",
  );
});

test("formatReasons names the shared label, artist, and styles of a release", () => {
  const releases = formatReasons([
    {
      seedName: "It's Elastic",
      sameLabels: ["Fever AM"],
      sameArtists: ["Workshop"],
      sharedStyles: ["Electro", "Techno"],
    },
  ]);
  assert.equal(releases.reason, "Same label: Fever AM. Shared artist: Workshop. Shared styles: Electro and Techno.");
});

test("release counts, catalog numbers, and credits stay short sentences", () => {
  assert.equal(releaseSpan(9, 2016, 2023, true), "9 releases on this label, 2016–2023.");
  assert.equal(releaseSpan(6, 2004, 2011, false), "6 releases, 2004–2011.");
  assert.equal(releaseSpan(1, 2010, 2010, true), "1 release on this label, 2010.");
  assert.equal(catalogLine("ABC-001", 2016), "ABC-001 · 2016.");
  assert.equal(creditSentence(["Remix"], false), "Remix.");
  assert.equal(creditSentence(["Appears"], true), "Appears on compilation.");
});

test("formatScoreNote shows the catalog weights", () => {
  const catalog = formatScoreNote([
    { seedName: "Objekt", score: { kind: "catalog", primaryLabels: 2, appearLabels: 1, sharedReleases: 1 } },
  ]);
  assert.equal(
    catalog,
    "Calculated from shared catalogue:\nA primary label counts 1, any other shared label 0.25, and a shared release 2.\n\n4.25 = 2 primary × 1 + 1 other × 0.25 + 1 release × 2.",
  );
});

test("formatScoreNote shows roster points and a family link", () => {
  const roster = formatScoreNote([
    { seedName: "Warp", score: { kind: "roster", artistCount: 6, artistPoints: 3.2, family: "sublabel" } },
    { seedName: "Skam", score: { kind: "roster", artistCount: 1, artistPoints: 0.8, family: null } },
  ]);
  assert.equal(
    roster,
    "Calculated from shared roster:\nArtists on both labels count more when primary on both, and less when an artist is on many labels.\nA parent or sublabel link adds 1.5.\n\nVia Warp: 4.7 = 6 artists (3.2) + sublabel (1.5).\nVia Skam: 0.8 = 1 artist (0.8).",
  );
});

test("formatScoreNote shows how a similar release was scored", () => {
  const similarRelease = formatScoreNote([
    {
      seedName: "It's Elastic",
      score: { kind: "release", labels: 1, primaryArtists: 1, creditPoints: 2, styles: 2, yearClose: true },
    },
  ]);
  assert.equal(
    similarRelease,
    "Calculated from shared releases:\nA shared label counts 2.\nA shared primary artist counts 4.\nShared credits count 1, up to 3.\nA shared style counts 1, up to 3.\nReleases within 3 years count 1.\n\n11 = 1 label × 2 + 1 primary artist × 4 + 2 credits × 1 + 2 styles × 1 + within 3 years × 1.",
  );
});

test("formatScoreNote states each rule once when a similarity sits next to a catalog tie", () => {
  const note = formatScoreNote([
    { seedName: "Kassem Mosse", score: { kind: "catalog", primaryLabels: 3, appearLabels: 0, sharedReleases: 8 } },
    { seedName: "Workshop", score: { kind: "tie", primary: 14, appearances: 2, remixes: 2 } },
  ]);
  assert.equal(
    note,
    "A primary label counts 1, any other shared label 0.25, and a shared release 2.\nOn this label, a primary release counts 1, an appearance 0.5, and a remix 0.25, up to 4.\n\nVia Kassem Mosse: 19 = 3 primary × 1 + 8 releases × 2.\nVia Workshop: 4 = 14 primary × 1 + 2 appearances × 0.5 + 2 remixes × 0.25, capped at 4.",
  );
});

test("formatScoreNote states the release rule and the role rule once", () => {
  const note = formatScoreNote([
    {
      seedName: "Forever",
      score: { kind: "release", labels: 1, primaryArtists: 0, creditPoints: 0, styles: 0, yearClose: false },
    },
    { seedName: "Kassem Mosse", score: { kind: "role", role: "primary" } },
    { seedName: "Workshop", score: { kind: "role", role: "issued" } },
  ]);
  assert.ok(note.startsWith("A shared label counts 2."));
  assert.ok(note.includes("A primary credit counts 2, an appearance 1, and a remix 0.5. Issuing the release counts 2."));
  assert.ok(note.includes("Via Kassem Mosse: 2 = primary credit × 2."));
  assert.ok(note.includes("Via Workshop: 2 = issued × 2."));
  const rule = "A primary credit counts 2, an appearance 1, and a remix 0.5. Issuing the release counts 2.";
  assert.equal(note.split(rule).length, 2);
});

test("formatScoreNote describes release counts, credits, and the issuing label", () => {
  assert.equal(
    formatScoreNote([{ seedName: "Rhyw", score: { kind: "releases", count: 10, onLabel: false } }]),
    "10 releases connect them.",
  );
  assert.equal(
    formatScoreNote([{ seedName: "Warp", score: { kind: "releases", count: 1, onLabel: true } }]),
    "1 release on this label.",
  );
  assert.equal(
    formatScoreNote([{ seedName: "Forever", score: { kind: "credit" } }]),
    "Calculated from credits on this release:\nEach credit scores 1.",
  );
  assert.equal(
    formatScoreNote([{ seedName: "Fever AM", score: { kind: "issued" } }]),
    "Calculated from the label that issued this release:\nEach label scores 1.",
  );
});
