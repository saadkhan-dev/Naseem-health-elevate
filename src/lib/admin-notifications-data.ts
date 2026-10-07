import {
  adminGetMyNotifications,
  adminMarkNotificationRead,
  adminMarkAllNotificationsRead,
} from "@/lib/actions.functions";

/**
 * Admin in-app notification centre (the bell / dropdown) — three thin
 * wrappers over the `admin*` server functions in `actions.functions.ts`.
 *
 * Scope: every call runs through `adminMiddleware` and is filtered to rows
 * addressed to the caller (`recipient_id` = their admin user) plus broadcasts
 * (`recipient_id IS NULL`); reads return the newest 100 rows. Reading and
 * marking happen on the server, so one admin can never mark another's
 * notification read from here.
 *
 * Row type: `AdminNotification` maps `admin_notifications`
 * (written by `server/patient-notifications.ts` helpers).
 * Consumer: `hooks/queries/useAdminNotifications.ts`.
 */

export interface AdminNotification {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  recipient_id: string | null;
  read_at: string | null;
  created_at: string;
}

export async function getAdminNotifications(): Promise<AdminNotification[]> {
  const result = await adminGetMyNotifications({ data: undefined });
  return result.notifications ?? [];
}

export async function markAdminNotificationRead(id: string): Promise<{ error: string | null }> {
  return adminMarkNotificationRead({ data: { id } });
}

export async function markAllAdminNotificationsRead(): Promise<{ error: string | null }> {
  return adminMarkAllNotificationsRead({ data: undefined });
}
