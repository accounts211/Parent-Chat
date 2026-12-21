-- Only Premium members (and approved admins) may mark an event as featured.
--
-- Before this, the "Feature this event" checkbox was only blocked in the page.
-- The database accepted featured = true from any signed-in member, so anyone
-- could post a featured event by calling the API directly.
--
-- This adds a check that runs inside the database on every new event and on
-- every edit. It applies to requests from the app (the anon and authenticated
-- roles). The Stripe webhook, the Supabase dashboard and other server-side
-- tools are not affected.

-- True when the signed-in caller is a Premium member, or a confirmed admin
-- listed in admin_users. Runs with elevated rights so it can read the
-- caller's own auth record; it only ever answers for the caller.
create or replace function public.can_feature_events()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    exists (
      select 1 from public.members m
      where m.id = auth.uid() and m.premium
    )
    or exists (
      select 1
      from auth.users u
      join public.admin_users a on lower(a.email) = lower(u.email)
      where u.id = auth.uid() and u.email_confirmed_at is not null
    )
  );
$$;

revoke all on function public.can_feature_events() from public;
grant execute on function public.can_feature_events() to anon, authenticated;

-- Rejects an app request that creates a featured event, or turns an existing
-- event into a featured one, unless the caller may feature events. Leaving an
-- already-featured event featured (for example after Premium lapses) is
-- allowed, and so is un-featuring it.
create or replace function public.enforce_featured_events()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  -- Server-side roles (service_role, postgres) are trusted and skip the check.
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if new.featured
     and (tg_op = 'INSERT' or not coalesce(old.featured, false)) then
    if not public.can_feature_events() then
      raise exception 'Only Premium members can post featured events'
        using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_featured_events() from public, anon, authenticated;

drop trigger if exists trg_enforce_featured_events on public.events;
create trigger trg_enforce_featured_events
before insert or update of featured on public.events
for each row execute function public.enforce_featured_events();

-- Members must not be able to make themselves Premium when they sign up.
-- schema.sql only grants insert on (id, email, name, town), but Supabase also
-- gives the app roles a table-wide insert grant by default, which lets a new
-- member include premium = true in their sign-up row. Replace it with the
-- column-only grant the sign-up page actually needs.
revoke insert on public.members from anon, authenticated;
grant insert (id, email, name, town) on public.members to authenticated;
