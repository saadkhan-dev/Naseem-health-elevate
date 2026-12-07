/**
 * Server functions — the entire HTTP API surface of the app.
 *
 * Every `createServerFn` here is an endpoint the browser calls through the
 * React Query hooks in `src/hooks/queries/*` (and a few client libs such as
 * `src/lib/payment.ts` / `src/lib/admin-data.ts`). This single file is grouped
 * by `// --- section ---` banners:
 *
 *   - auth middleware        adminMiddleware / patientMiddleware / anyAuth /
 *                            optionalAuth (the ONLY authorization boundary)
 *   - booking + recovery     createBooking, check/recover appointment/order status
 *   - appointment workflow   adminUpdateAppointmentStatus (state-machine + WhatsApp),
 *                            admin/patient reschedule apply, patient claim/cancel
 *   - availability           weekly, custom one-off, recurring slot editors
 *   - catalog/content CRUD   services, products, videos, conditions, reviews, FAQs,
 *                            doctor profile, store settings, delivery areas
 *   - video                  session create, vcNo join lookup, LiveKit token,
 *                            session events/status, notification resend
 *   - payments               video (submit/verify/receipt/admin-set), order payment
 *                            for signed-in and guest orders — business rules live in
 *                            src/lib/server/video-payments.ts and order-payments.ts
 *   - orders                 placeOrder, list/detail, reorder, order requests,
 *                            admin status/delivery-charge/request moderation
 *   - notifications          patient + admin notification lists and read state
 *   - patient portal         profile, documents (storage), test recommendations
 *   - support                public/patient submit, admin reply (email+SMS only)
 *   - reminders/analytics    admin reminder CRUD + cron send, dashboards
 *   - voice translation      Azure token grant + per-session interpreter state
 *
 * Security model (IMPORTANT):
 *  - Authorization is enforced by the `.middleware(...)` chain here and by
 *    Postgres RLS — never by the UI route. `adminMiddleware` requires the staff
 *    session with role admin/doctor; `patientMiddleware` requires the patient
 *    session and scopes writes to that user's own rows.
 *  - Handlers use the service-role client (`getSupabaseAdmin`, RLS bypassing),
 *    so every handler must re-check ownership/authorization itself.
 *  - Notification sends are best-effort: a WhatsApp/email failure must never
 *    fail the underlying booking, payment or status change.
 *
 * Repo navigation, data flows and env vars: see PROJECT_MAP.md.
 */

import { createMiddleware, createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { supabase, staffSupabase } from "@/lib/supabase";
import { getSupabaseAdmin, isAdminOrDoctor } from "./server/supabase-admin";
import { recoverAppointmentsByContact } from "./server/recover-appointments";
import { recoverOrdersByContact } from "./server/recover-orders";
import {
  submitVideoPaymentForAppointment,
  setVideoPaymentStatus,
  verifyVideoPaymentForAppointment,
  submitVideoPaymentReceipt,
} from "./server/video-payments";
import {
  submitOrderPaymentForOrder,
  submitOrderPaymentByIdentifier,
  submitOrderPaymentReceipt as submitOrderReceipt,
  verifyOrderPaymentByIdentifier,
  setOrderPaymentStatus as setOrderPayment,
} from "./server/order-payments";
import { resolveVideoOffer, recordOfferUsage, releaseOfferUsage } from "./server/video-offers";
import {
  createVideoSessionForAppointment,
  getVideoJoinByVcNo as getVideoJoinByVcNoServer,
  mintVideoJoinToken,
  recordVideoSessionEvent,
  resendVideoNotification,
} from "./server/video-sessions";
import { getLiveKitUsageSnapshot } from "./server/livekit-usage";
import { safeComputeVideoJoinKey } from "./server/video-join-key";
import {
  getVideoTranslationState as getVideoTranslationStateServer,
  setVideoTranslationState as setVideoTranslationStateServer,
  grantVideoTranslationToken,
} from "./server/voice-translation";
import {
  createPatientNotification,
  createAdminNotification,
  buildAdminNotificationDedupKey,
  resolvePatientName,
} from "./server/patient-notifications";
import { validateAppointmentSlot, getOpenAvailabilityWindows } from "./server/slot-validation";
import { buildAdminFocusLink } from "@/lib/admin-focus";
import {
  createAppointmentReminder,
  sendDueAppointmentReminders as sendDueReminders,
} from "./server/reminders";
import { searchSite } from "./server/search";
import { getAnalytics, getLiveAnalytics } from "./server/analytics";
import {
  sendAppointmentNotifications,
  sendStatusChangeNotifications,
  sendRescheduleNotifications,
  sendSupportReplyNotifications,
  sendOrderNotifications,
  getServerNotificationEnv,
  getSiteUrl,
} from "./server/notifications";
import {
  getNotificationConfig,
  type NotificationResult,
  type AppointmentStatusValue,
} from "./notifications";
import {
  bookingSchema,
  recoverSchema,
  submitPaymentSchema,
  verifyPaymentSchema,
  submitReceiptSchema,
} from "./booking-schema";
import { CLINIC_TIME_ZONE, todayInClinic, nowTimeInClinic, toMinutes } from "./clinic";
import { intervalsOverlap } from "./slot-logic";
import { getChatUsageStats, type ChatUsageRange, type ChatUsageStats } from "./server/chat-usage";
import { generateAppointmentNo, generateOrderNo } from "./ids";
import { productEffectivePrice } from "./product-offer-types";
import {
  DEFAULT_STORE_SETTINGS,
  normalizeStoreSettings,
  resolveDeliveryCharge,
  type StoreSettings,
} from "./delivery";

/** Max insert attempts when a freshly generated patient-facing ID collides. */
const ID_RETRY_ATTEMPTS = 5;

const paymentPendingStatuses = ["payment_pending", "payment_failed"] as const;

function paymentStatusEditable(status: string): boolean {
  return paymentPendingStatuses.includes(status as (typeof paymentPendingStatuses)[number]);
}

/**
 * Auth model for this file: admin/doctor writes run through `adminMiddleware`
 * below; reads stay on the anon client + RLS. `createBooking` is intentionally
 * PUBLIC (guest booking, no login required) — payload validated server-side
 * and the slot re-checked to avoid double-booking races.
 */

// ---------------------------------------------------------------------------
// Shared validation
// ---------------------------------------------------------------------------

const uuidSchema = z.string().uuid("Invalid id");
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Invalid time");
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date");

// ---------------------------------------------------------------------------
// Auth middleware (attach token on client, verify role on server)
// ---------------------------------------------------------------------------

/**
 * THE admin/doctor authorization gate. The client phase attaches the STAFF
 * session token (`staffSupabase` — never the patient client); the server phase
 * validates it with the service-role client (tokens cannot be forged) and
 * requires `profiles.role` ∈ {admin, doctor}, exposing `adminUserId` to the
 * handler.
 *
 * Handlers using this middleware write through the RLS-bypassing service-role
 * client, so this check — not Postgres RLS — is the authorization boundary.
 * Never remove it from an admin endpoint; a missing/invalid token throws
 * "Unauthorized", a wrong role throws "Forbidden".
 */
export const adminMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    // Admin/doctor session comes from the DEDICATED staff client, never the
    // public/patient one.
    const accessToken =
      typeof window !== "undefined"
        ? ((await staffSupabase.auth.getSession()).data.session?.access_token ?? null)
        : null;
    return next({ sendContext: { accessToken } });
  })
  .server(async ({ next, context }) => {
    const token = context?.accessToken;
    if (!token) {
      throw new Error("Unauthorized");
    }

    const admin = getSupabaseAdmin();
    const { data: userData, error } = await admin.auth.getUser(token);
    if (error || !userData.user) {
      throw new Error("Unauthorized");
    }

    const { data: profile } = await admin
      .from("profiles")
      .select("role")
      .eq("id", userData.user.id)
      .single();

    if (!profile || (profile.role !== "doctor" && profile.role !== "admin")) {
      throw new Error("Forbidden");
    }

    return next({ context: { adminUserId: userData.user.id } });
  });

/**
 * Attaches the caller's Supabase access token to the server context without
 * requiring a role — used by public functions that return staff-only fields
 * (like the internal session id) only when the caller IS staff.
 */
export const optionalAuthMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const accessToken =
      typeof window !== "undefined"
        ? ((await supabase.auth.getSession()).data.session?.access_token ?? null)
        : null;
    return next({ sendContext: { accessToken } });
  })
  .server(async ({ next, context }) => {
    return next({ context: { accessToken: context?.accessToken ?? null } });
  });

/**
 * Attaches BOTH the public/patient token and the staff/admin token. Used only
 * by the video-consultation join lookup, which serves patients (public
 * session) AND doctors/admins (staff session) on the same public route.
 */
export const anyAuthMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const publicToken =
      typeof window !== "undefined"
        ? ((await supabase.auth.getSession()).data.session?.access_token ?? null)
        : null;
    const staffToken =
      typeof window !== "undefined"
        ? ((await staffSupabase.auth.getSession()).data.session?.access_token ?? null)
        : null;
    return next({ sendContext: { publicToken, staffToken } });
  })
  .server(async ({ next, context }) => {
    return next({
      context: {
        publicToken: context?.publicToken ?? null,
        staffToken: context?.staffToken ?? null,
      },
    });
  });

/**
 * Requires a signed-in user with a `patient` (or staff) profile role. Used by
 * every patient-dashboard write so ownership can be verified server-side — the
 * patient can only ever act on their OWN appointments/documents/orders.
 */
export const patientMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const accessToken =
      typeof window !== "undefined"
        ? ((await supabase.auth.getSession()).data.session?.access_token ?? null)
        : null;
    return next({ sendContext: { accessToken } });
  })
  .server(async ({ next, context }) => {
    const token = context?.accessToken;
    if (!token) throw new Error("Unauthorized");

    const admin = getSupabaseAdmin();
    const { data: userData, error } = await admin.auth.getUser(token);
    if (error || !userData.user) throw new Error("Unauthorized");

    const { data: profile } = await admin
      .from("profiles")
      .select("role")
      .eq("id", userData.user.id)
      .single();

    if (
      !profile ||
      (profile.role !== "patient" && profile.role !== "doctor" && profile.role !== "admin")
    ) {
      throw new Error("Forbidden");
    }

    return next({ context: { patientId: userData.user.id } });
  });

// ---------------------------------------------------------------------------
// Public — guest booking (no login)
// ---------------------------------------------------------------------------

export interface CreateBookingResult {
  error: string | null;
  id: string | null;
  /** Short patient-facing appointment number (e.g. "APT-7K4M92"). */
  appointmentNo: string | null;
  /** Delivery results per channel (email / SMS / WhatsApp). Empty when no contact method was given. */
  notifications: NotificationResult[];
  /** Charged amount in Rs. for a video consultation (after any offer); null for other services. */
  amount: number | null;
  /** payment_status snapshot for a video consultation ("payment_pending" | "waived"); null for other services. */
  paymentStatus: string | null;
  /** Offer title when a video offer was applied at booking; null otherwise. */
  offerTitle: string | null;
}

/**
 * Public appointment booking (guest or signed-in — no auth middleware).
 *
 * Validates the payload (`bookingSchema`), re-checks slot availability
 * (validateAppointmentSlot + the DB overlap constraint as backstop), assigns a
 * patient-facing `appointment_no` (ID_RETRY_ATTEMPTS on collision), inserts via
 * the service-role client, then sends booking notifications best-effort
 * (WhatsApp template `appointment_booked`, email, SMS) and returns the delivery
 * results to the UI. Failures of notifications never fail the booking.
 */
export const createBooking = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator(bookingSchema)
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    // When the patient is signed in, link the booking to their account so it
    // shows up in their patient dashboard. Guests keep patient_id = null.
    let patientId: string | null = null;
    if (context?.accessToken) {
      const { data: userData } = await admin.auth.getUser(context.accessToken);
      if (userData?.user) patientId = userData.user.id;
    }

    const { data: service } = await admin
      .from("services")
      .select("id, name, price, duration_minutes, is_active")
      .eq("id", data.serviceId)
      .maybeSingle();

    if (!service || service.is_active !== true) {
      return {
        error: "That service is no longer available. Please pick another one.",
        id: null,
        appointmentNo: null,
        notifications: [],
        amount: null,
        paymentStatus: null,
        offerTitle: null,
      };
    }

    // Home Visit has no fixed slot — the doctor confirms the time after
    // booking. Only the date is required.
    const isHomeVisit = service.name.toLowerCase().includes("home visit");
    // Video consultations are always the 15-minute prepaid flow.
    const isVideo = service.name.toLowerCase().includes("video consultation");
    const duration = isVideo ? 15 : (service.duration_minutes ?? 30);

    if (isVideo && (service.duration_minutes ?? 30) !== 15) {
      return {
        error: "Video consultations are 15 minutes. Please contact the clinic for help.",
        id: null,
        appointmentNo: null,
        notifications: [],
        amount: null,
        paymentStatus: null,
        offerTitle: null,
      };
    }

    const today = todayInClinic();
    if (data.date < today) {
      return {
        error: "That date has already passed. Please pick a future date.",
        id: null,
        appointmentNo: null,
        notifications: [],
        amount: null,
        paymentStatus: null,
        offerTitle: null,
      };
    }
    if (data.time && data.date === today && data.time <= nowTimeInClinic()) {
      return {
        error: "That time has already passed. Please pick a later slot.",
        id: null,
        appointmentNo: null,
        notifications: [],
        amount: null,
        paymentStatus: null,
        offerTitle: null,
      };
    }

    if (!isHomeVisit && !data.time) {
      return {
        error: "Please pick a time slot.",
        id: null,
        appointmentNo: null,
        notifications: [],
        amount: null,
        paymentStatus: null,
        offerTitle: null,
      };
    }

    if (!isHomeVisit) {
      const interval = duration;
      const timeMin = toMinutes(data.time!);

      // Open windows for this date = regular weekly schedule + any one-time
      // custom_availability rows for the exact date (same logic patients see).
      const windows = await getOpenAvailabilityWindows(admin, data.date);

      const inOpenWindow = windows.some((w) => {
        if (timeMin < w.start || timeMin >= w.end || timeMin + interval > w.end) return false;
        return (timeMin - w.start) % interval === 0;
      });

      if (!inOpenWindow) {
        return {
          error: "That slot is not available. Please pick an open slot.",
          id: null,
          appointmentNo: null,
          notifications: [],
          amount: null,
          paymentStatus: null,
          offerTitle: null,
        };
      }

      const { data: existing } = await admin
        .from("appointments")
        .select("id")
        .eq("date", data.date)
        .eq("time", data.time)
        .not("status", "in", '("cancelled","rejected","no_show")')
        .maybeSingle();

      if (existing) {
        return {
          error: "That slot was just taken. Please pick another time.",
          id: null,
          appointmentNo: null,
          notifications: [],
          amount: null,
          paymentStatus: null,
          offerTitle: null,
        };
      }

      // Duration-aware overlap guard: a new [time, time+duration) slot must
      // not overlap ANY booked appointment for that date (e.g. a 40-minute
      // Physiotherapy at 19:00 blocks a 15-minute booking at 19:15 too).
      const { data: activeRows } = await admin
        .from("appointments")
        .select("time, services:service_id (duration_minutes)")
        .eq("date", data.date)
        .not("status", "in", '("cancelled","rejected","no_show")');

      const overlaps = (activeRows ?? []).some((r) => {
        const t = r.time as string | null;
        if (!t) return false;
        const [th, tm] = t.split(":").map(Number);
        const otherDur =
          (r.services as { duration_minutes?: number | null } | null)?.duration_minutes ?? 30;
        return intervalsOverlap(timeMin, duration, th * 60 + tm, otherDur);
      });

      if (overlaps) {
        return {
          error: "That time overlaps an existing appointment. Please pick another time.",
          id: null,
          appointmentNo: null,
          notifications: [],
          amount: null,
          paymentStatus: null,
          offerTitle: null,
        };
      }
    }

    // Payment snapshot for prepaid video consultations: resolve any offer and
    // fix the charged amount at booking time so the fee shown to the patient
    // never changes even if the offer or service price is edited later.
    let amount: number | null = null;
    let paymentStatus: string | null = null;
    let offerId: string | null = null;
    let offerTitle: string | null = null;
    if (isVideo) {
      const decision = await resolveVideoOffer(admin, {
        servicePrice: service.price,
        phone: data.phone ?? null,
        email: data.email ?? null,
        patientName: data.name,
      });
      amount = decision.amount;
      offerId = decision.offer_id;
      offerTitle = decision.offer_title;
      paymentStatus = amount === 0 ? "waived" : "payment_pending";
    }

    // The internal row id is a random UUID (also the primary key). The
    // patient-facing Appointment ID is a separate short code
    // (`appointment_no`, e.g. APT-7K4M92) that is generated here and kept
    // unique by the database — on the (astronomically rare) collision the
    // insert is retried with a fresh code.
    const id = crypto.randomUUID();

    for (let attempt = 0; attempt < ID_RETRY_ATTEMPTS; attempt++) {
      const appointmentNo = generateAppointmentNo();

      const insertPayload: Record<string, unknown> = {
        id,
        patient_id: patientId,
        patient_name: data.name,
        patient_phone: data.phone ?? null,
        patient_email: data.email ?? null,
        service_id: data.serviceId,
        date: data.date,
        time: data.time ?? null,
        duration_minutes: service.duration_minutes,
        notes: data.notes ?? null,
        status: "pending",
        appointment_no: appointmentNo,
      };
      if (isVideo) {
        insertPayload.payment_status = paymentStatus;
        insertPayload.payment_amount = amount;
        insertPayload.offer_id = offerId;
      }

      const { data: inserted, error } = await admin
        .from("appointments")
        .insert(insertPayload)
        .select("id, appointment_no")
        .single();

      if (!error) {
        // Track which offer this booking consumed (if any), so
        // "new_patients" offers stay one-time per patient.
        if (isVideo && offerId) {
          await recordOfferUsage(admin, {
            offer_id: offerId,
            appointment_id: inserted.id as string,
            patientName: data.name,
            phone: data.phone ?? null,
            email: data.email ?? null,
          });
        }

        // Signed-in patients also get an in-app notification.
        if (patientId) {
          await createPatientNotification(admin, {
            userId: patientId,
            type: "appointment_status",
            title: "Appointment requested",
            body: `Your appointment ${appointmentNo} for ${service.name} on ${data.date} is pending confirmation.`,
            link: buildAdminFocusLink("/patient", "appointment", inserted.id as string),
          });
        }

        // Best-effort admin notification for the new booking (authed + guest).
        // Safe summary only — guest phone/email are never included.
        await createAdminNotification(admin, {
          type: "new_appointment",
          title: "New appointment booked",
          body: `${data.name || "A patient"} booked ${service.name} appointment ${appointmentNo} for ${data.date}${
            data.time ? ` at ${data.time.slice(0, 5)}` : ""
          }.`,
          link: buildAdminFocusLink("/admin/appointments", "appointment", inserted.id as string),
          dedupKey: buildAdminNotificationDedupKey("new_appointment", inserted.id as string),
        });

        // Best-effort delivery of the Appointment ID. A channel with no provider
        // credentials is reported as not_configured — never faked.
        const siteUrl = getSiteUrl();
        const notifications = await sendAppointmentNotifications({
          appointmentId: appointmentNo,
          patientName: data.name,
          serviceName: service.name,
          date: data.date,
          time: data.time ?? "Flexible",
          statusUrl: siteUrl ? `${siteUrl}/appointment-status` : undefined,
          phone: data.phone,
          email: data.email,
          isVideo,
          amount,
          offerTitle,
        });

        return {
          error: null,
          id: inserted.id as string,
          appointmentNo,
          notifications,
          amount,
          paymentStatus,
          offerTitle,
        };
      }

      // Only the appointment_no unique index is safe to retry on. Any other
      // collision (23505 exact-slot unique index, or 23P01 from the
      // duration-aware overlap exclusion constraint) is a slot double-booking
      // race: another patient grabbed the slot between our availability check
      // and this insert, so it must be reported — never silently retried.
      const isCodeCollision = error.code === "23505" && /appointment_no/i.test(error.message);
      if (!isCodeCollision) {
        const isSlotCollision = error.code === "23505" || error.code === "23P01";
        return {
          error: isSlotCollision
            ? "That slot was just taken. Please pick another time."
            : error.message,
          id: null,
          appointmentNo: null,
          notifications: [],
          amount: null,
          paymentStatus: null,
          offerTitle: null,
        };
      }
    }

    return {
      error: "Could not generate a unique Appointment ID. Please try again.",
      id: null,
      appointmentNo: null,
      notifications: [],
      amount: null,
      paymentStatus: null,
      offerTitle: null,
    };
  });

