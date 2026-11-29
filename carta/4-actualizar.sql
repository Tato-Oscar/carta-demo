-- =====================================================================
-- Carta digital · ACTUALIZACIÓN 2 (después de 3-actualizar.sql) — idempotente
-- Agrega: abierto/cerrado + horarios, retiro vs delivery con costo de envío,
-- aclaraciones por producto y orden de categorías.
-- Pegar COMPLETO en Supabase → SQL Editor → Run. No borra datos.
-- =====================================================================

alter table public.locales
  add column if not exists abierto boolean not null default true,
  add column if not exists horarios jsonb check (horarios is null or jsonb_typeof(horarios) = 'object'),
  add column if not exists acepta_delivery boolean not null default true,
  add column if not exists acepta_retiro boolean not null default true,
  add column if not exists costo_envio numeric(10,2) not null default 0 check (costo_envio >= 0),
  add column if not exists orden_categorias text[] not null default '{}' check (cardinality(orden_categorias) <= 50);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'locales_entrega_chk') then
    alter table public.locales add constraint locales_entrega_chk check (acepta_delivery or acepta_retiro);
  end if;
end $$;

alter table public.pedidos
  add column if not exists tipo_entrega text not null default 'delivery' check (tipo_entrega in ('delivery', 'retiro')),
  add column if not exists costo_envio numeric(10,2) not null default 0 check (costo_envio >= 0);

alter table public.pedido_items
  add column if not exists nota text check (nota is null or char_length(nota) <= 120);

grant update (abierto, horarios, acepta_delivery, acepta_retiro, costo_envio, orden_categorias) on public.locales to authenticated;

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

-- La firma de crear_pedido cambió (nuevo parámetro p_tipo): se elimina la versión anterior.
drop function if exists public.crear_pedido(text, text, text, text, text, jsonb, text, text);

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

  if char_length(p_nombre) not between 1 and 60 then raise exception 'Nombre inválido'; end if;
  if char_length(p_apellido) not between 1 and 60 then raise exception 'Apellido inválido'; end if;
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
