/**
 * Viewport breakpoint hook: `true` below 768px, live-updated on resize.
 *
 * Consumers: `components/ui/sidebar.tsx` (mobile drawer vs desktop rail) and
 * `components/notifications/NotificationBell.tsx` (full-screen Sheet vs
 * Popover). Returns `false` on the server and on the first client render,
 * then flips in an effect — hydration stays consistent, but consumers must
 * tolerate one frame of `false`.
 */
import * as React from "react";

const MOBILE_BREAKPOINT = 768;

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined);

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    };
    mql.addEventListener("change", onChange);
    setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return !!isMobile;
}
