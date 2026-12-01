-- Google identities are cryptographically verified by pip-api BEFORE this
-- service-role-only RPC. An email address supplied by a client is never auth.
begin;
create table if not exists pip_private.google_ai_policy (
  id boolean primary key default true check (id),
  per_user_daily_limit integer not null default 200 check (per_user_daily_limit between 0 and 1000000),
  global_daily_limit integer not null default 500 check (global_daily_limit between 0 and 1000000),
  global_total_limit integer not null default 1000 check (global_total_limit between 0 and 1000000),
  total_requests integer not null default 0 check (total_requests >= 0),
  per_user_minute_limit integer not null default 60 check (per_user_minute_limit between 0 and 1000),
  per_user_concurrency integer not null default 2 check (per_user_concurrency between 0 and 20),
  global_concurrency integer not null default 4 check (global_concurrency between 0 and 100)
);
insert into pip_private.google_ai_policy(id) values(true) on conflict do nothing;
create table if not exists pip_private.google_users (
  subject text primary key check (subject ~ '^[A-Za-z0-9_-]{1,255}$'),
  email text,
  blocked boolean not null default false,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create table if not exists pip_private.google_daily_usage (
  subject text not null references pip_private.google_users(subject) on delete cascade,
  usage_day date not null,
  requests integer not null default 0 check (requests >= 0),
  window_started timestamptz not null default now(),
  window_requests integer not null default 0 check (window_requests >= 0),
  primary key(subject, usage_day)
);
create table if not exists pip_private.google_global_daily_usage (
  usage_day date primary key,
  requests integer not null default 0 check (requests >= 0)
);
create table if not exists pip_private.google_request_leases (
  id uuid primary key default gen_random_uuid(),
  subject text not null references pip_private.google_users(subject) on delete cascade,
  expires_at timestamptz not null default now() + interval '2 minutes'
);
create index if not exists pip_google_lease_subject on pip_private.google_request_leases(subject);
alter table pip_private.google_users enable row level security;
alter table pip_private.google_ai_policy enable row level security;
alter table pip_private.google_daily_usage enable row level security;
alter table pip_private.google_global_daily_usage enable row level security;
alter table pip_private.google_request_leases enable row level security;
revoke all on pip_private.google_ai_policy, pip_private.google_users, pip_private.google_daily_usage, pip_private.google_global_daily_usage, pip_private.google_request_leases from public, anon, authenticated;

create or replace function public.pip_backend_authorize_google(p_subject text, p_email text, p_consume boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  person pip_private.google_users%rowtype;
  user_usage pip_private.google_daily_usage%rowtype;
  backend_settings pip_private.settings%rowtype;
  policy pip_private.google_ai_policy%rowtype;
  today date := (now() at time zone 'UTC')::date;
  global_requests integer;
  provider_key text;
  lease_id uuid;
begin
  if p_subject is null or p_subject !~ '^[A-Za-z0-9_-]{1,255}$' or p_email is null or length(p_email) > 254 or p_email !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$' or p_consume is null then
    return jsonb_build_object('ok', false, 'code', 'google_auth_required');
  end if;
  -- The upsert locks this identity, including a preemptively blocked account.
  insert into pip_private.google_users(subject, email) values(p_subject, lower(p_email))
    on conflict(subject) do update set email = excluded.email, last_seen_at = now()
    returning * into person;
  if person.blocked then return jsonb_build_object('ok', false, 'code', 'account_blocked'); end if;
  select * into backend_settings from pip_private.settings where id = true;
  if not found then return jsonb_build_object('ok', true, 'aiConfigured', false, 'analysisModel', 'gpt-4o-mini', 'transcriptionModel', 'gpt-transcribe'); end if;
  if not p_consume then return jsonb_build_object('ok', true, 'aiConfigured', true, 'analysisModel', backend_settings.analysis_model, 'transcriptionModel', backend_settings.transcription_model); end if;

  -- All reservations lock the global policy row before checking any budget.
  -- A single transaction reserves user/global quotas and a concurrency lease.
  select * into policy from pip_private.google_ai_policy where id = true for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'backend_error'); end if;
  if policy.total_requests >= policy.global_total_limit then return jsonb_build_object('ok', false, 'code', 'service_quota'); end if;
  insert into pip_private.google_global_daily_usage(usage_day) values(today) on conflict do nothing;
  select requests into global_requests from pip_private.google_global_daily_usage where usage_day = today for update;
  insert into pip_private.google_daily_usage(subject, usage_day) values(p_subject, today) on conflict do nothing;
  select * into user_usage from pip_private.google_daily_usage where subject = p_subject and usage_day = today for update;
  if global_requests >= policy.global_daily_limit or user_usage.requests >= policy.per_user_daily_limit then return jsonb_build_object('ok', false, 'code', 'daily_quota'); end if;
  if user_usage.window_started + interval '1 minute' <= now() then user_usage.window_started := now(); user_usage.window_requests := 0; end if;
  if user_usage.window_requests >= policy.per_user_minute_limit then return jsonb_build_object('ok', false, 'code', 'rate_limited'); end if;
  delete from pip_private.google_request_leases where expires_at <= now();
  if (select count(*) from pip_private.google_request_leases where subject = p_subject) >= policy.per_user_concurrency or (select count(*) from pip_private.google_request_leases) >= policy.global_concurrency then return jsonb_build_object('ok', false, 'code', 'busy'); end if;
  -- Vault is decrypted only after verified identity, blocking, quotas and leases.
  select decrypted_secret into provider_key from vault.decrypted_secrets where id = backend_settings.provider_secret_id;
  if provider_key is null or provider_key = '' then return jsonb_build_object('ok', true, 'aiConfigured', false, 'analysisModel', backend_settings.analysis_model, 'transcriptionModel', backend_settings.transcription_model); end if;
  update pip_private.google_daily_usage set requests = requests + 1, window_started = user_usage.window_started, window_requests = user_usage.window_requests + 1 where subject = p_subject and usage_day = today;
  update pip_private.google_global_daily_usage set requests = requests + 1 where usage_day = today;
  update pip_private.google_ai_policy set total_requests = total_requests + 1 where id = true;
  insert into pip_private.google_request_leases(subject) values(p_subject) returning id into lease_id;
  return jsonb_build_object('ok', true, 'aiConfigured', true, 'apiKey', provider_key, 'analysisModel', backend_settings.analysis_model, 'transcriptionModel', backend_settings.transcription_model, 'requestId', lease_id);
end;
$$;

-- Owner-only administrative block; this can block a subject before first use.
create or replace function public.pip_backend_block_google_user(p_subject text, p_blocked boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_subject is null or p_subject !~ '^[A-Za-z0-9_-]{1,255}$' or p_blocked is null then raise exception 'Choose a valid Google subject and block status.'; end if;
  insert into pip_private.google_users(subject, blocked) values(p_subject, p_blocked)
    on conflict(subject) do update set blocked = excluded.blocked;
  return jsonb_build_object('blocked', p_blocked);
end;
$$;

-- Existing desktop clients and new Google clients share the release contract.
create or replace function public.pip_backend_release(p_request_id uuid)
returns void language sql security definer set search_path = '' as $$
  delete from pip_private.request_leases where id = p_request_id;
  delete from pip_private.google_request_leases where id = p_request_id;
$$;
revoke all on function public.pip_backend_authorize_google(text,text,boolean) from public, anon, authenticated;
revoke all on function public.pip_backend_block_google_user(text,boolean) from public, anon, authenticated;
revoke all on function public.pip_backend_release(uuid) from public, anon, authenticated;
grant execute on function public.pip_backend_authorize_google(text,text,boolean) to service_role;
grant execute on function public.pip_backend_block_google_user(text,boolean) to service_role;
grant execute on function public.pip_backend_release(uuid) to service_role;
commit;
