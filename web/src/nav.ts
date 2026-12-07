import type { EntitySummary, EntityType, ExploreMode, PathKind, SearchHit, Seed } from "../../shared/types";

export type EntityRef = { type: EntityType; id: number };

export type NavState = {
  v: 1;
  mode: "explore" | "path";
  explore: { seeds: SearchHit[]; open: EntityRef | null; view: ExploreMode; related: EntityType | null };
  path: {
    a: SearchHit | null;
    b: SearchHit | null;
    open: EntityRef | null;
    kind: PathKind;
    /** Remembered even while kind is shortest, so a kind toggle does not mint a new seed. */
    seed: number;
  };
};

export type ExploreSearch = {
  seeds: string;
  view: ExploreMode;
  open: string;
  related?: EntityType;
};

export function seedTypes(seeds: { type: EntityType }[]): EntityType[] {
  const types: EntityType[] = [];
  for (const seed of seeds) {
    if (!types.includes(seed.type)) types.push(seed.type);
  }
  return types;
}

function asEntityType(value: unknown): EntityType | null {
  return value === "artist" || value === "label" || value === "release" ? value : null;
}

/** A related target is written only when it is a present seed type other than the first. */
function keptRelated(seeds: string, related: EntityType | null): EntityType | undefined {
  const types = seedTypes(parseRefList(seeds));
  if (!related || !types.includes(related) || related === types[0]) return undefined;
  return related;
}

export type PathSearch = {
  a: string;
  b: string;
  kind: PathKind;
  seed?: number;
  open: string;
};

const REF = /^(artist|label|release):(\d+)$/;

export function canonicalRef(value: string): string {
  const match = REF.exec(value.trim());
  if (!match) return "";
  return `${match[1]}:${match[2]}`;
}

export function canonicalSeedList(value: string): string {
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const part of value.split(",")) {
    const ref = canonicalRef(part);
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return refs.join(",");
}

export function parseRef(value: string): EntityRef | null {
  const ref = canonicalRef(value);
  if (!ref) return null;
  const split = ref.split(":");
  return { type: split[0] as EntityType, id: Number(split[1]) };
}

export function parseRefList(value: string): EntityRef[] {
  if (!value) return [];
  return value.split(",").map((part) => parseRef(part)).filter((ref): ref is EntityRef => ref != null);
}

export function validateExploreSearch(search: Record<string, unknown>): ExploreSearch {
  const seeds = typeof search.seeds === "string" ? canonicalSeedList(search.seeds) : "";
  const related = keptRelated(seeds, asEntityType(search.related));
  return {
    seeds,
    view: search.view === "related" ? "related" : "connections",
    open: typeof search.open === "string" ? canonicalRef(search.open) : "",
    ...(related ? { related } : {}),
  };
}

export function validatePathSearch(search: Record<string, unknown>): PathSearch {
  const kind = search.kind === "random" ? "random" : "shortest";
  const seed = typeof search.seed === "number" && Number.isFinite(search.seed) ? Math.round(search.seed) : undefined;
  return {
    a: typeof search.a === "string" ? canonicalRef(search.a) : "",
    b: typeof search.b === "string" ? canonicalRef(search.b) : "",
    kind,
    open: typeof search.open === "string" ? canonicalRef(search.open) : "",
    ...(kind === "random" && seed != null ? { seed } : {}),
  };
}

