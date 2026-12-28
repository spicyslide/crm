-- CRM: заказчики → проекты → этапы, время из Toggl, ставки, выплаты, комментарии.
-- Запускается целиком в Supabase SQL Editor. Повторный запуск безопасен.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Доступ только владельцу
create or replace function public.is_owner() returns boolean
language sql stable as $$
  select coalesce(auth.jwt() ->> 'email', '') = 'spicyslide@gmail.com'
$$;

create table if not exists public.clients (
  id bigint generated always as identity primary key,
  toggl_id bigint unique,
  name text not null,
  notes text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.projects (
  id bigint generated always as identity primary key,
  toggl_id bigint unique,
  client_id bigint references public.clients(id) on delete set null,
  name text not null,
  default_rate numeric not null default 1800,
  discount_pct numeric not null default 0 check (discount_pct >= 0 and discount_pct <= 100),
  created_at timestamptz not null default now()
);

create table if not exists public.stages (
  id bigint generated always as identity primary key,
  project_id bigint not null references public.projects(id) on delete cascade,
  name text not null,
  rate numeric,                       -- null = ставка проекта
  created_at timestamptz not null default now(),
  unique (project_id, name)
);
-- своя дата «оплачено по» для этапа (если отличается от общей)
alter table public.stages add column if not exists paid_until date;

create table if not exists public.entries (
  toggl_id bigint primary key,
  project_id bigint references public.projects(id) on delete set null,
  stage_id bigint references public.stages(id) on delete set null,
  description text not null default '',
  start_at timestamptz not null,
  duration integer not null,          -- секунды; < 0 — запись ещё идёт
  updated_at timestamptz
);
create index if not exists entries_stage_idx on public.entries(stage_id);
create index if not exists entries_start_idx on public.entries(start_at);

create table if not exists public.comments (
  id bigint generated always as identity primary key,
  stage_id bigint not null references public.stages(id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.payments (
  id bigint generated always as identity primary key,
  paid_on date not null default current_date,
  amount numeric not null check (amount > 0),
  note text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.payment_allocations (
  id bigint generated always as identity primary key,
  payment_id bigint not null references public.payments(id) on delete cascade,
  stage_id bigint not null references public.stages(id) on delete cascade,
  amount numeric not null check (amount > 0)
);
create index if not exists alloc_stage_idx on public.payment_allocations(stage_id);

create table if not exists public.settings (
  key text primary key,
  value jsonb not null
);

create table if not exists public.sync_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  ok boolean not null,
  message text not null,
  details jsonb
);

-- Время по этапам и дням (часовой пояс владельца)
create or replace view public.stage_days with (security_invoker = on) as
select e.stage_id, e.project_id,
       (e.start_at at time zone 'Asia/Tbilisi')::date as day,
       -- каждая запись округляется вверх до целой минуты: начатая минута считается полностью
       sum(ceil((case when e.duration >= 0 then e.duration
                     else greatest(0, extract(epoch from now() - e.start_at)) end) / 60.0) * 60)::bigint as secs,
       max(e.start_at) as last_at
from public.entries e
where e.stage_id is not null
group by 1, 2, 3;

create or replace view public.stage_totals with (security_invoker = on) as
select s.id as stage_id, s.project_id, s.name, s.rate as own_rate,
       coalesce(s.rate, p.default_rate) as rate,
       coalesce(sum(d.secs), 0)::bigint as secs,
       count(d.day)::int as days,
       min(d.day) as first_day,
       max(d.last_at) as last_at,
       round(coalesce(sum(d.secs), 0) / 3600.0 * coalesce(s.rate, p.default_rate)) as cost,
       round(coalesce(sum(d.secs), 0) / 3600.0 * coalesce(s.rate, p.default_rate) * (1 - p.discount_pct / 100.0)) as cost_net,
       coalesce((select sum(a.amount) from public.payment_allocations a where a.stage_id = s.id), 0) as paid,
       -- всё, что заработано до даты paid_until включительно, считается оплаченным ранее
       round(coalesce(sum(d.secs) filter (where d.day <= coalesce(s.paid_until, (select (value #>> '{}')::date from public.settings where key = 'paid_until'))), 0)
             / 3600.0 * coalesce(s.rate, p.default_rate) * (1 - p.discount_pct / 100.0)) as prepaid
from public.stages s
join public.projects p on p.id = s.project_id
left join public.stage_days d on d.stage_id = s.id
group by s.id, p.id;

-- Выплата: с распределением по этапам или автоматически (сначала самые старые этапы)
create or replace function public.record_payment(p_paid_on date, p_amount numeric, p_note text, p_alloc jsonb)
returns bigint language plpgsql as $$
declare
  pid bigint; left_amt numeric := p_amount; r record; take numeric;
begin
  if not public.is_owner() then raise exception 'нет доступа'; end if;
  insert into public.payments(paid_on, amount, note) values (p_paid_on, p_amount, coalesce(p_note, '')) returning id into pid;
  if p_alloc is not null and jsonb_array_length(p_alloc) > 0 then
    insert into public.payment_allocations(payment_id, stage_id, amount)
    select pid, (x->>'stage_id')::bigint, (x->>'amount')::numeric
    from jsonb_array_elements(p_alloc) x where (x->>'amount')::numeric > 0;
  else
    for r in select stage_id, cost_net - paid - prepaid as due from public.stage_totals
             where cost_net - paid - prepaid > 0 order by first_day nulls last, stage_id loop
      exit when left_amt <= 0;
      take := least(left_amt, r.due);
      insert into public.payment_allocations(payment_id, stage_id, amount) values (pid, r.stage_id, take);
      left_amt := left_amt - take;
    end loop;
  end if;
  return pid;
end $$;

-- Этапы, оставшиеся без записей (переименованы в Toggl), без комментариев, выплат и своей ставки
create or replace function public.cleanup_empty_stages() returns int language sql as $$
  with d as (
    delete from public.stages s
    where not exists (select 1 from public.entries e where e.stage_id = s.id)
      and not exists (select 1 from public.comments c where c.stage_id = s.id)
      and not exists (select 1 from public.payment_allocations a where a.stage_id = s.id)
      and s.rate is null
    returning 1)
  select count(*)::int from d
$$;
revoke execute on function public.cleanup_empty_stages() from public, anon, authenticated;

-- Права и RLS
do $$
declare t text;
begin
  foreach t in array array['clients','projects','stages','entries','comments','payments','payment_allocations','settings','sync_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists owner_all on public.%I', t);
    execute format('create policy owner_all on public.%I for all to authenticated using (public.is_owner()) with check (public.is_owner())', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;
grant select on public.stage_days, public.stage_totals to authenticated;
-- серверная функция синхронизации работает с правами service_role
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
grant execute on function public.record_payment(date, numeric, text, jsonb) to authenticated;

-- Секрет для запуска синхронизации по расписанию (генерируется здесь, нигде не вводится руками)
insert into public.settings(key, value)
values ('cron_secret', to_jsonb(encode(gen_random_bytes(24), 'hex')))
on conflict (key) do nothing;
insert into public.settings(key, value) values ('default_rate', '1800'::jsonb) on conflict (key) do nothing;
insert into public.settings(key, value) values ('paid_until', '"2026-12-07"'::jsonb) on conflict (key) do nothing;
-- Письмо на оплату: адресаты (меняются в «Настройки и Toggl»)
insert into public.settings(key, value) values ('mail_to', '"elena.spasibko@tooltech.ru"'::jsonb) on conflict (key) do nothing;
insert into public.settings(key, value) values ('mail_cc', '"mi@tooltech.ru"'::jsonb) on conflict (key) do nothing;

-- Еженедельная резервная копия: её забирает GitHub Actions закрытого репозитория crm-backup по отдельному ключу.
-- Ключ генерируется здесь и даёт только чтение копии. Секреты из settings в копию не попадают (список ключей ниже).
insert into public.settings(key, value)
values ('backup_secret', to_jsonb(encode(gen_random_bytes(24), 'hex')))
on conflict (key) do nothing;

create or replace function public.backup_export(p_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  secret text := (select value #>> '{}' from public.settings where key = 'backup_secret');
  t jsonb;
begin
  if secret is null or p_key is null or p_key <> secret then raise exception 'нет доступа'; end if;
  t := jsonb_build_object(
    'clients',             (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]') from public.clients x),
    'projects',            (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]') from public.projects x),
    'stages',              (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]') from public.stages x),
    'entries',             (select coalesce(jsonb_agg(to_jsonb(x) order by x.toggl_id), '[]') from public.entries x),
    'comments',            (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]') from public.comments x),
    'payments',            (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]') from public.payments x),
    'payment_allocations', (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]') from public.payment_allocations x),
    'settings',            (select coalesce(jsonb_agg(to_jsonb(x) order by x.key), '[]') from public.settings x
                            where x.key in ('default_rate', 'paid_until', 'mail_to', 'mail_cc')));
  return jsonb_build_object('app', 'Sapa', 'version', 1, 'created_at', now(),
    'counts', (select jsonb_object_agg(e.key, jsonb_array_length(e.value)) from jsonb_each(t) e),
    'tables', t);
end $$;
revoke execute on function public.backup_export(text) from public, authenticated;
grant execute on function public.backup_export(text) to anon;

-- Ключ для секрета BACKUP_KEY в репозитории crm-backup (виден в результате запуска)
select value #>> '{}' as backup_key from public.settings where key = 'backup_secret';
