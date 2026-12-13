-- Her notes (13 Dec): finished packages are locked; she can end a package now or void one approved by mistake.
--
-- 1. A package is FINISHED when every class is used (no classes left and none of its booked classes still to
--    come) or when she voided it. Nothing can add classes to a finished package, from any path (trigger).
--    A cancelled class still goes back to the exact package it was taken from (return_credit, unchanged): that
--    package can't be finished then, because the cancelled class is still to come.
-- 2. admin_adjust_lot 'end_now': the package ends today; classes left expire (ledger 'expiry').
-- 3. admin_void_lot: a package approved by mistake is voided: no classes left (ledger), hidden from the client,
--    shown to the studio as "Voided"; optionally its payment is cancelled too (no money was received).
--    The ledger stays append-only (her accounting record), so a package is voided, never deleted.

alter table public.credit_lots add column if not exists voided_at timestamptz;
alter table public.credit_lots add column if not exists void_reason text;

create or replace function public.lot_is_finished(p_lot uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select l.voided_at is not null
      or (l.remaining = 0 and not exists (
            select 1 from public.credit_ledger g
              join public.bookings b on b.id = g.booking_id
              join public.class_sessions s on s.id = b.session_id
             where g.lot_id = l.id and g.entry_type = 'booking_debit' and s.starts_at > now()))
    from public.credit_lots l where l.id = p_lot
$$;
revoke execute on function public.lot_is_finished(uuid) from public, anon, authenticated;
grant execute on function public.lot_is_finished(uuid) to service_role;

-- No classes ever go back into a finished (fully used or voided) package.
create or replace function public.guard_finished_lot() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.remaining > old.remaining or new.total > old.total) and public.lot_is_finished(old.id) then
    raise exception 'package_completed' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists credit_lots_finished_guard on public.credit_lots;
create trigger credit_lots_finished_guard before update of remaining, total on public.credit_lots
  for each row execute function public.guard_finished_lot();

-- admin_adjust_lot v5: 'end_now' added; the other actions are unchanged (v4, 20261106000905).
create or replace function public.admin_adjust_lot(
  p_lot uuid, p_action text, p_days int, p_date date, p_credits int, p_reason text, p_actor uuid
) returns void
language plpgsql security definer set search_path = public as $$
declare
  l public.credit_lots;
  tz text := (public.settings()).timezone;
  new_end timestamptz;
  eff int;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required' using errcode = 'P0001'; end if;
  select * into l from public.credit_lots where id = p_lot for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  if l.voided_at is not null then raise exception 'package_voided' using errcode = 'P0001'; end if;

  if p_action = 'freeze' then
    if p_date is null or coalesce(p_days, 0) < 1 or p_days > 365 then raise exception 'bad_days' using errcode = 'P0001'; end if;
    if exists (select 1 from public.credit_ledger g join public.bookings b on b.id = g.booking_id
                 join public.class_sessions s on s.id = b.session_id
                where g.lot_id = l.id and g.entry_type = 'booking_debit' and b.status = 'confirmed'
                  and (s.starts_at at time zone tz)::date between p_date and p_date + p_days - 1) then
      raise exception 'booked_in_freeze' using errcode = 'P0001';
    end if;
    eff := case when l.validity_days is not null then greatest(p_days - public.closed_days(p_date, p_date + p_days), 0) else p_days end;
    if l.validity_days is not null and l.validity_days + eff > 366 then raise exception 'bad_days' using errcode = 'P0001'; end if;
    insert into public.lot_freezes (lot_id, starts_on, ends_on, reason) values (l.id, p_date, p_date + p_days - 1, p_reason);
    if l.validity_days is not null then
      update public.credit_lots set validity_days = validity_days + eff where id = l.id;
      perform public.recalc_lot_expiry(l.id);
    elsif l.expires_at is not null then
      update public.credit_lots set expires_at = public.add_local_days(expires_at, eff) where id = l.id;
    end if;
    insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note, actor_profile_id)
      values (l.profile_id, l.id, l.credit_kind, 0, 'freeze_extension',
              format('Frozen %s – %s', to_char(p_date, 'DD.MM.YYYY'), to_char(p_date + p_days - 1, 'DD.MM.YYYY')) || ': ' || p_reason, p_actor);

  elsif p_action = 'extend' then
    if coalesce(p_days, 0) < 1 or p_days > 365 then raise exception 'bad_days' using errcode = 'P0001'; end if;
    if l.validity_days is not null then
      if l.validity_days + p_days > 366 then raise exception 'bad_days' using errcode = 'P0001'; end if;
      update public.credit_lots set validity_days = validity_days + p_days where id = l.id;
      perform public.recalc_lot_expiry(l.id);
    elsif l.expires_at is not null then
      update public.credit_lots set expires_at = public.add_local_days(expires_at, p_days) where id = l.id;
    else
      raise exception 'no_end_date' using errcode = 'P0001';
    end if;
    insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note, actor_profile_id)
      values (l.profile_id, l.id, l.credit_kind, 0, 'admin_adjustment', format('Extended %s days', p_days) || ': ' || p_reason, p_actor);

  elsif p_action = 'end' then
    if p_date is null then raise exception 'bad_date' using errcode = 'P0001'; end if;
    new_end := (p_date + 1)::timestamp at time zone tz;
    if new_end <= now() then raise exception 'bad_date' using errcode = 'P0001'; end if;
    if exists (select 1 from public.credit_ledger g join public.bookings b on b.id = g.booking_id
                 join public.class_sessions s on s.id = b.session_id
                where g.lot_id = l.id and g.entry_type = 'booking_debit' and b.status = 'confirmed' and s.starts_at >= new_end) then
      raise exception 'booked_after' using errcode = 'P0001';
    end if;
    update public.credit_lots set validity_days = null, expires_at = new_end, started_at = coalesce(started_at, now()) where id = l.id;
    insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note, actor_profile_id)
      values (l.profile_id, l.id, l.credit_kind, 0, 'admin_adjustment', 'Ends ' || to_char(p_date, 'DD.MM.YYYY') || ': ' || p_reason, p_actor);

  elsif p_action = 'end_now' then
    -- Ends straight away: no more bookings with it; the classes left expire. Booked classes still to come stop it.
    if exists (select 1 from public.credit_ledger g join public.bookings b on b.id = g.booking_id
                 join public.class_sessions s on s.id = b.session_id
                where g.lot_id = l.id and g.entry_type = 'booking_debit' and b.status = 'confirmed' and s.starts_at > now()) then
      raise exception 'has_upcoming' using errcode = 'P0001';
    end if;
    update public.credit_lots set validity_days = null, expires_at = now(), started_at = coalesce(started_at, now()), remaining = 0 where id = l.id;
    insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note, actor_profile_id)
      values (l.profile_id, l.id, l.credit_kind, -l.remaining, 'expiry', 'Ended by the studio: ' || p_reason, p_actor);

  elsif p_action = 'add' then
    if coalesce(p_credits, 0) < 1 or p_credits > 50 then raise exception 'bad_credits' using errcode = 'P0001'; end if;
    -- A finished package stays finished (the trigger refuses it too); give classes with their own end date instead.
    if public.lot_is_finished(l.id) then raise exception 'package_completed' using errcode = 'P0001'; end if;
    update public.credit_lots set total = total + p_credits, remaining = remaining + p_credits where id = l.id;
    insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note, actor_profile_id)
      values (l.profile_id, l.id, l.credit_kind, p_credits, 'admin_adjustment', p_reason, p_actor);

  elsif p_action = 'remove' then
    if coalesce(p_credits, 0) < 1 then raise exception 'bad_credits' using errcode = 'P0001'; end if;
    if p_credits > l.remaining then raise exception 'not_enough_credits' using errcode = 'P0001'; end if;
    update public.credit_lots set remaining = remaining - p_credits where id = l.id;
    insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note, actor_profile_id)
      values (l.profile_id, l.id, l.credit_kind, -p_credits, 'admin_adjustment', p_reason, p_actor);
  else
    raise exception 'bad_action' using errcode = 'P0001';
  end if;
