-- Persönliche API-Tokens für den MCP-Server (supabase/functions/mcp/).
-- Siehe docs/mcp-server.md.
--
-- Muster wie bei den Share-Links (20260706000001_track_share_links.sql):
-- gespeichert wird nur der SHA-256-Hash, der Klartext wird genau einmal von
-- create_api_token() zurückgegeben.
--
-- Die Tabelle ist für Clients komplett gesperrt (kein SELECT, auch nicht auf
-- eigene Zeilen), damit token_hash nie den Server verlässt. Lesen läuft über
-- list_api_tokens(), Auflösen eines Tokens nur über resolve_api_token(), das
-- ausschließlich service_role ausführen darf (die mcp-Edge-Function).
--
-- Rate-Limit pro Token (60 Requests/Minute) als DB-Zähler, zusätzlich zum
-- IP-Limit in Kong (Route functions-mcp in kong.yml).

create extension if not exists pgcrypto with schema extensions;

create table public.api_tokens (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references public.profiles(id) on delete cascade,
  name             text not null check (char_length(name) between 1 and 60),
  token_prefix     text not null,
  token_hash       text not null unique,
  scope            text not null check (scope in ('read', 'write')),
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  last_used_at     timestamptz,
  revoked_at       timestamptz,
  rl_window_start  timestamptz,
  rl_count         integer not null default 0
);

create index api_tokens_user_idx on public.api_tokens(user_id);

alter table public.api_tokens enable row level security;
-- Bewusst KEINE Policy: anon/authenticated sehen und schreiben nichts direkt.
revoke all on public.api_tokens from anon, authenticated;

-- Tarif-Voraussetzung, ohne Deploy änderbar (useFeatureGate("mcp")).
insert into public.app_config (key, value) values
  ('mcp_required_tier', '"pro"'::jsonb)
on conflict (key) do nothing;

-- ── interne Hilfsfunktion: erfüllt der Tarif die Voraussetzung? ──────────────
create or replace function public._mcp_tier_allowed(p_tier text)
returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_required jsonb;
  v_req      text;
begin
  select value into v_required from public.app_config where key = 'mcp_required_tier';
  if v_required is null or v_required = 'null'::jsonb then
    return true;
  end if;
  v_req := v_required #>> '{}';
  return v_req = 'free'
      or (v_req = 'pro'  and p_tier in ('pro', 'team'))
      or (v_req = 'team' and p_tier = 'team');
end;
$$;

revoke execute on function public._mcp_tier_allowed(text) from public, anon, authenticated;

-- ── create_api_token ─────────────────────────────────────────────────────────
-- Gibt den Klartext-Token EINMALIG zurück. Max. 10 aktive Tokens pro Nutzer,
-- Ablauf 1–365 Tage (kein unbefristetes Token).
create or replace function public.create_api_token(
  p_name         text,
  p_scope        text,
  p_expires_days integer
)
returns table(id uuid, token text, token_prefix text, expires_at timestamptz)
language plpgsql security definer set search_path = public as $$
declare
  v_tier   text;
  v_token  text;
  v_id     uuid;
  v_exp    timestamptz;
begin
  select p.tier into v_tier
    from public.profiles p
   where p.id = auth.uid() and p.is_deleted = false
   for update;

  if v_tier is null then
    raise exception 'account_deleted';
  end if;

  if not public._mcp_tier_allowed(v_tier) then
    raise exception 'premium_required';
  end if;

  if p_name is null or char_length(trim(p_name)) not between 1 and 60 then
    raise exception 'invalid_name';
  end if;

  if p_scope is null or p_scope not in ('read', 'write') then
    raise exception 'invalid_scope';
  end if;

  if p_expires_days is null or p_expires_days not between 1 and 365 then
    raise exception 'invalid_expiry';
  end if;

  if (select count(*) from public.api_tokens t
       where t.user_id = auth.uid()
         and t.revoked_at is null
         and t.expires_at > now()) >= 10 then
    raise exception 'token_limit_reached';
  end if;

  -- "ks_" + 32 Zufallsbytes als Hex (64 Zeichen)
  v_token := 'ks_' || encode(extensions.gen_random_bytes(32), 'hex');
  v_exp   := now() + make_interval(days => p_expires_days);

  insert into public.api_tokens (user_id, name, token_prefix, token_hash, scope, expires_at)
  values (
    auth.uid(),
    trim(p_name),
    substr(v_token, 1, 10),
    encode(extensions.digest(v_token, 'sha256'), 'hex'),
    p_scope,
    v_exp
  )
  returning api_tokens.id into v_id;

  return query select v_id, v_token, substr(v_token, 1, 10), v_exp;
