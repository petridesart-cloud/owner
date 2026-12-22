import "server-only";
import { cache } from "react";
import { db } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { getSettings, unavailable, type Profile, type Settings } from "@/lib/auth";
import { later, notify, pool, retryFailed } from "@/lib/notifications";
import { paymentProvider } from "@/lib/payments";
import { friendlyError, type ActionResult } from "@/lib/errors";
import { dayWord, longDate, spokenDateTime, time, relativeHours, todayKey } from "@/lib/time";
import { eur, vatPortion } from "@/lib/money";
import { applyRecurring } from "@/lib/recurring";
import { cancelledOutcome, classesUsedNote, expiringNote } from "@/lib/notifications/templates";
import { paymentInstructions, paymentReference, productPrice } from "@/lib/pricing";
import { withDiscount } from "@/lib/discount";
import { findCode } from "@/lib/rewards";
import { getKinds, getTabs, kindLabel, kindLabels } from "@/lib/kinds";
import { labelOf } from "@/lib/kind-label";
import { alertBooking, alertStudio } from "@/lib/studio-alerts";
import { currentVersion } from "@/lib/policy-versions";

/** Booking errors in her words; "beyond_window" names the real booking window from Settings (A-024). */
async function bookErr(error: { message: string }) {
  return friendlyError(error, error.message === "beyond_window" ? { windowDays: (await getSettings()).booking_window_days } : {});
}

export type OfferRow = { entry_id: string; profile_id: string; offer_expires_at: string | null };

/** A class with its type and policy. Cached per request: the messages after a booking reuse it. */
export const sessionInfo = cache(async (sessionId: string) => {
  const { data } = await db()
    .from("class_sessions")
    .select("*, class_types(*)")
    .eq("id", sessionId)
    .single();
  if (!data) throw new Error("not_found");
  const type = data.class_types!;
  const cutoff = (await getSettings()).cancellation_cutoff_hours;
  return {
    cutoff,
    cancelBy: new Date(new Date(data.starts_at).getTime() - cutoff * 3_600_000),
    ...data,
    type,
    name: data.title ?? type.name,
    price: data.price_cents ?? type.price_cents,
    where: data.location ?? type.default_location,
  };
});
export type SessionInfo = Awaited<ReturnType<typeof sessionInfo>>;

export const EVENT_POLICY = "Events can't be cancelled or refunded in the app. If you can't make it, message the studio. If the studio cancels the event, you get a full refund.";

/**
 * The cancellation policy, stated in every booking email. A class booked inside the cutoff (from the waitlist, or
 * added by the studio) never gets a free-cancel time that has already passed (A-032).
 */
export const policyLine = (cancelBy: Date, cutoff: number, now = new Date()) =>
  cancelBy.getTime() <= now.getTime()
    ? `This class is inside the ${cutoff}-hour window, so it can't be cancelled for a refund.`
    : `Free cancellation until ${spokenDateTime(cancelBy)} (${cutoff}h before class). Later cancellations and no-shows aren't refunded.`;

const tmpl = (s: SessionInfo) => ({
  className: s.name, when: spokenDateTime(s.starts_at), location: s.where,
  // Events carry her own terms; they can't be cancelled or refunded in the app.
  policy: s.type.kind === "event" ? s.event_policy ?? EVENT_POLICY : policyLine(s.cancelBy, s.cutoff),
});

/** A client's profile, or null (e.g. erased meanwhile): callers skip that message. Cached per request. */
const profileById = cache(async (id: string) => {
  const { data, error } = await db().from("profiles").select("*").eq("id", id).maybeSingle();
  if (error) throw unavailable(error);
  return data;
});

// ---------------------------------------------------------------------------
// Booking
// ---------------------------------------------------------------------------
export async function bookWithCredit(profile: Profile, sessionId: string): Promise<ActionResult<{ redirect: string }>> {
  const { data, error } = await db().rpc("book_session", { p_profile: profile.id, p_session: sessionId, p_mode: "credit" });
  if (error?.message === "beyond_expiry") {
    const s = await sessionInfo(sessionId);
    const { data: u } = await db().rpc("usable_credits", { p_profile: profile.id, p_kind: s.type.credit_kind!, p_class: s.starts_at });
    const until = u?.[0]?.latest_expiry;
    return { ok: false, error: `Your package is valid until ${until ? spokenDateTime(new Date(new Date(until).getTime() - 1)).split(",")[0] : "before this class"}, so this class can't be booked with it. A new package will cover it.` };
  }
  if (error) return { ok: false, error: await bookErr(error) };
  const bookingId = (data as { booking_id: string }).booking_id;
  // The booking is saved: the emails go out after the response (A-017).
  later("booking emails", async () => {
    const s = await sessionInfo(sessionId);
    await notify({ profileId: profile.id, email: profile.email, phone: profile.phone }, "booking_confirmed",
      { name: profile.full_name ?? undefined, ...tmpl(s), note: classesUsedNote(s.type.credit_cost) }, { bookingId, sessionId });
    await alertBooking(profile, sessionId, "with a class from their package", bookingId);
  });
  return { ok: true, data: { redirect: `/bookings/${bookingId}/confirmed` } };
}

