import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_NODE_CAP, MAX_NODE_CAP, MIN_NODE_CAP, RELATED_LIST_LIMIT } from "../../shared/constants";
import type { AboutMention, EntityDetail, EntityType, GraphPayload, ImageNodeResult, PathPayload, RelatedRow, SearchHit, Seed } from "../../shared/types";
import { ApiError, api } from "./api";
import { imageKey, onImages, requestImages } from "./images";
import { EMPTY_GROWTH, cachedDetail, exploreCache, pathCache, storeDetail, type GraphGrowth } from "./cache";
import { ExplorePanel } from "./ExplorePanel";
import { GraphView } from "./GraphView";
import { hrefFor, refKey, sameNav, seedTypes, type NavState } from "./nav";
import { PathPanel, pathProblemTitle } from "./PathPanel";
import { usePref } from "./prefs";
import { DEFAULT_SHOW, SHOW_PREF, parseShow, serializeShow } from "./showGraph";
import { SearchSuggest } from "./SearchSuggest";
import { ThemeToggle } from "./theme";
import { OverflowInput } from "./tooltip";
import { Detail, MissingDetail, type DetailAction } from "./ui";
import { useHydrateNav } from "./useNav";

function detailMatches(record: EntityDetail | null, open: { type: EntityType; id: number } | null): record is EntityDetail {
  if (!record || !open || record.type !== open.type) return false;
  return record.id === open.id || record.editionId === open.id;
}

function hitFrom(record: EntityDetail): SearchHit {
  return {
    type: record.type,
    id: record.id,
    name: record.name,
    thumbUrl: record.thumbUrl,
    disambiguator: null,
  };
}

function nodeHit(node: { entityType: EntityType; discogsId: number; name: string }): SearchHit {
  return {
    type: node.entityType,
    id: node.discogsId,
    name: node.name,
    thumbUrl: null,
    disambiguator: null,
  };
}

function parseNodeCap(raw: string): number | null {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_NODE_CAP || value > MAX_NODE_CAP) return null;
  return value;
}

function exploreCacheKey(seeds: SearchHit[], view: string, cap: number, related: string): string {
  return `${view}|${related}|${cap}|${seeds.map((seed) => refKey(seed)).join(",")}`;
}

function pathCacheKey(a: SearchHit, b: SearchHit, kind: string, seed: number, showKey: string): string {
  return `${refKey(a)}|${refKey(b)}|${kind}|${seed}|${showKey}`;
}

function appliedSeedOf(payload: PathPayload, requested: number): number {
  return typeof payload.appliedSeed === "number" && Number.isFinite(payload.appliedSeed) ? payload.appliedSeed : requested;
}

/** Two stops with no walk between them. The graph shows them unconnected. */
function stopsGraph(stops: Array<SearchHit | null>): GraphPayload | null {
  const present = stops.filter((stop): stop is SearchHit => stop != null);
  if (present.length < 2) return null;
  return {
    nodes: present.map((stop) => ({
      id: `${stop.type}:${stop.id}`,
      entityType: stop.type,
      discogsId: stop.id,
      name: stop.name || "…",
      seed: true,
      thumbUrl: stop.thumbUrl,
    })),
    links: [],
  };
}

function pathSignature(payload: PathPayload | null): string {
  return payload?.nodes.map((node) => node.id).join(">") ?? "";
}

/** The path response already knows the stop names. Use them when history has only the ids. */
function withStopNames(nav: NavState, payload: PathPayload): NavState {
  const a = namedStop(nav.path.a, payload);
  const b = namedStop(nav.path.b, payload);
  if (a === nav.path.a && b === nav.path.b) return nav;
  return { ...nav, path: { ...nav.path, a, b } };
}

function withThumb<T extends { thumbUrl: string | null }>(row: T, item: ImageNodeResult | undefined): T {
  if (!item || item.status !== "ready") return row;
  const thumbUrl = item.thumbUrl ?? item.imageUrl;
  if (!thumbUrl || row.thumbUrl === thumbUrl) return row;
  return { ...row, thumbUrl };
}

function withGraphThumbs(graph: GraphPayload | null, byKey: Map<string, ImageNodeResult>): GraphPayload | null {
  if (!graph) return graph;
  let changed = false;
  const nodes = graph.nodes.map((node) => {
    const item = byKey.get(imageKey(node.entityType, node.discogsId));
    if (!item || item.status !== "ready") return node;
    const thumbUrl = item.thumbUrl ?? item.imageUrl;
    if (!thumbUrl || node.thumbUrl === thumbUrl) return node;
    changed = true;
    return { ...node, thumbUrl };
  });
  return changed ? { ...graph, nodes } : graph;
}

