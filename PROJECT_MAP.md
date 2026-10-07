# Project Map — Naseem Health Elevate (Rahat Homeopathic & Physiotherapy Clinic)

The main developer navigation document for this repository. Everything here was read from the
actual code — if this document and the code disagree, the code is right; fix this document.

Related docs: `README.md` (product overview), `USER_GUIDE.md` (end-user guide),
`.env.example` (every required env var, names only).

---

## 1. Project Overview

A full-stack clinic platform for Dr. Naseem Ahmed Khan's clinic: public marketing site,
appointment booking (including guest booking), patient portal, admin dashboard, ecommerce
(product catalog, cart, checkout, prepaid payment verification), doctor–patient consultation
chat, LiveKit video consultations with optional real-time voice translation, Meta WhatsApp /
Twilio SMS / Resend email notifications, cron-driven reminders, and analytics.

Two roles of users:

- **Patients** — sign up/in via Supabase Auth (or book as a guest, no account).
- **Staff** (`admin` / `doctor` roles in `profiles.role`) — sign in at `/admin/login` through a
  **separate** Supabase client (`staffSupabase`); both admin and doctor clear the admin guard.

There is no server framework beyond TanStack Start server functions + Nitro; almost all data
access goes through Supabase (Postgres + RLS + Realtime + Storage), executed either from the
client with the anon key (RLS-enforced) or from server functions with the service-role key
(`src/lib/server/supabase-admin.ts`, RLS-bypassing, server-only).

---

## 2. Technology Stack

| Layer                | Technology                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| Framework            | TanStack Start (React 19, SSR) + TanStack Router (file-based routes in `src/routes/`)                    |
| Data fetching        | TanStack React Query (hooks in `src/hooks/queries/`)                                                     |
| Backend              | TanStack Start server functions (`createServerFn`) in `src/lib/*.functions.ts`                           |
| Database             | Supabase (Postgres, RLS, Realtime, Storage); SQL in `supabase/` applied manually in SQL Editor           |
| Auth                 | Supabase Auth — two clients: patient (`src/lib/supabase.ts`) and staff (`src/lib/auth.ts`)               |
| Styling              | Tailwind CSS v4 (`src/styles.css`), shadcn/ui primitives (`src/components/ui/`), Radix UI, Framer Motion |
| Video                | LiveKit (Cloud) — `livekit-server-sdk` server-side, `livekit-client` client-side                         |
| Speech / translation | Microsoft Azure Cognitive Services Speech SDK (server-mints tokens)                                      |
| AI assistant         | Google Gemini via `src/lib/chat.functions.ts` (server-only key)                                          |
| Notifications        | Resend (email), Twilio (SMS/WhatsApp), Meta WhatsApp Cloud API (WhatsApp)                                |
| Build / server       | Vite 7 + Nitro (preset `cloudflare-module`) → Cloudflare Worker `tanstack-start-app`                     |
| Tests                | `bun test` (unit/integration, `tests/*.test.ts`), Playwright scripts (`tests/*.mjs`, `qa-*.cjs`)         |
| Package mgmt         | Bun (`bun.lock`) + npm lockfile also present; scripts run via npm                                        |

---

## 3. Directory Structure

```
.
├── PROJECT_MAP.md          ← this file
├── README.md, USER_GUIDE.md
├── src/
│   ├── routes/             TanStack Router pages (flat file routing)
│   ├── components/         site/ landing/ consultation/ video/ notifications/ auth/ chat/ admin/ ui/
│   ├── hooks/              behavior hooks; queries/ = React Query data hooks (10 files)
│   ├── lib/                shared client-safe modules + *.functions.ts (server functions)
│   │   └── server/         server-only modules (secrets, providers, DB helpers)
│   ├── assets/             images
│   ├── server.ts           Cloudflare Worker entry
│   ├── start.ts, router.tsx, routeTree.gen.ts (GENERATED — do not edit)
├── routes/                 Nitro-scanned extra HTTP routes (webhooks/meta/whatsapp.{get,post}.ts)
├── tasks/                  Nitro scheduled tasks (reminders/due.ts → task id "reminders:due")
├── supabase/               SQL scripts (manual SQL Editor application), migrations/ 0081–0083
├── tests/                  bun unit/integration tests (*.test.ts) + Playwright scripts (*.mjs)
├── public/                 static assets
├── nitro.config.ts         cron + scanDirs
├── wrangler.jsonc          Worker name/secrets checklist
├── vite.config.ts          build config (Nitro preset, manualChunks)
└── qa-*.cjs, _verify.cjs   ad-hoc Playwright/Supabase QA scripts (root level)
```

Note: `src/components/ui/` is shadcn/ui primitives — do not document or treat as app features.

---

## 4. Where Everything Lives

