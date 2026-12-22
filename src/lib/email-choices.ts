/**
 * The two email switches from a form with <EmailChoices>. An unticked box isn't sent at all, so the form also sends
 * `email_choices`: without it the page was opened before the switches existed, and nothing may be turned off.
 */
export function emailChoices(form: FormData): { reminder_emails?: boolean; booking_emails?: boolean } {
  if (!form.has("email_choices") && !form.has("booking_emails")) return {};
  return { reminder_emails: form.get("reminder_emails") === "on", booking_emails: form.get("booking_emails") === "on" };
}
