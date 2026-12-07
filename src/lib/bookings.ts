import { supabase } from "@/lib/supabase";
import { FALLBACK_SERVICES } from "@/lib/fallback-content";
import {
  createBooking,
  checkAppointmentStatus,
  checkOrderStatus,
  recoverAppointment,
  recoverOrder,
} from "@/lib/actions.functions";
import { toClinicDate, todayInClinic } from "@/lib/clinic";
import { slotOverlapsAny, type TimeInterval } from "@/lib/slot-logic";
import type { NotificationResult } from "@/lib/notifications";

/**
 * Public booking data layer — services, availability and bookable time slots.
 *
 * Client-safe reads through the anon-key `supabase` client (RLS applies) plus
 * thin wrappers around the booking server functions in
 * `src/lib/actions.functions.ts` (`createBooking`, status lookup, recovery).
 * Slot generation math lives here; the server-side checks live in
 * `src/lib/server/slot-validation.ts` + `createBooking` in
 * `src/lib/actions.functions.ts` and are backed by the DB exclusion
 * constraint in `supabase/booking-overlap-guard.sql` (all layers must be
 * preserved).
 *
 * Consumed by `routes/booking.tsx`, `components/site/BookingPanel.tsx` and the
 * appointment/order status pages. No secrets; display only — booking creation
 * still needs a live database connection through the server functions.
 */

export interface Service {
  id: string;
  name: string;
  description: string | null;
  /** null = flexible (no fixed slot) — e.g. Home Visit, confirmed by the doctor. */
  duration_minutes: number | null;
  price: number;
  is_active: boolean;
}

/**
 * Video consultation is booked separately (its own flow, routes and
 * `video_sessions`), so it is excluded from the general Book Appointment
 * service dropdown. Detection is by name so it works regardless of the exact
 * wording used in the database (e.g. "Video Consultation" or "Online Video
 * Consultation").
 */
export const VIDEO_CONSULTATION_KEYWORD = "video consultation";

export const HOME_VISIT_SERVICE_NAME = "Home Visit";
export const HOME_VISIT_FEE_LABEL = "Flexible – based on time and distance";

export function isVideoConsultationService(service: { name: string }): boolean {
  return service.name.toLowerCase().includes(VIDEO_CONSULTATION_KEYWORD);
}

export function isHomeVisitService(service: { name: string }): boolean {
  return service.name.toLowerCase().includes("home visit");
}

/** Fee label to display for a service. Home Visit has a flexible (non-fixed) fee. */
export function getServiceFeeLabel(service: { name: string; price: number }): string {
  if (isHomeVisitService(service)) return HOME_VISIT_FEE_LABEL;
  return service.price > 0 ? `Rs. ${service.price}` : "";
}

export interface AvailabilitySlot {
  id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_available: boolean;
}

/** One-time availability for a SPECIFIC date, on top of the weekly schedule. */
export interface CustomAvailabilitySlot {
  id: string;
  /** Optional doctor/provider; null = clinic-wide. */
  doctor_id: string | null;
  specific_date: string;
  start_time: string;
  end_time: string;
  is_available: boolean;
  notes: string | null;
  created_at: string;
}

/**
 * Recurring (weekly) EXTRA availability — repeats on the same weekday every
 * week, on top of the regular weekly schedule and the one-time custom slots.
 */
export interface RecurringAvailabilitySlot {
  id: string;
  /** Optional doctor/provider; null = clinic-wide. */
  doctor_id: string | null;
  /** 0 = Sunday, 1 = Monday … 6 = Saturday. */
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_available: boolean;
  notes: string | null;
  created_at: string;
}

export interface Appointment {
  id: string;
  patient_id: string;
  service_id: string;
  date: string;
  time: string;
  status: "pending" | "confirmed" | "rejected" | "completed" | "cancelled" | "arrived" | "no_show";
  notes: string | null;
  created_at: string;
}