export async function bookWithPayment(profile: Profile, sessionId: string): Promise<ActionResult<{ redirect: string }>> {
  if (!(await getSettings()).online_payments_enabled) return { ok: false, error: "Online payment isn't available yet. Reserve and pay at the studio." };
  const { data, error } = await db().rpc("book_session", { p_profile: profile.id, p_session: sessionId, p_mode: "payment" });
  if (error) return { ok: false, error: await bookErr(error) };
  const bookingId = (data as { booking_id: string }).booking_id;
  const s = await sessionInfo(sessionId);
  const cfg = await getSettings();
  const description = `${s.name} · ${spokenDateTime(s.starts_at)}`;
  const { data: pay } = await db()
    .from("payments")
    .insert({
      profile_id: profile.id, provider: paymentProvider().name, amount_cents: s.price,
      vat_cents: vatPortion(s.price, Number(cfg.vat_rate), cfg.vat_registered),
      purpose: "booking", booking_id: bookingId, description,
    })
    .select("id")
    .single();
  if (!pay) {
    await releaseBooking(bookingId, profile.id);
    return { ok: false, error: "We couldn't start the payment. Please try again." };
  }
  try {
    const checkout = await paymentProvider().createCheckout({
      paymentId: pay.id, amountCents: s.price, description, customerEmail: profile.email,
      successUrl: `${env.siteUrl}/bookings/${bookingId}/confirmed?payment=${pay.id}`,
      cancelUrl: `${env.siteUrl}/book/${sessionId}?cancelled=1`,
    });
    await db().from("payments").update({ provider_ref: checkout.providerRef }).eq("id", pay.id);
    later("booking alert", () => alertBooking(profile, sessionId, `paying ${eur(s.price)} online`, bookingId));
    return { ok: true, data: { redirect: checkout.url } };
  } catch (e) {
    console.error("checkout failed", e);
    await releaseBooking(bookingId, profile.id);
    await db().from("payments").update({ status: "failed" }).eq("id", pay.id);
    return { ok: false, error: "We couldn't open the payment page. Please try again." };
  }
}

/** Reserve now, pay at the studio (cash or card in person). */
export async function bookAtStudio(profile: Profile, sessionId: string): Promise<ActionResult<{ redirect: string }>> {
  const { data, error } = await db().rpc("book_session", { p_profile: profile.id, p_session: sessionId, p_mode: "pay_at_studio" });
  if (error) {
    if (error.message === "unpaid_limit") return { ok: false, error: "You already have a class to pay for at the studio. Once it's settled you can reserve another, or get a package." };
    if (error.message === "pay_later_off") return { ok: false, error: "Please get a package first." };
    return { ok: false, error: await bookErr(error) };
  }
  const bookingId = (data as { booking_id: string }).booking_id;
  later("booking emails", async () => {
    const s = await sessionInfo(sessionId);
    await notify({ profileId: profile.id, email: profile.email, phone: profile.phone }, "booking_confirmed",
      { name: profile.full_name ?? undefined, ...tmpl(s), note: `Please pay ${eur(s.price)} at the studio (cash or card).` }, { bookingId, sessionId, required: true });
    await alertBooking(profile, sessionId, `to pay ${eur(s.price)} at the studio`, bookingId);
  });
  return { ok: true, data: { redirect: `/bookings/${bookingId}/confirmed` } };
}

/** Trial or drop-in (or a paid event): reserve the spot, pay by cash or Revolut, the studio marks it paid. */
export async function bookSingle(profile: Profile, sessionId: string, mode: "trial" | "drop_in", method: "cash" | "revolut", code?: string | null): Promise<ActionResult<{ redirect: string }>> {
  // A code or reward (her ticks: trial / drop-in / event): checked before the spot is reserved.
  let found: Awaited<ReturnType<typeof findCode>> | null = null;
  if (code?.trim()) {
    const first = await sessionInfo(sessionId);
    found = await findCode(profile.id, code, undefined, first.type.kind === "event" ? "event" : mode);
    if (!found.ok) return found;
  }
  const { data, error } = await db().rpc("book_session", { p_profile: profile.id, p_session: sessionId, p_mode: mode, p_method: method });
  if (error) return { ok: false, error: await bookErr(error) };
  const bookingId = (data as { booking_id: string }).booking_id;
  const s = await sessionInfo(sessionId);
  let { data: pay } = await db().from("payments").select("id, amount_cents").eq("booking_id", bookingId).single();
  // The Terms in force when they booked (single classes and events have no separate tick; A-009).
  if (pay) await db().from("payments").update({ terms_version_id: (await currentVersion("terms")).id }).eq("id", pay.id);
  if (found?.ok && pay) {
    const d = withDiscount(pay.amount_cents, pay.amount_cents, found.discount);
    if (d.applies && d.cents < pay.amount_cents) {
      const note = `${found.discount.personal ? "Reward" : `Code ${found.discount.code}`}: ${found.discount.label}`;
      // The database re-checks the code's limits with the code locked (A-037). If it was used up in the
      // meantime, don't leave them booked at a price they didn't agree to: release the spot and say why.
      const { error: e } = await db().from("payments").update({ amount_cents: d.cents, discount_code_id: found.discount.id, discount_note: note }).eq("id", pay.id);
      if (e) {
        await releaseBooking(bookingId, profile.id, true);
        return { ok: false, error: `${friendlyError(e)} Your spot wasn't kept. Book again without the code, or try another one.` };
      }
      pay = { ...pay, amount_cents: d.cents };
    }
  }
  const how = method === "revolut" ? "by Revolut" : "in cash at the studio";
  // The spot is booked whatever happens next (A-019): without the payment row the email just skips the reference.
  if (!pay) console.error("bookSingle: payment row not found after booking", bookingId);
  const amount = pay?.amount_cents ?? s.price, payId = pay?.id ?? null;
  later("booking emails", async () => {
    await notify({ profileId: profile.id, email: profile.email, phone: profile.phone }, "booking_confirmed",
      { name: profile.full_name ?? undefined, ...tmpl(s), note: `${mode === "trial" ? "Your trial class. " : ""}Please pay ${eur(amount)} ${how} before class${payId ? ` (reference ${paymentReference(payId)})` : ""}.` },
      { bookingId, sessionId, required: true });
    const what = s.type.kind === "event" ? "a spot" : mode === "trial" ? "a trial" : "a drop-in";
    await alertBooking(profile, sessionId, `${what}, paying ${eur(amount)} ${method === "revolut" ? "by Revolut" : "in cash"}`, bookingId);
  });
  return { ok: true, data: { redirect: `/bookings/${bookingId}/confirmed` } };
}

