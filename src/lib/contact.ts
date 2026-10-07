/**
 * The clinic's single source of truth for contact details.
 *
 * Format notes — keep them distinct:
 *  - `PHONE`: human display, spaces and `+92`;
 *  - `PHONE_TEL`: `tel:`-scheme digits (+ only);
 *  - `WHATSAPP_NUMBER`: `wa.me` form — country code AND digits, NO `+` and
 *    NO spaces. This is the PATIENT-FACING number the assistant references
 *    in replies and the site surfaces for click-to-chat; the server's own
 *    outgoing template sender uses a separate WhatsApp Business number from
 *    env, not this constant;
 *  - `EMAIL`: surfaced by the UI (footer / contact / location sections) and
 *    referenced by the assistant's system prompt.
 */
export const PHONE = "+92 315 2968384";
export const PHONE_TEL = "+923152968384";
export const WHATSAPP_NUMBER = "923152968384";
export const EMAIL = "rahatphysio9@gmail.com";

export function whatsappUrl(message: string): string {
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}

export const telUrl = `tel:${PHONE_TEL}`;
