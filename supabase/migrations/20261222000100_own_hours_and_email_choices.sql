-- Her notes (22 Dec).
--
-- 1. A class she adds (or moves) onto a closed day is meant to run: clients can book it online, like a class she
--    reopened (class_sessions.open_on_closure). The timetable never creates classes on closed days, so a class
--    placed there always comes from the studio.
create or replace function public.open_class_on_closed_day() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' or new.starts_at is distinct from old.starts_at then
    new.open_on_closure := public.is_closed_on(new.starts_at);
  end if;
  return new;
end $$;
drop trigger if exists class_sessions_open_on_closed_day on public.class_sessions;
create trigger class_sessions_open_on_closed_day before insert or update of starts_at on public.class_sessions
  for each row execute function public.open_class_on_closed_day();

-- Closing a day cancels every scheduled class on it, so one that is scheduled there now was added afterwards.
update public.class_sessions set open_on_closure = true
 where status = 'scheduled' and starts_at > now() and not open_on_closure and public.is_closed_on(starts_at);

-- 2. Clients choose their emails: reminders (reminder_emails, already there) and booking updates (confirmations and
--    cancellations). Sign-in codes, payments and waitlist spots are always sent (src/lib/notifications).
alter table public.profiles add column if not exists booking_emails boolean not null default true;

-- onboard_profile v4: also saves the two choices from sign-up. The defaults keep the running app working while
-- this deploys (it calls the function without them).
drop function if exists public.onboard_profile(uuid, text, text, text, text, date, text, text, boolean, text, jsonb);
create or replace function public.onboard_profile(
  p_profile uuid, p_first text, p_last text, p_full text, p_phone text, p_dob date, p_email text,
  p_photo text, p_marketing boolean, p_version text, p_docs jsonb,
  p_reminders boolean default true, p_updates boolean default true
) returns void
language plpgsql security definer set search_path = public as $$
declare
  d record;
  n int := 0;
begin
  update public.profiles set first_name = p_first, last_name = p_last, full_name = p_full, phone = p_phone,
         date_of_birth = p_dob, email = lower(p_email), photo_consent = p_photo, marketing_email = p_marketing,
         reminder_emails = coalesce(p_reminders, true), booking_emails = coalesce(p_updates, true),
         marketing_sms = false, onboarded_at = now()
   where id = p_profile and deleted_at is null;
  if not found then raise exception 'profile_not_found' using errcode = 'P0001'; end if;

  for d in select pv.id, pv.doc, pv.version
             from jsonb_array_elements(coalesce(p_docs, '[]'::jsonb)) x
             join public.policy_versions pv on pv.id = (x->>'id')::uuid and pv.doc = x->>'doc'
            where pv.doc in ('terms', 'studio_rules', 'payments_policy', 'waiver')
  loop
    insert into public.consents (profile_id, type, granted, version, doc_version_id)
    values (p_profile, d.doc::public.consent_type, true, d.doc || ' v' || d.version, d.id);
    n := n + 1;
  end loop;
  if n < 4 then raise exception 'documents_not_accepted' using errcode = 'P0001'; end if;

  insert into public.consents (profile_id, type, granted, version) values (p_profile, 'marketing_email', p_marketing, p_version);
  if p_photo is not null then
    insert into public.consents (profile_id, type, granted, version) values (p_profile, 'photos', p_photo <> 'none', p_version || ':' || p_photo);
  end if;
end $$;
revoke all on function public.onboard_profile(uuid, text, text, text, text, date, text, text, boolean, text, jsonb, boolean, boolean) from public, anon, authenticated;
grant execute on function public.onboard_profile(uuid, text, text, text, text, date, text, text, boolean, text, jsonb, boolean, boolean) to service_role;
