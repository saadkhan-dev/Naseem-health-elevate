/**
 * Route-aware visibility for the floating WhatsApp / Naseem AI controls.
 *
 * Consumers: `components/landing/FloatingDock.tsx`,
 * `components/chat/AssistantChat.tsx`, `components/chat/FloatingRestore.tsx`,
 * `components/site/SiteFooter.tsx` and `components/site/SignInBlink.tsx`
 * (usually paired with `useFloatingDismiss`).
 *
 * Pure selector over the current router location — no subscriptions, timers
 * or side effects. The full visibility rules are documented above
 * `HIDDEN_ROUTE_PREFIXES`.
 */
import { useLocation } from "@tanstack/react-router";

/**
 * Centralized, route-aware visibility for the floating WhatsApp / Naseem AI
 * assistant controls.
 *
 * The controls are shown on the public website (homepage and normal landing
 * sections) and hidden on functional/application pages where the user is
 * performing an important focused task and floating buttons would cover the
 * interface — user dashboard, video consultation / call, checkout, cart and
 * other application workflows.
 *
 * Visibility depends ONLY on the current route — never on scroll position —
 * so the buttons stay available while scrolling through public pages.
 *
 * Returns `{ hidden }`:
 *   - `hidden`: true when the current route is an application page, false on
 *     public pages. Consumers fade the controls out (pointer-events: none).
 */
const HIDDEN_ROUTE_PREFIXES = [
  "/admin",
  "/patient",
  "/video",
  "/cart",
  "/checkout",
  "/reset-password",
];

function isFocusedAppRoute(pathname: string): boolean {
  return HIDDEN_ROUTE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Current-route visibility for the floating controls.
 *
 * @returns `{ hidden: true }` on application routes (`/admin`, `/patient`,
 * `/video`, `/cart`, `/checkout`, `/reset-password` and their children).
 *   Consumers then hide themselves: fade with `opacity-0 pointer-events-none`
 *   (chat button, footer WhatsApp), disable the dock, or render nothing.
 */
export function useFloatingControls(): { hidden: boolean } {
  const location = useLocation();
  return { hidden: isFocusedAppRoute(location.pathname) };
}
