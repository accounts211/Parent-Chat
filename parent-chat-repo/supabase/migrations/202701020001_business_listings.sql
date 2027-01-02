-- Local business listings ("List your business" at /business).
--
-- Soft plays, farms, classes, clubs and other family businesses fill in the
-- form on business.html. Their listing waits as 'pending' until an admin
-- approves it in the Members tab; then it shows on the map and in search.
-- Admins can also make a listing "featured" (shown first, labelled as an ad)
-- until a given date.
--
-- Every approved listing counts how often parents see it and tap through to
-- it, by day, so there are real figures to show businesses.
--
-- Nothing here is paid for yet, and nothing changes for parents' accounts.

create table if not exists public.businesses (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending','approved','hidden')),
  approved_at timestamptz,
  featured boolean not null default false,
  featured_until date,                  -- last day it shows as featured; null = no end date
  wants_featured boolean not null default false,  -- asked for a free founding featured spot
  name text not null check (char_length(name) between 2 and 120),
  category text not null check (category in
    ('softplay','active','classes','farm','zoo','theme','castle','garden','museum',
     'country','park','gardencentre','cafe','beach')),
  description text not null check (char_length(description) between 20 and 600),
  ages text check (char_length(ages) <= 60),
  offer text check (char_length(offer) <= 200),      -- e.g. "10% off for Parent Chat families"
  town text not null check (char_length(town) between 2 and 60),
  address text check (char_length(address) <= 200),
  postcode text check (char_length(postcode) <= 10),
  lat double precision check (lat between 49 and 61),
  lng double precision check (lng between -9 and 3),
  website text check (website ~* '^https?://' and char_length(website) <= 300),
  booking_url text check (booking_url ~* '^https?://' and char_length(booking_url) <= 300),
  -- Private: for us to reach the business. Never readable by the public.
  contact_name text not null check (char_length(contact_name) between 2 and 80),
  contact_email text not null check (contact_email ~* '^[^\s@]+@[^\s@]+\.[^\s@]+$' and char_length(contact_email) <= 200),
  contact_phone text check (char_length(contact_phone) <= 30)
);

create index if not exists businesses_status_idx on public.businesses (status);

alter table public.businesses enable row level security;

-- The public can read approved listings, and only the columns parents see.
drop policy if exists "approved businesses are public" on public.businesses;
create policy "approved businesses are public" on public.businesses
  for select to anon, authenticated using (status = 'approved');

revoke all on public.businesses from anon, authenticated;
grant select (id, name, category, description, ages, offer, town, address, postcode,
              lat, lng, website, booking_url, featured, featured_until, approved_at)
  on public.businesses to anon, authenticated;

-- Views and clicks, one row per listing per day.
create table if not exists public.business_stats (
  business_id uuid not null references public.businesses(id) on delete cascade,
  day date not null default current_date,
  views integer not null default 0,
  clicks integer not null default 0,
  primary key (business_id, day)
);
alter table public.business_stats enable row level security;
revoke all on public.business_stats from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Who is an admin: the same email allowlist the admin report uses.
-- ---------------------------------------------------------------------------
create or replace function public.business_admin_email()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select lower(u.email)
  from auth.users u
  where u.id = auth.uid() and u.email_confirmed_at is not null
    and exists (select 1 from public.admin_users a where lower(a.email) = lower(u.email));