end $$;
revoke execute on function public.admin_adjust_lot(uuid, text, int, date, int, text, uuid) from public, anon, authenticated;
grant execute on function public.admin_adjust_lot(uuid, text, int, date, int, text, uuid) to service_role;

-- Void a package approved by mistake or created wrongly. Its past classes stay in the history; classes still
-- to come must be removed first. With p_cancel_payment its payment is cancelled too (no money received):
-- it leaves the revenue, the client's receipts and frees any discount code used on it.
create or replace function public.admin_void_lot(p_lot uuid, p_reason text, p_cancel_payment boolean, p_actor uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  l public.credit_lots;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required' using errcode = 'P0001'; end if;
  select * into l from public.credit_lots where id = p_lot for update;
  if not found then raise exception 'not_found' using errcode = 'P0001'; end if;
  if l.voided_at is not null then raise exception 'package_voided' using errcode = 'P0001'; end if;
  if exists (select 1 from public.credit_ledger g join public.bookings b on b.id = g.booking_id
               join public.class_sessions s on s.id = b.session_id
              where g.lot_id = l.id and g.entry_type = 'booking_debit' and b.status = 'confirmed' and s.starts_at > now()) then
    raise exception 'has_upcoming' using errcode = 'P0001';
  end if;
  update public.credit_lots set remaining = 0, voided_at = now(), void_reason = trim(p_reason) where id = l.id;
  insert into public.credit_ledger (profile_id, lot_id, credit_kind, delta, entry_type, note, actor_profile_id)
    values (l.profile_id, l.id, l.credit_kind, -l.remaining, 'admin_adjustment', 'Voided: ' || trim(p_reason), p_actor);
  if p_cancel_payment and l.payment_id is not null then
    update public.payments set status = 'cancelled' where id = l.payment_id and status = 'paid';
  end if;
end $$;
revoke execute on function public.admin_void_lot(uuid, text, boolean, uuid) from public, anon, authenticated;
grant execute on function public.admin_void_lot(uuid, text, boolean, uuid) to service_role;
