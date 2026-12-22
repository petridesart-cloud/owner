import { Checkbox } from "@/components/ui";

/** Which emails a client gets (her note, 22 Dec): the same three choices at sign-up and in Account → Notifications. */
export function EmailChoices({ reminders = true, updates = true, news = false, when = "" }: { reminders?: boolean; updates?: boolean; news?: boolean; when?: string }) {
  return (
    <>
      <input type="hidden" name="email_choices" value="1" />
      <Checkbox id="reminder_emails" name="reminder_emails" defaultChecked={reminders}>Reminders: before each class{when ? ` (${when} ahead)` : ""} and when my package is ending</Checkbox>
      <Checkbox id="booking_emails" name="booking_emails" defaultChecked={updates}>Booking updates: confirmations and cancellations</Checkbox>
      <Checkbox id="marketing_email" name="marketing_email" defaultChecked={news}>News: new schedules and events</Checkbox>
      <p className="text-xs leading-relaxed text-ink-soft">Without booking updates we can&apos;t email you if the studio cancels a class, so check My classes before you come. Sign-in codes, payments and waitlist spots are always emailed.</p>
    </>
  );
}