/** Query string with a leading `?`, or empty. Defaults are omitted. Colons stay literal. */
export function stringifySearch(search: Record<string, unknown>): string {
  const parts: string[] = [];
  const seeds = typeof search.seeds === "string" ? canonicalSeedList(search.seeds) : "";
  if (seeds) parts.push(`seeds=${seeds}`);
  if (search.view === "related") parts.push("view=related");
  if (
    search.view === "related" &&
    (search.related === "artist" || search.related === "label" || search.related === "release")
  ) {
    parts.push(`related=${search.related}`);
  }
  const open = typeof search.open === "string" ? canonicalRef(search.open) : "";
  if (open) parts.push(`open=${open}`);
  const a = typeof search.a === "string" ? canonicalRef(search.a) : "";
  if (a) parts.push(`a=${a}`);
  const b = typeof search.b === "string" ? canonicalRef(search.b) : "";
  if (b) parts.push(`b=${b}`);
  if (search.kind === "random") {
    parts.push("kind=random");
    if (typeof search.seed === "number" && Number.isFinite(search.seed)) parts.push(`seed=${Math.round(search.seed)}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

export function parseSearch(searchStr: string): Record<string, unknown> {
  const raw = searchStr.startsWith("?") ? searchStr.slice(1) : searchStr;
  const params = new URLSearchParams(raw);
  const search: Record<string, unknown> = {};
  const seeds = canonicalSeedList(params.get("seeds") ?? "");
  if (seeds) search.seeds = seeds;
  if (params.get("view") === "related") search.view = "related";
  const related = asEntityType(params.get("related"));
  if (related) search.related = related;
  const open = canonicalRef(params.get("open") ?? "");
  if (open) search.open = open;
  const a = canonicalRef(params.get("a") ?? "");
  if (a) search.a = a;
  const b = canonicalRef(params.get("b") ?? "");
  if (b) search.b = b;
  if (params.get("kind") === "random") {
    search.kind = "random";
    const raw = params.get("seed");
    // Number(null) is 0, so a missing seed must not become a real seed.
    if (raw != null && raw !== "") {
      const seed = Number(raw);
      if (Number.isFinite(seed)) search.seed = Math.round(seed);
    }
  }
  return search;
}

export function refKey(ref: { type: string; id: number } | null | undefined): string {
  return ref ? `${ref.type}:${ref.id}` : "";
}

export function exploreSearchFrom(nav: NavState): ExploreSearch {
  const seeds = nav.explore.seeds.map((seed) => refKey(seed)).join(",");
  const related = nav.explore.view === "related" ? keptRelated(seeds, nav.explore.related) : undefined;
  return {
    seeds,
    view: nav.explore.view,
    open: refKey(nav.explore.open),
    ...(related ? { related } : {}),
  };
}

export function pathSearchFrom(nav: NavState): PathSearch {
  return {
    a: refKey(nav.path.a),
    b: refKey(nav.path.b),
    kind: nav.path.kind,
    open: refKey(nav.path.open),
    ...(nav.path.kind === "random" ? { seed: nav.path.seed } : {}),
  };
}

export function hrefFor(nav: NavState): string {
  if (nav.mode === "path") return `/path${stringifySearch(pathSearchFrom(nav))}`;
  return `/explore${stringifySearch(exploreSearchFrom(nav))}`;
}

export function sameNav(a: NavState, b: NavState): boolean {
  return (
    a.mode === b.mode &&
    a.explore.view === b.explore.view &&
    (a.explore.related ?? null) === (b.explore.related ?? null) &&
    refKey(a.explore.open) === refKey(b.explore.open) &&
    hitsEqual(a.explore.seeds, b.explore.seeds) &&
    hitEqual(a.path.a, b.path.a) &&
    hitEqual(a.path.b, b.path.b) &&
    refKey(a.path.open) === refKey(b.path.open) &&
    a.path.kind === b.path.kind &&
    a.path.seed === b.path.seed
  );
}

export function catalogTitle(nav: NavState): string {
  if (nav.mode === "explore") {
    const named = nav.explore.seeds.filter((seed) => seed.name);
    if (named.length === 0) return "Explore";
    if (named.length === 1) return `Explore: ${named[0]!.name}`;
    return `Explore: ${named[0]!.name} +${named.length - 1}`;
  }
  const a = nav.path.a;
  const b = nav.path.b;
  if (a?.name && b?.name) return `Pathfinder: ${a.name} → ${b.name}`;
  if (a?.name) return `Pathfinder: ${a.name}`;
  if (b?.name) return `Pathfinder: ${b.name}`;
  return "Pathfinder";
}

export function unnamedRefs(nav: NavState): Seed[] {
  const refs: Seed[] = [];
  const push = (hit: SearchHit | null) => {
    if (!hit || hit.name) return;
    if (refs.some((ref) => ref.type === hit.type && ref.id === hit.id)) return;
    refs.push({ type: hit.type, id: hit.id });
  };
  for (const seed of nav.explore.seeds) push(seed);
  push(nav.path.a);
  push(nav.path.b);
  return refs;
}

export function applySummaries(nav: NavState, rows: EntitySummary[]): NavState {
  const byKey = new Map(rows.map((row) => [refKey(row), row]));
  const fill = (hit: SearchHit | null): SearchHit | null => {
    if (!hit || hit.name) return hit;
    const row = byKey.get(refKey(hit));
    if (!row || row.missing || !row.name) return { ...hit, name: fallbackName(hit.type, hit.id) };
    return {
      type: hit.type,
      id: hit.id,
      name: row.name,
      thumbUrl: row.thumbUrl,
      disambiguator: row.disambiguator,
    };
  };
  return {
    ...nav,
    explore: { ...nav.explore, seeds: nav.explore.seeds.map((seed) => fill(seed) ?? seed) },
    path: { ...nav.path, a: fill(nav.path.a), b: fill(nav.path.b) },
  };
}

export function resolveNav(pathname: string, search: Record<string, unknown>, state: unknown, fallbackSeed: number): NavState {
  const mode = pathname === "/path" ? "path" : "explore";
  const loose = looseSearch(search);
  const snap = readSnapshot(state, mode, loose);
  const seed =
    mode === "path" && loose.kind === "random" && loose.seed != null
      ? loose.seed
      : typeof snap?.path.seed === "number"
        ? snap.path.seed
        : fallbackSeed;
  return {
    v: 1,
    mode,
    explore: {
      seeds: mode === "explore" ? hitsFrom(parseRefList(loose.seeds), snap?.explore.seeds) : (snap?.explore.seeds ?? []),
      open: mode === "explore" ? parseRef(loose.open) : (snap?.explore.open ?? null),
      view: mode === "explore" ? loose.view : (snap?.explore.view ?? "connections"),
      related: mode === "explore" ? (keptRelated(loose.seeds, loose.related) ?? null) : (snap?.explore.related ?? null),
    },
    path: {
      a: mode === "path" ? hitFromRef(loose.a, snap?.path.a) : (snap?.path.a ?? null),
      b: mode === "path" ? hitFromRef(loose.b, snap?.path.b) : (snap?.path.b ?? null),
      open: mode === "path" ? parseRef(loose.open) : (snap?.path.open ?? null),
      kind: mode === "path" ? loose.kind : (snap?.path.kind ?? "shortest"),
      seed,
    },
  };
}

export function displayName(name: string): string {
  return name || "…";
}

function looseSearch(search: Record<string, unknown>) {
  return {
    seeds: typeof search.seeds === "string" ? canonicalSeedList(search.seeds) : "",
    view: search.view === "related" ? "related" : "connections",
    related: asEntityType(search.related),
    open: typeof search.open === "string" ? canonicalRef(search.open) : "",
    a: typeof search.a === "string" ? canonicalRef(search.a) : "",
    b: typeof search.b === "string" ? canonicalRef(search.b) : "",
    kind: search.kind === "random" ? "random" : "shortest",
    seed: typeof search.seed === "number" && Number.isFinite(search.seed) ? Math.round(search.seed) : null,
  } as const;
}

function readSnapshot(
  state: unknown,
  mode: "explore" | "path",
  loose: ReturnType<typeof looseSearch>,
): NavState | null {
  if (!isNavState(state) || state.mode !== mode) return null;
  if (mode === "explore") {
    const seeds = state.explore.seeds.map((seed) => refKey(seed)).join(",");
    if (seeds !== loose.seeds || refKey(state.explore.open) !== loose.open) return null;
    return state;
  }
  if (refKey(state.path.a) !== loose.a || refKey(state.path.b) !== loose.b || refKey(state.path.open) !== loose.open) return null;
  return state;
}

function isNavState(state: unknown): state is NavState {
  if (!state || typeof state !== "object") return false;
  const value = state as Partial<NavState>;
  if (value.v !== 1 || (value.mode !== "explore" && value.mode !== "path")) return false;
  if (!value.explore || !Array.isArray(value.explore.seeds) || (value.explore.view !== "connections" && value.explore.view !== "related")) {
    return false;
  }
  const related = value.explore.related;
  if (related != null && related !== "artist" && related !== "label" && related !== "release") return false;
  if (!value.path || (value.path.kind !== "shortest" && value.path.kind !== "random")) return false;
  // A missing seed must not throw the snapshot away. That is what kept the names.
  if (value.path.seed != null && typeof value.path.seed !== "number") return false;
  return true;
}

function hitsFrom(refs: EntityRef[], named: SearchHit[] | undefined): SearchHit[] {
  if (named && named.length === refs.length && named.every((hit, index) => refKey(hit) === refKey(refs[index]))) return named;
  return refs.map(placeholder);
}

function hitFromRef(ref: string, named: SearchHit | null | undefined): SearchHit | null {
  const parsed = parseRef(ref);
  if (!parsed) return null;
  if (named && refKey(named) === ref) return named;
  return placeholder(parsed);
}

function placeholder(ref: EntityRef): SearchHit {
  return { type: ref.type, id: ref.id, name: "", thumbUrl: null, disambiguator: null };
}

function fallbackName(type: EntityType, id: number): string {
  const label = type === "artist" ? "Artist" : type === "label" ? "Label" : "Release";
  return `${label} ${id}`;
}

function hitsEqual(a: SearchHit[], b: SearchHit[]): boolean {
  return a.length === b.length && a.every((hit, index) => hitEqual(hit, b[index] ?? null));
}

function hitEqual(a: SearchHit | null, b: SearchHit | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  return a.type === b.type && a.id === b.id && a.name === b.name && a.thumbUrl === b.thumbUrl && a.disambiguator === b.disambiguator;
}