/** A free event (price €0): booked straight away, no payment question. The database refuses it if the event isn't free. */
export async function bookFree(profile: Profile, sessionId: string): Promise<ActionResult<{ redirect: string }>> {
  const { data, error } = await db().rpc("book_session", { p_profile: profile.id, p_session: sessionId, p_mode: "free" });
  if (error) return { ok: false, error: await bookErr(error) };
  const bookingId = (data as { booking_id: string }).booking_id;
  later("booking emails", async () => {
    const s = await sessionInfo(sessionId);
    await notify({ profileId: profile.id, email: profile.email, phone: profile.phone }, "booking_confirmed",
      { name: profile.full_name ?? undefined, ...tmpl(s) }, { bookingId, sessionId });
    await alertBooking(profile, sessionId, "a free spot", bookingId);
  });
  return { ok: true, data: { redirect: `/bookings/${bookingId}/confirmed` } };
}

/** Their answer to the event's question (e.g. dietary needs), kept on the booking for the studio. */
export async function saveAnswer(profileId: string, sessionId: string, answer: string) {
  const text = answer.trim().slice(0, 500);
  if (!text) return;
  await db().from("bookings").update({ answer: text }).eq("session_id", sessionId).eq("profile_id", profileId).in("status", ["confirmed", "held"]);
}

/**
 * Buy a class pack or monthly package. With online payments off (default while the
 * studio isn't registered) this records a request to pay at the studio; the admin's
 * "Mark as paid" then grants the credits through the same ledger.
 */
export async function buyProduct(profile: Profile, productId: string, method: "cash" | "revolut" | "bank_transfer" = "cash", code?: string | null): Promise<ActionResult<{ redirect: string }>> {
  const { data: product } = await db().from("products").select("*").eq("id", productId).eq("active", true).single();
  if (!product) return { ok: false, error: "That package isn't available." };
  // A tab she hasn't shown yet (e.g. Private): only the studio can request from it (to try it out).
  if (profile.role !== "admin" && product.credit_kind) {
    const tab = (await getKinds()).find((k) => k.key === product.credit_kind)?.tab;
    const t = (await getTabs()).find((x) => x.key === tab);
    if (t && !t.visible) return { ok: false, error: "That package isn't available yet." };
  }
  const cfg = await getSettings();
  const purpose = product.kind === "membership" ? "membership" : "pack";

  if (product.kind === "membership") {
    const { data: live } = await db().from("memberships").select("id").eq("profile_id", profile.id).in("status", ["active", "paused", "past_due"]).maybeSingle();
    if (live) return { ok: false, error: "You already have a monthly package. You can change it from your Membership page." };
  }

  if (!cfg.online_payments_enabled) {
    // One pending request per package (unique index, A-034): a double tap updates the same request.
    const pendingRequest = async () => (await db().from("payments").select("id, amount_cents").eq("profile_id", profile.id).eq("product_id", product.id)
      .eq("status", "pending").eq("provider", "offline").is("booking_id", null).order("created_at").limit(1)).data?.[0] ?? null;
    let existing = await pendingRequest();
    const price = await packagePrice(profile, product, cfg, code, existing?.id);
    if (!price.ok) return price;
    // The Terms they accepted with the package tick, at their exact version (A-009).
    const terms = await currentVersion("terms");
    const fields = { intended_method: method, amount_cents: price.cents, discount_code_id: price.codeId, discount_note: price.note,
      terms_version_id: terms.id, accepted_terms_at: new Date().toISOString() };
    let payId = existing?.id;
    if (existing) {
      const { error } = await db().from("payments").update(fields).eq("id", existing.id);
      if (error) return { ok: false, error: await bookErr(error) };
    } else {
      const { data: pay, error } = await db().from("payments").insert({
        ...fields, profile_id: profile.id, provider: "offline", purpose, product_id: product.id, description: product.name, status: "pending",
      }).select("id").single();
      if (error?.code === "23505" && error.message.includes("payments_one_pending_request")) {
        // The other tap got there first: that request stands.
        existing = await pendingRequest();
        if (!existing) return { ok: false, error: await bookErr(error) };
        return { ok: true, data: { redirect: "/bookings?requested=1" } };
      }
      if (error) return { ok: false, error: await bookErr(error) };
      payId = pay.id;
    }
    const isNew = !existing, resend = !existing || existing.amount_cents !== price.cents;
    later("package request emails", async () => {
    if (isNew) await alertStudio("requests", `Package request: ${profile.full_name ?? profile.email ?? "a client"}`,
      [`${product.name} · ${eur(price.cents)}${price.note ? ` (${price.note})` : ""}`, `They'll pay ${method === "revolut" ? "by Revolut" : method === "bank_transfer" ? "by bank transfer" : "in cash"}. Tap Mark as paid on Today once you have it.`],
      { path: "/admin", dedupeKey: `request:${payId}`, about: profile.id });
    // A new request, or the same one at a new price (a code added or taken off): send the instructions again.
    if (resend) {
      await notify({ profileId: profile.id, email: profile.email }, "payment_request",
        { name: profile.full_name ?? undefined, className: product.name, note: `${paymentInstructions(cfg, price.cents, paymentReference(payId!))}${price.note ? ` (${price.note})` : ""}` },
        { dedupeKey: `request:${payId}:${price.cents}` });
    }
    });
    return { ok: true, data: { redirect: "/bookings?requested=1" } };
  }

  return product.kind === "membership" ? startSubscription(profile, product) : buyPack(profile, productId, code);
}

