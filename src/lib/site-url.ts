/**
 * Public site origin used for auth redirects (signup confirmation / password reset).
 *
 * Prefers VITE_SITE_URL when it is a valid absolute http(s) origin. Falls back to
 * window.location.origin in browser contexts. Never falls back to a hardcoded
 * production domain. Returns undefined when no safe origin is available.
 */
function isValidHttpOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }

    const hasCredentials = Boolean(url.username || url.password);
    const hasPath = url.pathname !== "/";
    const hasQuery = Boolean(url.search);
    const hasHash = Boolean(url.hash);

    if (hasCredentials || hasPath || hasQuery || hasHash) {
      return undefined;
    }

    return url.origin;
  } catch {
    return undefined;
  }
}

export function getPublicSiteOrigin(): string | undefined {
  const configured = import.meta.env.VITE_SITE_URL?.trim();

  if (configured) {
    const origin = isValidHttpOrigin(configured);
    if (origin) {
      return origin;
    }
    console.error(
      "Invalid VITE_SITE_URL; expected an absolute http(s) origin with no credentials, path, query, or fragment.",
    );
  }

  if (typeof window !== "undefined" && window.location?.origin) {
    const origin = isValidHttpOrigin(window.location.origin);
    if (origin) {
      return origin;
    }
  }

  return undefined;
}

export function getPublicSiteUrl(path: string): string | undefined {
  const origin = getPublicSiteOrigin();
  if (!origin) return undefined;

  if (!path.startsWith("/") || path.startsWith("//")) return undefined;
  if (/[?#\\]/.test(path) || /\s/.test(path)) return undefined;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }

  try {
    const url = new URL(path, origin);
    if (url.origin !== origin) return undefined;
    if (url.pathname.startsWith("//")) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}