// ---------------------------------------------------------------------------
// Public — guest appointment status lookup (Appointment ID + phone/email)
// ---------------------------------------------------------------------------

/**
 * Guest/signed-in status lookup: accepts an appointment ID (or contact
 * details) and returns only the public-safe status projection — designed so a
 * patient without an account can check a booking without exposing other rows.
 */
export const checkAppointmentStatus = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        appointmentId: z.string().trim().min(1, "Enter your Appointment ID").max(64),
        phone: z.string().trim().min(7).max(30).optional(),
        email: z.string().trim().email().max(200).toLowerCase().optional(),
      })
      .refine((v) => v.phone || v.email, { message: "Enter your phone number or email." }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const id = data.appointmentId.trim();

    let query = admin
      .from("appointments")
      .select(
        "id, appointment_no, status, date, time, created_at, service_id, services:service_id (name)",
      );

    // A short patient-facing code (e.g. APT-7K4M92) must never be compared
    // against the uuid `id` column — PostgREST would raise 22P02
    // ("invalid input syntax for type uuid"). Only search `id` when the input
    // is a well-formed UUID (legacy lookups); otherwise match `appointment_no`
    // alone. Either path is ANDed with the phone/email verification below.
    if (uuidSchema.safeParse(id).success) {
      query = query.or(`id.eq.${id},appointment_no.eq.${id}`);
    } else {
      query = query.eq("appointment_no", id);
    }

    if (data.email) query = query.eq("patient_email", data.email);
    if (data.phone) query = query.eq("patient_phone", data.phone);

    const { data: row, error } = await query.maybeSingle();

    if (error || !row) {
      return { error: null, found: false, appointment: null };
    }

    const services = row.services as unknown as { name: string | null } | null;
    const serviceName = services?.name ?? null;

    // For a video consultation, expose the join state (VC code + session
    // status) so the patient's status page can show "waiting / ready / ended".
    // Only safe fields are returned — never the internal UUIDs.
    let video: {
      vcNo: string | null;
      sessionStatus: "scheduled" | "active" | "completed" | null;
      durationMinutes: number | null;
      /** Signed `?k=` for the join URL — this lookup already proved contact. */
      joinKey: string | null;
    } | null = null;
    if (serviceName?.toLowerCase().includes("video consultation")) {
      const { data: vs } = await admin
        .from("video_sessions")
        .select("vc_no, status, duration_minutes")
        .eq("appointment_id", row.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      video = vs
        ? {
            vcNo: (vs.vc_no as string | null) ?? null,
            sessionStatus: vs.status as "scheduled" | "active" | "completed",
            durationMinutes: (vs.duration_minutes as number | null) ?? null,
            joinKey: vs.vc_no
              ? await safeComputeVideoJoinKey(vs.vc_no as string, row.id as string)
              : null,
          }
        : { vcNo: null, sessionStatus: null, durationMinutes: null, joinKey: null };
    }

    return {
      error: null,
      found: true,
      appointment: {
        id: row.id as string,
        appointmentNo: (row.appointment_no as string | null) ?? (row.id as string),
        status: row.status as
          "pending" | "confirmed" | "rejected" | "cancelled" | "completed" | "arrived" | "no_show",
        date: row.date as string,
        time: (row.time as string | null)?.slice(0, 5) ?? null,
        serviceName,
        createdAt: row.created_at as string,
        video,
      },
    };
  });

// ---------------------------------------------------------------------------
// Public — guest appointment recovery ("Find My Appointment")
//
// Security: the patient MUST verify with their name AND (phone OR email) — the
// query never matches on a bare name, so other patients' appointments cannot
// be enumerated by guessing names. Runs on the service-role client like the
// other public server functions. Only the short patient-facing appointment_no
// and the patient's own appointment summary are returned — internal UUIDs are
// never exposed to the patient, and rows that predate the short-ID migration
// (appointment_no IS NULL) are not returned here (they stay reachable through
// the unchanged Appointment ID + phone/email lookup).
//
// The query logic lives in `server/recover-appointments.ts` so it can be
// exercised end-to-end by the e2e tests without the framework wrapper.
// ---------------------------------------------------------------------------

export const recoverAppointment = createServerFn({ method: "POST" })
  .validator(recoverSchema)
  .handler(async ({ data }) => {
    const appointments = await recoverAppointmentsByContact(data);
    return { error: null, appointments };
  });

// ---------------------------------------------------------------------------
// Public — guest order status lookup (Order ID + phone/email)
//
// Mirrors the appointment lookup security model: the caller MUST know the
// short public order number (e.g. "ORD-2T7H4J") AND verify with their phone or
// email from the order. The query never matches on a bare order number, so
// other patients' orders cannot be enumerated. Only safe, patient-facing
// fields are returned — never internal UUIDs beyond the order id used for
// display keys, and never the patient's full name/address/contact details.
// ---------------------------------------------------------------------------

export const checkOrderStatus = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        orderNo: z.string().trim().min(1, "Enter your Order ID").max(64),
        phone: z.string().trim().min(7).max(30).optional(),
        email: z.string().trim().email().max(200).toLowerCase().optional(),
      })
      .refine((v) => v.phone || v.email, { message: "Enter your phone number or email." }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const orderNo = data.orderNo.trim();

    let query = admin
      .from("orders")
      .select(
        "id, order_no, status, created_at, total, payment_status, order_items:order_items (product_id, product_name, price, quantity), status_history:order_status_history (id, status, note, created_at)",
      );

    // Mirror the appointment lookup: only compare `id` when the input is a
    // well-formed UUID (PostgREST raises 22P02 otherwise); leave `order_no`
    // unguarded for the short public code. Either path is ANDed with the
    // phone/email verification below.
    if (uuidSchema.safeParse(orderNo).success) {
      query = query.or(`id.eq.${orderNo},order_no.eq.${orderNo}`);
    } else {
      query = query.eq("order_no", orderNo);
    }

    if (data.email) query = query.eq("email", data.email);
    if (data.phone) query = query.eq("phone", data.phone);

    const { data: row, error } = await query.maybeSingle();

    if (error || !row) {
      return { error: null, found: false, order: null };
    }

    const items = (row.order_items ?? []).map(
      (item: { product_name: string; price: number; quantity: number }) => ({
        productName: item.product_name,
        price: Number(item.price),
        quantity: Number(item.quantity),
      }),
    );
    const history = (row.status_history ?? [])
      .slice()
      .sort((a: { created_at: string }, b: { created_at: string }) =>
        (a.created_at ?? "").localeCompare(b.created_at ?? ""),
      )
      .map((h: { id: string; status: string; note: string | null; created_at: string }) => ({
        id: h.id,
        status: h.status,
        note: h.note,
        createdAt: h.created_at,
      }));

    return {
      error: null,
      found: true,
      order: {
        id: row.id as string,
        orderNo: (row.order_no as string | null) ?? (row.id as string),
        status: row.status as "pending" | "confirmed" | "shipped" | "delivered" | "cancelled",
        createdAt: row.created_at as string,
        total: Number(row.total),
        paymentStatus: (row.payment_status as string | null) ?? "payment_pending",
        items,
        history,
      },
    };
  });

// ---------------------------------------------------------------------------
// Public — guest order recovery ("Find My Order Id")
//
// Security mirrors recoverAppointment: the patient MUST verify with their name
// AND (phone OR email) — the query never matches on a bare name, so other
// patients' orders cannot be enumerated by guessing names.
// ---------------------------------------------------------------------------

export const recoverOrder = createServerFn({ method: "POST" })
  .validator(recoverSchema)
  .handler(async ({ data }) => {
    const orders = await recoverOrdersByContact(data);
    return { error: null, orders };
  });

// ---------------------------------------------------------------------------
// Admin — appointments
// ---------------------------------------------------------------------------

const appointmentStatusSchema = z.enum([
  "pending",
  "confirmed",
  "rejected",
  "cancelled",
  "completed",
  "arrived",
  "no_show",
]);

/**
 * Admin appointment status transition — the appointment state machine.
 *
 * Rejects writes on terminal statuses (rejected/completed/no_show/cancelled),
 * allows `confirmed` only from `pending` (and, for video consultations, only
 * when payment is `payment_verified` or `waived`), stamps the change, then
 * sends status-change notifications best-effort: WhatsApp maps `confirmed` →
 * `appointment_confirmation`, `cancelled`/`rejected` → `appointment_cancelled`,
 * other statuses → no WhatsApp template (reported not_configured). Also writes
 * the in-app patient notification.
 */
export const adminUpdateAppointmentStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, status: appointmentStatusSchema }))
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();

    // Read the appointment first (service role bypasses RLS, so this is safe):
    // we need the patient's contact details to send the status notification,
    // and we want to report clearly if the appointment no longer exists.
    const { data: row } = await admin
      .from("appointments")
      .select(
        "id, patient_id, appointment_no, patient_name, patient_phone, patient_email, date, time, status, payment_status, services:service_id (name)",
      )
      .eq("id", data.id)
      .maybeSingle();

    if (!row) {
      return { error: "Appointment not found.", id: null, status: null, notifications: [] };
    }

    // Setting the same status again is a no-op: skip the write and the
    // duplicate patient notification / status-change messages entirely.
    if (row.status === data.status) {
      return { error: null, id: data.id, status: data.status, notifications: [] };
    }

    // ── Workflow validation ────────────────────────────────────────────────
    // Enforce a strict state-based workflow on the server so invalid
    // transitions (e.g. approving before payment verification, no-show before
    // approval) are rejected even if the frontend is bypassed.
    const services = row.services as unknown as { name: string | null } | null;
    const serviceName = services?.name ?? "";
    const isVideo = serviceName.toLowerCase().includes("video consultation");
    const currentStatus = row.status as string;
    const targetStatus = data.status;
    const paymentStatus = row.payment_status as string | null;
    const paymentSettled = paymentStatus === "payment_verified" || paymentStatus === "waived";
    const TERMINAL = new Set(["rejected", "completed", "no_show", "cancelled"]);

    if (TERMINAL.has(currentStatus)) {
      return {
        error: "This appointment is already closed and cannot be changed.",
        id: data.id,
        status: null,
        notifications: [],
      };
    }

    switch (targetStatus) {
      case "confirmed": {
        if (currentStatus !== "pending") {
          return {
            error: "Only pending appointments can be approved.",
            id: data.id,
            status: null,
            notifications: [],
          };
        }
        if (isVideo && !paymentSettled) {
          return {
            error:
              "The payment must be verified (or waived) before a video consultation can be approved.",
            id: data.id,
            status: null,
            notifications: [],
          };
        }
        break;
      }
      case "rejected": {
        if (currentStatus !== "pending" && currentStatus !== "confirmed") {
          return {
            error: "This appointment cannot be rejected in its current state.",
            id: data.id,
            status: null,
            notifications: [],
          };
        }
        break;
      }
      case "arrived": {
        if (currentStatus !== "confirmed") {
          return {
            error: "Only confirmed appointments can be marked as arrived.",
            id: data.id,
            status: null,
            notifications: [],
          };
        }
        break;
      }
      case "completed": {
        if (currentStatus !== "confirmed" && currentStatus !== "arrived") {
          return {
            error: "Only confirmed or arrived appointments can be completed.",
            id: data.id,
            status: null,
            notifications: [],
          };
        }
        break;
      }
      case "no_show": {
        if (currentStatus !== "confirmed" && currentStatus !== "arrived") {
          return {
            error: "No-show can only be set for approved (confirmed or arrived) appointments.",
            id: data.id,
            status: null,
            notifications: [],
          };
        }
        break;
      }
      case "cancelled": {
        if (currentStatus !== "pending" && currentStatus !== "confirmed") {
          return {
            error: "Only pending or confirmed appointments can be cancelled.",
            id: data.id,
            status: null,
            notifications: [],
          };
        }
        break;
      }
      case "pending": {
        return {
          error: "Cannot revert an appointment to pending status.",
          id: data.id,
          status: null,
          notifications: [],
        };
      }
    }

    const { error } = await admin
      .from("appointments")
      .update({ status: data.status })
      .eq("id", data.id);
    if (error) {
      const isSlotCollision = error.code === "23505" || error.code === "23P01";
      return {
        error: isSlotCollision
          ? "That change conflicts with an existing appointment. Please pick another slot."
          : error.message,
        id: data.id,
        status: null,
        notifications: [],
      };
    }

    // A cancelled/rejected video appointment frees its offer so the patient
    // can use it again on a fresh booking.
    if (data.status === "cancelled" || data.status === "rejected") {
      await releaseOfferUsage(admin, data.id);
    }

    // Signed-in patients get an in-app notification of the status change.
    if (row.patient_id) {
      await createPatientNotification(admin, {
        userId: row.patient_id as string,
        type: "appointment_status",
        title: `Appointment ${data.status}`,
        body: `Your appointment ${(row.appointment_no as string | null) ?? data.id} is now "${data.status}".`,
        link: buildAdminFocusLink("/patient", "appointment", data.id),
      });
    }

    // Best-effort patient notification of the status change. Unconfigured
    // channels are reported as not_configured — never faked.
    const siteUrl = getSiteUrl();
    const notifications = await sendStatusChangeNotifications({
      appointmentId: (row.appointment_no as string | null) ?? (row.id as string),
      patientName: row.patient_name ?? "Patient",
      serviceName: services?.name ?? null,
      date: row.date as string,
      time: (row.time as string | null)?.slice(0, 5) ?? "Flexible",
      statusUrl: siteUrl ? `${siteUrl}/appointment-status` : undefined,
      phone: row.patient_phone ?? undefined,
      email: row.patient_email ?? undefined,
      newStatus: data.status,
      previousStatus: row.status as AppointmentStatusValue | undefined,
    });

    return { error: null, id: data.id, status: data.status, notifications };
  });

/**
 * The order date shown to a customer, in clinic time.
 *
 * `orders.created_at` is the authoritative order-creation timestamp (a DB
 * default), so it is read back from the inserted row rather than recomputed
 * from the clock — the message can never claim a different day than the row.
 * Rendered in Pakistan time (`Asia/Karachi`) to match every other patient-facing
 * date in the app, in a plain unambiguous form rather than a raw ISO instant.
 */
function orderDateForNotification(createdAt: string | null | undefined): string | undefined {
  if (!createdAt) return undefined;
  const when = new Date(createdAt);
  if (Number.isNaN(when.getTime())) return undefined;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: CLINIC_TIME_ZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(when);
}

// ---------------------------------------------------------------------------
// Admin — availability
// ---------------------------------------------------------------------------

export const adminUpdateAvailability = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      data: z.object({
        start_time: timeSchema.optional(),
        end_time: timeSchema.optional(),
        is_available: z.boolean().optional(),
      }),
    }),
  )
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("availability")
      .update(data.data)
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — extra / custom availability (one-time slots for a specific date)
// ---------------------------------------------------------------------------

const customAvailabilityInputSchema = z.object({
  doctor_id: uuidSchema.nullable().optional(),
  specific_date: dateSchema,
  start_time: timeSchema,
  end_time: timeSchema,
  is_available: z.boolean().optional(),
  notes: z.string().max(500).nullable().optional(),
});

/**
 * Rejects obvious mistakes (end before start) and overlapping slots on the
 * SAME date + doctor (clinic-wide `doctor_id = null` is treated like its own
 * scope). Returns a friendly error string or null when the slot is acceptable.
 */
async function customAvailabilityConflict(
  input: {
    doctor_id: string | null;
    specific_date: string;
    start_time: string;
    end_time: string;
  },
  excludeId?: string,
): Promise<string | null> {
  if (toMinutes(input.end_time) <= toMinutes(input.start_time)) {
    return "End time must be after the start time.";
  }

  const admin = getSupabaseAdmin();
  const { data: existing } = await admin
    .from("custom_availability")
    .select("id, doctor_id, start_time, end_time")
    .eq("specific_date", input.specific_date)
    .eq("is_available", true);

  const conflicts = (existing ?? []).some((row) => {
    if (excludeId && row.id === excludeId) return false;
    const sameDoctor = (row.doctor_id ?? null) === (input.doctor_id ?? null);
    if (!sameDoctor) return false;
    return intervalsOverlap(
      toMinutes(input.start_time),
      toMinutes(input.end_time) - toMinutes(input.start_time),
      toMinutes(row.start_time as string),
      toMinutes(row.end_time as string) - toMinutes(row.start_time as string),
    );
  });

  return conflicts
    ? "That time overlaps another extra slot for the same date and doctor. Pick a different time."
    : null;
}

export const adminCreateCustomAvailability = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(customAvailabilityInputSchema)
  .handler(async ({ data }) => {
    const conflict = await customAvailabilityConflict({
      doctor_id: data.doctor_id ?? null,
      specific_date: data.specific_date,
      start_time: data.start_time,
      end_time: data.end_time,
    });
    if (conflict) return { error: conflict };

    const { error } = await getSupabaseAdmin()
      .from("custom_availability")
      .insert({
        doctor_id: data.doctor_id ?? null,
        specific_date: data.specific_date,
        start_time: data.start_time,
        end_time: data.end_time,
        is_available: data.is_available ?? true,
        notes: data.notes ?? null,
      });
    return { error: error?.message ?? null };
  });

