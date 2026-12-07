-- A temperature row records the thermostat mode it was written in.
-- A mode row already stores from_mode and to_mode, so this column stays empty there.
-- Older temperature rows take that mode only from a mode-change row at or before them.

alter table public.setpoint_changes
  add column if not exists mode text;

alter table public.setpoint_changes
  drop constraint if exists setpoint_changes_shape_check;

alter table public.setpoint_changes
  add constraint setpoint_changes_shape_check
  check (
    (
      setpoint is not null
      and from_mode is null
      and to_mode is null
      and (mode is null or mode in ('heat', 'off', 'cool'))
    )
    or (
      setpoint is null
      and mode is null
      and from_mode in ('heat', 'off', 'cool', 'unknown')
      and to_mode in ('heat', 'off', 'cool')
      and from_mode is distinct from to_mode
    )
  );

update public.setpoint_changes as row
set mode = picked.to_mode
from (
  select later.id, (
    select earlier.to_mode
    from public.setpoint_changes as earlier
    where earlier.setpoint is null
      and earlier.to_mode in ('heat', 'off', 'cool')
      and (earlier.changed_at, earlier.id) <= (later.changed_at, later.id)
    order by earlier.changed_at desc, earlier.id desc
    limit 1
  ) as to_mode
  from public.setpoint_changes as later
  where later.setpoint is not null
    and later.mode is null
) as picked
where row.id = picked.id
  and picked.to_mode is not null;

drop function if exists public.insert_setpoint_change(timestamptz, int, text, text, text, text);

create or replace function public.insert_setpoint_change(
  p_at timestamptz,
  p_setpoint int,
  p_source text,
  p_label text,
  p_from_mode text default null,
  p_to_mode text default null,
  p_mode text default null
)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.setpoint_changes (changed_at, setpoint, source, label, from_mode, to_mode, mode)
  values (p_at, p_setpoint, p_source, p_label, p_from_mode, p_to_mode, p_mode);
$$;

create or replace function public.list_setpoint_changes(
  p_since timestamptz,
  p_until timestamptz default null
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'at', changed_at,
    'setpoint', setpoint,
    'source', source,
    'label', label,
    'fromMode', from_mode,
    'toMode', to_mode,
    'mode', mode
  ) order by changed_at), '[]'::jsonb)
  from public.setpoint_changes
  where changed_at >= p_since
    and (p_until is null or changed_at <= p_until);
$$;

create or replace function public.list_setpoint_changes_page(
  p_before_at timestamptz default null,
  p_before_id bigint default null,
  p_limit int default 20
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id,
    'at', changed_at,
    'setpoint', setpoint,
    'source', source,
    'label', label,
    'fromMode', from_mode,
    'toMode', to_mode,
    'mode', mode
  ) order by changed_at desc, id desc), '[]'::jsonb)
  from (
    select id, changed_at, setpoint, source, label, from_mode, to_mode, mode
    from public.setpoint_changes
    where p_before_at is null
      or (changed_at, id) < (p_before_at, coalesce(p_before_id, 9223372036854775807))
    order by changed_at desc, id desc
    limit greatest(1, least(coalesce(p_limit, 20), 101))
  ) page;
$$;

revoke all on function public.insert_setpoint_change(timestamptz, int, text, text, text, text, text) from public;
revoke all on function public.list_setpoint_changes(timestamptz, timestamptz) from public;
revoke all on function public.list_setpoint_changes_page(timestamptz, bigint, int) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.insert_setpoint_change(timestamptz, int, text, text, text, text, text) from anon, authenticated';
    execute 'revoke all on function public.list_setpoint_changes(timestamptz, timestamptz) from anon, authenticated';
    execute 'revoke all on function public.list_setpoint_changes_page(timestamptz, bigint, int) from anon, authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.insert_setpoint_change(timestamptz, int, text, text, text, text, text) to service_role';
    execute 'grant execute on function public.list_setpoint_changes(timestamptz, timestamptz) to service_role';
    execute 'grant execute on function public.list_setpoint_changes_page(timestamptz, bigint, int) to service_role';
  end if;
end $$;
