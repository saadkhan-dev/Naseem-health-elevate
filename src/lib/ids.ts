/**
 * Short, human-friendly patient-facing identifiers.
 *
 * The internal database primary keys (UUIDs) stay unchanged and keep driving
 * all relationships. These short codes are separate, patient-facing numbers
 * that are easy to read aloud, copy and type. Uniqueness is guaranteed at the
 * database level by a unique index on each column (see
 * `supabase/short-patient-ids.sql`); the server retries with a fresh code when
 * a collision is reported.
 *
 * Appointment and order codes are purely NUMERIC (6 digits, first digit 1-9) so
 * patients never confuse letters (I / L / O / 1). Video consultation codes are
 * deliberately different: they are the credential for a joinable room, so a
 * 6-digit code would be guessable. They use 10 Crockford-base32 characters
 * (~50 bits, generated with `crypto.getRandomValues`) instead.
 */

const DIGIT_LENGTH = 6;

function randomNumericCode(): string {
  // First digit 1-9 (never a leading zero); remaining digits 0-9.
  let code = String(Math.floor(Math.random() * 9) + 1);
  for (let i = 1; i < DIGIT_LENGTH; i++) {
    code += String(Math.floor(Math.random() * 10));
  }
  return code;
}

/** Patient-facing appointment number, e.g. "APT-482193". */
export function generateAppointmentNo(): string {
  return `APT-${randomNumericCode()}`;
}

/**
 * Crockford base32 alphabet (no I, L, O or U). 32 symbols means a random byte
 * maps uniformly via `% 32` — no modulo bias.
 */
const VC_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const VC_CODE_LENGTH = 10;

/**
 * Patient-facing video consultation code, e.g. "VC-7Q4M2K9XZP".
 *
 * This code is used as a URL credential, so it must not be brute-forceable:
 * 10 chars × log2(32) = 50 bits of entropy, and the database unique index
 * plus server retry resolves the (astronomically rare) collision.
 */
export function generateVideoConsultationNo(): string {
  const bytes = new Uint8Array(VC_CODE_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < bytes.length; i++) code += VC_CODE_ALPHABET[bytes[i] % 32];
  return `VC-${code}`;
}

/** Patient-facing order number, e.g. "ORD-482193". */
export function generateOrderNo(): string {
  return `ORD-${randomNumericCode()}`;
}