export const adminUpdateCustomAvailability = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      data: z.object({
        doctor_id: uuidSchema.nullable().optional(),
        specific_date: dateSchema.optional(),
        start_time: timeSchema.optional(),
        end_time: timeSchema.optional(),
        is_available: z.boolean().optional(),
        notes: z.string().max(500).nullable().optional(),
      }),
    }),
  )
  .handler(async ({ data }) => {
    const current = await getSupabaseAdmin()
      .from("custom_availability")
      .select("id, doctor_id, specific_date, start_time, end_time")
      .eq("id", data.id)
      .maybeSingle();

    if (!current.data) return { error: "That slot no longer exists." };

    const next = {
      doctor_id: data.data.doctor_id === undefined ? current.data.doctor_id : data.data.doctor_id,
      specific_date: data.data.specific_date ?? (current.data.specific_date as string),
      start_time: data.data.start_time ?? (current.data.start_time as string),
      end_time: data.data.end_time ?? (current.data.end_time as string),
    };

    const conflict = await customAvailabilityConflict(
      {
        doctor_id: next.doctor_id,
        specific_date: next.specific_date,
        start_time: next.start_time,
        end_time: next.end_time,
      },
      data.id,
    );
    if (conflict) return { error: conflict };

    const { error } = await getSupabaseAdmin()
      .from("custom_availability")
      .update({
        doctor_id: next.doctor_id,
        specific_date: next.specific_date,
        start_time: next.start_time,
        end_time: next.end_time,
        is_available: data.data.is_available,
        notes: data.data.notes === undefined ? undefined : data.data.notes,
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

export const adminDeleteCustomAvailability = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("custom_availability")
      .delete()
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — recurring (weekly) extra availability
// ---------------------------------------------------------------------------

const recurringAvailabilityInputSchema = z.object({
  doctor_id: uuidSchema.nullable().optional(),
  // 0 = Sunday … 6 = Saturday (same convention as `availability`).
  day_of_week: z.number().int().min(0).max(6),
  start_time: timeSchema,
  end_time: timeSchema,
  is_available: z.boolean().optional(),
  notes: z.string().max(500).nullable().optional(),
});

/**
 * Rejects obvious mistakes (end before start) and overlapping recurring slots
 * for the SAME weekday + doctor (clinic-wide `doctor_id = null` is its own
 * scope). Mirrors `customAvailabilityConflict` — one-time and recurring slots
 * live in separate tables and are simply merged (and deduplicated) at booking
 * time, so a recurring slot never has to fight a one-time slot.
 */
async function recurringAvailabilityConflict(
  input: {
    doctor_id: string | null;
    day_of_week: number;
    start_time: string;
    end_time: string;
  },
  excludeId?: string,
): Promise<string | null> {
  if (toMinutes(input.end_time) <= toMinutes(input.start_time)) {
    return "End time must be after the start time.";
  }

  const admin = getSupabaseAdmin();
  const { data: existing } = await admin
    .from("recurring_availability")
    .select("id, doctor_id, day_of_week, start_time, end_time")
    .eq("day_of_week", input.day_of_week)
    .eq("is_available", true);

  const conflicts = (existing ?? []).some((row) => {
    if (excludeId && row.id === excludeId) return false;
    const sameDoctor = (row.doctor_id ?? null) === (input.doctor_id ?? null);
    if (!sameDoctor) return false;
    return intervalsOverlap(
      toMinutes(input.start_time),
      toMinutes(input.end_time) - toMinutes(input.start_time),
      toMinutes(row.start_time as string),
      toMinutes(row.end_time as string) - toMinutes(row.start_time as string),
    );
  });

  return conflicts
    ? "That time overlaps another recurring slot for the same weekday and doctor. Pick a different time."
    : null;
}

export const adminCreateRecurringAvailability = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(recurringAvailabilityInputSchema)
  .handler(async ({ data }) => {
    const conflict = await recurringAvailabilityConflict({
      doctor_id: data.doctor_id ?? null,
      day_of_week: data.day_of_week,
      start_time: data.start_time,
      end_time: data.end_time,
    });
    if (conflict) return { error: conflict };

    const { error } = await getSupabaseAdmin()
      .from("recurring_availability")
      .insert({
        doctor_id: data.doctor_id ?? null,
        day_of_week: data.day_of_week,
        start_time: data.start_time,
        end_time: data.end_time,
        is_available: data.is_available ?? true,
        notes: data.notes ?? null,
      });
    return { error: error?.message ?? null };
  });

/**
 * Update a recurring slot. Because the slot repeats every week, editing it
 * changes every FUTURE occurrence — already-booked appointments are untouched
 * (they are stored rows of their own and are never rewritten here).
 */
export const adminUpdateRecurringAvailability = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      data: z.object({
        doctor_id: uuidSchema.nullable().optional(),
        day_of_week: z.number().int().min(0).max(6).optional(),
        start_time: timeSchema.optional(),
        end_time: timeSchema.optional(),
        is_available: z.boolean().optional(),
        notes: z.string().max(500).nullable().optional(),
      }),
    }),
  )
  .handler(async ({ data }) => {
    const current = await getSupabaseAdmin()
      .from("recurring_availability")
      .select("id, doctor_id, day_of_week, start_time, end_time")
      .eq("id", data.id)
      .maybeSingle();

    if (!current.data) return { error: "That recurring slot no longer exists." };

    const next = {
      doctor_id: data.data.doctor_id === undefined ? current.data.doctor_id : data.data.doctor_id,
      day_of_week: data.data.day_of_week ?? (current.data.day_of_week as number),
      start_time: data.data.start_time ?? (current.data.start_time as string),
      end_time: data.data.end_time ?? (current.data.end_time as string),
    };

    const conflict = await recurringAvailabilityConflict(
      {
        doctor_id: next.doctor_id,
        day_of_week: next.day_of_week,
        start_time: next.start_time,
        end_time: next.end_time,
      },
      data.id,
    );
    if (conflict) return { error: conflict };

    const { error } = await getSupabaseAdmin()
      .from("recurring_availability")
      .update({
        doctor_id: next.doctor_id,
        day_of_week: next.day_of_week,
        start_time: next.start_time,
        end_time: next.end_time,
        is_available: data.data.is_available,
        notes: data.data.notes === undefined ? undefined : data.data.notes,
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

/**
 * Delete a recurring slot — it disappears from every future date. Existing
 * appointments are never deleted or modified.
 */
export const adminDeleteRecurringAvailability = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("recurring_availability")
      .delete()
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — services
// ---------------------------------------------------------------------------

const serviceInputSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  description: z.string().max(2000).optional(),
  // null/undefined = flexible (no fixed slot) — e.g. Home Visit, confirmed by the doctor.
  duration_minutes: z.number().int().min(5).max(480).nullable().optional(),
  // null/undefined = free / "mention on call" — a service can be created with no price.
  price: z.number().min(0).nullable().optional(),
  is_active: z.boolean().optional(),
});

export const adminCreateService = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(serviceInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("services")
      .insert({
        ...data,
        duration_minutes: data.duration_minutes ?? null,
        price: data.price ?? 0,
      });
    return { error: error?.message ?? null };
  });

export const adminUpdateService = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, data: serviceInputSchema.partial() }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("services")
      .update({ ...data.data, duration_minutes: data.data.duration_minutes ?? null })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

export const adminDeleteService = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("services").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — delivery areas
// ---------------------------------------------------------------------------

export const adminCreateDeliveryArea = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      name: z.string().trim().min(1, "Area name is required").max(100),
      delivery_charge: z.number().min(0),
      free_delivery_threshold: z.number().min(0).nullable().optional(),
      delivery_note: z.string().max(500).nullable().optional(),
      is_active: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();

    const { error } = await admin.from("delivery_areas").insert({
      name: data.name.trim(),
      delivery_charge: data.delivery_charge,
      free_delivery_threshold: data.free_delivery_threshold ?? null,
      delivery_note: data.delivery_note ?? null,
      is_active: data.is_active ?? true,
    });

    if (error) {
      if (error.code === "23505") {
        return { error: "An active area with that name already exists." };
      }
      return { error: error.message };
    }

    return { error: null };
  });

export const adminUpdateDeliveryArea = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      data: z.object({
        name: z.string().trim().min(1, "Area name is required").max(100).optional(),
        delivery_charge: z.number().min(0).optional(),
        free_delivery_threshold: z.number().min(0).nullable().optional(),
        delivery_note: z.string().max(500).nullable().optional(),
        is_active: z.boolean().optional(),
      }),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();

    const existing = await admin
      .from("delivery_areas")
      .select("id, name, is_active")
      .eq("id", data.id)
      .maybeSingle();

    if (!existing) return { error: "Delivery area not found." };

    const { error } = await admin
      .from("delivery_areas")
      .update({
        ...(data.data.name && { name: data.data.name.trim() }),
        ...(data.data.delivery_charge != null && { delivery_charge: data.data.delivery_charge }),
        ...(data.data.free_delivery_threshold != null && {
          free_delivery_threshold: data.data.free_delivery_threshold,
        }),
        ...(data.data.delivery_note !== undefined && { delivery_note: data.data.delivery_note }),
        ...(data.data.is_active != null && { is_active: data.data.is_active }),
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.id);

    if (error) {
      if (error.code === "23505") {
        return { error: "Another active area with that name already exists." };
      }
      return { error: error.message };
    }

    return { error: null };
  });

export const adminGetDeliveryAreas = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .handler(async () => {
    const admin = getSupabaseAdmin();
    try {
      const { data, error } = await admin
        .from("delivery_areas")
        .select("*")
        .order("name", { ascending: true });
      if (error) {
        return { error: null, areas: [] };
      }
      return { error: null, areas: data ?? [] };
    } catch {
      return { error: null, areas: [] };
    }
  });

export const adminDeleteDeliveryArea = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { error } = await admin.from("delivery_areas").delete().eq("id", data.id);
    if (error) {
      // Fall back to disabling the area if foreign key or other restriction prevents hard deletion
      const { error: softError } = await admin
        .from("delivery_areas")
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq("id", data.id);
      if (softError) return { error: softError.message };
    }
    return { error: null };
  });

export interface PlaceOrderInput {
  items: Array<{ productId: string; quantity: number }>;
  name: string;
  phone: string;
  email?: string;
  address: string;
  notes?: string;
  deliveryAreaId?: string | null;
}

// ---------------------------------------------------------------------------
// Admin — products
// ---------------------------------------------------------------------------

const productInputSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  description: z.string().max(2000).optional(),
  price: z.number().min(0),
  image_url: z.string().max(1000).optional(),
  in_stock: z.boolean().optional(),
  category: z.string().trim().max(100).optional(),
  // NULL = unlimited/unknown quantity; otherwise the literal stock count.
  stock_quantity: z.number().int().min(0).nullable().optional(),
  // NULL = no discount; otherwise the sale price in Rs.
  discount_price: z.number().min(0).nullable().optional(),
  // Per-product offer (admin-controlled). discount_price is the effective sale
  // price while the offer is active and within its optional date window.
  offer_is_active: z.boolean().optional(),
  offer_title: z.string().trim().max(100).nullable().optional(),
  offer_percent: z.number().min(0).max(100).nullable().optional(),
  offer_start_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  offer_end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  // Phase 2 — optional packing/size and condition labels.
  pack_size: z.string().trim().max(100).nullable().optional(),
  product_condition: z.string().trim().max(100).nullable().optional(),
  // Phase 8 — optional estimated delivery time ("3–5 days"). NULL = not shown.
  delivery_estimate: z.string().trim().max(60).nullable().optional(),
});

const productImagesSchema = z
  .array(z.string().trim().max(1000))
  .max(12, "A product can have at most 12 images.")
  .optional();

export const adminCreateProduct = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(productInputSchema.extend({ images: productImagesSchema }))
  .handler(async ({ data }) => {
    const { images, ...fields } = data;
    const primary = images?.[0] ?? fields.image_url;
    const { data: created, error } = await getSupabaseAdmin()
      .from("products")
      .insert({ ...fields, image_url: primary || null })
      .select("id")
      .single();
    if (error || !created)
      return { error: error?.message ?? "Could not create product.", id: null };

    if ((images ?? []).length > 0) {
      const { error: imagesError } = await getSupabaseAdmin()
        .from("product_images")
        .insert(images!.map((url, position) => ({ product_id: created.id, position, url })));
      if (imagesError) return { error: imagesError.message, id: created.id };
    }
    return { error: null, id: created.id };
  });

export const adminUpdateProduct = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      data: productInputSchema.partial().extend({ images: productImagesSchema }),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { images, ...fields } = data.data;
    const upsert: Record<string, unknown> = { ...fields };
    if (images !== undefined) {
      upsert.image_url = images[0] ?? null;
    }
    const { error } = await admin.from("products").update(upsert).eq("id", data.id);
    if (error) return { error: error.message };

    if (images !== undefined) {
      const { error: clearError } = await admin
        .from("product_images")
        .delete()
        .eq("product_id", data.id);
      if (clearError) return { error: clearError.message };
      if (images.length > 0) {
        const { error: imagesError } = await admin
          .from("product_images")
          .insert(images.map((url, position) => ({ product_id: data.id, position, url })));
        if (imagesError) return { error: imagesError.message };
      }
    }
    return { error: null };
  });

export const adminDeleteProduct = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("products").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — videos (YouTube library)
// ---------------------------------------------------------------------------

const videoInputSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(200),
  description: z.string().max(2000).optional(),
  thumbnail_url: z.string().max(1000).optional(),
  video_url: z.string().max(1000).optional(),
  duration: z.string().max(20).optional(),
  is_published: z.boolean().optional(),
});

export const adminCreateVideo = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(videoInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("videos").insert(data);
    return { error: error?.message ?? null };
  });

export const adminUpdateVideo = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, data: videoInputSchema.partial() }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("videos").update(data.data).eq("id", data.id);
    return { error: error?.message ?? null };
  });

export const adminDeleteVideo = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("videos").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — conditions (treated diseases)
// ---------------------------------------------------------------------------

const conditionInputSchema = z.object({
  category: z.enum(["homeopathic", "physiotherapy"]),
  title: z.string().trim().min(1, "Title is required").max(200),
  description: z.string().max(4000).optional(),
  sort_order: z.number().int().optional(),
  is_active: z.boolean().optional(),
});

export const adminCreateCondition = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(conditionInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("conditions").insert(data);
    return { error: error?.message ?? null };
  });

export const adminUpdateCondition = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, data: conditionInputSchema.partial() }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("conditions")
      .update(data.data)
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

export const adminDeleteCondition = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("conditions").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — reviews
// ---------------------------------------------------------------------------

const reviewInputSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  rating: z.number().int().min(1).max(5),
  text: z.string().max(4000).optional(),
  is_active: z.boolean().optional(),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
});

export const adminCreateReview = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(reviewInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("reviews").insert(data);
    return { error: error?.message ?? null };
  });

export const adminUpdateReview = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, data: reviewInputSchema.partial() }))
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();

    const { data: existing } = await admin
      .from("reviews")
      .select("status, patient_id")
      .eq("id", data.id)
      .maybeSingle();
    if (!existing) return { error: "Review not found." };

    const reviewData = { ...data.data };
    // Approving a review also makes it publicly visible.
    if (reviewData.status === "approved") {
      reviewData.is_active = true;
    }
    if (reviewData.status === "rejected") {
      reviewData.is_active = false;
    }

    const { error } = await admin.from("reviews").update(reviewData).eq("id", data.id);
    if (error) return { error: error?.message ?? null };

    // Notify the author only when the approval state actually changed
    // (editing the text/rating without touching the status must not
    // re-send the "approved"/"not approved" message).
    const statusChanged = reviewData.status != null && reviewData.status !== existing.status;
    if (statusChanged && existing.patient_id) {
      const approved = reviewData.status === "approved";
      await createPatientNotification(admin, {
        userId: existing.patient_id,
        type: "review",
        title: approved ? "Review approved" : "Review not approved",
        body: approved
          ? "Great news — your review is now live on the website. Thank you!"
          : "Your submitted review was not approved and is not shown publicly.",
        link: "/patient",
      });
    }
    return { error: null };
  });

export const adminDeleteReview = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("reviews").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — video consultations (LiveKit sessions)
// ---------------------------------------------------------------------------

interface VideoSessionRecord {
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

/**
 * Create the LiveKit session for an approved appointment: allocates the
 * patient-facing short code `vc_no` (retry on collision), creates the room
 * reference in `video_sessions`, and sends the "video room ready" notification
 * with the secure join link best-effort.
 */
export const adminCreateVideoSession = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      appointmentId: uuidSchema,
      durationMinutes: z.number().int().min(5).max(120),
    }),
  )
  .handler(async ({ data }) => {
    // Reuses the existing session when the appointment already has one, so
    // the same VC code, LiveKit room name and patient join link are used
    // everywhere (never two sessions for one appointment).
    const result = await createVideoSessionForAppointment(
      getSupabaseAdmin(),
      data.appointmentId,
      data.durationMinutes,
      getSiteUrl(),
    );
    return {
      error: result.error,
      session: result.session as VideoSessionRecord | null,
      created: result.created,
      livekitConfigured: result.livekitConfigured,
      joinKey: result.joinKey ?? null,
      notifications: result.notifications,
    };
  });

// ---------------------------------------------------------------------------
// Public — join a video consultation by its short VC code
//
// Security: the join lookup goes through the patient-facing VC-XXXXXX code
// only — internal appointment/session UUIDs are never exposed. A doctor/admin
// caller additionally receives the internal session id (needed to mark the
// call completed/active) after their role is verified server-side.
// ---------------------------------------------------------------------------

/**
 * Resolve a short video code (`vc_no`) into join details. Serves BOTH sides on
 * one public route: patients are authorized by matching the appointment's own
 * contact details, staff (admin/doctor session) can open any session — hence
 * the `anyAuthMiddleware`. Returns `not_authorized` rather than leaking
 * whether a code exists for someone else.
 */
export const getVideoJoinByVcNo = createServerFn({ method: "POST" })
  .middleware([anyAuthMiddleware])
  .validator(
    z.object({
      vcNo: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^VC-[A-Z0-9]{6,12}$/, "Invalid video consultation code"),
      /** HMAC from the patient's secure link (`?k=`). */
      joinKey: z.string().trim().max(200).optional(),
    }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const result = await getVideoJoinByVcNoServer(admin, data.vcNo, {
      publicToken: context?.publicToken ?? null,
      staffToken: context?.staffToken ?? null,
      joinKey: data.joinKey ?? null,
    });

    let sessionId: string | null = null;
    if (result.session && (await isAdminOrDoctor(admin, context?.staffToken))) {
      const { data: s } = await admin
        .from("video_sessions")
        .select("id")
        .eq("vc_no", data.vcNo)
        .maybeSingle();
      sessionId = s?.id ?? null;
    }

    return { ...result, sessionId };
  });

// ---------------------------------------------------------------------------
// Public — mint the LiveKit join token for a video consultation room
//
// The very last step of joining: after the join lookup succeeds, the client
// requests a short-lived server-signed LiveKit JWT. The LIVEKIT_API_SECRET
// never leaves the server. Doctors/admins (verified by their JWT) get the
// roomAdmin grant; patients get a plain participant scoped to this room only.
// ---------------------------------------------------------------------------

/**
 * Mint a short-lived LiveKit access token for an authorized join (same
 * authorization path as `getVideoJoinByVcNo`). The `LIVEKIT_API_SECRET` never
 * leaves `src/lib/server/livekit.ts`; the browser only ever receives the
 * signed JWT.
 */
export const getVideoJoinToken = createServerFn({ method: "POST" })
  .middleware([anyAuthMiddleware])
  .validator(
    z.object({
      vcNo: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^VC-[A-Z0-9]{6,12}$/, "Invalid video consultation code"),
      joinKey: z.string().trim().max(200).optional(),
    }),
  )
  .handler(async ({ data, context }) => {
    const result = await mintVideoJoinToken(getSupabaseAdmin(), data.vcNo, {
      staffToken: context?.staffToken ?? null,
      publicToken: context?.publicToken ?? null,
      joinKey: data.joinKey ?? null,
    });
    return result;
  });

// ---------------------------------------------------------------------------
// Public — report a join/leave event for the app-tracked usage estimate
//
// Best-effort recording for the admin "LiveKit Usage" panel. Failure is
// swallowed server-side, so a lost event can never break a consultation.
// ---------------------------------------------------------------------------

