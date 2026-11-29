-- Run once in Supabase: SQL Editor -> New query -> paste -> Run. Safe to run again.

-- Accounts: one row per user holding their budget. Row-level security means each user can only touch their own row.
create table if not exists public.margin_state (
  user_id uuid primary key references auth.users on delete cascade,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.margin_state enable row level security;
drop policy if exists "own row" on public.margin_state;
create policy "own row" on public.margin_state for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Copilot: per-user daily call counter used by the claude Edge Function. Not readable or writable from the app.
create table if not exists public.ai_usage (
  user_id uuid not null references auth.users on delete cascade,
  day date not null default (now() at time zone 'utc')::date,
  calls int not null default 0,
  primary key (user_id, day)
);
alter table public.ai_usage enable row level security;

create or replace function public.ai_bump(uid uuid) returns int
language sql security definer set search_path = public as $$
  insert into ai_usage (user_id, day, calls) values (uid, (now() at time zone 'utc')::date, 1)
  on conflict (user_id, day) do update set calls = ai_usage.calls + 1
  returning calls;
$$;
revoke all on function public.ai_bump(uuid) from public, anon, authenticated;
grant execute on function public.ai_bump(uuid) to service_role;

-- Copilot: total spend per month in micro-dollars, so the function can stop at AI_MONTHLY_BUDGET_USD.
create table if not exists public.ai_spend (
  month text primary key,
  micro_usd bigint not null default 0
);
alter table public.ai_spend enable row level security;
create or replace function public.ai_spend_get(m text) returns bigint
language sql security definer set search_path = public as $$
  select coalesce((select micro_usd from ai_spend where month = m), 0);
$$;
create or replace function public.ai_spend_add(m text, micro bigint) returns bigint
language sql security definer set search_path = public as $$
  insert into ai_spend (month, micro_usd) values (m, micro)
  on conflict (month) do update set micro_usd = ai_spend.micro_usd + micro
  returning micro_usd;
$$;
revoke all on function public.ai_spend_get(text) from public, anon, authenticated;
revoke all on function public.ai_spend_add(text, bigint) from public, anon, authenticated;
grant execute on function public.ai_spend_get(text) to service_role;
grant execute on function public.ai_spend_add(text, bigint) to service_role;
