/**
 * Signed per-booking join keys for video consultations (server-only).
 *
 * The short `vc_no` is not, by itself, sufficient proof of ownership: it is
 * printed in messages and could be forwarded/guessed. Every patient join link
 * therefore carries `?k=<joinKey>`, an HMAC over the VC code + internal
 * appointment id. The key is derived from a server secret and never stored in
 * the database, so:
 *   - a guest holding the notification link can join,
 *   - a signed-in owner can join without the key,
 *   - anyone else must guess both a 50-bit code AND a 120-bit HMAC.
 *
 * Secret resolution: `VIDEO_JOIN_SECRET` when set, otherwise a SHA-256 digest
 * of `LIVEKIT_API_SECRET + SUPABASE_SERVICE_ROLE_KEY` (both already required
 * server secrets, so no new mandatory configuration). Uses Web Crypto only, so
 * it runs on Cloudflare Workers and Bun without `node:crypto`.
 */

import { normalizeSiteUrl, videoJoinUrl } from "@/lib/video-join";

/** Truncated to 20 base64url chars ≈ 120 bits. */
const JOIN_KEY_LENGTH = 20;
const JOIN_KEY_CONTEXT = "vc-join:v1";

export class VideoJoinKeyNotConfiguredError extends Error {
  constructor() {
    super(
      "Video join links are not configured on the server yet (missing VIDEO_JOIN_SECRET / LIVEKIT_API_SECRET / SUPABASE_SERVICE_ROLE_KEY).",
    );
    this.name = "VideoJoinKeyNotConfiguredError";
  }
}

function readEnv(name: string): string | undefined {
  return (process.env[name] as string | undefined) ?? (import.meta.env[name] as string | undefined);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function getSigningSecret(): Promise<string> {
  const explicit = readEnv("VIDEO_JOIN_SECRET")?.trim();
  if (explicit) return explicit;

  const material = [readEnv("LIVEKIT_API_SECRET"), readEnv("SUPABASE_SERVICE_ROLE_KEY")]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
    .join("|");
  if (!material) throw new VideoJoinKeyNotConfiguredError();

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return bytesToBase64Url(new Uint8Array(digest));
}

function joinKeyPayload(vcNo: string, appointmentId: string): string {
  return `${JOIN_KEY_CONTEXT}:${vcNo.trim().toUpperCase()}:${appointmentId}`;
}

async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return bytesToBase64Url(new Uint8Array(signature)).slice(0, JOIN_KEY_LENGTH);
}

/** Constant-time comparison to avoid leaking the HMAC via timing. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Compute the join key for a booking. Throws when the server is unconfigured. */
export async function computeVideoJoinKey(vcNo: string, appointmentId: string): Promise<string> {
  const secret = await getSigningSecret();
  return sign(secret, joinKeyPayload(vcNo, appointmentId));
}

/**
 * Non-throwing variant for read paths / notifications: returns null when the
 * signing secret is unavailable so the caller can degrade to a plain link
 * without failing the underlying operation.
 */
export async function safeComputeVideoJoinKey(
  vcNo: string,
  appointmentId: string,
): Promise<string | null> {
  try {
    return await computeVideoJoinKey(vcNo, appointmentId);
  } catch {
    return null;
  }
}

/** Verify a candidate key. Never throws; false when verification is unavailable. */
export async function verifyVideoJoinKey(
  candidate: string | null | undefined,
  vcNo: string,
  appointmentId: string,
): Promise<boolean> {
  const trimmed = (candidate ?? "").trim();
  if (!trimmed) return false;
  try {
    const expected = await computeVideoJoinKey(vcNo, appointmentId);
    return safeEqual(trimmed, expected);
  } catch {
    return false;
  }
}

/**
 * Build the patient-facing join URL with `?k=`. Falls back to the unsigned URL
 * when the server secret is missing (local dev) so notifications never fail.
 */
export async function buildVideoJoinLink(
  siteUrl: string | undefined | null,
  vcNo: string,
  appointmentId: string,
): Promise<string> {
  const base = videoJoinUrl(normalizeSiteUrl(siteUrl), vcNo);
  const key = await safeComputeVideoJoinKey(vcNo, appointmentId);
  if (!key) return base;
  return `${base}?k=${encodeURIComponent(key)}`;
}
