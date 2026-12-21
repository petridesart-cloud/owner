import "server-only";
import { db } from "@/lib/supabase/admin";
import { emailLive, env } from "@/lib/env";
import { delivered, notify } from "@/lib/notifications";
import { ensureProfile, type Profile } from "@/lib/auth";
import { clientIp, rateLimited } from "@/lib/rate-limit";
import { normEmail } from "@/lib/request-keys";
import { alertStudio } from "@/lib/studio-alerts";
import { safeNext } from "@/lib/safe-next";
import { fullName, PHOTO_CONSENT, type PhotoConsent } from "@/lib/profile";
import { must } from "@/lib/errors";
import { acceptedVersions } from "@/lib/policy-versions";

/** Demo only: every demo client (…@example.com) signs in with this password, shown on the sign-in page. */
export const DEMO_CLIENT_PASSWORD = "reform-demo";

/** Admins: emails in ADMIN_EMAILS (bootstrap), anyone on the Studio team, and pending Studio-team invites. */
export async function isStudioAdmin(raw: string) {
  const email = normEmail(raw);
  if (env.adminEmails.includes(email)) return true;
  const [{ data: admin }, { data: invite }] = await Promise.all([
    db().from("profiles").select("id").eq("email", email).eq("role", "admin").is("deleted_at", null).maybeSingle(),
    db().from("team_invites").select("email").eq("email", email).maybeSingle(),
  ]);
  return !!admin || !!invite;
}

export async function authUser(email: string) {
  const { data } = await db().rpc("auth_user_by_email", { p_email: email });
  return (data ?? [])[0] as { id: string; confirmed: boolean; has_password: boolean } | undefined;
}

/** Codes by email: 5 per email and 20 per IP every 15 minutes, and at most 200 an hour in all (the studio is told). */
async function codeLimited(email: string) {
  const ip = await clientIp();
  if ((await rateLimited("code", email, 5, 15)) || (await rateLimited("code_ip", ip, 20, 15))) return true;
  if (await rateLimited("code_all", "all", 200, 60)) {
    const hour = new Date().toISOString().slice(0, 13);
    await alertStudio("signups", "Sign-in codes paused for a while", [
      "More than 200 sign-in or confirmation codes were asked for in the last hour, so the app has stopped sending them for now.",
      "This usually means someone is misusing the sign-up form. It starts again by itself within the hour.",
    ], { dedupeKey: `code_cap:${hour}` });
    return true;
  }
  return false;
}

export type CodeResult = { ok: true; demoCode?: string } | { ok: false; error: string };

/**
 * Email a 6-digit code (confirming a new account, or resetting a password). Generated with Supabase
 * Auth's admin API and delivered by our own email, so nothing has to open a link in Instagram's browser.
 * Demo mode shows client codes on screen (never for studio emails).
 */
export async function sendCode(raw: string, template: "verify_email" | "reset_code"): Promise<CodeResult> {
  const email = normEmail(raw);
  if (!env.demoMode && !emailLive()) return { ok: false, error: "Email isn't switched on yet. Please message the studio on Instagram." };
  // Codes only go to existing logins (never create one here), and confirmation codes only to a sign-up
  // that hasn't been confirmed yet. Otherwise say nothing: callers show the same "check your email" step.
  const user = await authUser(email);
  if (!user) return { ok: true };
  if (template === "verify_email") {
    if (user.confirmed) return { ok: true };
    const { data } = await db().auth.admin.getUserById(user.id);
    if (!(data.user?.user_metadata as { signup?: boolean } | undefined)?.signup) return { ok: true };
  }
  if (await codeLimited(email)) return { ok: false, error: "Too many codes requested. Please wait 15 minutes and try again." };
  const { data, error } = await db().auth.admin.generateLink({ type: "magiclink", email });
  const code = data?.properties?.email_otp;
  if (error || !code) {
    console.error("generateLink", error);
    return { ok: false, error: "We couldn't create a code. Please try again." };
  }
  const { data: profile } = await db().from("profiles").select("id").eq("email", email).is("deleted_at", null).maybeSingle();
  const sent = await notify({ profileId: profile?.id, email }, template, { code });
  // Only a send that really happened (or the demo Outbox) counts: never claim a code was sent (A-016).
  if (!delivered(sent.email)) return { ok: false, error: "We couldn't send the email just now. Please try again in a minute." };
  return { ok: true, demoCode: env.demoMode && !(await isStudioAdmin(email)) ? code : undefined };
}

/**
 * Make sure the login and profile exist and are linked. `verified` means this sign-in just proved the
 * email (a code from the email, or the demo passwords): only then is an unlinked client record linked,
 * and admin access granted to ADMIN_EMAILS (bootstrap) and pending Studio-team invites. A password
 * sign-in alone never grants either, so a login created outside the app can't claim them.
 */
export async function profileFor(userId: string, raw: string, opts: { verified?: boolean } = {}): Promise<Profile | null> {
  const email = normEmail(raw);
  const profile = await ensureProfile(userId, email, { link: opts.verified });
  if (!profile || !opts.verified || profile.role === "admin") return profile;
  const { data: invite } = await db().from("team_invites").select("email, full_name").eq("email", email).maybeSingle();
  if (env.adminEmails.includes(email) || invite) {
    const { error } = await db().from("profiles").update({ role: "admin", ...(invite?.full_name && !profile.full_name ? { full_name: invite.full_name } : {}) }).eq("id", profile.id);
    if (!error) {
      profile.role = "admin";
      if (invite) await db().from("team_invites").delete().eq("email", email);
    }
  }
  return profile;
}

/** Where to go after signing in: the studio for the team, otherwise where they were heading. */
export function landing(profile: Profile | null, rawNext: string) {
  const next = safeNext(rawNext);
  if (profile?.role === "admin") return next.startsWith("/admin") ? next : "/admin";
  if (!profile?.onboarded_at) return `/welcome?next=${encodeURIComponent(next)}`;
  if (!profile.parq_completed_at) return `/health?next=${encodeURIComponent(next)}`;
  return next;
}

export type SignupDetails = {
  first_name: string; last_name: string; date_of_birth: string; phone: string;
  photo_consent: string; marketing_email: boolean;
  /** Email choices (missing on a sign-up started before they existed: on). */
  reminder_emails?: boolean; booking_emails?: boolean;
};

/** A new account's details, saved once the email is confirmed (with the consents she needs and the documents they accepted). */
export async function onboard(profile: Profile, email: string, d: SignupDetails, version: string) {
  const photo: PhotoConsent | null = d.photo_consent in PHOTO_CONSENT ? (d.photo_consent as PhotoConsent) : null;
  // Details and consents in one transaction (A-019): never onboarded without the consents on file.
  must(await db().rpc("onboard_profile", {
    p_profile: profile.id, p_first: d.first_name, p_last: d.last_name, p_full: fullName(d.first_name, d.last_name),
    p_phone: d.phone, p_dob: d.date_of_birth, p_email: email.toLowerCase(), p_photo: photo as string, p_marketing: d.marketing_email, p_version: version,
    // One acceptance per document at its exact version: Terms, Studio Rules, Payments & Cancellation, Health & Safety (A-009, A-060).
    p_reminders: d.reminder_emails ?? true, p_updates: d.booking_emails ?? true,
    p_docs: (await acceptedVersions()).map((v) => ({ doc: v.doc, id: v.id })),
  }), "onboard_profile");
  return { ...profile, first_name: d.first_name, last_name: d.last_name, full_name: fullName(d.first_name, d.last_name), phone: d.phone, onboarded_at: new Date().toISOString() };
}