export const reportVideoSessionEvent = createServerFn({ method: "POST" })
  .middleware([anyAuthMiddleware])
  .validator(
    z.object({
      vcNo: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^VC-[A-Z0-9]{6,12}$/, "Invalid video consultation code"),
      role: z.enum(["patient", "doctor"]),
      event: z.enum(["joined", "left"]),
    }),
  )
  .handler(async ({ data }) => {
    await recordVideoSessionEvent(getSupabaseAdmin(), data.vcNo, data.role, data.event);
    return { error: null };
  });

// ---------------------------------------------------------------------------
// Admin — LiveKit usage snapshot for the admin dashboard panel
// ---------------------------------------------------------------------------

export const adminGetLiveKitUsage = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    return getLiveKitUsageSnapshot(getSupabaseAdmin());
  });

// ---------------------------------------------------------------------------
// Admin — re-send the "video ready" notification (same room/link) or inspect
// the current notification configuration
// ---------------------------------------------------------------------------

export const adminResendVideoNotification = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ appointmentId: uuidSchema }))
  .handler(async ({ data }) => {
    const result = await resendVideoNotification(
      getSupabaseAdmin(),
      data.appointmentId,
      getSiteUrl(),
    );
    return { error: result.error, notifications: result.notifications };
  });

export const adminGetVideoNotificationConfig = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    return {
      ...getNotificationConfig(getServerNotificationEnv()),
      siteUrl: getSiteUrl() ?? null,
    };
  });

export const adminUpdateVideoSessionStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      sessionId: uuidSchema,
      status: z.enum(["scheduled", "active", "completed"]),
    }),
  )
  .handler(async ({ data }) => {
    const updates: { status: string; started_at?: string; ended_at?: string } = {
      status: data.status,
    };
    if (data.status === "active") updates.started_at = new Date().toISOString();
    if (data.status === "completed") updates.ended_at = new Date().toISOString();

    const { error } = await getSupabaseAdmin()
      .from("video_sessions")
      .update(updates)
      .eq("id", data.sessionId);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Public — prepaid Video Consultation payment submission
//
// The patient books the video slot first, then submits their payment proof
// (method + transaction/reference ID + payer name). Logic lives in
// `server/video-payments.ts` so it is exercised end-to-end by the e2e tests
// without the framework wrapper.
// ---------------------------------------------------------------------------

export const submitVideoPayment = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator(submitPaymentSchema)
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    // Resolve the caller's session (if any) so the server can verify ownership
    // instead of trusting the appointment id alone.
    let actorUserId: string | null = null;
    if (context?.accessToken) {
      const { data: userData } = await admin.auth.getUser(context.accessToken);
      if (userData?.user) actorUserId = userData.user.id;
    }

    return submitVideoPaymentForAppointment(admin, { ...data, actorUserId });
  });

// ---------------------------------------------------------------------------
// Public — patient payment verification (Receipt ID / Patient ID lookup)
// Ownership is proven with the identifier + phone/email, mirroring the
// appointment-status lookup. Only safe fields are returned.
// ---------------------------------------------------------------------------

export const verifyVideoPayment = createServerFn({ method: "POST" })
  .validator(verifyPaymentSchema)
  .handler(async ({ data }) => {
    const result = await verifyVideoPaymentForAppointment(getSupabaseAdmin(), data);
    return result.error
      ? { error: result.error, result: null }
      : { error: null, result: result.result };
  });

// ---------------------------------------------------------------------------
// Public — patient payment receipt screenshot upload (JPG/JPEG/PNG)
// Uploads to a private storage bucket via the service-role client and marks
// the appointment's payment as submitted for verification.
// ---------------------------------------------------------------------------

/**
 * Patient uploads proof of payment for a video consultation: stores the
 * receipt (payment-receipts storage bucket) and moves payment_status to
 * `payment_submitted`. Purely a payment transition — the appointment status is
 * untouched until an admin approves it.
 */
export const submitPaymentReceipt = createServerFn({ method: "POST" })
  .validator(submitReceiptSchema)
  .handler(async ({ data }) => {
    const error = await submitVideoPaymentReceipt(getSupabaseAdmin(), data);
    return error;
  });

// ---------------------------------------------------------------------------
// Admin — verify / reject a video consultation payment
// ---------------------------------------------------------------------------

/**
 * Admin sets a video consultation's payment_status (verified/failed/refunded/
 * waived) via `setVideoPaymentStatus`. Records the payment decision ONLY — it
 * never changes appointments.status; approval stays a separate admin action
 * (`adminUpdateAppointmentStatus`), which itself requires verified/waived
 * payment for video consultations. Sends the matching payment WhatsApp template.
 */
export const adminSetVideoPaymentStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      appointmentId: uuidSchema,
      status: z.enum(["payment_verified", "payment_failed", "refunded", "waived"]),
    }),
  )
  .handler(async ({ data }) => {
    const result = await setVideoPaymentStatus(getSupabaseAdmin(), data);
    return { error: result.error };
  });

// ---------------------------------------------------------------------------
// Public — submit payment proof for a signed-in patient's own order
// ---------------------------------------------------------------------------

/**
 * Signed-in patient submits payment proof for their own order (identifier =
 * order id). Moves payment_status to `payment_submitted`; business rules and
 * receipt handling live in src/lib/server/order-payments.ts. The order status
 * is untouched — payment verification never approves an order.
 */
export const submitOrderPayment = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(
    z.object({
      orderId: uuidSchema,
      methodId: uuidSchema,
      reference: z
        .string()
        .trim()
        .min(3, "Enter the transaction / reference ID from your payment")
        .max(200),
      payerName: z.string().trim().min(2, "Enter the name the payment was made from").max(100),
      payerPhone: z.string().trim().min(7, "Enter a valid phone number").max(30).optional(),
      payerEmail: z
        .string()
        .trim()
        .email("Please enter a valid email")
        .max(200)
        .toLowerCase()
        .optional(),
    }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const { data: order } = await admin
      .from("orders")
      .select("id, patient_id")
      .eq("id", data.orderId)
      .maybeSingle();
    if (!order) return { error: "Order not found." };
    if (order.patient_id !== context.patientId) return { error: "Forbidden" };

    const result = await submitOrderPaymentForOrder(admin, data);
    return { error: result.error };
  });

// ---------------------------------------------------------------------------
// Public — guest order payment (Order ID + contact lookup, no login needed)
// ---------------------------------------------------------------------------

/**
 * Guest checkout payment submission: the order is addressed by the guest
 * identifier captured at checkout (no auth session), so authorization is the
 * unguessable identifier + contact match documented in order-payments.ts.
 */
export const submitGuestOrderPayment = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator(
    z
      .object({
        id: z.string().trim().min(1, "Enter your Order ID").max(200),
        phone: z.string().trim().min(7).max(30).optional(),
        email: z
          .string()
          .trim()
          .email("Please enter a valid email")
          .max(200)
          .toLowerCase()
          .optional(),
        methodId: z.string().uuid("Invalid payment method"),
        reference: z
          .string()
          .trim()
          .min(3, "Enter the transaction / reference ID from your payment")
          .max(200),
        payerName: z.string().trim().min(2, "Enter the name the payment was made from").max(100),
      })
      .refine((v) => v.phone || v.email, {
        message: "Enter your phone number or email used at checkout.",
      }),
  )
  .handler(async ({ data }) => {
    const result = await submitOrderPaymentByIdentifier(getSupabaseAdmin(), data);
    return { error: result.error };
  });

// ---------------------------------------------------------------------------
// Public — guest order payment receipt upload (JPG/JPEG/PNG)
// ---------------------------------------------------------------------------

export const submitGuestOrderReceipt = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator(
    z
      .object({
        id: z.string().trim().min(1, "Enter your Order ID").max(200),
        phone: z.string().trim().min(7).max(30).optional(),
        email: z
          .string()
          .trim()
          .email("Please enter a valid email")
          .max(200)
          .toLowerCase()
          .optional(),
        methodId: z.string().uuid("Invalid payment method").optional(),
        fileName: z.string().trim().min(1).max(200),
        mimeType: z.enum(["image/jpeg", "image/jpg", "image/png"]),
        fileBase64: z.string().min(1, "Please choose a receipt image"),
        fileSize: z
          .number()
          .int()
          .positive()
          .max(5 * 1024 * 1024),
      })
      .refine((v) => v.phone || v.email, {
        message: "Enter your phone number or email used at checkout.",
      }),
  )
  .handler(async ({ data }) => {
    const result = await submitOrderReceipt(getSupabaseAdmin(), data);
    return { error: result.error };
  });

// ---------------------------------------------------------------------------
// Public — order payment status lookup (Order ID + contact, no login needed)
// ---------------------------------------------------------------------------

/**
 * Admin verifies a GUEST order payment (order addressed by its public
 * identifier + contact match, not by session). Delegates the transition rules
 * to verifyOrderPaymentByIdentifier; verified records the payment only —
 * approval is still adminUpdateOrderStatus.
 */
export const verifyGuestOrderPayment = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator(
    z
      .object({
        id: z.string().trim().min(1, "Enter your Order ID").max(200),
        phone: z.string().trim().min(7).max(30).optional(),
        email: z
          .string()
          .trim()
          .email("Please enter a valid email")
          .max(200)
          .toLowerCase()
          .optional(),
      })
      .refine((v) => v.phone || v.email, {
        message: "Enter your phone number or email.",
      }),
  )
  .handler(async ({ data }) => {
    const result = await verifyOrderPaymentByIdentifier(getSupabaseAdmin(), data);
    return result.error
      ? { error: result.error, result: null }
      : { error: null, result: result.result };
  });

// ---------------------------------------------------------------------------
// Admin — verify / reject / refund / waive an order payment
// ---------------------------------------------------------------------------

/**
 * Admin verifies/fails/refunds/waives an order payment via
 * `setOrderPaymentStatus`. `payment_verified` records the payment only (order
 * stays pending until the separate Approve action); `waived` deliberately keeps
 * the legacy auto-confirm for pending orders. Sends the matching order payment
 * WhatsApp template and the in-app notification.
 */
export const adminSetOrderPaymentStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      orderId: uuidSchema,
      status: z.enum(["payment_verified", "payment_failed", "refunded", "waived"]),
    }),
  )
  .handler(async ({ data }) => {
    const result = await setOrderPayment(getSupabaseAdmin(), data);
    return { error: result.error };
  });

// ---------------------------------------------------------------------------
// Admin — video consultation payment status (with offer title)
// ---------------------------------------------------------------------------

export const adminGetVideoPaymentStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ appointmentId: uuidSchema }))
  .handler(async ({ data }) => {
    const { data: row } = await getSupabaseAdmin()
      .from("appointments")
      .select(
        "id, status, payment_status, payment_method, payment_reference, payment_payer_name, payment_submitted_at, payment_verified_at, payment_amount, payment_receipt_url, offer_id, video_offers:offer_id (title)",
      )
      .eq("id", data.appointmentId)
      .maybeSingle();

    if (!row) return { status: null };

    const offer = row.video_offers as unknown as { title: string | null } | null;
    return {
      status: {
        appointmentStatus: row.status,
        paymentStatus: row.payment_status,
        paymentMethod: row.payment_method,
        paymentReference: row.payment_reference,
        paymentPayerName: row.payment_payer_name,
        paymentSubmittedAt: row.payment_submitted_at,
        paymentVerifiedAt: row.payment_verified_at,
        paymentAmount: row.payment_amount,
        paymentReceiptUrl: row.payment_receipt_url,
        offerTitle: offer?.title ?? null,
      },
    };
  });

// ---------------------------------------------------------------------------
// Admin — video consultation pricing
// ---------------------------------------------------------------------------

export const adminSetVideoPricing = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ price: z.number().min(0).max(100000) }))
  .handler(async ({ data }) => {
    const { data: services } = await getSupabaseAdmin()
      .from("services")
      .select("id")
      .ilike("name", "%video consultation%");

    const videoService = services?.[0];
    if (!videoService) return { error: "Video consultation service not found." };

    const { error } = await getSupabaseAdmin()
      .from("services")
      .update({ price: Math.round(data.price) })
      .eq("id", videoService.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — video consultation offers (discounts / waivers)
// ---------------------------------------------------------------------------

const videoOfferBaseSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(200),
  description: z.string().trim().max(2000).optional(),
  offer_type: z.enum(["waive", "percent", "fixed"]),
  discount_percent: z.number().int().min(1).max(100).nullable().optional(),
  discount_amount: z.number().min(0).nullable().optional(),
  start_date: dateSchema,
  end_date: dateSchema.nullable().optional(),
  is_active: z.boolean().optional(),
  eligibility: z.enum(["all", "new_patients"]).optional(),
  terms: z.string().trim().max(2000).nullable().optional(),
});

const videoOfferInputSchema = videoOfferBaseSchema.superRefine((val, ctx) => {
  if (val.offer_type === "percent" && !val.discount_percent) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["discount_percent"],
      message: "A discount percentage is required for percentage offers.",
    });
  }
  if (val.offer_type === "fixed" && !val.discount_amount) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["discount_amount"],
      message: "A discount amount is required for fixed offers.",
    });
  }
});

export const adminGetVideoOffers = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const { data } = await getSupabaseAdmin()
      .from("video_offers")
      .select("*")
      .order("created_at", { ascending: false });
    return { offers: data ?? [] };
  });

export const adminCreateVideoOffer = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(videoOfferInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("video_offers").insert(data);
    return { error: error?.message ?? null };
  });

export const adminUpdateVideoOffer = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, data: videoOfferBaseSchema.partial() }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("video_offers")
      .update(data.data)
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

export const adminDeleteVideoOffer = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("video_offers").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — reschedule an appointment (same slot validation as booking)
// ---------------------------------------------------------------------------

/**
 * Admin-side reschedule: validates the new slot (overlap + availability),
 * applies it immediately (no patient confirmation step), and notifies with the
 * `appointment_rescheduled` template. Patient-initiated rescheduling goes
 * through patientRescheduleAppointment → patientApplyRescheduleAppointment,
 * which waits for admin approval.
 */
export const adminRescheduleAppointment = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      date: dateSchema,
      time: timeSchema.nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();

    const { data: row } = await admin
      .from("appointments")
      .select(
        "id, patient_id, date, time, status, duration_minutes, patient_name, patient_phone, patient_email, appointment_no, reschedule_status, service_id, services:service_id (name, duration_minutes)",
      )
      .eq("id", data.id)
      .maybeSingle();

    if (!row) return { error: "Appointment not found." };

    // Moving the appointment to the exact same date/time is a no-op.
    const sameDay = row.date === data.date;
    const sameTime = ((row.time as string | null)?.slice(0, 5) ?? null) === (data.time ?? null);
    if (sameDay && sameTime) {
      return { error: null, notifications: [] };
    }

    const services = row.services as unknown as {
      name: string | null;
      duration_minutes: number | null;
    } | null;
    const serviceName = services?.name ?? "";
    const isHomeVisit = serviceName.toLowerCase().includes("home visit");
    const isVideo = serviceName.toLowerCase().includes("video consultation");
    const duration = isVideo ? 15 : (services?.duration_minutes ?? row.duration_minutes ?? 30);

    const slotError = await validateAppointmentSlot(admin, {
      date: data.date,
      time: data.time ?? null,
      durationMinutes: duration,
      isHomeVisit,
      excludeId: data.id,
    });
    if (slotError) return { error: slotError };

    // Guest appointments (no account to confirm from) are moved immediately,
    // exactly like before; the visitor is told on the phone/SMS/email. Signed-in
    // patients get a PENDING request they Accept/OK from their dashboard.
    if (!row.patient_id) {
      const { error: moveError } = await admin
        .from("appointments")
        .update({
          date: data.date,
          time: data.time ?? null,
          last_rescheduled_at: new Date().toISOString(),
        })
        .eq("id", data.id);
      if (moveError) {
        const isSlotCollision = moveError.code === "23505" || moveError.code === "23P01";
        return {
          error: isSlotCollision
            ? "That slot was just taken. Please pick another time."
            : moveError.message,
        };
      }
      const siteUrl = getSiteUrl();
      await sendRescheduleNotifications({
        appointmentId: (row.appointment_no as string | null) ?? (row.id as string),
        patientName: row.patient_name ?? "Patient",
        serviceName: services?.name ?? null,
        date: data.date,
        time: (data.time ?? null)?.slice(0, 5) ?? "Flexible",
        statusUrl: siteUrl ? `${siteUrl}/appointment-status` : undefined,
        phone: row.patient_phone ?? undefined,
        email: row.patient_email ?? undefined,
        previousDate: row.date as string,
        previousTime: (row.time as string | null)?.slice(0, 5) ?? undefined,
      });
      return { error: null, notifications: [] };
    }

    // Store a PENDING request instead of moving the appointment right away:
    // the patient must Accept/OK the new slot from their dashboard before the
    // date/time actually changes. A newer request replaces the old one.
    const { error } = await admin
      .from("appointments")
      .update({
        reschedule_status: "pending",
        reschedule_requested_by: "staff",
        reschedule_date: data.date,
        reschedule_time: data.time ?? null,
        reschedule_requested_at: new Date().toISOString(),
      })
      .eq("id", data.id);
    if (error) return { error: error.message };

    // Signed-in patients get an in-app notification to confirm the slot.
    if (row.patient_id) {
      await createPatientNotification(admin, {
        userId: row.patient_id as string,
        type: "appointment_rescheduled",
        title: "Reschedule request — please confirm",
        body: `Your appointment ${(row.appointment_no as string | null) ?? data.id} is proposed to move to ${data.date}${data.time ? ` at ${data.time.slice(0, 5)}` : ""}. Please accept or decline it from your dashboard.`,
        link: buildAdminFocusLink("/patient", "appointment", data.id),
      });
    }

    return { error: null, notifications: [] };
  });

// ---------------------------------------------------------------------------
// Admin — payment methods (prepaid Video Consultation)
// ---------------------------------------------------------------------------

const paymentMethodInputSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().trim().max(2000).optional(),
  account_holder_name: z.string().trim().max(200).nullable().optional(),
  bank_name: z.string().trim().max(200).nullable().optional(),
  account_number: z.string().trim().max(200).nullable().optional(),
  iban: z.string().trim().max(200).nullable().optional(),
  mobile_number: z.string().trim().max(50).nullable().optional(),
  is_active: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(1000).optional(),
});

export const adminGetPaymentMethods = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const { data } = await getSupabaseAdmin()
      .from("payment_methods")
      .select("*")
      .order("sort_order");
    return { methods: data ?? [] };
  });

export const adminCreatePaymentMethod = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(paymentMethodInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("payment_methods").insert(data);
    return { error: error?.message ?? null };
  });

export const adminUpdatePaymentMethod = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, data: paymentMethodInputSchema.partial() }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("payment_methods")
      .update(data.data)
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

export const adminDeletePaymentMethod = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("payment_methods").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — AI chatbot usage analytics
// ---------------------------------------------------------------------------

export const adminGetChatUsage = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      range: z.enum(["today", "7d", "30d", "all"]).default("30d"),
    }),
  )
  .handler(async ({ data }): Promise<ChatUsageStats> => {
    return getChatUsageStats(data.range as ChatUsageRange);
  });

// ---------------------------------------------------------------------------
// Patient — my appointments (dashboard)
// ---------------------------------------------------------------------------

interface PatientVideoRow {
  vc_no: string | null;
  status: string | null;
  created_at: string | null;
}

