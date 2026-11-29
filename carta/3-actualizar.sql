-- =====================================================================
-- Carta digital · ACTUALIZACIÓN para proyectos ya instalados (idempotente)
-- Agrega: antispam en crear_pedido, dashboard sin pedidos cancelados y avisos en vivo (Realtime).
-- Pegar COMPLETO en Supabase → SQL Editor → Run. No toca datos ni políticas.
-- =====================================================================

-- Avisos en vivo de pedidos nuevos (Realtime respeta las políticas RLS)
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pedidos') then
    alter publication supabase_realtime add table public.pedidos;
  end if;
end $$;

-- Crear pedido: valida y recalcula precios/total en el servidor
create or replace function public.crear_pedido(
  p_local text, p_nombre text, p_apellido text, p_telefono text, p_domicilio text, p_items jsonb,
  p_descripcion text default null, p_metodo text default 'efectivo'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_local bigint;
  v_alias text;
  v_total numeric(10,2);
  v_id bigint;
  v_found int;
  v_n int;
  v_max int;
begin
  p_nombre := btrim(regexp_replace(coalesce(p_nombre, ''), '\s+', ' ', 'g'));
  p_apellido := btrim(regexp_replace(coalesce(p_apellido, ''), '\s+', ' ', 'g'));
  p_telefono := btrim(regexp_replace(coalesce(p_telefono, ''), '\s+', ' ', 'g'));
  p_domicilio := btrim(regexp_replace(coalesce(p_domicilio, ''), '\s+', ' ', 'g'));
  p_descripcion := nullif(btrim(regexp_replace(coalesce(p_descripcion, ''), '\s+', ' ', 'g')), '');
  p_metodo := coalesce(p_metodo, 'efectivo');

  if char_length(p_nombre) not between 1 and 60 then raise exception 'Nombre inválido'; end if;
  if char_length(p_apellido) not between 1 and 60 then raise exception 'Apellido inválido'; end if;
  if p_telefono !~ '^[0-9+() -]{8,20}$' or char_length(regexp_replace(p_telefono, '\D', '', 'g')) < 8 then
    raise exception 'Teléfono inválido';
  end if;
  if char_length(p_domicilio) not between 5 and 200 then raise exception 'Domicilio inválido'; end if;
  if p_descripcion is not null and char_length(p_descripcion) > 300 then raise exception 'La descripción es demasiado larga'; end if;
  if p_metodo not in ('efectivo', 'transferencia') then raise exception 'Forma de pago inválida'; end if;

  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 50 then
    raise exception 'Pedido vacío o inválido';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) e
    where coalesce(e->>'comidaId', '') !~ '^[0-9]{1,9}$'
       or coalesce(e->>'cantidad', '') !~ '^([1-9]|[1-4][0-9]|50)$'
  ) then
    raise exception 'Pedido inválido';
  end if;

  select id, alias_transferencia into v_local, v_alias from public.locales where slug = lower(btrim(coalesce(p_local, '')));
  if v_local is null then raise exception 'Local no encontrado'; end if;
  if p_metodo = 'transferencia' and v_alias is null then
    raise exception 'Este local no acepta transferencia por ahora' using hint = 'sin_transferencia';
  end if;

  -- Antispam: máx. 3 pedidos por teléfono y 40 por local cada 10 minutos
  if (select count(*) from public.pedidos
      where local_id = v_local and created_at > now() - interval '10 minutes'
        and regexp_replace(cliente_telefono, '\D', '', 'g') = regexp_replace(p_telefono, '\D', '', 'g')) >= 3 then
    raise exception 'Ya enviaste varios pedidos hace instantes. Esperá unos minutos.';
  end if;
  if (select count(*) from public.pedidos where local_id = v_local and created_at > now() - interval '10 minutes') >= 40 then
    raise exception 'Estamos recibiendo muchos pedidos. Probá de nuevo en unos minutos.';
  end if;

  select count(*), coalesce(sum(l.precio_unit * l.cantidad), 0), coalesce(max(l.cantidad), 0)
    into v_found, v_total, v_max
  from (
    select c.id, c.nombre, r.cantidad,
           case when c.promo and c.precio_promo is not null then c.precio_promo else c.precio end as precio_unit
    from (
      select (e->>'comidaId')::bigint as comida_id, sum((e->>'cantidad')::int) as cantidad
      from jsonb_array_elements(p_items) e group by 1
    ) r
    join public.comidas c on c.id = r.comida_id and c.local_id = v_local and c.disponible
  ) l;

  select count(distinct (e->>'comidaId')::bigint) into v_n from jsonb_array_elements(p_items) e;

  if v_found <> v_n then
    raise exception 'Algún producto ya no está disponible' using hint = 'no_disponible';
  end if;
  if v_max > 50 then raise exception 'Cantidad inválida'; end if;

  insert into public.pedidos (local_id, cliente_nombre, cliente_apellido, cliente_telefono, cliente_domicilio, descripcion, metodo_pago, total)
  values (v_local, p_nombre, p_apellido, p_telefono, p_domicilio, p_descripcion, p_metodo, v_total)
  returning id into v_id;

  insert into public.pedido_items (pedido_id, comida_id, nombre, cantidad, precio_unit)
  select v_id, l.id, l.nombre, l.cantidad, l.precio_unit
  from (
    select c.id, c.nombre, r.cantidad,
           case when c.promo and c.precio_promo is not null then c.precio_promo else c.precio end as precio_unit
    from (
      select (e->>'comidaId')::bigint as comida_id, sum((e->>'cantidad')::int) as cantidad
      from jsonb_array_elements(p_items) e group by 1
    ) r
    join public.comidas c on c.id = r.comida_id and c.local_id = v_local and c.disponible
  ) l;

  return jsonb_build_object('pedidoId', v_id, 'total', v_total);
