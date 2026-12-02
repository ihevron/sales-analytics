-- Additive, service-role-only storage. No existing sales tables or Storage
-- objects are changed. Activation is a separate operational step after deploy.
create table public.sales_sqlite_store (
  key text primary key,
  mode text not null default 'legacy' check (mode in ('legacy', 'paused', 'incremental')),
  hash text,
  base_hash text,
  base_gzip text,
  length bigint,
  pages jsonb not null default '{}'::jsonb,
  revision bigint not null default 0,
  updated_at timestamptz not null default now(),
  check (hash is null or hash ~ '^[a-f0-9]{64}$'),
  check (length is null or length between 100 and 1073741824)
);
alter table public.sales_sqlite_store enable row level security;
revoke all on public.sales_sqlite_store from public, anon, authenticated;
grant select, insert, update on public.sales_sqlite_store to service_role;

create function public.sales_sqlite_read(p_key text, p_known_hash text default null, p_known_base_hash text default null)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce((
    select case
      when s.mode = 'legacy' then jsonb_build_object('mode', s.mode)
      when s.hash is null then jsonb_build_object('mode', s.mode, 'hash', null)
      when s.hash = p_known_hash then jsonb_build_object('mode', s.mode, 'hash', s.hash, 'unchanged', true)
      else jsonb_build_object('mode', s.mode, 'hash', s.hash, 'length', s.length,
        'base_hash', s.base_hash, 'pages', s.pages, 'revision', s.revision,
        'base_gzip', case when s.base_hash = p_known_base_hash then null else s.base_gzip end)
      end
    from public.sales_sqlite_store s where s.key = p_key
  ), jsonb_build_object('mode', 'legacy'));
$$;

create function public.sales_sqlite_save(p_key text, p_expected_hash text, p_hash text,
  p_length bigint, p_pages jsonb, p_base_gzip text default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  s public.sales_sqlite_store%rowtype;
  entry record;
  merged jsonb;
  decoded bytea;
begin
  select * into s from public.sales_sqlite_store where key = p_key for update;
  if not found or s.mode <> 'incremental' then
    raise sqlstate 'PT503' using message = 'Incremental storage is not active';
  end if;
  if s.hash is distinct from p_expected_hash then
    raise sqlstate 'PT409' using message = 'Database version conflict; refresh before saving';
  end if;
  if p_hash is null or p_hash !~ '^[a-f0-9]{64}$' or p_length is null or
     p_length < 100 or p_length > 1073741824 or jsonb_typeof(p_pages) is distinct from 'object' then
    raise exception 'Invalid snapshot metadata';
  end if;
  if p_base_gzip is not null then
    decoded := decode(p_base_gzip, 'base64');
    if octet_length(decoded) < 20 or substring(decoded from 1 for 2) <> decode('1f8b', 'hex') then
      raise exception 'Invalid compressed snapshot';
    end if;
    if p_pages <> '{}'::jsonb then raise exception 'Checkpoint cannot also contain patches'; end if;
    merged := '{}'::jsonb;
  else
    if s.hash is null then raise exception 'Initial snapshot required'; end if;
    for entry in select * from jsonb_each_text(p_pages) loop
      if entry.key !~ '^(0|[1-9][0-9]{0,8})$' then raise exception 'Invalid page index'; end if;
      if entry.key::bigint * 4096 >= p_length then raise exception 'Page outside snapshot'; end if;
      if octet_length(decode(entry.value, 'base64')) <> least(4096::bigint, p_length - entry.key::bigint * 4096) then
        raise exception 'Invalid page length';
      end if;
    end loop;
    -- Remove pages beyond a truncated file so they cannot resurrect on growth.
    select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) into merged
      from jsonb_each(s.pages || p_pages) e where e.key::bigint * 4096 < p_length;
  end if;
  if s.hash = p_hash then return jsonb_build_object('hash', s.hash, 'revision', s.revision, 'noop', true); end if;
  update public.sales_sqlite_store set
    hash = p_hash, length = p_length, pages = merged,
    base_hash = case when p_base_gzip is null then s.base_hash else p_hash end,
    base_gzip = coalesce(p_base_gzip, s.base_gzip),
    revision = revision + 1, updated_at = now()
  where key = p_key returning * into s;
  return jsonb_build_object('hash', s.hash, 'revision', s.revision);
end;
$$;

revoke all on function public.sales_sqlite_read(text,text,text) from public, anon, authenticated;
revoke all on function public.sales_sqlite_save(text,text,text,bigint,jsonb,text) from public, anon, authenticated;
grant execute on function public.sales_sqlite_read(text,text,text) to service_role;
grant execute on function public.sales_sqlite_save(text,text,text,bigint,jsonb,text) to service_role;
insert into public.sales_sqlite_store(key, mode) values ('sales-analytics/sales-analytics.sqlite', 'legacy');
notify pgrst, 'reload schema';
