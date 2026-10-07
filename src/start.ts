/**
 * TanStack Start instance — app-level request middleware for SSR + server fns.
 *
 * Together with `src/router.tsx` (router factory) and `src/server.ts` (Worker
 * entry) this is one of the three entry files that override the framework
 * defaults; the GENERATED `src/routeTree.gen.ts` type-imports `startInstance`.
 *
 * `errorMiddleware` runs SERVER-side around every request handler: an
 * unexpected throw becomes the branded HTML 500 (`src/lib/error-page.ts`),
 * while errors that already carry a `statusCode` (framework HTTP errors such
 * as 404) are rethrown untouched so the router renders the matching page.
 */
import { createStart, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";

const errorMiddleware = createMiddleware().server(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

export const startInstance = createStart(() => ({
  requestMiddleware: [errorMiddleware],
}));
