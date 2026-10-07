/**
 * React Query hooks for the doctor–patient consultation chat: conversation
 * lists + unread badge, conversation lifecycle, paged messages and mutations.
 *
 * Consumers: `components/consultation/*` (ConsultationChat, ConsultationSidePanel,
 * MessageComposer, FloatingConsultationChat), `routes/patient.consultations.tsx`,
 * `routes/admin.consultations.tsx`, `routes/patient.tsx` (unread badge),
 * `routes/admin.tsx` (staff history + badge) and `routes/video_.$vcNo.chat.tsx`.
 *
 * Data layer: `@/lib/consultation-data.ts` → server functions in
 * `@/lib/consultation.functions.ts` (participant-scoped); messages and
 * attachments are read/written directly through the Supabase client passed in,
 * where RLS decides visibility.
 *
 * Realtime: exactly ONE `postgres_changes` channel per subscription, always
 * removed in the effect cleanup, so navigating between pages never stacks
 * listeners. `surface` ("public" | "staff") picks the calling identity.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  getPatientConsultationHistory,
  getConsultationUnreadTotal,
  getStaffConsultationHistory,
  getConsultationDetail,
  ensureConsultationConversation,
  setConsultationStatus,
  saveConsultationSummary,
  editConsultationMessage,
  deleteConsultationMessage,
  togglePinConsultationMessage,
  getConsultationTimeline,
  fetchConversationMessages,
  sendConsultationMessage,
  uploadConsultationAttachment,
  markConversationRead,
  markStaffConversationRead,
  fetchConversationAttachments,
  type SaveSummaryInput,
  type StaffHistoryFilters,
} from "@/lib/consultation-data";
import type {
  AttachmentKind,
  AuthSurface,
  ConsultationMessageRow,
  ConsultationRole,
  ConversationStatus,
  SenderRole,
} from "@/lib/consultation-types";

const PAGE_LIMIT = 60;

/**
 * Stable React Query keys for every consultation query. The realtime hooks
 * invalidate by PREFIX (`["consultation", "history"]`, `unread()`), so keys
 * must keep their current shape.
 */
export const consultationKeys = {
  history: (kind: "patient" | "staff") => ["consultation", "history", kind] as const,
  staffHistory: (filters: StaffHistoryFilters) =>
    ["consultation", "history", "staff", filters] as const,
  unread: () => ["consultation", "unread"] as const,
  messages: (conversationId: string) => ["consultation", "messages", conversationId] as const,
  detail: (conversationId: string) => ["consultation", "detail", conversationId] as const,
  timeline: (conversationId: string) => ["consultation", "timeline", conversationId] as const,
};

// --- Lists + unread ---------------------------------------------------------

/** Patient's conversation list (newest activity first); refetches on focus. */
export function usePatientConsultationHistory() {
  return useQuery({
    queryKey: consultationKeys.history("patient"),
    queryFn: getPatientConsultationHistory,
    refetchOnWindowFocus: true,
  });
}

/**
 * Unread message total for the patient badge — polls every 60s as a fallback
 * (the realtime hooks also invalidate this key on each new message).
 */
export function usePatientConsultationUnread() {
  return useQuery({
    queryKey: consultationKeys.unread(),
    queryFn: getConsultationUnreadTotal,
    refetchInterval: 60000,
    refetchOnWindowFocus: true,
  });
}

/**
 * Staff conversation list with search/status/date filters — the query key
 * embeds the filters, so each filter combination caches separately.
 */
export function useStaffConsultationHistory(filters: StaffHistoryFilters = {}) {
  return useQuery({
    queryKey: consultationKeys.staffHistory(filters),
    queryFn: () => getStaffConsultationHistory(filters),
  });
}

/**
 * Keep the dashboard chat lists and unread badges live without manual refresh.
 * Subscribes to message and participant events and invalidates the history +
 * unread queries on every change. Realtime delivers only rows the caller's RLS
 * allows, so a patient only sees their own conversations' events and staff see
 * the conversations they can access.
 */
