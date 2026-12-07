import { createRootRoute, createRoute, createRouter, Outlet, redirect } from "@tanstack/react-router";
import type { EntityType } from "../../shared/types";
import { App } from "./App";
import { parseSearch, stringifySearch, validateExploreSearch, validatePathSearch, type ExploreSearch, type NavState } from "./nav";

const emptyExplore: ExploreSearch = { seeds: "", view: "connections", open: "" };
import { PlayerProvider } from "./player";
import { useCatalogNav } from "./useNav";

function Shell() {
  const { nav, navigate } = useCatalogNav();
  return (
    <PlayerProvider onOpen={(type, id) => openPlaying(nav, navigate, type, id)}>
      <App />
      <Outlet />
    </PlayerProvider>
  );
}

function openPlaying(
  nav: NavState,
  navigate: (next: NavState, opts?: { replace?: boolean }) => void,
  type: EntityType,
  id: number,
) {
  const open = { type, id };
  if (nav.mode === "path") navigate({ ...nav, path: { ...nav.path, open } });
  else navigate({ ...nav, explore: { ...nav.explore, open } });
}

const rootRoute = createRootRoute({ component: Shell });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/explore", search: emptyExplore, replace: true });
  },
});

const exploreRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/explore",
  validateSearch: validateExploreSearch,
  component: () => null,
});

const pathRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/path",
  validateSearch: validatePathSearch,
  component: () => null,
});

const missingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "$",
  beforeLoad: () => {
    throw redirect({ to: "/explore", search: emptyExplore, replace: true });
  },
});

const routeTree = rootRoute.addChildren([indexRoute, exploreRoute, pathRoute, missingRoute]);

export const router = createRouter({
  routeTree,
  parseSearch,
  stringifySearch,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
