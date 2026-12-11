-- Run after schema.sql. Server-only table: RLS on, no policies, no client grants.
create table if not exists public.spotify_connections(
  user_id uuid primary key references auth.users(id) on delete cascade,
  access_enc text not null, refresh_enc text not null,
  expires_at timestamptz not null, updated_at timestamptz not null default now());
alter table public.spotify_connections enable row level security;
revoke all on public.spotify_connections from anon, authenticated;
grant all on public.spotify_connections to service_role;