export interface PatientAppointment {
  id: string;
  appointmentNo: string | null;
  status: "pending" | "confirmed" | "rejected" | "cancelled" | "completed" | "arrived" | "no_show";
  date: string;
  time: string | null;
  notes: string | null;
  createdAt: string;
  serviceName: string | null;
  /** Service duration at booking time (NULL = flexible, e.g. Home Visit). */
  durationMinutes: number | null;
  isVideo: boolean;
  paymentStatus: string | null;
  paymentMethod: string | null;
  paymentReference: string | null;
  paymentPayerName: string | null;
  paymentSubmittedAt: string | null;
  paymentVerifiedAt: string | null;
  paymentAmount: number | null;
  offerTitle: string | null;
  vcNo: string | null;
  videoSessionStatus: "scheduled" | "active" | "completed" | null;
  /** Signed `?k=` for the patient's own join link (null when unconfigured). */
  joinKey: string | null;
  canCancel: boolean;
  canReschedule: boolean;
  /** Pending reschedule request state (two-sided confirmation flow). */
  rescheduleStatus: "none" | "pending";
  rescheduleRequestedBy: "patient" | "staff" | null;
  rescheduleDate: string | null;
  rescheduleTime: string | null;
  rescheduleRequestedAt: string | null;
  /** When the last accepted reschedule actually moved the appointment. */
  lastRescheduledAt: string | null;
}

function mapPatientAppointment(row: {
  id: string;
  appointment_no: string | null;
  status: string;
  date: string;
  time: string | null;
  notes: string | null;
  created_at: string;
  payment_status: string | null;
  payment_amount: number | null;
  payment_method: string | null;
  payment_reference: string | null;
  payment_payer_name: string | null;
  payment_submitted_at: string | null;
  payment_verified_at: string | null;
  duration_minutes?: number | null;
  reschedule_status?: string | null;
  reschedule_requested_by?: string | null;
  reschedule_date?: string | null;
  reschedule_time?: string | null;
  reschedule_requested_at?: string | null;
  last_rescheduled_at?: string | null;
  services?: unknown;
  video_offers?: unknown;
  video_sessions?: unknown;
}): PatientAppointment {
  const serviceRow = row.services as unknown as { name: string | null } | null;
  const serviceName = serviceRow?.name ?? null;
  const isVideo = serviceName?.toLowerCase().includes("video consultation") ?? false;
  const sessions = (row.video_sessions as PatientVideoRow[] | null | undefined) ?? [];
  const offerRow = row.video_offers as unknown as { title: string | null } | null;
  const latest = [...sessions].sort((a, b) =>
    (b.created_at ?? "").localeCompare(a.created_at ?? ""),
  )[0];
  const mutable = row.status === "pending" || row.status === "confirmed";
  return {
    id: row.id,
    appointmentNo: row.appointment_no ?? null,
    status: row.status as PatientAppointment["status"],
    date: row.date,
    time: (row.time as string | null)?.slice(0, 5) ?? null,
    notes: row.notes,
    createdAt: row.created_at,
    serviceName,
    durationMinutes: row.duration_minutes ?? null,
    isVideo,
    paymentStatus: row.payment_status,
    paymentMethod: row.payment_method ?? null,
    paymentReference: row.payment_reference ?? null,
    paymentPayerName: row.payment_payer_name ?? null,
    paymentSubmittedAt: row.payment_submitted_at ?? null,
    paymentVerifiedAt: row.payment_verified_at ?? null,
    paymentAmount: row.payment_amount,
    offerTitle: offerRow?.title ?? null,
    vcNo: latest?.vc_no ?? null,
    videoSessionStatus: (latest?.status as "scheduled" | "active" | "completed" | null) ?? null,
    joinKey: null,
    canCancel: mutable && row.date >= todayInClinic(),
    canReschedule: mutable && row.date >= todayInClinic(),
    rescheduleStatus:
      (row.reschedule_status as PatientAppointment["rescheduleStatus"] | null) ?? "none",
    rescheduleRequestedBy:
      (row.reschedule_requested_by as PatientAppointment["rescheduleRequestedBy"] | null) ?? null,
    rescheduleDate: row.reschedule_date ?? null,
    rescheduleTime: (row.reschedule_time as string | null)?.slice(0, 5) ?? null,
    rescheduleRequestedAt: row.reschedule_requested_at ?? null,
    lastRescheduledAt: row.last_rescheduled_at ?? null,
  };
}

export const patientGetMyAppointments = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("appointments")
      .select(
        `
        id, appointment_no, status, date, time, notes, created_at, duration_minutes,
        payment_status, payment_amount, payment_method, payment_reference,
        payment_payer_name, payment_submitted_at, payment_verified_at,
        reschedule_status, reschedule_requested_by, reschedule_date, reschedule_time,
        reschedule_requested_at, last_rescheduled_at,
        services:service_id (name),
        video_offers:offer_id (title),
        video_sessions:video_sessions (vc_no, status, created_at)
      `,
      )
      .eq("patient_id", context.patientId)
      .order("date", { ascending: false })
      .order("time", { ascending: false });

    if (error) return { error: error.message, appointments: [] };
    const rows = await Promise.all(
      (data ?? []).map(async (raw) => {
        const mapped = mapPatientAppointment(raw);
        if (mapped.vcNo) {
          mapped.joinKey = await safeComputeVideoJoinKey(mapped.vcNo, mapped.id);
        }
        return mapped;
      }),
    );
    const today = todayInClinic();
    const upcoming = rows.filter((r) => r.date >= today);
    const past = rows.filter((r) => r.date < today);
    return { error: null, appointments: [...upcoming, ...past] };
  });

// ---------------------------------------------------------------------------
// Patient — link a previously booked (guest) appointment to my account
// ---------------------------------------------------------------------------

/**
 * Link a guest-booked appointment to the signed-in patient's account — only
 * when the caller's contact details MATCH the booking and it is still
 * unclaimed (no takeover of someone else's appointment).
 */
export const patientClaimAppointment = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(
    z
      .object({
        appointmentId: z.string().trim().min(1).max(64),
        phone: z.string().trim().min(7).max(30).optional(),
        email: z.string().trim().email().max(200).toLowerCase().optional(),
      })
      .refine((v) => v.phone || v.email, { message: "Enter your phone number or email." }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const id = data.appointmentId.trim();

    let query = admin.from("appointments").select("id, patient_id");
    if (uuidSchema.safeParse(id).success) {
      query = query.or(`id.eq.${id},appointment_no.eq.${id}`);
    } else {
      query = query.eq("appointment_no", id);
    }
    if (data.email) query = query.eq("patient_email", data.email);
    if (data.phone) query = query.eq("patient_phone", data.phone);

    const { data: row, error } = await query.maybeSingle();
    if (error || !row) {
      return { error: "No matching appointment found. Check the ID and contact details." };
    }
    if (row.patient_id && row.patient_id !== context.patientId) {
      return { error: "That appointment is already linked to another account." };
    }

    const { error: updateError } = await admin
      .from("appointments")
      .update({ patient_id: context.patientId })
      .eq("id", row.id);
    if (updateError) return { error: updateError.message };

    await createPatientNotification(admin, {
      userId: context.patientId,
      type: "appointment_status",
      title: "Appointment linked",
      body: `Appointment ${id} is now linked to your account.`,
      link: buildAdminFocusLink("/patient", "appointment", row.id as string),
    });
    return { error: null };
  });

// ---------------------------------------------------------------------------
// Patient — cancel my appointment
// ---------------------------------------------------------------------------

/**
 * Patient cancels their OWN appointment (ownership verified server-side,
 * terminal states rejected), releases any used video-offer slot, and sends the
 * `appointment_cancelled` notification best-effort — same template the admin
 * cancel uses, because it is one patient-facing event.
 */
export const patientCancelAppointment = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    const { data: row } = await admin
      .from("appointments")
      .select("id, patient_id, status, date, appointment_no")
      .eq("id", data.id)
      .maybeSingle();

    if (!row) return { error: "Appointment not found." };
    if (row.patient_id !== context.patientId) return { error: "Forbidden" };
    if (row.status !== "pending" && row.status !== "confirmed") {
      return { error: "Only pending or confirmed appointments can be cancelled." };
    }
    if (row.date < todayInClinic()) {
      return { error: "Past appointments cannot be cancelled online. Please contact the clinic." };
    }

    const { error } = await admin
      .from("appointments")
      .update({ status: "cancelled" })
      .eq("id", data.id);
    if (error) return { error: error.message };

    await releaseOfferUsage(admin, data.id);

    await createPatientNotification(admin, {
      userId: context.patientId,
      type: "appointment_cancelled",
      title: "Appointment cancelled",
      body: `Your appointment ${(row.appointment_no as string | null) ?? data.id} has been cancelled.`,
      link: buildAdminFocusLink("/patient", "appointment", data.id),
    });

    // Best-effort admin notification (the patient initiated this cancellation).
    const cancellingName = await resolvePatientName(admin, { patientId: context.patientId });
    await createAdminNotification(admin, {
      type: "appointment_cancelled",
      title: "Appointment cancelled by patient",
      body: `Appointment ${(row.appointment_no as string | null) ?? data.id} was cancelled by ${
        cancellingName ?? "the patient"
      }.`,
      link: buildAdminFocusLink("/admin/appointments", "appointment", data.id),
      dedupKey: buildAdminNotificationDedupKey("appointment_cancelled", data.id),
    });

    return { error: null };
  });

// ---------------------------------------------------------------------------
// Patient — reschedule my appointment (same rules as admin reschedule)
// ---------------------------------------------------------------------------

/**
 * Patient requests a reschedule (sets reschedule_status=pending with the
 * requested slot); an admin later applies it via
 * adminApplyRescheduleAppointment. No slot is moved until then, so the old
 * booking keeps holding its time.
 */
export const patientRescheduleAppointment = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema, date: dateSchema, time: timeSchema.nullable().optional() }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    const { data: row } = await admin
      .from("appointments")
      .select(
        "id, patient_id, status, date, time, duration_minutes, appointment_no, reschedule_status, services:service_id (name, duration_minutes)",
      )
      .eq("id", data.id)
      .maybeSingle();

    if (!row) return { error: "Appointment not found." };
    if (row.patient_id !== context.patientId) return { error: "Forbidden" };
    if (row.status !== "pending" && row.status !== "confirmed") {
      return { error: "Only pending or confirmed appointments can be rescheduled." };
    }
    if (row.date < todayInClinic()) {
      return {
        error: "Past appointments cannot be rescheduled online. Please contact the clinic.",
      };
    }

    const services = row.services as unknown as {
      name: string | null;
      duration_minutes: number | null;
    } | null;
    const serviceName = services?.name ?? "";
    const isHomeVisit = serviceName.toLowerCase().includes("home visit");
    const isVideo = serviceName.toLowerCase().includes("video consultation");
    const duration = isVideo ? 15 : (services?.duration_minutes ?? row.duration_minutes ?? 30);

    const slotError = await validateAppointmentSlot(admin, {
      date: data.date,
      time: data.time ?? null,
      durationMinutes: duration,
      isHomeVisit,
      excludeId: data.id,
    });
    if (slotError) return { error: slotError };

    // Store a PENDING request: the admin must approve the proposed new slot
    // from the dashboard before the date/time actually changes.
    const { error } = await admin
      .from("appointments")
      .update({
        reschedule_status: "pending",
        reschedule_requested_by: "patient",
        reschedule_date: data.date,
        reschedule_time: data.time ?? null,
        reschedule_requested_at: new Date().toISOString(),
      })
      .eq("id", data.id);
    if (error) {
      const isSlotCollision = error.code === "23505" || error.code === "23P01";
      return {
        error: isSlotCollision
          ? "That slot was just taken. Please pick another time."
          : error.message,
      };
    }

    const reschedulingName = await resolvePatientName(admin, { patientId: context.patientId });
    await createAdminNotification(admin, {
      type: "appointment_rescheduled",
      title: "Patient requested reschedule",
      body: `${reschedulingName ?? "A patient"} would like to move appointment ${(row.appointment_no as string | null) ?? data.id} to ${data.date}${data.time ? ` at ${data.time.slice(0, 5)}` : ""}.`,
      link: buildAdminFocusLink("/admin/appointments", "appointment", data.id),
      dedupKey: buildAdminNotificationDedupKey(
        "reschedule_requested",
        `${data.id}:${data.date}${data.time ?? ""}`,
      ),
    });

    return { error: null };
  });

// ---------------------------------------------------------------------------
// Admin — apply / decline a pending reschedule request
// (the request came from the patient; admin decides: admin's call)
// ---------------------------------------------------------------------------

export const adminApplyRescheduleAppointment = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, action: z.enum(["approve", "reject"]) }))
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();

    const { data: row } = await admin
      .from("appointments")
      .select(
        "id, patient_id, date, time, reschedule_status, reschedule_date, reschedule_time, duration_minutes, patient_name, patient_phone, patient_email, appointment_no, service_id, services:service_id (name, duration_minutes)",
      )
      .eq("id", data.id)
      .maybeSingle();

    if (!row) return { error: "Appointment not found." };
    if (row.reschedule_status !== "pending") return { error: "No pending reschedule request." };

    const targetDate = row.reschedule_date as string | null;
    const targetTime = (row.reschedule_time as string | null)?.slice(0, 5) ?? null;
    if (!targetDate) return { error: "Missing reschedule date." };

    const services = row.services as unknown as {
      name: string | null;
      duration_minutes: number | null;
    } | null;
    const serviceName = services?.name ?? "";

    const clearPendingFields = {
      reschedule_status: "none",
      reschedule_requested_by: null,
      reschedule_date: null,
      reschedule_time: null,
      reschedule_requested_at: null,
    } as const;

    if (data.action === "reject") {
      const { error } = await admin
        .from("appointments")
        .update(clearPendingFields)
        .eq("id", data.id);
      if (error) return { error: error.message };
      if (row.patient_id) {
        await createPatientNotification(admin, {
          userId: row.patient_id as string,
          type: "appointment_rescheduled",
          title: "Reschedule request declined",
          body: `Your reschedule request was not approved. Your appointment remains on ${row.date}${
            (row.time as string | null) ? ` at ${(row.time as string).slice(0, 5)}` : ""
          }.`,
          link: buildAdminFocusLink("/patient", "appointment", row.id as string),
        });
      }
      return { error: null };
    }

    // approve → actually move the appointment, re-validating in case the slot
    // was booked by somebody else while the request was pending.
    const isHomeVisit = serviceName.toLowerCase().includes("home visit");
    const isVideo = serviceName.toLowerCase().includes("video consultation");
    const duration = isVideo ? 15 : (services?.duration_minutes ?? row.duration_minutes ?? 30);

    const slotError = await validateAppointmentSlot(admin, {
      date: targetDate,
      time: targetTime,
      durationMinutes: duration,
      isHomeVisit,
      excludeId: data.id,
    });
    if (slotError) {
      return {
        error: `That time is no longer available — ${slotError}. Please pick another slot.`,
      };
    }

    const { error } = await admin
      .from("appointments")
      .update({
        ...clearPendingFields,
        date: targetDate,
        time: targetTime,
        last_rescheduled_at: new Date().toISOString(),
      })
      .eq("id", data.id);
    if (error) {
      const isSlotCollision = error.code === "23505" || error.code === "23P01";
      return {
        error: isSlotCollision
          ? "That slot was just taken. Please pick another time."
          : error.message,
      };
    }

    if (row.patient_id) {
      await createPatientNotification(admin, {
        userId: row.patient_id as string,
        type: "appointment_rescheduled",
        title: "Appointment rescheduled",
        body: `Your reschedule request was approved — your appointment is now on ${targetDate}${
          targetTime ? ` at ${targetTime}` : ""
        }.`,
        link: buildAdminFocusLink("/patient", "appointment", row.id as string),
      });
    }

    // Full notification of the new slot (email / SMS / WhatsApp).
    const siteUrl = getSiteUrl();
    await sendRescheduleNotifications({
      appointmentId: (row.appointment_no as string | null) ?? (row.id as string),
      patientName: row.patient_name ?? "Patient",
      serviceName: serviceName || null,
      date: targetDate,
      time: targetTime ?? "Flexible",
      statusUrl: siteUrl ? `${siteUrl}/appointment-status` : undefined,
      phone: row.patient_phone ?? undefined,
      email: row.patient_email ?? undefined,
      previousDate: row.date as string,
      previousTime: (row.time as string | null)?.slice(0, 5) ?? undefined,
    });

    return { error: null };
  });

// ---------------------------------------------------------------------------
// Patient — accept / decline the clinic's reschedule request
// ---------------------------------------------------------------------------

export const patientApplyRescheduleAppointment = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema, action: z.enum(["accept", "decline"]) }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    const { data: row } = await admin
      .from("appointments")
      .select(
        "id, patient_id, date, time, reschedule_status, reschedule_date, reschedule_time, duration_minutes, patient_name, patient_phone, patient_email, appointment_no, service_id, services:service_id (name, duration_minutes)",
      )
      .eq("id", data.id)
      .maybeSingle();

    if (!row) return { error: "Appointment not found." };
    if (row.patient_id !== context.patientId) return { error: "Forbidden" };
    if (row.reschedule_status !== "pending") return { error: "No pending reschedule request." };

    const targetDate = row.reschedule_date as string | null;
    const targetTime = (row.reschedule_time as string | null)?.slice(0, 5) ?? null;
    if (!targetDate) return { error: "Missing reschedule date." };

    const services = row.services as unknown as {
      name: string | null;
      duration_minutes: number | null;
    } | null;
    const serviceName = services?.name ?? "";

    const clearPendingFields = {
      reschedule_status: "none",
      reschedule_requested_by: null,
      reschedule_date: null,
      reschedule_time: null,
      reschedule_requested_at: null,
    } as const;

    if (data.action === "decline") {
      const { error } = await admin
        .from("appointments")
        .update(clearPendingFields)
        .eq("id", data.id);
      if (error) return { error: error.message };
      await createAdminNotification(admin, {
        type: "appointment_rescheduled",
        title: "Patient declined reschedule",
        body: `The patient declined the proposed move to ${targetDate}${
          targetTime ? ` at ${targetTime}` : ""
        }. The appointment stays on ${row.date}${
          (row.time as string | null) ? ` at ${(row.time as string).slice(0, 5)}` : ""
        }.`,
        link: buildAdminFocusLink("/admin/appointments", "appointment", row.id as string),
        dedupKey: buildAdminNotificationDedupKey("reschedule_declined", row.id as string),
      });
      return { error: null };
    }

    // accept → actually move the appointment, re-validating in case the slot
    // was booked by somebody else while the request was pending.
    const isHomeVisit = serviceName.toLowerCase().includes("home visit");
    const isVideo = serviceName.toLowerCase().includes("video consultation");
    const duration = isVideo ? 15 : (services?.duration_minutes ?? row.duration_minutes ?? 30);

    const slotError = await validateAppointmentSlot(admin, {
      date: targetDate,
      time: targetTime,
      durationMinutes: duration,
      isHomeVisit,
      excludeId: data.id,
    });
    if (slotError) {
      return {
        error: `That time is no longer available — ${slotError}. Please pick another slot.`,
      };
    }

    const { error } = await admin
      .from("appointments")
      .update({
        ...clearPendingFields,
        date: targetDate,
        time: targetTime,
        last_rescheduled_at: new Date().toISOString(),
      })
      .eq("id", data.id);
    if (error) {
      const isSlotCollision = error.code === "23505" || error.code === "23P01";
      return {
        error: isSlotCollision
          ? "That slot was just taken. Please pick another time."
          : error.message,
      };
    }

    await createPatientNotification(admin, {
      userId: context.patientId,
      type: "appointment_rescheduled",
      title: "Appointment rescheduled",
      body: `Your appointment is confirmed on ${targetDate}${
        targetTime ? ` at ${targetTime}` : ""
      }.`,
      link: buildAdminFocusLink("/patient", "appointment", row.id as string),
    });

    await createAdminNotification(admin, {
      type: "appointment_rescheduled",
      title: "Patient confirmed the reschedule",
      body: `The patient accepted the new slot — the appointment is now on ${targetDate}${
        targetTime ? ` at ${targetTime}` : ""
      }.`,
      link: buildAdminFocusLink("/admin/appointments", "appointment", row.id as string),
      dedupKey: buildAdminNotificationDedupKey("reschedule_accepted", row.id as string),
    });

    const siteUrl = getSiteUrl();
    await sendRescheduleNotifications({
      appointmentId: (row.appointment_no as string | null) ?? (row.id as string),
      patientName: row.patient_name ?? "Patient",
      serviceName: serviceName || null,
      date: targetDate,
      time: targetTime ?? "Flexible",
      statusUrl: siteUrl ? `${siteUrl}/appointment-status` : undefined,
      phone: row.patient_phone ?? undefined,
      email: row.patient_email ?? undefined,
      previousDate: row.date as string,
      previousTime: (row.time as string | null)?.slice(0, 5) ?? undefined,
    });

    return { error: null };
  });