/** The real price of a package for this client: student price, or a reward / code when it's lower; free classes on top. */
async function packagePrice(
  profile: Profile, product: Parameters<typeof productPrice>[0] & { kind: string }, cfg: Awaited<ReturnType<typeof getSettings>>,
  code: string | null | undefined, except?: string,
): Promise<{ ok: true; cents: number; codeId: string | null; note: string | null } | { ok: false; error: string }> {
  const base = productPrice(product, profile, cfg);
  const studentNote = base.student ? `Student ${cfg.student_discount_pct}%` : null;
  if (!code?.trim() || product.kind === "membership") return { ok: true, cents: base.cents, codeId: null, note: studentNote };
  const found = await findCode(profile.id, code, except, "package");
  if (!found.ok) return found;
  const d = withDiscount(product.price_cents, base.cents, found.discount);
  if (!d.applies) return { ok: false, error: "Your student price is already lower than this code, so there's no need to use it." };
  const note = `${found.discount.personal ? "Reward" : `Code ${found.discount.code}`}: ${found.discount.label}${d.extraClasses ? " added" : ""}`;
  return { ok: true, cents: d.cents, codeId: found.discount.id, note: d.extraClasses && studentNote ? `${studentNote} · ${note}` : note };
}

async function startSubscription(profile: Profile, product: { id: string; name: string; price_cents: number; period_days: number | null }): Promise<ActionResult<{ redirect: string }>> {
  const cfg = await getSettings();
  const provider = paymentProvider();
  const { data: pay } = await db().from("payments").insert({
    profile_id: profile.id, provider: provider.name, amount_cents: product.price_cents,
    vat_cents: vatPortion(product.price_cents, Number(cfg.vat_rate), cfg.vat_registered),
    purpose: "membership", product_id: product.id, description: product.name,
  }).select("id").single();
  if (!pay) return { ok: false, error: "We couldn't start the payment. Please try again." };
  const req = {
    paymentId: pay.id, amountCents: product.price_cents, description: product.name, customerEmail: profile.email,
    successUrl: `${env.siteUrl}/membership?started=${pay.id}`, cancelUrl: `${env.siteUrl}/packs?cancelled=1`,
  };
  const checkout = provider.createSubscriptionCheckout
    ? await provider.createSubscriptionCheckout({ ...req, periodDays: product.period_days ?? 30, calendarMonth: cfg.membership_period_mode === "calendar", customerId: profile.stripe_customer_id, profileId: profile.id, productId: product.id })
    : await provider.createCheckout(req);
  await db().from("payments").update({ provider_ref: checkout.providerRef }).eq("id", pay.id);
  return { ok: true, data: { redirect: checkout.url } };
}


async function buyPack(profile: Profile, productId: string, code?: string | null): Promise<ActionResult<{ redirect: string }>> {
  const { data: product } = await db().from("products").select("*").eq("id", productId).eq("active", true).single();
  if (!product) return { ok: false, error: "That pack isn't available." };
  const cfg = await getSettings();
  const price = await packagePrice(profile, product, cfg, code);
  if (!price.ok) return price;
  if (price.cents < 50) return { ok: false, error: "This code can't be used with card checkout. Please message the studio." };
  const { data: pay, error } = await db()
    .from("payments")
    .insert({
      profile_id: profile.id, provider: paymentProvider().name, amount_cents: price.cents,
      vat_cents: vatPortion(price.cents, Number(cfg.vat_rate), cfg.vat_registered),
      purpose: "pack", product_id: product.id, description: product.name, discount_code_id: price.codeId, discount_note: price.note,
    })
    .select("id")
    .single();
  if (error) return { ok: false, error: await bookErr(error) };
  const checkout = await paymentProvider().createCheckout({
    paymentId: pay.id, amountCents: price.cents, description: product.name, customerEmail: profile.email,
    successUrl: `${env.siteUrl}/bookings?purchased=${pay.id}`,
    cancelUrl: `${env.siteUrl}/packs?cancelled=1`,
  });
  await db().from("payments").update({ provider_ref: checkout.providerRef }).eq("id", pay.id);
  return { ok: true, data: { redirect: checkout.url } };
}

/** Called by the Stripe webhook or the mock checkout once money has moved. */
export async function onPaymentPaid(paymentId: string, providerRef?: string, method: "online" | "cash" | "card_in_person" | "bank_transfer" | "revolut" = "online"): Promise<PaidResult> {
  // The payment, its classes and any reward classes are recorded in one transaction (A-038).
  const { data, error } = await db().rpc("confirm_payment", { p_payment: paymentId, p_provider_ref: providerRef, p_method: method });
  if (error) throw error;
  const res = data as PaidResult;
  // Messages go out after the response (A-017); weekly bookings come after the payment: if they fail,
  // the payment still stands (and says so).
  later("payment emails", () => paidEmails(paymentId, res));
  if (res.status === "credits_added" || res.status === "membership_active") {
    try {
      const { data: pay } = await db().from("payments").select("profile_id").eq("id", paymentId).single();
      if (pay?.profile_id) await applyRecurring(pay.profile_id, { defer: true });
    } catch (e) {
      console.error("after payment", e);
      return { ...res, warning: "The payment is recorded, but the weekly bookings didn't go through. Check the client's page." };
    }
  }
  return res;
}
type PaidResult = { status: string; booking_id?: string; extra?: number; warning?: string };

