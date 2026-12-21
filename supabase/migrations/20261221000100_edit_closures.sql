-- Her note (21 Dec): she can change a confirmed closure and open some classes on a closed day.
--
-- * edit_closure: new name and dates. Days added are closed like any closure (their classes cancelled, booked
--   clients get their classes back and are told). Days removed open again: the classes the closure cancelled
--   come back (empty) and days the timetable skipped get their classes; started packages lose the extra days
--   the closure gave them (recalculated, noted in the ledger). Only today or later can change.
-- * remove_closure: the same for every day of the closure, then the closure is gone.
-- * reopen_session: a cancelled class that hasn't started runs again (empty; those who were booked keep the
--   class they got back and can book again). On a day that stays closed it is an exception: online booking
--   is allowed for that class only (class_sessions.open_on_closure).

alter table public.class_sessions add column if not exists open_on_closure boolean not null default false;

-- Online bookings on closed days are refused, except for a class she opened that day.
create or replace function public.guard_closed_booking() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s public.class_sessions;
begin
  if new.status in ('held', 'confirmed') and new.source = 'online' then
    select * into s from public.class_sessions where id = new.session_id;
    if public.is_closed_on(s.starts_at) and not s.open_on_closure then
      raise exception 'studio_closed' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;

-- What the class page asks: is this class closed for booking?
create or replace function public.session_is_closed(p_session uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_closed_on(s.starts_at) and not s.open_on_closure from public.class_sessions s where s.id = p_session
$$;
revoke execute on function public.session_is_closed(uuid) from public, anon, authenticated;
grant execute on function public.session_is_closed(uuid) to service_role;

-- A local day is closed when any confirmed closure covers it.
create or replace function public.day_is_closed(p_day date) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.closures c where c.confirmed and p_day between c.starts_on and c.ends_on)
$$;

-- Days that are open again get their classes back: the ones a closure cancelled (still to come, from a
-- timetable that runs that day or added by hand), then whatever the timetable has that day and is missing.
create or replace function public.reopen_closure_days(p_days date[]) returns int
language plpgsql security definer set search_path = public as $$
declare
  tz text := (public.settings()).timezone;
  d date;
  t public.timetable_templates;
  n int := 0;
  k int;
begin
  foreach d in array coalesce(p_days, '{}') loop
    continue when public.day_is_closed(d);
    with back as (
      update public.class_sessions s set status = 'scheduled', cancelled_reason = null, open_on_closure = false
       where s.status = 'cancelled' and s.cancelled_reason like 'The studio is closed (%'
         and (s.starts_at at time zone tz)::date = d and s.starts_at > now()
         and (s.template_id is null or exists (select 1 from public.timetable_templates tt
               where tt.id = s.template_id and d between tt.valid_from and tt.valid_to))
         and not exists (select 1 from public.class_sessions x
               where x.class_type_id = s.class_type_id and x.starts_at = s.starts_at and x.status = 'scheduled')
      returning 1)
    select count(*) into k from back;
    n := n + k;
    for t in select * from public.timetable_templates where d between valid_from and valid_to loop
      n := n + public.generate_sessions_range(t.id, d, d);
    end loop;
  end loop;
  return n;
end $$;
revoke execute on function public.reopen_closure_days(date[]) from public, anon, authenticated;
grant execute on function public.reopen_closure_days(date[]) to service_role;

-- Started packages counted from the first class follow the closures in their window (compute_expiry): after a
-- change, recalculate them and note the difference in the ledger.
create or replace function public.refreeze_lots(p_from date, p_label text) returns int
language plpgsql security definer set search_path = public as $$
declare
  l public.credit_lots;
  old_exp timestamptz;
  new_exp timestamptz;
  tz text := (public.settings()).timezone;
  diff int;
  n int := 0;
begin
  for l in select * from public.credit_lots
            where validity_days is not null and started_at is not null and remaining > 0 and voided_at is null
              and expires_at > (p_from::timestamp at time zone tz)
            for update
  loop
    old_exp := l.expires_at;
    perform public.recalc_lot_expiry(l.id);
    select expires_at into new_exp from public.credit_lots where id = l.id;
    if new_exp is distinct from old_exp then
      diff := (new_exp at time zone tz)::date - (old_exp at time zone tz)::date;
      insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note)
        values (l.profile_id, l.id, l.credit_kind, 0, 'freeze_extension',
                p_label || ': ' || case when diff > 0 then '+' else '' end || diff || ' days');
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke execute on function public.refreeze_lots(date, text) from public, anon, authenticated;
grant execute on function public.refreeze_lots(date, text) to service_role;