/**
 * Active services for the booking dropdown (admin-managed in
 * `/admin/services`). Falls back to `FALLBACK_SERVICES` ONLY when the
 * database is unreachable, so the booking form is never broken.
 */
export async function getServices(): Promise<Service[]> {
  try {
    const { data, error } = await supabase
      .from("services")
      .select("*")
      .eq("is_active", true)
      .order("name");
    if (error) throw error;
    // Database reachable: respect exactly what the admin configured. Empty /
    // deactivated services must disappear — never resurrected from the
    // snapshot. (Unreachable database falls through to the live list below.)
    return (data ?? []) as Service[];
  } catch {
    // Database unreachable → show the live clinic's real service list instead
    // of a broken booking form (display only; booking creation still requires
    // a real DB connection via the server actions).
    return FALLBACK_SERVICES;
  }
}

/** Weekly availability windows (every configured weekday), available rows only. */
export async function getAvailability(): Promise<AvailabilitySlot[]> {
  const { data } = await supabase
    .from("availability")
    .select("*")
    .eq("is_available", true)
    .order("day_of_week");
  return data ?? [];
}

/**
 * Extra / custom availability slots for TODAY onwards. These are one-time
 * slots for a specific date (e.g. a special Sunday clinic) and are merged
 * with the regular weekly schedule when listing bookable times.
 */
export async function getCustomAvailability(): Promise<CustomAvailabilitySlot[]> {
  const { data } = await supabase
    .from("custom_availability")
    .select("*")
    .eq("is_available", true)
    .gte("specific_date", todayInClinic())
    .order("specific_date")
    .order("start_time");
  return data ?? [];
}

/**
 * Recurring weekly extra slots. They apply to every matching weekday, so (like
 * the regular schedule) no date filter is needed.
 */
export async function getRecurringAvailability(): Promise<RecurringAvailabilitySlot[]> {
  const { data } = await supabase
    .from("recurring_availability")
    .select("*")
    .eq("is_available", true)
    .order("day_of_week")
    .order("start_time");
  return data ?? [];
}

export interface BookedSlotInterval {
  /** "HH:mm" start time. */
  slot: string;
  /** Duration in minutes of the service the booked appointment uses. */
  durationMinutes: number;
}

/**
 * Booked intervals for a date (start time + duration of each booked
 * appointment) so the UI can prevent duration-based overlaps — e.g. a
 * 40-minute Physiotherapy at 19:00 must also block a 19:15 booking.
 * Uses `booked_slots_with_duration` (joins services) rather than the
 * older time-only `booked_slots` RPC.
 */
export async function getBookedSlots(date: string): Promise<BookedSlotInterval[]> {
  const { data } = await supabase.rpc("booked_slots_with_duration", { p_date: date });
  const rows = (data ?? []) as Array<{ slot: string; duration_minutes: number | null }>;
  const intervals: BookedSlotInterval[] = [];
  for (const r of rows) {
    const slot = (r.slot ?? "").trim().slice(0, 5);
    if (!slot) continue;
    intervals.push({ slot, durationMinutes: Math.max(r.duration_minutes ?? 0, 0) });
  }
  return intervals;
}

/**
 * Build the bookable "HH:mm" list for one date.
 *
 * Merges the regular weekly windows with the recurring weekly extras and the
 * one-time custom windows for that date (extras ADD to the schedule, and the
 * `seen` set deduplicates overlapping windows), then steps each window by the
 * service's own `durationMinutes`. Slots are dropped when they are already
 * past on `todayStr` (relative to `nowTime`), match a booked start time, or
 * overlap a booked interval (duration-aware — see `slotOverlapsAny`).
 *
 * Returns `[]` for flexible services (`durationMinutes` null or <= 0, e.g.
 * Home Visit) because those have no fixed slots. Output is sorted ascending.
 */
