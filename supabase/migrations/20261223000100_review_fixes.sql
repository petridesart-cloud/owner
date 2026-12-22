-- Review of everything since the hardening pass (23 Dec). Same behaviour, fewer surprises:
--
-- 1. return_credit: nothing goes back into a voided package, and that no longer stops the class (or the whole day)
--    from being cancelled. A class she returns by hand is still refused with a message. cancel_session doesn't tell a late canceller their class is back
--    when the package it came from was voided.
-- 2. confirm_closure / edit_closure: closing today leaves the classes that already started alone.
-- 3. confirm_closure: a second confirm of the same closure changes nothing (she may have opened classes on it).
-- 4. reopen_closure_days: opened classes lose their exception once the day is open; classes of a deleted type stay
--    away; a class from an older timetable comes back when the timetable that runs now has it too; the same class
--    cancelled twice comes back once instead of failing.

create or replace function public.return_credit(p_booking uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare
  b public.bookings;
  kind public.credit_kind;
  cost int;
  d record;
  tz text := (public.settings()).timezone;
begin
  select * into b from public.bookings where id = p_booking;
  select ct.credit_kind, ct.credit_cost into kind, cost
    from public.class_sessions s join public.class_types ct on ct.id = s.class_type_id where s.id = b.session_id;

  if b.paid_with = 'credit' then
    for d in select lot_id, credit_kind, sum(delta) as spent from public.credit_ledger
              where booking_id = b.id and entry_type in ('booking_debit', 'cancel_refund') and lot_id is not null
              group by lot_id, credit_kind having sum(delta) < 0
    loop
      -- Nothing goes back to a voided package. When she returns a class herself (cancel_refund) she gets the refusal instead.
      continue when p_reason <> 'cancel_refund' and exists (select 1 from public.credit_lots where id = d.lot_id and voided_at is not null);
      update public.credit_lots set remaining = remaining - d.spent where id = d.lot_id;
      insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, booking_id, note)
        values (b.profile_id, d.lot_id, d.credit_kind, -d.spent, 'cancel_refund', b.id, p_reason);
      perform public.recalc_lot_expiry(d.lot_id);
    end loop;
  elsif b.paid_with = 'payment' then
    if kind is null then
      update public.payments set status = 'needs_refund' where id = b.payment_id and status = 'paid';
    else
      perform public.grant_lot(b.profile_id, kind, cost, (((now() at time zone tz)::date + 31)::timestamp) at time zone tz, 'Credit for cancelled class', b.payment_id, null, null, 'cancel_refund');
    end if;
  elsif b.paid_with = 'pay_at_studio' then
    update public.payments set status = 'cancelled' where id = b.payment_id and status = 'pending';
  end if;
end $$;

create or replace function public.cancel_session(p_session uuid, p_reason text)
returns table(booking_id uuid, profile_id uuid)
language plpgsql security definer set search_path = public as $$
declare
  s public.class_sessions;
  r record;
begin
  select * into s from public.class_sessions where id = p_session for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  if s.status = 'cancelled' then return; end if;

  update public.class_sessions set status = 'cancelled', cancelled_reason = p_reason where id = p_session;

  for r in select b.id, b.profile_id, b.status from public.bookings b
            where b.session_id = p_session and b.status in ('confirmed', 'held', 'late_cancelled') for update
  loop
    update public.bookings set status = 'studio_cancelled', late_refund_pending = false,
           cancelled_at = case when r.status = 'late_cancelled' then cancelled_at else now() end
     where id = r.id;
    if r.status in ('confirmed', 'late_cancelled') then
      perform public.return_credit(r.id, 'studio_cancel');
      -- They weren't coming any more, and nothing went back to a voided package: nothing to tell them.
      continue when r.status = 'late_cancelled' and exists (
        select 1 from public.credit_ledger g join public.credit_lots l on l.id = g.lot_id
         where g.booking_id = r.id and g.entry_type = 'booking_debit' and l.voided_at is not null);
      booking_id := r.id; profile_id := r.profile_id;
      return next;
    end if;
  end loop;

  update public.waitlist_entries set status = 'cancelled'
   where session_id = p_session and status in ('waiting', 'offered');
