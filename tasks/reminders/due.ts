/**
 * Nitro scheduled task — task id "reminders:due" (tasks/reminders/due.ts).
 *
 * nitro.config.ts registers it under `scheduledTasks: { "* * * * *": "reminders:due" }`,
 * so the Worker's scheduled event fires it every minute (scanDirs: ["./"] is
 * what lets Nitro see this top-level tasks/ folder). The run() body is a thin
 * wrapper: it delegates the whole reminder pipeline — candidate selection,
 * atomic claiming and WhatsApp/SMS/email sending — to
 * sendDueAppointmentReminders() in src/lib/server/reminders.ts, using the
 * service-role client from src/lib/server/supabase-admin.ts. No HTTP route
 * exposes this task.
 */
import type { Task } from "nitro/types";
import { getSupabaseAdmin } from "@/lib/server/supabase-admin";
import { sendDueAppointmentReminders } from "@/lib/server/reminders";

/**
 * Scheduled Cloudflare Cron Trigger that sends every due appointment reminder
 * at most once.
 *
 * Runs every minute (see `scheduledTasks` in `nitro.config.ts`). The engine
 * is idempotent — each reminder is claimed atomically (`scheduled` →
 * `processing`) so concurrent/overlapping invocations cannot double-send, and
 * stale `processing` claims are recovered after 15 minutes.
 *
 * This task is executed only by the Worker `scheduled` event (there is no
 * public HTTP endpoint for it) or through Nitro's dev-only `/_nitro/tasks`
 * routes. No appointment data is ever logged.
 */
const remindersDueTask: Task = {
  meta: {
    name: "reminders:due",
    description: "Send due appointment reminders exactly once.",
  },
  run: async () => {
    try {
      const result = await sendDueAppointmentReminders(getSupabaseAdmin());
      return { result };
    } catch (error) {
      // Fail safely: never crash the cron tick, never log appointment data.

      console.error(
        "[reminders:due] run failed; reminders will be re-attempted next tick.",
        error instanceof Error ? error.message : "unknown error",
      );
      return { result: { processed: 0, sent: 0, failed: 0 } };
    }
  },
};

export default remindersDueTask;