function withPathThumbs(payload: PathPayload | null, byKey: Map<string, ImageNodeResult>): PathPayload | null {
  if (!payload) return payload;
  const nodes = withGraphThumbs(payload, byKey);
  let changed = nodes !== payload;
  const rows = payload.rows.map((row) => {
    const next = withThumb(row, byKey.get(imageKey(row.type, row.id)));
    if (next !== row) changed = true;
    return next;
  });
  if (!changed || !nodes) return payload;
  return { ...payload, nodes: nodes.nodes, rows };
}

function namedStop(hit: SearchHit | null, payload: PathPayload): SearchHit | null {
  if (!hit || hit.name) return hit;
  const node = payload.nodes.find((item) => item.entityType === hit.type && item.discogsId === hit.id && item.name);
  if (!node) return hit;
  return { ...hit, name: node.name };
}

export function App() {
  const { nav, navigate, navRef, location } = useHydrateNav();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchedQuery, setSearchedQuery] = useState<string | null>(null);
  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [missing, setMissing] = useState<AboutMention | null>(null);
  const [detailEpoch, setDetailEpoch] = useState(0);
  const [imageMisses, setImageMisses] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listHoverId, setListHoverId] = useState<string | null>(null);
  const [graphHoverId, setGraphHoverId] = useState<string | null>(null);
  const detailToken = useRef(0);
  const missingRef = useRef(false);

  const mode = nav.mode;
  const seeds = nav.explore.seeds;
  const exploreMode = nav.explore.view;
  const [rows, setRows] = useState<RelatedRow[]>([]);
  const [graph, setGraph] = useState<GraphPayload | null>(null);
  const [growth, setGrowth] = useState<GraphGrowth>(EMPTY_GROWTH);
  const [exploreError, setExploreError] = useState<string | null>(null);
  const [exploreLoading, setExploreLoading] = useState(false);
  const [nodeCap, setNodeCap] = usePref("dis-node-cap", DEFAULT_NODE_CAP, parseNodeCap, (value) => String(value));
  const [graphCap, setGraphCap] = useState(nodeCap);

  const stops: Array<SearchHit | null> = [nav.path.a, nav.path.b];
  const [focused, setFocused] = useState(0);
  const pathKind = nav.path.kind;
  const pathSeed = nav.path.seed;
  const [pathShow] = usePref(SHOW_PREF, DEFAULT_SHOW, parseShow, serializeShow);
  const pathShowKey = serializeShow(pathShow);
  const regenEpoch = useRef(0);
  const rolling = useRef(false);
  const rollBumps = useRef(0);
  const shownPath = useRef("");
  const [pathPayload, setPathPayload] = useState<PathPayload | null>(null);
  const [pathError, setPathError] = useState<string | null>(null);
  const [pathLoading, setPathLoading] = useState(false);

  const relatedTarget = exploreMode === "related" ? (nav.explore.related ?? seeds[0]?.type ?? "") : "";
  const exploreKey = exploreCacheKey(seeds, exploreMode, graphCap, relatedTarget);
  const exploreKeyRef = useRef(exploreKey);
  exploreKeyRef.current = exploreKey;
  const pathKey =
    nav.path.a && nav.path.b ? pathCacheKey(nav.path.a, nav.path.b, pathKind, pathSeed, pathShowKey) : "";
  const open = mode === "explore" ? nav.explore.open : nav.path.open;
  const openKey = `${mode}:${open ? refKey(open) : ""}`;

  function go(next: NavState, opts?: { replace?: boolean }): boolean {
    const url = `${location.pathname}${location.searchStr}`;
    if (sameNav(next, nav) && url === hrefFor(next)) return false;
    missingRef.current = false;
    setMissing(null);
    navigate(next, opts);
    return true;
  }

  function openDetail(type: EntityType, id: number) {
    const target = { type, id };
    const next =
      nav.mode === "path"
        ? { ...nav, path: { ...nav.path, open: target } }
        : { ...nav, explore: { ...nav.explore, open: target } };
    if (go(next)) return;
    if (!missingRef.current) return;
    missingRef.current = false;
    setMissing(null);
    setDetailEpoch((value) => value + 1);
  }

  useEffect(() => {
    const handle = setTimeout(() => setGraphCap(nodeCap), 250);
    return () => clearTimeout(handle);
  }, [nodeCap]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 1) {
      setHits([]);
      setSearchError(null);
      setSearchedQuery(null);
      return;
    }
    let cancelled = false;
    const handle = setTimeout(() => {
      api
        .search(q)
        .then((next) => {
          if (cancelled) return;
          setHits(next);
          setSearchError(null);
          setSearchedQuery(q);
        })
        .catch((reason) => {
          if (cancelled) return;
          setHits([]);
          setSearchedQuery(null);
          setSearchError(reason instanceof Error ? reason.message : String(reason));
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [query]);

  useEffect(() => {
    // A history change drops the local "not in catalog" view. Opening that view does not change openKey.
    missingRef.current = false;
    setMissing(null);
    const current = navRef.current;
    const requested = current.mode === "explore" ? current.explore.open : current.path.open;
    if (!requested) {
      setDetail(null);
      setSelectedId(null);
      return;
    }
    const key = refKey(requested);
    const token = ++detailToken.current;
    const cached = cachedDetail(key);
    if (cached) {
      setDetail(cached);
      setSelectedId(`${cached.type}:${cached.id}`);
      return;
    }
    setSelectedId(key);
    api
      .entity(requested.type, requested.id)
      .then((record) => {
        if (token !== detailToken.current) return;
        storeDetail(key, record);
        setDetail(record);
        setSelectedId(`${record.type}:${record.id}`);
      })
      .catch((error) => {
        if (token !== detailToken.current) return;
        if (error instanceof ApiError && error.status === 404) {
          setDetail(null);
          setSelectedId(null);
          missingRef.current = true;
          setMissing({ entity: requested.type, id: requested.id, name: `${requested.type} ${requested.id}`, inCatalog: false });
          return;
        }
        const loaded = cachedDetail(key);
        setSelectedId(loaded ? `${loaded.type}:${loaded.id}` : null);
      });
    return () => {
      detailToken.current += 1;
    };
  }, [openKey, detailEpoch, navRef]);

  const imageNeed = useMemo(() => {
    const refs: { type: EntityType; id: number; imageUrl: string | null; thumbUrl: string | null }[] = [];
    const seen = new Set<string>();
    const add = (type: EntityType, id: number, imageUrl: string | null, thumbUrl: string | null) => {
      const key = imageKey(type, id);
      if (imageUrl || thumbUrl || imageMisses.has(key) || seen.has(key)) return;
      seen.add(key);
      refs.push({ type, id, imageUrl, thumbUrl });
    };
    if (detail && open && detailMatches(detail, open)) add(detail.type, detail.id, detail.imageUrl, detail.thumbUrl);
    if (mode === "explore") {
      for (const row of rows) add(row.type, row.id, null, row.thumbUrl);
    }
    if (mode === "path" && pathPayload) {
      const thumbs = new Map(
        pathPayload.nodes.filter((node) => node.entityType === "release").map((node) => [node.discogsId, node.thumbUrl ?? null]),
      );
      for (const track of pathPayload.tracks) add("release", track.releaseId, null, thumbs.get(track.releaseId) ?? null);
    }
    return refs;
  }, [detail, imageMisses, mode, open, pathPayload, rows]);

  useEffect(() => {
    return onImages((items) => {
      const byKey = new Map(items.map((item) => [imageKey(item.type, item.id), item]));
      const misses = items.filter((item) => item.status === "miss" || item.status === "unavailable").map((item) => imageKey(item.type, item.id));
      if (misses.length > 0) {
        setImageMisses((current) => {
          let next: Set<string> | null = null;
          for (const key of misses) {
            if (current.has(key)) continue;
            next ??= new Set(current);
            next.add(key);
          }
          return next ?? current;
        });
      }
      setDetail((current) => {
        if (!current) return current;
        const item = byKey.get(imageKey(current.type, current.id));
        if (!item || item.status !== "ready") return current;
        if (current.imageUrl === item.imageUrl && current.thumbUrl === item.thumbUrl) return current;
        const next = { ...current, imageUrl: item.imageUrl, thumbUrl: item.thumbUrl };
        storeDetail(imageKey(current.type, current.id), next);
        return next;
      });
      setRows((current) => {
        const next = current.map((row) => withThumb(row, byKey.get(imageKey(row.type, row.id))));
        if (next.every((row, index) => row === current[index])) return current;
        const entry = exploreCache.get(exploreKeyRef.current);
        if (entry) entry.rows = next;
        return next;
      });
      setGraph((current) => {
        const next = withGraphThumbs(current, byKey);
        const entry = exploreCache.get(exploreKeyRef.current);
        if (entry && next && next !== current) entry.graph = next;
        return next;
      });
      setGrowth((current) => {
        const extra = withGraphThumbs(current.extra, byKey);
        if (!extra || extra === current.extra) return current;
        const next = { ...current, extra };
        const entry = exploreCache.get(exploreKeyRef.current);
        if (entry) entry.growth = next;
        return next;
      });
      setPathPayload((current) => withPathThumbs(current, byKey));
    });
  }, []);

  useEffect(() => {
    if (imageNeed.length === 0) return;
    const controller = new AbortController();
    void requestImages(
      imageNeed.map((node) => ({ type: node.type, id: node.id })),
      controller.signal,
    );
    return () => controller.abort();
  }, [imageNeed]);

  useEffect(() => {
    if (seeds.length === 0) {
      setRows([]);
      setGraph(null);
      setGrowth(EMPTY_GROWTH);
      setExploreLoading(false);
      return;
    }
    const body: Seed[] = seeds.map(({ type, id }) => ({ type, id }));
    const listLimit = exploreMode === "connections" ? graphCap : RELATED_LIST_LIMIT;
    const target = exploreMode === "related" ? (seeds[0] ? (nav.explore.related ?? seeds[0].type) : undefined) : undefined;
    const cached = exploreCache.get(exploreKey);
    if (cached) {
      setRows(cached.rows);
      setGraph(cached.graph);
      setGrowth(cached.growth);
      setExploreError(null);
      setExploreLoading(false);
      return;
    }
    let cancelled = false;
    setExploreError(null);
    setExploreLoading(true);
    setRows([]);
    setGraph(null);
    setGrowth(EMPTY_GROWTH);
    Promise.all([api.related(body, exploreMode, listLimit, target), api.graph(body, exploreMode, graphCap, target)])
      .then(([nextRows, nextGraph]) => {
        if (cancelled) return;
        const entry = {
          rows: nextRows,
          graph: nextGraph,
          growth: { extra: { nodes: [], links: [] }, exhausted: new Set<string>(), removed: new Set<string>() },
        };
        exploreCache.set(exploreKey, entry);
        setRows(nextRows);
        setGraph(nextGraph);
        setGrowth(entry.growth);
        setExploreLoading(false);
      })
      .catch((reason) => {
        if (cancelled) return;
        setRows([]);
        setGraph(null);
        setGrowth(EMPTY_GROWTH);
        setExploreError(reason instanceof Error ? reason.message : String(reason));
        setExploreLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // The key already covers the seeds, the view, and the debounced cap. Seed array identity changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exploreKey]);

  function rollRandom() {
    rolling.current = true;
    rollBumps.current = 0;
    go({ ...nav, path: { ...nav.path, kind: "random", seed: Date.now() } });
  }

  function rememberPath(payload: PathPayload, a: SearchHit, b: SearchHit, kind: string, requested: number) {
    const current = navRef.current;
    if (current.mode !== "path") return;
    if (refKey(current.path.a) !== refKey(a) || refKey(current.path.b) !== refKey(b)) return;
    if (current.path.kind !== kind || current.path.seed !== requested) return;
    const applied = appliedSeedOf(payload, requested);
    let next = withStopNames(current, payload);
    if (kind === "random" && applied !== requested) next = { ...next, path: { ...next.path, seed: applied } };
    if (next !== current) navigateRef.current(next, { replace: true });
  }

  const shown = pathSignature(pathPayload);
  if (shown) shownPath.current = shown;

  useEffect(() => {
    regenEpoch.current += 1;
    const readyA = navRef.current.path.a;
    const readyB = navRef.current.path.b;
    if (!readyA || !readyB || !pathKey) {
      setPathPayload(null);
      setPathLoading(false);
      return;
    }
    const cached = pathCache.get(pathKey);
    if (cached) {
      rolling.current = false;
      shownPath.current = pathSignature(cached);
      setPathPayload(cached);
      setPathError(null);
      setPathLoading(false);
      rememberPath(cached, readyA, readyB, navRef.current.path.kind, navRef.current.path.seed);
      return;
    }
    let cancelled = false;
    setPathError(null);
    setPathLoading(true);
    setPathPayload(null);
    const kind = navRef.current.path.kind;
    const seed = navRef.current.path.seed;
    api
      .path(
        [readyA, readyB].map(({ type, id }) => ({ type, id })),
        kind,
        seed,
        undefined,
        pathShow,
      )
      .then((payload) => {
        if (cancelled) return;
        const signature = pathSignature(payload);
        // A new seed that redraws the walk already on screen: try the next seed.
        // The seed that lands in the URL is one that reproduces this route.
        if (
          rolling.current &&
          shownPath.current &&
          signature === shownPath.current &&
          payload.fallback !== "shortest" &&
          rollBumps.current < 3
        ) {
          rollBumps.current += 1;
          const latest = navRef.current;
          navigateRef.current(
            { ...latest, path: { ...latest.path, kind: "random", seed: seed + 1 } },
            { replace: true },
          );
          return;
        }
        rolling.current = false;
        rollBumps.current = 0;
        shownPath.current = signature;
        const applied = appliedSeedOf(payload, seed);
        pathCache.set(pathCacheKey(readyA, readyB, kind, applied, pathShowKey), payload);
        setPathPayload(payload);
        setPathLoading(false);
        rememberPath(payload, readyA, readyB, kind, seed);
      })
      .catch((reason) => {
        if (cancelled) return;
        setPathPayload(null);
        setPathLoading(false);
        setPathError(reason instanceof ApiError ? reason.code : "failed");
      });
    return () => {
      cancelled = true;
    };
  }, [pathKey, navRef]);

  function rememberGrowth(key: string, next: GraphGrowth) {
    if (key !== exploreKeyRef.current) return;
    const entry = exploreCache.get(key);
    if (entry) entry.growth = next;
    setGrowth(next);
  }

  function removeGraphNode(node: { entityType: EntityType; discogsId: number; seed: boolean }) {
    if (node.seed) return;
    const id = `${node.entityType}:${node.discogsId}`;
    if (growth.removed.has(id)) return;
    const removed = new Set(growth.removed);
    removed.add(id);
    // The node leaves this neighborhood. The drawn graph then drops anyone left with no path to a seed.
    rememberGrowth(exploreKey, { ...growth, removed });
  }

  function startPath(node: { entityType: EntityType; discogsId: number; name: string }) {
    setQuery("");
    setHits([]);
    setFocused(1);
    setPathError(null);
    const hit = nodeHit(node);
    go({
      ...nav,
      mode: "path",
      path: { ...nav.path, a: hit, b: null, open: { type: hit.type, id: hit.id } },
    });
  }

  function exploreNode(node: { entityType: EntityType; discogsId: number; name: string }) {
    setQuery("");
    setHits([]);
    const hit = nodeHit(node);
    go({
      ...nav,
      mode: "explore",
      explore: { ...nav.explore, seeds: [hit], open: { type: hit.type, id: hit.id }, related: null },
    });
  }

  function addSeed(hit: SearchHit) {
    setQuery("");
    setHits([]);
    const exists = seeds.some((seed) => seed.type === hit.type && seed.id === hit.id);
    go({
      ...nav,
      mode: "explore",
      explore: {
        ...nav.explore,
        seeds: exists ? seeds : [...seeds, hit],
        open: { type: hit.type, id: hit.id },
      },
    });
  }

  function fillStop(hit: SearchHit, index = focused) {
    setQuery("");
    setHits([]);
    const other = stops.find((stop, slot) => slot !== index && stop?.type === hit.type && stop.id === hit.id);
    if (other) {
      setPathError(hit.type === "artist" ? "same_artist" : hit.type === "label" ? "same_label" : "same_release");
      return;
    }
    setPathError(null);
    const nextStops = stops.map((stop, slot) => (slot === index ? hit : stop));
    setFocused(index === 0 && stops[1] == null ? 1 : index);
    go({
      ...nav,
      mode: "path",
      path: {
        ...nav.path,
        a: nextStops[0] ?? null,
        b: nextStops[1] ?? null,
        open: { type: hit.type, id: hit.id },
      },
    });
  }

  function showMissing(mention: AboutMention) {
    detailToken.current += 1;
    missingRef.current = true;
    setDetail(null);
    setSelectedId(null);
    setMissing(mention);
  }

  function openMention(mention: AboutMention) {
    if (mention.inCatalog && mention.id != null && mention.entity !== "master") {
      openDetail(mention.entity, mention.id);
      return;
    }
    showMissing(mention);
  }

  function replaceSeed(hit: SearchHit) {
    setQuery("");
    setHits([]);
    const same = seeds.length === 1 && seeds[0]?.type === hit.type && seeds[0]?.id === hit.id;
    go({
      ...nav,
      mode: "explore",
      explore: {
        ...nav.explore,
        seeds: same ? seeds : [hit],
        open: { type: hit.type, id: hit.id },
        related: same ? nav.explore.related : null,
      },
    });
  }

  function removeSeed(hit: SearchHit) {
    const nextSeeds = seeds.filter((seed) => !(seed.type === hit.type && seed.id === hit.id));
    const types = seedTypes(nextSeeds);
    const current = nav.explore.related;
    const related = current && types.includes(current) && current !== types[0] ? current : null;
    go({
      ...nav,
      explore: { ...nav.explore, seeds: nextSeeds, related },
    });
  }

  function toggleSeed(node: { entityType: EntityType; discogsId: number; name: string; seed: boolean }) {
    if (node.seed) {
      removeSeed(nodeHit(node));
      return;
    }
    addSeed(nodeHit(node));
  }

  const cachedOpen = open ? cachedDetail(refKey(open)) : undefined;
  // The detail state can still belong to the mode we just left. Prefer the cache for this open ref, and don't show either over the missing view.
  const visibleDetail = missing
    ? null
    : detailMatches(detail, open)
      ? detail
      : cachedOpen ?? null;

  const detailIsSeed = visibleDetail != null && seeds.some((seed) => seed.type === visibleDetail.type && seed.id === visibleDetail.id);

  const detailActions: DetailAction[] | undefined =
    visibleDetail == null
      ? undefined
      : mode === "path"
        ? [
            {
              label: "Set A",
              onClick: () => fillStop(hitFrom(visibleDetail), 0),
            },
            {
              label: "Set B",
              onClick: () => fillStop(hitFrom(visibleDetail), 1),
            },
          ]
        : mode !== "explore"
          ? undefined
          : detailIsSeed
            ? [
                {
                  label: "Remove seed",
                  onClick: () => removeSeed(hitFrom(visibleDetail)),
                },
              ]
            : [
                {
                  label: "Add seed",
                  onClick: () => addSeed(hitFrom(visibleDetail)),
                },
                {
                  label: seeds.length > 1 ? "Replace seeds" : "Replace seed",
                  onClick: () => replaceSeed(hitFrom(visibleDetail)),
                },
              ];

  const pathGraph: GraphPayload | null =
    pathPayload && pathPayload.nodes.length > 0 ? { nodes: pathPayload.nodes, links: pathPayload.links } : stopsGraph(stops);
  const pathProblem = pathProblemTitle(pathError);
  const pathWaiting = stops.some((stop) => stop == null);
  const pathMissing = pathPayload != null && (pathPayload.shortestHops == null || pathPayload.nodes.length === 0);
  const pathEmpty =
    pathProblem ??
    (pathWaiting
      ? "Pick two entities to find a path from A to B."
      : pathLoading
        ? "Searching the catalog"
        : pathMissing
          ? `No path found within ${pathPayload.limit} hops.`
          : "Pick two entities to find a path from A to B.");

  return (
    <div className="page">
      <header>
        <h1>DANCE INFORMATION SYSTEMS</h1>
        <div className="toggle mode-toggle">
          <div className="mode-tabs" role="tablist" aria-label="Mode">
            <button type="button" role="tab" aria-selected={mode === "explore"} onClick={() => go({ ...nav, mode: "explore" })}>
              Explore
            </button>
            <button type="button" role="tab" aria-selected={mode === "path"} onClick={() => go({ ...nav, mode: "path" })}>
              Pathfinder
            </button>
          </div>
          <ThemeToggle />
        </div>
      </header>
      <main>
        <section className="panel">
          {mode === "explore" && (
            <>
              <p className="mode-lead"><strong>Explore</strong> the connections surrounding any artist(s), label(s), or release(s)</p>
              <label className="search">
                <span className="search-field">
                  <OverflowInput
                    tip={query || "Search artists, labels, or releases"}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onFocus={() => setSearchOpen(true)}
                    onBlur={() => setSearchOpen(false)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.currentTarget.blur();
                        return;
                      }
                      if (event.key === "Enter" && searchOpen && hits[0]) {
                        event.preventDefault();
                        addSeed(hits[0]);
                      }
                    }}
                    placeholder="Search artists, labels, or releases"
                    aria-label="Search artists, labels, or releases"
                    aria-expanded={searchOpen && searchedQuery != null && query.trim().length > 0}
                    aria-autocomplete="list"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  {searchOpen && searchedQuery != null && query.trim().length > 0 && (
                    <SearchSuggest hits={hits} onPick={(hit) => addSeed(hit)} />
                  )}
                </span>
              </label>
              {searchError && <p className="error">{searchError}</p>}
            </>
          )}
          {mode === "explore" ? (
            <ExplorePanel
              seeds={seeds}
              mode={exploreMode}
              rows={rows}
              graph={graph}
              error={exploreError}
              loading={exploreLoading}
              onRemoveSeed={removeSeed}
              relatedType={nav.explore.related ?? seeds[0]?.type ?? null}
              onMode={(view) => go({ ...nav, explore: { ...nav.explore, view } }, { replace: true })}
              onRelated={(type) =>
                go(
                  {
                    ...nav,
                    explore: {
                      ...nav.explore,
                      view: "related",
                      related: type === seeds[0]?.type ? null : type,
                    },
                  },
                  { replace: true },
                )
              }
              onOpen={openDetail}
              onHighlight={setListHoverId}
              hoverId={graphHoverId ?? listHoverId}
              selectedId={selectedId}
              onToggleSeed={toggleSeed}
              onReplaceSeed={(node) => replaceSeed(nodeHit(node))}
              onStartPath={startPath}
              onRemoveNode={removeGraphNode}
              removed={growth.removed}
              extra={growth.extra}
            />
          ) : (
            <PathPanel
              stops={stops}
              focused={focused}
              kind={pathKind}
              payload={pathPayload}
              error={pathError}
              loading={pathLoading}
              onFocus={setFocused}
              onPick={fillStop}
              onClear={(index) => {
                const nextStops = stops.map((stop, slot) => (slot === index ? null : stop));
                setFocused(index);
                setPathError(null);
                go({ ...nav, path: { ...nav.path, a: nextStops[0] ?? null, b: nextStops[1] ?? null } });
              }}
              onKind={(kind) => {
                if (kind === "random") rollRandom();
                else go({ ...nav, path: { ...nav.path, kind } }, { replace: true });
              }}
              onRegenerate={rollRandom}
              onOpen={openDetail}
            />
          )}
          {visibleDetail && (
            <Detail
              record={visibleDetail}
              actions={detailActions}
              onOpen={openDetail}
              onMention={openMention}
            />
          )}
          {!visibleDetail && missing && <MissingDetail mention={missing} />}
        </section>
        <section className="map">
          {mode === "explore" ? (
            <GraphView
              payload={graph}
              selectedId={selectedId}
              highlightId={listHoverId}
              onHighlight={setGraphHoverId}
              nodeCap={nodeCap}
              onNodeCapChange={setNodeCap}
              onSelect={openDetail}
              seedCount={seeds.length}
              growth={growth}
              growthKey={exploreKey}
              onGrowth={rememberGrowth}
              onToggleSeed={toggleSeed}
              onReplaceSeed={(node) => replaceSeed(nodeHit(node))}
              onRemoveNode={removeGraphNode}
              relatedType={exploreMode === "related" ? (nav.explore.related ?? seeds[0]?.type) : undefined}
              exploreMode={exploreMode}
              loading={exploreLoading}
              emptyMessage="Add a seed to draw the neighborhood."
              onStartPath={startPath}
            />
          ) : (
            <GraphView
              payload={pathGraph}
              selectedId={selectedId}
              nodeCap={nodeCap}
              onNodeCapChange={setNodeCap}
              onSelect={openDetail}
              onExploreNode={exploreNode}
              onSetStop={(node, index) => fillStop(nodeHit(node), index)}
              emptyMessage={pathEmpty}
              emptyItalic={pathProblem != null || pathMissing}
              loading={pathLoading}
              showNodeCap={false}
              layout="path"
            />
          )}
        </section>
      </main>
    </div>
  );
}
