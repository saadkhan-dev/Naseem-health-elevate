/**
 * Public site extras: FAQs, doctor profile, support messages and reviews,
 * plus the order placement and site search helpers.
 *
 * Consumers: `routes/faq.tsx` (useFaqs), `routes/about.tsx` (useDoctorProfile),
 * `routes/support.tsx` and `components/site/ReviewsSection.tsx`
 * (useSubmitReview). Data layer: `@/lib/site-extra` (+ `@/lib/fallback-content`).
 *
 * These keys are the PUBLIC twins of the admin ones: `useAdminExtra.ts`
 * invalidates ["faqs","public"] / ["doctor-profile","public"] after each edit,
 * and a submitted support message invalidates the admin inbox
 * ["support","admin"]. Two exports are currently unused: `usePlaceOrder`
 * (checkout calls `placeOrder` from `@/lib/admin-data`) and `useSearch`
 * (route code reads search params with TanStack's `Route.useSearch()`).
 */
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getFaqs,
  getDoctorProfile,
  sendSupportMessage,
  sendReview,
  submitOrder,
  searchSiteContentPublic,
  type Faq,
  type DoctorProfile,
  type SearchGroup,
} from "@/lib/site-extra";
import { FALLBACK_DOCTOR_PROFILE } from "@/lib/fallback-content";

export function useFaqs() {
  return useQuery<Faq[]>({
    queryKey: ["faqs", "public"],
    queryFn: getFaqs,
    staleTime: 1000 * 60 * 10,
  });
}

export function useDoctorProfile() {
  return useQuery<DoctorProfile | null>({
    queryKey: ["doctor-profile", "public"],
    queryFn: getDoctorProfile,
    staleTime: 1000 * 60 * 10,
  });
}

export function useSubmitSupportMessage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: sendSupportMessage,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["support", "admin"] }),
  });
}

export function useSubmitReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: sendReview,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["reviews"] }),
  });
}

export function usePlaceOrder() {
  return useMutation({ mutationFn: submitOrder });
}

export function useSearch(q: string) {
  return useQuery<SearchGroup[]>({
    queryKey: ["search", q],
    queryFn: () => searchSiteContentPublic(q),
    enabled: q.trim().length >= 2,
    staleTime: 1000 * 60,
  });
}