end $$;

create or replace function public.confirm_closure(p_closure uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.closures;
  tz text := (public.settings()).timezone;
  today date := (now() at time zone tz)::date;
  ids uuid[];
  people jsonb;
  frozen int;
begin
  select * into c from public.closures where id = p_closure for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  if c.confirmed then return jsonb_build_object('classes', 0, 'frozen', 0, 'people', '[]'::jsonb); end if;
  select coalesce(array_agg(s.id), '{}') into ids from public.class_sessions s
   where s.status = 'scheduled'
     and s.starts_at >= (c.starts_on::timestamp at time zone tz)
     and s.starts_at < ((c.ends_on + 1)::timestamp at time zone tz)
     and (s.starts_at > now() or (s.starts_at at time zone tz)::date < today);  -- today: only what hasn't started
  select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) into people
    from public.cancel_sessions(ids, 'The studio is closed (' || c.name || ').') x;
  frozen := public.apply_closure(p_closure);
  return jsonb_build_object('classes', cardinality(ids), 'frozen', frozen, 'people', people);
end $$;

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
   where s.status = 'scheduled' and s.starts_at > now() and (s.starts_at at time zone tz)::date = any(added);
  select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) into people
    from public.cancel_sessions(ids, 'The studio is closed (' || trim(p_name) || ').') x;
  reopened := public.reopen_closure_days(removed);
  packages := public.refreeze_lots(least(c.starts_on, p_from), trim(p_name) || ' changed');
  return jsonb_build_object('classes', cardinality(ids), 'people', people, 'reopened', reopened, 'packages', packages);
end $$;

create or replace function public.reopen_closure_days(p_days date[]) returns int
language plpgsql security definer set search_path = public as $$
declare
  tz text := (public.settings()).timezone;
  d date;
  t public.timetable_templates;
  s public.class_sessions;
  runs uuid;
  n int := 0;
begin
  foreach d in array coalesce(p_days, '{}') loop
    continue when public.day_is_closed(d);
    -- Classes she opened on the closed day are ordinary classes again.
    update public.class_sessions x set open_on_closure = false
     where x.open_on_closure and (x.starts_at at time zone tz)::date = d;

    for s in select x.* from public.class_sessions x join public.class_types ct on ct.id = x.class_type_id
              where x.status = 'cancelled' and x.cancelled_reason like 'The studio is closed (%'
                and (x.starts_at at time zone tz)::date = d and x.starts_at > now() and ct.archived_at is null
              order by x.starts_at, x.created_at desc
    loop
      continue when exists (select 1 from public.class_sessions x
                             where x.class_type_id = s.class_type_id and x.starts_at = s.starts_at and x.status = 'scheduled');
      runs := s.template_id;
      if s.template_id is not null then
        -- From a timetable: only if that one, or the one that runs now, has this class on this day.
        select tt.id into runs from public.timetable_templates tt
         where d between tt.valid_from and tt.valid_to
           and (tt.id = s.template_id or exists (select 1 from public.template_slots ts
                 where ts.template_id = tt.id and ts.class_type_id = s.class_type_id
                   and ts.weekday = extract(isodow from d) and ts.start_time = (s.starts_at at time zone tz)::time))
         order by (tt.id = s.template_id) desc, tt.created_at desc limit 1;
        continue when not found;
      end if;
      update public.class_sessions set status = 'scheduled', cancelled_reason = null, open_on_closure = false, template_id = runs
       where id = s.id;
      n := n + 1;
    end loop;

    for t in select * from public.timetable_templates where d between valid_from and valid_to loop
      n := n + public.generate_sessions_range(t.id, d, d);
    end loop;
  end loop;
  return n;
end $$;

-- Classes left with the exception on a day that has opened since.
update public.class_sessions set open_on_closure = false
 where open_on_closure and starts_at > now() and not public.is_closed_on(starts_at);