// ---------------------------------------------------------------------------
// Patient — in-app notification center
// ---------------------------------------------------------------------------

export const patientGetMyNotifications = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("patient_notifications")
      .select("*")
      .eq("user_id", context.patientId)
      .order("created_at", { ascending: false })
      .limit(100);
    return { error: error?.message ?? null, notifications: data ?? [] };
  });

export const patientMarkNotificationRead = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data, context }) => {
    const { error } = await getSupabaseAdmin()
      .from("patient_notifications")
      .update({ read_at: new Date().toISOString() })
      .eq("id", data.id)
      .eq("user_id", context.patientId);
    return { error: error?.message ?? null };
  });

export const patientMarkAllNotificationsRead = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const { error } = await getSupabaseAdmin()
      .from("patient_notifications")
      .update({ read_at: new Date().toISOString() })
      .eq("user_id", context.patientId)
      .is("read_at", null);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — in-app notification center
// ---------------------------------------------------------------------------

export const adminGetMyNotifications = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("admin_notifications")
      .select("*")
      .or(`recipient_id.eq.${context.adminUserId},recipient_id.is.null`)
      .order("created_at", { ascending: false })
      .limit(100);
    return { error: error?.message ?? null, notifications: data ?? [] };
  });

export const adminMarkNotificationRead = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data, context }) => {
    const { error } = await getSupabaseAdmin()
      .from("admin_notifications")
      .update({ read_at: new Date().toISOString() })
      .eq("id", data.id)
      .or(`recipient_id.eq.${context.adminUserId},recipient_id.is.null`);
    return { error: error?.message ?? null };
  });

export const adminMarkAllNotificationsRead = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const { error } = await getSupabaseAdmin()
      .from("admin_notifications")
      .update({ read_at: new Date().toISOString() })
      .is("read_at", null)
      .or(`recipient_id.eq.${context.adminUserId},recipient_id.is.null`);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Patient — my profile
// ---------------------------------------------------------------------------

export const patientUpdateProfile = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(
    z.object({
      full_name: z.string().trim().min(1).max(100).optional(),
      phone: z.string().trim().max(30).optional(),
      date_of_birth: dateSchema.nullable().optional(),
      gender: z.string().trim().max(20).nullable().optional(),
      address: z.string().trim().max(500).nullable().optional(),
    }),
  )
  .handler(async ({ data, context }) => {
    const { error } = await getSupabaseAdmin()
      .from("profiles")
      .update(data)
      .eq("id", context.patientId);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Patient — my medical documents
// ---------------------------------------------------------------------------

export const patientGetMyDocuments = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("documents")
      .select("*")
      .eq("patient_id", context.patientId)
      .order("created_at", { ascending: false });
    return { error: error?.message ?? null, documents: data ?? [] };
  });

export const patientDeleteDocument = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const { data: doc } = await admin
      .from("documents")
      .select("id, patient_id")
      .eq("id", data.id)
      .maybeSingle();
    if (!doc) return { error: "Document not found." };
    if (doc.patient_id !== context.patientId) return { error: "Forbidden" };
    const { error } = await admin.from("documents").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

/**
 * Send a document to the doctor for review. Guarded so an already-sent
 * document cannot be sent a second time (prevents accidental duplicate sends).
 */
export const patientShareDocument = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const { data: doc } = await admin
      .from("documents")
      .select("id, patient_id, shared_with_doctor, status")
      .eq("id", data.id)
      .maybeSingle();
    if (!doc) return { error: "Document not found." };
    if (doc.patient_id !== context.patientId) return { error: "Forbidden" };
    if (doc.shared_with_doctor === true) {
      return { error: "This document has already been sent to the doctor." };
    }
    const { error } = await admin
      .from("documents")
      .update({
        shared_with_doctor: true,
        shared_at: new Date().toISOString(),
        status: "sent_to_doctor",
      })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

/**
 * Tests / lab investigations the doctor recommended for this patient. These
 * are created from the admin Reports section and appear on the patient's
 * dashboard automatically.
 */
export const patientGetMyTestRecommendations = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("test_recommendations")
      .select("id, test_name, notes, status, created_at")
      .eq("patient_id", context.patientId)
      .order("created_at", { ascending: false });
    return { error: error?.message ?? null, recommendations: data ?? [] };
  });

/**
 * Patient confirms they got the recommended test done. Only the patient who
 * owns the recommendation can update it (ownership verified server-side).
 */
export const patientMarkTestRecommendationCompleted = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const { data: rec } = await admin
      .from("test_recommendations")
      .select("id, patient_id, status")
      .eq("id", data.id)
      .maybeSingle();
    if (!rec) return { error: "Recommendation not found." };
    if (rec.patient_id !== context.patientId) return { error: "Forbidden" };
    if (rec.status === "completed") return { error: null };
    const { error } = await admin
      .from("test_recommendations")
      .update({ status: "completed" })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Public — reviews (moderated submission)
// ---------------------------------------------------------------------------

export const submitReview = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator(
    z.object({
      name: z.string().trim().min(1, "Enter your name").max(100),
      rating: z.number().int().min(1).max(5),
      text: z.string().trim().min(1, "Please write your review").max(4000),
    }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    // A signed-in patient's review is linked to their account.
    let patientId: string | null = null;
    if (context?.accessToken) {
      const { data: userData } = await admin.auth.getUser(context.accessToken);
      if (userData?.user) patientId = userData.user.id;
    }

    // Moderation: submissions start pending + hidden until an admin approves.
    const { error } = await admin.from("reviews").insert({
      name: data.name,
      rating: data.rating,
      text: data.text,
      patient_id: patientId,
      status: "pending",
      is_active: false,
    });
    if (error) return { error: error.message };

    if (patientId) {
      await createPatientNotification(admin, {
        userId: patientId,
        type: "review",
        title: "Review submitted",
        body: "Thanks! Your review is pending approval and will appear once approved.",
        link: "/patient",
      });
    }
    return { error: null };
  });

// ---------------------------------------------------------------------------
// Store settings — delivery charge configuration (public read, admin write)
// ---------------------------------------------------------------------------

/**
 * Read the single store configuration row. Falls back to "delivery charges off"
 * when the row (or the whole table, e.g. before the Phase 8 migration is
 * applied) is missing, so order placement never breaks.
 */
async function loadStoreSettings(
  admin: ReturnType<typeof getSupabaseAdmin>,
): Promise<StoreSettings> {
  const { data } = await admin
    .from("store_settings")
    .select("delivery_charge, free_delivery_threshold, delivery_is_active, delivery_note")
    .eq("id", 1)
    .maybeSingle();
  return data ? normalizeStoreSettings(data) : DEFAULT_STORE_SETTINGS;
}

/** Public read — the storefront shows the delivery charge before ordering. */
export const getPublicStoreSettings = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const settings = await loadStoreSettings(getSupabaseAdmin());
    return { error: null, settings };
  });

/** Admin — update the store delivery charge configuration. */
export const adminUpdateStoreSettings = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      delivery_charge: z.number().min(0).max(100000),
      free_delivery_threshold: z.number().min(0).max(10000000).nullable(),
      delivery_is_active: z.boolean(),
      delivery_note: z.string().trim().max(300).nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("store_settings")
      .upsert(
        {
          id: 1,
          delivery_charge: data.delivery_charge,
          free_delivery_threshold: data.free_delivery_threshold,
          delivery_is_active: data.delivery_is_active,
          delivery_note: data.delivery_note?.trim() || null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" },
      );
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Public — place a product order
// ---------------------------------------------------------------------------

const orderItemSchema = z.object({
  productId: uuidSchema,
  quantity: z.number().int().min(1).max(50),
});

/**
 * Place a product order (guest or signed-in): validates items/prices against
 * the live product rows (never trusts client prices), resolves delivery charge
 * from store settings + delivery area, allocates the human-readable `order_no`
 * (ID_RETRY_ATTEMPTS on collision), inserts orders + order_items in one go,
 * then sends the `order_placed` WhatsApp + email notification best-effort and
 * returns the delivery results with the order number.
 */
export const placeOrder = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator(
    z.object({
      items: z.array(orderItemSchema).min(1, "Your cart is empty").max(50),
      name: z.string().trim().min(1, "Enter your name").max(100),
      phone: z.string().trim().min(7, "Enter a valid phone number").max(30),
      email: z.string().trim().email().max(200).toLowerCase().optional(),
      address: z.string().trim().min(1, "Enter your delivery address").max(1000),
      notes: z.string().trim().max(1000).optional(),
      deliveryAreaId: z.string().uuid().nullable().optional(),
    }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    let patientId: string | null = null;
    if (context?.accessToken) {
      const { data: userData } = await admin.auth.getUser(context.accessToken);
      if (userData?.user) patientId = userData.user.id;
    }

    // Validate products, snapshot prices, compute the total server-side.
    const ids = data.items.map((i) => i.productId);
    const { data: products, error: productsError } = await admin
      .from("products")
      .select(
        "id, name, price, discount_price, offer_is_active, offer_title, offer_percent, offer_start_date, offer_end_date, in_stock, stock_quantity",
      )
      .in("id", ids);
    if (productsError) {
      return {
        error: productsError.message,
        orderId: null,
        orderNo: null,
        total: null,
        subtotal: null,
        deliveryCharge: null,
        deliveryAreaName: null,
      };
    }
    const byId = new Map((products ?? []).map((p) => [p.id, p]));
    const today = todayInClinic();
    // Product subtotal only — the delivery charge is kept separate below and
    // NEVER merged into a product price.
    let subtotal = 0;
    const itemRows: Array<{
      product_id: string;
      product_name: string;
      price: number;
      quantity: number;
    }> = [];
    for (const item of data.items) {
      const product = byId.get(item.productId);
      if (!product) {
        return {
          error: "One of the products is no longer available.",
          orderId: null,
          orderNo: null,
          total: null,
          subtotal: null,
          deliveryCharge: null,
          deliveryAreaName: null,
        };
      }
      if (product.in_stock !== true) {
        return {
          error: `"${product.name}" is out of stock.`,
          orderId: null,
          orderNo: null,
          total: null,
          subtotal: null,
          deliveryCharge: null,
          deliveryAreaName: null,
        };
      }
      if (typeof product.stock_quantity === "number" && product.stock_quantity < item.quantity) {
        return {
          error: `Only ${product.stock_quantity} of "${product.name}" is in stock.`,
          orderId: null,
          orderNo: null,
          total: null,
          subtotal: null,
          deliveryCharge: null,
          deliveryAreaName: null,
        };
      }
      // Effective price = discounted sale price while the offer is active,
      // otherwise the list price (authoritative server-side pricing).
      const price = productEffectivePrice(product, today);
      subtotal += price * item.quantity;
      itemRows.push({
        product_id: item.productId,
        product_name: product.name as string,
        price,
        quantity: item.quantity,
      });
    }

    // Delivery charge resolution: check delivery area if chosen, then global store settings
    let deliveryArea: { id: string; name: string } | null = null;
    let areasList: Array<{
      id: string;
      name?: string;
      delivery_charge: number;
      free_delivery_threshold: number | null;
      is_active: boolean;
    }> = [];

    if (data.deliveryAreaId) {
      try {
        const { data: areaRow } = await admin
          .from("delivery_areas")
          .select("id, name, delivery_charge, free_delivery_threshold, is_active")
          .eq("id", data.deliveryAreaId)
          .maybeSingle();
        if (areaRow && areaRow.is_active !== false) {
          deliveryArea = { id: areaRow.id, name: areaRow.name };
          areasList = [areaRow];
        }
      } catch {
        // Table might not exist yet if migration pending
      }
    }

    const settings = await loadStoreSettings(admin);
    const deliveryCharge = resolveDeliveryCharge(settings, subtotal, {
      areas: areasList,
      selectedAreaId: deliveryArea?.id,
    });
    const total = subtotal + deliveryCharge;

    const orderId = crypto.randomUUID();
    for (let attempt = 0; attempt < ID_RETRY_ATTEMPTS; attempt++) {
      const orderNo = generateOrderNo();
      const orderPayload: Record<string, unknown> = {
        id: orderId,
        order_no: orderNo,
        patient_id: patientId,
        name: data.name,
        phone: data.phone,
        email: data.email ?? null,
        address: data.address,
        subtotal,
        delivery_charge: deliveryCharge,
        total,
        payment_amount: total,
        payment_status: "payment_pending",
        status: "pending_payment",
        notes: data.notes ?? "",
        delivery_area_id: deliveryArea?.id ?? null,
        delivery_area_name: deliveryArea?.name ?? null,
        delivery_charge_override: null,
      };

      // `created_at` is a DB default; read it back so the notification quotes the
      // row's real order date instead of recomputing it from the clock.
      let createdAt: string | null = null;
      const orderInsert = await admin
        .from("orders")
        .insert(orderPayload)
        .select("created_at")
        .single();
      let orderError = orderInsert.error;
      createdAt = orderInsert.data?.created_at ?? null;

      // Fallback 1: If live DB constraint orders_status_check does not allow 'pending_payment' yet
      if (orderError && /orders_status_check/i.test(orderError.message)) {
        orderPayload.status = "pending";
        const retry = await admin.from("orders").insert(orderPayload).select("created_at").single();
        orderError = retry.error;
        createdAt = retry.data?.created_at ?? null;
      }

      // Fallback 2: If live DB has not added delivery_area columns yet
      if (orderError && /delivery_area/i.test(orderError.message)) {
        delete orderPayload.delivery_area_id;
        delete orderPayload.delivery_area_name;
        delete orderPayload.delivery_charge_override;
        const retry = await admin.from("orders").insert(orderPayload).select("created_at").single();
        orderError = retry.error;
        createdAt = retry.data?.created_at ?? null;
      }

      if (!orderError) {
        const { error: itemsError } = await admin
          .from("order_items")
          .insert(itemRows.map((r) => ({ order_id: orderId, ...r })));
        if (itemsError) {
          await admin.from("orders").delete().eq("id", orderId);
          return {
            error: itemsError.message,
            orderId: null,
            orderNo: null,
            total: null,
            subtotal: null,
            deliveryCharge: null,
            deliveryAreaName: null,
          };
        }

        // Decrement literal stock counts atomically (NULL = unlimited). A
        // guarded update prevents negative/overselling when orders race.
        for (const item of itemRows) {
          const product = byId.get(item.product_id);
          if (typeof product?.stock_quantity !== "number") continue;
          const { data: updated, error: stockError } = await admin
            .from("products")
            .update({ stock_quantity: product.stock_quantity - item.quantity })
            .eq("id", item.product_id)
            .gte("stock_quantity", item.quantity)
            .select("id");
          if (stockError || !updated || updated.length === 0) {
            await admin.from("orders").delete().eq("id", orderId);
            return {
              error: `Only ${product.stock_quantity} of "${product.name}" is in stock.`,
              orderId: null,
              orderNo: null,
              total: null,
              subtotal: null,
              deliveryCharge: null,
              deliveryAreaName: null,
            };
          }
        }

        // Seed the immutable timeline
        await admin.from("order_status_history").insert({
          order_id: orderId,
          status: (orderPayload.status as string) || "pending_payment",
          note:
            deliveryCharge > 0
              ? `Order created (products Rs. ${subtotal} + delivery Rs. ${deliveryCharge}) — awaiting payment`
              : "Order created — awaiting payment",
        });

        if (patientId) {
          await createPatientNotification(admin, {
            userId: patientId,
            type: "order",
            title: "Order payment pending",
            body: `Your order ${orderNo} has been created. Complete your payment proof submission so we can confirm and process it.`,
            link: buildAdminFocusLink("/patient/orders", "order", orderId),
          });
        }

        // Best-effort admin notification (authed + guest).
        await createAdminNotification(admin, {
          type: "new_order",
          title: "New order received (payment pending)",
          body: `${data.name || "A customer"} placed order ${orderNo} and payment is pending.`,
          link: buildAdminFocusLink("/admin/orders", "order", orderId),
          dedupKey: buildAdminNotificationDedupKey("new_order", orderId),
        });

        // Best-effort order-created email/WhatsApp to the customer's contact on
        // file (guests included) — same senders as appointment messages.
        // Never throws; failures surface as per-channel results.
        const siteUrl = getSiteUrl();
        if (data.email || data.phone) {
          await sendOrderNotifications(
            {
              orderId: orderNo,
              patientName: data.name,
              itemSummary: itemRows
                .map((r) => `${r.product_name} × ${r.quantity} — Rs. ${r.price}`)
                .join("; "),
              subtotal,
              deliveryCharge,
              total,
              orderUrl: siteUrl ? `${siteUrl}/appointment-status?tab=order` : undefined,
              paymentStatusLabel: "payment pending",
              email: data.email ?? undefined,
              phone: data.phone,
            },
            "created",
            undefined,
            // Fills template slot 3 of `order_placed`. Omitted only if the
            // row could not be read back, which leaves that slot empty exactly
            // as it was before - arity stays 4 either way.
            { metaExtras: { orderDate: orderDateForNotification(createdAt) } },
          );
        }

        return {
          error: null,
          orderNo,
          orderId,
          total,
          subtotal,
          deliveryCharge,
          deliveryAreaName: deliveryArea?.name ?? null,
        };
      }
      const isCodeCollision = orderError.code === "23505" && /order_no/i.test(orderError.message);
      if (!isCodeCollision)
        return {
          error: orderError.message,
          orderNo: null,
          orderId: null,
          total: null,
          subtotal: null,
          deliveryCharge: null,
          deliveryAreaName: null,
        };
    }
    return {
      error: "Could not generate a unique order number. Please try again.",
      orderNo: null,
      orderId: null,
      total: null,
      subtotal: null,
      deliveryCharge: null,
      deliveryAreaName: null,
    };
  });

export const adminPlaceOrder = placeOrder;

export const patientGetMyOrders = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("orders")
      .select(
        "*, order_items:order_items (product_id, product_name, price, quantity), status_history:order_status_history (id, status, note, created_at), requests:order_requests (id, kind, message, status, admin_notes, created_at, resolved_at)",
      )
      .eq("patient_id", context.patientId)
      .order("created_at", { ascending: false });
    return { error: error?.message ?? null, orders: data ?? [] };
  });

/**
 * Order detail for the patient — the order plus its items, status timeline and
 * any requests the patient already raised. Ownership is enforced server-side.
 */
