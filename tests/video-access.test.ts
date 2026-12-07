import { describe, expect, it } from "bun:test";
import {
  authorizeVideoPaymentAccess,
  clinicDateTimeToUtcMs,
  evaluateVideoJoinWindow,
  isAppointmentOwner,
  matchesBookingContact,
  normalizeEmail,
  normalizePhone,
  VIDEO_JOIN_CLOSE_AFTER_MS,
  VIDEO_JOIN_OPEN_BEFORE_MS,
} from "@/lib/server/video-access";

describe("normalize helpers", () => {
  it("strips phone formatting", () => {
    expect(normalizePhone("0300-123 4567")).toBe("03001234567");
    expect(normalizePhone(null)).toBe("");
  });

  it("lower-cases and trims email", () => {
    expect(normalizeEmail("  Pat@Example.COM ")).toBe("pat@example.com");
  });
});

describe("ownership / contact authorization", () => {
  const claimed = { patient_id: "user-1", patient_phone: "03001234567", patient_email: "a@b.com" };

  it("accepts the owning signed-in user", () => {
    expect(isAppointmentOwner(claimed, "user-1")).toBe(true);
    expect(authorizeVideoPaymentAccess(claimed, { userId: "user-1" })).toBe("owner");
  });

  it("rejects a different signed-in user even with the right contact", () => {
    expect(
      authorizeVideoPaymentAccess(claimed, {
        userId: "user-2",
        phone: claimed.patient_phone,
        email: claimed.patient_email,
      }),
    ).toBe("denied");
  });

  it("matches the booking contact but still denies a guest on a claimed appointment", () => {
    expect(matchesBookingContact(claimed, { phone: "0300 1234567" })).toBe(true);
    expect(matchesBookingContact(claimed, { email: "A@B.COM" })).toBe(true);
    // A claimed appointment (patient_id set) must NOT be authorized by contact
    // details alone when no authenticated userId is supplied — only the owner
    // (or staff) may act on it. This prevents one patient from modifying
    // another patient's payment via a leaked phone/email.
    expect(authorizeVideoPaymentAccess(claimed, { phone: "0300 1234567" })).toBe("denied");
    expect(authorizeVideoPaymentAccess(claimed, { email: "a@b.com" })).toBe("denied");
  });

  it("rejects a guest with the wrong contact", () => {
    expect(authorizeVideoPaymentAccess(claimed, { phone: "03119999999" })).toBe("denied");
    expect(authorizeVideoPaymentAccess(claimed, {})).toBe("denied");
  });

  it("lets an unclaimed appointment be proven by contact", () => {
    const unclaimed = { patient_id: null, patient_phone: "03001234567", patient_email: null };
    expect(
      authorizeVideoPaymentAccess(unclaimed, {
        userId: "user-9",
        phone: "03001234567",
      }),
    ).toBe("contact");
  });
});

describe("clinic time conversion", () => {
  it("treats clinic time as UTC+5", () => {
    // 2026-06-15 10:00 Asia/Karachi == 2026-06-15 05:00 UTC
    expect(clinicDateTimeToUtcMs("2026-06-15", "10:00")).toBe(Date.UTC(2026, 5, 15, 5, 0, 0));
  });

  it("rejects malformed or out-of-range values", () => {
    expect(clinicDateTimeToUtcMs(null, "10:00")).toBeNull();
    expect(clinicDateTimeToUtcMs("2026-13-01", "10:00")).toBeNull();
    expect(clinicDateTimeToUtcMs("2026-06-15", "25:00")).toBeNull();
    expect(clinicDateTimeToUtcMs("not-a-date", "10:00")).toBeNull();
  });
});

describe("consultation join window", () => {
  const start = Date.UTC(2026, 5, 15, 5, 0, 0); // 10:00 Karachi

  it("rejects before the 15-minute opening", () => {
    const result = evaluateVideoJoinWindow({
      date: "2026-06-15",
      time: "10:00",
      durationMinutes: 20,
      nowMs: start - VIDEO_JOIN_OPEN_BEFORE_MS - 1,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("not_yet");
  });

  it("allows from 15 minutes before until 30 minutes after the end", () => {
    expect(
      evaluateVideoJoinWindow({
        date: "2026-06-15",
        time: "10:00",
        durationMinutes: 20,
        nowMs: start - VIDEO_JOIN_OPEN_BEFORE_MS,
      }).allowed,
    ).toBe(true);

    const end = start + 20 * 60_000 + VIDEO_JOIN_CLOSE_AFTER_MS;
    expect(
      evaluateVideoJoinWindow({
        date: "2026-06-15",
        time: "10:00",
        durationMinutes: 20,
        nowMs: end,
      }).allowed,
    ).toBe(true);
  });

  it("rejects after the window closes", () => {
    const result = evaluateVideoJoinWindow({
      date: "2026-06-15",
      time: "10:00",
      durationMinutes: 20,
      nowMs: start + 20 * 60_000 + VIDEO_JOIN_CLOSE_AFTER_MS + 1,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("ended");
  });

  it("rejects when the scheduled time is missing", () => {
    expect(
      evaluateVideoJoinWindow({
        date: "2026-06-15",
        time: null,
        durationMinutes: 20,
        nowMs: start,
      }),
    ).toEqual({ allowed: false, reason: "scheduled_time_missing" });
  });
});
