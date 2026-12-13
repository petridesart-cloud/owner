"use client";
import { useState } from "react";
import { ActionForm } from "@/components/ActionForm";
import { Checkbox, Field, inputClass } from "@/components/ui";
import type { ActionResult } from "@/lib/errors";

type Lot = { id: string; label: string; finished?: boolean };
type Act = "extend" | "freeze" | "end" | "end_now" | "add" | "remove" | "new" | "void";

const ACTIONS: { value: Act; label: string; hint: string }[] = [
  { value: "extend", label: "Extend the end date", hint: "Adds days to the package." },
  { value: "freeze", label: "Freeze", hint: "No bookings with this package between these dates; the end date moves by the same days." },
  { value: "end", label: "End earlier", hint: "The package can be used until this date." },
  { value: "end_now", label: "End now", hint: "The package ends today: no more bookings with it, and any classes left expire. It moves to their history." },
  { value: "add", label: "Add classes to this package", hint: "They expire with the package." },
  { value: "remove", label: "Remove classes", hint: "Taken from this package." },
  { value: "new", label: "Give classes with their own end date", hint: "Separate from their packages, e.g. a goodwill class." },
  { value: "void", label: "Void (approved by mistake)", hint: "Removes the package from the client's account. Their other packages and past classes stay as they are; it stays in your history as “Voided”." },
];

/** One place to change a client's package: dates or classes. Every change is kept in the class ledger. */
export function AdjustPackage({ lots, adjustLot, giveClasses, voidLot, kinds = [{ key: "reformer", label: "Reformer" }, { key: "mat", label: "Mat" }] }: {
  lots: Lot[]; kinds?: { key: string; label: string }[];
  adjustLot: (s: ActionResult, f: FormData) => Promise<ActionResult>;
  giveClasses: (s: ActionResult, f: FormData) => Promise<ActionResult>;
  voidLot: (s: ActionResult, f: FormData) => Promise<ActionResult>;
}) {
  const [act, setAct] = useState<Act>(lots.length ? "extend" : "new");
  const info = ACTIONS.find((a) => a.value === act)!;
  const needsLot = act !== "new";
  // A finished package (every class used) stays as it is: nothing can be added to it (her note, 13 Dec).
  const choices = act === "add" ? lots.filter((l) => !l.finished) : lots;
  return (
    <div className="space-y-4">
      <Field id="adj-action" label="What do you want to do?" hint={info.hint}>
        <select id="adj-action" value={act} onChange={(e) => setAct(e.target.value as Act)} className={inputClass}>
          {ACTIONS.filter((a) => a.value === "new" || lots.length).map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
        </select>
      </Field>
      {act === "add" && choices.length === 0 ? (
        <p className="rounded-2xl bg-lilac-50 px-4 py-3 text-sm text-ink">Their packages are finished, so classes can&apos;t be added to them. Choose “Give classes with their own end date” instead.</p>
      ) : (
      <ActionForm key={act} action={act === "void" ? voidLot : needsLot ? adjustLot : giveClasses} submit={act === "void" ? "Void this package" : act === "end_now" ? "End this package now" : "Save change"}
        variant={act === "void" || act === "end_now" ? "danger" : "soft"}
        confirm={act === "void" ? "Void this package? The client will no longer see it." : act === "end_now" ? "End this package now? Any classes left in it expire." : undefined}>
        <input type="hidden" name="action" value={act} />
        {needsLot && (
          <Field id="adj-lot" label="Package">
            <select id="adj-lot" name="lot" className={inputClass}>{choices.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select>
          </Field>
        )}
        {act === "new" && (
          <Field id="adj-kind" label="Type">
            <select id="adj-kind" name="kind" className={inputClass}>{kinds.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}</select>
          </Field>
        )}
        <div className="grid grid-cols-2 gap-3">
          {act === "extend" && <Field id="adj-n" label="Days"><input id="adj-n" name="amount" type="number" min={1} max={365} defaultValue={7} className={inputClass} /></Field>}
          {act === "freeze" && <Field id="adj-date" label="From"><input id="adj-date" name="date" type="date" required className={inputClass} /></Field>}
          {act === "freeze" && <Field id="adj-to" label="To (included)"><input id="adj-to" name="to" type="date" required className={inputClass} /></Field>}
          {act === "end" && <Field id="adj-date" label="Last day"><input id="adj-date" name="date" type="date" required className={inputClass} /></Field>}
          {(act === "add" || act === "remove" || act === "new") && <Field id="adj-n" label="Classes"><input id="adj-n" name="amount" type="number" min={1} max={50} defaultValue={1} className={inputClass} /></Field>}
          {act === "new" && <Field id="adj-date" label="Valid until"><input id="adj-date" name="date" type="date" required className={inputClass} /></Field>}
        </div>
        {act === "void" && (
          <Checkbox id="adj-cancel-payment" name="cancel_payment" defaultChecked>
            No payment was received: cancel its payment too (it leaves your revenue and their receipts)
          </Checkbox>
        )}
        <Field id="adj-reason" label="Reason (kept in their history)">
          <input id="adj-reason" name="reason" required placeholder={act === "freeze" ? "Injury, travelling…" : act === "void" ? "Approved by mistake" : act === "end_now" ? "Stopped coming" : "Missed class: public holiday"} className={inputClass} />
        </Field>
      </ActionForm>
      )}
    </div>
  );
}
