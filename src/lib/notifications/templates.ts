import { env } from "@/lib/env";
import { lastDay, longDate } from "@/lib/time";

export type TemplateName =
  | "login_code"
  | "verify_email"
  | "reset_code"
  | "booking_confirmed"
  | "reminder_24h"
  | "reminder_2h"
  | "cancellation_confirmed"
  | "waitlist_offer"
  | "class_cancelled"
  | "credits_added"
  | "payment_request"
  | "renewal_upcoming"
  | "payment_failed"
  | "credits_expiring"
  | "credits_low"
  | "test_email"
  | "waitlist_booked"
  | "weekly_booked"
  | "weekly_full"
  | "birthday"
  | "reward"
  | "studio_alert"
  | "health_expiring"
  | "account_inactive";

export type TemplateData = {
  name?: string;
  code?: string;
  className?: string;
  day?: string;       // "Today", "Tomorrow" or a weekday (24h reminder)
  when?: string;      // "Monday 13 October, 08:00"
  location?: string | null;
  note?: string;      // extra sentence (refund info, offer expiry, ...)
  policy?: string;    // cancellation policy line for booking emails
  link?: string;
  outcome?: string;   // class_cancelled: what happens to what they paid with (cancelledOutcome)
};

/**
 * When the studio cancels a class: what happens to what the client paid with (A-031).
 * Package classes (and online-paid classes of a type with packages) come back as a class. A paid event has no class
 * to return, so it's refunded in full (her answer, 7 Nov): the payment shows on Today as a refund she pays back by hand.
 */
export function cancelledOutcome(paidWith: string | null, hasCreditKind: boolean): string {
  if (paidWith === "credit" || (paidWith === "payment" && hasCreditKind)) {
    return "Any class I cancel is always replaced: your class is back in your account, so just pick another time that suits you.";
  }
  if (paidWith === "payment") return "You've already paid for this, so you'll get a full refund. I'll pay it back the way you paid.";
  if (paidWith === "pay_at_studio") return "There's nothing to pay for this one. Book another time that suits you.";
  return "There's nothing to pay. Book another time that suits you.";
}

type Rendered = { subject: string; heading: string; lines: string[]; cta?: { label: string; href: string }; sms: string };

