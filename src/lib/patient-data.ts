import {
  patientGetMyAppointments,
  patientClaimAppointment,
  patientCancelAppointment,
  patientRescheduleAppointment,
  patientApplyRescheduleAppointment,
  patientGetMyNotifications,
  patientMarkNotificationRead,
  patientMarkAllNotificationsRead,
  patientUpdateProfile,
  patientGetMyDocuments,
  patientDeleteDocument,
  patientShareDocument,
  patientGetMyTestRecommendations,
  patientMarkTestRecommendationCompleted,
  patientGetMyOrders,
  patientGetOrderDetail,
  patientSubmitOrderRequest,
  patientListMySupportMessages,
  patientSubmitSupportMessage,
  type PatientAppointment,
} from "@/lib/actions.functions";

/**
 * Patient portal data layer — the signed-in patient's own records:
 * appointments (including claiming a guest booking), cancel/reschedule,
 * in-app notifications, profile, documents, test recommendations, orders and
 * support tickets.
 *
 * Pattern: every function is a thin wrapper over a `patient*` server function
 * in `src/lib/actions.functions.ts`, all guarded by `patientMiddleware`,
 * which derives the patient id from the verified session and scopes every
 * query to that account — no user id is ever taken from the caller. Wrappers
 * only trim/normalise inputs and default `null` results to `[]`.
 *
 * Consumers: `hooks/queries/usePatient.ts`, `routes/patient.*.tsx`,
 * `routes/appointment-status.tsx` (guest lookup → claim) and
 * `routes/checkout.tsx`.
 */

export type { PatientAppointment };

export interface PatientNotification {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  read_at: string | null;
  created_at: string;
  dedup_key?: string | null;
}

export type PatientDocumentStatus = "available" | "sent_to_doctor" | "received";

export interface PatientTestRecommendation {
  id: string;
  test_name: string;
  notes: string;
  status: "pending" | "completed";
  created_at: string;
}

export interface PatientDocument {
  id: string;
  patient_id: string;
  title: string;
  file_name: string;
  file_url: string;
  file_type: string;
  file_size: number;
  created_at: string;
  shared_with_doctor: boolean;
  shared_at: string | null;
  status: PatientDocumentStatus;
}

export interface PatientOrderItem {
  product_id?: string | null;
  product_name: string;
  price: number;
  quantity: number;
}

export interface PatientOrderStatusHistory {
  id: string;
  status: string;
  note: string | null;
  created_at: string;
}

export interface PatientOrderRequest {
  id: string;
  kind: "query" | "cancel" | "return" | "complaint" | "replacement";
  message: string;
  status: "new" | "in_progress" | "resolved" | "closed";
  admin_notes: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface PatientOrder {
  id: string;
  order_no: string | null;
  status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
  name: string;
  phone: string;
  email: string | null;
  address: string;
  /** Product subtotal (null on legacy orders — fall back to the items/total). */
  subtotal: number | null;
  /** Delivery charge stored separately from the product subtotal (0 = none). */
  delivery_charge: number;
  total: number;
  payment_status: string;
  payment_method: string | null;
  payment_reference: string | null;
  payment_payer_name: string | null;
  payment_amount: number | null;
  payment_submitted_at: string | null;
  payment_verified_at: string | null;
  notes: string | null;
  created_at: string;
  order_items: PatientOrderItem[];
  status_history?: PatientOrderStatusHistory[];
  requests?: PatientOrderRequest[];
}

export async function getMyAppointments(): Promise<PatientAppointment[]> {
  const result = await patientGetMyAppointments({ data: undefined });
  return result.appointments ?? [];
}

/**
 * Link a booking made as a guest (or under another contact) to the caller's
 * account. `phone`/`email` are the contact captured at booking time; the
 * server (`patientClaimAppointment`) requires the booking to still be
 * unclaimed, ANDs the supplied contact against the stored one, and refuses
 * bookings already linked to a different account.
 */
export async function claimAppointment(
  appointmentId: string,
  phone?: string,
  email?: string,
): Promise<{ error: string | null }> {
  return patientClaimAppointment({
    data: { appointmentId, phone: phone?.trim() || undefined, email: email?.trim() || undefined },
  });
}

/** Cancel one of the caller's own appointments (permission + state checks run server-side). */
export async function cancelMyAppointment(id: string): Promise<{ error: string | null }> {
  return patientCancelAppointment({ data: { id } });
}

/** Ask the clinic to move one of the caller's own appointments to a new date/time. */
export async function rescheduleMyAppointment(
  id: string,
  date: string,
  time: string | null,
): Promise<{ error: string | null }> {
  return patientRescheduleAppointment({ data: { id, date, time } });
}

/** Patient responds to a reschedule request raised by the clinic. */
export async function respondRescheduleRequest(
  id: string,
  action: "accept" | "decline",
): Promise<{ error: string | null }> {
  return patientApplyRescheduleAppointment({ data: { id, action } });
}

export async function getMyNotifications(): Promise<PatientNotification[]> {
  const result = await patientGetMyNotifications({ data: undefined });
  return result.notifications ?? [];
}

export async function markNotificationRead(id: string): Promise<{ error: string | null }> {
  return patientMarkNotificationRead({ data: { id } });
}

export async function markAllNotificationsRead(): Promise<{ error: string | null }> {
  return patientMarkAllNotificationsRead({ data: undefined });
}

export async function updateMyProfile(data: {
  full_name?: string;
  phone?: string;
  date_of_birth?: string | null;
  gender?: string | null;
  address?: string | null;
}): Promise<{ error: string | null }> {
  return patientUpdateProfile({ data });
}

export async function getMyDocuments(): Promise<PatientDocument[]> {
  const result = await patientGetMyDocuments({ data: undefined });
  return result.documents ?? [];
}

export async function deleteMyDocument(id: string): Promise<{ error: string | null }> {
  return patientDeleteDocument({ data: { id } });
}

export async function shareMyDocument(id: string): Promise<{ error: string | null }> {
  return patientShareDocument({ data: { id } });
}

export async function getMyTestRecommendations(): Promise<PatientTestRecommendation[]> {
  const result = await patientGetMyTestRecommendations({ data: undefined });
  return (result.recommendations ?? []) as PatientTestRecommendation[];
}

export async function markTestRecommendationCompleted(
  id: string,
): Promise<{ error: string | null }> {
  return patientMarkTestRecommendationCompleted({ data: { id } });
}

export async function getMyOrders(): Promise<PatientOrder[]> {
  const result = await patientGetMyOrders({ data: undefined });
  return (result.orders ?? []) as PatientOrder[];
}

export async function getMyOrderDetail(
  id: string,
): Promise<{ error: string | null; order: PatientOrder | null }> {
  return patientGetOrderDetail({ data: { id } });
}

export async function submitOrderRequest(data: {
  orderId: string;
  kind: "query" | "cancel" | "return" | "complaint" | "replacement";
  message: string;
}): Promise<{ error: string | null }> {
  return patientSubmitOrderRequest({ data });
}

export interface PatientSupportMessage {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  subject: string;
  message: string;
  status: "new" | "in_progress" | "resolved" | "closed";
  admin_reply: string | null;
  admin_notes: string | null;
  created_at: string;
  replied_at: string | null;
  resolved_at: string | null;
  patient_id: string | null;
}

export async function getMySupportMessages(): Promise<{
  error: string | null;
  messages: PatientSupportMessage[];
}> {
  return patientListMySupportMessages({ data: undefined });
}

export async function submitSupportTicket(data: {
  subject?: string;
  message: string;
}): Promise<{ error: string | null }> {
  return patientSubmitSupportMessage({ data });
}
