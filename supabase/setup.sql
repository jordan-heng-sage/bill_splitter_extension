-- Tab: shared trips. Run this whole file once in the Supabase SQL editor.
-- It is safe to run again: tables use "if not exists" and functions use "create or replace".
--
-- Design in short
--   * Nobody touches the tables directly. The app calls the functions at the bottom, which check
--     membership first. Row Level Security is also on, so even a direct read only shows your own trips.
--   * Every id is text so trips saved on phones before this app existed keep their ids.
--   * Part timestamps (meta.at) use server time, never a phone clock.
--   * Set app_config.min_version to make the server refuse writes from older app versions.

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- ---------- Tables ----------
create table if not exists public.app_config (
  id int primary key default 1 check (id = 1),
  min_version int not null default 1
);
insert into public.app_config (id, min_version) values (1, 1) on conflict (id) do nothing;

create table if not exists public.trips (
  id text primary key check (char_length(id) between 1 and 64),
  name text not null check (char_length(name) between 1 and 200),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now()
);

-- The join code is kept apart so no table policy can expose it.
create table if not exists public.trip_secrets (
  trip_id text primary key references public.trips (id) on delete cascade,
  join_code text not null unique
);

create table if not exists public.trip_members (
  trip_id text not null references public.trips (id) on delete cascade,
  user_id uuid not null,
  role text not null check (role in ('owner', 'member')),
  person_id text,
  device_label text,
  joined_at timestamptz not null default now(),
  primary key (trip_id, user_id)
);
create index if not exists trip_members_user_idx on public.trip_members (user_id);

create table if not exists public.people (
  trip_id text not null references public.trips (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 64),
  name text not null check (char_length(name) <= 200),
  position int not null,
  archived boolean not null default false,
  meta jsonb not null default '{}'::jsonb,
  primary key (trip_id, id)
);

create table if not exists public.categories (
  trip_id text not null references public.trips (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 64),
  name text not null check (char_length(name) <= 200),
  emoji text not null check (char_length(emoji) <= 32),
  archived boolean not null default false,
  primary key (trip_id, id)
);

-- money holds amount, payers and split together because they are saved as one part.
create table if not exists public.expenses (
  trip_id text not null references public.trips (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 64),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  description text not null check (char_length(description) <= 500),
  date text not null default '',
  category_id text,
  money jsonb not null,
  meta jsonb not null default '{}'::jsonb,
  primary key (trip_id, id)
);

create table if not exists public.payments (
  trip_id text not null references public.trips (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 64),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  money jsonb not null,
  date text not null default '',
  meta jsonb not null default '{}'::jsonb,
  primary key (trip_id, id)
);

-- Remembers which changes were applied, so a retry after a dropped connection does nothing twice.
create table if not exists public.applied_ops (
  trip_id text not null references public.trips (id) on delete cascade,
  op_id text not null,
  applied_at timestamptz not null default now(),
  primary key (trip_id, op_id)
);

-- ---------- Helper functions (private schema, not reachable from the app) ----------
create or replace function private.me() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare v uuid := auth.uid();
begin
  if v is null then raise exception 'NOT_SIGNED_IN'; end if;
  return v;
end $$;

create or replace function private.is_member(p_trip text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.trip_members m where m.trip_id = p_trip and m.user_id = (select auth.uid()));
$$;

create or replace function private.is_owner(p_trip text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.trip_members m where m.trip_id = p_trip and m.user_id = (select auth.uid()) and m.role = 'owner');
$$;

create or replace function private.check_version(p_version int) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(p_version, 0) < (select c.min_version from public.app_config c where c.id = 1) then
    raise exception 'APP_TOO_OLD';
  end if;
end $$;

create or replace function private.new_code() returns text
language sql volatile set search_path = '' as $$
  select replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
$$;