export function generateTimeSlots(
  availability: AvailabilitySlot[],
  date: Date,
  bookedSlots: BookedSlotInterval[],
  durationMinutes: number | null,
  todayStr = "",
  nowTime = "00:00",
  customAvailability: CustomAvailabilitySlot[] = [],
  recurringAvailability: RecurringAvailabilitySlot[] = [],
): string[] {
  // Flexible services (e.g. Home Visit) have no fixed slots — the doctor
  // confirms the time after booking.
  if (durationMinutes == null || durationMinutes <= 0) return [];

  const dateStr = toClinicDate(date);
  const dayOfWeek = date.getDay();
  // Regular weekly windows for this weekday + recurring weekly extra windows
  // for this weekday + any one-time custom windows for this exact date. Extra
  // slots ADD to the schedule, they never replace it, and the `seen` set below
  // deduplicates any overlapping windows so a patient never sees a slot twice.
  const regularSlots = availability.filter((a) => a.day_of_week === dayOfWeek);
  const recurringSlots = recurringAvailability.filter(
    (r) => r.day_of_week === dayOfWeek && r.is_available,
  );
  const customSlots = customAvailability.filter(
    (c) => c.specific_date === dateStr && c.is_available,
  );
  const slots = [...regularSlots, ...recurringSlots, ...customSlots];
  if (slots.length === 0) return [];

  const bookedStartTimes = new Set(bookedSlots.map((b) => b.slot));
  const bookedIntervals: TimeInterval[] = bookedSlots.flatMap((b) => {
    const match = /^(\d{2}):(\d{2})$/.exec(b.slot);
    if (!match) return [];
    return [
      {
        startMinutes: Number(match[1]) * 60 + Number(match[2]),
        durationMinutes: Math.max(b.durationMinutes, 0),
      },
    ];
  });

  const times: string[] = [];
  const seen = new Set<string>();
  for (const slot of slots) {
    const [startH, startM] = slot.start_time.split(":").map(Number);
    const [endH, endM] = slot.end_time.split(":").map(Number);
    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;
    const totalMinutes = endMinutes - startMinutes;
    // Slot grid steps by the service's own duration (duration_minutes is the
    // single source of truth), so a 15-minute service yields 15-minute slots,
    // a 40-minute service 40-minute slots, etc.
    const interval = durationMinutes;

    for (let m = 0; m + interval <= totalMinutes; m += interval) {
      const mins = startMinutes + m;
      const h = Math.floor(mins / 60);
      const min = mins % 60;
      const timeStr = `${h.toString().padStart(2, "0")}:${min.toString().padStart(2, "0")}`;
      const isTodayPast = dateStr === todayStr && timeStr <= nowTime;
      if (seen.has(timeStr) || bookedStartTimes.has(timeStr) || isTodayPast) continue;
      if (slotOverlapsAny(mins, durationMinutes, bookedIntervals)) continue;
      seen.add(timeStr);
      times.push(timeStr);
    }
  }
  times.sort((a, b) => {
    const [ah, am] = a.split(":").map(Number);
    const [bh, bm] = b.split(":").map(Number);
    return ah * 60 + am - (bh * 60 + bm);
  });
  return times;
}

/** Format "HH:mm" as a 12-hour clock string; "—" when missing/unparseable. */
export function formatTimeDisplay(time: string | null | undefined): string {
  if (!time) {
    return "—";
  }

  const [h, m] = time.split(":").map(Number);

  if (Number.isNaN(h) || Number.isNaN(m)) {
    return "—";
  }

  const ampm = h >= 12 ? "PM" : "AM";
  const hour = h % 12 || 12;

  return `${hour}:${m.toString().padStart(2, "0")} ${ampm}`;
}
/**
 * Create a booking via the `createBooking` server function (validation +
 * slot-overlap checks + notifications happen there). On success returns the
 * patient-facing appointment number, notification results and the payment /
 * offer state the booking page needs to show next (video consultations are
 * prepaid, so `amount` / `paymentStatus` drive the payment step).
 */
