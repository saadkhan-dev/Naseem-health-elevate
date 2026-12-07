# Naseem Health Elevate — Dr. Naseem Ahmed Khan

A modern, full-featured healthcare website for **Dr. Naseem Ahmed Khan's clinic**, designed to provide patients with online appointment booking, video consultation, home visits, appointment tracking, healthcare information, products, and an AI-powered assistant.

Built with **TanStack Start, React, TypeScript, Tailwind CSS v4, and Supabase**.

---

## Overview

**Naseem Health Elevate** is a complete clinic management and patient-facing healthcare platform.

Patients can:

- Browse clinic services
- Book appointments online
- Book as a guest without creating an account
- Select available dates and time slots
- Receive a unique Appointment ID
- Check appointment status
- Request a Home Visit
- Start a Video Consultation
- Browse healthcare products
- Contact the clinic through WhatsApp
- Watch educational healthcare videos
- Use the floating **Naseem AI Assistant**

Doctors/Admins can:

- Manage appointments
- Confirm, cancel, and complete appointments
- Manage clinic availability
- Manage services
- Manage products
- Manage videos
- Manage video consultation sessions
- Monitor AI chatbot usage

---

## Features

### Patient & Guest Booking

The booking system supports both authenticated patients and guest users.

Features include:

- Service selection
- Date selection
- Real-time availability
- Available time slots
- Guest booking
- Patient account booking
- Phone and/or email contact
- Booking notes
- Double-booking prevention
- Unique Appointment ID generation
- Appointment confirmation
- Appointment status tracking

### Appointment Status

Every appointment receives a unique Appointment ID.

Patients can use their appointment information to check the current status of their booking.

Supported statuses:

- `Pending`
- `Confirmed`
- `Completed`
- `Cancelled`

---

## Home Visit

The clinic supports a dedicated **Home Visit** service.

Unlike normal services, Home Visit does not use a fixed consultation price.

The displayed fee is:

> **Flexible – based on time and distance**

The service is available through the regular appointment booking flow while remaining separate from Video Consultation.

---

## Video Consultation

Video Consultation is handled separately from regular appointment services.

Features include:

- Dedicated Video Consultation flow
- Patient video consultation link
- Doctor/admin session management
- **LiveKit** integration (embedded video rooms)
- Video session creation
- Patient join link
- Admin **Copy Link** functionality
- Notification support for video consultation links

### LiveKit video calls

Each video consultation appointment gets **one** LiveKit room. When an admin
starts a session, the server records the appointment's `video_sessions` row
with a deterministic room name (`naseem-<vcNo>`). LiveKit creates the room
lazily on the first join, so no external meeting provider call is needed at
start time. The same room is used for the patient's and the doctor's **Join
Video Call** buttons, so both users land in the same call and a page refresh
never creates a second session.

The call runs as an **embedded LiveKit room on the `/video/<vcNo>` page**
(camera, microphone, screen share, leave controls) instead of opening Google
Meet in a new tab. The clinic's own Consultation Chat remains separate and
unchanged.

#### LiveKit Cloud — setup (required once)

