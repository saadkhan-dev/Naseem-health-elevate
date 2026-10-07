/**
 * Booking data helpers (server-only): services, weekly availability, times
 * already taken on a date, slot generation, and a bare appointment insert.
 *
 * Runs on the shared anon-key `supabase` client (`@/lib/supabase`), so RLS
 * applies. None of the functions here validate a booking — the live path
 * validates through `./slot-validation.ts` and the checks inside
 * `src/lib/actions.functions.ts`, with the DB-level double-booking guard in
 * `supabase/booking-overlap-guard.sql` as the last line of defence (both
 * application layers must be preserved alongside it).
 *
 * Only `./admin.ts` imports from this file (for its types); the active
 * booking UI reads `src/lib/bookings.ts` instead.
 */

import { supabase } from "@/lib/supabase";

export interface Service {
  id: string;
  name: string;
  description: string | null;
  duration_minutes: number;
  price: number;
  is_active: boolean;
}

export interface AvailabilitySlot {
  id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_available: boolean;
}

export interface Appointment {
  id: string;
  patient_id: string;
  service_id: string;
  date: string;
  time: string;
  status: "pending" | "confirmed" | "completed" | "cancelled" | "rejected" | "arrived" | "no_show";
  notes: string | null;
  created_at: string;
}

export async function getServices(): Promise<Service[]> {
  const { data } = await supabase.from("services").select("*").eq("is_active", true).order("name");
  return data ?? [];
}

export async function getAvailability(): Promise<AvailabilitySlot[]> {
  const { data } = await supabase
    .from("availability")
    .select("*")
    .eq("is_available", true)
    .order("day_of_week");
  return data ?? [];
}

/**
 * Start times already taken on `date`, returned as a Set for O(1) lookups by
 * the slot generator. Cancelled / rejected / no-show appointments are
 * excluded — they no longer occupy the slot — while pending, confirmed,
 * arrived and completed ones do.
 */
export async function getBookedSlots(date: string) {
  const { data } = await supabase
    .from("appointments")
    .select("time")
    .eq("date", date)
    .not("status", "in", '("cancelled","rejected","no_show")');
  return new Set(data?.map((a) => a.time) ?? []);
}

/**
 * Candidate "HH:mm" start times for `date`: for every availability window on
 * that weekday, step from the window start in `interval`-minute increments
 * and keep the starts that fit entirely inside the window and are not in
 * `bookedSlots`.
 *
 * `interval = max(durationMinutes, 30)` — even a shorter service never gets
 * finer than 30-minute granularity, and every start is aligned to the window
 * start rather than to the clock hour. A weekday without availability (or
 * with no room for one full interval) yields no slots.
 */
export function generateTimeSlots(
  availability: AvailabilitySlot[],
  date: Date,
  bookedSlots: Set<string>,
  durationMinutes: number,
): string[] {
  const dayOfWeek = date.getDay();
  const slots = availability.filter((a) => a.day_of_week === dayOfWeek);
  if (slots.length === 0) return [];

  const times: string[] = [];
  for (const slot of slots) {
    const [startH, startM] = slot.start_time.split(":").map(Number);
    const [endH, endM] = slot.end_time.split(":").map(Number);
    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;
    const totalMinutes = endMinutes - startMinutes;
    const interval = Math.max(durationMinutes, 30);

    for (let m = 0; m + interval <= totalMinutes; m += interval) {
      const mins = startMinutes + m;
      const h = Math.floor(mins / 60);
      const min = mins % 60;
      const timeStr = `${h.toString().padStart(2, "0")}:${min.toString().padStart(2, "0")}`;
      if (!bookedSlots.has(timeStr)) {
        times.push(timeStr);
      }
    }
  }
  return times;
}

export function formatTimeDisplay(time: string): string {
  const [h, m] = time.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  const hour = h % 12 || 12;
  return `${hour}:${m.toString().padStart(2, "0")} ${ampm}`;
}

/**
 * Insert an appointment in `pending` status and return its id. No slot or
 * ownership validation happens here — that is the caller's job — and a
 * double-booking attempt surfaces as the raw Postgres error from the
 * exact-slot unique index / duration-aware overlap exclusion constraint
 * (`supabase/booking-overlap-guard.sql`).
 */
export async function createAppointment(
  patientId: string,
  serviceId: string,
  date: string,
  time: string,
): Promise<{ error: string | null; id: string | null }> {
  const { data, error } = await supabase
    .from("appointments")
    .insert({ patient_id: patientId, service_id: serviceId, date, time, status: "pending" })
    .select("id")
    .single();

  if (error) return { error: error.message, id: null };
  return { error: null, id: data.id };
}