export function useConsultationRealtime(client: SupabaseClient) {
  const qc = useQueryClient();
  useEffect(() => {
    const channel = client
      .channel("consultation-dashboard-realtime")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "consultation_messages" },
        refreshAll,
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "consultation_messages" },
        refreshAll,
      )
      .on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "consultation_messages" },
        refreshAll,
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "consultation_participants" },
        refreshAll,
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "consultation_participants" },
        refreshAll,
      )
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "consultation_conversations",
        },
        refreshAll,
      )
      .subscribe();

    return () => {
      client.removeChannel(channel);
    };

    function refreshAll() {
      qc.invalidateQueries({ queryKey: ["consultation", "history"] });
      qc.invalidateQueries({ queryKey: consultationKeys.unread() });
    }
  }, [client, qc]);
}

// --- Conversation lifecycle -------------------------------------------------

/**
 * Conversation header/detail for one thread (status, participants, summary).
 *
 * @param conversationId target conversation (query disabled when empty)
 * @param enabled extra gate so callers can wait for a resolved id
 * @param surface "public" (patient) or "staff" — selects the server identity
 */
export function useConsultationDetail(
  conversationId: string,
  enabled = true,
  surface: AuthSurface,
) {
  return useQuery({
    queryKey: consultationKeys.detail(conversationId),
    queryFn: () => getConsultationDetail(conversationId, surface),
    enabled: enabled && !!conversationId,
  });
}

/**
 * Fetch (and lazily CREATE) the conversation for an appointment — the server
 * is idempotent, so calling it again returns the same thread. `retry: false`:
 * a rejected ensure (no access / no appointment) must surface immediately
 * instead of hammering the server with backoff.
 */
export function useConsultationEnsure(
  appointmentId: string | null,
  enabled = true,
  surface: AuthSurface,
) {
  return useQuery({
    queryKey: ["consultation", "ensure", appointmentId ?? "__none__"],
    queryFn: () => ensureConsultationConversation(appointmentId!, surface),
    enabled: enabled && !!appointmentId,
    retry: false,
  });
}

/** Conversation timeline (events + summary) for the side panel's history view. */
export function useConsultationTimeline(
  conversationId: string,
  enabled = true,
  surface: AuthSurface,
) {
  return useQuery({
    queryKey: consultationKeys.timeline(conversationId),
    queryFn: () => getConsultationTimeline(conversationId, surface),
    enabled: enabled && !!conversationId,
  });
}

/** All file attachments of a conversation (metadata rows, not signed URLs). */
export function useConsultationAttachments(
  client: SupabaseClient,
  conversationId: string,
  enabled = true,
) {
  return useQuery({
    queryKey: ["consultation", "attachments", conversationId] as const,
    queryFn: () => fetchConversationAttachments(client, conversationId),
    enabled: enabled && !!conversationId,
  });
}

// --- Messages + realtime ----------------------------------------------------

/**
 * Paged message list for one conversation, kept live through Realtime.
 *
 * @param client Supabase client whose RLS decides which rows arrive
 * @param conversationId thread to load (query disabled when empty)
 * @param enabled gate for callers that don't have an id yet
 * @param realtime when false the cache is shared but NO channel is opened
 *   (avoids a duplicate listener while another surface already subscribes)
 * @returns `messages`, `total`, `hasMore` and `loadOlder()` (prepends one
 *   older page, de-duplicating by id)
 */