async function paidEmails(paymentId: string, res: PaidResult) {
  const { data: pay } = await db().from("payments").select("*, products(*)").eq("id", paymentId).single();
  if (!pay?.profile_id) return;
  const profile = await profileById(pay.profile_id);
  if (!profile) return;
  const to = { profileId: profile.id, email: profile.email, phone: profile.phone };
  if (res.status === "confirmed" && res.booking_id) {
    const { data: b } = await db().from("bookings").select("session_id").eq("id", res.booking_id).single();
    const s = await sessionInfo(b!.session_id);
    await notify(to, "booking_confirmed", { name: profile.full_name ?? undefined, ...tmpl(s), note: `Paid ${eur(pay.amount_cents)}.` },
      { bookingId: res.booking_id, sessionId: s.id, dedupeKey: `confirmed:${res.booking_id}`, required: true });
  } else if (res.status === "membership_active" && pay.products) {
    const { data: m } = await db().from("memberships").select("current_period_end").eq("profile_id", profile.id).in("status", ["active", "paused", "past_due"]).maybeSingle();
    await notify(to, "credits_added", { name: profile.full_name ?? undefined, note: `${pay.products.credits} ${await kindLabel(pay.products.credit_kind)} classes are in your account${m ? `, valid until ${spokenDateTime(m.current_period_end).split(",")[0]}` : ""}.` },
      { dedupeKey: `credits:${paymentId}` });
  } else if (res.status === "credits_added" && pay.products) {
    const extra = res.extra ?? 0;
    await notify(to, "credits_added", { name: profile.full_name ?? undefined, note: `${pay.products.credits + extra} ${await kindLabel(pay.products.credit_kind)} classes are in your account${extra ? `, including ${extra} free from your reward` : ""}.` },
      { dedupeKey: `credits:${paymentId}` });
  }
  // A fee for a class they cancelled late or missed (fee_paid): nothing to confirm, nothing to book.
}

// ---------------------------------------------------------------------------
// Waitlist
// ---------------------------------------------------------------------------
export async function joinWaitlist(profile: Profile, sessionId: string): Promise<ActionResult<{ position: number }>> {
  const { data, error } = await db().rpc("join_waitlist", { p_profile: profile.id, p_session: sessionId });
  if (error) return { ok: false, error: await bookErr(error) };
  return { ok: true, data: { position: (data as { position: number }).position } };
}

export async function leaveWaitlist(profile: Profile, entryId: string): Promise<ActionResult> {
  const { data, error } = await db().rpc("leave_waitlist", { p_profile: profile.id, p_entry: entryId });
  if (error) return { ok: false, error: await bookErr(error) };
  later("waitlist offers", () => notifyOffers((data ?? []) as OfferRow[]));
  return { ok: true };
}

