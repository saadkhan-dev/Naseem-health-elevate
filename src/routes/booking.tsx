/**
 * Appointment / video-consultation booking — URL "/booking" (public; use
 * /booking?mode=video to preselect the online video flow). No auth required,
 * but a signed-in patient gets their profile details prefilled.
 *
 * Flow (single page, two columns):
 *   1. Choose service — useServices(); ?mode=video keeps only video services
 *      (and auto-selects when there is just one), otherwise video services are
 *      hidden. Home-visit services (isHomeVisitService) skip slots entirely.
 *   2. Pick a date — react-day-picker calendar; a day is bookable when its
 *      weekday appears in the weekly or recurring availability (openDays) or it
 *      has a one-time custom slot (customDates); home visits accept any future
 *      date. Past dates are always disabled (isDateBeforeTodayClinic).
 *   3. Available slots — useTimeSlots(date, serviceId) renders the open times;
 *      home visits instead show a free-text "preferred time" + contact fields.
 *   4. Submit — useCreateAppointment (server recomputes fee, offer and
 *      notifications): clinic/home bookings land on BookingConfirmation, video
 *      bookings land on the prepaid VideoPaymentStep (VideoOfferCards above it).
 *
 * Robustness: the in-progress form is persisted with useFormDraft
 * ("booking:appointment") and restored once on mount, useUnsavedChangesGuard
 * blocks accidental navigation while dirty, profile prefill never overwrites
 * touched fields (name/phone/email touched refs), the booking funnel is tracked
 * (bookingStarted / bookingAbandoned / bookingCompleted / appointmentCreated)
 * and a successful booking is stored via saveRecentAppointment + scrolled into
 * view (useScrollToSuccess).
 *
 * Related: src/hooks/queries/useBookings.ts, src/lib/bookings.ts,
 * src/lib/clinic.ts, src/components/site/BookingConfirmation.tsx,
 * src/components/site/VideoPaymentStep.tsx, src/hooks/useFormDraft.ts.
 */
import * as React from "react";
import { getPublicSiteUrl } from "@/lib/site-url";
import { createFileRoute, Link } from "@tanstack/react-router";
import { z } from "zod";
import { format } from "date-fns";
import {
  ArrowLeft,
  AlertTriangle,
  Clock,
  Loader2,
  Video,
  Home,
  CalendarClock,
  Save,
  X,
} from "lucide-react";
import { Calendar } from "@/components/ui/calendar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { cn } from "@/lib/utils";
import {
  useServices,
  useAvailability,
  useCustomAvailability,
  useRecurringAvailability,
  useTimeSlots,
  useCreateAppointment,
} from "@/hooks/queries/useBookings";
import {
  formatTimeDisplay,
  isHomeVisitService,
  isVideoConsultationService,
  HOME_VISIT_FEE_LABEL,
} from "@/lib/bookings";
import { isDateBeforeTodayClinic, toClinicDate } from "@/lib/clinic";
import { saveRecentAppointment } from "@/lib/recent-appointment";
import { AnalyticsEvents, trackAnalyticsEvent } from "@/lib/analytics";
import { BookingConfirmation } from "@/components/site/BookingConfirmation";
import { VideoPaymentStep } from "@/components/site/VideoPaymentStep";
import { Nav } from "@/components/site/Nav";
import { SiteFooter } from "@/components/site/SiteFooter";
import { VideoOfferCards } from "@/components/site/VideoOfferCards";
import { usePublicVideoOffers } from "@/hooks/queries/useContent";
import { useAuth } from "@/hooks/useAuth";
import { useScrollToSuccess } from "@/hooks/useScrollToSuccess";
import type { NotificationResult } from "@/lib/notifications";
import { useFormDraft } from "@/hooks/useFormDraft";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";

interface BookingDraft {
  serviceId?: string;
  date?: string;
  time?: string;
  preferredTime: string;
  name: string;
  phone: string;
  email: string;
}

const EMPTY_BOOKING_DRAFT: BookingDraft = {
  serviceId: undefined,
  date: undefined,
  time: undefined,
  preferredTime: "",
  name: "",
  phone: "",
  email: "",
};

