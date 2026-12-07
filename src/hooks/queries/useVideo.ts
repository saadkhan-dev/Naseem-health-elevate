/**
 * Live video-call sessions: create a session for an appointment, then poll the
 * session and join info (every 15s while a room is open), plus the admin
 * notification config / resend controls.
 *
 * Consumers: `routes/admin.appointments.tsx` (useCreateVideoSession),
 * `routes/video.$vcNo.tsx` and `routes/video_.$vcNo.chat.tsx` (useVideoJoin).
 * Data layer: `@/lib/video-call`, `@/lib/notifications` and the
 * `adminGetVideoNotificationConfig` / `adminResendVideoNotification` server
 * functions from `@/lib/actions.functions`.
 *
 * ["videoSession", appointmentId] and ["videoJoin", vcNo] are invalidated by
 * `useRealtimeSync.ts` (appointment/payment/video events refresh both).
 * No call sites yet: `useVideoSession`, `useUpdateVideoStatus`,
 * `useVideoNotificationConfig`, `useResendVideoNotification`.
 */
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  createVideoSession,
  getVideoSessionByAppointment,
  getVideoJoinByVcNo,
  updateVideoSessionStatus,
  type VideoJoinResult,
} from "@/lib/video-call";
import {
  adminResendVideoNotification,
  adminGetVideoNotificationConfig,
} from "@/lib/actions.functions";
import type { NotificationConfig, NotificationResult } from "@/lib/notifications";

export function useCreateVideoSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      appointmentId,
      durationMinutes,
    }: {
      appointmentId: string;
      durationMinutes?: number;
    }) => createVideoSession(appointmentId, durationMinutes),
    onSuccess: (_, { appointmentId }) => {
      qc.invalidateQueries({ queryKey: ["videoSession", appointmentId] });
    },
  });
}

export function useVideoSession(appointmentId: string | undefined) {
  return useQuery({
    queryKey: ["videoSession", appointmentId],
    queryFn: () => getVideoSessionByAppointment(appointmentId!),
    enabled: !!appointmentId,
    refetchInterval: 15000,
  });
}

export function useVideoJoin(vcNo: string | undefined, joinKey?: string | null) {
  return useQuery<VideoJoinResult>({
    queryKey: ["videoJoin", vcNo, joinKey ?? null],
    queryFn: () => getVideoJoinByVcNo(vcNo!, joinKey),
    enabled: !!vcNo,
    refetchInterval: 15000,
  });
}

export function useUpdateVideoStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      sessionId,
      status,
    }: {
      sessionId: string;
      status: "scheduled" | "active" | "completed";
    }) => updateVideoSessionStatus(sessionId, status),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["videoSession"] });
      qc.invalidateQueries({ queryKey: ["videoJoin"] });
      qc.invalidateQueries({ queryKey: ["admin", "appointments"] });
    },
  });
}

export function useVideoNotificationConfig(enabled: boolean) {
  return useQuery<NotificationConfig>({
    queryKey: ["videoNotificationConfig"],
    queryFn: () => adminGetVideoNotificationConfig({ data: undefined }),
    enabled,
  });
}

export function useResendVideoNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      appointmentId: string,
    ): Promise<{
      error: string | null;
      notifications: NotificationResult[];
    }> => adminResendVideoNotification({ data: { appointmentId } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["videoNotificationConfig"] });
    },
  });
}
