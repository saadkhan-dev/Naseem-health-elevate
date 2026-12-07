import { supabase } from "@/lib/supabase";
import {
  adminCreateVideoSession,
  adminGetLiveKitUsage,
  adminUpdateVideoSessionStatus,
  getVideoJoinByVcNo as getVideoJoinByVcNoServer,
  getVideoJoinToken as getVideoJoinTokenServer,
  reportVideoSessionEvent as reportVideoSessionEventServer,
} from "@/lib/actions.functions";
import type { NotificationResult } from "@/lib/notifications";
import type { LiveKitUsageSnapshot } from "@/lib/server/livekit-usage";

/**
 * Video-consultation call layer — two halves:
 *  - ADMIN: create/reuse a `video_sessions` room for an appointment and move
 *    it through `scheduled → active → completed` (all via `admin*` server
 *    functions, so staff auth runs server-side);
 *  - JOIN: look a room up by its patient-facing code (`vcNo`, format
 *    `VC-XXXXXX`), mint the LiveKit join JWT and report join/leave events.
 *    The join/token calls require a session (`anyAuthMiddleware`) — the
 *    internal session UUID is returned only to doctor/admin callers.
 *
 * Warnings: the LiveKit API secret never reaches the browser; when LiveKit
 * env vars are missing the helpers report `livekitConfigured: false`
 * instead of throwing, so the page can explain the problem.
 *
 * Consumers: `hooks/queries/useVideo.ts`, `routes/video.$vcNo.tsx`,
 * `components/video/VideoCallRoom.tsx`, `components/admin/LiveKitUsagePanel.tsx`.
 */

export interface VideoSession {
  id: string;
  appointment_id: string;
  room_name: string;
  vc_no: string | null;
  status: "scheduled" | "active" | "completed";
  started_at: string | null;
  ended_at: string | null;
  duration_minutes: number;
  created_at: string;
}

export interface VideoCreateResult {
  error: string | null;
  session: VideoSession | null;
  /** True when a NEW session was created; false when the existing one was reused. */
  created: boolean;
  /** Whether LiveKit is configured on the server (a warning, never a blocker). */
  livekitConfigured: boolean;
  /** HMAC `?k=` for the patient join link (null when signing is unconfigured). */
  joinKey: string | null;
  notifications: NotificationResult[];
}

export async function createVideoSession(
  appointmentId: string,
  durationMinutes: number = 30,
): Promise<VideoCreateResult> {
  return adminCreateVideoSession({ data: { appointmentId, durationMinutes } });
}

export async function getVideoSessionByAppointment(
  appointmentId: string,
): Promise<VideoSession | null> {
  const { data } = await supabase
    .from("video_sessions")
    .select("*")
    .eq("appointment_id", appointmentId)
    .order("created_at", { ascending: false })
    .limit(1)
    .single();

  return data;
}

export async function updateVideoSessionStatus(
  sessionId: string,
  status: "scheduled" | "active" | "completed",
) {
  return adminUpdateVideoSessionStatus({ data: { sessionId, status } });
}

export interface VideoJoinSession {
  vcNo: string;
  roomName: string;
  durationMinutes: number;
  status: "scheduled" | "active" | "completed";
  /** LiveKit websocket URL — empty until LiveKit is configured on the server. */
  serverUrl: string;
}

export interface VideoJoinAppointment {
  /** Internal appointment id — only returned to the owner or staff (chat). */
  appointmentId: string | null;
  status: string;
  serviceName: string | null;
  date: string;
  time: string | null;
  appointmentNo: string | null;
}

export interface VideoJoinResult {
  error: string | null;
  session: VideoJoinSession | null;
  appointment: VideoJoinAppointment | null;
  /** Signed key to echo back to `getVideoJoinToken`. */
  joinKey: string | null;
  /** Internal session id — returned ONLY to a doctor/admin caller (needed to update the call status). */
  sessionId: string | null;
  /** Whether LiveKit is configured on the server (helps surface a precise message). */
  livekitConfigured: boolean;
}

/**
 * Public join lookup by the patient-facing VC code. The optional `joinKey` is
 * the HMAC from the secure notification link; a signed-in owner or staff caller
 * is authorized without it.
 */
export async function getVideoJoinByVcNo(
  vcNo: string,
  joinKey?: string | null,
): Promise<VideoJoinResult> {
  return getVideoJoinByVcNoServer({
    data: { vcNo, joinKey: joinKey ?? undefined },
  }) as Promise<VideoJoinResult>;
}

export interface VideoJoinTokenResult {
  error: string | null;
  token: string | null;
  serverUrl: string;
  roomName: string;
  expiresAt: number | null;
}

/**
 * Mint the server-signed LiveKit JWT for this participant. The API secret stays
 * on the server — the browser only ever receives this short-lived token.
 */
export async function getVideoJoinToken(
  vcNo: string,
  joinKey?: string | null,
): Promise<VideoJoinTokenResult> {
  return getVideoJoinTokenServer({
    data: { vcNo, joinKey: joinKey ?? undefined },
  }) as Promise<VideoJoinTokenResult>;
}

/** Best-effort join/leave event for the admin usage estimate. */
export async function reportVideoSessionEventClient(args: {
  vcNo: string;
  role: "patient" | "doctor";
  event: "joined" | "left";
}): Promise<void> {
  try {
    await reportVideoSessionEventServer({ data: args });
  } catch {
    // Usage accounting must never affect the consultation.
  }
}

/** Admin dashboard "LiveKit Usage" snapshot. */
export async function getLiveKitUsage(): Promise<LiveKitUsageSnapshot> {
  return adminGetLiveKitUsage({ data: undefined });
}