export const Route = createFileRoute("/booking")({
  validateSearch: z.object({
    mode: z.literal("video").optional(),
  }),
  head: () => {
    const canonical = getPublicSiteUrl("/booking");
    return {
      meta: [
        { title: "Book an Appointment Online in Karachi | Rahat Homeo Physio Clinic" },
        {
          name: "description",
          content:
            "Check live availability and book an appointment or video consultation with Dr. Naseem Ahmed Khan at Rahat Homeo Physio Clinic in Karachi.",
        },
      ],
      links: canonical ? [{ rel: "canonical", href: canonical }] : [],
    };
  },
  component: BookingPage,
});

function BookingPage() {
  const { mode } = Route.useSearch();
  const { profile, user } = useAuth();
  const isVideoMode = mode === "video";

  const [serviceId, setServiceId] = React.useState<string>();
  const [date, setDate] = React.useState<Date>();
  const [time, setTime] = React.useState<string>();
  const [preferredTime, setPreferredTime] = React.useState("");
  const [name, setName] = React.useState("");
  const [phone, setPhone] = React.useState("");
  const [email, setEmail] = React.useState("");
  const nameTouched = React.useRef(false);
  const phoneTouched = React.useRef(false);
  const emailTouched = React.useRef(false);
  const [formError, setFormError] = React.useState("");
  const [confirmed, setConfirmed] = React.useState(false);
  const [appointmentId, setAppointmentId] = React.useState<string | null>(null);
  const [appointmentNo, setAppointmentNo] = React.useState<string | null>(null);
  const [notifications, setNotifications] = React.useState<NotificationResult[]>([]);
  const [chargedAmount, setChargedAmount] = React.useState<number | null>(null);
  const [offerTitle, setOfferTitle] = React.useState<string | null>(null);
  const [isWaived, setIsWaived] = React.useState(false);

  // Persist the in-progress booking so a refresh/reload never loses the chosen
  // service, date, slot or contact details. Disabled once the booking is placed.
  const bookingDraft = useFormDraft<BookingDraft>("booking:appointment", EMPTY_BOOKING_DRAFT, {
    isMeaningful: (v) =>
      Boolean(
        v.serviceId ||
        v.date ||
        v.time ||
        v.preferredTime.trim() ||
        v.name.trim() ||
        v.phone.trim() ||
        v.email.trim(),
      ),
    enabled: !confirmed,
  });
  const restoredBooking = React.useRef(false);
  // The first run of the write-back effect below is skipped: on mount the
  // restore effect has not applied the saved draft yet (restored is still
  // false), so that run would persist the empty initial state over it.
  const skipDraftWrite = React.useRef(true);
  const submittedRef = React.useRef(false);

  // Booking funnel analytics: started on mount, abandoned if the visitor leaves
  // before a booking is placed. fire-and-forget, never blocks the UI.
  React.useEffect(() => {
    trackAnalyticsEvent(AnalyticsEvents.bookingStarted, {
      path: window.location.pathname,
      metadata: { source: isVideoMode ? "video" : "regular" },
    });
    return () => {
      if (!submittedRef.current) {
        trackAnalyticsEvent(AnalyticsEvents.bookingAbandoned);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore the saved draft into the individual booking fields once.
  React.useEffect(() => {
    if (restoredBooking.current || !bookingDraft.restored) return;
    restoredBooking.current = true;
    const d = bookingDraft.value;
    if (d.serviceId) setServiceId(d.serviceId);
    if (d.date) setDate(new Date(d.date));
    if (d.time) setTime(d.time);
    if (d.preferredTime) setPreferredTime(d.preferredTime);
    if (d.name) {
      setName(d.name);
      nameTouched.current = true;
    }
    if (d.phone) {
      setPhone(d.phone);
      phoneTouched.current = true;
    }
    if (d.email) {
      setEmail(d.email);
      emailTouched.current = true;
    }
  }, [bookingDraft.restored, bookingDraft.value]);

  React.useEffect(() => {
    if (skipDraftWrite.current) {
      skipDraftWrite.current = false;
      return;
    }
    if (confirmed) return;
    bookingDraft.setValue({
      serviceId,
      date: date ? format(date, "yyyy-MM-dd") : undefined,
      time,
      preferredTime,
      name,
      phone,
      email,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serviceId, date, time, preferredTime, name, phone, email, confirmed]);

  useUnsavedChangesGuard(bookingDraft.dirty && !confirmed);

  const { data: services, isLoading: servicesLoading } = useServices();
  const { data: availability } = useAvailability();
  const { data: customAvailability } = useCustomAvailability();
  const { data: recurringAvailability } = useRecurringAvailability();
  const { slots, isLoading: slotsLoading } = useTimeSlots(date, serviceId, services);
  const createAppointment = useCreateAppointment();
  const { data: videoOffers } = usePublicVideoOffers();

  const bookingServices = React.useMemo(
    () =>
      services?.filter((s) =>
        isVideoMode ? isVideoConsultationService(s) : !isVideoConsultationService(s),
      ),
    [services, isVideoMode],
  );
  const selectedService = services?.find((s) => s.id === serviceId);
  const isHomeVisit = selectedService ? isHomeVisitService(selectedService) : false;

  React.useEffect(() => {
    if (isVideoMode && bookingServices && bookingServices.length === 1) {
      setServiceId((prev) => prev ?? bookingServices[0].id);
    }
  }, [isVideoMode, bookingServices]);

  // Prefill the contact fields from the signed-in patient's trusted profile.
  // A field is only filled once while it is still untouched — typing or
  // clearing it marks it as edited, so the profile never overwrites the user's
  // input and every field stays editable.
  React.useEffect(() => {
    if (profile?.full_name && !name && !nameTouched.current) setName(profile.full_name);
    if (profile?.phone && !phone && !phoneTouched.current) setPhone(profile.phone);
    if (user?.email && !email && !emailTouched.current) setEmail(user.email);
  }, [profile, user, name, phone, email]);

  // Weekdays that offer bookable times = regular weekly schedule + recurring
  // weekly extra slots (so a recurring slot on a normally-closed weekday still
  // opens that weekday in the calendar).
  const openDays = React.useMemo(
    () =>
      new Set([
        ...(availability?.map((a) => a.day_of_week) ?? []),
        ...(recurringAvailability?.map((r) => r.day_of_week) ?? []),
      ]),
    [availability, recurringAvailability],
  );

  // Calendar dates that have a one-time extra/custom slot (e.g. a special
  // Sunday clinic) — those stay bookable even when the weekday is closed.
  const customDates = React.useMemo(
    () => new Set(customAvailability?.map((c) => c.specific_date) ?? []),
    [customAvailability],
  );

  async function handleBook() {
    if (!serviceId || !date) return;
    if (!isHomeVisit && !time) return;
    if (!name.trim()) {
      setFormError("Please enter your name.");
      return;
    }
    if (!phone.trim() && !email.trim()) {
      setFormError("Please enter your phone number or email so we can send your Appointment ID.");
      return;
    }

    setFormError("");
    try {
      const result = await createAppointment.mutateAsync({
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim(),
        serviceId,
        date: format(date, "yyyy-MM-dd"),
        time: isHomeVisit ? undefined : time,
        notes:
          isHomeVisit && preferredTime.trim()
            ? `Preferred visit time: ${preferredTime.trim()}`
            : undefined,
      });

      if (result.error) {
        setFormError(result.error);
      } else {
        setAppointmentId(result.id);
        setAppointmentNo(result.appointmentNo);
        setNotifications(result.notifications);
        setChargedAmount(result.amount);
        setOfferTitle(result.offerTitle);
        setIsWaived(result.paymentStatus === "waived");
        setConfirmed(true);
        submittedRef.current = true;
        bookingDraft.clearDraft();
        trackAnalyticsEvent(AnalyticsEvents.bookingCompleted);
        trackAnalyticsEvent(AnalyticsEvents.appointmentCreated, {
          metadata: { service: selectedService?.name ?? "unknown" },
        });

        if (result.appointmentNo) {
          saveRecentAppointment({
            appointmentNo: result.appointmentNo,
            patientName: name.trim(),
            serviceName: selectedService?.name ?? "",
            date: format(date, "yyyy-MM-dd"),
            time: isHomeVisit ? null : (time ?? null),
            savedAt: new Date().toISOString(),
          });
        }
      }
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Booking failed. Please try again.");
    }
  }

  function reset() {
    setConfirmed(false);
    setServiceId(undefined);
    setDate(undefined);
    setTime(undefined);
    setPreferredTime("");
    setName("");
    setPhone("");
    setEmail("");
    setFormError("");
    setAppointmentId(null);
    setAppointmentNo(null);
    setNotifications([]);
    setChargedAmount(null);
    setOfferTitle(null);
    setIsWaived(false);
  }

  function clearBookingDraft() {
    bookingDraft.clearDraft();
    setServiceId(undefined);
    setDate(undefined);
    setTime(undefined);
    setPreferredTime("");
    setName("");
    setPhone("");
    setEmail("");
    setFormError("");
  }

  const bookingReady =
    confirmed && !!selectedService && !!date && (isVideoMode || isHomeVisit || !!time);

  const confirmationRef = useScrollToSuccess<HTMLDivElement>(bookingReady);

  return (
    <div className="min-h-screen bg-background">
      <Nav />
      <main className="px-4 py-10 md:px-8 md:py-14">
        <div className="mx-auto max-w-7xl">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="font-display text-3xl font-bold text-red-600">
                {isVideoMode ? "Book a Video Consultation" : "Book Your Appointment"}
              </h1>
              <p className="mt-1 text-[15px] leading-relaxed text-muted-foreground sm:text-sm">
                {isVideoMode
                  ? selectedService?.duration_minutes
                    ? `Pick a date and ${selectedService.duration_minutes}-minute slot for your online video consultation with Dr. Naseem Ahmed Khan.`
                    : "Pick a date for your online video consultation with Dr. Naseem Ahmed Khan."
                  : "Pick a date to see live available slots. Only open slots are shown."}
              </p>
            </div>
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-primary"
            >
              <ArrowLeft className="h-4 w-4" /> Back to Home
            </Link>
          </div>

          <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,420px)_1fr]">
            <div className="min-w-0 rounded-3xl border border-border bg-card p-5 shadow-soft md:p-6">
              <h2 className="font-display text-lg font-semibold text-primary">1. Choose Service</h2>
              <Select
                value={serviceId}
                onValueChange={(v) => {
                  setServiceId(v);
                  setTime(undefined);
                  setPreferredTime("");
                }}
                disabled={servicesLoading}
              >
                <SelectTrigger className="mt-3 min-h-11 w-full rounded-xl">
                  <SelectValue placeholder={servicesLoading ? "Loading..." : "Select Service"} />
                </SelectTrigger>
                <SelectContent>
                  {bookingServices?.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name}
                      {isHomeVisitService(s) ? ` — ${HOME_VISIT_FEE_LABEL}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <h2 className="mt-6 font-display text-lg font-semibold text-primary">
                2. Pick a Date
              </h2>
              <div className="mt-3 overflow-x-auto rounded-2xl border border-border bg-background p-2">
                <Calendar
                  mode="single"
                  selected={date}
                  onSelect={(d) => {
                    setDate(d);
                    setTime(undefined);
                  }}
                  disabled={(d) =>
                    isDateBeforeTodayClinic(d) ||
                    (!isHomeVisit && !openDays.has(d.getDay()) && !customDates.has(toClinicDate(d)))
                  }
                  initialFocus
                  className="mx-auto [--cell-size:1.75rem] min-[360px]:[--cell-size:2rem]"
                />
              </div>
              <p className="mt-3 text-[13px] text-muted-foreground sm:text-xs">
                {isHomeVisit
                  ? "Home visits are flexible — pick any future date and the doctor will confirm the time."
                  : "Greyed-out dates are closed or already fully booked."}
              </p>
            </div>

            <div
              ref={confirmationRef}
              className="min-w-0 rounded-3xl border border-border bg-card p-5 shadow-soft md:p-6"
            >
              {bookingDraft.restored && !bookingReady && (
                <div className="mb-5 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-primary/20 bg-primary/5 px-4 py-3">
                  <span className="flex items-center gap-2 text-[15px] font-medium text-foreground sm:text-sm">
                    <Save className="h-4 w-4 text-primary" />
                    We saved your unfinished booking.
                  </span>
                  <button
                    type="button"
                    onClick={clearBookingDraft}
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground sm:text-xs"
                  >
                    <X className="h-3.5 w-3.5" />
                    Clear draft
                  </button>
                </div>
              )}
              {isVideoMode && (
                <VideoOfferCards
                  offers={videoOffers ?? []}
                  basePrice={selectedService?.price}
                  className="mb-6"
                />
              )}
              {bookingReady ? (
                isVideoMode ? (
                  appointmentId && selectedService ? (
                    <VideoPaymentStep
                      appointmentId={appointmentId}
                      appointmentNo={appointmentNo}
                      amount={chargedAmount ?? selectedService.price}
                      offerTitle={offerTitle}
                      isWaived={isWaived}
                      date={date!}
                      time={time!}
                      patientName={name.trim()}
                      phone={phone.trim()}
                      email={email.trim()}
                      onClose={reset}
                    />
                  ) : null
                ) : (
                  <BookingConfirmation
                    serviceName={selectedService!.name}
                    patientName={name.trim()}
                    date={date!}
                    time={isHomeVisit ? null : (time ?? null)}
                    appointmentNo={appointmentNo}
                    notifications={notifications}
                    onClose={reset}
                  />
                )
              ) : (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <h2 className="font-display text-lg font-semibold text-primary">
                      {isHomeVisit ? "Visit Details" : "3. Available Slots"}
                    </h2>
                    {date && (
                      <span className="rounded-full bg-primary-soft px-3 py-1 text-xs font-medium text-primary">
                        {format(date, "EEEE, MMMM d, yyyy")}
                      </span>
                    )}
                  </div>

                  {isHomeVisit ? (
                    <div className="mt-6 rounded-2xl border border-border bg-background p-5">
                      <div className="flex items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
                          <Home className="h-5 w-5" />
                        </div>
                        <div>
                          <p className="text-[15px] font-semibold text-foreground sm:text-sm">
                            Flexible timing — the doctor confirms your visit time
                          </p>
                          <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground sm:text-xs">
                            Home visits have no fixed slots. After booking, Dr. Naseem will call you
                            to agree on the exact time and confirm the fee, which depends on the
                            time and distance.
                          </p>
                        </div>
                      </div>
                      <div className="mt-4">
                        <div className="mb-1.5 text-[13px] font-medium text-foreground sm:text-xs">
                          Preferred Time <span className="text-muted-foreground">(optional)</span>
                        </div>
                        <Input
                          value={preferredTime}
                          onChange={(e) => setPreferredTime(e.target.value)}
                          placeholder="e.g. around 5:00 PM"
                          className="h-11 rounded-xl"
                        />
                      </div>

                      <div className="mt-6 grid gap-3 sm:grid-cols-2">
                        <div>
                          <div className="mb-1.5 text-[13px] font-medium text-foreground sm:text-xs">
                            Your Name
                          </div>
                          <Input
                            value={name}
                            autoComplete="name"
                            onChange={(e) => {
                              nameTouched.current = true;
                              setName(e.target.value);
                            }}
                            placeholder="Full name"
                            className="h-11 rounded-xl"
                          />
                        </div>
                        <div>
                          <div className="mb-1.5 text-[13px] font-medium text-foreground sm:text-xs">
                            Phone Number <span className="text-muted-foreground">(optional)</span>
                          </div>
                          <Input
                            value={phone}
                            type="tel"
                            autoComplete="tel"
                            onChange={(e) => {
                              phoneTouched.current = true;
                              setPhone(e.target.value);
                            }}
                            placeholder="+92 3XX XXXXXXX"
                            className="h-11 rounded-xl"
                          />
                        </div>
                        <div>
                          <div className="mb-1.5 text-[13px] font-medium text-foreground sm:text-xs">
                            Email Address <span className="text-muted-foreground">(optional)</span>
                          </div>
                          <Input
                            type="email"
                            autoComplete="email"
                            value={email}
                            onChange={(e) => {
                              emailTouched.current = true;
                              setEmail(e.target.value);
                            }}
                            placeholder="you@example.com"
                            className="h-11 rounded-xl"
                          />
                        </div>
                        <p className="text-[13px] text-muted-foreground sm:col-span-2 sm:text-xs">
                          Provide at least one — we'll send your Appointment ID there.
                        </p>
                      </div>

                      {formError && (
                        <p className="mt-3 text-[15px] font-medium text-destructive sm:text-sm">
                          {formError}
                        </p>
                      )}

                      <Button
                        onClick={handleBook}
                        disabled={createAppointment.isPending}
                        className="mt-4 h-12 w-full rounded-xl"
                      >
                        {createAppointment.isPending ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" /> Booking...
                          </>
                        ) : (
                          <>
                            <Home className="h-4 w-4" /> Request Home Visit
                          </>
                        )}
                      </Button>
                    </div>
                  ) : !date ? (
                    <div className="mt-6 flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-background py-14 text-center">
                      <AlertTriangle className="h-10 w-10 text-muted-foreground" />
                      <p className="mt-3 max-w-xs text-[15px] text-muted-foreground sm:text-sm">
                        Select a date on the calendar to see the available time slots.
                      </p>
                    </div>
                  ) : slotsLoading ? (
                    <div className="mt-6 flex items-center justify-center gap-2 py-14 text-[15px] text-muted-foreground sm:text-sm">
                      <Loader2 className="h-5 w-5 animate-spin" /> Checking available slots...
                    </div>
                  ) : slots.length === 0 ? (
                    <Alert variant="destructive" className="mt-6">
                      <AlertTriangle className="h-4 w-4" />
                      <AlertTitle>Slot Not Available at the Moment</AlertTitle>
                      <AlertDescription>
                        No open slots remain for {format(date, "EEEE, MMMM d")}. Please choose
                        another date or contact the clinic for assistance.
                      </AlertDescription>
                    </Alert>
                  ) : (
                    <div className="mt-6">
                      <p className="text-[15px] text-muted-foreground sm:text-sm">
                        {slots.length} open slot{slots.length === 1 ? "" : "s"} available. Select a
                        time to book.
                      </p>
                      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
                        {slots.map((t) => (
                          <button
                            key={t}
                            type="button"
                            onClick={() => {
                              setTime(t);
                            }}
                            className={cn(
                              "flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-[15px] font-medium transition-colors sm:text-sm",
                              time === t
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border bg-background text-foreground hover:bg-muted",
                            )}
                          >
                            <Clock className="h-3.5 w-3.5" />
                            {formatTimeDisplay(t)}
                          </button>
                        ))}
                      </div>

                      {isVideoMode && selectedService && (
                        <div className="mt-4 flex items-center gap-2 rounded-xl border border-primary/30 bg-primary-soft px-4 py-3 text-[15px] sm:text-sm">
                          <Video className="h-4 w-4 text-primary" />
                          <span className="text-muted-foreground">
                            Online Video Consultation
                            {selectedService.duration_minutes
                              ? ` · ${selectedService.duration_minutes} min`
                              : ""}{" "}
                            ·{" "}
                            <span className="font-bold text-foreground">
                              Rs. {selectedService.price}
                            </span>{" "}
                            <span className="font-medium text-primary">prepaid</span>
                          </span>
                        </div>
                      )}

                      <div className="mt-6 grid gap-3 sm:grid-cols-2">
                        <div>
                          <div className="mb-1.5 text-[13px] font-medium text-foreground sm:text-xs">
                            Your Name
                          </div>
                          <Input
                            value={name}
                            autoComplete="name"
                            onChange={(e) => {
                              nameTouched.current = true;
                              setName(e.target.value);
                            }}
                            placeholder="Full name"
                            className="h-11 rounded-xl"
                          />
                        </div>
                        <div>
                          <div className="mb-1.5 text-[13px] font-medium text-foreground sm:text-xs">
                            Phone Number <span className="text-muted-foreground">(optional)</span>
                          </div>
                          <Input
                            value={phone}
                            type="tel"
                            autoComplete="tel"
                            onChange={(e) => {
                              phoneTouched.current = true;
                              setPhone(e.target.value);
                            }}
                            placeholder="+92 3XX XXXXXXX"
                            className="h-11 rounded-xl"
                          />
                        </div>
                        <div>
                          <div className="mb-1.5 text-[13px] font-medium text-foreground sm:text-xs">
                            Email Address <span className="text-muted-foreground">(optional)</span>
                          </div>
                          <Input
                            type="email"
                            autoComplete="email"
                            value={email}
                            onChange={(e) => {
                              emailTouched.current = true;
                              setEmail(e.target.value);
                            }}
                            placeholder="you@example.com"
                            className="h-11 rounded-xl"
                          />
                        </div>
                        <p className="text-[13px] text-muted-foreground sm:col-span-2 sm:text-xs">
                          Provide at least one — we'll send your Appointment ID there.
                        </p>
                      </div>

                      {formError && (
                        <p className="mt-3 text-[15px] font-medium text-destructive sm:text-sm">
                          {formError}
                        </p>
                      )}

                      <Button
                        onClick={handleBook}
                        disabled={!time || createAppointment.isPending}
                        className="mt-4 h-12 w-full rounded-xl"
                      >
                        {createAppointment.isPending ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" /> Booking...
                          </>
                        ) : (
                          <>
                            <CalendarClock className="h-4 w-4" />
                            {isVideoMode ? "Book Video Consultation" : "Book Appointment"}
                          </>
                        )}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
