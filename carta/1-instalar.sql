-- =====================================================================
-- Carta digital · INSTALACIÓN para UN cliente (un proyecto Supabase por cliente)
-- Pegar COMPLETO en Supabase → SQL Editor → Run.  Después correr 2-crear-local.sql
-- Solo en un proyecto NUEVO (vacío): crea las tablas desde cero.
-- =====================================================================

-- ---------- TABLAS ----------
create table public.locales (
  id bigint generated always as identity primary key,
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,60}$'),
  nombre text not null,
  whatsapp text,
  alias_transferencia text check (alias_transferencia is null or char_length(alias_transferencia) between 3 and 60),
  titular_transferencia text check (titular_transferencia is null or char_length(titular_transferencia) between 2 and 80),
  direccion text check (direccion is null or char_length(direccion) between 3 and 150),
  abierto boolean not null default true,
  horarios jsonb check (horarios is null or jsonb_typeof(horarios) = 'object'),
  acepta_delivery boolean not null default true,
  acepta_retiro boolean not null default true,
  costo_envio numeric(10,2) not null default 0 check (costo_envio >= 0),
  orden_categorias text[] not null default '{}' check (cardinality(orden_categorias) <= 50),
  created_at timestamptz not null default now(),
  check (acepta_delivery or acepta_retiro)
);

create table public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  local_id bigint not null references public.locales(id) on delete cascade
);
create index admins_local_idx on public.admins(local_id);

create table public.comidas (
  id bigint generated always as identity primary key,
  local_id bigint not null references public.locales(id) on delete cascade,
  nombre text not null check (char_length(nombre) between 1 and 80),
  categoria text not null default 'General' check (char_length(categoria) between 1 and 40),
  ingredientes text[] not null default '{}',
  precio numeric(10,2) not null check (precio >= 0),
  promo boolean not null default false,
  precio_promo numeric(10,2) check (precio_promo is null or precio_promo >= 0),
  imagen_url text,
  disponible boolean not null default true,
  created_at timestamptz not null default now(),
  check (not promo or (precio_promo is not null and precio_promo < precio))
);
create index comidas_local_idx on public.comidas(local_id);

create table public.pedidos (
  id bigint generated always as identity primary key,
  local_id bigint not null references public.locales(id) on delete cascade,
  cliente_nombre text not null,
  cliente_apellido text not null,
  cliente_telefono text not null,
  cliente_domicilio text not null,
  descripcion text check (descripcion is null or char_length(descripcion) <= 300),
  metodo_pago text not null default 'efectivo' check (metodo_pago in ('efectivo', 'transferencia')),
  tipo_entrega text not null default 'delivery' check (tipo_entrega in ('delivery', 'retiro')),
  costo_envio numeric(10,2) not null default 0 check (costo_envio >= 0),
  pagado boolean not null default false,
  pagado_at timestamptz,
  total numeric(10,2) not null check (total >= 0),
  estado text not null default 'pendiente' check (estado in ('pendiente','salio','cancelado')),
  created_at timestamptz not null default now()
);
create index pedidos_local_created_idx on public.pedidos(local_id, created_at desc);
create index pedidos_local_estado_idx on public.pedidos(local_id, estado);

create table public.pedido_items (
  id bigint generated always as identity primary key,
  pedido_id bigint not null references public.pedidos(id) on delete cascade,
  comida_id bigint references public.comidas(id) on delete set null,
  nombre text not null,
  cantidad int not null check (cantidad > 0),
  precio_unit numeric(10,2) not null check (precio_unit >= 0),
  nota text check (nota is null or char_length(nota) <= 120)
);
create index pedido_items_pedido_idx on public.pedido_items(pedido_id);
create index pedido_items_comida_idx on public.pedido_items(comida_id);

alter table public.locales enable row level security;
alter table public.admins enable row level security;
alter table public.comidas enable row level security;
alter table public.pedidos enable row level security;
alter table public.pedido_items enable row level security;

-- Avisos en vivo de pedidos nuevos (Realtime respeta las políticas RLS)
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pedidos') then
    alter publication supabase_realtime add table public.pedidos;
  end if;
end $$;

-- ---------- FUNCIONES ----------
-- Local del admin logueado (null si no es admin)
create or replace function public.mi_local()
returns bigint
language sql stable security definer
set search_path = ''
as $$
  select local_id from public.admins where user_id = (select auth.uid())
$$;
revoke all on function public.mi_local() from public;
grant execute on function public.mi_local() to anon, authenticated;

-- Fecha de pago automática
create or replace function public.pedidos_pagado_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.pagado and not old.pagado then new.pagado_at := now();
  elsif not new.pagado then new.pagado_at := null;
  end if;
  return new;
end;
$$;
revoke all on function public.pedidos_pagado_at() from public, anon, authenticated;
create trigger pedidos_pagado_at before update of pagado on public.pedidos
  for each row execute function public.pedidos_pagado_at();

-- Estado del local: abierto/cerrado manual + horarios (hora de Argentina). Si algo falla, queda abierto.
create or replace function public.local_abierto(p_local bigint)
returns boolean
language plpgsql stable security definer
set search_path = ''
as $$
declare
  l record;
  v_t time := (now() at time zone 'America/Argentina/Buenos_Aires')::time;
  v_dow int := extract(dow from (now() at time zone 'America/Argentina/Buenos_Aires'))::int;
  v_prev int;
  r jsonb;
  d time;
  h time;
