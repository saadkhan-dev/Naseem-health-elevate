import {
  getVoiceTranslationToken as getVoiceTranslationTokenServer,
  setVideoTranslationState as setVideoTranslationStateServer,
  getVideoTranslationState as getVideoTranslationStateServer,
} from "@/lib/actions.functions";
import type { VideoTranslationState } from "@/lib/server/voice-translation";

/**
 * Live translation controls for a video call — mints the Azure/translation
 * speech token for the joining client and reads/writes the per-call
 * translation state (enabled flag + the patient's chosen language) keyed by
 * the room's `vcNo`.
 *
 * Deliberately logic-free: auth, permission checks against the room and
 * provider configuration all live in `actions.functions.ts` /
 * `server/voice-translation.ts` — these wrappers only forward arguments.
 */

export interface VoiceTranslationTokenResult {
  token: string | null;
  region: string;
  expiresInSeconds: number;
  error: string | null;
  configured: boolean;
}

/** Thin client wrappers — server-side logic + auth live in actions.functions.ts. */

export function getVoiceTranslationToken(vcNo: string): Promise<VoiceTranslationTokenResult> {
  return getVoiceTranslationTokenServer({ data: { vcNo } });
}

export function setVideoTranslationState(
  vcNo: string,
  enabled: boolean,
  patientLanguage: string,
): Promise<{ error: string | null }> {
  return setVideoTranslationStateServer({ data: { vcNo, enabled, patientLanguage } });
}

export function getVideoTranslationState(vcNo: string): Promise<{
  state: VideoTranslationState | null;
  error: string | null;
}> {
  return getVideoTranslationStateServer({ data: { vcNo } });
}
