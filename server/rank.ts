/** Shared weights for a related score and for the connections release block. */

export const CATALOG_CAP = 4;

export type TieRole = "primary" | "appearance" | "remix" | "issued";

/** Primary 1, appearance 0.5, remix 0.25, capped at 4. Fourteen primary releases still score 4. */
export function catalogScore(primary: number, appearances: number, remixes: number): number {
  return Math.min(CATALOG_CAP, primary + appearances * 0.5 + remixes * 0.25);
}

/** Same-type artist similarity. Shared labels that belong to a selected label seed are already left out. */
export function artistSimilarity(primaryLabels: number, appearLabels: number, sharedReleases: number): number {
  return primaryLabels + appearLabels * 0.25 + sharedReleases * 2;
}

/**
 * Artist A against artist seed B and label seed C.
 * The shared release counts for B. A's releases on C count once, inside the catalog cap.
 * Sharing C itself is not an extra label point.
 */
export function relatedArtistScore(input: {
  otherPrimaryLabels: number;
  otherAppearLabels: number;
  sharedReleases: number;
  labelPrimary: number;
  labelAppearances: number;
  labelRemixes: number;
}): number {
  return (
    artistSimilarity(input.otherPrimaryLabels, input.otherAppearLabels, input.sharedReleases) +
    catalogScore(input.labelPrimary, input.labelAppearances, input.labelRemixes)
  );
}

export function sumScores(parts: number[]): number {
  return parts.reduce((total, part) => total + part, 0);
}

/** One credit or issuance on a single release. Primary and issuing are 2, an appearance 1, a remix 0.5. */
export function releaseTieScore(role: TieRole): number {
  if (role === "primary" || role === "issued") return 2;
  if (role === "appearance") return 1;
  return 0.5;
}

/** Connections ordering: primary above appearance above remix. Issuing the release is its own tie. */
export function connectionWeight(role: TieRole): number {
  if (role === "primary") return 4;
  if (role === "issued") return 3;
  if (role === "appearance") return 2;
  return 1;
}

export type RankedRelease = {
  id: number;
  name: string;
  year: number | null;
  ties: { seedKey: string; role: TieRole }[];
};

/** Releases tied to two or more seeds, strongest role first. A one-seed release stays behind them. */
export function orderConnectionReleases<T extends RankedRelease>(releases: T[]): T[] {
  const weight = (release: T) => {
    const best = new Map<string, number>();
    for (const tie of release.ties) {
      const score = connectionWeight(tie.role);
      best.set(tie.seedKey, Math.max(best.get(tie.seedKey) ?? 0, score));
    }
    let total = 0;
    for (const score of best.values()) total += score;
    return total;
  };
  const multi: T[] = [];
  const single: T[] = [];
  for (const release of releases) {
    const seeds = new Set(release.ties.map((tie) => tie.seedKey));
    (seeds.size >= 2 ? multi : single).push(release);
  }
  const byRank = (a: T, b: T) =>
    weight(b) - weight(a) || (b.year ?? -1) - (a.year ?? -1) || a.name.localeCompare(b.name) || a.id - b.id;
  multi.sort(byRank);
  return [...multi, ...single];
}

export function strongest<T extends { weight: number; name: string }>(items: T[], count: number): T[] {
  return [...items].sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name) || 0).slice(0, count);
}

/**
 * A shared artist is one bridge with two ends.
 * The release on the related label covers a seed label when that label issued it too.
 * Each remaining seed label keeps its own release.
 */
export function bridgeReleases<T extends { id: number; labelIds: number[] }>(
  related: T | null,
  onSeed: Map<number, T>,
  seedLabelIds: number[],
): T[] {
  const drawn: T[] = [];
  if (related) drawn.push(related);
  const covered = new Set(related?.labelIds ?? []);
  for (const labelId of seedLabelIds) {
    if (covered.has(labelId)) continue;
    const pick = onSeed.get(labelId);
    if (!pick || drawn.some((item) => item.id === pick.id)) continue;
    drawn.push(pick);
  }
  return drawn;
}

export function newest<T extends { year: number | null; id: number }>(items: T[]): T | null {
  if (items.length === 0) return null;
  return [...items].sort((a, b) => (b.year ?? -1) - (a.year ?? -1) || a.id - b.id)[0] ?? null;
}
