/**
 * Prepaid video-consultation payments: the active payment methods list
 * (30-minute staleTime) plus submit-payment / submit-receipt mutations.
 *
 * Consumer: `components/site/VideoPaymentStep.tsx` (the step prepaid video
 * bookings must pass before a session is created). Data layer: `@/lib/payment`.
 *
 * Key note: ["payment-methods"] is read straight from the `payment_methods`
 * table with RLS, while `useAdmin.ts` keeps a separate
 * ["admin","payment-methods"] fed by a staff-only server function - the same
 * rows under two identities. `useVerifyVideoPayment` has no call sites.
 */
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  getActivePaymentMethods,
  submitVideoPayment,
  verifyVideoPayment,
  submitPaymentReceipt,
  type SubmitVideoPaymentInput,
  type VerifyVideoPaymentInput,
  type SubmitPaymentReceiptInput,
  type VideoPaymentVerification,
  type PaymentMethod,
} from "@/lib/payment";

export function usePaymentMethods() {
  return useQuery<PaymentMethod[]>({
    queryKey: ["payment-methods"],
    queryFn: getActivePaymentMethods,
    staleTime: 1000 * 60 * 30,
  });
}

export function useSubmitVideoPayment() {
  return useMutation({
    mutationFn: (input: SubmitVideoPaymentInput) => submitVideoPayment(input),
  });
}

export function useVerifyVideoPayment() {
  return useMutation({
    mutationFn: (
      input: VerifyVideoPaymentInput,
    ): Promise<{
      error: string | null;
      result: VideoPaymentVerification | null;
    }> => verifyVideoPayment(input),
  });
}

export function useSubmitPaymentReceipt() {
  return useMutation({
    mutationFn: (input: SubmitPaymentReceiptInput): Promise<{ error: string | null }> =>
      submitPaymentReceipt(input),
  });
}
