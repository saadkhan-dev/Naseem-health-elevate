/**
 * Patient / public authentication state (Supabase Auth, PUBLIC client).
 *
 * Consumers: `routes/__root.tsx` mounts `AuthProvider` ONCE around the entire
 * app; `useAuth()` is read by `components/site/Nav.tsx`, the auth forms/modal,
 * `booking.tsx`, `checkout.tsx`, `appointment-status.tsx`, `video_.$vcNo.chat.tsx`
 * and every `patient.*` route.
 *
 * Key deps: the anon `supabase` client (`@/lib/supabase`, storage key
 * `sb-<project>-public-auth-token`) and the auth helpers in `@/lib/auth`.
 *
 * Warning: PATIENT session only — the staff session lives on a separate client
 * (`useStaffAuth.tsx`) and can never leak in here. All state is client-side
 * (nothing is read during SSR), and the auth listener is unsubscribed on
 * unmount, so mounting this provider twice would double-fetch profiles.
 */
import { createContext, useContext, useEffect, useState, useCallback, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { AnalyticsEvents, trackAnalyticsEvent } from "@/lib/analytics";
import {
  signUp,
  signIn,
  signOut,
  resendSignupConfirmation,
  getProfile,
  type Profile,
  type Role,
} from "@/lib/auth";

interface AuthState {
  user: User | null;
  profile: Profile | null;
  session: Session | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<{ error: string | null; role: Role | null }>;
  register: (
    email: string,
    password: string,
    name: string,
    phone: string,
    gender?: string,
  ) => Promise<string | null>;
  /** Re-send the sign-up confirmation email. Returns a user-facing error or null. */
  resendConfirmation: (email: string) => Promise<string | null>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<Profile | null>;
}

const AuthContext = createContext<AuthState>({
  user: null,
  profile: null,
  session: null,
  loading: true,
  login: async () => ({ error: null, role: null }),
  register: async () => null,
  resendConfirmation: async () => null,
  logout: async () => {},
  refreshProfile: async () => null,
});

/**
 * Public / patient authentication state. Reads the PUBLIC Supabase client
 * (`sb-<project>-public-auth-token` storage key) only — the Admin Panel session
 * lives in a separate staff client and can never leak into this context.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        getProfile(supabase, session.user.id).then(setProfile);
      }
      setLoading(false);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        getProfile(supabase, session.user.id).then(setProfile);
      } else {
        setProfile(null);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const result = await signIn(email, password);
    if (result.error || !result.user) {
      return { error: result.error, role: null };
    }
    const p = await getProfile(supabase, result.user.id);
    setProfile(p);
    trackAnalyticsEvent(AnalyticsEvents.login);
    return { error: null, role: p?.role ?? "patient" };
  }, []);

  const register = useCallback(
    async (email: string, password: string, name: string, phone: string, gender?: string) => {
      const result = await signUp(email, password, name, phone, gender);
      if (!result.error) trackAnalyticsEvent(AnalyticsEvents.signup);
      return result.error;
    },
    [],
  );

  const resendConfirmation = useCallback(async (email: string) => {
    const result = await resendSignupConfirmation(email);
    return result.error;
  }, []);

  const logout = useCallback(async () => {
    await signOut();
    setUser(null);
    setProfile(null);
    setSession(null);
  }, []);

  const refreshProfile = useCallback(async () => {
    if (!user) return null;
    const p = await getProfile(supabase, user.id);
    setProfile(p);
    return p;
  }, [user]);

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        session,
        loading,
        login,
        register,
        resendConfirmation,
        logout,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

/**
 * Read the patient auth state and actions. Outside an `AuthProvider` it returns
 * the inert defaults from the context (so `loading` stays `true` forever) —
 * components must be rendered inside the provider mounted in `__root.tsx`.
 */
export function useAuth() {
  return useContext(AuthContext);
}