-- Records who changed a part and when (server time).
create or replace function private.touch(p_meta jsonb, p_part text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(p_meta, '{}'::jsonb) || jsonb_build_object(
    'at', coalesce(p_meta -> 'at', '{}'::jsonb) || jsonb_build_object(p_part, now()),
    'by', coalesce(p_meta -> 'by', '{}'::jsonb) || jsonb_build_object(p_part, (select auth.uid())::text));
$$;

create or replace function private.valid_expense_money(m jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select m is not null
    and jsonb_typeof(m -> 'amount') = 'number' and (m ->> 'amount') ~ '^[1-9][0-9]{0,15}$'
    and jsonb_typeof(m -> 'payers') = 'array' and jsonb_array_length(m -> 'payers') > 0
    and jsonb_typeof(m -> 'split') = 'object' and (m -> 'split' ->> 'mode') in ('equal', 'exact', 'percent', 'shares')
    and jsonb_typeof(m -> 'split' -> 'parts') = 'array';
$$;

create or replace function private.valid_payment_money(m jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select m is not null
    and jsonb_typeof(m -> 'amount') = 'number' and (m ->> 'amount') ~ '^[1-9][0-9]{0,15}$'
    and jsonb_typeof(m -> 'from') = 'string' and jsonb_typeof(m -> 'to') = 'string';
$$;

-- ---------- Realtime Broadcast ----------
-- Any change on a trip sends a message on the private channel "trip:<id>". Phones just refetch.
create or replace function private.broadcast_trip_rows() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.broadcast_changes('trip:' || coalesce(new.trip_id, old.trip_id), tg_op, tg_op, tg_table_name, tg_table_schema, new, old);
  return null;
end $$;

create or replace function private.broadcast_trip_row() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.broadcast_changes('trip:' || coalesce(new.id, old.id), tg_op, tg_op, tg_table_name, tg_table_schema, new, old);
  return null;
end $$;

drop trigger if exists broadcast_trips on public.trips;
create trigger broadcast_trips after insert or update or delete on public.trips
  for each row execute function private.broadcast_trip_row();

do $$
declare t text;
begin
  foreach t in array array['people', 'categories', 'expenses', 'payments', 'trip_members'] loop
    execute format('drop trigger if exists broadcast_%1$s on public.%1$s', t);
    execute format('create trigger broadcast_%1$s after insert or update or delete on public.%1$s for each row execute function private.broadcast_trip_rows()', t);
  end loop;
end $$;

-- Only members may listen to their trip's channel. Also turn OFF "Allow public access"
-- in Realtime Settings so that only private channels work (see SETUP.md).
drop policy if exists "members receive trip broadcasts" on realtime.messages;
create policy "members receive trip broadcasts" on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) like 'trip:%'
    and private.is_member(substring((select realtime.topic()) from 6))
  );

-- ---------- Row Level Security ----------
-- Direct access is read-only and limited to your own trips. All writes go through the functions below.
alter table public.app_config enable row level security;
alter table public.trips enable row level security;
alter table public.trip_secrets enable row level security;
alter table public.trip_members enable row level security;
alter table public.people enable row level security;
alter table public.categories enable row level security;
alter table public.expenses enable row level security;
alter table public.payments enable row level security;
alter table public.applied_ops enable row level security;

revoke all on all tables in schema public from anon, authenticated;
grant select on public.trips, public.trip_members, public.people, public.categories, public.expenses, public.payments to authenticated;

drop policy if exists members_read on public.trips;
create policy members_read on public.trips for select to authenticated using ((select private.is_member(id)));
do $$
declare t text;
begin
  foreach t in array array['trip_members', 'people', 'categories', 'expenses', 'payments'] loop
    execute format('drop policy if exists members_read on public.%I', t);
    execute format('create policy members_read on public.%I for select to authenticated using ((select private.is_member(trip_id)))', t);
  end loop;
end $$;
-- app_config, trip_secrets and applied_ops have RLS on and no policy: closed to the app.

-- ---------- Functions the app calls ----------
-- Keep-alive: a real database read that works without signing in.
create or replace function public.keepalive() returns timestamptz
language sql stable security definer set search_path = '' as $$
  select now() from public.app_config limit 1;
$$;

create or replace function public.trip_exists(p_id text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.me();
  return exists (select 1 from public.trips where id = p_id);
end $$;

-- Creates a trip from a full snapshot (new trip or "Move my trips"). The caller becomes owner.
create or replace function public.create_trip(p_snapshot jsonb, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := private.me();
  v_id text := p_snapshot ->> 'id';
  v_code text := private.new_code();
  r jsonb;
begin
  perform private.check_version(p_version);
  if v_id is null or p_snapshot ->> 'name' is null then raise exception 'BAD_SNAPSHOT'; end if;
  if (select count(*) from public.trip_members where user_id = v_me and role = 'owner') >= 100 then raise exception 'TOO_MANY_TRIPS'; end if;
  if exists (select 1 from public.trips where id = v_id) then raise exception 'TRIP_EXISTS'; end if;

  insert into public.trips (id, name, currency, created_at)
  values (v_id, p_snapshot ->> 'name', p_snapshot ->> 'currency', coalesce((p_snapshot ->> 'createdAt')::timestamptz, now()));
  insert into public.trip_secrets (trip_id, join_code) values (v_id, v_code);
  insert into public.trip_members (trip_id, user_id, role) values (v_id, v_me, 'owner');

  for r in select * from jsonb_array_elements(coalesce(p_snapshot -> 'people', '[]'::jsonb)) loop
    insert into public.people (trip_id, id, name, position, archived)
    values (v_id, r ->> 'id', r ->> 'name', (r ->> 'position')::int, coalesce((r ->> 'archived')::boolean, false));
  end loop;
  for r in select * from jsonb_array_elements(coalesce(p_snapshot -> 'categories', '[]'::jsonb)) loop
    insert into public.categories (trip_id, id, name, emoji, archived)
    values (v_id, r ->> 'id', r ->> 'name', r ->> 'emoji', coalesce((r ->> 'archived')::boolean, false));
  end loop;
  for r in select * from jsonb_array_elements(coalesce(p_snapshot -> 'expenses', '[]'::jsonb)) loop
    if not private.valid_expense_money(jsonb_build_object('amount', r -> 'amount', 'payers', r -> 'payers', 'split', r -> 'split')) then
      raise exception 'BAD_EXPENSE %', r ->> 'id';
    end if;
    insert into public.expenses (trip_id, id, created_at, deleted_at, description, date, category_id, money)
    values (v_id, r ->> 'id', coalesce((r ->> 'createdAt')::timestamptz, now()), (r ->> 'deletedAt')::timestamptz,
      r ->> 'description', coalesce(r ->> 'date', ''), nullif(r ->> 'categoryId', ''),
      jsonb_build_object('amount', r -> 'amount', 'payers', r -> 'payers', 'split', r -> 'split'));
  end loop;
  for r in select * from jsonb_array_elements(coalesce(p_snapshot -> 'payments', '[]'::jsonb)) loop
    if not private.valid_payment_money(jsonb_build_object('from', r -> 'from', 'to', r -> 'to', 'amount', r -> 'amount')) then
      raise exception 'BAD_PAYMENT %', r ->> 'id';
    end if;
    insert into public.payments (trip_id, id, created_at, deleted_at, money, date)
    values (v_id, r ->> 'id', coalesce((r ->> 'createdAt')::timestamptz, now()), (r ->> 'deletedAt')::timestamptz,
      jsonb_build_object('from', r -> 'from', 'to', r -> 'to', 'amount', r -> 'amount'), coalesce(r ->> 'date', ''));
  end loop;

  return jsonb_build_object('id', v_id, 'joinCode', v_code);
end $$;

-- Full copy of a trip for a member. Entries deleted more than 30 days ago are left out.
create or replace function public.get_trip(p_trip text, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := private.me(); v jsonb;
begin
  perform private.check_version(p_version);
  if not private.is_member(p_trip) then raise exception 'NOT_MEMBER'; end if;
  select jsonb_build_object(
    'id', t.id, 'name', t.name, 'currency', t.currency, 'createdAt', t.created_at,
    'people', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'position', p.position, 'archived', p.archived,
        'at', coalesce(p.meta -> 'at', '{}'::jsonb), 'by', coalesce(p.meta -> 'by', '{}'::jsonb)) order by p.position, p.id)
        from public.people p where p.trip_id = t.id), '[]'::jsonb),
    'categories', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'emoji', c.emoji, 'archived', c.archived) order by c.id)
        from public.categories c where c.trip_id = t.id), '[]'::jsonb),
    'expenses', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'createdAt', e.created_at, 'description', e.description,
        'date', e.date, 'categoryId', e.category_id, 'amount', e.money -> 'amount', 'payers', e.money -> 'payers', 'split', e.money -> 'split',
        'deletedAt', e.deleted_at, 'at', coalesce(e.meta -> 'at', '{}'::jsonb), 'by', coalesce(e.meta -> 'by', '{}'::jsonb)) order by e.created_at, e.id)
        from public.expenses e where e.trip_id = t.id and (e.deleted_at is null or e.deleted_at > now() - interval '30 days')), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('id', y.id, 'createdAt', y.created_at, 'from', y.money -> 'from', 'to', y.money -> 'to',
        'amount', y.money -> 'amount', 'date', y.date, 'deletedAt', y.deleted_at,
        'at', coalesce(y.meta -> 'at', '{}'::jsonb), 'by', coalesce(y.meta -> 'by', '{}'::jsonb)) order by y.created_at, y.id)
        from public.payments y where y.trip_id = t.id and (y.deleted_at is null or y.deleted_at > now() - interval '30 days')), '[]'::jsonb),
    'members', coalesce((select jsonb_agg(jsonb_build_object('userId', m.user_id, 'role', m.role, 'personId', m.person_id,
        'device', m.device_label, 'joinedAt', m.joined_at, 'isMe', m.user_id = v_me) order by m.joined_at)
        from public.trip_members m where m.trip_id = t.id), '[]'::jsonb),
    'joinCode', (select s.join_code from public.trip_secrets s where s.trip_id = t.id),
    'serverTime', now()
  ) into v from public.trips t where t.id = p_trip;
  return v;
