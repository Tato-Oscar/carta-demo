import { supabase } from './supabase.js';
import { ADMIN_PAGE } from './config.js';

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// Límite de intentos (por navegador): MAX_INTENTOS fallos seguidos → bloqueo de BLOQUEO_MIN minutos.
const MAX_INTENTOS = 3;
const BLOQUEO_MIN = 15;
const KEY = 'carta:login-intentos';

const form = document.querySelector('#login-form');
const errBox = document.querySelector('#login-error');
const btn = document.querySelector('#login-btn');
const emailEl = document.querySelector('#email');
const passEl = document.querySelector('#password');

// Una sesión guardada puede estar vencida del lado del servidor (ej: cerrada desde otro dispositivo).
// Se valida antes de pasar al panel, para no rebotar entre el panel y el login.
const limpiarSesionLocal = () => {
  try {
    Object.keys(localStorage).filter((k) => k.startsWith('sb-') && k.includes('-auth-token')).forEach((k) => localStorage.removeItem(k));
  } catch { /* sin storage */ }
};
const { data: { session } } = await supabase.auth.getSession();
if (session) {
  const { error: sesionError } = await supabase.auth.getUser();
  if (!sesionError || sesionError.name === 'AuthRetryableFetchError') {
    location.replace(ADMIN_PAGE);
  } else {
    await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    limpiarSesionLocal();
  }
}

const showError = (msg) => { errBox.textContent = msg; errBox.hidden = false; };

const leer = () => {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) || '{}');
    return { n: Number(o.n) || 0, hasta: Number(o.hasta) || 0 };
  } catch { return { n: 0, hasta: 0 }; }
};
const guardar = (o) => { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch { /* sin storage */ } };
const restante = () => Math.max(0, leer().hasta - Date.now());

let timer = null;
function mostrarBloqueo() {
  clearInterval(timer);
  const pintar = () => {
    const ms = restante();
    const bloqueado = ms > 0;
    btn.disabled = bloqueado;
    emailEl.disabled = bloqueado;
    passEl.disabled = bloqueado;
    if (bloqueado) {
      const s = Math.ceil(ms / 1000);
      showError(`Demasiados intentos fallidos. Probá de nuevo en ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}.`);
    } else {
      clearInterval(timer);
      errBox.hidden = true;
    }
  };
  pintar();
  if (restante() > 0) timer = setInterval(pintar, 1000);
}
mostrarBloqueo();

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (restante() > 0) return mostrarBloqueo();
  errBox.hidden = true;
  const email = emailEl.value.trim().toLowerCase();
  const password = passEl.value;
  if (!email || !password) return showError('Ingresá tu email y contraseña.');

  btn.disabled = true;
  btn.textContent = 'Entrando…';
  try {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      if (error.status !== 400) return showError('No pudimos iniciar sesión. Probá de nuevo.');
      // Solo cuentan las credenciales incorrectas (no los cortes de red ni los límites del servidor).
      const n = leer().n + 1;
      if (n >= MAX_INTENTOS) {
        guardar({ n: 0, hasta: Date.now() + BLOQUEO_MIN * 60 * 1000 });
        passEl.value = '';
        return mostrarBloqueo();
      }
      guardar({ n, hasta: 0 });
      const quedan = MAX_INTENTOS - n;
      return showError(`Email o contraseña incorrectos. Te ${quedan === 1 ? 'queda 1 intento' : `quedan ${quedan} intentos`}.`);
    }
    guardar({ n: 0, hasta: 0 });
    location.replace(ADMIN_PAGE);
  } catch {
    showError('Sin conexión. Revisá tu internet y probá de nuevo.');
  } finally {
    btn.disabled = restante() > 0;
    btn.textContent = 'Entrar';
  }
});
