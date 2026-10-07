/**
 * Admin Panel part two: FAQs, support inbox, doctor profile, patient documents
 * and test recommendations, orders / order requests, reminders, and the
 * analytics screens (range query + live polling variant).
 *
 * Consumers: `routes/admin.analytics.tsx`, `admin.doctor.tsx`,
 * `admin.documents.tsx`, `admin.faq.tsx`, `admin.orders.tsx`,
 * `admin.reminders.tsx`, `admin.support.tsx`. Data layer: `@/lib/admin-extra`
 * (staff server functions).
 *
 * Keys are shared on purpose: ["admin","orders"] and ["admin","orderRequests"]
 * are also invalidated by `useShop.ts`, while ["faqs","public"] and
 * ["doctor-profile","public"] are the PUBLIC keys queried in `useSiteExtra.ts`
 * (admin edits must reach the live site, so each write invalidates both) and
 * ["support","admin"] is the inbox refilled by the public support form.
 */
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getFaqsAdmin,
  createFaqAdmin,
  updateFaqAdmin,
  deleteFaqAdmin,
  getSupportMessagesAdmin,
  updateSupportMessageAdmin,
  replySupportMessageAdmin,
  getDoctorProfileAdmin,
  updateDoctorProfileAdmin,
  getDocumentsAdmin,
  markDocumentReceivedAdmin,
  createTestRecommendationAdmin,
  getTestRecommendationsAdmin,
  getOrdersAdmin,
  updateOrderStatusAdmin,
  getOrderRequestsAdmin,
  updateOrderRequestAdmin,
  getRemindersAdmin,
  createReminderAdmin,
  cancelReminderAdmin,
  sendDueRemindersAdmin,
  getAnalyticsAdmin,
  getLiveAnalyticsAdmin,
  type Faq,
  type DoctorProfile,
  type SupportMessage,
  type AdminDocument,
  type AdminTestRecommendation,
  type AdminOrder,
  type AdminOrderRequest,
  type AdminReminder,
  type AnalyticsStats,
} from "@/lib/admin-extra";
import type { LiveAnalytics } from "@/lib/server/analytics";

// --- FAQs ---

export function useAdminFaqs() {
  return useQuery<Faq[]>({
    queryKey: ["admin", "faqs"],
    queryFn: getFaqsAdmin,
  });
}

export function useCreateFaq() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createFaqAdmin,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "faqs"] });
      qc.invalidateQueries({ queryKey: ["faqs", "public"] });
    },
  });
}

export function useUpdateFaq() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: Parameters<typeof updateFaqAdmin>[1] }) =>
      updateFaqAdmin(id, data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "faqs"] });
      qc.invalidateQueries({ queryKey: ["faqs", "public"] });
    },
  });
}

export function useDeleteFaq() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteFaqAdmin(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "faqs"] });
      qc.invalidateQueries({ queryKey: ["faqs", "public"] });
    },
  });
}

// --- Support inbox ---

export function useAdminSupportMessages() {
  return useQuery<SupportMessage[]>({
    queryKey: ["support", "admin"],
    queryFn: getSupportMessagesAdmin,
    refetchInterval: 30000,
  });
}

export function useUpdateSupportMessage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      data,
    }: {
      id: string;
      data: { status?: "new" | "in_progress" | "resolved" | "closed"; admin_notes?: string };
    }) => updateSupportMessageAdmin(id, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["support", "admin"] }),
  });
}

export function useReplySupportMessage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reply }: { id: string; reply: string }) =>
      replySupportMessageAdmin(id, reply),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["support", "admin"] }),
  });
}

// --- Doctor profile ---

export function useAdminDoctorProfile() {
  return useQuery<DoctorProfile | null>({
    queryKey: ["doctor-profile", "admin"],
    queryFn: getDoctorProfileAdmin,
  });
}

export function useUpdateDoctorProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: updateDoctorProfileAdmin,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["doctor-profile", "admin"] });
      qc.invalidateQueries({ queryKey: ["doctor-profile", "public"] });
    },
  });
}

// --- Documents ---

export function useAdminDocuments() {
  return useQuery<AdminDocument[]>({
    queryKey: ["admin", "documents"],
    queryFn: getDocumentsAdmin,
  });
}

export function useMarkDocumentReceived() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => markDocumentReceivedAdmin(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "documents"] }),
  });
}

export function useCreateTestRecommendation() {
  return useMutation({
    mutationFn: (data: { patientId: string; testName: string; notes?: string }) =>
      createTestRecommendationAdmin(data),
  });
}

export function useAdminTestRecommendations() {
  return useQuery<AdminTestRecommendation[]>({
    queryKey: ["admin", "testRecommendations"],
    queryFn: getTestRecommendationsAdmin,
    refetchInterval: 60000,
  });
}

// --- Orders ---

export function useAdminOrders() {
  return useQuery<AdminOrder[]>({
    queryKey: ["admin", "orders"],
    queryFn: getOrdersAdmin,
  });
}

export function useUpdateOrderStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      status,
    }: {
      id: string;
      status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
    }) => updateOrderStatusAdmin(id, status),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "orders"] }),
  });
}

// --- Order requests (patient queries / cancels / returns) ---

export function useAdminOrderRequests() {
  return useQuery<AdminOrderRequest[]>({
    queryKey: ["admin", "orderRequests"],
    queryFn: getOrderRequestsAdmin,
  });
}

export function useUpdateOrderRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      status,
      adminNotes,
    }: {
      id: string;
      status: AdminOrderRequest["status"];
      adminNotes?: string;
    }) => updateOrderRequestAdmin(id, { status, adminNotes }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "orderRequests"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
    },
  });
}

// --- Reminders ---

export function useAdminReminders() {
  return useQuery<AdminReminder[]>({
    queryKey: ["admin", "reminders"],
    queryFn: getRemindersAdmin,
  });
}

export function useCreateReminder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createReminderAdmin,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "reminders"] }),
  });
}

export function useCancelReminder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => cancelReminderAdmin(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "reminders"] }),
  });
}

export function useSendDueReminders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => sendDueRemindersAdmin(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "reminders"] }),
  });
}

// --- Analytics ---

export function useAnalytics(range: "today" | "7d" | "30d" | "90d" = "30d") {
  return useQuery<AnalyticsStats>({
    queryKey: ["admin", "analytics", range],
    queryFn: () => getAnalyticsAdmin(range),
    refetchInterval: 60000,
  });
}

export function useLiveAnalytics(enabled = true) {
  return useQuery<LiveAnalytics>({
    queryKey: ["admin", "live-analytics"],
    queryFn: getLiveAnalyticsAdmin,
    refetchInterval: 30000,
    enabled,
    refetchIntervalInBackground: false,
  });
}