| Feature                  | Main Location                                                                                                                           | Related Files                                                                                                                                                             | Purpose                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Homepage                 | `src/routes/index.tsx`                                                                                                                  | `components/landing/*`                                                                                                                                                    | Composes hero, stats, services, booking, videos, reviews, contact                   |
| Navigation               | `src/components/site/Nav.tsx`                                                                                                           | `routes/__root.tsx`                                                                                                                                                       | Site header, mobile menu, hosts `AuthModal` + patient bell                          |
| Hero                     | `components/landing/LandingHero.tsx`                                                                                                    | `hooks/useVideoFadeLoop.ts`                                                                                                                                               | Landing hero, parallax, background video                                            |
| Diseases/Conditions      | `routes/conditions.tsx`                                                                                                                 | `components/site/DiseasesSection.tsx`, `hooks/queries/useContent.ts`                                                                                                      | Admin-managed conditions list, category filter                                      |
| Services                 | `components/landing/LandingServicesSection.tsx`, `LandingBookingSection.tsx`                                                            | `hooks/queries/useBookings.ts`, `admin.services.tsx`                                                                                                                      | Service grid; CRUD in `/admin/services`                                             |
| Booking                  | `routes/booking.tsx`                                                                                                                    | `components/site/BookingPanel.tsx`, `lib/bookings.ts`, `lib/slot-logic.ts`, `lib/server/bookings.ts`, `lib/server/slot-validation.ts`                                     | Multi-step booking wizard (service → date/slot → details)                           |
| Appointment management   | `routes/admin.appointments.tsx`                                                                                                         | `lib/actions.functions.ts` (`adminUpdateAppointmentStatus`, `adminRescheduleAppointment`, …), `lib/appointments-search.ts`                                                | Admin list/filters/status changes/reschedule/video session                          |
| Patient portal           | `routes/patient.tsx` (layout) + `routes/patient.*.tsx`                                                                                  | `hooks/queries/usePatient.ts`, `lib/patient-data.ts`                                                                                                                      | Dashboard, appointments, orders, documents, support, profile                        |
| Admin dashboard          | `routes/admin.tsx` (layout) + `admin.index.tsx`                                                                                         | `components/admin/*`, `hooks/queries/useAdmin*.ts`                                                                                                                        | Guard, sidebar, stats, usage panels                                                 |
| Authentication           | `hooks/useAuth.tsx` (patient), `hooks/useStaffAuth.tsx` (staff)                                                                         | `lib/supabase.ts`, `lib/auth.ts`, `components/auth/*`, `routes/admin.login.tsx`, `routes/reset-password.tsx`                                                              | Two Supabase clients; staff login restricted to admin/doctor                        |
| Registration/login       | `components/auth/RegisterForm.tsx`, `LoginForm.tsx`, `AuthModal.tsx`                                                                    | `supabase/signup-gender-profile.sql`, `handle-new-user-patient-deeplink.sql`                                                                                              | Signup → `handle_new_user()` trigger creates `profiles` row (role forced `patient`) |
| Password reset           | `routes/reset-password.tsx`                                                                                                             | both Supabase clients' `PASSWORD_RECOVERY`                                                                                                                                | New-password form after emailed link                                                |
| Orders                   | `lib/actions.functions.ts` (`placeOrder`, `adminGetOrders`, `adminUpdateOrderStatus`)                                                   | `routes/checkout.tsx`, `admin.orders.tsx`, `patient.orders.tsx`, `hooks/queries/useShop.ts`                                                                               | Order placement, pipeline, history, requests                                        |
| Payments (orders)        | `lib/server/order-payments.ts`                                                                                                          | `components/site/OrderPaymentStep.tsx`, `actions.functions.ts` (`submitOrderPayment`, `submitGuestOrderPayment`, `verifyGuestOrderPayment`, `adminSetOrderPaymentStatus`) | Prepaid receipt upload → admin verification; verified ≠ approved                    |
| Payments (video consult) | `lib/server/video-payments.ts`                                                                                                          | `components/site/VideoPaymentStep.tsx`, `actions.functions.ts` (`submitVideoPayment`, `verifyVideoPayment`, `adminSetVideoPaymentStatus`)                                 | Prepaid video payment; `waived` auto-confirms, `payment_verified` does not          |
| Notifications (core)     | `lib/notifications.ts`                                                                                                                  | `lib/server/notifications.ts`, `lib/actions.functions.ts` (`getServerNotificationEnv` path)                                                                               | Channel resolution, message building, config checks                                 |
| WhatsApp providers       | `lib/server/whatsapp-meta.ts`                                                                                                           | `lib/server/notifications.ts`                                                                                                                                             | Meta Cloud API sender + template mapping; Twilio fallback                           |
| Meta WhatsApp templates  | `lib/server/whatsapp-meta.ts` (mapping table), `.env.example`, `wrangler.jsonc` (secret names)                                          | `tests/meta-whatsapp-outbound.test.ts`                                                                                                                                    | 19 internal template ids → env var → approved Meta name                             |
| Inbound Meta webhook     | `routes/webhooks/meta/whatsapp.get.ts`, `.post.ts`                                                                                      | `lib/server/meta-webhook.ts`                                                                                                                                              | Verify handshake + HMAC signature check on inbound messages                         |
| Email                    | `lib/server/notifications.ts` (`sendResendEmail`)                                                                                       | `RESEND_API_KEY`, `NOTIFICATION_FROM_EMAIL`                                                                                                                               | Resend HTTP API                                                                     |
| SMS                      | `lib/server/notifications.ts` (`sendTwilioMessage`)                                                                                     | Twilio env vars                                                                                                                                                           | Twilio REST API (still wired; phone channel is WhatsApp today for orders)           |
| Reminders (cron)         | `tasks/reminders/due.ts`                                                                                                                | `nitro.config.ts`, `lib/server/reminders.ts`, `routes/admin.reminders.tsx`, `supabase/reminders-claim.sql`                                                                | Every minute: claim due reminders → send via notification layer                     |
| LiveKit                  | `lib/server/livekit.ts`                                                                                                                 | `lib/server/video-sessions.ts`, `actions.functions.ts` (`getVideoJoinToken`), `lib/server/livekit-usage.ts`                                                               | JWT minting, session events, usage panel                                            |
| Video consultations      | `routes/video.$vcNo.tsx`                                                                                                                | `lib/video-join.ts`, `hooks/queries/useVideo.ts`, `lib/server/video-sessions.ts`, `components/video/*`                                                                    | Join by short VC code, room UI, floating chat                                       |
| Video chat page          | `routes/video_.$vcNo.chat.tsx`                                                                                                          | `components/consultation/*`                                                                                                                                               | Full-page patient chat for a video appointment                                      |
| Azure Speech             | `lib/server/speech-token.ts`                                                                                                            | `actions.functions.ts` (`getVoiceTranslationToken`), `lib/speech-token-constants.ts`                                                                                      | Mints short-lived Azure Speech access tokens (server-only key)                      |
| Translation (in-call)    | `lib/voice-translation*.ts`, `components/video/use-voice-translation-publishing.ts`                                                     | `components/video/ConsultationTools.tsx`, `supabase/migrations/0083_voice_translation.sql`                                                                                | Doctor toggles interpreter; patient language on `video_sessions`                    |
| Supabase clients         | `lib/supabase.ts` (anon, client), `lib/server/supabase-admin.ts` (service role)                                                         | `lib/auth.ts` (staff client)                                                                                                                                              | Never import `supabase-admin` from client code                                      |
| Database schema          | `supabase/*.sql`, `supabase/migrations/`                                                                                                | —                                                                                                                                                                         | Manual SQL Editor scripts; app never runs migrations                                |
| Realtime                 | `hooks/useRealtimeSync.ts`, `hooks/useNotificationRealtime.ts`                                                                          | `lib/notification-realtime.ts`, `supabase/realtime-*.sql`                                                                                                                 | Cache invalidation + notification toasts per role                                   |
| Google Maps / reviews    | `components/site/LocationAbout.tsx`, `ElfsightGoogleReviews.tsx`                                                                        | `lib/elfsight.ts`                                                                                                                                                         | Elfsight widget id via `VITE_ELFSIGHT_GOOGLE_REVIEWS_APP_ID`                        |
| Cart                     | `lib/cart.ts`, `routes/cart.tsx`                                                                                                        | `hooks/queries/useShop.ts`                                                                                                                                                | localStorage-backed cart                                                            |
| Checkout                 | `routes/checkout.tsx`                                                                                                                   | `lib/pending-order.ts`, `OrderPaymentStep`                                                                                                                                | Guest or signed-in order placement + payment step                                   |
| Search                   | `routes/search.tsx`                                                                                                                     | `lib/server/search.ts`, `appointments-search.ts`                                                                                                                          | Public site search; admin appointment search                                        |
| AI assistant             | `components/chat/AssistantChat.tsx`                                                                                                     | `lib/chat.functions.ts`, `supabase/chat-usage.sql`                                                                                                                        | Gemini server function, usage metering                                              |
| Consultation chat        | `components/consultation/*`                                                                                                             | `hooks/useConsultation.ts`, `lib/server/consultation.ts`, `supabase/consultation-chat.sql`                                                                                | Doctor–patient messaging with attachments/summaries                                 |
| Deployment               | `wrangler.jsonc`, `nitro.config.ts`, `vite.config.ts`                                                                                   | see §7                                                                                                                                                                    | `npm run build` → `npx nitro deploy --prebuilt`                                     |
| Cloudflare Worker        | `wrangler.jsonc` (name `tanstack-start-app`)                                                                                            | `src/server.ts`                                                                                                                                                           | Worker entry + SSR error page                                                       |
| Tests                    | `tests/*.test.ts` (bun), `tests/*.mjs` (Playwright)                                                                                     | see §8                                                                                                                                                                    |                                                                                     |
| E2E tests                | `tests/appointment-e2e.test.ts`, `video-sessions-e2e.test.ts`, `video-payments-offers-e2e.test.ts`, `phase8-delivery-recurring.test.ts` | require live Supabase env                                                                                                                                                 | See §8 for baseline failures                                                        |

