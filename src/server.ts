/**
 * Cloudflare Worker entry — the outermost `fetch` handler of the deployed app.
 *
 * TanStack Start uses this file INSTEAD of its built-in default server entry
 * (the same override convention as `src/start.ts` and `src/router.tsx`), so
 * every SSR page and server function produced by the Nitro `cloudflare-module`
 * build is served through the default export below.
 *
 * It (1) lazily loads the framework server entry once per isolate, (2) turns
 * the JSON 500s h3 swallows for crashed handlers back into the branded HTML
 * error page, and (3) serves that page when the entry itself throws. The real
 * stack is recovered out-of-band from `src/lib/error-capture.ts`.
 *
 * Server-only: never import client/browser code from this file.
 */
import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

/**
 * Framework server entry, imported once per isolate: the promise is memoized
 * so concurrent first requests share a single dynamic import.
 */
async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m as { default?: ServerEntry }).default ?? (m as unknown as ServerEntry),
    );
  }
  return serverEntryPromise;
}

function brandedErrorResponse(): Response {
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/**
 * True only for h3's exact unhandled-throw payload — `{unhandled: true,
 * message: "HTTPError", status?}` with no extra keys — so an application that
 * legitimately returns JSON with status >= 500 is never replaced by the
 * branded page.
 */
function isCatastrophicSsrErrorBody(body: string, responseStatus: number): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return false;
  }

  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return false;
  }

  const fields = payload as Record<string, unknown>;
  const expectedKeys = new Set(["message", "status", "unhandled"]);
  if (!Object.keys(fields).every((key) => expectedKeys.has(key))) {
    return false;
  }

  return (
    fields.unhandled === true &&
    fields.message === "HTTPError" &&
    (fields.status === undefined || fields.status === responseStatus)
  );
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isCatastrophicSsrErrorBody(body, response.status)) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return brandedErrorResponse();
}

export default {
  /**
   * Serve one request: delegate to the framework entry, normalize any
   * response that hides an SSR crash behind a plain 500, and answer with the
   * branded HTML error page if the entry throws outright (the error is
   * logged first).
   */
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return brandedErrorResponse();
    }
  },
};