export const patientGetOrderDetail = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const { data: order, error } = await admin
      .from("orders")
      .select(
        "*, order_items:order_items (product_id, product_name, price, quantity), status_history:order_status_history (id, status, note, created_at), requests:order_requests (id, kind, message, status, admin_notes, created_at, resolved_at)",
      )
      .eq("id", data.id)
      .maybeSingle();
    if (error) return { error: error.message, order: null };
    if (!order) return { error: "Order not found.", order: null };
    if (order.patient_id !== context.patientId) return { error: "Forbidden", order: null };
    return { error: null, order };
  });

/**
 * Patient raises a query, cancellation or return request against one of their
 * orders. Cancellation/return is a REQUEST — the order is never deleted and its
 * current status is respected (no cancel after shipping, no return before
 * delivery).
 */
export const patientSubmitOrderRequest = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(
    z.object({
      orderId: uuidSchema,
      kind: z.enum(["query", "cancel", "return", "complaint", "replacement"]),
      message: z
        .string()
        .trim()
        .min(5, "Please describe your request (at least 5 characters)")
        .max(2000),
    }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const { data: order } = await admin
      .from("orders")
      .select("patient_id, status, order_no")
      .eq("id", data.orderId)
      .maybeSingle();
    if (!order) return { error: "Order not found." };
    if (order.patient_id !== context.patientId) return { error: "Forbidden" };

    if (data.kind === "cancel") {
      if (order.status !== "pending" && order.status !== "confirmed") {
        return {
          error:
            "This order can no longer be cancelled online (it is already shipped or delivered). Please contact the clinic.",
        };
      }
    }
    if (data.kind === "return" || data.kind === "replacement") {
      if (order.status !== "delivered") {
        return {
          error:
            data.kind === "return"
              ? "A return can only be requested after the order is delivered."
              : "A replacement can only be requested after the order is delivered.",
        };
      }
    }

    const { data: inserted, error } = await admin
      .from("order_requests")
      .insert({
        order_id: data.orderId,
        patient_id: context.patientId,
        kind: data.kind,
        message: data.message,
        status: "new",
      })
      .select("id")
      .single();
    if (error) return { error: error?.message ?? null };

    // Best-effort admin notification so staff see the request immediately and
    // can jump straight to the order's Patient requests section.
    const patientName = await resolvePatientName(admin, { patientId: context.patientId });
    const subjectLine = `${patientName ?? "A patient"} requested ${
      data.kind === "query"
        ? "information about their order"
        : data.kind === "cancel"
          ? "to cancel their order"
          : data.kind === "return"
            ? "a return"
            : data.kind === "replacement"
              ? "a replacement"
              : "to file a complaint"
    }${order.order_no ? ` (${order.order_no})` : ""}`;
    await createAdminNotification(admin, {
      type: "order_request",
      title: "New patient order request",
      body: subjectLine,
      link: buildAdminFocusLink("/admin/orders", "order", data.orderId),
      dedupKey: buildAdminNotificationDedupKey("order_request", inserted.id as string),
    });

    // Confirmation for the patient so they know the clinic received it.
    const patientKindLabel =
      data.kind === "query"
        ? "Query"
        : data.kind === "cancel"
          ? "Cancellation"
          : data.kind === "return"
            ? "Return"
            : data.kind === "replacement"
              ? "Replacement"
              : "Complaint";
    await createPatientNotification(admin, {
      userId: context.patientId,
      type: "order",
      title: `${patientKindLabel} request submitted`,
      body: "Your request has been received and will be reviewed by the clinic shortly.",
      link: buildAdminFocusLink("/patient/orders", "order", data.orderId),
      dedupKey: buildAdminNotificationDedupKey("order_request", inserted.id as string),
    });

    return { error: null };
  });

// ---------------------------------------------------------------------------
// Patient — Buy Again (reorder a delivered order's items as a new order)
// ---------------------------------------------------------------------------

export const patientReorder = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(z.object({ orderId: uuidSchema }))
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    const { data: order } = await admin
      .from("orders")
      .select(
        "id, patient_id, status, order_no, name, phone, email, address, order_items:order_items (product_id, product_name, price, quantity)",
      )
      .eq("id", data.orderId)
      .maybeSingle();
    if (!order) return { error: "Order not found.", orderNo: null };
    if (order.patient_id !== context.patientId) return { error: "Forbidden", orderNo: null };
    if (order.status !== "delivered") {
      return { error: "You can only reorder items from a delivered order.", orderNo: null };
    }

    // Only include products that still exist and are in stock; re-snapshot
    // current prices (the new order always uses today's pricing).
    const ids = (order.order_items ?? [])
      .map((i: { product_id?: string | null }) => i.product_id)
      .filter(Boolean);
    const { data: products } = await admin
      .from("products")
      .select(
        "id, name, price, discount_price, offer_is_active, offer_title, offer_percent, offer_start_date, offer_end_date, in_stock, stock_quantity",
      )
      .in("id", ids);
    const byId = new Map((products ?? []).map((p) => [p.id, p]));
    const today = todayInClinic();

    // Product subtotal only — delivery is resolved from the current store
    // setting for this new order and stored separately.
    let subtotal = 0;
    const itemRows: Array<{
      product_id: string;
      product_name: string;
      price: number;
      quantity: number;
    }> = [];
    for (const item of order.order_items ?? []) {
      const product = item.product_id ? byId.get(item.product_id) : undefined;
      // Skip products that are disabled or have zero remaining stock.
      if (!product || product.in_stock !== true) continue;
      if (typeof product.stock_quantity === "number" && product.stock_quantity <= 0) continue;
      const quantity = Math.min(
        item.quantity,
        50,
        typeof product.stock_quantity === "number" ? product.stock_quantity : 50,
      );
      const price = productEffectivePrice(product, today);
      subtotal += price * quantity;
      itemRows.push({
        product_id: product.id,
        product_name: product.name as string,
        price,
        quantity,
      });
    }
    if (itemRows.length === 0) {
      return {
        error: "None of the items from that order are available to reorder right now.",
        orderNo: null,
      };
    }

    const deliveryCharge = resolveDeliveryCharge(await loadStoreSettings(admin), subtotal);
    const total = subtotal + deliveryCharge;

    const orderId = crypto.randomUUID();
    for (let attempt = 0; attempt < ID_RETRY_ATTEMPTS; attempt++) {
      const orderNo = generateOrderNo();
      const { error: orderError } = await admin.from("orders").insert({
        id: orderId,
        order_no: orderNo,
        patient_id: context.patientId,
        name: order.name,
        phone: order.phone,
        email: order.email,
        address: order.address,
        subtotal,
        delivery_charge: deliveryCharge,
        total,
        payment_amount: total,
        payment_status: "payment_pending",
        status: "pending",
        notes: `Reordered from ${order.order_no ?? "a previous order"}.`,
      });
      if (!orderError) {
        const { error: itemsError } = await admin
          .from("order_items")
          .insert(itemRows.map((r) => ({ order_id: orderId, ...r })));
        if (itemsError) {
          await admin.from("orders").delete().eq("id", orderId);
          return { error: itemsError.message, orderNo: null };
        }

        // Atomic stock decrement (NULL = unlimited); guarded against oversell.
        for (const item of itemRows) {
          const product = byId.get(item.product_id);
          if (typeof product?.stock_quantity !== "number") continue;
          const { data: updated, error: stockError } = await admin
            .from("products")
            .update({ stock_quantity: product.stock_quantity - item.quantity })
            .eq("id", item.product_id)
            .gte("stock_quantity", item.quantity)
            .select("id");
          if (stockError || !updated || updated.length === 0) {
            await admin.from("orders").delete().eq("id", orderId);
            return {
              error: `Only ${product.stock_quantity} of "${product.name}" is in stock.`,
              orderNo: null,
            };
          }
        }

        await admin.from("order_status_history").insert({
          order_id: orderId,
          status: "pending",
          note: "Order placed (reorder)",
        });

        await createPatientNotification(admin, {
          userId: context.patientId,
          type: "order",
          title: "Order placed",
          body: `Your reorder ${orderNo} has been placed. Complete your payment so we can start processing it.`,
          link: buildAdminFocusLink("/patient/orders", "order", orderId),
        });
        return { error: null, orderNo };
      }
      const isCodeCollision = orderError.code === "23505" && /order_no/i.test(orderError.message);
      if (!isCodeCollision) return { error: orderError.message, orderNo: null };
    }
    return { error: "Could not generate a unique order number. Please try again.", orderNo: null };
  });

// ---------------------------------------------------------------------------
// Patient — submit a product review (lands in the moderation queue)
// ---------------------------------------------------------------------------

export const patientSubmitProductReview = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(
    z.object({
      productId: uuidSchema,
      rating: z.number().int().min(1).max(5),
      comment: z.string().trim().min(1, "Please write your review").max(2000),
    }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();

    const { data: product } = await admin
      .from("products")
      .select("id")
      .eq("id", data.productId)
      .maybeSingle();
    if (!product) return { error: "Product not found." };

    const { data: profile } = await admin
      .from("profiles")
      .select("full_name")
      .eq("id", context.patientId)
      .maybeSingle();

    const { error } = await admin.from("product_reviews").insert({
      product_id: data.productId,
      patient_id: context.patientId,
      name: profile?.full_name ?? "Patient",
      rating: data.rating,
      comment: data.comment,
      status: "pending",
      is_active: false,
    });
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — product review moderation queue
// ---------------------------------------------------------------------------

export const adminGetProductReviews = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("product_reviews")
      .select("*, products:product_id (id, name), profiles:patient_id (full_name, phone)")
      .order("created_at", { ascending: false })
      .limit(500);
    return { error: error?.message ?? null, reviews: data ?? [] };
  });

export const adminUpdateProductReview = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      status: z.enum(["pending", "approved", "rejected"]),
      isActive: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { data: review } = await admin
      .from("product_reviews")
      .select("id, status")
      .eq("id", data.id)
      .maybeSingle();
    if (!review) return { error: "Review not found." };

    const isActive = data.status === "approved" ? true : (data.isActive ?? false);
    const { error } = await admin
      .from("product_reviews")
      .update({ status: data.status, is_active: isActive })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Public — FAQs, doctor profile, support
// ---------------------------------------------------------------------------

export const getPublicFaqs = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const { data } = await getSupabaseAdmin()
      .from("faqs")
      .select("id, category, question, answer")
      .eq("is_active", true)
      .order("category")
      .order("sort_order");
    return { faqs: data ?? [] };
  });

export const getPublicDoctorProfile = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const { data } = await getSupabaseAdmin()
      .from("doctor_profile")
      .select("*")
      .eq("id", 1)
      .maybeSingle();
    return { profile: data ?? null };
  });

/** Shared insert + best-effort admin notification for the support inbox. */
async function createSupportMessageRecord(
  admin: ReturnType<typeof getSupabaseAdmin>,
  input: {
    name: string;
    email?: string | null;
    phone?: string | null;
    subject?: string;
    message: string;
    patientId?: string | null;
  },
): Promise<{ id: string | null; error: string | null }> {
  const { data: inserted, error } = await admin
    .from("support_messages")
    .insert({
      name: input.name,
      email: input.email ?? null,
      phone: input.phone ?? null,
      subject: input.subject ?? "",
      message: input.message,
      status: "new",
      patient_id: input.patientId ?? null,
    })
    .select("id")
    .single();
  if (error) return { id: null, error: error?.message ?? null };

  const isAccount = input.patientId
    ? ((await resolvePatientName(admin, { patientId: input.patientId })) ?? input.name)
    : input.name;

  // Best-effort admin notification. Safe summary — no email/phone/body.
  await createAdminNotification(admin, {
    type: "support_message",
    title: "New support message",
    body: input.subject?.trim()
      ? `New support message from ${isAccount}: ${input.subject.trim()}`
      : `New support message from ${isAccount}.`,
    link: buildAdminFocusLink("/admin/support", "support", inserted.id as string),
    dedupKey: buildAdminNotificationDedupKey("support_message", inserted.id as string),
  });

  return { id: inserted.id as string, error: null };
}

/**
 * Public contact form (no login). Inserts as an open support message and
 * pings the staff via the in-app admin notification (realtime bell); no
 * outbound email/SMS/WhatsApp is sent to the sender at this point.
 */
export const submitSupportMessage = createServerFn({ method: "POST" })
  .validator(
    z.object({
      name: z.string().trim().min(1, "Enter your name").max(100),
      email: z.string().trim().email().max(200).toLowerCase().optional(),
      phone: z.string().trim().max(30).optional(),
      subject: z.string().trim().max(200).optional(),
      message: z
        .string()
        .trim()
        .min(10, "Please describe your question (at least 10 characters)")
        .max(4000),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { error } = await createSupportMessageRecord(admin, data);
    return { error };
  });

// ---------------------------------------------------------------------------
// Patient — support inbox (signed-in patient can track their own questions)
// ---------------------------------------------------------------------------

export const patientListMySupportMessages = createServerFn({ method: "GET" })
  .middleware([patientMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async ({ context }) => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("support_messages")
      .select("*")
      .eq("patient_id", context.patientId)
      .order("created_at", { ascending: false })
      .limit(200);
    return { error: error?.message ?? null, messages: data ?? [] };
  });

export const patientSubmitSupportMessage = createServerFn({ method: "POST" })
  .middleware([patientMiddleware])
  .validator(
    z.object({
      subject: z.string().trim().max(200).optional(),
      message: z
        .string()
        .trim()
        .min(10, "Please describe your question (at least 10 characters)")
        .max(4000),
    }),
  )
  .handler(async ({ data, context }) => {
    const admin = getSupabaseAdmin();
    const profile = await admin
      .from("profiles")
      .select("full_name, phone, email")
      .eq("id", context.patientId)
      .maybeSingle();
    const { id, error } = await createSupportMessageRecord(admin, {
      name: profile.data?.full_name ?? "Patient",
      email: profile.data?.email ?? null,
      phone: profile.data?.phone ?? null,
      subject: data.subject,
      message: data.message,
      patientId: context.patientId,
    });
    if (!error && id) {
      await createPatientNotification(admin, {
        userId: context.patientId,
        type: "support_reply",
        title: "Support message received",
        body: "Your message has been delivered to the clinic. A staff member will respond shortly.",
        link: buildAdminFocusLink("/patient/support", "support", id),
        dedupKey: buildAdminNotificationDedupKey("patient_support", id),
      });
    }
    return { error };
  });

// ---------------------------------------------------------------------------
// Public — global search
// ---------------------------------------------------------------------------

export const searchSiteContent = createServerFn({ method: "POST" })
  .validator(z.object({ q: z.string().trim().max(200) }))
  .handler(async ({ data }) => {
    const groups = await searchSite(getSupabaseAdmin(), data.q);
    return { groups };
  });

// ---------------------------------------------------------------------------
// Admin — FAQs
// ---------------------------------------------------------------------------

const faqInputSchema = z.object({
  category: z.string().trim().max(100).optional(),
  question: z.string().trim().min(1, "Question is required").max(500),
  answer: z.string().trim().min(1, "Answer is required").max(4000),
  sort_order: z.number().int().optional(),
  is_active: z.boolean().optional(),
});

export const adminGetFaqs = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const { data } = await getSupabaseAdmin()
      .from("faqs")
      .select("*")
      .order("category")
      .order("sort_order");
    return { faqs: data ?? [] };
  });

export const adminCreateFaq = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(faqInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("faqs").insert(data);
    return { error: error?.message ?? null };
  });

export const adminUpdateFaq = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema, data: faqInputSchema.partial() }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("faqs").update(data.data).eq("id", data.id);
    return { error: error?.message ?? null };
  });

export const adminDeleteFaq = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin().from("faqs").delete().eq("id", data.id);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — support inbox
// ---------------------------------------------------------------------------

export const adminGetSupportMessages = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const { data } = await getSupabaseAdmin()
      .from("support_messages")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);
    return { messages: data ?? [] };
  });

export const adminUpdateSupportMessage = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      status: z.enum(["new", "in_progress", "resolved", "closed"]).optional(),
      admin_notes: z.string().trim().max(2000).optional(),
    }),
  )
  .handler(async ({ data }) => {
    const updates: { status?: string; admin_notes?: string; resolved_at?: string | null } = {};
    if (data.status) updates.status = data.status;
    if (data.admin_notes !== undefined) updates.admin_notes = data.admin_notes;
    if (data.status === "resolved" || data.status === "closed") {
      updates.resolved_at = new Date().toISOString();
    } else if (data.status) {
      updates.resolved_at = null;
    }
    const { error } = await getSupabaseAdmin()
      .from("support_messages")
      .update(updates)
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

/**
 * Admin replies to a support message: stores the reply and notifies the
 * sender by email/SMS only — WhatsApp is deliberately excluded (no approved
 * template exists for support replies; see sendSupportReplyNotifications).
 */
export const adminReplySupportMessage = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      reply: z.string().trim().min(1, "Write a reply.").max(4000),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { data: row } = await admin
      .from("support_messages")
      .select("id, name, email, phone, subject, status, patient_id")
      .eq("id", data.id)
      .maybeSingle();
    if (!row)
      return { error: "Support message not found.", notifications: [], inAppNotified: false };

    const finalStatus = row.status === "closed" ? "closed" : "resolved";
    const now = new Date().toISOString();
    const { error } = await admin
      .from("support_messages")
      .update({
        admin_reply: data.reply,
        replied_at: now,
        status: finalStatus,
        resolved_at: now,
      })
      .eq("id", data.id);
    if (error) return { error: error.message, notifications: [], inAppNotified: false };

    // Clinic display name always comes from the real doctor profile.
    let clinicName = "the clinic";
    const { data: dp } = await admin
      .from("doctor_profile")
      .select("full_name")
      .eq("id", 1)
      .maybeSingle();
    if (dp?.full_name?.trim()) clinicName = dp.full_name.trim();

    const email = (row.email ?? "").trim().toLowerCase() || null;
    const phone = (row.phone ?? "").trim() || null;

    // In-app patient notification when the sender is a signed-in patient (via
    // patient_id) or when the sender's email (or exact phone) matches a
    // signed-in patient account. Deep-links to the patient's support inbox.
    let inAppNotified = false;
    let matchedUserId: string | null = null;
    if (row.patient_id) {
      matchedUserId = row.patient_id as string;
    } else if (email) {
      const { data: p } = await admin
        .from("profiles")
        .select("id")
        .eq("email", email)
        .maybeSingle();
      if (p) matchedUserId = p.id as string;
    }
    if (!matchedUserId && phone) {
      const { data: p } = await admin
        .from("profiles")
        .select("id")
        .eq("phone", phone)
        .maybeSingle();
      if (p) matchedUserId = p.id as string;
    }
    if (matchedUserId) {
      await createPatientNotification(admin, {
        userId: matchedUserId,
        type: "support_reply",
        title: "Reply from the clinic",
        body: data.reply.slice(0, 1000),
        link: buildAdminFocusLink("/patient/support", "support", data.id),
      });
      inAppNotified = true;
    }

    // Best-effort email/SMS delivery to the contact details the sender gave.
    const notifications: NotificationResult[] = [];
    if (email || phone) {
      notifications.push(
        ...(await sendSupportReplyNotifications({
          name: (row.name ?? "").trim() || "there",
          clinicName,
          reply: data.reply,
          originalSubject: row.subject ?? "",
          email,
          phone,
        })),
      );
    }

    return { error: null, notifications, inAppNotified };
  });

// ---------------------------------------------------------------------------
// Admin — doctor profile
// ---------------------------------------------------------------------------

