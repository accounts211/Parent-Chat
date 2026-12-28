-- Admin view: who has signed up and who is posting.
--
-- 1. Close a gap: signed-in users could insert their own members row with
--    is_admin or premium set to true. New rows may now only set the columns
--    the sign-up form sends.
-- 2. Admin access now comes from the admin_users email allowlist, checked
--    against the caller's confirmed sign-in email in auth.users.
-- 3. The report adds events, replies, headline counts, sign-ups by week and
--    how much each member has posted.

revoke insert on public.members from anon, authenticated;
grant insert (id, email, name, town) on public.members to authenticated;

create or replace function public.admin_dashboard_report()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_email text;
begin
  select lower(u.email) into caller_email
  from auth.users u
  where u.id = auth.uid() and u.email_confirmed_at is not null;

  if caller_email is null or not exists (
    select 1 from public.admin_users where lower(email) = caller_email
  ) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  insert into public.admin_access_log (admin_email) values (caller_email);

  return jsonb_build_object(
    'generated_at', now(),
    'summary', jsonb_build_object(
      'members',        (select count(*) from members),
      'members_7d',     (select count(*) from members where joined > now() - interval '7 days'),
      'members_30d',    (select count(*) from members where joined > now() - interval '30 days'),
      'events',         (select count(*) from events),
      'events_7d',      (select count(*) from events where created_at > now() - interval '7 days'),
      'events_upcoming',(select count(*) from events where event_date >= current_date),
      'listings',       (select count(*) from market_listings),
      'listings_7d',    (select count(*) from market_listings where created_at > now() - interval '7 days'),
      'listings_sold',  (select count(*) from market_listings where sold),
      'threads',        (select count(*) from forum_threads),
      'replies',        (select count(*) from forum_replies),
      'reports',        (select count(*) from reports),
      'active_posters', (select count(distinct p) from (
                           select posted_by p from events
                           union all select posted_by from market_listings
                           union all select posted_by from forum_threads
                           union all select posted_by from forum_replies) x
                         where p is not null)
    ),
    'signups_by_week', coalesce((
      select jsonb_agg(jsonb_build_object('week', w, 'count', c) order by w)
      from (
        select date_trunc('week', joined)::date w, count(*) c
        from members
        where joined > now() - interval '12 weeks'
        group by 1
      ) s
    ), '[]'::jsonb),
    'members', coalesce((
      select jsonb_agg(to_jsonb(m) order by m.joined desc)
      from (
        select mb.id, mb.name, mb.email, mb.town, mb.premium, mb.joined,
          (select count(*) from events e where e.posted_by = mb.id) as events,
          (select count(*) from market_listings l where l.posted_by = mb.id) as listings,
          (select count(*) from forum_threads t where t.posted_by = mb.id)
            + (select count(*) from forum_replies r where r.posted_by = mb.id) as forum
        from members mb
        order by mb.joined desc
        limit 500
      ) m
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(to_jsonb(e) order by e.created_at desc)
      from (
        select id, title, event_date, town, author, featured, created_at
        from events order by created_at desc limit 200
      ) e
    ), '[]'::jsonb),
    'listings', coalesce((
      select jsonb_agg(to_jsonb(l) order by l.created_at desc)
      from (
        select id, title, price, cond, category, town, author, sold, sold_at, created_at
        from market_listings order by created_at desc limit 200
      ) l
    ), '[]'::jsonb),
    'threads', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at desc)
      from (
        select t.id, t.title, t.town, t.author, t.created_at,
          (select count(*) from forum_replies r where r.thread_id = t.id) as replies
        from forum_threads t order by t.created_at desc limit 200
      ) t
    ), '[]'::jsonb),
    'reports', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.created_at desc)
      from (
        select id, target_type, target_id, reason, details, created_at
        from reports order by created_at desc limit 200
      ) r
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.admin_dashboard_report() from public, anon;
grant execute on function public.admin_dashboard_report() to authenticated;
