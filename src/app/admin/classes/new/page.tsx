import { ActionForm } from "@/components/ActionForm";
import { db } from "@/lib/supabase/admin";
import { longDate, todayKey } from "@/lib/time";
import { createSession } from "../../actions";
import { AdminTitle } from "../../ui";
import { SessionFields } from "../SessionFields";

export default async function NewClassPage({ searchParams }: { searchParams: Promise<{ day?: string }> }) {
  // Opened from a day on Classes: start on that day.
  const { day } = await searchParams;
  const date = day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= todayKey() ? day : todayKey();
  const [{ data: types }, { data: closed }] = await Promise.all([
    db().from("class_types").select("id, name, kind, credit_kind, private, default_capacity, default_duration_minutes").eq("active", true).order("sort_order"),
    db().from("closures").select("name").eq("confirmed", true).lte("starts_on", date).gte("ends_on", date).limit(1),
  ]);
  return (
    <div>
      <AdminTitle back="/admin/classes" title="New class" sub="One-off class or event. For the weekly schedule use Timetable." />
      <div className="card px-5 py-5">
        {closed?.length ? <p className="mb-4 rounded-2xl bg-lilac-50 px-4 py-3 text-sm text-ink">The studio is closed on {longDate(`${date}T12:00:00Z`)} ({closed[0].name}). Clients can still book the classes you add; the rest of the day stays closed.</p> : null}
        <ActionForm action={createSession} submit="Create class">
          <SessionFields types={types ?? []} d={{ date, time: "08:00" }} />
        </ActionForm>
      </div>
    </div>
  );
}