$$;
revoke all on function public.business_admin_email() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- A business signs up. Anyone may call this; the listing always starts as
-- pending and never featured, whatever is sent.
-- ---------------------------------------------------------------------------
create or replace function public.submit_business(
  p_name text, p_category text, p_description text, p_town text,
  p_contact_name text, p_contact_email text,
  p_address text default null, p_postcode text default null,
  p_lat double precision default null, p_lng double precision default null,
  p_website text default null, p_booking_url text default null,
  p_ages text default null, p_offer text default null,
  p_contact_phone text default null, p_wants_featured boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id uuid;
  clean_email text := lower(trim(p_contact_email));
begin
  -- Simple flood protection: 3 sign-ups per email a day, 30 an hour overall.
  if (select count(*) from businesses where contact_email = clean_email and created_at > now() - interval '1 day') >= 3
     or (select count(*) from businesses where created_at > now() - interval '1 hour') >= 30 then
    raise exception 'too many sign-ups, please try again later' using errcode = '54000';
  end if;

  insert into businesses (name, category, description, town, contact_name, contact_email,
                          address, postcode, lat, lng, website, booking_url, ages, offer,
                          contact_phone, wants_featured)
  values (trim(p_name), p_category, trim(p_description), trim(p_town), trim(p_contact_name), clean_email,
          nullif(trim(p_address),''), nullif(upper(trim(p_postcode)),''), p_lat, p_lng,
          nullif(trim(p_website),''), nullif(trim(p_booking_url),''), nullif(trim(p_ages),''),
          nullif(trim(p_offer),''), nullif(trim(p_contact_phone),''), coalesce(p_wants_featured,false))
  returning id into new_id;
  return new_id;
end;
$$;
revoke all on function public.submit_business(text,text,text,text,text,text,text,text,double precision,double precision,text,text,text,text,text,boolean) from public;
grant execute on function public.submit_business(text,text,text,text,text,text,text,text,double precision,double precision,text,text,text,text,text,boolean) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- The page counts a view when a listing comes into sight, and a click when a
-- parent taps its website, booking or directions link. Only approved
-- listings count, and one call adds at most 1 to each listing.
-- ---------------------------------------------------------------------------
create or replace function public.log_business_stat(p_ids uuid[], p_kind text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_kind not in ('view','click') or p_ids is null or cardinality(p_ids) > 50 then
    return;
  end if;
  insert into business_stats (business_id, day, views, clicks)
  select b.id, current_date, case when p_kind='view' then 1 else 0 end, case when p_kind='click' then 1 else 0 end
  from businesses b
  where b.id = any(p_ids) and b.status = 'approved'
  on conflict (business_id, day) do update
    set views = business_stats.views + excluded.views,
        clicks = business_stats.clicks + excluded.clicks;
end;
$$;
revoke all on function public.log_business_stat(uuid[], text) from public;
grant execute on function public.log_business_stat(uuid[], text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Admins: every listing with its contact details and its figures.
-- ---------------------------------------------------------------------------
create or replace function public.admin_business_report()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_email text := business_admin_email();
begin
  if caller_email is null then
    raise exception 'admin access required' using errcode = '42501';
  end if;
  insert into admin_access_log (admin_email) values (caller_email);
  return coalesce((
    select jsonb_agg(to_jsonb(x) order by x.status = 'pending' desc, x.created_at desc)
    from (
      select b.*,
        coalesce((select sum(views)  from business_stats s where s.business_id=b.id and s.day > current_date - 7), 0)  as views_7d,
        coalesce((select sum(clicks) from business_stats s where s.business_id=b.id and s.day > current_date - 7), 0)  as clicks_7d,
        coalesce((select sum(views)  from business_stats s where s.business_id=b.id and s.day > current_date - 30), 0) as views_30d,
        coalesce((select sum(clicks) from business_stats s where s.business_id=b.id and s.day > current_date - 30), 0) as clicks_30d,
        coalesce((select sum(views)  from business_stats s where s.business_id=b.id), 0)  as views_all,
        coalesce((select sum(clicks) from business_stats s where s.business_id=b.id), 0)  as clicks_all
      from businesses b
      order by b.created_at desc
      limit 500
    ) x
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.admin_business_report() from public, anon;
grant execute on function public.admin_business_report() to authenticated;

-- Admins approve, hide or feature a listing.
create or replace function public.admin_update_business(
  p_id uuid, p_status text, p_featured boolean, p_featured_until date default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_email text := business_admin_email();
begin
  if caller_email is null then
    raise exception 'admin access required' using errcode = '42501';
  end if;
  if p_status not in ('pending','approved','hidden') then
    raise exception 'unknown status';
  end if;
  update businesses
     set status = p_status,
         approved_at = case when p_status='approved' then coalesce(approved_at, now()) else approved_at end,
         featured = coalesce(p_featured, false),
         featured_until = case when coalesce(p_featured,false) then p_featured_until else null end
   where id = p_id;
  insert into admin_access_log (admin_email) values (caller_email);
end;
$$;
revoke all on function public.admin_update_business(uuid, text, boolean, date) from public, anon;
grant execute on function public.admin_update_business(uuid, text, boolean, date) to authenticated;