export async function notifyOffers(rows: OfferRow[], cfg?: Settings) {
  if (!rows.length) return;
  const sms = (cfg ?? (await getSettings())).waitlist_sms; // texts too, when she turned it on and an SMS account is connected
  // One message each, five at a time; one bad row (e.g. a profile erased meanwhile) never stops the rest (A-018).
  await pool(rows, 5, async (r) => {
    try {
      const { data: w } = await db().from("waitlist_entries").select("session_id").eq("id", r.entry_id).single();
      if (!w) return;
      const [s, p] = await Promise.all([sessionInfo(w.session_id), profileById(r.profile_id)]);
      if (!p) return;
      if (!r.offer_expires_at) {
        // Auto-booked from the waitlist with a class from their package.
        const { data: b } = await db().from("bookings").select("id").eq("session_id", s.id).eq("profile_id", p.id).eq("status", "confirmed").maybeSingle();
        await alertBooking(p, s.id, "from the waitlist, with a class from their package", b?.id);
        await notify({ profileId: p.id, email: p.email, phone: p.phone }, "waitlist_booked",
          { name: p.full_name ?? undefined, ...tmpl(s), note: classesUsedNote(s.type.credit_cost) },
          { sms, sessionId: s.id, bookingId: b?.id, dedupeKey: `waitlist-booked:${r.entry_id}` });
        return;
      }
      await notify({ profileId: p.id, email: p.email, phone: p.phone }, "waitlist_offer",
        { name: p.full_name ?? undefined, ...tmpl(s), note: `It's held for you until ${time(r.offer_expires_at)} (${relativeHours(r.offer_expires_at)}). After that it goes to the next person.` },
        { sms, sessionId: s.id, dedupeKey: `offer:${r.entry_id}` });
    } catch (e) {
      console.error("waitlist message", r.entry_id, e);
    }
  });
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------
type CancelResult = { status: string; session_id: string; offers: OfferRow[] };

/** Release a held / unpaid spot without the client-facing messages (checkout failed or abandoned), and tell the waitlist. */
export async function releaseBooking(bookingId: string, profileId: string, asAdmin = false) {
  // A spot that was never really taken: the class always goes back (A-085's late-cancel default doesn't apply).
  const { data, error } = await db().rpc("cancel_booking", { p_booking: bookingId, p_profile: profileId, p_admin: asAdmin, p_return_credit: true });
  if (error) { console.error("release booking", error); return; }
  later("waitlist offers", () => notifyOffers((data as CancelResult).offers ?? []));
}

/** `returnCredit` (studio only, A-085): inside the cutoff, return the class instead of the default late cancel. */
export async function cancelBooking(profile: Profile, bookingId: string, asAdmin = false, returnCredit = false): Promise<ActionResult<{ status: string }>> {
  // The engine refuses client cancellations of events (event_no_cancel) and moves the waitlist up
  // in the same transaction; `offers` are the people to tell (A-005, A-064).
  const { data, error } = await db().rpc("cancel_booking", { p_booking: bookingId, p_profile: profile.id, p_admin: asAdmin, p_return_credit: asAdmin && returnCredit });
  if (error?.message === "not_cancellable") {
    // A-020: a retry after a lost response: already cancelled by this person is a success.
    const { data: b } = await db().from("bookings").select("status, profile_id").eq("id", bookingId).maybeSingle();
    if (b && (asAdmin || b.profile_id === profile.id) && ["cancelled", "late_cancelled"].includes(b.status)) return { ok: true, data: { status: b.status } };
  }
  if (error) return { ok: false, error: await bookErr(error) };
  const res = data as CancelResult;
  later("cancellation emails", () => cancelEmails(profile, bookingId, res, asAdmin));
  return { ok: true, data: { status: res.status } };
}

async function cancelEmails(profile: Profile, bookingId: string, res: CancelResult, asAdmin: boolean) {
  const { data: b } = await db().from("bookings").select("profile_id, paid_with, late_refund_pending").eq("id", bookingId).single();
  const s = await sessionInfo(res.session_id);
  if (res.status !== "released" && b) {
    const owner = await profileById(b.profile_id);
    const note = res.status === "cancelled"
      ? b.paid_with === "credit" || (b.paid_with === "payment" && s.type.credit_kind)
        ? "Your class is back in your package."
        : b.paid_with === "payment" ? "We'll refund your payment." : ""
      : b.late_refund_pending
        ? "This was inside the cancellation window. If your spot is re-booked, we'll return your class."
        : asAdmin
          ? "The studio removed you from this class inside the cancellation window, so the class isn't returned."
          : "This was inside the cancellation window, so no credit is returned. Thank you for freeing the spot.";
    if (owner) await notify({ profileId: owner.id, email: owner.email, phone: owner.phone }, "cancellation_confirmed",
      { name: owner.full_name ?? undefined, ...tmpl(s), note }, { bookingId, sessionId: s.id, dedupeKey: `cancel:${bookingId}` });
  }
  if (!asAdmin) {
    const late = res.status !== "cancelled";
    // What the in-time cancel meant for them: a class back in the package, an online payment to refund, or nothing to pay.
    const back = b?.paid_with === "credit" || (b?.paid_with === "payment" && s.type.credit_kind) ? "credit" : b?.paid_with === "payment" ? "refund" : "none";
    await alertStudio("cancellations", `Cancellation: ${s.name}, ${spokenDateTime(s.starts_at)}`,
      [`${profile.full_name ?? profile.email ?? "A client"} cancelled${late ? ` inside the ${s.cutoff}-hour window (the class isn't returned)` : back === "credit" ? " in time (the class went back into their package)" : back === "refund" ? " in time (their online payment is to be refunded)" : " in time (nothing to pay)"}.`,
       "Their spot is open again; the waitlist moves up if anyone is waiting."],
      { path: `/admin/classes/${s.id}`, dedupeKey: `cancel:${bookingId}`, about: profile.id });
  }
  await notifyOffers(res.offers ?? []);
}

/** The studio cancels classes: all of them in one transaction (credits back), then everyone is told. Returns the people told. */
export async function cancelSessions(sessionIds: string[], reason: string): Promise<{ people: number; tell: string }> {
  if (!sessionIds.length) return { people: 0, tell: "" };
  const { data, error } = await db().rpc("cancel_sessions", { p_sessions: sessionIds, p_reason: reason });
  if (error) throw error;
  later("class cancelled emails", () => notifyCancelled(data ?? [], reason));
  return { people: (data ?? []).length, tell: tellYourself(await notEmailed((data ?? []).map((r) => r.booking_id))) };
}

/**
 * Who a "class cancelled" email doesn't reach: no email on file, or booking emails turned off (unless they paid for
 * the class: those are always told). She has to tell them herself, or they'd turn up.
 */
export async function notEmailed(bookingIds: string[]): Promise<string[]> {
  const names = new Set<string>();
  // 100 at a time: a long closure's ids don't fit in one request.
  for (let i = 0; i < bookingIds.length; i += 100) {
    const { data, error } = await db().from("bookings").select("paid_with, profiles(full_name, email, booking_emails)").in("id", bookingIds.slice(i, i + 100));
    if (error) { console.error("who wasn't emailed", error); continue; }
    for (const b of data ?? []) if (b.profiles && missesCancelEmail(b.paid_with, b.profiles)) names.add(b.profiles.full_name ?? "A client");
  }
  return [...names];
}
export const missesCancelEmail = (paidWith: string | null, p: { email: string | null; booking_emails: boolean }) =>
  !p.email || (!p.booking_emails && paidWith !== "payment");
export const tellYourself = (names: string[]) => names.length ? ` Not emailed: ${names.join(", ")} (no email, or booking emails turned off). Please tell them yourself.` : "";
export const cancelSession = (sessionId: string, reason: string) => cancelSessions([sessionId], reason);

/** "Class cancelled" emails, each saying what happens to what they paid with. Five at a time, so a long closure reaches everyone. */
export async function notifyCancelled(rows: { session_id: string; booking_id: string; profile_id: string }[], reason: string) {
  if (!rows.length) return;
  const paid = new Map<string, string | null>();
  for (let i = 0; i < rows.length; i += 100) {
    const { data, error } = await db().from("bookings").select("id, paid_with").in("id", rows.slice(i, i + 100).map((r) => r.booking_id));
    if (error) console.error("class cancelled emails: how they paid", error);
    for (const b of data ?? []) paid.set(b.id, b.paid_with);
  }
  const infos = new Map<string, Promise<SessionInfo>>(); // each class read once
  await pool(rows, 5, async (row) => {
    try {
      if (!infos.has(row.session_id)) infos.set(row.session_id, sessionInfo(row.session_id));
      const s = await infos.get(row.session_id)!;
      const p = await profileById(row.profile_id);
      if (!p) return;
      const paidWith = paid.get(row.booking_id) ?? null;
      const outcome = cancelledOutcome(paidWith, !!s.type.credit_kind);
      await notify({ profileId: p.id, email: p.email, phone: p.phone }, "class_cancelled",
        { name: p.full_name ?? undefined, ...tmpl(s), note: reason || undefined, outcome },
        { sms: true, bookingId: row.booking_id, sessionId: s.id, dedupeKey: `session-cancel:${row.booking_id}`, required: paidWith === "payment" });
    } catch (e) {
      console.error("class cancelled email", row.booking_id, e); // the cancellation itself is already saved
    }
  });
}

// ---------------------------------------------------------------------------
// Periodic work: waitlist offers + reminders. Safe to call often (deduplicated).
// Every step runs on its own (A-018): one that fails is reported in `errors` and in
// studio_settings.last_tick_error, and the others (timetable top-up, weekly bookings) still run.
// ---------------------------------------------------------------------------
export type TickResult = { offers: number; reminders: number; notices: number; retried: number; weekly: number; errors: string[] };

export async function runTick(source: "cron" | "page" | "admin" = "page"): Promise<TickResult> {
  const errors: string[] = [];
  async function step<T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      console.error(`tick step ${name} failed`, e);
      errors.push(name);
      return fallback;
    }
  }
  const cfg = await getSettings();
  const offers = await step("offers", async () => {
    const { data, error } = await db().rpc("tick");
    if (error) throw error;
    await notifyOffers((data ?? []) as OfferRow[], cfg);
    return (data ?? []).length;
  }, 0);
  const reminders = await step("reminders", () => sendReminders(cfg), 0);
  const notices = await step("notices", () => creditAndRenewalNotices(cfg, step), 0);
  const retried = await step("retries", async () => (await retryFailed()).sent, 0);
  await step("timetable", async () => {
    const { error } = await db().rpc("extend_timetable", {}); // the timetable repeats by itself, ~9 weeks ahead
    if (error) throw error;
  }, undefined);
  // Demo only: Sofia always has her birthday today, so the cake and the birthday email can be tried.
  if (env.demoMode) await step("demo", async () => {
    await db().from("profiles").update({ date_of_birth: `1995-${todayKey().slice(5) === "02-29" ? "02-28" : todayKey().slice(5)}` }).eq("email", "sofia@example.com");
  }, undefined);
  const weekly = await step("weekly", async () => (await applyRecurring()).booked, 0);
  await step("retention", () => dailyRetention(cfg), undefined);

  // The heartbeat comes last, so a tick that died half-way never looks healthy.
  const now = new Date().toISOString();
  const { error } = await db().from("studio_settings").update({
    last_tick_at: now,
    ...(source === "cron" ? { last_cron_tick_at: now } : {}),
    ...(errors.length ? { last_tick_error: `${errors.join(", ")} (${now})` } : { last_tick_ok_at: now, last_tick_error: null }),
  }).eq("id", 1);
  if (error) { console.error("tick heartbeat", error); errors.push("heartbeat"); }
  return { offers, reminders, notices, retried, weekly, errors };
}

