/**
 * TanStack Router root route — the shell every page renders through.
 *
 * Guard model: NONE here. Authorization is delegated to the child layouts —
 * src/routes/admin.tsx hard-redirects non-admin/doctor staff to /admin/login,
 * src/routes/patient.tsx is a soft gate (sign-in card + AuthModal, no redirect),
 * everything else is public. The video routes verify the short VC code on the
 * server instead (see src/routes/video.$vcNo.tsx).
 *
 * What this file wires up:
 *  - RootShell: the <html>/<HeadContent>/<Scripts> document shell (SSR).
 *  - RootComponent: QueryClientProvider -> StaffAuthProvider (staff client)
 *    -> AuthProvider (public client) -> <Outlet/>, plus the Toaster.
 *  - Widgets: PublicContentRealtime mounts everywhere (public supabase
 *    client), while SiteTracking, PatientRealtimeSync, AssistantChat,
 *    FloatingRestore, PatientNotificationsRealtime and SignInBlink render
 *    only outside /admin/* so the staff panel stays clean — admin.tsx mounts
 *    its own SiteTracking + AdminRealtimeSync on the staff client instead.
 *  - Site-wide head meta (SEO/OG/Twitter) + font/stylesheet/preconnect links,
 *    and the 404 / error components.
 *
 * Related: src/hooks/useAuth.tsx, src/hooks/useStaffAuth.tsx,
 * src/hooks/useRealtimeSync.ts, src/hooks/useSiteTracking.ts,
 * src/components/chat/AssistantChat.tsx, src/components/site/SignInBlink.tsx.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useLocation,
  useRouter,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";

import { AuthProvider } from "@/hooks/useAuth";
import { StaffAuthProvider } from "@/hooks/useStaffAuth";
import { AssistantChat } from "@/components/chat/AssistantChat";
import { FloatingRestore } from "@/components/chat/FloatingRestore";
import { PatientNotificationsRealtime } from "@/components/notifications/PatientNotificationsRealtime";
import { SignInBlink } from "@/components/site/SignInBlink";
import { Toaster } from "@/components/ui/sonner";
import { useAuth } from "@/hooks/useAuth";
import { PublicContentRealtime, PatientRealtimeSync } from "@/hooks/useRealtimeSync";
import { SiteTracking } from "@/hooks/useSiteTracking";
import { supabase } from "@/lib/supabase";
import appCss from "../styles.css?url";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: Error; reset: () => void }) {
  console.error(error);
  const router = useRouter();

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          This page didn't load
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Try again
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

function getSupabasePreconnectOrigin(configuredUrl: string | undefined): string | undefined {
  const configured = configuredUrl?.trim();
  if (!configured) return undefined;

  try {
    const url = new URL(configured);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => {
    const supabasePreconnectOrigin = getSupabasePreconnectOrigin(import.meta.env.VITE_SUPABASE_URL);

    return {
      meta: [
        { charSet: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
        { title: "Rahat Homeo Physio Clinic | Homeopathic & Physiotherapy Care in Karachi" },
        {
          name: "description",
          content:
            "Rahat Homeo Physio Clinic in Karachi — homeopathic and physiotherapy care by Dr. Naseem Ahmed Khan. Book appointments, video consultations and personalized treatment online.",
        },
        { name: "author", content: "Dr. Naseem Ahmed Khan" },
        {
          property: "og:title",
          content: "Rahat Homeo Physio Clinic | Homeopathic & Physiotherapy Care in Karachi",
        },
        {
          property: "og:description",
          content:
            "Rahat Homeo Physio Clinic in Karachi — homeopathic and physiotherapy care by Dr. Naseem Ahmed Khan. Book appointments, video consultations and personalized treatment online.",
        },
        { property: "og:type", content: "website" },
        { name: "twitter:card", content: "summary_large_image" },
        { name: "twitter:title", content: "Rahat Homeo Physio Clinic | Karachi" },
        {
          name: "twitter:description",
          content:
            "Homeopathic and physiotherapy care in Karachi by Dr. Naseem Ahmed Khan. Book appointments and video consultations online.",
        },
        {
          property: "og:image",
          content:
            "https://pub-bb2e103a32db4e198524a2e9ed8f35b4.r2.dev/da57ff1a-e539-427e-b4c0-c2a330af8d82/id-preview-d10c1851--1d6cbc0f-23d1-4b78-a45c-0fb08f64101c.lovable.app-1779360429763.png",
        },
        {
          name: "twitter:image",
          content:
            "https://pub-bb2e103a32db4e198524a2e9ed8f35b4.r2.dev/da57ff1a-e539-427e-b4c0-c2a330af8d82/id-preview-d10c1851--1d6cbc0f-23d1-4b78-a45c-0fb08f64101c.lovable.app-1779360429763.png",
        },
      ],
      links: [
        { rel: "stylesheet", href: appCss },
        { rel: "preconnect", href: "https://fonts.googleapis.com" },
        { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
        ...(supabasePreconnectOrigin
          ? [
              {
                rel: "preconnect" as const,
                href: supabasePreconnectOrigin,
                crossOrigin: "anonymous" as const,
              },
            ]
          : []),
        {
          rel: "dns-prefetch",
          href: "https://pub-bb2e103a32db4e198524a2e9ed8f35b4.r2.dev",
        },
        {
          rel: "stylesheet",
          href: "https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Fraunces:ital,wght@0,500;0,600;0,700;1,500&family=Instrument+Serif:ital@0;1&display=swap",
        },
        { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      ],
    };
  },
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const location = useLocation();
  const isAdminRoute = location.pathname.startsWith("/admin");

  return (
    <QueryClientProvider client={queryClient}>
      <StaffAuthProvider>
        <AuthProvider>
          <Outlet />
          <Toaster />
          <PublicContentRealtime client={supabase} />
          {!isAdminRoute && (
            <>
              <SiteTracking client={supabase} />
              <PatientRealtimeSync client={supabase} />
            </>
          )}
          {!isAdminRoute && <AssistantChat />}
          {!isAdminRoute && <FloatingRestore />}
          {!isAdminRoute && <PatientNotificationsRealtime />}
          {!isAdminRoute && <SignInBlink />}
        </AuthProvider>
      </StaffAuthProvider>
    </QueryClientProvider>
  );
}
