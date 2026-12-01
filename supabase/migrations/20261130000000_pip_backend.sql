-- Pip's OpenAI key lives encrypted in Supabase Vault, never in .env or a client.
create extension if not exists pgcrypto with schema extensions;
create extension if not exists supabase_vault with schema vault;
create schema if not exists pip_private;
revoke all on schema pip_private from public, anon, authenticated;

create table if not exists pip_private.settings (
  id boolean primary key default true check (id),
  provider_secret_id uuid not null,
  analysis_model text not null default 'gpt-4o-mini',
  transcription_model text not null default 'gpt-transcribe'
);
create table if not exists pip_private.demo_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  label text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked boolean not null default false,
  max_requests integer not null check (max_requests between 1 and 10000),
  total_requests integer not null default 0,
  window_started timestamptz not null default now(),
  window_requests integer not null default 0
);
create table if not exists pip_private.request_leases (
  id uuid primary key default gen_random_uuid(),
  token_id uuid not null references pip_private.demo_tokens(id) on delete cascade,
  expires_at timestamptz not null default now() + interval '2 minutes'
);
create index if not exists pip_request_lease_token on pip_private.request_leases(token_id);
alter table pip_private.settings enable row level security;
alter table pip_private.demo_tokens enable row level security;
alter table pip_private.request_leases enable row level security;
revoke all on all tables in schema pip_private from public, anon, authenticated;

