/**
 * Pure authorization helpers for video consultations.
 *
 * Kept free of Supabase / env / DOM imports so the ownership, contact and
 * join-window rules can be unit-tested directly. The server modules
 * (`video-payments.ts`, `video-sessions.ts`) load rows, then call these.
 */

export interface AppointmentOwnershipRow {
  patient_id: string | null;
}

export interface AppointmentContactRow {
  patient_phone: string | null;
  patient_email: string | null;
}

/** Strip formatting so "0300-1234567" and "0300 1234567" compare equal. */
export function normalizePhone(value: string | null | undefined): string {
  return (value ?? "").replace(/\D/g, "");
}

export function normalizeEmail(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** The signed-in caller owns the appointment (same auth user id). */
export function isAppointmentOwner(
  appointment: AppointmentOwnershipRow,
  actorUserId: string | null | undefined,
): boolean {
  return Boolean(appointment.patient_id && actorUserId && appointment.patient_id === actorUserId);
}

/** The caller knows the phone or email that was captured at booking. */
export function matchesBookingContact(
  appointment: AppointmentContactRow,
  contact: { phone?: string | null; email?: string | null },
): boolean {
  const storedPhone = normalizePhone(appointment.patient_phone);
  const givenPhone = normalizePhone(contact.phone);
  const phoneOk = storedPhone.length > 0 && storedPhone === givenPhone;

  const storedEmail = normalizeEmail(appointment.patient_email);
  const givenEmail = normalizeEmail(contact.email);
  const emailOk = storedEmail.length > 0 && storedEmail === givenEmail;

  return phoneOk || emailOk;
}

export type VideoPaymentAccess = "owner" | "contact" | "denied";

/**
 * Authorize a prepayment submission.
 *
 * - A signed-in user must own the appointment when it is already claimed by a
 *   different `patient_id`.
 * - Guest (or unclaimed) appointments fall back to the contact details captured
 *   at booking, which is the same proof the public status lookup uses.
 */
export function authorizeVideoPaymentAccess(
  appointment: AppointmentOwnershipRow & AppointmentContactRow,
  actor: { userId?: string | null; phone?: string | null; email?: string | null },
): VideoPaymentAccess {
  if (isAppointmentOwner(appointment, actor.userId)) return "owner";
  if (appointment.patient_id) return "denied";
  return matchesBookingContact(appointment, actor) ? "contact" : "denied";
}

// ---------------------------------------------------------------------------
// Join window (Asia/Karachi, UTC+5, no daylight saving)
// ---------------------------------------------------------------------------

/** Pakistan Standard Time is a fixed UTC+5 offset. */
export const CLINIC_UTC_OFFSET_MS = 5 * 60 * 60 * 1000;
export const VIDEO_JOIN_OPEN_BEFORE_MS = 15 * 60 * 1000;
export const VIDEO_JOIN_CLOSE_AFTER_MS = 30 * 60 * 1000;
export const DEFAULT_CONSULTATION_MINUTES = 30;

/**
 * Convert a clinic-local `YYYY-MM-DD` + `HH:mm` into a UTC epoch in ms.
 * Returns null for malformed or out-of-range values instead of silently
 * letting `Date.UTC` normalise them (e.g. month 13 → next year).
 */
export function clinicDateTimeToUtcMs(
  date: string | null | undefined,
  time: string | null | undefined,
): number | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec((date ?? "").trim());
  const timeMatch = /^(\d{2}):(\d{2})/.exec((time ?? "").trim());
  if (!dateMatch || !timeMatch) return null;

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59) return null;

  const utc = Date.UTC(year, month - 1, day, hour, minute);
  if (!Number.isFinite(utc)) return null;
  return utc - CLINIC_UTC_OFFSET_MS;
}

export type VideoJoinWindowReason = "not_yet" | "ended" | "scheduled_time_missing";

export type VideoJoinWindowResult =
  | { allowed: true; reason: null; startMs: number; opensAtMs: number; closesAtMs: number }
  | { allowed: false; reason: VideoJoinWindowReason };

/**
 * Patients may join from 15 minutes before the scheduled start until 30
 * minutes after the scheduled end. The window is computed in clinic time but
 * compared against `nowMs` (epoch) so it is timezone-safe.
 */
export function evaluateVideoJoinWindow(input: {
  date: string | null | undefined;
  time: string | null | undefined;
  durationMinutes: number | null | undefined;
  nowMs: number;
}): VideoJoinWindowResult {
  const startMs = clinicDateTimeToUtcMs(input.date, input.time);
  if (startMs === null) return { allowed: false, reason: "scheduled_time_missing" };

  const durationMinutes =
    input.durationMinutes && input.durationMinutes > 0
      ? input.durationMinutes
      : DEFAULT_CONSULTATION_MINUTES;
  const opensAtMs = startMs - VIDEO_JOIN_OPEN_BEFORE_MS;
  const closesAtMs = startMs + durationMinutes * 60 * 1000 + VIDEO_JOIN_CLOSE_AFTER_MS;

  if (input.nowMs < opensAtMs) return { allowed: false, reason: "not_yet" };
  if (input.nowMs > closesAtMs) return { allowed: false, reason: "ended" };
  return { allowed: true, reason: null, startMs, opensAtMs, closesAtMs };
}
