import {
  getPublicFaqs,
  getPublicDoctorProfile,
  submitSupportMessage,
  submitReview,
  placeOrder,
  searchSiteContent,
} from "@/lib/actions.functions";
import { FALLBACK_DOCTOR_PROFILE } from "@/lib/fallback-content";

/**
 * Public site extras — FAQs, doctor profile, support/review/order
 * submission and the header search — all thin wrappers over the PUBLIC
 * server functions in `src/lib/actions.functions.ts` (no session needed).
 *
 * `getDoctorProfile` is the only read with a fallback: when the database is
 * unreachable or the profile row is missing it returns the snapshot from
 * `fallback-content.ts`, so the About section is never blank. The write
 * helpers (`sendSupportMessage`, `sendReview`, `submitOrder`) do nothing but
 * forward — validation, notifications and (for orders) stock/pricing checks
 * all happen server-side.
 *
 * Consumers: `hooks/queries/useSiteExtra.ts`, `routes/admin.faq.tsx`,
 * plus the landing/footer/support forms.
 */

export interface Faq {
  id: string;
  category: string;
  question: string;
  answer: string;
  sort_order?: number;
  is_active?: boolean;
}

export interface DoctorProfile {
  id: number;
  full_name: string;
  title: string;
  tagline: string;
  bio: string;
  credentials: string;
  education: string;
  experience_years: number;
  languages: string;
  specialties: string;
  photo_url: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  social_links: Record<string, string>;
  is_active: boolean;
  updated_at: string;
}

export interface SearchGroup {
  title: string;
  items: Array<{
    id: string;
    label: string;
    description: string;
    href: string;
  }>;
}

export async function getFaqs(): Promise<Faq[]> {
  const result = await getPublicFaqs({ data: undefined });
  return (result.faqs ?? []) as Faq[];
}

export async function getDoctorProfile(): Promise<DoctorProfile | null> {
  try {
    const result = await getPublicDoctorProfile({ data: undefined });
    const profile = result.profile as DoctorProfile | null | undefined;
    if (profile) return profile;
  } catch {
    // ignore — fall through to snapshot below
  }
  // Database not connected / profile row missing → use the live site's record.
  return FALLBACK_DOCTOR_PROFILE;
}

export async function sendSupportMessage(data: {
  name: string;
  email?: string;
  phone?: string;
  subject?: string;
  message: string;
}): Promise<{ error: string | null }> {
  return submitSupportMessage({ data });
}

export async function sendReview(data: {
  name: string;
  rating: number;
  text: string;
}): Promise<{ error: string | null }> {
  return submitReview({ data });
}

export async function submitOrder(data: {
  items: Array<{ productId: string; quantity: number }>;
  name: string;
  phone: string;
  email?: string;
  address: string;
  notes?: string;
}): Promise<{
  error: string | null;
  orderNo?: string | null;
  orderId?: string | null;
  total?: number | null;
}> {
  return placeOrder({ data });
}

export async function searchSiteContentPublic(q: string): Promise<SearchGroup[]> {
  const result = await searchSiteContent({ data: { q } });
  return (result.groups ?? []) as SearchGroup[];
}