1. **Create a LiveKit Cloud project** at [livekit.io/cloud](https://livekit.io/cloud)
   and copy the project's **URL** (e.g. `wss://your-project.livekit.cloud`),
   **API key** and **API secret** (Project Settings → Keys & tokens).
2. **Add three server secrets** to your production environment
   (Cloudflare: secret bindings; Node: `.env`):

   ```env
   LIVEKIT_URL=wss://your-project.livekit.cloud
   LIVEKIT_API_KEY=...
   LIVEKIT_API_SECRET=...
   # optional: display label on the /admin "LiveKit Usage" panel (default "Build")
   LIVEKIT_PLAN=Build
   ```

These values are read on the server only. Join tokens are short-lived JWTs
minted server-side (scoped to exactly one room); the API secret is never
exposed as a `VITE_*` variable.

> If the variables are missing, starting a video session still creates the
> session row, but the admin dialog and the join page show a clear
> **LiveKit is not configured** warning until the secrets are set.

**Optional usage tracking:** run `supabase/livekit-video-sessions.sql` in the
Supabase SQL Editor once to enable the app-tracked WebRTC minute estimate on
the /admin "LiveKit Usage" panel. Without it the panel shows those columns as
Unavailable (LiveKit's official Analytics API is a Scale+ feature, so Build
plan numbers are always labelled "Estimated").

Video Consultation is intentionally **not shown as a normal service inside the regular Book Appointment dropdown**.

---

## Doctor / Admin Dashboard

Authorized doctor and admin users can access the administration panel.

### Dashboard

Includes:

- Appointment statistics
- Today's appointments
- Appointment status information
- AI chatbot usage statistics

### Appointment Management

Admins can:

- View appointments
- Filter appointments
- Confirm appointments
- Cancel appointments
- Complete appointments
- View patient information

### Availability Management

Doctors can configure weekly clinic availability, including:

- Day of week
- Start time
- End time
- Availability status

Current clinic availability can be configured from the admin panel.

### Services Management

Admins can:

- Add services
- Edit services
- Delete services
- Set descriptions
- Set duration
- Set pricing
- Activate/deactivate services

Special handling is included for:

- Home Visit
- Video Consultation

### Products Management

Admins can:

- Add products
- Edit products
- Delete products
- Add product images
- Set prices
- Manage stock availability

### Videos Management

Admins can:

- Add videos
- Edit videos
- Delete videos
- Add YouTube URLs
- Add thumbnails
- Add descriptions
- Publish/unpublish videos

---

## AI Chatbot — Naseem AI Assistant

The website includes a floating **Naseem AI Assistant**.

The chatbot uses a TanStack Start server function to securely communicate with Google's Gemini API.

### Technology

- Google Gemini
- Gemini 2.5 Flash
- TanStack Start server functions
- Supabase usage tracking

The Gemini API key remains server-side and is never exposed to the browser.

### Usage Limits

The application supports server-side chatbot rate limiting.

Default limits:

| User Type      | Hourly Limit |  Daily Limit |
| -------------- | -----------: | -----------: |
| Guest          |  10 messages |  50 messages |
| Logged-in User |  20 messages | 100 messages |

Chatbot requests are recorded in the `chat_usage` table.

The admin dashboard provides usage information including:

- Today's usage
- Last 7 days
- Last 30 days
- All-time usage
- Daily breakdown
- Recent activity

---

## Notifications

The application supports server-side appointment notifications.

Supported channels:

| Channel  | Provider |
| -------- | -------- |
| Email    | Resend   |
| SMS      | Twilio   |
| WhatsApp | Twilio   |

Notifications can be used for:

- Appointment ID
- Appointment updates
- Video consultation links
- Appointment status changes

Phone-based notifications can prefer WhatsApp when WhatsApp configuration is available and fall back to SMS.

Notification providers are optional. The booking system can still create appointments when a notification provider has not been configured.

---

## Authentication & Authorization

Authentication is handled through **Supabase Auth**.

Supported functionality includes:

- Patient registration
- Patient login
- Logout
- Email confirmation
- Role-based access

Supported roles:

- `patient`
- `doctor`
- `admin`

Administrative functionality is protected through role checks.

Server-side operations use a dedicated Supabase service-role client where required.

---

## Security

The application uses:

- Supabase Row Level Security
- Server-side authorization
- Server-only environment variables
- Supabase authentication
- Role-based access control
- Server-side booking validation
- Server-side chatbot rate limiting

### Important

Never expose these values through `VITE_` variables:

```env
SUPABASE_SERVICE_ROLE_KEY
RESEND_API_KEY
TWILIO_ACCOUNT_SID
TWILIO_AUTH_TOKEN
GEMINI_API_KEY
LIVEKIT_API_KEY
LIVEKIT_API_SECRET
```

The Supabase service-role key provides elevated database access and must be treated like a password.

---

## Database

The project uses **Supabase PostgreSQL**.

Main tables/features include:

- `profiles`
- `appointments`
- `services`
- `availability`
- `products`
- `videos`
- `video_sessions`
- `chat_usage`
- Orders and order items

Database migrations and SQL files are available inside:

```text
supabase/
```

Important migrations include functionality for:

- Appointment flow
- Guest booking
- Home Visit
- Video sessions
- RLS policies
- Chatbot usage tracking
- Seed services/content

---

## Tech Stack

### Frontend

- React
- TypeScript
- TanStack Start
- TanStack Router
- React Query
- Tailwind CSS v4
- Lucide React

### Backend

- TanStack Start Server Functions
- Supabase
- PostgreSQL
- Supabase Auth
- Supabase Storage

### Integrations

- LiveKit — Video Consultation (embedded rooms, server-minted JWTs)
- Google Gemini — AI Assistant
- Resend — Email notifications
- Twilio — SMS/WhatsApp notifications
- WhatsApp — Clinic communication
- Google Maps — Clinic location

### Deployment

The application is designed to support deployment using:

- Cloudflare Workers / Pages
- Other compatible production hosting platforms

---

## Project Structure

A simplified project structure:

```text
naseem-health-elevate/
│
├── src/
│   ├── components/
│   │   ├── chat/
│   │   └── site/
│   │
│   ├── lib/
│   │   ├── server/
│   │   ├── actions.functions.ts
│   │   ├── bookings.ts
│   │   └── chat.functions.ts
│   │
│   ├── routes/
│   │   ├── admin/
│   │   └── ...
│   │
│   └── ...
│
├── supabase/
│   ├── appointment-flow.sql
│   ├── home-visit-service.sql
│   ├── fix-video-sessions.sql
│   ├── rls-policies.sql
│   ├── chat-usage.sql
│   └── ...
│
├── public/
├── package.json
├── vite.config.ts
├── tsconfig.json
└── README.md
```

---

## Getting Started

### Prerequisites

Install:

- Node.js 18+
- npm

Check your versions:

```bash
node --version
npm --version
```

---

## Installation

Clone the repository:

```bash
git clone https://github.com/saadkhan-dev/Naseem-health-elevate.git
```

Enter the project directory:

```bash
cd Naseem-health-elevate
```

Install dependencies:

```bash
npm install
```

---

## Environment Variables

Create a `.env` file in the project root.

### Supabase

```env
VITE_SUPABASE_URL=your_supabase_url
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key
```

### AI Chatbot

```env
GEMINI_API_KEY=your_gemini_api_key
CHATBOT_MODEL=gemini-2.5-flash
```

### Email Notifications

```env
RESEND_API_KEY=your_resend_api_key
NOTIFICATION_FROM_EMAIL=your_verified_sender
```

### Twilio SMS

```env
TWILIO_ACCOUNT_SID=your_account_sid
TWILIO_AUTH_TOKEN=your_auth_token
TWILIO_SMS_FROM=your_twilio_number
```

### Twilio WhatsApp

```env
TWILIO_ACCOUNT_SID=your_account_sid
TWILIO_AUTH_TOKEN=your_auth_token
TWILIO_WHATSAPP_FROM=whatsapp:+your_number
```

### Public Website URL

For production notification links and video consultation links:

```env
SITE_URL=https://your-domain.com
```

### LiveKit Video Consultation

Required for LiveKit video calls (see [LiveKit video
calls](#livekit-video-calls)); all values are server-only:

```env
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_api_key
LIVEKIT_API_SECRET=your_api_secret
LIVEKIT_PLAN=Build
```

If these are not configured, video sessions can still be created but no one can
join a call and the admin panel + join page show a configuration warning.

### Video join link signing (optional, recommended)

Guest video join links carry an HMAC `?k=` so only someone holding the
appointment's secure link (or the signed-in owner / staff) can join. The
signing secret is read on the server only:

```env
# optional but recommended — HMAC-signs per-booking guest join links
VIDEO_JOIN_SECRET=your_long_random_secret
```

Generate a strong value (do not invent or reuse one):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
# or: openssl rand -base64 32
```

If `VIDEO_JOIN_SECRET` is unset, the server derives the key from
`LIVEKIT_API_SECRET` + `SUPABASE_SERVICE_ROLE_KEY`, so guest joins still work;
however, rotating either of those secrets invalidates all outstanding join
links. Set the **same** value on the deployed Worker (see
[Deployment](#deployment)). Never commit a real value.

**Do not commit your real `.env` file or secret values to GitHub.**

---

## Run the Project Locally

Start the development server:

```bash
npm run dev
```

The terminal will display the local development URL.

Open that URL in your browser.

---

## Database Setup

The project contains SQL migrations inside:

```text
supabase/
```

Run the required SQL migrations through:

**Supabase Dashboard → SQL Editor**

The migrations handle the application's database structure and additional functionality.

Before production deployment, make sure:

- Required tables exist
- Required migrations have been applied
- RLS policies are enabled
- Doctor/admin accounts are configured
- Required environment variables are configured

### Read-only verification queries

Run these SELECT-only checks in the Supabase SQL Editor to confirm the video
schema is ready (they never modify data):

```sql
-- 1) Unique consultation code index exists
select indexname, indexdef from pg_indexes
 where schemaname='public' and tablename='video_sessions'
   and indexname='video_sessions_vc_no_uidx';

-- 2) Row-level security is enabled on usage events
select relname, relrowsecurity from pg_class
 where oid='public.video_session_events'::regclass;

-- 3) Policies on the video tables
select tablename, policyname, roles, cmd from pg_policies
 where schemaname='public'
   and tablename in ('video_sessions','video_session_events');