create or replace function public.edit_closure(p_closure uuid, p_name text, p_from date, p_to date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.closures;
  tz text := (public.settings()).timezone;
  today date := (now() at time zone tz)::date;
  added date[];
  removed date[];
  ids uuid[];
  people jsonb;
  reopened int;
  packages int;
begin
  if coalesce(trim(p_name), '') = '' or p_from is null or p_to is null or p_to < p_from then
    raise exception 'bad_date' using errcode = 'P0001';
  end if;
  select * into c from public.closures where id = p_closure and confirmed for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;

  select coalesce(array_agg(d::date), '{}') into added from generate_series(p_from, p_to, interval '1 day') d
   where d::date not between c.starts_on and c.ends_on;
  select coalesce(array_agg(d::date), '{}') into removed from generate_series(c.starts_on, c.ends_on, interval '1 day') d
   where d::date not between p_from and p_to;
  -- Days already gone can't change (their classes happened or were cancelled, and packages were counted).
  if exists (select 1 from unnest(added || removed) d where d < today) then
    raise exception 'closure_past' using errcode = 'P0001';
  end if;

  update public.closures set name = trim(p_name), starts_on = p_from, ends_on = p_to where id = c.id;

  select coalesce(array_agg(s.id), '{}') into ids from public.class_sessions s
   where s.status = 'scheduled' and (s.starts_at at time zone tz)::date = any(added);
  select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) into people
    from public.cancel_sessions(ids, 'The studio is closed (' || trim(p_name) || ').') x;
  reopened := public.reopen_closure_days(removed);
  packages := public.refreeze_lots(least(c.starts_on, p_from), trim(p_name) || ' changed');
  return jsonb_build_object('classes', cardinality(ids), 'people', people, 'reopened', reopened, 'packages', packages);
end $$;
revoke execute on function public.edit_closure(uuid, text, date, date) from public, anon, authenticated;
grant execute on function public.edit_closure(uuid, text, date, date) to service_role;

create or replace function public.remove_closure(p_closure uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.closures;
  tz text := (public.settings()).timezone;
  today date := (now() at time zone tz)::date;
  days date[];
  reopened int;
  packages int;
begin
  select * into c from public.closures where id = p_closure and confirmed for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  -- A closure that has started: the days already gone stay closed, the rest open (the closure ends yesterday).
  if c.starts_on < today then
    if c.ends_on < today then raise exception 'closure_past' using errcode = 'P0001'; end if;
    select array_agg(d::date) into days from generate_series(today, c.ends_on, interval '1 day') d;
    update public.closures set ends_on = today - 1 where id = c.id;
  else
    select array_agg(d::date) into days from generate_series(c.starts_on, c.ends_on, interval '1 day') d;
    delete from public.closures where id = c.id;
  end if;
  reopened := public.reopen_closure_days(days);
  packages := public.refreeze_lots(c.starts_on, c.name || ' removed');
  return jsonb_build_object('reopened', reopened, 'packages', packages);
end $$;
revoke execute on function public.remove_closure(uuid) from public, anon, authenticated;
grant execute on function public.remove_closure(uuid) to service_role;

-- Open one cancelled class again (still to come). On a closed day it becomes an exception to the closure.
create or replace function public.reopen_session(p_session uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s public.class_sessions;
begin
  select * into s from public.class_sessions where id = p_session for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  if s.status <> 'cancelled' then raise exception 'not_cancelled' using errcode = 'P0001'; end if;
  if s.starts_at <= now() then raise exception 'class_started' using errcode = 'P0001'; end if;
  if exists (select 1 from public.class_sessions x
              where x.class_type_id = s.class_type_id and x.starts_at = s.starts_at and x.status = 'scheduled') then
    raise exception 'class_exists' using errcode = 'P0001';
  end if;
  update public.class_sessions set status = 'scheduled', cancelled_reason = null,
         open_on_closure = public.is_closed_on(s.starts_at)
   where id = s.id;
  return jsonb_build_object('open_on_closure', public.is_closed_on(s.starts_at));
end $$;
revoke execute on function public.reopen_session(uuid) from public, anon, authenticated;
grant execute on function public.reopen_session(uuid) to service_role;