/**
 * Retention (A-011), once a day: enforce_retention() deletes or anonymises what has passed its period
 * (Settings → retention_*; counts only in audit_log). Then the 30-day notices go out and the logins of
 * people erased for inactivity are deleted.
 */
async function dailyRetention(cfg: Settings) {
  if (cfg.last_retention_at && Date.now() - new Date(cfg.last_retention_at).getTime() < 23 * 3_600_000) return;
  const { data, error } = await db().rpc("enforce_retention", {});
  if (error) throw error;
  const res = data as { warn_health?: { profile_id: string; delete_on: string }[]; warn_inactive?: { profile_id: string; delete_on: string }[]; erased_users?: { user_id: string | null }[] };
  const notices = [
    ...(res.warn_health ?? []).map((w) => ({ ...w, template: "health_expiring" as const })),
    ...(res.warn_inactive ?? []).map((w) => ({ ...w, template: "account_inactive" as const })),
  ];
  const people = await profilesById(notices.map((n) => n.profile_id));
  await pool(notices, 5, async (n) => {
    const p = people.get(n.profile_id);
    if (!p?.email) return;
    await notify({ profileId: p.id, email: p.email }, n.template, { name: p.full_name ?? undefined, when: longDate(n.delete_on) },
      { dedupeKey: `${n.template}:${p.id}:${n.delete_on.slice(0, 10)}` });
  });
  for (const u of res.erased_users ?? []) {
    if (!u.user_id) continue;
    const { error: e } = await db().auth.admin.deleteUser(u.user_id);
    if (e) console.error("retention: auth user delete failed (profile already erased)", u.user_id, e);
  }
}

/** Reminders due now (one query per offset, already-reminded bookings left out in SQL), five at a time. */
async function sendReminders(cfg: Settings) {
  let sent = 0;
  for (const offset of [...cfg.reminder_offsets_minutes].sort((a, b) => a - b)) { // e.g. [120, 1440]
    const { data: rows, error } = await db().rpc("due_reminders", { p_offset: offset });
    if (error) throw error;
    if (!rows?.length) continue;
    const people = await profilesById(rows.map((r) => r.profile_id));
    const template = offset <= 180 ? "reminder_2h" : "reminder_24h";
    await pool(rows, 5, async (b) => {
      try {
        const p = people.get(b.profile_id);
        if (!p) return;
        const s = await sessionInfo(b.session_id);
        await notify({ profileId: p.id, email: p.email, phone: p.phone }, template,
          { name: p.full_name ?? undefined, ...tmpl(s), day: dayWord(s.starts_at), when: offset <= 180 ? time(s.starts_at) : spokenDateTime(s.starts_at),
            note: s.type.kind === "event" ? undefined : "Remember your grip socks · arrive 5–10 minutes early." },
          { sms: offset <= 180, bookingId: b.booking_id, sessionId: s.id, dedupeKey: `reminder:${offset}:${b.booking_id}` });
        sent++;
      } catch (e) {
        console.error("reminder", b.booking_id, e);
      }
    });
  }
  return sent;
}

