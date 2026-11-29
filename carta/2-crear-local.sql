-- =====================================================================
-- Carta digital · crear el local del cliente y vincular a su admin
-- ANTES: Authentication → Users → Add user (email + contraseña del dueño, tildar "Auto Confirm User").
-- Cambiá los valores marcados con CAMBIAR y corré. Si el email no existe, no crea nada.
-- =====================================================================
do $$
declare
  v_user uuid;
  v_local bigint;
begin
  select id into v_user from auth.users where email = 'CAMBIAR@email.com';
  if v_user is null then
    raise exception 'No existe un usuario con ese email. Crealo primero en Authentication → Users.';
  end if;

  insert into public.locales (slug, nombre, whatsapp)
  values ('CAMBIAR-slug', 'CAMBIAR Nombre del local', 'CAMBIAR 5493442123456')
  returning id into v_local;

  insert into public.admins (user_id, local_id) values (v_user, v_local);
end $$;

-- El alias y el titular para transferencias se cargan después desde el panel (pestaña Ajustes).
