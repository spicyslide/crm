-- Расписание синхронизации каждые 15 минут. ytawzfxrrsvslhrelwvj заменяется на id проекта.
select cron.unschedule(jobid) from cron.job where jobname = 'toggl-sync';
select cron.schedule('toggl-sync', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://ytawzfxrrsvslhrelwvj.supabase.co/functions/v1/toggl',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select value #>> '{}' from public.settings where key = 'cron_secret')),
    body := '{"action":"sync"}'::jsonb,
    timeout_milliseconds := 120000)
$$);
