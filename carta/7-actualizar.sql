-- =====================================================================
-- Carta digital · ACTUALIZACIÓN 5 (después de 6-actualizar.sql) — idempotente
-- Agrega: estado "en preparación", extras y variantes (grupos de opciones por plato)
-- y estadísticas por rango de fechas.
-- Compatible con la carta anterior: los pedidos sin opciones se calculan igual que antes.
-- Pegar COMPLETO en Supabase → SQL Editor → Run. No borra datos.
-- =====================================================================

-- ---------- 1) Estado "preparando" ----------
alter table public.pedidos drop constraint if exists pedidos_estado_check;
alter table public.pedidos add constraint pedidos_estado_check
  check (estado in ('pendiente', 'preparando', 'salio', 'cancelado'));

-- ---------- 2) Extras y variantes ----------
-- Grupo de opciones del local (ej: "Tamaño", "Extras"); se asigna a uno o varios platos.
create table if not exists public.grupos_opciones (
  id bigint generated always as identity primary key,
  local_id bigint not null references public.locales(id) on delete cascade,
  nombre text not null check (char_length(nombre) between 1 and 40),
  tipo text not null default 'multiple' check (tipo in ('unica', 'multiple')),
  obligatorio boolean not null default false,
  max_opciones int check (max_opciones is null or max_opciones between 1 and 20),
  orden int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists grupos_opciones_local_idx on public.grupos_opciones(local_id);

create table if not exists public.opciones (
  id bigint generated always as identity primary key,
  grupo_id bigint not null references public.grupos_opciones(id) on delete cascade,
  nombre text not null check (char_length(nombre) between 1 and 60),
  precio_extra numeric(10,2) not null default 0 check (precio_extra >= 0),
  disponible boolean not null default true,
  orden int not null default 0
);
create index if not exists opciones_grupo_idx on public.opciones(grupo_id);

create table if not exists public.comida_grupos (
  comida_id bigint not null references public.comidas(id) on delete cascade,
  grupo_id bigint not null references public.grupos_opciones(id) on delete cascade,
  primary key (comida_id, grupo_id)
);
create index if not exists comida_grupos_grupo_idx on public.comida_grupos(grupo_id);

-- Lo elegido queda "congelado" en el pedido: [{"grupo":"Tamaño","nombre":"Grande","precio":3000}]
alter table public.pedido_items
  add column if not exists opciones jsonb check (opciones is null or jsonb_typeof(opciones) = 'array');

alter table public.grupos_opciones enable row level security;
alter table public.opciones enable row level security;
alter table public.comida_grupos enable row level security;

revoke all on table public.grupos_opciones, public.opciones, public.comida_grupos from anon, authenticated;
grant select on public.grupos_opciones, public.opciones, public.comida_grupos to anon, authenticated;
grant insert, update, delete on public.grupos_opciones, public.opciones, public.comida_grupos to authenticated;

drop policy if exists grupos_lectura on public.grupos_opciones;
create policy grupos_lectura on public.grupos_opciones for select to anon, authenticated using (true);
drop policy if exists grupos_escritura on public.grupos_opciones;
create policy grupos_escritura on public.grupos_opciones for all to authenticated
  using (local_id = (select public.mi_local())) with check (local_id = (select public.mi_local()));

drop policy if exists opciones_lectura on public.opciones;
create policy opciones_lectura on public.opciones for select to anon, authenticated using (true);
drop policy if exists opciones_escritura on public.opciones;
create policy opciones_escritura on public.opciones for all to authenticated
  using (grupo_id in (select id from public.grupos_opciones where local_id = (select public.mi_local())))
  with check (grupo_id in (select id from public.grupos_opciones where local_id = (select public.mi_local())));

drop policy if exists comida_grupos_lectura on public.comida_grupos;
create policy comida_grupos_lectura on public.comida_grupos for select to anon, authenticated using (true);
drop policy if exists comida_grupos_escritura on public.comida_grupos;
create policy comida_grupos_escritura on public.comida_grupos for all to authenticated
  using (comida_id in (select id from public.comidas where local_id = (select public.mi_local())))
  with check (
    comida_id in (select id from public.comidas where local_id = (select public.mi_local()))
    and grupo_id in (select id from public.grupos_opciones where local_id = (select public.mi_local()))
  );

-- ---------- 3) Crear pedido con extras/variantes ----------
-- Cada elemento de p_items es una línea: {"comidaId":1,"cantidad":2,"nota":"sin cebolla","opciones":[10,12]}
-- El precio de cada línea = precio del plato (promo si corresponde) + extras elegidos, todo calculado acá.
create or replace function public.crear_pedido(
  p_local text, p_nombre text, p_apellido text, p_telefono text, p_domicilio text, p_items jsonb,
  p_descripcion text default null, p_metodo text default 'efectivo', p_tipo text default 'delivery'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_local bigint;
  v_alias text;
  v_acepta_d boolean;
  v_acepta_r boolean;
  v_costo numeric(10,2);
  v_envio numeric(10,2) := 0;
  v_subtotal numeric(10,2) := 0;
  v_total numeric(10,2);
  v_id bigint;
  v_lines jsonb := '[]'::jsonb;
  v_qtotal int := 0;
  el jsonb;
  g record;
  v_cid bigint;
  v_qty int;
  v_nota text;
  v_ids bigint[];
  v_cnombre text;
  v_base numeric(10,2);
  v_cnt int;
  v_extra numeric(10,2);
  v_snap jsonb;
begin
  p_nombre := btrim(regexp_replace(coalesce(p_nombre, ''), '\s+', ' ', 'g'));
  p_apellido := btrim(regexp_replace(coalesce(p_apellido, ''), '\s+', ' ', 'g'));
  p_telefono := btrim(regexp_replace(coalesce(p_telefono, ''), '\s+', ' ', 'g'));
  p_domicilio := btrim(regexp_replace(coalesce(p_domicilio, ''), '\s+', ' ', 'g'));
  p_descripcion := nullif(btrim(regexp_replace(coalesce(p_descripcion, ''), '\s+', ' ', 'g')), '');
  p_metodo := coalesce(p_metodo, 'efectivo');
  p_tipo := coalesce(p_tipo, 'delivery');

  if char_length(p_nombre) not between 2 and 100 then raise exception 'Nombre inválido'; end if;
  if char_length(p_apellido) > 60 then raise exception 'Apellido inválido'; end if;
  if p_telefono !~ '^[0-9+() -]{8,20}$' or char_length(regexp_replace(p_telefono, '\D', '', 'g')) < 8 then
    raise exception 'Teléfono inválido';
  end if;
  if p_tipo not in ('delivery', 'retiro') then raise exception 'Tipo de entrega inválido'; end if;
  if p_tipo = 'delivery' then
    if char_length(p_domicilio) not between 5 and 200 then raise exception 'Domicilio inválido'; end if;
  else
    p_domicilio := 'Retira en el local';
  end if;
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

  select id, alias_transferencia, acepta_delivery, acepta_retiro, costo_envio
    into v_local, v_alias, v_acepta_d, v_acepta_r, v_costo
  from public.locales where slug = lower(btrim(coalesce(p_local, '')));
  if v_local is null then raise exception 'Local no encontrado'; end if;
  if not public.local_abierto(v_local) then
    raise exception 'El local está cerrado por el momento.' using hint = 'cerrado';
  end if;
  if p_tipo = 'delivery' and not v_acepta_d then
    raise exception 'Este local no hace delivery por ahora.' using hint = 'tipo_no_disponible';
  end if;
  if p_tipo = 'retiro' and not v_acepta_r then
    raise exception 'Este local no ofrece retiro por ahora.' using hint = 'tipo_no_disponible';
  end if;
  if p_tipo = 'delivery' then v_envio := v_costo; end if;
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

  -- Líneas del pedido
  for el in select e from jsonb_array_elements(p_items) e loop
    v_cid := (el->>'comidaId')::bigint;
    v_qty := (el->>'cantidad')::int;
    v_qtotal := v_qtotal + v_qty;
    v_nota := nullif(left(btrim(regexp_replace(coalesce(el->>'nota', ''), '\s+', ' ', 'g')), 120), '');

    select c.nombre, case when c.promo and c.precio_promo is not null then c.precio_promo else c.precio end
      into v_cnombre, v_base
    from public.comidas c where c.id = v_cid and c.local_id = v_local and c.disponible;
    if not found then
      raise exception 'Algún producto ya no está disponible' using hint = 'no_disponible';
    end if;

    -- opciones elegidas (ids), validadas contra lo que el plato realmente ofrece
    if jsonb_typeof(coalesce(el->'opciones', '[]'::jsonb)) <> 'array'
       or jsonb_array_length(coalesce(el->'opciones', '[]'::jsonb)) > 20 then
      raise exception 'Pedido inválido';
    end if;
    if exists (select 1 from jsonb_array_elements_text(coalesce(el->'opciones', '[]'::jsonb)) x where x !~ '^[0-9]{1,9}$') then
      raise exception 'Pedido inválido';
    end if;
    v_ids := array(select distinct x::bigint from jsonb_array_elements_text(coalesce(el->'opciones', '[]'::jsonb)) x);

    select count(*), coalesce(sum(o.precio_extra), 0),
           coalesce(jsonb_agg(jsonb_build_object('grupo', gr.nombre, 'nombre', o.nombre, 'precio', o.precio_extra)
                              order by gr.orden, gr.id, o.orden, o.id), '[]'::jsonb)
      into v_cnt, v_extra, v_snap
    from public.opciones o
    join public.grupos_opciones gr on gr.id = o.grupo_id and gr.local_id = v_local
    join public.comida_grupos cg on cg.grupo_id = gr.id and cg.comida_id = v_cid
    where o.id = any(v_ids) and o.disponible;
    if v_cnt <> coalesce(array_length(v_ids, 1), 0) then
      raise exception 'Alguna opción ya no está disponible' using hint = 'opcion_no_disponible';
    end if;

    for g in
      select gr.nombre, gr.tipo, gr.obligatorio, gr.max_opciones,
             (select count(*) from public.opciones o2 where o2.grupo_id = gr.id and o2.id = any(v_ids)) as elegidas
      from public.grupos_opciones gr
      join public.comida_grupos cg on cg.grupo_id = gr.id and cg.comida_id = v_cid
      where gr.local_id = v_local
    loop
      if g.obligatorio and g.elegidas < 1 then
        raise exception 'Elegí una opción en "%"', g.nombre using hint = 'opcion_requerida';
      end if;
      if g.tipo = 'unica' and g.elegidas > 1 then
        raise exception 'Solo podés elegir una opción en "%"', g.nombre;
      end if;
      if g.max_opciones is not null and g.elegidas > g.max_opciones then
        raise exception 'Podés elegir hasta % opciones en "%"', g.max_opciones, g.nombre;
      end if;
    end loop;

    v_lines := v_lines || jsonb_build_object(
      'comida_id', v_cid, 'nombre', v_cnombre, 'cantidad', v_qty, 'nota', v_nota,
      'opciones', case when v_cnt = 0 then null else v_snap end,
      'precio_unit', v_base + v_extra);
    v_subtotal := v_subtotal + (v_base + v_extra) * v_qty;
  end loop;

  if v_qtotal > 200 then raise exception 'Cantidad inválida'; end if;

  v_total := v_subtotal + v_envio;

  insert into public.pedidos (local_id, cliente_nombre, cliente_apellido, cliente_telefono, cliente_domicilio, descripcion, metodo_pago, tipo_entrega, costo_envio, total)
  values (v_local, p_nombre, p_apellido, p_telefono, p_domicilio, p_descripcion, p_metodo, p_tipo, v_envio, v_total)
  returning id into v_id;

  insert into public.pedido_items (pedido_id, comida_id, nombre, cantidad, precio_unit, nota, opciones)
  select v_id, (l->>'comida_id')::bigint, l->>'nombre', (l->>'cantidad')::int, (l->>'precio_unit')::numeric,
         l->>'nota', nullif(l->'opciones', 'null'::jsonb)
  from jsonb_array_elements(v_lines) l;

  return jsonb_build_object('pedidoId', v_id, 'total', v_total, 'envio', v_envio);
end;
$$;
revoke all on function public.crear_pedido(text, text, text, text, text, jsonb, text, text, text) from public;
grant execute on function public.crear_pedido(text, text, text, text, text, jsonb, text, text, text) to anon, authenticated;

-- ---------- 4) Dashboard (suma pedidos en preparación) ----------
create or replace function public.dashboard()
returns jsonb
language sql stable security invoker
set search_path = ''
as $$
  with t as (select now() at time zone 'America/Argentina/Buenos_Aires' as n)
  select jsonb_build_object(
    'totalPedidos', count(*) filter (where p.estado <> 'cancelado'),
    'pendientes', count(*) filter (where p.estado = 'pendiente'),
    'enPreparacion', count(*) filter (where p.estado = 'preparando'),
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
revoke all on function public.dashboard() from public, anon;
grant execute on function public.dashboard() to authenticated;

-- ---------- 5) Estadísticas por rango de fechas (hora de Argentina, máx. 1 año) ----------
create or replace function public.estadisticas(p_desde date default null, p_hasta date default null)
returns jsonb
language sql stable security invoker
set search_path = ''
as $$
  with r as (
    select coalesce(p_desde, (now() at time zone 'America/Argentina/Buenos_Aires')::date - 29) as d,
           coalesce(p_hasta, (now() at time zone 'America/Argentina/Buenos_Aires')::date) as h
  ), base as (
    select p.id, p.total, p.pagado, p.metodo_pago, p.tipo_entrega, p.estado,
           (p.created_at at time zone 'America/Argentina/Buenos_Aires') as t
    from public.pedidos p, r
    where (p.created_at at time zone 'America/Argentina/Buenos_Aires')::date between r.d and least(r.h, r.d + 366)
  ), ok as (
    select * from base where estado <> 'cancelado'
  )
  select jsonb_build_object(
    'desde', (select d from r),
    'hasta', (select least(h, d + 366) from r),
    'pedidos', (select count(*) from ok),
    'cancelados', (select count(*) from base where estado = 'cancelado'),
    'ventas', (select coalesce(sum(total), 0) from ok),
    'cobrado', (select coalesce(sum(total) filter (where pagado), 0) from ok),
    'ticketPromedio', (select coalesce(round(avg(total), 2), 0) from ok),
    'porDia', (select coalesce(jsonb_agg(jsonb_build_object('dia', x.dia, 'pedidos', x.n, 'ventas', x.v) order by x.dia), '[]'::jsonb)
               from (select t::date as dia, count(*) as n, sum(total) as v from ok group by 1) x),
    'porHora', (select coalesce(jsonb_agg(jsonb_build_object('hora', x.hora, 'pedidos', x.n) order by x.hora), '[]'::jsonb)
                from (select extract(hour from t)::int as hora, count(*) as n from ok group by 1) x),
    'porPago', (select coalesce(jsonb_agg(jsonb_build_object('metodo', x.metodo_pago, 'pedidos', x.n, 'ventas', x.v)), '[]'::jsonb)
                from (select metodo_pago, count(*) as n, sum(total) as v from ok group by 1) x),
    'porEntrega', (select coalesce(jsonb_agg(jsonb_build_object('tipo', x.tipo_entrega, 'pedidos', x.n, 'ventas', x.v)), '[]'::jsonb)
                   from (select tipo_entrega, count(*) as n, sum(total) as v from ok group by 1) x),
    'topPlatos', (select coalesce(jsonb_agg(jsonb_build_object('nombre', x.nombre, 'cantidad', x.cantidad, 'monto', x.monto)
                                            order by x.cantidad desc, x.nombre), '[]'::jsonb)
                  from (select i.nombre, sum(i.cantidad)::int as cantidad, sum(i.cantidad * i.precio_unit) as monto
                        from public.pedido_items i join ok on ok.id = i.pedido_id
                        group by i.nombre order by 2 desc, 1 limit 10) x)
  )
$$;
revoke all on function public.estadisticas(date, date) from public, anon;
grant execute on function public.estadisticas(date, date) to authenticated;
