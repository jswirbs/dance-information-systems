import { useNavigate, useRouterState, type HistoryState } from "@tanstack/react-router";
import { useCallback, useEffect, useRef } from "react";
import { api } from "./api";
import {
  applySummaries,
  catalogTitle,
  exploreSearchFrom,
  hrefFor,
  pathSearchFrom,
  resolveNav,
  sameNav,
  unnamedRefs,
  type NavState,
} from "./nav";

const fallbackSeed = Date.now();

function relatedQuery(searchStr: string): string {
  const raw = searchStr.startsWith("?") ? searchStr.slice(1) : searchStr;
  return new URLSearchParams(raw).get("related") ?? "";
}

export function useCatalogNav() {
  const location = useRouterState({ select: (state) => state.location });
  const go = useNavigate();
  const nav = resolveNav(location.pathname, location.search as Record<string, unknown>, location.state, fallbackSeed);
  const navRef = useRef(nav);
  navRef.current = nav;
  const locationRef = useRef(location);
  locationRef.current = location;

  const navigate = useCallback(
    (next: NavState, opts?: { replace?: boolean }) => {
      const current = locationRef.current;
      const resolved = resolveNav(current.pathname, current.search as Record<string, unknown>, current.state, fallbackSeed);
      const urlSame = `${current.pathname}${current.searchStr}` === hrefFor(next);
      if (sameNav(next, resolved) && urlSame) return;
      const replace = opts?.replace ?? false;
      const state = next as unknown as HistoryState;
      // Keep the panel where the user left it. This app is one screen, not a document.
      const resetScroll = false;
      if (next.mode === "path") {
        void go({ to: "/path", search: pathSearchFrom(next), state, replace, resetScroll });
        return;
      }
      void go({ to: "/explore", search: exploreSearchFrom(next), state, replace, resetScroll });
    },
    [go],
  );
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  return { nav, navigate, navRef, navigateRef, location };
}

/** Names for a cold load, and a random seed written into the URL, both as a replace of the current entry. */
export function useHydrateNav() {
  const catalog = useCatalogNav();
  const { nav, navigateRef, navRef, location } = catalog;

  const title = catalogTitle(nav);
  useEffect(() => {
    document.title = title;
  }, [title]);

  const missingKey = unnamedRefs(nav)
    .map((ref) => `${ref.type}:${ref.id}`)
    .join(",");

  useEffect(() => {
    if (!missingKey) return;
    let cancelled = false;
    const refs = missingKey.split(",").map((ref) => {
      const [type, id] = ref.split(":");
      return { type: type as "artist" | "label" | "release", id: Number(id) };
    });
    api
      .summary(refs)
      .then((rows) => {
        if (cancelled) return;
        navigateRef.current(applySummaries(navRef.current, rows), { replace: true });
      })
      .catch(() => {
        // Chips keep the placeholder. The next navigation can try again.
      });
    return () => {
      cancelled = true;
    };
  }, [missingKey, navigateRef, navRef]);

  const relatedParam = nav.mode === "explore" ? relatedQuery(location.searchStr) : "";
  const emittedRelated = nav.mode === "explore" && nav.explore.view === "related" ? (exploreSearchFrom(nav).related ?? "") : "";
  useEffect(() => {
    if (nav.mode !== "explore") return;
    if (relatedParam === emittedRelated) return;
    navigateRef.current(navRef.current, { replace: true });
  }, [nav.mode, relatedParam, emittedRelated, navigateRef, navRef]);

  const urlSeed = typeof (location.search as { seed?: unknown }).seed === "number" ? (location.search as { seed: number }).seed : null;
  useEffect(() => {
    if (nav.mode !== "path" || nav.path.kind !== "random") return;
    if (urlSeed === nav.path.seed) return;
    navigateRef.current(navRef.current, { replace: true });
  }, [nav.mode, nav.path.kind, nav.path.seed, urlSeed, navigateRef, navRef]);

  return catalog;
}
