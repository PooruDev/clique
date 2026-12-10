-- CLIQUE production schema. Run in the Supabase SQL editor (re-runnable).
-- Model: auth.users (Supabase) -> profiles (1:1, owns the public username) -> profile_data (the app's customization data, key/jsonb)
--        cards (NFC cards, keyed by permanent ID, claimed by exactly one user). Clients never touch `cards` directly.

create table if not exists public.profiles(
  user_id uuid primary key references auth.users(id) on delete cascade,
  username text unique check(username ~ '^[a-z0-9._]{3,20}$'),
  published boolean not null default false,
  created_at timestamptz not null default now());

create table if not exists public.cards(
  id text primary key check(id ~ '^[A-Z0-9]{4,32}$'),            -- permanent: the NFC URL is /activate/<id>, never the username
  status text not null default 'unclaimed' check(status in('unclaimed','active','disabled')),
  owner uuid unique references auth.users(id),                    -- unique: one card per account
  activated_at timestamptz,
  check((status='active')=(owner is not null)));

create table if not exists public.profile_data(
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null check(key in('clique.profile.v1','clique.settings.v1','clique.note.v1','clique.wallet.v1','clique.accounts.v1',
    'clique.education.v1','clique.space.v6','clique.space.theme.v1','clique.space.themes.v1','clique.notes.v1')),
  value jsonb not null check(octet_length(value::text)<4000000),
  updated_at timestamptz not null default now(),
  primary key(user_id,key),
  check(key not in('clique.profile.v1','clique.wallet.v1','clique.accounts.v1','clique.education.v1') or jsonb_typeof(value)='object'));

alter table public.profiles enable row level security;
alter table public.cards enable row level security;               -- deliberately NO policies: only the functions below can read/write it
alter table public.profile_data enable row level security;

drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles for select to authenticated using(user_id=auth.uid());
-- no insert/update/delete policy on profiles: rows are created by my_card_state(), username is set by the trigger below, published by set_published()

drop policy if exists pd_select on public.profile_data; drop policy if exists pd_insert on public.profile_data;
drop policy if exists pd_update on public.profile_data; drop policy if exists pd_delete on public.profile_data;
create policy pd_select on public.profile_data for select to authenticated using(user_id=auth.uid());
create policy pd_insert on public.profile_data for insert to authenticated with check(user_id=auth.uid());
create policy pd_update on public.profile_data for update to authenticated using(user_id=auth.uid()) with check(user_id=auth.uid());
create policy pd_delete on public.profile_data for delete to authenticated using(user_id=auth.uid());

-- username lives in profiles (unique); the profile JSON is the editing source. Cards never reference it, so renaming can't break a card URL.
create or replace function public.pd_guard() returns trigger language plpgsql security definer set search_path=public as $$
begin
  new.updated_at:=now();
  if new.key='clique.profile.v1' then
    if coalesce(new.value->>'username','') !~ '^[a-z0-9._]{3,20}$' then raise exception 'invalid username'; end if;
    update profiles set username=new.value->>'username' where user_id=new.user_id;   -- unique violation = name taken, write rejected
  end if;
  return new;
end $$;
drop trigger if exists pd_guard on public.profile_data;
create trigger pd_guard before insert or update on public.profile_data for each row execute function public.pd_guard();

create or replace function public.my_card_state() returns json language plpgsql security definer set search_path=public as $$
declare p profiles; c cards;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into profiles(user_id,username) values(auth.uid(),'u'||substr(md5(random()::text||clock_timestamp()::text),1,10)) on conflict do nothing;
  select * into p from profiles where user_id=auth.uid();
  select * into c from cards where owner=auth.uid() and status='active';
  return json_build_object('card_id',c.id,'username',p.username,'published',p.published,'new_account',p.created_at>now()-interval '15 minutes');
end $$;

create or replace function public.card_status(p_card text) returns json language plpgsql security definer set search_path=public as $$
declare c cards; p profiles; k text:=upper(trim(p_card));
begin
  select * into c from cards where id=k;
  if not found then return json_build_object('state','not_found'); end if;
  if c.status='active' then
    select * into p from profiles where user_id=c.owner;
    return json_build_object('state','active','mine',c.owner=auth.uid(),'published',coalesce(p.published,false),'username',case when p.published then p.username end);
  end if;
  return json_build_object('state',case c.status when 'unclaimed' then 'unclaimed' else 'disabled' end);
end $$;

-- Atomic: a single UPDATE ... WHERE status='unclaimed' decides the race; the loser gets 0 rows and an error. Activation publishes the profile
-- (the card exists to share it); set_published(false) is the off switch.
create or replace function public.activate_card(p_card text) returns json language plpgsql security definer set search_path=public as $$
declare k text:=upper(trim(p_card)); n int;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into profiles(user_id,username) values(auth.uid(),'u'||substr(md5(random()::text||clock_timestamp()::text),1,10)) on conflict do nothing;
  update cards set status='active',owner=auth.uid(),activated_at=now() where id=k and status='unclaimed';
  get diagnostics n=row_count;
  if n=0 then raise exception 'card already claimed or not eligible'; end if;
  update profiles set published=true where user_id=auth.uid();
  return json_build_object('ok',true,'card_id',k);
exception when unique_violation then raise exception 'you already have an activated card';
end $$;

create or replace function public.set_published(p boolean) returns void language sql security definer set search_path=public as $$
  update profiles set published=p where user_id=auth.uid() $$;

create or replace function public.filter_pub(a jsonb) returns jsonb language sql immutable as $$
  select coalesce(jsonb_agg(x),'[]'::jsonb) from jsonb_array_elements(case when jsonb_typeof(a)='array' then a else '[]'::jsonb end) x
  where coalesce((x->>'pub')::boolean,true) $$;

-- Payment methods leave the database already reduced to what a visitor may see:
--   full account number/ident only when the owner chose "share" (an email is masked to j•••@domain), balance only when the owner made it public.
create or replace function public.pub_method(x jsonb) returns jsonb language sql immutable as $$
  select case
    when coalesce(x->'share'='true'::jsonb,false) then b
    when position('@' in coalesce(b->>'ident',''))>1 then b||jsonb_build_object('ident',left(split_part(b->>'ident','@',1),1)||'•••@'||split_part(b->>'ident','@',2))
    else b-'ident' end
  from (select case when coalesce(x->'balPub'='true'::jsonb,false) then x else x-'bal'-'balPub' end as b) s $$;
create or replace function public.pub_methods(a jsonb) returns jsonb language sql immutable as $$
  select coalesce(jsonb_agg(public.pub_method(x)),'[]'::jsonb)
  from jsonb_array_elements(case when jsonb_typeof(a)='array' then a else '[]'::jsonb end) x
  where jsonb_typeof(x)='object' and coalesce((x->>'pub')::boolean,false) $$;

-- What the world may see of a PUBLISHED profile. Private keys (notes, themes list), private payment methods, hidden accounts and hidden education never leave.
create or replace function public.public_profile(p_username text) returns jsonb language plpgsql stable security definer set search_path=public as $$
declare p profiles; d jsonb;
begin
  select * into p from profiles where username=lower(p_username) and published;
  if not found then return null; end if;
  select coalesce(jsonb_object_agg(key, case key
      when 'clique.wallet.v1' then (case when coalesce((value->>'balPublic')::boolean,false) then value else value-'balance' end) || jsonb_build_object('methods',pub_methods(value->'methods'))
      when 'clique.accounts.v1' then value || jsonb_build_object('socials',filter_pub(value->'socials'),'games',filter_pub(value->'games'))
      when 'clique.education.v1' then value || jsonb_build_object('items',filter_pub(value->'items'))
      else value end),'{}'::jsonb) into d
  from profile_data where user_id=p.user_id
   and key in('clique.profile.v1','clique.settings.v1','clique.note.v1','clique.wallet.v1','clique.accounts.v1','clique.education.v1','clique.space.v6','clique.space.theme.v1');
  if not (d ? 'clique.profile.v1') then return null; end if;
  if d->'clique.settings.v1'->>'location'='false' then d:=jsonb_set(d,array['clique.profile.v1'],(d->'clique.profile.v1')-'location'); end if;
  return jsonb_build_object('username',p.username,'data',d);
end $$;

revoke all on function public.pub_method(jsonb), public.pub_methods(jsonb) from public;
revoke all on function public.pd_guard(), public.my_card_state(), public.card_status(text), public.activate_card(text), public.set_published(boolean), public.public_profile(text) from public;
grant execute on function public.my_card_state(), public.activate_card(text), public.set_published(boolean) to authenticated;
grant execute on function public.card_status(text), public.public_profile(text) to anon, authenticated;

-- Manufacturing (service role / SQL editor only):
--   insert into public.cards(id) select upper(encode(gen_random_bytes(8),'hex')) from generate_series(1,100) returning id;