const doctorProfileInputSchema = z.object({
  full_name: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().max(200).optional(),
  tagline: z.string().trim().max(500).optional(),
  bio: z.string().trim().max(8000).optional(),
  credentials: z.string().trim().max(2000).optional(),
  education: z.string().trim().max(2000).optional(),
  experience_years: z.number().int().min(0).max(100).optional(),
  languages: z.string().trim().max(300).optional(),
  specialties: z.string().trim().max(500).optional(),
  photo_url: z.string().trim().max(1000).nullable().optional(),
  phone: z.string().trim().max(50).nullable().optional(),
  email: z.string().trim().email().max(200).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  social_links: z.record(z.string()).optional(),
  is_active: z.boolean().optional(),
});

export const adminGetDoctorProfile = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const { data } = await getSupabaseAdmin()
      .from("doctor_profile")
      .select("*")
      .eq("id", 1)
      .maybeSingle();
    return { profile: data ?? null };
  });

export const adminUpdateDoctorProfile = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(doctorProfileInputSchema)
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("doctor_profile")
      .update({ ...data, updated_at: new Date().toISOString() })
      .eq("id", 1);
    return { error: error?.message ?? null };
  });

// ---------------------------------------------------------------------------
// Admin — medical documents (all patients)
// ---------------------------------------------------------------------------

export const adminGetDocuments = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const admin = getSupabaseAdmin();

    // The `documents.patient_id` column has NO foreign key to `profiles`, so
    // PostgREST cannot embed a join (`profiles:patient_id (full_name)`) — that
    // query fails with PGRST200 ("Could not find a relationship ...") and the
    // error was silently collapsed into `documents: []`, leaving the admin
    // documents page permanently empty. Fetch the documents first, then resolve
    // patient names with a separate, explicit query.
    const { data, error } = await admin
      .from("documents")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) return { error: error.message, documents: [] };

    const rows = data ?? [];
    const patientIds = Array.from(new Set(rows.map((r) => r.patient_id).filter(Boolean)));
    const patientById = new Map<string, { full_name: string | null; phone: string | null }>();
    if (patientIds.length > 0) {
      const { data: profiles, error: profilesError } = await admin
        .from("profiles")
        .select("id, full_name, phone")
        .in("id", patientIds);
      if (profilesError) return { error: profilesError.message, documents: [] };
      for (const p of profiles ?? [])
        patientById.set(p.id, { full_name: p.full_name, phone: p.phone });
    }

    const documents = rows.map((r) => ({
      ...r,
      profiles: patientById.has(r.patient_id)
        ? (patientById.get(r.patient_id) ?? { full_name: null, phone: null })
        : null,
    }));
    return { error: null, documents };
  });

/** Mark a shared document as received after the doctor opens/downloads it. */
export const adminMarkDocumentReceived = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { data: doc } = await admin
      .from("documents")
      .select("id, shared_with_doctor")
      .eq("id", data.id)
      .maybeSingle();
    if (!doc) return { error: "Document not found." };
    if (doc.shared_with_doctor !== true)
      return { error: "This document was not shared with the doctor." };
    const { error } = await admin
      .from("documents")
      .update({ status: "received" })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

/**
 * Recommend a test / lab investigation for a patient. The recommendation is
 * saved to `test_recommendations` and the patient is notified, so it shows up
 * automatically on their dashboard.
 */
export const adminCreateTestRecommendation = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      patientId: uuidSchema,
      testName: z.string().trim().min(1, "Enter the test name").max(200),
      notes: z.string().trim().max(1000).optional().default(""),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { data: profile } = await admin
      .from("profiles")
      .select("id")
      .eq("id", data.patientId)
      .maybeSingle();
    if (!profile) return { error: "Patient not found." };

    const { error } = await admin.from("test_recommendations").insert({
      patient_id: data.patientId,
      test_name: data.testName,
      notes: data.notes,
      status: "pending",
    });
    if (error) return { error: error.message };

    await createPatientNotification(admin, {
      userId: data.patientId,
      type: "general",
      title: "New test recommendation",
      body: `Dr. Naseem recommended: ${data.testName}`,
      link: "/patient",
    });

    return { error: null };
  });

/**
 * All test recommendations for the Reports section, with the patient's name
 * and phone so the doctor can see who the test is for and whether the patient
 * has confirmed it is done.
 */
export const adminGetTestRecommendations = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("test_recommendations")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) return { error: error.message, recommendations: [] };

    const rows = data ?? [];
    const patientIds = Array.from(new Set(rows.map((r) => r.patient_id).filter(Boolean)));
    const patientById = new Map<string, { full_name: string | null; phone: string | null }>();
    if (patientIds.length > 0) {
      const { data: profiles, error: profilesError } = await admin
        .from("profiles")
        .select("id, full_name, phone")
        .in("id", patientIds);
      if (profilesError) return { error: profilesError.message, recommendations: [] };
      for (const p of profiles ?? [])
        patientById.set(p.id, { full_name: p.full_name, phone: p.phone });
    }

    const recommendations = rows.map((r) => ({
      ...r,
      profiles: patientById.has(r.patient_id)
        ? (patientById.get(r.patient_id) ?? { full_name: null, phone: null })
        : null,
    }));
    return { error: null, recommendations };
  });

// ---------------------------------------------------------------------------
// Admin — orders
// ---------------------------------------------------------------------------

export const adminGetOrders = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("orders")
      .select("*, payment_receipt_url, order_items:order_items (product_name, price, quantity)")
      .order("created_at", { ascending: false })
      .limit(500);
    return { error: error?.message ?? null, orders: data ?? [] };
  });

/**
 * Admin order pipeline transition (confirm/approve, ship, deliver, cancel).
 *
 * Validates the transition, writes the row + order_status_history entry, then
 * selects the WhatsApp template explicitly: approved → `order_confirmed`,
 * cancelled → `order_cancelled` (admin note becomes the cancellation reason),
 * anything else → `order_status_update`. Approving is an explicit clinic act —
 * it is never implied by payment verification (see adminSetOrderPaymentStatus).
 */
export const adminUpdateOrderStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      status: z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled"]),
      note: z.string().trim().max(1000).optional().default(""),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    // Contact/order columns are selected here (as `order-payments.ts` already
    // does) purely so the external notification below can reach the customer.
    const { data: order } = await admin
      .from("orders")
      .select(
        "id, patient_id, status, name, order_no, email, phone, payment_payer_phone, payment_payer_email, total, created_at",
      )
      .eq("id", data.id)
      .maybeSingle();
    if (!order) return { error: "Order not found." };
    if (order.status === data.status) {
      return { error: `Order is already ${data.status}.` };
    }

    const { error } = await admin.from("orders").update({ status: data.status }).eq("id", data.id);
    if (error) return { error: error.message };

    // Immutable timeline entry for the patient's "My Orders" detail view.
    await admin.from("order_status_history").insert({
      order_id: data.id,
      status: data.status,
      note: data.note || null,
    });

    // One label, used by both the in-app row and the outbound template, so the
    // customer reads "Confirmed"/"Shipped" rather than the "updated" fallback.
    const statusLabel = data.status.charAt(0).toUpperCase() + data.status.slice(1);

    // Notify the patient (best-effort; the notification helper never throws).
    if (order.patient_id) {
      await createPatientNotification(admin, {
        userId: order.patient_id,
        type: "order",
        title: `Order ${data.status}`,
        body: `Your order status changed to ${statusLabel}.`,
        link: buildAdminFocusLink("/patient/orders", "order", order.id),
      });
    }

    // Best-effort outbound notification of the status change. This sends
    // WhatsApp via the approved `order_status_update` template whenever a phone
    // is on file, and never SMS (see ORDER_PHONE_CHANNEL). Approving an order
    // uses the dedicated `order_confirmed` slot instead; cancelling/rejecting
    // uses `order_cancelled` (which carries the admin note as the cancellation
    // reason, falling back to a neutral phrase). Guest orders have no
    // `patient_id` above but are still contacted here when they have a number.
    // An order with neither an email nor a phone is skipped entirely rather than
    // attempting a delivery that cannot succeed.
    const contactEmail = order.email ?? order.payment_payer_email ?? null;
    const contactPhone = order.phone ?? order.payment_payer_phone ?? null;
    if (contactEmail || contactPhone) {
      const siteUrl = getSiteUrl();
      await sendOrderNotifications(
        {
          orderId: order.order_no ?? order.id,
          patientName: order.name?.trim() || "Customer",
          orderUrl: siteUrl ? `${siteUrl}/appointment-status?tab=order` : undefined,
          paymentStatusLabel: statusLabel,
          email: contactEmail ?? undefined,
          phone: contactPhone ?? undefined,
          total: order.total != null ? Number(order.total) : undefined,
        },
        "status",
        undefined,
        {
          // Only confirm/cancel carry a dedicated approved template; every other
          // status keeps `order_status_update` (see the sender default).
          metaTemplate:
            data.status === "confirmed"
              ? "order_confirmed"
              : data.status === "cancelled"
                ? "order_cancelled"
                : undefined,
          metaExtras:
            data.status === "confirmed" || data.status === "cancelled"
              ? {
                  orderDate: orderDateForNotification(order.created_at ?? null),
                  ...(data.status === "cancelled"
                    ? { cancellationReason: data.note?.trim() || "Order cancelled" }
                    : {}),
                }
              : undefined,
        },
      );
    }
    return { error: null };
  });

/**
 * Admin — adjust the delivery charge on a single order.
 *
 * The product subtotal is never touched; the grand total is recomputed as
 * subtotal + delivery charge and the order keeps a separate `delivery_charge`
 * value. Only allowed while the order is still unpaid, so a submitted/verified
 * payment amount can never be silently rewritten.
 */
export const adminUpdateOrderDeliveryCharge = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      deliveryCharge: z.number().min(0).max(100000),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { data: order } = await admin
      .from("orders")
      .select("id, patient_id, order_no, total, subtotal, delivery_charge, payment_status, status")
      .eq("id", data.id)
      .maybeSingle();
    if (!order) return { error: "Order not found." };

    const paymentPendingStatuses = ["payment_pending", "payment_submitted", "payment_failed"];
    if (!paymentPendingStatuses.includes((order.payment_status as string) ?? "payment_pending")) {
      return {
        error:
          "The delivery charge can only be updated while payment is pending or awaiting verification.",
      };
    }

    // Legacy orders have no stored subtotal — fall back to (total - delivery).
    const currentDelivery = Number(order.delivery_charge ?? 0) || 0;
    const subtotal =
      order.subtotal != null
        ? Number(order.subtotal)
        : Math.max(0, Number(order.total ?? 0) - currentDelivery);
    const total = subtotal + data.deliveryCharge;

    const updatePayload: Record<string, unknown> = {
      subtotal,
      delivery_charge: data.deliveryCharge,
      delivery_charge_override: data.deliveryCharge,
      total,
      payment_amount: total,
    };

    let { error } = await admin.from("orders").update(updatePayload).eq("id", data.id);

    // Fallback if delivery_charge_override column is not yet present on live DB
    if (error && /delivery_charge_override/i.test(error.message)) {
      delete updatePayload.delivery_charge_override;
      const res = await admin.from("orders").update(updatePayload).eq("id", data.id);
      error = res.error;
    }

    if (error) return { error: error.message };

    // Record timeline audit note
    await admin.from("order_status_history").insert({
      order_id: order.id,
      status: order.status,
      note: `Delivery charge adjusted to Rs. ${data.deliveryCharge.toLocaleString()} (New grand total: Rs. ${total.toLocaleString()})`,
    });

    if (order.patient_id) {
      await createPatientNotification(admin, {
        userId: order.patient_id,
        type: "order",
        title: "Delivery charge updated",
        body: `The delivery charge for order ${order.order_no ?? ""} was adjusted to Rs. ${data.deliveryCharge.toLocaleString()}. Updated grand total: Rs. ${total.toLocaleString()}.`,
        link: buildAdminFocusLink("/patient/orders", "order", order.id),
      });
    }
    return { error: null };
  });

/** Admin/doctor — list patient order requests (queries, cancels, returns). */
export const adminGetOrderRequests = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const admin = getSupabaseAdmin();

    // Same embedded-join problem as `adminGetDocuments`: `order_requests` has
    // no FK to `profiles`, and the orders join referenced a non-existent
    // `total_amount` column. Both errors were silently collapsed into an empty
    // list. Fetch the base rows, then resolve the related order and patient in
    // separate explicit queries.
    const { data, error } = await admin
      .from("order_requests")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) return { error: error.message, requests: [] };
    const rows = data ?? [];

    const patientIds = Array.from(new Set(rows.map((r) => r.patient_id).filter(Boolean)));
    const patientsById = new Map<string, { full_name: string | null; phone: string | null }>();
    if (patientIds.length > 0) {
      const { data: profiles, error: profilesError } = await admin
        .from("profiles")
        .select("id, full_name, phone")
        .in("id", patientIds);
      if (profilesError) return { error: profilesError.message, requests: [] };
      for (const p of profiles ?? [])
        patientsById.set(p.id, { full_name: p.full_name, phone: p.phone });
    }

    const orderIds = Array.from(new Set(rows.map((r) => r.order_id).filter(Boolean)));
    const ordersById = new Map<
      string,
      { order_no: string | null; status: string; total: number; created_at: string }
    >();
    if (orderIds.length > 0) {
      const { data: orders, error: ordersError } = await admin
        .from("orders")
        .select("id, order_no, status, total, created_at")
        .in("id", orderIds);
      if (ordersError) return { error: ordersError.message, requests: [] };
      for (const o of orders ?? [])
        ordersById.set(o.id, {
          order_no: o.order_no,
          status: o.status,
          total: o.total,
          created_at: o.created_at,
        });
    }

    const requests = rows.map((r) => ({
      ...r,
      order: ordersById.get(r.order_id) ?? null,
      patient: patientsById.get(r.patient_id) ?? null,
    }));
    return { error: null, requests };
  });

/** Admin/doctor — respond to a patient order request. */
export const adminUpdateOrderRequest = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      id: uuidSchema,
      status: z.enum(["new", "in_progress", "resolved", "closed"]),
      adminNotes: z.string().trim().max(1000).optional().default(""),
    }),
  )
  .handler(async ({ data }) => {
    const admin = getSupabaseAdmin();
    const { data: req } = await admin
      .from("order_requests")
      .select("id, patient_id, kind, order_id")
      .eq("id", data.id)
      .maybeSingle();
    if (!req) return { error: "Request not found." };

    const { error } = await admin
      .from("order_requests")
      .update({
        status: data.status,
        admin_notes: data.adminNotes || null,
        resolved_at:
          data.status === "resolved" || data.status === "closed" ? new Date().toISOString() : null,
      })
      .eq("id", data.id);
    if (error) return { error: error.message };

    if (req.patient_id) {
      const kindLabel =
        req.kind === "query"
          ? "Query"
          : req.kind === "cancel"
            ? "Cancellation"
            : req.kind === "return"
              ? "Return"
              : req.kind === "replacement"
                ? "Replacement"
                : "Complaint";
      await createPatientNotification(admin, {
        userId: req.patient_id,
        type: "order",
        title: `${kindLabel} request ${data.status}`,
        body: data.adminNotes || `Your ${kindLabel.toLowerCase()} request is now ${data.status}.`,
        link: buildAdminFocusLink("/patient/orders", "order", req.order_id as string),
      });
    }
    return { error: null };
  });

// ---------------------------------------------------------------------------
// Admin — appointment reminders
// ---------------------------------------------------------------------------

export const adminGetReminders = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("reminders")
      .select(
        "*, appointments:appointment_id (appointment_no, patient_name, date, time, services:service_id (name))",
      )
      .order("remind_at", { ascending: false })
      .limit(200);
    return { error: error?.message ?? null, reminders: data ?? [] };
  });

export const adminCreateReminder = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      appointmentId: uuidSchema,
      channel: z.enum(["email", "sms", "whatsapp"]),
      remindOn: dateSchema,
      remindAt: timeSchema,
    }),
  )
  .handler(async ({ data }) => {
    const result = await createAppointmentReminder(getSupabaseAdmin(), {
      appointmentId: data.appointmentId,
      channel: data.channel,
      remindOn: data.remindOn,
      remindAt: data.remindAt,
    });
    return { error: result.error };
  });

export const adminCancelReminder = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(z.object({ id: uuidSchema }))
  .handler(async ({ data }) => {
    const { error } = await getSupabaseAdmin()
      .from("reminders")
      .update({ status: "cancelled" })
      .eq("id", data.id);
    return { error: error?.message ?? null };
  });

/**
 * Manual "send due reminders now" — same code path the every-minute Nitro cron
 * task (tasks/reminders/due.ts → `reminders:due`) runs, exposed to admins so
 * reminders can be flushed on demand without waiting for the schedule.
 */
export const adminSendDueReminders = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    const result = await sendDueReminders(getSupabaseAdmin());
    return result;
  });

// ---------------------------------------------------------------------------
// Admin — analytics dashboard
// ---------------------------------------------------------------------------

export const adminGetAnalytics = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      range: z.enum(["today", "7d", "30d", "90d"]).optional(),
    }),
  )
  .handler(async ({ data }) => {
    return getAnalytics(getSupabaseAdmin(), data.range ?? "30d");
  });

export const adminGetLiveAnalytics = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .validator((d: unknown) => d as undefined)
  .handler(async () => {
    return getLiveAnalytics(getSupabaseAdmin());
  });

// ---------------------------------------------------------------------------
// Real-time voice translation ("interpreter") for active video consultations
//
// The doctor's browser translates the patient's audio into Urdu, and the
// patient's browser translates the doctor's Urdu back into the patient's
// language. Azure speech access tokens are minted server-side so the API key
// never reaches the browser (same architecture as the LiveKit join JWT above).
// Depends on AZURE_SPEECH_KEY + AZURE_SPEECH_REGION — see README.
// ---------------------------------------------------------------------------

/**
 * Mint an Azure Speech access token for the in-call interpreter. The
 * `AZURE_SPEECH_KEY` is read only inside src/lib/server/speech-token.ts
 * (server-only); the browser receives a short-lived token plus region. Returns
 * a clear error (never the key) when Azure is unconfigured.
 */
export const getVoiceTranslationToken = createServerFn({ method: "POST" })
  .middleware([anyAuthMiddleware])
  .validator(
    z.object({
      vcNo: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^VC-[A-Z0-9]{6,12}$/, "Invalid video consultation code"),
    }),
  )
  .handler(async ({ data, context }) => {
    return grantVideoTranslationToken(getSupabaseAdmin(), data.vcNo, context?.staffToken);
  });

/** Doctor/admin only: turn the interpreter on/off for a consultation. */
export const setVideoTranslationState = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      vcNo: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^VC-[A-Z0-9]{6,12}$/, "Invalid video consultation code"),
      enabled: z.boolean(),
      patientLanguage: z.string().min(2).max(32),
    }),
  )
  .handler(async ({ data }) => {
    return setVideoTranslationStateServer(
      getSupabaseAdmin(),
      data.vcNo,
      data.enabled,
      data.patientLanguage,
    );
  });

/** Any participant (including a patient who joined late) can read the active state. */
export const getVideoTranslationState = createServerFn({ method: "POST" })
  .middleware([anyAuthMiddleware])
  .validator(
    z.object({
      vcNo: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^VC-[A-Z0-9]{6,12}$/, "Invalid video consultation code"),
    }),
  )
  .handler(async ({ data }) => getVideoTranslationStateServer(getSupabaseAdmin(), data.vcNo));
