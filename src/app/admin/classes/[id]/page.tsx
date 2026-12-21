import Link from "next/link";
import { notFound } from "next/navigation";
import { HealthInfo } from "../../HealthInfo";
import { ActionForm } from "@/components/ActionForm";
import { Badge, Checkbox, Field, inputClass } from "@/components/ui";
import { db } from "@/lib/supabase/admin";
import { canViewHealth, getSettings } from "@/lib/auth";
import { missesCancelEmail } from "@/lib/booking";
import { dayKey, longDate, time } from "@/lib/time";
import { allowEventAccess, cancelSessionAction, manualBook, reopenSession, updateSession } from "../../actions";
import { AccessRemove } from "./AccessRemove";
import { CheckInToggle } from "../../RosterControls";
import { Attendance } from "../../Attendance";
import { AdminTitle } from "../../ui";
import { SessionFields } from "../SessionFields";
import { RosterActions } from "./RosterActions";
import { MarkPaid } from "../../PaymentButtons";
import { getMedia, type MediaItem } from "@/lib/media";
import { DeletePhoto, PhotoControls, Uploader } from "../../photos/Uploader";

export const dynamic = "force-dynamic";

export default async function SessionAdmin({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { data: s } = await db().from("class_sessions")
    .select("*, class_types(*), bookings!bookings_session_id_fkey(id, status, paid_with, source, checked_in_at, answer, note, created_at, payment_id, profiles(id, full_name, email, phone, booking_emails, photo_consent, parq_completed_at, health_mode, health_notes(note, injuries, medication, parq_yes, conditions, details, pregnancy, pregnancy_weeks, postpartum_months, bp_meds, clearance_needed, clearance_received_at))), waitlist_entries(id, status, created_at, offer_expires_at, profiles(id, full_name))")
    .eq("id", id).maybeSingle();
  if (!s) notFound();
  const [seeHealth, cfg] = await Promise.all([canViewHealth(), getSettings()]);
  const [{ data: types }, { data: clients }] = await Promise.all([
    db().from("class_types").select("*").order("sort_order"),
    db().from("profiles").select("id, full_name, email").is("deleted_at", null).eq("role", "client").order("full_name").limit(1000),
  ]);
  const { data: access } = s.clients_only
    ? await db().from("event_access").select("profile_id, profiles(full_name, email)").eq("session_id", s.id)
    : { data: [] };
  const [cover, photos] = s.class_types?.kind === "event" ? await Promise.all([getMedia(`event-cover:${s.id}`), getMedia(`event:${s.id}`)]) : [[], []];
  const roster = s.bookings.filter((b) => ["confirmed", "no_show"].includes(b.status));
  const other = s.bookings.filter((b) => ["cancelled", "late_cancelled", "studio_cancelled"].includes(b.status));
  // Cancelled by the studio and still to come: who the email didn't reach (no email, or booking emails off).
  const tell = s.status === "cancelled" && new Date(s.starts_at) > new Date()
    ? s.bookings.filter((b) => b.status === "studio_cancelled" && b.profiles && missesCancelEmail(b.paid_with, b.profiles)).map((b) => `${b.profiles!.full_name ?? "A client"}${b.profiles!.phone ? ` (${b.profiles!.phone})` : ""}`)
    : [];
  const waitlist = s.waitlist_entries.filter((w) => ["waiting", "offered"].includes(w.status)).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const past = new Date(s.starts_at) < new Date();
  // A-085: inside the cancellation cutoff, "Remove" is a late cancel unless she chooses to return the class.
  const insideCutoff = new Date(s.starts_at).getTime() - cfg.cancellation_cutoff_hours * 3_600_000 < new Date().getTime();
  const name = s.title ?? s.class_types?.name;
  const mins = Math.round((new Date(s.ends_at).getTime() - new Date(s.starts_at).getTime()) / 60000);

  return (
    <div className="space-y-6">
      <AdminTitle back="/admin/classes" title={`${time(s.starts_at)} ${name}`} sub={<>{longDate(s.starts_at)} · {roster.length}/{s.capacity} booked {s.status === "cancelled" && <Badge tone="full">Cancelled</Badge>}</>}
        action={<Link href={`/book/${s.id}`} className="text-sm underline underline-offset-4">Client view</Link>} />

      {tell.length > 0 && <p className="rounded-2xl border border-burgundy/25 bg-burgundy-soft px-4 py-3 text-sm text-burgundy">Not emailed about the cancellation: {tell.join(", ")}. Please tell them yourself.</p>}

      <section className="card overflow-hidden">
        <h2 className="display border-b border-line px-4 py-3 text-[0.95rem]">Clients</h2>
        <ul className="divide-y divide-line">
          {roster.map((b) => (
            <li key={b.id} className="flex items-start gap-3 px-4 py-3">
              {!past && <CheckInToggle bookingId={b.id} checked={!!b.checked_in_at} name={b.profiles?.full_name ?? "Client"} />}
              <div className="min-w-0 flex-1">
                <Link href={`/admin/clients/${b.profiles?.id}`} className="block truncate font-medium text-ink hover:underline">{b.profiles?.full_name ?? "Client"}</Link>
                <p className="text-xs text-ink-soft">
                  {b.status === "no_show" ? "No-show · " : ""}{b.paid_with === "credit" ? "Package class" : b.paid_with === "payment" ? "Paid" : b.paid_with === "pay_at_studio" ? "Pay at studio" : "Manual"}{b.source === "manual" ? " · added by studio" : ""}
                  {b.paid_with === "pay_at_studio" && <span className="ml-1 rounded-full bg-burgundy-soft px-2 py-0.5 font-medium text-burgundy">Unpaid</span>}
                  {b.profiles && missesCancelEmail(b.paid_with, b.profiles) && <span className="ml-1 inline-block whitespace-nowrap rounded-full bg-white px-2 py-0.5 font-medium text-ink-soft ring-1 ring-line">No booking emails</span>}
                  {b.profiles?.photo_consent === "none" && <span className="ml-1 rounded-full bg-ink px-2 py-0.5 font-medium text-paper">No photos</span>}
                  {b.profiles?.photo_consent === "no_face" && <span className="ml-1 rounded-full bg-ink/80 px-2 py-0.5 font-medium text-paper">No face</span>}
                  {b.profiles?.parq_completed_at && b.profiles.health_mode === "in_person" && <span className="ml-1 rounded-full bg-white px-2 py-0.5 font-medium text-ink-soft ring-1 ring-line">Health: tell in person</span>}
                </p>
                {b.paid_with === "pay_at_studio" && b.payment_id && <div className="mt-1.5"><MarkPaid paymentId={b.payment_id} label={b.profiles?.full_name ?? "booking"} /></div>}
                {b.answer && <p className="mt-1 text-xs text-ink"><span className="text-ink-soft">{s.signup_question ?? "Answer"}:</span> {b.answer}</p>}
                {b.note && <p className="mt-1 text-xs text-ink"><span className="text-ink-soft">Note:</span> {b.note}</p>}
                <HealthInfo h={b.profiles?.health_notes} canView={seeHealth} />
                {past && s.status === "scheduled" && (
                  <Attendance bookingId={b.id} name={b.profiles?.full_name ?? "client"} state={b.status === "no_show" ? "no_show" : b.checked_in_at ? "attended" : "unmarked"} />
                )}
                {/* On their own row under the name, so a phone never squeezes the name behind the buttons (her screenshot, 23 Nov). */}
                {!past && b.status === "confirmed" && s.status === "scheduled" && <RosterActions bookingId={b.id} sessionId={s.id} name={b.profiles?.full_name ?? "client"} past={past} insideCutoff={insideCutoff} cutoffHours={cfg.cancellation_cutoff_hours} />}
              </div>
            </li>
          ))}
          {roster.length === 0 && <li className="px-4 py-4 text-sm text-ink-soft">Nobody booked yet.</li>}
        </ul>
        {waitlist.length > 0 && (
          <div className="border-t border-line bg-lilac-50/60 px-4 py-3 text-sm">
            <p className="eyebrow mb-1.5">Waitlist</p>
            <ol className="list-decimal space-y-1 pl-5">
              {waitlist.map((w) => <li key={w.id}>{w.profiles?.full_name}{w.status === "offered" ? ` · offered until ${time(w.offer_expires_at!)}` : ""}</li>)}
            </ol>
          </div>
        )}
        {other.length > 0 && <p className="border-t border-line px-4 py-2.5 text-xs text-ink-soft">Cancelled: {other.map((b) => `${b.profiles?.full_name} (${b.status.replace("_", " ")})`).join(", ")}</p>}
      </section>

      {s.status === "scheduled" && (
        <section className="card px-5 py-5">
          <h2 className="display mb-1 text-[0.95rem]">Add a client</h2>
          <p className="mb-4 text-sm text-ink-soft">For bookings made by DM or phone. Ignores the online cutoff.</p>
          <ActionForm action={manualBook.bind(null, s.id)} submit="Add to class" variant="soft">
            <Field id="profile_id" label="Existing client">
              <select id="profile_id" name="profile_id" className={inputClass} defaultValue="">
                <option value="">New client…</option>
                {(clients ?? []).map((c) => <option key={c.id} value={c.id}>{c.full_name ?? c.email}{c.email ? ` · ${c.email}` : ""}</option>)}
              </select>
            </Field>
            <details className="rounded-2xl border border-line px-4 py-2">
              <summary className="min-h-11 cursor-pointer content-center text-sm font-medium">…or someone new</summary>
              <div className="mt-2 space-y-3 pb-2">
                <div className="grid grid-cols-2 gap-3">
                  <Field id="first_name" label="Name"><input id="first_name" name="first_name" autoComplete="off" className={inputClass} /></Field>
                  <Field id="last_name" label="Surname"><input id="last_name" name="last_name" autoComplete="off" className={inputClass} /></Field>
                </div>
                <Field id="phone" label="Phone"><input id="phone" name="phone" type="tel" className={inputClass} /></Field>
                <Field id="email" label="Email" hint="So they get the confirmation and can sign in later with this email."><input id="email" name="email" type="email" className={inputClass} /></Field>
                <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" name="adult" className="size-4 accent-ink" /> This person is 18 or over</label>
              </div>
            </details>
            <Field id="note" label="Note (optional)" hint={s.signup_question ? `e.g. their answer to: ${s.signup_question}` : "Anything you need to remember for this booking."}>
              <input id="note" name="note" maxLength={300} className={inputClass} />
            </Field>
            <fieldset className="space-y-1">
              <legend className="mb-1 text-sm font-medium">Payment</legend>
              <label className="flex min-h-11 items-center gap-2 text-sm"><input type="radio" name="mode" value="manual" defaultChecked={!s.class_types?.credit_kind} className="size-4 accent-ink" /> Already paid (outside the app)</label>
              {s.class_types?.credit_kind && <label className="flex min-h-11 items-center gap-2 text-sm"><input type="radio" name="mode" value="credit" defaultChecked className="size-4 accent-ink" /> Use one of their package classes</label>}
              <label className="flex min-h-11 items-center gap-2 text-sm"><input type="radio" name="mode" value="unpaid" className="size-4 accent-ink" /> Not paid yet (shows under Awaiting payment)</label>
              <label className="flex min-h-11 items-center gap-2 text-sm"><input type="radio" name="mode" value="free" className="size-4 accent-ink" /> Free</label>
            </fieldset>
            <Checkbox id="notify" name="notify">Email them a booking confirmation</Checkbox>
          </ActionForm>
        </section>
      )}

      <section className="card px-5 py-5">
        <h2 className="display mb-4 text-[0.95rem]">Edit class</h2>
        <ActionForm action={updateSession.bind(null, s.id)} submit="Save changes" variant="soft">
          <SessionFields types={types ?? []} d={{
            class_type_id: s.class_type_id, date: dayKey(s.starts_at), time: time(s.starts_at), duration: mins, capacity: s.capacity,
            price: s.price_cents != null ? (s.price_cents / 100).toFixed(2) : "", title: s.title, location: s.location, description: s.description,
            clients_only: s.clients_only, what_to_bring: s.what_to_bring, event_policy: s.event_policy, recap: s.recap, signup_question: s.signup_question, title_font: s.title_font,
          }} />
        </ActionForm>
      </section>

      {s.clients_only && (
        <section className="card px-5 py-5">
          <h2 className="display mb-1 text-[0.95rem]">Who can see this event</h2>
          <p className="mb-3 text-sm text-ink-soft">Clients with an active package, anyone already booked, and the people you add here. Everyone else sees it blurred as &quot;Clients only&quot;.</p>
          <ul className="mb-3 divide-y divide-line rounded-2xl border border-line text-sm">
            {(access ?? []).map((a) => (
              <li key={a.profile_id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="text-ink">{a.profiles?.full_name ?? a.profiles?.email ?? "Client"}</span>
                <AccessRemove sessionId={s.id} profileId={a.profile_id} name={a.profiles?.full_name ?? "client"} />
              </li>
            ))}
            {(access ?? []).length === 0 && <li className="px-3 py-2 text-ink-soft">Nobody added yet.</li>}
          </ul>
          <ActionForm action={allowEventAccess.bind(null, s.id)} submit="Let them see this event" variant="soft">
            <Field id="access_profile" label="Add a client">
              <select id="access_profile" name="profile_id" className={inputClass} defaultValue="">
                <option value="" disabled>Choose…</option>
                {(clients ?? []).map((cl) => <option key={cl.id} value={cl.id}>{cl.full_name ?? cl.email}</option>)}
              </select>
            </Field>
          </ActionForm>
        </section>
      )}

      {s.class_types?.kind === "event" && (
        <section className="card px-5 py-5">
          <h2 className="display mb-1 text-[0.95rem]">Event photos</h2>
          <p className="mb-4 text-sm text-ink-soft">Only your own photos, with permission from anyone in them.</p>
          <EventPhotos id={s.id} cover={cover} photos={photos} />
        </section>
      )}

      {s.status === "cancelled" && !past && (
        <section className="card px-5 py-5">
          <h2 className="display mb-1 text-[0.95rem]">Reopen class</h2>
          <p className="mb-4 text-sm text-ink-soft">
            {s.cancelled_reason?.startsWith("The studio is closed") ? "Cancelled because the studio is closed that day. Reopen it to run this class anyway: the rest of the day stays closed." : "Run this class after all."}
            {" "}It opens empty: anyone who was booked kept the class they got back and can book again.
          </p>
          <ActionForm action={reopenSession.bind(null, s.id)} submit="Reopen this class" variant="soft" confirm="Reopen this class? Clients can book it again." />
        </section>
      )}

      {s.status === "scheduled" && s.open_on_closure && !past && (
        <p className="rounded-2xl bg-lilac-50 px-4 py-3 text-sm text-ink">The studio is closed this day, but you opened this class: clients can book it.</p>
      )}

      {s.status === "scheduled" && !past && (
        <section className="card border-burgundy/25 px-5 py-5">
          <h2 className="display mb-1 text-[0.95rem] text-burgundy">Cancel class</h2>
          <p className="mb-4 text-sm text-ink-soft">Everyone booked is notified by email and SMS, and gets their class back (card-paid events are flagged for refund).</p>
          <ActionForm action={cancelSessionAction.bind(null, s.id)} submit="Cancel this class" variant="danger" confirm="Cancel this class and notify everyone booked?">
            <Field id="reason" label="Message to clients (optional)"><input id="reason" name="reason" placeholder="e.g. Instructor unwell. So sorry!" className={inputClass} /></Field>
          </ActionForm>
        </section>
      )}
    </div>
  );
}

function EventPhotos({ id, cover, photos }: { id: string; cover: MediaItem[]; photos: MediaItem[] }) {
  const thumb = (p: MediaItem, alt: string) => (
    <div className="relative size-24 overflow-hidden rounded-2xl bg-lilac-100">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={p.url} alt={alt} className="size-full object-cover" loading="lazy" />
      <DeletePhoto id={p.id} />
    </div>
  );
  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-sm font-medium text-ink">Background picture</h3>
        <p className="text-xs text-ink-soft">Shown behind the event on the Events page. Without one, the soft gradient is used.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {cover.map((p) => <div key={p.id}>{thumb(p, "Event background")}</div>)}
          <Uploader slot={`event-cover:${id}`} label="Add a background picture" single />
        </div>
      </div>
      <div>
        <h3 className="text-sm font-medium text-ink">Photos for Previous events</h3>
        <p className="text-xs text-ink-soft">After the event, these slide one after another with your few words.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {photos.map((p, i) => <div key={p.id}>{thumb(p, "Event photo")}<PhotoControls id={p.id} caption={p.caption ?? ""} first={i === 0} last={i === photos.length - 1} /></div>)}
          <Uploader slot={`event:${id}`} label="Add event photos" />
        </div>
      </div>
    </div>
  );
}
