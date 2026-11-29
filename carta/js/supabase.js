import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

// La seguridad la dan las políticas RLS de la base, por eso la clave pública puede ir en el navegador.
export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
