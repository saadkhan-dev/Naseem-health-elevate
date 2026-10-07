/**
 * Boot-time error capture for the server.
 *
 * h3 often swallows the original throw into a generic 500 before the app can
 * log it, so this module records the original Error/stack out-of-band — via
 * global `error` and `unhandledrejection` listeners registered on first
 * import — and exposes a single-consume `consumeLastCapturedError()` for
 * `src/server.ts` to recover the real error for its page/log. Entries expire
 * after `TTL_MS`. The `globalThis.addEventListener` guard makes importing this
 * file in a browser harmless.
 */
// Captures the original Error out-of-band so server.ts can recover the stack
// when h3 has already swallowed the throw into a generic 500 Response.

let lastCapturedError: { error: unknown; at: number } | undefined;
const TTL_MS = 5_000;

function record(error: unknown) {
  lastCapturedError = { error, at: Date.now() };
}

if (typeof globalThis.addEventListener === "function") {
  globalThis.addEventListener("error", (event) => record((event as ErrorEvent).error ?? event));
  globalThis.addEventListener("unhandledrejection", (event) =>
    record((event as PromiseRejectionEvent).reason),
  );
}

export function consumeLastCapturedError(): unknown {
  if (!lastCapturedError) return undefined;
  if (Date.now() - lastCapturedError.at > TTL_MS) {
    lastCapturedError = undefined;
    return undefined;
  }
  const { error } = lastCapturedError;
  lastCapturedError = undefined;
  return error;
}
