# My CRM

Заказчики → проекты → этапы. Время приходит из Toggl Track, ставки, скидки, выплаты и комментарии хранятся в Supabase.

- `docs/` — веб-приложение (GitHub Pages)
- `supabase/schema.sql` — таблицы, представления, права (запускать в SQL Editor)
- `supabase/functions/toggl` — Edge Function: синхронизация с Toggl и действия из CRM
- `supabase/cron.sql` — синхронизация каждые 15 минут

Секрет `TOGGL_API_TOKEN` задаётся в Supabase → Edge Functions → Secrets.
