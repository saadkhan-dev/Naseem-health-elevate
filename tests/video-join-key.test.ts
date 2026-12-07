import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  buildVideoJoinLink,
  computeVideoJoinKey,
  safeComputeVideoJoinKey,
  verifyVideoJoinKey,
} from "@/lib/server/video-join-key";
import { generateVideoConsultationNo } from "@/lib/ids";

const ORIGINAL_SECRET = process.env.VIDEO_JOIN_SECRET;

beforeAll(() => {
  process.env.VIDEO_JOIN_SECRET = "unit-test-join-secret";
});

afterAll(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.VIDEO_JOIN_SECRET;
  else process.env.VIDEO_JOIN_SECRET = ORIGINAL_SECRET;
});

describe("video join key", () => {
  it("is deterministic and bound to the code + appointment", async () => {
    const key = await computeVideoJoinKey("VC-7Q4M2K9XZP", "appt-1");
    expect(key).toBe(await computeVideoJoinKey("VC-7Q4M2K9XZP", "appt-1"));
    expect(key).not.toBe(await computeVideoJoinKey("VC-7Q4M2K9XZP", "appt-2"));
    expect(key).not.toBe(await computeVideoJoinKey("VC-0000000000", "appt-1"));
    expect(key).toMatch(/^[A-Za-z0-9_-]{20}$/);
  });

  it("verifies only the correct key and never throws", async () => {
    const key = await computeVideoJoinKey("VC-7Q4M2K9XZP", "appt-1");
    expect(await verifyVideoJoinKey(key, "VC-7Q4M2K9XZP", "appt-1")).toBe(true);
    expect(await verifyVideoJoinKey(`${key}x`, "VC-7Q4M2K9XZP", "appt-1")).toBe(false);
    expect(await verifyVideoJoinKey(key, "VC-7Q4M2K9XZP", "appt-2")).toBe(false);
    expect(await verifyVideoJoinKey(null, "VC-7Q4M2K9XZP", "appt-1")).toBe(false);
  });

  it("safe/keyed link builders agree", async () => {
    const key = await safeComputeVideoJoinKey("VC-7Q4M2K9XZP", "appt-1");
    expect(key).toBeTruthy();
    const link = await buildVideoJoinLink("https://clinic.example", "VC-7Q4M2K9XZP", "appt-1");
    expect(link).toBe(`https://clinic.example/video/VC-7Q4M2K9XZP?k=${key}`);
  });
});

describe("video consultation codes", () => {
  it("are 10 base32 characters with VC prefix", () => {
    for (let i = 0; i < 200; i++) {
      expect(generateVideoConsultationNo()).toMatch(/^VC-[0-9A-HJKMNP-TV-Z]{10}$/);
    }
  });

  it("do not collide across a sample", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i++) seen.add(generateVideoConsultationNo());
    expect(seen.size).toBe(5000);
  });
});