---

## 5. Important Data Flows

### 5.1 Appointment booking

```
UI (booking.tsx / BookingPanel.tsx)
  → hooks/queries/useBookings.ts (useCreateAppointment)
  → createBooking  [src/lib/actions.functions.ts]        (server fn; validation + overlap checks)
  → src/lib/server/bookings.ts / slot-validation.ts      (slot overlap guard, service duration)
  → supabase-admin insert into `appointments`            (RLS bypass, service role)
  → sendAppointmentNotifications  [src/lib/server/notifications.ts]
      metaTemplate "appointment_booked" → env META_WA_TEMPLATE_APPOINTMENT_BOOKED
      → sendMetaWhatsAppNotification [src/lib/server/whatsapp-meta.ts] → Meta Graph API
      → email via Resend, SMS via Twilio (if configured)
  → in-app: realtime_events trigger → patient/admin notifications (supabase/realtime-events.sql)
```

Guest booking is supported (patient_id null). Slot overlap is enforced twice: app-level in
`slot-validation.ts` and DB-level by the `appointments_overlap_excl` exclusion constraint
(`supabase/booking-overlap-guard.sql`) — preserve both.

### 5.2 Appointment status change (approve / cancel / complete)

```
admin.appointments.tsx or patient.index.tsx
  → adminUpdateAppointmentStatus / patientCancelAppointment / patientApplyRescheduleAppointment
  → supabase-admin update `appointments.status`
  → sendStatusChangeNotifications [src/lib/server/notifications.ts]
      confirmed → appointment_confirmation template (approval only — never at booking time)
      cancelled/rejected → appointment_cancelled template (shared: same patient-facing event)
      other statuses → null → WhatsApp reports not_configured (no invented template)
  → in-app patient notification row + realtime invalidation
```