export async function createAppointment(
  name: string,
  phone: string,
  email: string,
  serviceId: string,
  date: string,
  time?: string,
  notes?: string,
): Promise<{
  error: string | null;
  id: string | null;
  appointmentNo: string | null;
  notifications: NotificationResult[];
  amount: number | null;
  paymentStatus: string | null;
  offerTitle: string | null;
}> {
  return createBooking({
    data: {
      name,
      phone: phone.trim() || undefined,
      email: email.trim() || undefined,
      serviceId,
      date,
      time,
      notes: notes?.trim() || undefined,
    },
  });
}

export interface AppointmentStatus {
  id: string;
  /** Short patient-facing appointment number (falls back to the row UUID for legacy rows). */
  appointmentNo: string;
  status: "pending" | "confirmed" | "rejected" | "cancelled" | "completed" | "arrived" | "no_show";
  date: string;
  /** "HH:mm". null for flexible services (e.g. Home Visit — doctor confirms the time). */
  time: string | null;
  serviceName: string | null;
  createdAt: string;
  /**
   * Video consultation join state — present only for video-consultation
   * appointments. Never contains internal UUIDs.
   */
  video?: {
    /** Short patient-facing code (e.g. "VC-7Q4M2K9XZP"); null before the doctor starts the call. */
    vcNo: string | null;
    sessionStatus: "scheduled" | "active" | "completed" | null;
    durationMinutes: number | null;
    /** HMAC `?k=` for the patient join URL (null when unconfigured). */
    joinKey: string | null;
  } | null;
}

/**
 * Status-page lookup for ONE appointment: Appointment ID (or legacy UUID) AND
 * the booking phone/email, verified server-side so other patients' data
 * cannot be read by guessing IDs.
 */
export async function checkAppointment(
  appointmentId: string,
  phone: string,
  email: string,
): Promise<{ error: string | null; found: boolean; appointment: AppointmentStatus | null }> {
  return checkAppointmentStatus({
    data: { appointmentId, phone: phone.trim() || undefined, email: email.trim() || undefined },
  });
}

export interface RecoveredAppointment {
  /** Short patient-facing appointment number (falls back to the row UUID for legacy rows). */
  appointmentNo: string;
  patientName: string;
  status: AppointmentStatus["status"];
  date: string;
  /** "HH:mm". null for flexible services (e.g. Home Visit). */
  time: string | null;
  serviceName: string | null;
}

/**
 * "Find My Appointment" recovery (no account needed): matches name AND at
 * least one contact method server-side and returns every appointment found.
 */
export async function recoverAppointments(
  name: string,
  phone: string,
  email: string,
): Promise<{ error: string | null; appointments: RecoveredAppointment[] }> {
  return recoverAppointment({
    data: { name, phone: phone.trim() || undefined, email: email.trim() || undefined },
  });
}

export interface OrderStatusItem {
  productName: string;
  price: number;
  quantity: number;
}

export interface OrderStatusHistoryEntry {
  id: string;
  status: string;
  note: string | null;
  createdAt: string;
}

export interface OrderStatus {
  id: string;
  orderNo: string;
  status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
  createdAt: string;
  total: number;
  paymentStatus: string;
  items: OrderStatusItem[];
  history: OrderStatusHistoryEntry[];
}

/**
 * Status-page lookup for one order: Order ID + phone/email, verified
 * server-side (same ownership proof as the appointment lookup).
 */
export async function checkOrder(
  orderNo: string,
  phone: string,
  email: string,
): Promise<{ error: string | null; found: boolean; order: OrderStatus | null }> {
  return checkOrderStatus({
    data: { orderNo, phone: phone.trim() || undefined, email: email.trim() || undefined },
  });
}

export interface RecoveredOrder {
  orderNo: string;
  name: string;
  total: number;
  status: string;
  createdAt: string;
}

/**
 * Guest order recovery: matches name AND a contact method server-side and
 * returns the orders placed with those details.
 */
export async function recoverOrders(
  name: string,
  phone: string,
  email: string,
): Promise<{ error: string | null; orders: RecoveredOrder[] }> {
  return recoverOrder({
    data: { name, phone: phone.trim() || undefined, email: email.trim() || undefined },
  });
}