const first = (n?: string) => (n ? n.split(" ")[0] : "there");

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function render(t: TemplateName, raw: TemplateData): Rendered {
  // Escape every value: names and notes are user-supplied and end up in HTML email.
  const d = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === "string" ? escapeHtml(v) : v])) as TemplateData;
  const link = raw.link ?? env.siteUrl;
  switch (t) {
    case "login_code":
      return {
        subject: `${d.code} is your Re·Form code`,
        heading: "Your sign-in code",
        lines: [`Enter this code to continue: <strong style="font-size:28px;letter-spacing:6px">${d.code}</strong>`, "It expires in 10 minutes. If you didn't ask for it, you can ignore this email."],
        sms: `${d.code} is your Re·Form code. It expires in 10 minutes.`,
      };
    case "verify_email":
      return {
        subject: `${d.code} confirms your Re·Form account`,
        heading: "Confirm your email",
        lines: [`Welcome to Re·Form! Enter this code to finish creating your account: <strong style="font-size:28px;letter-spacing:6px">${d.code}</strong>`, "It expires in 10 minutes. If you didn't create an account, you can ignore this email."],
        sms: `${d.code} confirms your Re·Form account.`,
      };
    case "reset_code":
      return {
        subject: `${d.code} resets your Re·Form password`,
        heading: "Reset your password",
        lines: [`Enter this code to choose a new password: <strong style="font-size:28px;letter-spacing:6px">${d.code}</strong>`, "It expires in 10 minutes. If you didn't ask for it, you can ignore this email: your password stays the same."],
        sms: `${d.code} resets your Re·Form password.`,
      };
    case "booking_confirmed":
      return {
        subject: `You're in: ${d.className}, ${d.when}`,
        heading: "Your spot is secured",
        lines: [`Hi ${first(d.name)}, see you at <strong>${d.className}</strong> on ${d.when}.`, d.location ? `Where: ${d.location}` : "", d.note ?? "", d.policy ?? ""],
        cta: { label: "View my bookings", href: `${link}/bookings` },
        sms: `Re·Form: you're booked for ${d.className}, ${d.when}. See you there!`,
      };
    case "reminder_24h":
      return {
        subject: `${d.day ?? "Tomorrow"}: ${d.className}, ${d.when}`,
        heading: `See you ${dayPhrase(d.day)}`,
        lines: [`Hi ${first(d.name)}, a little reminder: <strong>${d.className}</strong>, ${d.when}.`, d.note ?? "Remember your grip socks · arrive 5–10 minutes early.", d.policy ?? ""],
        cta: { label: "Manage booking", href: `${link}/bookings` },
        sms: `Re·Form reminder: ${d.className} ${dayPhrase(d.day)}, ${d.when}.`,
      };
    case "reminder_2h":
      return {
        subject: `In 2 hours: ${d.className}`,
        heading: "Almost time",
        lines: [`Your class starts at ${d.when}. Water, grip socks, and you.`],
        sms: `Re·Form: ${d.className} starts at ${d.when}. See you soon!`,
      };
    case "cancellation_confirmed":
      return {
        subject: `Cancelled: ${d.className}, ${d.when}`,
        heading: "Booking cancelled",
        lines: [`Your booking for <strong>${d.className}</strong> on ${d.when} is cancelled.`, d.note ?? ""],
        cta: { label: "Book another class", href: `${link}/schedule` },
        sms: `Re·Form: your booking for ${d.className}, ${d.when} is cancelled. ${d.note ?? ""}`.trim(),
      };
    case "waitlist_offer":
      return {
        subject: `A spot opened: ${d.className}, ${d.when}`,
        heading: "A spot just opened for you",
        lines: [`Good news, ${first(d.name)}: a spot in <strong>${d.className}</strong> on ${d.when} is yours if you want it.`, d.note ?? ""],
        cta: { label: "Claim my spot", href: `${link}/bookings` },
        sms: `Re·Form: a spot opened in ${d.className}, ${d.when}. ${d.note ?? ""} Claim it: ${link}/bookings`,
      };
    case "class_cancelled":
      return {
        subject: `Class cancelled: ${d.className}, ${d.when}`,
        heading: "We're so sorry",
        lines: [`I've had to cancel <strong>${d.className}</strong> on ${d.when}.`, d.note ?? "", d.outcome ?? cancelledOutcome("credit", true)],
        cta: { label: "Rebook a class", href: `${link}/schedule` },
        sms: `Re·Form: sorry, ${d.className} on ${d.when} is cancelled. ${raw.outcome && raw.outcome !== cancelledOutcome("credit", true) ? raw.outcome : "Your class is back in your account, so rebook any time."}`,
      };
    case "credits_added":
      return {
        subject: "Your class pack is ready",
        heading: "Classes added",
        lines: [`Thank you ${first(d.name)}! ${d.note ?? ""}`],
        cta: { label: "Book a class", href: `${link}/schedule` },
        sms: `Re·Form: ${d.note ?? "classes added"}`,
      };
    case "payment_request":
      return {
        subject: `Your request: ${d.className}`,
        heading: "See you at the studio",
        lines: [`Hi ${first(d.name)}, we've noted your request for <strong>${d.className}</strong>.`, d.note ?? ""],
        cta: { label: "View my classes", href: `${link}/bookings` },
        sms: `Re·Form: request noted for ${d.className}. ${d.note ?? ""}`.trim(),
      };
    case "renewal_upcoming":
      return {
        subject: `Your package renews soon`,
        heading: "Renewal coming up",
        lines: [`Hi ${first(d.name)}, your <strong>${d.className}</strong> renews on ${d.when}.`, d.note ?? ""],
        cta: { label: "Manage membership", href: `${link}/membership` },
        sms: `Re·Form: ${d.className} renews on ${d.when}. ${d.note ?? ""}`.trim(),
      };
    case "payment_failed":
      return {
        subject: "We couldn't renew your package",
        heading: "A small hiccup",
        lines: [`Hi ${first(d.name)}, the payment for <strong>${d.className}</strong> didn't go through. We'll try again automatically.`, "You can update your card any time from your Membership page. New classes are added once it's paid."],
        cta: { label: "Update payment", href: `${link}/membership` },
        sms: `Re·Form: your package payment didn't go through. Update your card: ${link}/membership`,
      };
    case "credits_expiring":
      return {
        subject: "Your classes expire soon",
        heading: "Don't let them slip away",
        lines: [`Hi ${first(d.name)}, ${d.note}`],
        cta: { label: "Book a class", href: `${link}/schedule` },
        sms: `Re·Form: ${d.note} Book: ${link}/schedule`,
      };
    case "credits_low":
      return {
        subject: "1 class left",
        heading: "Almost through your package",
        lines: [`Hi ${first(d.name)}, you have 1 ${d.className ?? ""} class left. Top up whenever you're ready.`],
        cta: { label: "See packages", href: `${link}/packs` },
        sms: `Re·Form: you have 1 class left. Top up: ${link}/packs`,
      };
    case "waitlist_booked":
      return {
        subject: `You're in: ${d.className}, ${d.when}`,
        heading: "A spot opened up for you",
        lines: [`Hi ${first(d.name)}, good news: a spot opened in <strong>${d.className}</strong> on ${d.when}, and you were first on the waitlist, so we booked you in.`, d.note ?? "", d.policy ?? ""],
        cta: { label: "My classes", href: `${link}/bookings` },
        sms: `Re·Form: a spot opened and you're booked for ${d.className}, ${d.when}. Can't make it? Cancel in the app.`,
      };
    case "test_email":
      return {
        subject: "Re·Form test email",
        heading: "Email is working",
        lines: ["This is a test from your booking app. If it landed in your inbox (not spam), clients will get their codes, confirmations and reminders the same way."],
        sms: "Re·Form test message: SMS is working.",
      };
    case "weekly_booked":
      return {
        subject: "Your weekly classes are booked",
        heading: "See you on the reformer",
        lines: [`Hi ${first(d.name)}, we booked your usual classes: ${d.when}.`, d.note ?? ""],
        cta: { label: "My classes", href: `${link}/bookings` },
        sms: `Re·Form: booked your weekly classes: ${d.when}. ${link}/bookings`,
      };
    case "birthday":
      // Her own words (already escaped above); line breaks kept.
      return {
        subject: `Happy birthday, ${first(d.name)}!`,
        heading: "Happy birthday",
        lines: (d.note ?? "").split(/\n+/).filter(Boolean),
        sms: `Re·Form: happy birthday, ${first(d.name)}!`,
      };
    case "reward":
      return {
        subject: `A little something for you, ${first(d.name)}`,
        heading: "Your reward",
        lines: [`Hi ${first(d.name)}, thank you for being part of Re·Form.`, d.note ?? "", "It's applied automatically when you book in the app."].filter(Boolean),
        cta: { label: "See packages", href: `${link}/packs` },
        sms: `Re·Form: you have a reward: ${d.note ?? ""} ${link}/packs`,
      };
    // Retention notices (A-011): 30 days before the stored data is deleted. `when` is the deletion date.
    case "health_expiring":
      return {
        subject: "Your health answers will be deleted soon",
        heading: "Your health answers",
        lines: [
          `Hi ${first(d.name)}, we keep your health answers only while you're coming to classes.`,
          `As you haven't been to a class for a while, we'll delete them on ${d.when}.`,
          "If you come back, we'll simply ask the questions again before your next class.",
        ],
        cta: { label: "My account", href: `${link}/account` },
        sms: `Re·Form: your health answers will be deleted on ${d.when}. ${link}/account`,
      };
    case "account_inactive":
      return {
        subject: "We'll close your Re·Form account soon",
        heading: "We miss you",
        lines: [
          `Hi ${first(d.name)}, you haven't booked or signed in for a long time, so we'll delete your account and personal details on ${d.when}.`,
          "To keep your account, just sign in before then.",
        ],
        cta: { label: "Sign in", href: `${link}/login` },
        sms: `Re·Form: we'll delete your inactive account on ${d.when}. Sign in to keep it: ${link}/login`,
      };
    case "studio_alert":
      // To the studio itself: what happened, in one line, with a link to the studio app. Never health details.
      return {
        subject: d.className ?? "Studio update",
        heading: d.className ?? "Studio update",
        lines: (d.note ?? "").split(/\n+/).filter(Boolean),
        cta: { label: "Open the studio", href: d.link ?? `${link}/admin` },
        sms: `Re·Form: ${d.className ?? "update"}`,
      };
    case "weekly_full":
      return {
        subject: `${d.className} is full this week`,
        heading: "This one is full",
        lines: [`Hi ${first(d.name)}, your weekly class on ${d.when} is full, so we couldn't book it.`, "Join the waitlist and you'll get the spot if one opens."],
        cta: { label: "Join waitlist", href: d.link ?? `${link}/schedule` },
        sms: `Re·Form: your weekly class ${d.when} is full. Join the waitlist: ${d.link ?? `${link}/schedule`}`,
      };
  }
}