`appointments.status` allowed values (DB CHECK, `supabase/appointment-status-workflow.sql`):
`pending | confirmed | rejected | completed | cancelled | arrived | no_show`.

### 5.3 Order (ecommerce)

```
cart.tsx (lib/cart.ts, localStorage)
  → checkout.tsx → useShop → placeOrder [actions.functions.ts]
  → supabase-admin insert `orders` + `order_items`
  → sendOrderNotifications kind "created" → metaTemplate "order_placed"
Admin pipeline:
  admin.orders.tsx → adminUpdateOrderStatus [actions.functions.ts]
    approved  → options.metaTemplate "order_confirmed"   (explicit approval event)
    cancelled → options.metaTemplate "order_cancelled"   (admin note = cancellation reason)
    other     → "order_status_update"
  ⚠ payment verification NEVER approves: see 5.4
Payment:
  OrderPaymentStep.tsx → submitOrderPayment / submitGuestOrderPayment
  → order-payments.ts (receipt storage, status transitions)
  → admin verifies: adminSetOrderPaymentStatus → order-payments.ts on payment_verified
      → metaTemplate "order_payment_verified", orders.status left untouched
  → payment_failed → "order_payment_pending"; refund → "order_refund"
```

`orders.status` (DB CHECK): `placed | pending | confirmed | processing | shipped | delivered | cancelled`.
`orders.payment_status` (DB CHECK): `payment_pending | payment_submitted | payment_verified | payment_failed | refunded | waived`.

### 5.4 Video consultation payment (booking mode=video)

```
booking.tsx → VideoPaymentStep.tsx → submitVideoPayment → lib/server/video-payments.ts
  → appointments.payment_status = payment_submitted (receipt uploaded)
admin verifies (admin.appointments.tsx → adminSetVideoPaymentStatus) → video-payments.ts
  payment_verified → appointment_payment_verified template; appointment status untouched
  payment_failed   → appointment_payment_pending template
  waived           → payment_amount = 0 (offer-covered); no auto-confirm, no WhatsApp
Approval is ALWAYS a separate manual admin action: adminUpdateAppointmentStatus only
permits confirming a video appointment when payment_status is payment_verified or waived
(actions.functions.ts, workflow validation).
```

### 5.5 WhatsApp (Meta) end-to-end

```
event → notification sender (lib/server/notifications.ts)
  → resolveNotificationChannels (WHATSAPP_PROVIDER=meta selects WhatsApp)
  → sendMetaWhatsAppNotification (lib/server/whatsapp-meta.ts)
  → template id (internal, e.g. "order_confirmed")
  → TEMPLATE env lookup (e.g. META_WA_TEMPLATE_ORDER_CONFIRMED)
  → params array (arity must match Meta's template exactly)
  → POST graph.facebook.com/{v}/{META_WA_PHONE_NUMBER_ID}/messages  {type:"template",...}
  → result appended to NotificationResult[] (sent | not_configured | error) — never faked
```

Full template inventory and "how to add a template" in §6/§9 of the code docs
(`src/lib/server/whatsapp-meta.ts` file header + mapping tables).

### 5.6 Video call + chat

```
admin.appointments.tsx → adminCreateVideoSession → lib/server/video-sessions.ts
  → `video_sessions` row with short `vc_no` + LiveKit room name
patient (email/WhatsApp link) → routes/video.$vcNo.tsx
  → getVideoJoinByVcNo (server verifies appointment ownership / staff session)
  → getVideoJoinToken → lib/server/livekit.ts (JWT signed with LIVEKIT_API_SECRET)
  → components/video/VideoCallRoom.tsx (livekit-client)
Chat: FloatingConsultationChat / routes/video_.$vcNo.chat.tsx
  → hooks/useConsultation.ts → lib/server/consultation.ts → consultation_* tables (RLS participant-scoped)
```

### 5.7 Speech → translation

```
routes/video.$vcNo.tsx → getVoiceTranslationToken [actions.functions.ts]
  → lib/server/speech-token.ts (Azure key, server-only) → short-lived token to browser
Doctor toggles Interpreter (components/video/ConsultationTools.tsx)
  → setVideoTranslationState → video_sessions.translation_enabled / patient_language
  → use-voice-translation-publishing.ts publishes translated audio into the LiveKit room
  → patient side: TranslationPatientIndicator / VideoConsultationOverlay captions
Engine: lib/voice-translation-engine.ts (segment pipeline, lib/voice-translation-segment.ts)
```

### 5.8 Reminders (cron)

```
nitro.config.ts: cron "* * * * *" → task "reminders:due"
  → tasks/reminders/due.ts → lib/server/reminders.ts
  → claims due rows (status scheduled→processing, see supabase/reminders-claim.sql)
  → sends through the notification layer (email/sms/whatsapp channels)
Admin: routes/admin.reminders.tsx (create/cancel/send-due now)
```

