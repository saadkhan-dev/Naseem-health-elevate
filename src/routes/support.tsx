import { useState } from "react";
import { getPublicSiteUrl } from "@/lib/site-url";
import { createFileRoute } from "@tanstack/react-router";
import { Loader2, MessageSquare, CheckCircle2, Save, X } from "lucide-react";
import { Nav } from "@/components/site/Nav";
import { SiteFooter } from "@/components/site/SiteFooter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useSubmitSupportMessage } from "@/hooks/queries/useSiteExtra";
import { useFormDraft } from "@/hooks/useFormDraft";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";

export const Route = createFileRoute("/support")({
  head: () => {
    const canonical = getPublicSiteUrl("/support");
    return {
      meta: [
        { title: "Contact & Support | Rahat Homeo Physio Clinic Karachi" },
        {
          name: "description",
          content:
            "Get in touch with Rahat Homeo Physio Clinic in Karachi for appointments, orders, video consultations or any questions.",
        },
      ],
      links: canonical ? [{ rel: "canonical", href: canonical }] : [],
    };
  },
  component: SupportPage,
});

const empty = { name: "", email: "", phone: "", subject: "", message: "" };

function SupportPage() {
  const draft = useFormDraft("support:public", empty);
  const form = draft.value;
  const setForm = draft.update;
  const [formError, setFormError] = useState("");
  const [done, setDone] = useState(false);
  const submit = useSubmitSupportMessage();
  useUnsavedChangesGuard(draft.dirty && !done);

  async function handleSubmit() {
    if (submit.isPending) return;
    setFormError("");
    if (!form.name.trim()) {
      setFormError("Please enter your name.");
      return;
    }
    if (form.message.trim().length < 10) {
      setFormError("Please describe your question (at least 10 characters).");
      return;
    }
    try {
      const result = await submit.mutateAsync(form);
      if (result.error) {
        setFormError(result.error);
      } else {
        draft.clearDraft();
        setDone(true);
      }
    } catch {
      setFormError("Something went wrong. Please try again.");
    }
  }

  return (
    <div className="min-h-screen bg-background">
      <Nav />
      <main className="px-4 py-12 md:px-8">
        <div className="mx-auto max-w-xl">
          <div className="flex items-center gap-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <MessageSquare className="h-6 w-6" />
            </div>
            <div>
              <h1 className="font-display text-3xl font-bold text-foreground">Contact & Support</h1>
              <p className="mt-1 text-[15px] text-muted-foreground sm:text-sm">
                Send us a message and we'll get back to you
              </p>
            </div>
          </div>

          {done ? (
            <div className="mt-8 flex flex-col items-center gap-3 rounded-3xl border border-green-200 bg-green-50 p-10 text-center">
              <CheckCircle2 className="h-10 w-10 text-green-600" />
              <p className="font-semibold text-foreground">Message received!</p>
              <p className="text-[15px] text-muted-foreground sm:text-sm">
                Thank you for contacting us. We'll reply as soon as possible.
              </p>
            </div>
          ) : (
            <div className="mt-8 rounded-3xl border border-border bg-card p-6 shadow-soft">
              {draft.restored && (
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-primary/20 bg-primary/5 px-4 py-3">
                  <span className="flex items-center gap-2 text-[15px] font-medium text-foreground sm:text-sm">
                    <Save className="h-4 w-4 text-primary" />
                    We saved your unfinished message.
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 gap-1 text-muted-foreground"
                    onClick={draft.clearDraft}
                  >
                    <X className="h-3.5 w-3.5" />
                    Clear draft
                  </Button>
                </div>
              )}
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="text-[15px] font-medium text-foreground sm:text-sm">
                    Your Name
                  </label>
                  <Input
                    className="mt-1"
                    value={form.name}
                    autoComplete="name"
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Full name"
                  />
                </div>
                <div>
                  <label className="text-[15px] font-medium text-foreground sm:text-sm">
                    Email (optional)
                  </label>
                  <Input
                    type="email"
                    className="mt-1"
                    autoComplete="email"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                    placeholder="you@example.com"
                  />
                </div>
                <div>
                  <label className="text-[15px] font-medium text-foreground sm:text-sm">
                    Phone (optional)
                  </label>
                  <Input
                    type="tel"
                    className="mt-1"
                    autoComplete="tel"
                    value={form.phone}
                    onChange={(e) => setForm({ ...form, phone: e.target.value })}
                    placeholder="+92 3XX XXXXXXX"
                  />
                </div>
                <div>
                  <label className="text-[15px] font-medium text-foreground sm:text-sm">
                    Subject (optional)
                  </label>
                  <Input
                    className="mt-1"
                    value={form.subject}
                    onChange={(e) => setForm({ ...form, subject: e.target.value })}
                    placeholder="e.g. Appointment question"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="text-[15px] font-medium text-foreground sm:text-sm">
                    Message
                  </label>
                  <Textarea
                    className="mt-1"
                    rows={5}
                    value={form.message}
                    onChange={(e) => setForm({ ...form, message: e.target.value })}
                    placeholder="How can we help?"
                  />
                </div>
              </div>
              {formError && (
                <p className="mt-3 text-[15px] font-medium text-destructive sm:text-sm">
                  {formError}
                </p>
              )}
              <Button
                onClick={handleSubmit}
                disabled={submit.isPending}
                className="mt-4 h-11 w-full rounded-xl"
              >
                {submit.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <MessageSquare className="h-4 w-4" />
                )}
                Send message
              </Button>
            </div>
          )}
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
