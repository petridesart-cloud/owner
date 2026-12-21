"use client";
import { useState, useTransition } from "react";
import { ChevronDown } from "lucide-react";
import { ActionForm } from "@/components/ActionForm";
import { Field, inputClass } from "@/components/ui";
import type { ActionResult } from "@/lib/errors";

/**
 * Her note (21 Dec): a confirmed closure can be changed. New dates: days added are closed (their classes
 * cancelled, clients told), days removed open again with their classes. "Open these days" removes it.
 */
export function ConfirmedClosure({ c, range, edit, remove }: {
  c: { id: string; name: string; starts_on: string; ends_on: string }; range: string;
  edit: (s: ActionResult, f: FormData) => Promise<ActionResult>;
  remove: () => Promise<ActionResult>;
}) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <li>
      <details className="group/c">
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-4 py-2.5 [&::-webkit-details-marker]:hidden">
          <span className="text-ink">{c.name}</span>
          <span className="flex items-center gap-2 text-ink-soft">{range}<ChevronDown aria-hidden size={16} className="transition group-open/c:rotate-180" /></span>
        </summary>
        <div className="space-y-4 bg-paper/60 px-4 pb-4 pt-1">
          <ActionForm action={edit} submit="Save changes" variant="soft"
            confirm="Save these dates? Classes on new closed days are cancelled and booked clients are told. Days you remove open again with their classes.">
            <Field id={`name-${c.id}`} label="Name"><input id={`name-${c.id}`} name="name" defaultValue={c.name} className={inputClass} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field id={`from-${c.id}`} label="From"><input id={`from-${c.id}`} name="starts_on" type="date" defaultValue={c.starts_on} className={inputClass} /></Field>
              <Field id={`to-${c.id}`} label="To (inclusive)"><input id={`to-${c.id}`} name="ends_on" type="date" defaultValue={c.ends_on} className={inputClass} /></Field>
            </div>
          </ActionForm>
          <div className="border-t border-line pt-3">
            <p className="mb-2 text-xs text-ink-soft">Want to run only a few classes on a closed day? Open the class under Classes and tap “Reopen this class”. The rest of the day stays closed.</p>
            <button type="button" disabled={pending} className="min-h-11 rounded-full border border-line bg-white px-4 text-xs font-medium text-ink"
              onClick={() => { if (confirm(`Open the studio again for ${c.name}? Its classes come back on the timetable.`)) start(async () => { const r = await remove(); setMsg({ ok: r.ok, text: r.ok ? r.message ?? "Open again." : r.error }); }); }}>
              Open these days again
            </button>
            {msg && <p role={msg.ok ? "status" : "alert"} className={`mt-2 text-sm ${msg.ok ? "text-plum-700" : "text-burgundy"}`}>{msg.text}</p>}
          </div>
        </div>
      </details>
    </li>
  );
}