end;
$$;

revoke execute on function public.create_api_token(text, text, integer) from public, anon;
grant  execute on function public.create_api_token(text, text, integer) to authenticated;

-- ── list_api_tokens ──────────────────────────────────────────────────────────
create or replace function public.list_api_tokens()
returns table(
  id           uuid,
  name         text,
  token_prefix text,
  scope        text,
  created_at   timestamptz,
  expires_at   timestamptz,
  last_used_at timestamptz,
  revoked_at   timestamptz
)
language sql stable security definer set search_path = public as $$
  select t.id, t.name, t.token_prefix, t.scope, t.created_at, t.expires_at,
         t.last_used_at, t.revoked_at
    from public.api_tokens t
   where t.user_id = auth.uid()
   order by t.created_at desc;
$$;

revoke execute on function public.list_api_tokens() from public, anon;
grant  execute on function public.list_api_tokens() to authenticated;

-- ── revoke_api_token ─────────────────────────────────────────────────────────
create or replace function public.revoke_api_token(p_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.api_tokens t
     set revoked_at = coalesce(t.revoked_at, now())
   where t.id = p_id and t.user_id = auth.uid();

  if not found then
    raise exception 'not_owner';
  end if;
end;
$$;

revoke execute on function public.revoke_api_token(uuid) from public, anon;
grant  execute on function public.revoke_api_token(uuid) to authenticated;

-- ── resolve_api_token (nur service_role) ─────────────────────────────────────
-- Erwartet den SHA-256-Hash (hex) des Tokens, nicht den Klartext — der
-- Klartext soll nicht in PostgREST-/Postgres-Logs landen. Ungültig,
-- widerrufen, abgelaufen, Konto gelöscht und Tarif zu niedrig liefern
-- denselben Fehler 'token_invalid' (keine Unterscheidung nach außen).
create or replace function public.resolve_api_token(p_hash text)
returns table(user_id uuid, scope text)
language plpgsql security definer set search_path = public as $$
declare
  v_id     uuid;
  v_user   uuid;
  v_scope  text;
  v_start  timestamptz;
  v_count  integer;
  v_tier   text;
begin
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'token_invalid';
  end if;

  select t.id, t.user_id, t.scope, t.rl_window_start, t.rl_count, p.tier
    into v_id, v_user, v_scope, v_start, v_count, v_tier
    from public.api_tokens t
    join public.profiles p on p.id = t.user_id
   where t.token_hash = p_hash
     and t.revoked_at is null
     and t.expires_at > now()
     and p.is_deleted = false
   for update of t;

  if not found or not public._mcp_tier_allowed(v_tier) then
    raise exception 'token_invalid';
  end if;

  if v_start is null or now() - v_start >= interval '1 minute' then
    update public.api_tokens t
       set rl_window_start = now(), rl_count = 1, last_used_at = now()
     where t.id = v_id;
  elsif v_count >= 60 then
    raise exception 'rate_limit_exceeded';
  else
    update public.api_tokens t
       set rl_count = t.rl_count + 1, last_used_at = now()
     where t.id = v_id;
  end if;

  return query select v_user, v_scope;
end;
$$;

revoke execute on function public.resolve_api_token(text) from public, anon, authenticated;
grant  execute on function public.resolve_api_token(text) to service_role;