-- 4) Columns support the new code/room formats (text, no length limit)
select column_name, data_type, character_maximum_length
  from information_schema.columns
 where table_schema='public' and table_name='video_sessions'
   and column_name in ('vc_no','room_name');
```

---

## Create a Doctor/Admin Account

The application uses role-based authorization.

A newly registered account normally starts as:

```text
patient
```

The appropriate profile role can be promoted through the Supabase database by an authorized administrator.

Supported roles:

```text
patient
doctor
admin
```

The admin panel is available at:

```text
/admin
```

---

## Build for Production

Create a production build:

```bash
npm run build
```

Before deployment, verify that the production build completes successfully.

---

## Deployment

For Cloudflare deployment, configure the required environment variables/secrets, build the project, then deploy the generated Worker config.

```bash
npm run build
npx wrangler deploy --config dist/server/wrangler.json --keep-vars
```

`npm run build` regenerates `dist/server/wrangler.json` (and the `.wrangler/deploy` redirect). Use the explicit `--config dist/server/wrangler.json` to avoid Wrangler's redirected-config environment validation issue on the default deploy path.

For production, make sure all server-only secrets are configured through the hosting provider's secure environment/secret management system.

### Required production Worker secrets

Set these with `npx wrangler secret put <NAME>` (values are never stored in the
repo — do not commit or paste real values anywhere):

| Secret | Required | Purpose |
| --- | --- | --- |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` | yes | Client build (baked in, not a Worker secret) |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Server-only admin client (RLS bypass) |
| `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | yes for calls | Mint short-lived LiveKit join JWTs |
| `VIDEO_JOIN_SECRET` | recommended | HMAC-signs guest join links (falls back to a digest of the two secrets above if unset) |
| `SITE_URL` | yes | Absolute notification/join links |
| `RESEND_API_KEY`, `NOTIFICATION_FROM_EMAIL` | if email | Appointment notifications |
| `TWILIO_*` / `META_WA_*` | if SMS/WhatsApp | Messaging + templates |

`VIDEO_JOIN_SECRET` and the LiveKit/Supabase secrets are server-only and must
never be exposed as `VITE_*` variables.

---

## Important Production Checklist

Before making the website publicly available:

- [ ] Configure Supabase production project
- [ ] Apply all required SQL migrations
- [ ] Enable and verify RLS policies
- [ ] Configure authentication
- [ ] Create the doctor/admin account
- [ ] Configure clinic availability
- [ ] Add clinic services
- [ ] Configure Home Visit service
- [ ] Add products
- [ ] Add educational videos
- [ ] Configure Video Consultation (LiveKit)
- [ ] Set `VIDEO_JOIN_SECRET` (recommended) or confirm `LIVEKIT_API_SECRET` + `SUPABASE_SERVICE_ROLE_KEY` are set
- [ ] Run the read-only database verification queries (see Database Setup)
- [ ] Configure Gemini API
- [ ] Configure appointment notifications if required
- [ ] Configure `SITE_URL`
- [ ] Verify appointment ID generation
- [ ] Test guest booking
- [ ] Test authenticated booking
- [ ] Test double-booking prevention
- [ ] Test appointment status tracking
- [ ] Test admin appointment management
- [ ] Test video consultation links
- [ ] Test chatbot rate limits
- [ ] Test mobile responsiveness
- [ ] Run the production build
- [ ] Verify all secrets are excluded from Git

---

## Useful Commands

Install dependencies:

```bash
npm install
```

Start development server:

```bash
npm run dev
```

Create production build:

```bash
npm run build
```

Run TypeScript checking:

```bash
npx tsc --noEmit
```

Git status:

```bash
git status
```

Push changes:

```bash
git add .
git commit -m "Update project"
git push origin main
```

---

## Staging E2E checklist (video security)

The video suites under `tests/` run against a **disposable staging** Supabase
project only — never production. They create and delete their own rows.

**Required environment variables** (set in the shell that runs the tests):

```env
VITE_SUPABASE_URL=...            # staging project URL
VITE_SUPABASE_ANON_KEY=...       # staging anon key
SUPABASE_SERVICE_ROLE_KEY=...    # staging service-role key
VIDEO_JOIN_SECRET=...            # optional; defaults to a fixed test value in the suite
```

**Required seed data in the staging database:**

- An active `services` row whose name contains `video consultation`
  (`video-sessions-e2e` and `video-payments-offers-e2e`).
- At least one active `payment_methods` row (`video-payments-offers-e2e`).
- The `video_offers` table (`video-payments-offers-e2e`).
- The `video_sessions` / `video_session_events` tables (run
  `supabase/livekit-video-sessions.sql` and `supabase/short-patient-ids.sql`).

**Cleanup precautions:**

- Run only against a throwaway/staging project — the suites delete the rows
  they create (`afterEach`/`afterAll`) but a failed run can leave fixtures.
- Do not point the suites at production.
- Reset the staging database (or re-seed) between runs if a prior run failed.

**Run (staging only):**

```bash
bun test tests/video-sessions-e2e.test.ts
bun test tests/video-payments-offers-e2e.test.ts
```

Pure unit tests (no database) are safe anywhere:

```bash
bun test tests/video-access.test.ts tests/video-join-key.test.ts tests/booking-schema.test.ts
```

---

## Repository

The current project repository is:

**GitHub:**
https://github.com/saadkhan-dev/Naseem-health-elevate

---

## Project Goals

Naseem Health Elevate aims to provide a simple digital healthcare experience where patients can:

1. Discover healthcare services.
2. Book appointments easily.
3. Choose available time slots.
4. Request Home Visits.
5. Access Video Consultation.
6. Track appointment status.
7. Communicate with the clinic.
8. Access healthcare products and educational content.
9. Get assistance from an AI-powered healthcare assistant.

The platform also gives clinic staff a centralized system for managing appointments, services, availability, products, videos, and digital consultations.

---

## License

This project is developed for **Naseem Health Elevate / Dr. Naseem Ahmed Khan's clinic**.

Unless otherwise specified by the project owner, the source code, content, branding, images, and clinic-specific materials should not be reused or redistributed without permission.
