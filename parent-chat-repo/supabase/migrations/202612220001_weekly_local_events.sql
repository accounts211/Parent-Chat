-- Weekly local events ("This week near you" on the Events page).
--
-- Every Monday morning the weekly-events Edge Function searches the web for
-- family events near each town the site covers, sorts each one into a
-- category and saves it here. The page reads this table and shows visitors
-- what is on within 10 miles of their area, day by day.
--
-- This is separate from public.events (events that members post themselves),
-- which is left exactly as it is.

create table if not exists public.local_events (
  id uuid primary key default gen_random_uuid(),
  source text not null,                -- 'google_events' or 'ticketmaster'
  external_key text not null unique,   -- stops the same event being saved twice
  title text not null,
  description text,
  start_date date not null,
  end_date date not null,
  time_label text,                     -- e.g. "10 AM – 4 PM", as the listing gives it
  venue text,
  address text,
  town text,                           -- the town whose search found it
  lat double precision,
  lng double precision,
  url text,
  image_url text,
  category text not null default 'other',
  week_start date not null,            -- the Monday of the week it was found for
  fetched_at timestamptz not null default now(),
  constraint local_events_dates check (end_date >= start_date)
);

create index if not exists local_events_week_idx on public.local_events (week_start);
create index if not exists local_events_dates_idx on public.local_events (start_date, end_date);

alter table public.local_events enable row level security;

-- Anyone can read the listings (they come from public web pages).
-- Nobody can write through the API: only the Edge Function, using the
-- service role key, adds or removes rows.
drop policy if exists "local events are public" on public.local_events;
create policy "local events are public" on public.local_events
  for select to anon, authenticated using (true);

grant select on public.local_events to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Monday schedule
--
-- Runs the Edge Function at 05:00 UTC every Monday (5 AM in winter, 6 AM in
-- British Summer Time), so the week's listings are there before breakfast.
-- The function's URL and a random secret live in Vault. The cron job sends
-- the secret and the function checks it with weekly_events_secret_ok(), so
-- nobody else can set off a run (each run uses paid searches).
-- ---------------------------------------------------------------------------
select vault.create_secret('https://vhecnrfblhooigqbkizu.supabase.co/functions/v1/weekly-events', 'weekly_events_url')
where not exists (select 1 from vault.secrets where name = 'weekly_events_url');
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'weekly_events_cron_secret')
where not exists (select 1 from vault.secrets where name = 'weekly_events_cron_secret');

create or replace function public.weekly_events_secret_ok(candidate text)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1 from vault.decrypted_secrets
    where name = 'weekly_events_cron_secret' and decrypted_secret = candidate and candidate <> ''
  );
$$;
revoke all on function public.weekly_events_secret_ok(text) from public, anon, authenticated;
grant execute on function public.weekly_events_secret_ok(text) to service_role;

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('weekly-local-events')
where exists (select 1 from cron.job where jobname = 'weekly-local-events');

select cron.schedule(
  'weekly-local-events',
  '0 5 * * 1',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'weekly_events_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'weekly_events_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 150000
  );
  $$
);