end;
$$;
revoke all on function public.crear_pedido(text, text, text, text, text, jsonb, text, text) from public;
grant execute on function public.crear_pedido(text, text, text, text, text, jsonb, text, text) to anon, authenticated;

-- Dashboard del admin (security invoker: aplica RLS). Ingresos = pagos registrados.
create or replace function public.dashboard()
returns jsonb
language sql stable security invoker
set search_path = ''
as $$
  with t as (select now() at time zone 'America/Argentina/Buenos_Aires' as n)
  select jsonb_build_object(
    'totalPedidos', count(*) filter (where p.estado <> 'cancelado'),
    'pendientes', count(*) filter (where p.estado = 'pendiente'),
    'porCobrar', coalesce(sum(p.total) filter (where not p.pagado and p.estado <> 'cancelado'), 0),
    'ingresos', jsonb_build_object(
      'total', coalesce(sum(p.total) filter (where p.pagado), 0),
      'hoy', coalesce(sum(p.total) filter (where p.pagado
        and p.pagado_at at time zone 'America/Argentina/Buenos_Aires' >= date_trunc('day', t.n)), 0),
      'semana', coalesce(sum(p.total) filter (where p.pagado
        and p.pagado_at at time zone 'America/Argentina/Buenos_Aires' >= date_trunc('week', t.n)), 0),
      'mes', coalesce(sum(p.total) filter (where p.pagado
        and p.pagado_at at time zone 'America/Argentina/Buenos_Aires' >= date_trunc('month', t.n)), 0)
    ),
    'masPedida', (
      select jsonb_build_object('nombre', x.nombre, 'cantidad', x.cantidad)
      from (
        select i.nombre, sum(i.cantidad)::int as cantidad
        from public.pedido_items i
        join public.pedidos p2 on p2.id = i.pedido_id
        where p2.estado <> 'cancelado'
        group by i.nombre order by 2 desc limit 1
      ) x
    )
  )
  from public.pedidos p, t
$$;
revoke all on function public.dashboard() from public;
grant execute on function public.dashboard() to authenticated;