end $$;

-- Joins using the secret link code. The error is the same for any wrong code.
create or replace function public.join_trip(p_code text, p_label text, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := private.me(); v_trip text;
begin
  perform private.check_version(p_version);
  select s.trip_id into v_trip from public.trip_secrets s where s.join_code = p_code;
  if v_trip is null then raise exception 'BAD_CODE'; end if;
  insert into public.trip_members (trip_id, user_id, role, device_label)
  values (v_trip, v_me, 'member', left(p_label, 60)) on conflict (trip_id, user_id) do nothing;
  return jsonb_build_object('tripId', v_trip);
end $$;

-- Applies a batch of changes in order. Each change is checked on its own: a bad one is reported
-- in "rejected" and the rest still go through. Returns what was applied, conflicts and rejections.
create or replace function public.apply_ops(p_trip text, p_ops jsonb, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := private.me();
  op jsonb; v_id text; v_op text; k text; r record;
  applied jsonb := '[]'::jsonb; conflicts jsonb := '[]'::jsonb; rejected jsonb := '[]'::jsonb;
  v_kind text;
begin
  perform private.check_version(p_version);
  if not private.is_member(p_trip) then raise exception 'NOT_MEMBER'; end if;

  for op in select * from jsonb_array_elements(coalesce(p_ops, '[]'::jsonb)) loop
    v_op := op ->> 'opId'; v_id := op ->> 'id';
    if v_op is null then continue; end if;
    if exists (select 1 from public.applied_ops a where a.trip_id = p_trip and a.op_id = v_op) then
      applied := applied || to_jsonb(v_op); continue;
    end if;

    begin
      case op ->> 't'
        when 'person.add' then
          insert into public.people (trip_id, id, name, position) values (p_trip, v_id, op ->> 'name', (op ->> 'position')::int)
          on conflict (trip_id, id) do nothing;
        when 'person.rename' then
          update public.people set name = op ->> 'name', meta = private.touch(meta, 'name') where trip_id = p_trip and id = v_id;
        when 'person.archive' then
          update public.people set archived = (op ->> 'archived')::boolean where trip_id = p_trip and id = v_id;
        when 'cat.add' then
          insert into public.categories (trip_id, id, name, emoji) values (p_trip, v_id, op ->> 'name', op ->> 'emoji')
          on conflict (trip_id, id) do nothing;
        when 'cat.archive' then
          update public.categories set archived = (op ->> 'archived')::boolean where trip_id = p_trip and id = v_id;
        when 'trip.set' then
          if op ? 'currency' and (op ->> 'currency') is distinct from (select t.currency from public.trips t where t.id = p_trip) then
            if not private.is_owner(p_trip) then raise exception 'NOT_OWNER'; end if;
            -- The currency is fixed once any entry exists, deleted ones included.
            if exists (select 1 from public.expenses where trip_id = p_trip) or exists (select 1 from public.payments where trip_id = p_trip) then
              raise exception 'CURRENCY_LOCKED';
            end if;
            update public.trips set currency = op ->> 'currency' where id = p_trip;
          end if;
          if op ? 'name' and coalesce(op ->> 'name', '') <> '' then
            update public.trips set name = op ->> 'name' where id = p_trip;
          end if;

        when 'expense.put' then
          if coalesce((op ->> 'create')::boolean, false) then
            if not private.valid_expense_money(op -> 'parts' -> 'money') then raise exception 'BAD_EXPENSE'; end if;
            insert into public.expenses (trip_id, id, created_at, description, date, category_id, money, meta)
            values (p_trip, v_id, coalesce((op ->> 'createdAt')::timestamptz, now()), op -> 'parts' ->> 'description',
              coalesce(op -> 'parts' ->> 'date', ''), nullif(op -> 'parts' ->> 'categoryId', ''), op -> 'parts' -> 'money',
              private.touch(private.touch(private.touch(private.touch('{}'::jsonb, 'description'), 'date'), 'categoryId'), 'money'))
            on conflict (trip_id, id) do nothing;
          else
            select * into r from public.expenses where trip_id = p_trip and id = v_id for update;
            -- A deleted or unknown expense ignores the edit: a delete beats an edit.
            if found and r.deleted_at is null then
              foreach k in array array['description', 'date', 'categoryId', 'money'] loop
                continue when not (op -> 'parts' ? k);
                if (r.meta -> 'at' ->> k) is not null and (r.meta -> 'by' ->> k) is distinct from v_me::text
                   and ((op -> 'base' ->> k) is null or (r.meta -> 'at' ->> k)::timestamptz > (op -> 'base' ->> k)::timestamptz) then
                  conflicts := conflicts || jsonb_build_object('opId', v_op, 'kind', 'expense', 'id', v_id, 'part', k, 'by', r.meta -> 'by' ->> k);
                end if;
                if k = 'description' then
                  update public.expenses set description = op -> 'parts' ->> 'description', meta = private.touch(meta, k) where trip_id = p_trip and id = v_id;
                elsif k = 'date' then
                  update public.expenses set date = coalesce(op -> 'parts' ->> 'date', ''), meta = private.touch(meta, k) where trip_id = p_trip and id = v_id;
                elsif k = 'categoryId' then
                  update public.expenses set category_id = nullif(op -> 'parts' ->> 'categoryId', ''), meta = private.touch(meta, k) where trip_id = p_trip and id = v_id;
                else
                  if not private.valid_expense_money(op -> 'parts' -> 'money') then raise exception 'BAD_EXPENSE'; end if;
                  update public.expenses set money = op -> 'parts' -> 'money', meta = private.touch(meta, k) where trip_id = p_trip and id = v_id;
                end if;
              end loop;
            end if;
          end if;
        when 'expense.delete' then
          update public.expenses set deleted_at = coalesce(deleted_at, now()) where trip_id = p_trip and id = v_id;
        when 'expense.restore' then
          if exists (select 1 from public.expenses where trip_id = p_trip and id = v_id and deleted_at <= now() - interval '30 days') then
            raise exception 'RESTORE_EXPIRED';
          end if;
          update public.expenses set deleted_at = null where trip_id = p_trip and id = v_id and deleted_at > now() - interval '30 days';

        when 'payment.put' then
          if coalesce((op ->> 'create')::boolean, false) then
            if not private.valid_payment_money(op -> 'parts' -> 'money') then raise exception 'BAD_PAYMENT'; end if;
            insert into public.payments (trip_id, id, created_at, money, date, meta)
            values (p_trip, v_id, coalesce((op ->> 'createdAt')::timestamptz, now()), op -> 'parts' -> 'money',
              coalesce(op -> 'parts' ->> 'date', ''), private.touch(private.touch('{}'::jsonb, 'money'), 'date'))
            on conflict (trip_id, id) do nothing;
          else
            select * into r from public.payments where trip_id = p_trip and id = v_id for update;
            if found and r.deleted_at is null then
              foreach k in array array['money', 'date'] loop
                continue when not (op -> 'parts' ? k);
                if (r.meta -> 'at' ->> k) is not null and (r.meta -> 'by' ->> k) is distinct from v_me::text
                   and ((op -> 'base' ->> k) is null or (r.meta -> 'at' ->> k)::timestamptz > (op -> 'base' ->> k)::timestamptz) then
                  conflicts := conflicts || jsonb_build_object('opId', v_op, 'kind', 'payment', 'id', v_id, 'part', k, 'by', r.meta -> 'by' ->> k);
                end if;
                if k = 'date' then
                  update public.payments set date = coalesce(op -> 'parts' ->> 'date', ''), meta = private.touch(meta, k) where trip_id = p_trip and id = v_id;
                else
                  if not private.valid_payment_money(op -> 'parts' -> 'money') then raise exception 'BAD_PAYMENT'; end if;
                  update public.payments set money = op -> 'parts' -> 'money', meta = private.touch(meta, k) where trip_id = p_trip and id = v_id;
                end if;
              end loop;
            end if;
          end if;
        when 'payment.delete' then
          update public.payments set deleted_at = coalesce(deleted_at, now()) where trip_id = p_trip and id = v_id;
        when 'payment.restore' then
          if exists (select 1 from public.payments where trip_id = p_trip and id = v_id and deleted_at <= now() - interval '30 days') then
            raise exception 'RESTORE_EXPIRED';
          end if;
          update public.payments set deleted_at = null where trip_id = p_trip and id = v_id and deleted_at > now() - interval '30 days';

        else raise exception 'UNKNOWN_OP';
      end case;

      insert into public.applied_ops (trip_id, op_id) values (p_trip, v_op) on conflict do nothing;
      applied := applied || to_jsonb(v_op);
    exception when others then
      rejected := rejected || jsonb_build_object('opId', v_op, 'reason', sqlerrm);
    end;
  end loop;

  return jsonb_build_object('applied', applied, 'conflicts', conflicts, 'rejected', rejected);
end $$;

create or replace function public.set_my_person(p_trip text, p_person text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_member(p_trip) then raise exception 'NOT_MEMBER'; end if;
  update public.trip_members set person_id = p_person where trip_id = p_trip and user_id = private.me();
end $$;

create or replace function public.rotate_join_code(p_trip text) returns text
language plpgsql security definer set search_path = '' as $$
declare v_code text := private.new_code();
begin
  if not private.is_owner(p_trip) then raise exception 'NOT_OWNER'; end if;
  update public.trip_secrets set join_code = v_code where trip_id = p_trip;
  return v_code;
end $$;

create or replace function public.promote_member(p_trip text, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner(p_trip) then raise exception 'NOT_OWNER'; end if;
  update public.trip_members set role = 'owner' where trip_id = p_trip and user_id = p_user;
end $$;

-- An owner can step down only while another owner remains.
create or replace function public.step_down(p_trip text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner(p_trip) then raise exception 'NOT_OWNER'; end if;
  -- Lock the owner rows so two owners cannot step down at the same time.
  perform 1 from public.trip_members where trip_id = p_trip and role = 'owner' for update;
  if not exists (select 1 from public.trip_members where trip_id = p_trip and role = 'owner' and user_id <> private.me()) then
    raise exception 'LAST_OWNER';
  end if;
  update public.trip_members set role = 'member' where trip_id = p_trip and user_id = private.me();
end $$;

-- Removes a device. Owners must step down before they can be removed.
create or replace function public.remove_member(p_trip text, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner(p_trip) then raise exception 'NOT_OWNER'; end if;
  if p_user = private.me() then raise exception 'USE_LEAVE'; end if;
  delete from public.trip_members where trip_id = p_trip and user_id = p_user and role = 'member';
  if not found then raise exception 'CANNOT_REMOVE'; end if;
end $$;

-- Leaves the trip. Entries added stay in the trip.
create or replace function public.leave_trip(p_trip text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- Lock the owner rows so two owners cannot leave at the same time.
  if private.is_owner(p_trip) then perform 1 from public.trip_members where trip_id = p_trip and role = 'owner' for update; end if;
  if private.is_owner(p_trip)
     and not exists (select 1 from public.trip_members where trip_id = p_trip and role = 'owner' and user_id <> private.me()) then
    raise exception 'LAST_OWNER';
  end if;
  delete from public.trip_members where trip_id = p_trip and user_id = private.me();
end $$;

create or replace function public.delete_trip(p_trip text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner(p_trip) then raise exception 'NOT_OWNER'; end if;
  delete from public.trips where id = p_trip;
end $$;

-- ---------- Permissions ----------
revoke all on all functions in schema public from public, anon, authenticated;
revoke all on all functions in schema private from public, anon, authenticated;
grant execute on function public.keepalive() to anon, authenticated;
grant execute on function
  public.trip_exists(text), public.create_trip(jsonb, int), public.get_trip(text, int), public.join_trip(text, text, int),
  public.apply_ops(text, jsonb, int), public.set_my_person(text, text), public.rotate_join_code(text),
  public.promote_member(text, uuid), public.step_down(text), public.remove_member(text, uuid),
  public.leave_trip(text), public.delete_trip(text)
  to authenticated;
-- Policies and the Realtime check call these as the signed-in user.
grant execute on function private.is_member(text), private.is_owner(text) to authenticated;