### 5.9 Realtime

```
DB change → triggers (supabase/realtime-events.sql) → `realtime_events` bus (scoped admin|patient)
         → also direct table publication (supabase/realtime-tables.sql) for content/orders/notifications
Client → hooks/useRealtimeSync.ts (PublicContentRealtime / PatientRealtimeSync / AdminRealtimeSync)
      → React Query invalidation; notifications also toast via hooks/useNotificationRealtime.ts
```

---

## 6. Environment Variables

Read `.env.example` (names only, `KEY=`), `wrangler.jsonc` (server secret names).
Client-exposed = prefixed `VITE_` (baked into the JS bundle — never put secrets there).

### Supabase / auth

| Variable                    | Purpose                                   | Consumed in                                                                           | Client? | Secret  |
| --------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- | ------- | ------- |
| `VITE_SUPABASE_URL`         | Supabase project URL                      | `lib/supabase.ts`, `lib/product-images.ts`, `lib/server/supabase-admin.ts`, e2e tests | yes     | no      |
| `VITE_SUPABASE_ANON_KEY`    | Public anon key (RLS-protected by design) | `lib/supabase.ts`, e2e tests                                                          | yes     | no      |
| `SUPABASE_SERVICE_ROLE_KEY` | RLS-bypassing admin client                | `lib/server/supabase-admin.ts`, QA scripts                                            | no      | **yes** |

### Notifications — email

| Variable                  | Purpose                                          | Consumed in                                                                | Client? | Secret  |
| ------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------- | ------- | ------- |
| `RESEND_API_KEY`          | Resend API auth                                  | `lib/server/notifications.ts`, `lib/notifications.ts`                      | no      | **yes** |
| `NOTIFICATION_FROM_EMAIL` | Verified From address                            | same                                                                       | no      | no      |
| `SITE_URL`                | Canonical base for status/join links in messages | `getSiteUrl()` in `lib/server/notifications.ts`, `lib/server/reminders.ts` | no      | no      |

### Notifications — Twilio (SMS + WhatsApp legacy path)

`TWILIO_ACCOUNT_SID` (id), `TWILIO_AUTH_TOKEN` (**secret**), `TWILIO_SMS_FROM`,
`TWILIO_WHATSAPP_FROM`, `TWILIO_WHATSAPP_CONTENT_SID_{APPOINTMENT,STATUS,RESCHEDULE,VIDEO}`,
`PHONE_COUNTRY_CODE` (default `+92`) — all in `lib/server/notifications.ts` / `lib/notifications.ts`,
server-only.

### Notifications — Meta WhatsApp (current WhatsApp provider)

| Variable                         | Purpose                                              | Notes                                                   |
| -------------------------------- | ---------------------------------------------------- | ------------------------------------------------------- |
| `WHATSAPP_PROVIDER`              | `meta` or `twilio` (default Twilio when absent)      | selects the WhatsApp path                               |
| `META_WA_ACCESS_TOKEN`           | Graph API token                                      | **secret**                                              |
| `META_WA_PHONE_NUMBER_ID`        | Sending phone number id                              |                                                         |
| `META_WA_BUSINESS_ACCOUNT_ID`    | WABA id                                              |                                                         |
| `META_WA_API_VERSION`            | Graph version, default `v23.0`                       | optional                                                |
| `META_WA_APP_SECRET`             | Verifies `X-Hub-Signature-256` on inbound webhook    | **secret**                                              |
| `META_WA_VERIFY_TOKEN`           | GET handshake token for Meta webhook verification    | keep server-side                                        |
| `META_WA_TEMPLATE_*` (19)        | Approved Meta template name per internal template id | server-only by policy (kept out of client bundle)       |
| `META_WA_TEMPLATE_LANGUAGE_CODE` | `template.language.code`, default `en`               | `META_WA_TEMPLATE_LANGUAGE` is a lower-precedence alias |

The 19 template env names: `APPOINTMENT_CONFIRMATION`, `APPOINTMENT_BOOKED`,
`APPOINTMENT_RESCHEDULED`, `APPOINTMENT_CANCELLED`, `APPOINTMENT_REMINDER`,
`VIDEO_CONSULTATION_READY`, `PAYMENT_RECEIVED`, `APPOINTMENT_PAYMENT_PENDING`,
`APPOINTMENT_PAYMENT_VERIFIED`, `APPOINTMENT_REFUND`, `ORDER_CONFIRMATION`, `ORDER_PLACED`,
`ORDER_STATUS_UPDATE`, `ORDER_CONFIRMED`, `ORDER_CANCELLED`, `ORDER_PAYMENT_CONFIRMED`,
`ORDER_PAYMENT_VERIFIED`, `ORDER_PAYMENT_PENDING`, `ORDER_REFUND`.

### Video / speech / AI

| Variable                                   | Purpose                                 | Consumed in                                 | Secret                |
| ------------------------------------------ | --------------------------------------- | ------------------------------------------- | --------------------- |
| `LIVEKIT_URL`                              | LiveKit Cloud `wss://` URL              | `lib/server/livekit.ts`, `livekit-usage.ts` | yes (wrangler secret) |
| `LIVEKIT_API_KEY`                          | LiveKit project key                     | same                                        | yes                   |
| `LIVEKIT_API_SECRET`                       | Signs LiveKit JWTs                      | `livekit.ts`, `video-sessions.ts`           | **yes**               |
| `LIVEKIT_PLAN`                             | Display label for usage panel           | `livekit.ts`                                | no                    |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | In-call speech/translation              | `lib/server/speech-token.ts`                | key = **yes**         |
| `GEMINI_API_KEY`                           | AI assistant                            | `lib/chat.functions.ts`                     | **yes**               |
| `CHATBOT_MODEL`                            | Gemini model override (default in code) | `lib/chat.functions.ts`                     | no                    |

