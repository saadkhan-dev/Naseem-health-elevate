/**
 * Router factory for the whole app — invoked by the TanStack Start runtime and
 * typed by the GENERATED `src/routeTree.gen.ts` (never edit that file).
 *
 * Each call builds a FRESH router plus its own `QueryClient`, so SSR requests
 * never share React Query cache; routes read that client from the router
 * context (`Route.useRouteContext()`, wired in `src/routes/__root.tsx`).
 *
 * `scrollRestoration` keeps native back/forward scroll behaviour (deep-link
 * flows that must not jump pass `resetScroll: false` — see `usePageFocus`);
 * `defaultPreloadStaleTime: 0` marks preloaded data immediately stale so each
 * data hook's own `staleTime` decides refetching.
 */
import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => {
  const queryClient = new QueryClient();

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
  });

  return router;
};