/** Profiles by id in one query (chunks of 200). Erased profiles are left out. */
async function profilesById(ids: string[]) {
  const unique = [...new Set(ids)];
  const out = new Map<string, Profile>();
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await db().from("profiles").select("*").in("id", unique.slice(i, i + 200)).is("deleted_at", null);
    if (error) throw error;
    for (const p of data ?? []) out.set(p.id, p);
  }
  return out;
}

/** Dedupe keys (email channel) that already have an Outbox row, so the tick doesn't re-render them every run. */
async function alreadyInOutbox(keys: string[]) {
  const have = new Set<string>();
  for (let i = 0; i < keys.length; i += 200) {
    const { data, error } = await db().from("notifications").select("dedupe_key").in("dedupe_key", keys.slice(i, i + 200).map((k) => `${k}:email`));
    if (error) throw error;
    for (const r of data ?? []) if (r.dedupe_key) have.add(r.dedupe_key.slice(0, -":email".length));
  }
  return have;
}

type Step = <T>(name: string, fn: () => Promise<T>, fallback: T) => Promise<T>;
type Notice = { profileId: string; key: string; send: (p: Profile) => Promise<unknown> };

/** Expire credits; warn about expiring credits (7 days), low credits (1 left) and renewals (3 days). */
async function creditAndRenewalNotices(cfg: Settings, step: Step) {
  await step("expire_credits", async () => { const { error } = await db().rpc("expire_credits"); if (error) throw error; }, undefined);
  const now = Date.now();
  const in7 = new Date(now + cfg.expiry_reminder_days * 86_400_000).toISOString();
  const notices: Notice[] = [];

  // Unpaid package requests expire (default 48h) and the client is told.
  await step("expire_requests", async () => {
    const { data: expiredReqs, error } = await db().rpc("expire_unpaid_requests");
    if (error) throw error;
    const ids = ((expiredReqs ?? []) as unknown as (string | { expire_unpaid_requests: string })[]).map((row) => (typeof row === "string" ? row : row.expire_unpaid_requests));
    if (!ids.length) return;
    const { data: pays, error: e2 } = await db().from("payments").select("id, profile_id, description").in("id", ids);
    if (e2) throw e2;
    for (const pay of pays ?? []) if (pay.profile_id) notices.push({ profileId: pay.profile_id, key: `request-expired:${pay.id}`, send: (p) => notify({ profileId: p.id, email: p.email }, "payment_request",
      { name: p.full_name ?? undefined, className: pay.description, note: `We didn't receive payment within ${cfg.unpaid_request_expiry_hours} hours, so this request has expired. You're welcome to request it again any time.` },
      { dedupeKey: `request-expired:${pay.id}` }) });
  }, undefined);

  await step("expiring", async () => {
    const { data: expiring, error } = await db().from("credit_lots").select("id, profile_id, credit_kind, remaining, expires_at, membership_id")
      .gt("remaining", 0).gt("expires_at", new Date(now).toISOString()).lte("expires_at", in7).is("membership_id", null); // membership credits renew; the renewal notice covers them
    if (error) throw error;
    const labels = await kindLabels(); // once per tick (A-025)
    for (const lot of expiring ?? []) notices.push({ profileId: lot.profile_id, key: `expiring:${lot.id}`, send: (p) => notify({ profileId: p.id, email: p.email }, "credits_expiring",
      { name: p.full_name ?? undefined, note: expiringNote(lot.remaining, labelOf(labels, lot.credit_kind), lot.expires_at!) },
      { dedupeKey: `expiring:${lot.id}` }) });
  }, undefined);

  // Low credits: exactly 1 usable credit left of a kind (once per lot set), worked out in SQL.
  await step("low_credits", async () => {
    const { data: low, error } = await db().rpc("low_credit_groups");
    if (error) throw error;
    const labels = await kindLabels();
    for (const g of low ?? []) notices.push({ profileId: g.profile_id, key: `low:${g.lot_ids}`, send: (p) => notify({ profileId: p.id, email: p.email }, "credits_low",
      { name: p.full_name ?? undefined, className: labelOf(labels, g.credit_kind) }, { dedupeKey: `low:${g.lot_ids}` }) });
  }, undefined);

  // Renewal reminders 3 days ahead.
  await step("renewals", async () => {
    const { data: due, error } = await db().from("memberships").select("id, profile_id, provider, current_period_end, cancel_at_period_end, products!memberships_product_id_fkey(name, price_cents)")
      .eq("status", "active").eq("cancel_at_period_end", false)
      .gt("current_period_end", new Date(now).toISOString()).lte("current_period_end", new Date(now + 3 * 86_400_000).toISOString());
    if (error) throw error;
    for (const m of due ?? []) notices.push({ profileId: m.profile_id, key: `renewal:${m.id}:${m.current_period_end}`, send: (p) => notify({ profileId: p.id, email: p.email }, "renewal_upcoming",
      { name: p.full_name ?? undefined, className: m.products?.name, when: spokenDateTime(m.current_period_end).split(",")[0],
        note: m.provider === "stripe" ? "It renews automatically; manage or cancel any time from your Membership page." : `Renew at the studio (${eur(m.products?.price_cents ?? 0)}, cash or card) to keep your classes coming.` },
      { dedupeKey: `renewal:${m.id}:${m.current_period_end}` }) });
  }, undefined);

  // Only what hasn't been sent yet, with the profiles in one query, five at a time.
  return step("notices_send", async () => {
    const have = await alreadyInOutbox(notices.map((n) => n.key));
    const todo = notices.filter((n) => !have.has(n.key));
    const people = await profilesById(todo.map((n) => n.profileId));
    let n = 0;
    await pool(todo, 5, async (x) => {
      const p = people.get(x.profileId);
      if (!p) return;
      try { await x.send(p); n++; } catch (e) { console.error("notice", x.key, e); }
    });
    return n;
  }, 0);
}
