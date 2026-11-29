-- =====================================================================
-- Carta digital · ACTUALIZACIÓN 4 (después de 5-actualizar.sql) — idempotente
-- Agrega la dirección del local: se muestra bajo el nombre y, para retiro, en el pedido.
-- Pegar COMPLETO en Supabase → SQL Editor → Run. No toca datos.
-- =====================================================================

alter table public.locales
  add column if not exists direccion text check (direccion is null or char_length(direccion) between 3 and 150);

grant update (direccion) on public.locales to authenticated;
