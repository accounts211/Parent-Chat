-- One run of all 50 towns takes longer than the 150 seconds an Edge
-- Function may run, so the Monday job now runs in three parts, five minutes
-- apart, each searching every third town.

select cron.unschedule(jobname) from cron.job
where jobname in ('weekly-local-events', 'weekly-local-events-1', 'weekly-local-events-2', 'weekly-local-events-3');

create or replace function public.run_weekly_events(part int, parts int)
returns bigint
language sql
security definer
set search_path = ''
as $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'weekly_events_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'weekly_events_cron_secret')
    ),
    body := jsonb_build_object('part', part, 'parts', parts),
    timeout_milliseconds := 150000
  );
$$;
revoke all on function public.run_weekly_events(int, int) from public, anon, authenticated;

select cron.schedule('weekly-local-events-1', '0 5 * * 1',  'select public.run_weekly_events(1, 3)');
select cron.schedule('weekly-local-events-2', '5 5 * * 1',  'select public.run_weekly_events(2, 3)');
select cron.schedule('weekly-local-events-3', '10 5 * * 1', 'select public.run_weekly_events(3, 3)');