export function useConsultationMessages(
  client: SupabaseClient,
  conversationId: string,
  enabled = true,
  realtime = true,
) {
  const qc = useQueryClient();
  const keys = consultationKeys.messages(conversationId);
  const [hasMoreTick, bumpHasMore] = useReducer((x: number) => x + 1, 0);
  const hasMoreRef = useRef(false);
  const conversationRef = useRef(conversationId);
  conversationRef.current = conversationId;

  const messages = useQuery<ConsultationMessageRow[]>({
    queryKey: keys,
    queryFn: () => fetchConversationMessages(client, conversationId, { limit: PAGE_LIMIT }),
    enabled: enabled && !!conversationId,
    placeholderData: (prev) => prev,
  });

  useEffect(() => {
    hasMoreRef.current = (messages.data?.length ?? 0) === PAGE_LIMIT;
    bumpHasMore();
  }, [messages.data?.length]);

  // Reset cache when switching conversations so no cross-conversation bleed.
  useEffect(() => {
    if (enabled && conversationId) {
      qc.setQueryData<ConsultationMessageRow[]>(keys, (old) => (old?.length ? old : undefined));
    }
  }, [conversationId, enabled, qc, keys]);

  // Realtime: RLS filters what this client is allowed to receive, so even a
  // guessed conversation id yields nothing (and no events are delivered). The
  // `realtime` flag lets a consumer keep the shared message cache warm WITHOUT
  // subscribing — used by the floating video-page chat so there is never a
  // duplicate postgres_changes listener while the panel chat is open.
  useEffect(() => {
    if (!enabled || !conversationId || !realtime) return;

    const channel = client
      .channel(`consultation-${conversationId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "consultation_messages",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as Partial<ConsultationMessageRow>;
          qc.setQueryData<ConsultationMessageRow[]>(keys, (old) => {
            if (!old) return old;
            if (row.id && old.some((m) => m.id === row.id)) return old;
            const next = [...old, row as ConsultationMessageRow];
            next.sort((a, b) => a.created_at.localeCompare(b.created_at));
            return next;
          });
          // Realtime payloads carry NO nested `consultation_attachments`, so a
          // freshly-arriving file bubble has no attachment row to download from.
          // Refetch right away so the join fills in (the download also resolves
          // server-side by message id, so nothing blocks waiting for this).
          if (row.message_type === "file") {
            qc.invalidateQueries({ queryKey: keys });
          }
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "consultation_messages",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as Partial<ConsultationMessageRow>;
          qc.setQueryData<ConsultationMessageRow[]>(keys, (old) => {
            if (!old) return old;
            const copy = [...old];
            const idx = copy.findIndex((m) => m.id === row.id);
            if (idx >= 0) {
              copy[idx] = { ...copy[idx], ...(row as ConsultationMessageRow) };
            } else if (row.id) {
              copy.push(row as ConsultationMessageRow);
              copy.sort((a, b) => a.created_at.localeCompare(b.created_at));
            }
            return copy;
          });
        },
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "consultation_messages",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const old = payload.old as Partial<ConsultationMessageRow>;
          qc.setQueryData<ConsultationMessageRow[]>(keys, (current) => {
            if (!current) return current;
            return current.filter((m) => m.id !== old.id);
          });
        },
      )
      .subscribe();

    return () => {
      client.removeChannel(channel);
    };
  }, [client, conversationId, enabled, qc, keys, realtime]);

  const loadOlder = useCallback(async () => {
    const current = qc.getQueryData<ConsultationMessageRow[]>(keys);
    const oldest = current?.[0]?.created_at;
    if (!oldest) return;
    const page = await fetchConversationMessages(client, conversationId, {
      before: oldest,
      limit: PAGE_LIMIT,
    });
    qc.setQueryData<ConsultationMessageRow[]>(keys, (old) => {
      const base = old ?? [];
      const merged = [...page, ...base];
      const seen = new Set<string>();
      return merged.filter((m) => {
        if (seen.has(m.id)) return false;
        seen.add(m.id);
        return true;
      });
    });
  }, [client, conversationId, qc, keys]);

  return {
    messages,
    total: messages.data?.length ?? 0,
    hasMore: hasMoreRef.current && hasMoreTick >= 0,
    loadOlder,
  };
}

// --- Sending ----------------------------------------------------------------

/**
 * Send a text message; on success refreshes the history lists, unread badge
 * and the message caches so ordering/pagination are reconciled by a refetch.
 */
export function useSendConsultationMessage(conversationId: string, surface: AuthSurface) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: string) => sendConsultationMessage({ conversationId, body }, surface),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["consultation", "history"] });
      qc.invalidateQueries({ queryKey: consultationKeys.unread() });
      qc.invalidateQueries({ queryKey: ["consultation", "messages"] });
    },
  });
}

/**
 * Upload a file attachment: the file is base64-encoded and sent to the
 * `consultationUploadAttachment` server function (which stores it and inserts
 * the message row), then the history/unread/message caches are refreshed.
 */
export function useUploadConsultationAttachment(
  client: SupabaseClient,
  input: { conversationId: string; userId: string },
  surface: AuthSurface,
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ file, attachmentType }: { file: File; attachmentType: AttachmentKind }) =>
      uploadConsultationAttachment(
        client,
        {
          conversationId: input.conversationId,
          userId: input.userId,
          file,
          attachmentType,
        },
        surface,
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["consultation", "history"] });
      qc.invalidateQueries({ queryKey: consultationKeys.unread() });
      qc.invalidateQueries({ queryKey: ["consultation", "messages"] });
    },
  });
}

/**
 * Mark a conversation read for `viewer`, then refresh history + unread.
 */
export function useMarkConversationRead(
  client: SupabaseClient,
  conversationId: string,
  viewer: { id: string; role: ConsultationRole },
) {
  const qc = useQueryClient();
  // Patients mark read through the direct RLS path (their row always exists);
  // staff go through the server function, which upserts a participant row when
  // the viewer (e.g. an admin) isn't already one.
  const isStaff = viewer.role !== "patient";
  return useMutation({
    mutationFn: () =>
      isStaff
        ? markStaffConversationRead(conversationId)
        : markConversationRead(client, conversationId, viewer.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["consultation", "history"] });
      qc.invalidateQueries({ queryKey: consultationKeys.unread() });
    },
  });
}

// --- Message actions --------------------------------------------------------

/**
 * Edit a message body (sender or staff, server-enforced); refreshes only that
 * conversation's message list.
 */
export function useEditConsultationMessage(conversationId: string, surface: AuthSurface) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, body }: { messageId: string; body: string }) =>
      editConsultationMessage(messageId, body, surface),
    onSuccess: () => qc.invalidateQueries({ queryKey: consultationKeys.messages(conversationId) }),
  });
}

/**
 * Soft-delete a message (sender or staff, server-enforced); refreshes the
 * thread plus the history lists since the unread total may change.
 */
export function useDeleteConsultationMessage(conversationId: string, surface: AuthSurface) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) => deleteConsultationMessage(messageId, surface),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: consultationKeys.messages(conversationId) });
      qc.invalidateQueries({ queryKey: ["consultation", "history"] });
    },
  });
}

/**
 * Pin/unpin a message: staff may pin any message, patients only their own
 * (server-enforced); refreshes that thread's message list.
 */
export function useToggleConsultationPin(conversationId: string, surface: AuthSurface) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, pinned }: { messageId: string; pinned: boolean }) =>
      togglePinConsultationMessage(messageId, pinned, surface),
    onSuccess: () => qc.invalidateQueries({ queryKey: consultationKeys.messages(conversationId) }),
  });
}

// --- Staff lifecycle --------------------------------------------------------

/** Staff-only: switch a conversation between `active` and `read_only`. */
export function useSetConsultationStatus(conversationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (status: ConversationStatus) => setConsultationStatus(conversationId, status),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: consultationKeys.detail(conversationId) });
      qc.invalidateQueries({ queryKey: ["consultation", "history"] });
      qc.invalidateQueries({ queryKey: consultationKeys.timeline(conversationId) });
    },
  });
}

/** Staff-only: write/replace the conversation summary shown to both sides. */
export function useSaveConsultationSummary(conversationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: SaveSummaryInput) => saveConsultationSummary(conversationId, data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: consultationKeys.detail(conversationId) });
      qc.invalidateQueries({ queryKey: consultationKeys.timeline(conversationId) });
    },
  });
}

export type { ConsultationRole, ConversationStatus, SenderRole };