/** On-brand, lilac email shell. Inline styles only (email clients). */
export function emailHtml(r: Rendered) {
  const body = r.lines.filter(Boolean).map((l) => `<p style="margin:0 0 14px;font-size:16px;line-height:1.55;color:#2E2238">${l}</p>`).join("");
  const cta = r.cta
    ? `<p style="margin:24px 0 8px"><a href="${r.cta.href}" style="display:inline-block;background:#2E2238;color:#FBF8FC;text-decoration:none;padding:14px 26px;border-radius:999px;font-size:13px;letter-spacing:2px;text-transform:uppercase">${r.cta.label}</a></p>`
    : "";
  return `<!doctype html><html lang="en"><body style="margin:0;background:#F3ECF8;font-family:Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:linear-gradient(180deg,#E9DDF5,#FBF8FC);padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" style="max-width:520px;background:#FBF8FC;border-radius:24px;padding:36px 32px;box-shadow:0 8px 30px rgba(46,34,56,.08)"><tr><td>
<p style="margin:0 0 22px;font-family:Georgia,serif;font-size:30px;font-weight:300;color:#5B4470">Re·Form</p>
<h1 style="margin:0 0 18px;font-family:Georgia,serif;font-weight:400;font-size:22px;letter-spacing:3px;text-transform:uppercase;color:#2E2238">${r.heading}</h1>
${body}${cta}
<p style="margin:28px 0 0;font-size:12px;line-height:1.5;color:#5E5566">Re·Form Pilates Studio · Limassol, Cyprus<br>This is a service message about your booking. <a href="${env.siteUrl}/account?open=notifications#notifications" style="color:#5E5566">Choose which emails you get</a> (turn them off or on again).</p>
</td></tr></table></td></tr></table></body></html>`;
}

/** "today", "tomorrow" or "on Monday". */
function dayPhrase(day = "Tomorrow") {
  return day === "Today" || day === "Tomorrow" ? day.toLowerCase() : `on ${day}`;
}

/** The "classes expire" line: names the last day they can be used (the stored end is the start of the next day). */
export function expiringNote(remaining: number, kind: string, expiresAt: string) {
  return `${remaining} ${kind} class${remaining === 1 ? "" : "es"} can be used until ${longDate(lastDay(expiresAt))}.`;
}

/** "1 class from your package was used." / "2 classes from your package were used." (the class type's credit cost). */
export function classesUsedNote(cost: number) {
  const n = Math.max(1, cost);
  return n === 1 ? "1 class from your package was used." : `${n} classes from your package were used.`;
}
