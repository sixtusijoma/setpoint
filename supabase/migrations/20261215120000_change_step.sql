-- step is how many degrees this temperature moved from the previous setpoint in the same mode.
-- The first temperature in a mode has no step. A mode-change row is not a temperature, so its step stays empty.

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
    'mode', mode,
    'step', step
  ) order by changed_at), '[]'::jsonb)
  from (
    select
      changed_at,
      setpoint,
      source,
      label,
      from_mode,
      to_mode,
      mode,
      case
        when setpoint is null then null
        else setpoint - lag(setpoint) over (
          partition by mode, (setpoint is null)
          order by changed_at, id
        )
      end as step
    from public.setpoint_changes
  ) as marked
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
    'mode', mode,
    'step', step
  ) order by changed_at desc, id desc), '[]'::jsonb)
  from (
    select id, changed_at, setpoint, source, label, from_mode, to_mode, mode, step
    from (
      select
        id,
        changed_at,
        setpoint,
        source,
        label,
        from_mode,
        to_mode,
        mode,
        case
          when setpoint is null then null
          else setpoint - lag(setpoint) over (
            partition by mode, (setpoint is null)
            order by changed_at, id
          )
        end as step
      from public.setpoint_changes
    ) as marked
    where p_before_at is null
      or (changed_at, id) < (p_before_at, coalesce(p_before_id, 9223372036854775807))
    order by changed_at desc, id desc
    limit greatest(1, least(coalesce(p_limit, 20), 101))
  ) as page;
$$;

revoke all on function public.list_setpoint_changes(timestamptz, timestamptz) from public;
revoke all on function public.list_setpoint_changes_page(timestamptz, bigint, int) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.list_setpoint_changes(timestamptz, timestamptz) from anon, authenticated';
    execute 'revoke all on function public.list_setpoint_changes_page(timestamptz, bigint, int) from anon, authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.list_setpoint_changes(timestamptz, timestamptz) to service_role';
    execute 'grant execute on function public.list_setpoint_changes_page(timestamptz, bigint, int) to service_role';
  end if;
end $$;
