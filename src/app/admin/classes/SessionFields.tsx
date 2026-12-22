"use client";
import { useState } from "react";
import { ControlledSelect } from "@/components/ControlledSelect";
import { Checkbox, Field, inputClass } from "@/components/ui";
import { TitleFont } from "./TitleFont";

type Type = { id: string; name: string; kind: string; credit_kind: string | null; private: boolean; default_capacity: number; default_duration_minutes: number };
type Defaults = { class_type_id?: string; date?: string; time?: string; duration?: number; capacity?: number; price?: string; title?: string | null; location?: string | null; description?: string | null;
  clients_only?: boolean; what_to_bring?: string | null; event_policy?: string | null; recap?: string | null; signup_question?: string | null; title_font?: string | null };

/**
 * One form for classes and events; it follows the type she picks (her note, 22 Dec: a class at other hours asked for
 * a price). Mat, Reformer and her other class types are paid with package classes, like the timetable; only events
 * have a fee and the event options. Spots and minutes start from the type's own.
 */
export function SessionFields({ types, d = {} }: { types: Type[]; d?: Defaults }) {
  const [typeId, setTypeId] = useState(d.class_type_id ?? types[0]?.id ?? "");
  const type = types.find((t) => t.id === typeId);
  const event = type?.kind === "event";
  const own = typeId === d.class_type_id; // editing, type unchanged: this class's own numbers
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="col-span-2">
        <Field id="class_type_id" label="Class type">
          <ControlledSelect id="class_type_id" name="class_type_id" value={typeId} onChange={(e) => setTypeId(e.target.value)} className={inputClass}>
            {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </ControlledSelect>
        </Field>
      </div>
      <Field id="date" label="Date"><input id="date" name="date" type="date" required defaultValue={d.date} className={inputClass} /></Field>
      <Field id="time" label="Start time"><input id="time" name="time" type="time" required defaultValue={d.time} step={300} className={inputClass} /></Field>
      <Field id="duration" label="Minutes"><input key={typeId} id="duration" name="duration" type="number" min={10} max={600} required defaultValue={(own ? d.duration : undefined) ?? type?.default_duration_minutes ?? 50} className={inputClass} /></Field>
      <Field id="capacity" label="Spots"><input key={typeId} id="capacity" name="capacity" type="number" min={1} max={100} required defaultValue={(own ? d.capacity : undefined) ?? type?.default_capacity ?? 3} className={inputClass} /></Field>
      {event || !type?.credit_kind ? (
        <div className="col-span-2"><Field id="price" label={event ? "Event fee (€)" : "Price (€, optional)"} hint={event ? "0 makes it free (booked in one tap, no payment)." : "Leave empty for the usual price."}><input id="price" name="price" inputMode="decimal" defaultValue={d.price} className={inputClass} /></Field></div>
      ) : (
        <p className="col-span-2 rounded-2xl bg-lilac-50 px-4 py-3 text-sm text-ink">No price needed. {type.private
          ? "Private sessions aren't booked online: create it, then add the client with one of their package classes."
          : `Clients book this with a class from their ${type.name} package, like your timetable (or a trial or drop-in, if you offer one).`}</p>
      )}
      <div className="col-span-2"><Field id="title" label={event ? "Title" : "Title (optional)"} hint={event ? "e.g. SUP Pilates or Brunch & Pilates." : "Leave empty for a regular class."}><input id="title" name="title" defaultValue={d.title ?? ""} className={inputClass} /></Field></div>
      <div className="col-span-2"><Field id="location" label="Location"><input id="location" name="location" defaultValue={d.location ?? ""} className={inputClass} /></Field></div>
      <div className="col-span-2"><Field id="description" label="Description"><textarea id="description" name="description" rows={3} defaultValue={d.description ?? ""} className={`${inputClass} py-3`} /></Field></div>
      {event && <details open className="col-span-2 rounded-2xl border border-line px-4 py-2">
        <summary className="min-h-11 cursor-pointer content-center text-sm font-medium text-ink">Event options</summary>
        <div className="space-y-4 pb-3 pt-2">
          <TitleFont value={d.title_font} title={d.title} />
          <Checkbox id="clients_only" name="clients_only" defaultChecked={d.clients_only}>
            Clients only: only clients with an active package (and people you add on the event page) can see and book it. Everyone else sees it blurred.
          </Checkbox>
          <Field id="what_to_bring" label="What to bring (optional)" hint="One item per line. Leave empty to hide the section.">
            <textarea id="what_to_bring" name="what_to_bring" rows={3} defaultValue={d.what_to_bring ?? ""} className={`${inputClass} py-3`} />
          </Field>
          <Field id="signup_question" label="Question for people booking (optional)" hint="e.g. Any dietary requirements? Their answers show in the list of people booked.">
            <input id="signup_question" name="signup_question" maxLength={200} defaultValue={d.signup_question ?? ""} className={inputClass} />
          </Field>
          <Field id="event_policy" label="Event terms (optional)" hint="Payment, refunds, weather… Shown instead of the studio's cancellation policy.">
            <textarea id="event_policy" name="event_policy" rows={3} defaultValue={d.event_policy ?? ""} className={`${inputClass} py-3`} />
          </Field>
          <Field id="recap" label="After the event (optional)" hint="Shown under the event in Previous events, with the photos you add below. Leave empty to show the description instead.">
            <textarea id="recap" name="recap" rows={2} defaultValue={d.recap ?? ""} className={`${inputClass} py-3`} />
          </Field>
        </div>
      </details>}
    </div>
  );
}
