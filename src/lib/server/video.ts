/**
 * Minimal `video_sessions` CRUD (server-only) — the predecessor to
 * `./video-sessions.ts`.
 *
 * Runs on the shared anon-key `supabase` client (`@/lib/supabase`), so RLS
 * applies. Room names here use the `naseem-…` pattern, not the `vc_no`
 * short-code rooms minted by `./video-sessions.ts`; there is no
 * LiveKit token minting, `vc_no` handling or open-leg reuse in this module.
 *
 * Not imported by any current caller; the live join/notification flow goes
 * through `./video-sessions.ts` + `src/lib/actions.functions.ts`.
 */

import { supabase } from "@/lib/supabase";

export interface VideoSession {
  id: string;
  appointment_id: string;
  room_name: string;
  status: "scheduled" | "active" | "completed";
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

/**
 * Insert a `scheduled` session for `appointmentId` with a generated
 * `naseem-{12-char-appointment-slug}-{base36 timestamp}` room name and
 * return the created row. DB failure is returned, not thrown.
 */
export async function createVideoSession(appointmentId: string): Promise<{
  error: string | null;
  session: VideoSession | null;
}> {
  const roomName = `naseem-${appointmentId.replace(/-/g, "").slice(0, 12)}-${Date.now().toString(36)}`;

  const { data, error } = await supabase
    .from("video_sessions")
    .insert({
      appointment_id: appointmentId,
      room_name: roomName,
      status: "scheduled",
    })
    .select("*")
    .single();

  if (error) return { error: error.message, session: null };
  return { error: null, session: data };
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

/**
 * Move a session to `scheduled` | `active` | `completed`. The lifecycle
 * timestamps are stamped here, not by the caller: `started_at` on every call
 * with `status: "active"` (so repeating it refreshes the stamp) and
 * `ended_at` on every call with `status: "completed"`; other statuses touch
 * neither timestamp.
 */
export async function updateVideoSessionStatus(
  sessionId: string,
  status: "scheduled" | "active" | "completed",
) {
  const updates: Partial<VideoSession> = { status };
  if (status === "active") updates.started_at = new Date().toISOString();
  if (status === "completed") updates.ended_at = new Date().toISOString();

  const { error } = await supabase.from("video_sessions").update(updates).eq("id", sessionId);
  return { error: error?.message ?? null };
}