begin
  v_prev := (v_dow + 6) % 7;
  select abierto, horarios into l from public.locales where id = p_local;
  if not found or not l.abierto then return false; end if;
  if l.horarios is null then return true; end if;

  for r in select jsonb_array_elements(coalesce(l.horarios -> v_dow::text, '[]'::jsonb)) loop
    d := (r->>'d')::time; h := (r->>'h')::time;
    if d < h then
      if v_t >= d and v_t < h then return true; end if;
    elsif v_t >= d then
      return true;
    end if;
  end loop;
  for r in select jsonb_array_elements(coalesce(l.horarios -> v_prev::text, '[]'::jsonb)) loop
    d := (r->>'d')::time; h := (r->>'h')::time;
    if d >= h and v_t < h then return true; end if;
  end loop;
  return false;
exception when others then
  return true;
end;
$$;
revoke all on function public.local_abierto(bigint) from public, anon, authenticated;

create or replace function public.estado_local(p_slug text)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object('abierto', public.local_abierto(l.id), 'manual', l.abierto)
  from public.locales l where l.slug = lower(btrim(coalesce(p_slug, '')))
$$;
revoke all on function public.estado_local(text) from public;
grant execute on function public.estado_local(text) to anon, authenticated;

-- Crear pedido: valida y recalcula precios/envío/total en el servidor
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
  v_subtotal numeric(10,2);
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

  select count(*), coalesce(sum(l.precio_unit * l.cantidad), 0), coalesce(max(l.cantidad), 0)
    into v_found, v_subtotal, v_max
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

  v_total := v_subtotal + v_envio;

  insert into public.pedidos (local_id, cliente_nombre, cliente_apellido, cliente_telefono, cliente_domicilio, descripcion, metodo_pago, tipo_entrega, costo_envio, total)
  values (v_local, p_nombre, p_apellido, p_telefono, p_domicilio, p_descripcion, p_metodo, p_tipo, v_envio, v_total)
  returning id into v_id;

  insert into public.pedido_items (pedido_id, comida_id, nombre, cantidad, precio_unit, nota)
  select v_id, l.id, l.nombre, l.cantidad, l.precio_unit, l.nota
  from (
    select c.id, c.nombre, r.cantidad, r.nota,
           case when c.promo and c.precio_promo is not null then c.precio_promo else c.precio end as precio_unit
    from (
      select (e->>'comidaId')::bigint as comida_id, sum((e->>'cantidad')::int) as cantidad,
             max(nullif(left(btrim(regexp_replace(coalesce(e->>'nota', ''), '\s+', ' ', 'g')), 120), '')) as nota
      from jsonb_array_elements(p_items) e group by 1
    ) r
    join public.comidas c on c.id = r.comida_id and c.local_id = v_local and c.disponible
  ) l;

  return jsonb_build_object('pedidoId', v_id, 'total', v_total, 'envio', v_envio);
end;
$$;
revoke all on function public.crear_pedido(text, text, text, text, text, jsonb, text, text, text) from public;
grant execute on function public.crear_pedido(text, text, text, text, text, jsonb, text, text, text) to anon, authenticated;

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
revoke execute on function public.dashboard() from anon;

-- ---------- PERMISOS Y POLÍTICAS (RLS) ----------
revoke all on table public.locales, public.admins, public.comidas, public.pedidos, public.pedido_items from anon, authenticated;
grant select on public.locales, public.comidas to anon, authenticated;
grant update (nombre, whatsapp, direccion, alias_transferencia, titular_transferencia, abierto, horarios, acepta_delivery, acepta_retiro, costo_envio, orden_categorias) on public.locales to authenticated;
grant insert, update, delete on public.comidas to authenticated;
grant select on public.admins to authenticated;
grant select on public.pedidos, public.pedido_items to authenticated;
grant update (estado, pagado) on public.pedidos to authenticated;

create policy locales_lectura on public.locales for select to anon, authenticated using (true);
create policy locales_actualizar on public.locales for update to authenticated
  using (id = (select public.mi_local())) with check (id = (select public.mi_local()));
create policy admins_propio on public.admins for select to authenticated using (user_id = (select auth.uid()));

create policy comidas_lectura on public.comidas for select to anon, authenticated using (true);
create policy comidas_insert on public.comidas for insert to authenticated
  with check (local_id = (select public.mi_local()));
create policy comidas_update on public.comidas for update to authenticated
  using (local_id = (select public.mi_local())) with check (local_id = (select public.mi_local()));
create policy comidas_delete on public.comidas for delete to authenticated
  using (local_id = (select public.mi_local()));

create policy pedidos_lectura on public.pedidos for select to authenticated
  using (local_id = (select public.mi_local()));
create policy pedidos_actualizar on public.pedidos for update to authenticated
  using (local_id = (select public.mi_local())) with check (local_id = (select public.mi_local()));

create policy items_lectura on public.pedido_items for select to authenticated
  using (pedido_id in (select id from public.pedidos where local_id = (select public.mi_local())));

-- ==== STORAGE ====
-- Fotos de las comidas: cada local sube a su carpeta (id del local)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('platos', 'platos', true, 2097152, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

create policy platos_subir on storage.objects for insert to authenticated
  with check (bucket_id = 'platos' and (storage.foldername(name))[1] = (select public.mi_local())::text);
create policy platos_ver_propios on storage.objects for select to authenticated
  using (bucket_id = 'platos' and (storage.foldername(name))[1] = (select public.mi_local())::text);
create policy platos_actualizar on storage.objects for update to authenticated
  using (bucket_id = 'platos' and (storage.foldername(name))[1] = (select public.mi_local())::text)
  with check (bucket_id = 'platos' and (storage.foldername(name))[1] = (select public.mi_local())::text);
create policy platos_borrar on storage.objects for delete to authenticated
  using (bucket_id = 'platos' and (storage.foldername(name))[1] = (select public.mi_local())::text);