### Misc

| Variable                                                                                       | Purpose                                                                       | Consumed in                                                    |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `VITE_ELFSIGHT_GOOGLE_REVIEWS_APP_ID`                                                          | Overrides built-in Elfsight app id                                            | `components/site/ElfsightGoogleReviews.tsx`, `lib/elfsight.ts` |
| `QA_ADMIN_EMAIL` / `QA_ADMIN_PASS`, `E2E_*`, `BASE_URL`, `E2E_HEADFUL`, `E2E_ARTIFACTS_DIR`, … | Playwright/QA harness credentials and toggles (test-runner only, **secrets**) | `tests/*.mjs`, `qa-*.cjs`                                      |

Rules: secrets are set as Cloudflare Worker secrets (`npx wrangler secret put NAME`); `VITE_*`
are compile-time. Never commit real values. Every template value IS the approved Meta name —
re-approving a template requires only re-putting the secret, no code change.

---

## 7. Deployment

Pipeline (the project's existing one):

```bash
npm run build                # vite build → Nitro (preset cloudflare-module) → dist/
npx nitro deploy --prebuilt  # uploads Worker + assets, preserves cron
```

- Worker name: `tanstack-start-app` (`wrangler.jsonc`), assets from `dist/client`
  (binding `ASSETS`), server bundle `dist/server/index.mjs`, `nodejs_compat`.
- Cron lives in `nitro.config.ts` → `"* * * * *": "reminders:due"`; the task implementation is
  `tasks/reminders/due.ts`. Nitro's deploy writes the generated schedule into the deployed
  Worker config (`dist/server/wrangler.json`).
- **Do NOT deploy with root `npx wrangler deploy`.** The root `wrangler.jsonc` does not carry the
  generated cron/trigger configuration; a root wrangler deploy would publish a Worker without the
  `reminders:due` schedule and silently stop reminder delivery. Always go through
  `npx nitro deploy --prebuilt`.
- Nitro `scanDirs: ["./"]` also makes top-level `routes/webhooks/meta/*` part of the Worker —
  moving those files out of the top-level `routes/` folder would break the Meta webhook URLs.
- Secrets are managed with `npx wrangler secret put <NAME>` (names listed in `wrangler.jsonc`
  comments). `VITE_*` values are baked in at build time.
- Tests are NOT run by the build; run them manually before deploying (see §8).

---

## 8. Tests

Run from the repo root with Bun: `bun test` (all), or `bun test tests/<file>.test.ts`.

**Unit / integration (`bun:test`):**

| Suite                                                                           | Covers                                                                                     |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `meta-whatsapp-outbound.test.ts`                                                | Full Meta template mapping, params/arity, defaults, `.env.example`/secret-name consistency |
| `notifications.test.ts`                                                         | Channel resolution, message building, config detection, phone normalization                |
| `admin-order-status-notification.test.ts`                                       | `adminUpdateOrderStatus` → template + params per status                                    |
| `order-refund-notification.test.ts` / `appointment-refund-notification.test.ts` | payment verified/failed/refund senders (incl. no auto-confirm)                             |
| `meta-webhook.test.ts`                                                          | Webhook handshake + signature verification                                                 |
| `reminders.test.ts`                                                             | Reminder claiming/send logic                                                               |
| `notification-realtime.test.ts`                                                 | Realtime notification plumbing                                                             |
| `booking-schema.test.ts`, `clinic-logic.test.ts`, `slot` logic helpers          | booking validation/slot rules                                                              |
| `voice-translation.test.ts`, `voice-translation-segment.test.ts`                | translation segment pipeline                                                               |
| `livekit-usage.test.ts`                                                         | usage aggregation math                                                                     |
| `video-offer-date-logic.test.ts`                                                | offer date-window eligibility                                                              |
| `roman-urdu.test.ts`                                                            | transliteration helpers                                                                    |
| `admin-focus-search.test.ts`, `admin-notifications.test.ts`                     | admin search/notification helpers                                                          |

**E2E (require live Supabase credentials + network):** `appointment-e2e.test.ts`,
`video-sessions-e2e.test.ts`, `video-payments-offers-e2e.test.ts`,
`phase8-delivery-recurring.test.ts` — these hit the real database (RLS/recovery/join lookups).

**Known baseline:** in an offline/CI sandbox the four live-DB E2E suites fail with socket/timeouts
(not code regressions). `npm run lint` also reports pre-existing Prettier issues in
`src/routes/patient.consultations*.tsx` and `tests/*.mjs` — unrelated to feature work.

**Playwright/manual:** `tests/*.mjs` (smoke + focus flows) and root `qa-*.cjs` scripts use
`QA_*`/`E2E_*` env credentials; artifacts go to `e2e-artifacts/` / `TEMP`.

---

## 9. Maintenance Guide

**Where to add a new notification (any channel)**

1. Message text: `build*Messages` in `src/lib/notifications.ts`.
2. Sender: add/extend an exported sender in `src/lib/server/notifications.ts`
   (use `deliverToChannels`; never fake results).
3. Call it from the server function in `src/lib/actions.functions.ts` (or the relevant
   `src/lib/server/*` module). Keep it best-effort — notification failure must not fail the flow.

**Where to add a new WhatsApp/Meta template**

1. Create + get approval for the template in Meta WhatsApp Manager.
2. Add `META_WA_TEMPLATE_...` to `.env.example`, `wrangler.jsonc` comment list,
   `getServerNotificationEnv()` (`src/lib/server/notifications.ts`), and `NotificationEnv`
   (`src/lib/notifications.ts`).
3. Map internal template id → env var in the mapping tables in `src/lib/server/whatsapp-meta.ts`,
   add params (arity must match Meta) + fallback defaults.
4. Reference the id from the sender's `metaTemplate`/`options.metaTemplate`.
5. Update `tests/meta-whatsapp-outbound.test.ts` (+ FULL_META fixture).
6. `npx wrangler secret put <NAME>` with the approved name, redeploy, trigger a fresh event,
   check Worker logs for `template=... httpStatus=200`, confirm delivery in Meta.
   Error `132001`/mismatch = wire name ≠ approved template or params count wrong.

**Where to add an appointment status**

- DB CHECK: `supabase/appointment-status-workflow.sql` (`appointments.status`) — apply in SQL Editor.
- Zod enum: `appointmentStatusSchema` in `src/lib/actions.functions.ts`.
- Notification mapping: `sendStatusChangeNotifications` in `src/lib/server/notifications.ts`
  (leave `null` unless an approved template exists — never invent one).
- UI badges/lists: `src/lib/patient-data.ts` + admin/patient routes.

**Where to add an order status**

- DB CHECK: `supabase/orders-status-check-fix.sql` (`orders.status`).
- Admin transition guard/labels: `src/routes/admin.orders.tsx`.
- Notifications: `sendOrderNotifications` + `adminUpdateOrderStatus` override in
  `src/lib/actions.functions.ts`.

**Where to add a service** — Admin UI `/admin/services` → `adminCreateService`
(`src/lib/actions.functions.ts`, `serviceInputSchema`); list on the site comes from
`useBookings`/`useContent` hooks. No code change needed.

**Where to modify booking behavior** — `createBooking` + `src/lib/server/bookings.ts` +
`src/lib/server/slot-validation.ts` (server rules); UI in `src/routes/booking.tsx` and
`src/components/site/BookingPanel.tsx`; slot math in `src/lib/slot-logic.ts`.
Preserve the DB overlap constraint in `supabase/booking-overlap-guard.sql`.

**Where to modify payment behavior** — orders: `src/lib/server/order-payments.ts`; video
consultations: `src/lib/server/video-payments.ts`. Status transitions are guarded here.
For orders, `payment_verified` records the payment only — approval stays a separate admin
action — while `waived` deliberately keeps the legacy auto-confirm (`order-payments.ts`,
pending → confirmed). For video appointments nothing auto-confirms: approval is always the
admin action, gated on `payment_verified`/`waived`. Receipt upload endpoints live in
`src/lib/actions.functions.ts`.

**Where to modify admin behavior** — routes `src/routes/admin.*.tsx`, data hooks
`src/hooks/queries/useAdmin.ts` + `useAdminExtra.ts`, server functions in
`src/lib/actions.functions.ts` (guarded by `adminMiddleware`). Always enforce authorization
server-side — the UI guard is not a security boundary.

**Where to modify patient behavior** — `src/routes/patient.*.tsx`,
`src/hooks/queries/usePatient.ts`, `patientMiddleware` server functions in
`src/lib/actions.functions.ts`; verify ownership with the patient's own id server-side.

**Where to modify video consultation behavior** — session rows: `src/lib/server/video-sessions.ts`;
join/token: `src/lib/video-join.ts` + `getVideoJoinByVcNo`/`getVideoJoinToken`; room UI:
`src/components/video/*` + `src/routes/video.$vcNo.tsx`; LiveKit config: `src/lib/server/livekit.ts`.

**Where to modify speech/translation** — token minting: `src/lib/server/speech-token.ts`;
engine: `src/lib/voice-translation-engine.ts`; toggle state: `setVideoTranslationState`
(`src/lib/actions.functions.ts`) + `video_sessions.translation_enabled/patient_language`
(`supabase/migrations/0083_voice_translation.sql`).

**Where to modify deployment configuration** — `wrangler.jsonc` (worker/secrets checklist),
`nitro.config.ts` (cron + scanDirs), `vite.config.ts` (Nitro preset/chunking). Keep
`npm run build` + `npx nitro deploy --prebuilt`; never switch to root `wrangler deploy`
(see §7).

**Where to modify reminders** — cron wiring: `nitro.config.ts`; claim/send logic:
`src/lib/server/reminders.ts` + `tasks/reminders/due.ts`; admin UI `/admin/reminders`;
DB claim index: `supabase/reminders-claim.sql`.

---

## 10. Database Schema & Lifecycle

Supabase (Postgres) is the only datastore; schema lives in SQL files, never in app code.

**Where schema lives**

- `supabase/*.sql` (feature-named files) — table creation for every post-baseline feature,
  plus its RLS policies, indexes, CHECK constraints and seeds (`seed-content.sql`). Each
  file is written to be re-runnable (`IF NOT EXISTS`, guarded `DO $$` blocks).
- `supabase/migrations/0081+` — later additions: `delivery_areas` (table, 0081),
  `patient_support_activity` (table, 0082), and migration 0083, which only adds the
  `translation_enabled` and `patient_language` columns to `video_sessions` — there is no
  `voice_translation` table.
- **The five core tables are NOT created anywhere in this repo**: `profiles`,
  `appointments`, `services`, `availability` and `products` predate this codebase. The SQL
  files only `ALTER` them (31 alter statements on `appointments`, 29 on `orders`), so
  replaying every file into an empty database does NOT produce a working schema — the core
  tables must already exist.
- RLS is the read/write boundary for anon + patient clients; the service-role client
  (`src/lib/server/supabase-admin.ts`) bypasses it, which is why every server function must
  authorize explicitly (§11).

**Tables created in-repo (35)**

| Domain                      | Tables                                                                                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Appointments extras         | `custom_availability`, `recurring_availability`, `reminders`                                                                                                                  |
| Ecommerce                   | `orders`, `order_items`, `order_requests`, `order_status_history`, `store_settings`, `delivery_areas`, `payment_methods`, `product_images`, `product_reviews`                 |
| Video consultations         | `video_sessions`, `video_session_events`, `video_offers`, `video_offer_usage`                                                                                                 |
| AI chat + consultation chat | `chat_usage`, `consultation_conversations`, `consultation_participants`, `consultation_messages`, `consultation_attachments`, `consultation_summaries`, `consultation_events` |
| Notifications               | `patient_notifications`, `admin_notifications`                                                                                                                                |
| Content/site                | `conditions`, `reviews`, `faqs`, `documents`, `doctor_profile`, `test_recommendations`, `support_messages`                                                                    |
| Analytics/realtime          | `website_events`, `live_sessions`, `realtime_events`                                                                                                                          |

**Status fields (authoritative values are the DB CHECK constraints)**

- `appointments.status`: `pending, confirmed, rejected, completed, cancelled, arrived,
no_show` (`supabase/appointment-status-workflow.sql`); `reschedule_status`:
  `none | pending` (`supabase/appointment-reschedule.sql`).
- `appointments.payment_status` and `orders.payment_status`: `payment_pending,
payment_submitted, payment_verified, payment_failed, refunded, waived`
  (`supabase/service-durations-video-payments.sql`, `supabase/video-offers-payment-details.sql`,
  `supabase/ecommerce-system.sql`).
- `orders.status`: `placed, processing, shipped, delivered, cancelled`
  (`supabase/feature-foundation.sql`); every transition appends to `order_status_history`.
- `support_messages.status`: `new, in_progress, resolved, closed`.
- Application-side transitions live in `adminUpdateAppointmentStatus` /
  `adminUpdateOrderStatus` (`src/lib/actions.functions.ts`) — the app re-checks what the
  DB CHECK merely allows (see §5.2, §5.3, §5.4).

**Lifecycle guards worth knowing before touching the schema**

- Double-booking is blocked twice at the DB level. The partial unique index
  `appointments_slot_uidx` (over ACTIVE appointments' exact date+time) is created in
  `supabase/appointment-flow.sql:24`; the atomic duration-aware guard is the
  `appointments_overlap_excl` EXCLUDE USING gist constraint on date + slot_range
  (`supabase/booking-overlap-guard.sql`), which keeps the older exact-time index as
  defense-in-depth. Only `cancelled`/`rejected` rows free their slot: the DB guards'
  status condition excludes only those two, so `no_show` still occupies the slot in both
  guards, while `booked_slots_with_duration()` additionally skips `no_show` when
  calculating displayed/free slots (`supabase/appointment-status-workflow.sql`).
- Video appointments can only be confirmed with `payment_verified`/`waived` — enforced in
  app code, not by the DB.
- Order payment verification records payment only; approval is the separate `status`
  transition.
- Reminder rows are NOT created with the booking — `createBooking` inserts no reminder
  rows and no SQL trigger writes `reminders`. They are created only by
  `createAppointmentReminder` (`src/lib/server/reminders.ts:80`), called from
  `adminCreateReminder` (`src/lib/actions.functions.ts:5163`), then consumed
  idempotently by the cron (§5.8, `supabase/reminders-claim.sql`).

Fresh-database procedure and seeds are documented in README "Database Setup" +
`supabase/seed-content.sql`.

---

## 11. Security Notes (where the boundaries are)

- **Secrets** live only in server modules (`src/lib/server/*`) + Worker secrets; `VITE_*` is
  public by design. `src/lib/server/supabase-admin.ts` must never be imported client-side.
- **Authorization** is enforced in server functions via `adminMiddleware` / `patientMiddleware`
  (`src/lib/actions.functions.ts`) and by Postgres RLS — not by the UI routes.
- **RLS assumptions:** guest lookups (appointment/order recovery) are service-role only
  (`supabase/phase7-security-hardening.sql`); patients can only UPDATE their own appointment
  through whitelisted policies; signup can never self-assign a role (`handle_new_user()` forces
  `patient`).
- **Inbound Meta webhook** is verified twice: GET handshake token + POST
  `X-Hub-Signature-256` HMAC with `META_WA_APP_SECRET` (`src/lib/server/meta-webhook.ts`).
- **Payment verification** is admin-only and separate from order/appointment approval.