-- Owner setup via the dashboard or a trusted administration tool. No API key
-- is returned. No anonymous/authenticated user may execute this function.
create or replace function public.pip_backend_configure(
  p_api_key text,
  p_analysis_model text default 'gpt-4o-mini',
  p_transcription_model text default 'gpt-transcribe'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare secret_id uuid;
begin
  if p_api_key is null or length(btrim(p_api_key)) < 10 or length(p_api_key) > 2048 or p_api_key ~ '[[:space:]]' then
    raise exception 'Enter a valid API key without spaces.';
  end if;
  if p_analysis_model is null or p_analysis_model !~ '^[a-zA-Z0-9._-]{1,100}$' or p_transcription_model is null or p_transcription_model !~ '^[a-zA-Z0-9._-]{1,100}$' then
    raise exception 'Enter valid model names.';
  end if;
  perform pg_advisory_xact_lock(782106221);
  select provider_secret_id into secret_id from pip_private.settings where id = true;
  if secret_id is null then
    select vault.create_secret(p_api_key, 'pip_openai_api_key', 'OpenAI key for Pip backend only') into secret_id;
  else
    perform vault.update_secret(secret_id, p_api_key);
  end if;
  insert into pip_private.settings(id, provider_secret_id, analysis_model, transcription_model)
    values(true, secret_id, p_analysis_model, p_transcription_model)
    on conflict(id) do update set provider_secret_id = excluded.provider_secret_id, analysis_model = excluded.analysis_model, transcription_model = excluded.transcription_model;
  return jsonb_build_object('configured', true, 'analysisModel', p_analysis_model, 'transcriptionModel', p_transcription_model);
end;
$$;

-- Prefer this helper after adding the key in Dashboard > Vault: no key needs
-- to be pasted into a saved SQL query or supplied as an environment variable.
create or replace function public.pip_backend_use_vault_secret(
  p_secret_id uuid,
  p_analysis_model text default 'gpt-4o-mini',
  p_transcription_model text default 'gpt-transcribe'
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_secret_id is null or not exists(select 1 from vault.secrets where id = p_secret_id) then raise exception 'Choose an existing Vault secret.'; end if;
  if p_analysis_model is null or p_analysis_model !~ '^[a-zA-Z0-9._-]{1,100}$' or p_transcription_model is null or p_transcription_model !~ '^[a-zA-Z0-9._-]{1,100}$' then raise exception 'Enter valid model names.'; end if;
  perform pg_advisory_xact_lock(782106221);
  insert into pip_private.settings(id, provider_secret_id, analysis_model, transcription_model)
    values(true, p_secret_id, p_analysis_model, p_transcription_model)
    on conflict(id) do update set provider_secret_id = excluded.provider_secret_id, analysis_model = excluded.analysis_model, transcription_model = excluded.transcription_model;
  return jsonb_build_object('configured', true, 'analysisModel', p_analysis_model, 'transcriptionModel', p_transcription_model);
end;
$$;

create or replace function public.pip_backend_issue_token(
  p_label text default 'Class demo', p_valid_days integer default 30, p_max_requests integer default 1000
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare raw_token text; token_id uuid; expiry timestamptz;
begin
  if p_label is null or length(btrim(p_label)) < 1 or length(p_label) > 100 then raise exception 'Choose a short demo label.'; end if;
  if p_valid_days is null or p_valid_days not between 1 and 90 or p_max_requests is null or p_max_requests not between 1 and 10000 then raise exception 'Choose valid demo limits.'; end if;
  raw_token := 'pip_' || encode(extensions.gen_random_bytes(32), 'hex');
  expiry := now() + make_interval(days => p_valid_days);
  insert into pip_private.demo_tokens(token_hash, label, expires_at, max_requests)
    values(encode(extensions.digest(raw_token, 'sha256'), 'hex'), btrim(p_label), expiry, p_max_requests) returning id into token_id;
  return jsonb_build_object('token', raw_token, 'id', token_id, 'expiresAt', expiry);
end;
$$;

create or replace function public.pip_backend_revoke_token(p_token_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  update pip_private.demo_tokens set revoked = true where id = p_token_id;
  return jsonb_build_object('revoked', found);
end;
$$;

-- Called only by the Edge Function's service role. The token's digest is not a
-- substitute for the raw bearer code: clients cannot call this RPC themselves.
create or replace function public.pip_backend_authorize(p_token_hash text, p_consume boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare token pip_private.demo_tokens%rowtype; settings pip_private.settings%rowtype; provider_key text; lease_id uuid;
begin
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' or p_consume is null then return jsonb_build_object('ok', false, 'code', 'invalid_access_code'); end if;
  select * into token from pip_private.demo_tokens where token_hash = p_token_hash for update;
  if not found or token.revoked or token.expires_at <= now() then return jsonb_build_object('ok', false, 'code', 'invalid_access_code'); end if;
  select * into settings from pip_private.settings where id = true;
  if not found then return jsonb_build_object('ok', true, 'aiConfigured', false, 'analysisModel', 'gpt-4o-mini', 'transcriptionModel', 'gpt-transcribe'); end if;
  if not p_consume then return jsonb_build_object('ok', true, 'aiConfigured', true, 'analysisModel', settings.analysis_model, 'transcriptionModel', settings.transcription_model); end if;
  if token.total_requests >= token.max_requests then return jsonb_build_object('ok', false, 'code', 'demo_quota'); end if;
  if token.window_started + interval '1 minute' <= now() then token.window_started := now(); token.window_requests := 0; end if;
  if token.window_requests >= 60 then return jsonb_build_object('ok', false, 'code', 'rate_limited'); end if;
  delete from pip_private.request_leases where token_id = token.id and expires_at <= now();
  if (select count(*) from pip_private.request_leases where token_id = token.id) >= 2 then return jsonb_build_object('ok', false, 'code', 'busy'); end if;
  -- Read Vault only after token validation, expiry, budget and concurrency checks.
  select decrypted_secret into provider_key from vault.decrypted_secrets where id = settings.provider_secret_id;
  if provider_key is null or provider_key = '' then return jsonb_build_object('ok', true, 'aiConfigured', false, 'analysisModel', settings.analysis_model, 'transcriptionModel', settings.transcription_model); end if;
  update pip_private.demo_tokens set total_requests = total_requests + 1, window_requests = token.window_requests + 1, window_started = token.window_started where id = token.id;
  insert into pip_private.request_leases(token_id) values(token.id) returning id into lease_id;
  return jsonb_build_object('ok', true, 'aiConfigured', true, 'apiKey', provider_key, 'analysisModel', settings.analysis_model, 'transcriptionModel', settings.transcription_model, 'requestId', lease_id);
end;
$$;

create or replace function public.pip_backend_release(p_request_id uuid)
returns void language sql security definer set search_path = '' as $$
  delete from pip_private.request_leases where id = p_request_id;
$$;

revoke all on function public.pip_backend_configure(text,text,text) from public, anon, authenticated;
revoke all on function public.pip_backend_use_vault_secret(uuid,text,text) from public, anon, authenticated;
revoke all on function public.pip_backend_issue_token(text,integer,integer) from public, anon, authenticated;
revoke all on function public.pip_backend_revoke_token(uuid) from public, anon, authenticated;
revoke all on function public.pip_backend_authorize(text,boolean) from public, anon, authenticated;
revoke all on function public.pip_backend_release(uuid) from public, anon, authenticated;
grant execute on function public.pip_backend_configure(text,text,text) to service_role;
grant execute on function public.pip_backend_use_vault_secret(uuid,text,text) to service_role;
grant execute on function public.pip_backend_issue_token(text,integer,integer) to service_role;
grant execute on function public.pip_backend_revoke_token(uuid) to service_role;
grant execute on function public.pip_backend_authorize(text,boolean) to service_role;
grant execute on function public.pip_backend_release(uuid) to service_role;
