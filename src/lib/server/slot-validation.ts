/**
 * Shared server-side slot rules (server-only) for appointments that carry a
 * fixed time: date/time sanity, open-window membership and overlap.
 *
 * `validateAppointmentSlot` is the reusable checker — it backs admin and
 * patient rescheduling plus both reschedule-approval flows (the four call
 * sites in `src/lib/actions.functions.ts`). A new booking runs the
 * equivalent checks inline there and reuses `getOpenAvailabilityWindows` for
 * its slot grid. Date/time math uses the clinic's fixed UTC+5 helpers from
 * `@/lib/clinic`; interval arithmetic comes from `@/lib/slot-logic`.
 *
 * This application-level scan is deliberately NOT the only guard: the DB
 * enforces the same window atomically via the exact-slot unique index
 * (`supabase/appointment-flow.sql`) and the duration-aware exclusion
 * constraint (`supabase/booking-overlap-guard.sql`). Both layers must be
 * preserved — the app scan alone is not atomic under concurrency.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { todayInClinic, nowTimeInClinic, toMinutes } from "@/lib/clinic";
import { intervalsOverlap } from "@/lib/slot-logic";

export interface OpenWindow {
  /** Start of the window in minutes since midnight. */
  start: number;
  /** End of the window in minutes since midnight. */
  end: number;
}

/**
 * Open availability windows for a specific calendar date, in minutes since
 * midnight. Combines three independent sources for that date:
 *   - the regular weekly `availability` rows for that weekday,
 *   - the recurring weekly `recurring_availability` rows for that weekday,
 *   - any one-time `custom_availability` rows for that exact date.
 * Extra slots ADD to the schedule (they never replace the regular hours), and
 * overlapping/duplicate windows are harmless — the slot grid deduplicates the
 * generated times, and booked appointments are filtered separately.
 */
export async function getOpenAvailabilityWindows(
  admin: SupabaseClient,
  date: string,
): Promise<OpenWindow[]> {
  const [y, m, d] = date.split("-").map(Number);
  const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();

  const [regular, recurring, custom] = await Promise.all([
    admin
      .from("availability")
      .select("start_time, end_time")
      .eq("day_of_week", dayOfWeek)
      .eq("is_available", true),
    admin
      .from("recurring_availability")
      .select("start_time, end_time")
      .eq("day_of_week", dayOfWeek)
      .eq("is_available", true),
    admin
      .from("custom_availability")
      .select("start_time, end_time")
      .eq("specific_date", date)
      .eq("is_available", true),
  ]);

  const windows: OpenWindow[] = [];
  for (const row of [...(regular.data ?? []), ...(recurring.data ?? []), ...(custom.data ?? [])]) {
    const start = toMinutes(row.start_time as string);
    const end = toMinutes(row.end_time as string);
    if (end > start) windows.push({ start, end });
  }
  return windows;
}

/**
 * Shared server-side slot validation used by every (re)booking path so the
 * rules are identical everywhere:
 *  - Home Visit has no fixed slot — only the date is validated.
 *  - The date must be today or later (clinic timezone).
 *  - Same-day slots must be in the future (clinic timezone).
 *  - The time must fall on a duration-aligned slot inside an open
 *    availability window for that weekday.
 *  - The new [time, time+duration) interval must not overlap any active
 *    appointment for that date (excluding `excludeId`).
 *
 * Returns a human-readable error string, or `null` when the slot is valid.
 */
export async function validateAppointmentSlot(
  admin: SupabaseClient,
  input: {
    date: string;
    time: string | null;
    durationMinutes: number;
    isHomeVisit: boolean;
    /** Appointment id to ignore during the overlap scan (self). */
    excludeId?: string;
  },
): Promise<string | null> {
  const today = todayInClinic();
  if (input.date < today) {
    return "That date has already passed. Please pick a future date.";
  }

  if (input.isHomeVisit) return null;

  if (!input.time) return "A time slot is required.";
  if (input.date === today && input.time <= nowTimeInClinic()) {
    return "That time has already passed. Please pick a later slot.";
  }

  const timeMin = toMinutes(input.time);
  const duration = input.durationMinutes;

  const windows = await getOpenAvailabilityWindows(admin, input.date);

  const inOpenWindow = windows.some((w) => {
    if (timeMin < w.start || timeMin >= w.end || timeMin + duration > w.end) return false;
    return (timeMin - w.start) % duration === 0;
  });

  if (!inOpenWindow) {
    return "That slot is not available. Please pick an open slot.";
  }

  let query = admin
    .from("appointments")
    .select("time, services:service_id (duration_minutes)")
    .eq("date", input.date)
    .not("status", "in", '("cancelled","rejected","no_show")');
  if (input.excludeId) query = query.neq("id", input.excludeId);

  const { data: activeRows } = await query;

  const overlaps = (activeRows ?? []).some((r) => {
    const t = r.time as string | null;
    if (!t) return false;
    const [th, tm] = t.split(":").map(Number);
    const otherDur =
      (r.services as { duration_minutes?: number | null } | null)?.duration_minutes ?? 30;
    return intervalsOverlap(timeMin, duration, th * 60 + tm, otherDur);
  });

  if (overlaps) {
    return "That time overlaps an existing appointment. Please pick another time.";
  }

  return null;
}
