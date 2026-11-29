import { supabase } from './supabase.js';
import { waNumber } from './util.js';

const slug = (new URLSearchParams(location.search).get('local') || '').trim().toLowerCase();
const CART_KEY = `carta:${slug || 'default'}`;
const MAX_QTY = 50;
const TEL = /^[0-9+\-\s()]{8,20}$/;
const fmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', minimumFractionDigits: 0, maximumFractionDigits: 2 });

const $ = (s) => document.querySelector(s);
const round = (n) => Math.round(n * 100) / 100;
const unit = (c) => (c.promo && c.precioPromo != null ? c.precioPromo : c.precio);
// Categorías en el orden que eligió el local; las que no están en la lista van al final, por orden alfabético.
const ordenCats = (cats) => {
  const o = state.local?.orden_categorias || [];
  const pos = (cat) => { const i = o.indexOf(cat); return i === -1 ? o.length : i; };
  return [...cats].sort((a, b) => pos(a) - pos(b) || a.localeCompare(b, 'es'));
};
const limpiarNota = (t) => (t || '').trim().replace(/\s+/g, ' ').slice(0, 120) || null;

// Crea nodos con textContent (nunca innerHTML) para evitar XSS con datos del local.
function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
  return node;
}

const state = {
  comidas: [],
  byId: new Map(),
  cart: new Map(),
  filtro: 'todo', // 'todo' | 'promos' | 'cat:<categoría>'
  view: 'cart', // 'cart' | 'confirm' | 'ok'
  form: { nombre: '', telefono: '', domicilio: '', descripcion: '', metodo: 'efectivo', tipo: 'delivery' },
  notes: new Map(), // aclaraciones por producto: id → texto
  abierto: true,
  local: null,
  errors: {},
  notice: '',
  done: null,
};

/* ---------- Carrito (persistido por local) ---------- */
function loadCart() {
  try {
    const raw = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
    return new Map(raw.filter(([id, q]) => Number.isInteger(id) && Number.isInteger(q) && q > 0 && q <= MAX_QTY));
  } catch { return new Map(); }
}
const NOTES_KEY = `${CART_KEY}:notas`;
function loadNotes() {
  try {
    const o = JSON.parse(localStorage.getItem(NOTES_KEY) || '{}');
    return new Map(Object.entries(o).filter(([, t]) => typeof t === 'string' && t).map(([id, t]) => [Number(id), t.slice(0, 120)]));
  } catch { return new Map(); }
}
function saveCart() {
  for (const id of [...state.notes.keys()]) if (!state.cart.has(id)) state.notes.delete(id);
  try {
    localStorage.setItem(CART_KEY, JSON.stringify([...state.cart]));
    localStorage.setItem(NOTES_KEY, JSON.stringify(Object.fromEntries(state.notes)));
  } catch { /* storage no disponible */ }
}
const cartTotal = () => round([...state.cart].reduce((s, [id, q]) => s + unit(state.byId.get(id)) * q, 0));
const cartCount = () => [...state.cart.values()].reduce((s, q) => s + q, 0);
const envioCosto = () => (state.form.tipo === 'delivery' ? Number(state.local?.costo_envio || 0) : 0);
const totalFinal = () => round(cartTotal() + envioCosto());
const envioPosible = () => state.local?.acepta_delivery !== false && Number(state.local?.costo_envio || 0) > 0;

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

function add(id) {
  if (!state.abierto) return toast('El local está cerrado por ahora');
  if (!state.byId.get(id)?.disponible) return toast('Este plato no está disponible por ahora');
  const n = (state.cart.get(id) || 0) + 1;
  if (n > MAX_QTY) return toast(`Máximo ${MAX_QTY} por producto`);
  state.cart.set(id, n);
  saveCart();
  renderBar();
  return true;
}

function setQty(id, n, act) {
  if (n <= 0) state.cart.delete(id);
  else state.cart.set(id, Math.min(n, MAX_QTY));
  saveCart();
  renderBar();
  if (!state.cart.size) return dlg.close();
  renderSheet();
  const btn = root.querySelector(`[data-act="${act}"][data-id="${id}"]`);
  (btn || $('#sheet-title'))?.focus();
}

/* ---------- Carta ---------- */
async function fetchCarta() {
  // Sin ?local= usa el único local del proyecto (un Supabase por cliente); con ?local= elige por slug.
  let q = supabase.from('locales').select('id, slug, nombre, whatsapp, alias_transferencia, titular_transferencia, direccion, abierto, horarios, acepta_delivery, acepta_retiro, costo_envio, orden_categorias');
  q = slug ? q.eq('slug', slug) : q.order('id').limit(1);
  const { data: local, error: e1 } = await q.maybeSingle();
  if (e1) throw new Error('fetch');
  if (!local) throw new Error('404');
  const { data: rows, error: e2 } = await supabase
    .from('comidas')
    .select('id, nombre, categoria, ingredientes, precio, promo, precio_promo, imagen_url, disponible')
    .eq('local_id', local.id)
    .order('categoria').order('nombre');
  if (e2) throw new Error('fetch');
  // Estado actual (interruptor + horarios). Si la función falla, se asume abierto y el servidor valida igual.
  const { data: est } = await supabase.rpc('estado_local', { p_slug: local.slug });
  return {
    local,
    abierto: est?.abierto !== false,
    comidas: rows.map((r) => ({
      id: r.id, nombre: r.nombre, categoria: r.categoria, ingredientes: r.ingredientes,
      precio: Number(r.precio), promo: r.promo,
      precioPromo: r.precio_promo == null ? null : Number(r.precio_promo),
      imagenUrl: r.imagen_url, disponible: r.disponible,
    })),
  };
}

// Dirección del local: bajo el nombre (siempre) y en el pedido cuando elige retirar.
const linkMapa = (dir) => h('a', { href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(dir)}`, target: '_blank', rel: 'noopener', text: 'Ver mapa' });
function renderDireccion(l) {
  let p = $('#local-dir');
  if (!p) { p = h('p', { id: 'local-dir', class: 'local-dir' }); $('#local-nombre').after(p); }
  p.replaceChildren();
  p.hidden = !l.direccion;
  if (l.direccion) p.append('📍 ', l.direccion, ' · ', linkMapa(l.direccion));
}
const retiroEn = (texto) => {
  const dir = state.local?.direccion;
  return dir ? h('p', { class: 'retiro-dir' }, h('strong', { text: texto }), dir, ' · ', linkMapa(dir)) : null;
};

function applyData(data) {
  state.local = data.local;
  state.abierto = data.abierto !== false;
  asegurarTipo();
  state.comidas = data.comidas;
  state.byId = new Map(data.comidas.map((c) => [c.id, c]));
  for (const id of [...state.cart.keys()]) if (!state.byId.get(id)?.disponible) state.cart.delete(id);
  saveCart();
  $('#local-nombre').textContent = data.local.nombre;
  renderDireccion(data.local);
  document.title = `${data.local.nombre} · Carta`;
  renderEstado();
  renderMenu();
  renderBar();
}

/* ---------- Estado del local (abierto/cerrado + horarios) ---------- */
const DIAS_LARGO = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const ORDEN_SEMANA = [1, 2, 3, 4, 5, 6, 0];
const aMin = (hhmm) => { const [hh, mm] = hhmm.split(':').map(Number); return hh * 60 + mm; };

// Día de la semana (0 = domingo) y minutos desde la medianoche, en hora de Argentina.
function ahoraAR() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Argentina/Buenos_Aires', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), min: Number(p.hour) * 60 + Number(p.minute) };
}
const turnosDe = (d) => [...(state.local?.horarios?.[d] || [])].sort((a, b) => aMin(a.d) - aMin(b.d));
const horarioDia = (d) => { const ts = turnosDe(d); return ts.length ? ts.map((t) => `${t.d} a ${t.h}`).join(' y ') : 'Cerrado'; };

// Próximo turno que arranca (hoy, mañana, ...). Se usa cuando el local está cerrado.
function proximaApertura() {
  const { dow, min } = ahoraAR();
  for (let off = 0; off <= 7; off++) {
    const d = (dow + off) % 7;
    const t = turnosDe(d).find((x) => off > 0 || aMin(x.d) > min);
    if (t) return { off, d, hora: t.d };
  }
  return null;
}
// Hora a la que cierra el turno actual (incluye turnos que pasan la medianoche).
function cierraA() {
  const { dow, min } = ahoraAR();
  for (const t of turnosDe(dow)) {
    const a = aMin(t.d); const b = aMin(t.h);
    if (a < b ? min >= a && min < b : min >= a) return t.h;
  }
  for (const t of turnosDe((dow + 6) % 7)) {
    if (aMin(t.d) >= aMin(t.h) && min < aMin(t.h)) return t.h;
  }
  return null;
}

function tablaHorarios() {
  const hoy = ahoraAR().dow;
  return h('table', { class: 'horarios' }, h('tbody', {}, ORDEN_SEMANA.map((d) => h('tr', { class: d === hoy ? 'hoy' : '' },
    h('th', { scope: 'row', text: DIAS_LARGO[d] + (d === hoy ? ' (hoy)' : '') }),
    h('td', { class: turnosDe(d).length ? '' : 'cerrado', text: horarioDia(d) })))));
}

function renderEstado() {
  let box = $('#estado-local');
  if (!box) { box = h('section', { id: 'estado-local', 'aria-live': 'polite' }); $('.top').after(box); }
  const l = state.local;
  const conHorarios = !!l?.horarios && Object.keys(l.horarios).length > 0;
  box.replaceChildren();
  box.className = `estado ${state.abierto ? 'abierto' : 'cerrado'}`;
  if (state.abierto && !conHorarios) { box.hidden = true; return; }
  box.hidden = false;
  if (state.abierto) {
    const hasta = cierraA();
    box.append(h('p', { class: 'estado-t', text: hasta ? `Abierto ahora · hasta las ${hasta}` : 'Abierto ahora' }));
  } else {
    box.append(h('p', { class: 'estado-t', text: 'Estamos cerrados por el momento' }));
    // Si el local lo cerró a mano, no se anuncia una hora de apertura que no se va a cumplir.
    const prox = l?.abierto !== false && conHorarios ? proximaApertura() : null;
    if (prox) {
      const cuando = prox.off === 0 ? 'hoy' : prox.off === 1 ? 'mañana' : `el ${DIAS_LARGO[prox.d].toLowerCase()}`;
      box.append(h('p', { class: 'estado-s', text: `Abrimos ${cuando} a las ${prox.hora}` }));
    }
  }
  if (conHorarios) box.append(h('details', {}, h('summary', { text: 'Ver todos los horarios' }), tablaHorarios()));
}

async function refrescarEstado() {
  if (!state.local) return;
  const { data } = await supabase.rpc('estado_local', { p_slug: state.local.slug });
  if (!data || typeof data.abierto !== 'boolean') return;
  const manual = typeof data.manual === 'boolean' ? data.manual : state.local.abierto;
  if (data.abierto === state.abierto && manual === state.local.abierto) return;
  state.abierto = data.abierto;
  state.local.abierto = manual;
  renderEstado();
  renderMenu();
  renderBar();
}

function showFatal(msg, retry) {
  $('#local-nombre').textContent = 'Carta';
  const nodes = [h('p', { class: 'empty', text: msg })];
  if (retry) nodes.push(h('p', { class: 'empty' }, h('button', { class: 'btn', type: 'button', onclick: retry, text: 'Reintentar' })));
  $('#menu').replaceChildren(...nodes);
  $('#menu').setAttribute('aria-busy', 'false');
}

async function init() {
  state.cart = loadCart();
  state.notes = loadNotes();
  try {
    const data = await fetchCarta();
    applyData(data);
  } catch (e) {
    $('#local-nombre').textContent = 'Carta';
    if (e.message === '404') showFatal('Este local no existe.');
    else showFatal('No pudimos cargar la carta. Probá de nuevo en un momento.', init);
  }
  $('#menu').setAttribute('aria-busy', 'false');
}

function card(c) {
  const off = !c.disponible;
  const cerrado = !state.abierto;
  return h('article', { class: 'card' + (c.promo && !off ? ' promo' : '') + (off ? ' agotado' : '') },
    h('div', { class: 'media' },
      c.imagenUrl
        ? h('img', { src: c.imagenUrl, alt: c.nombre, loading: 'lazy', width: '640', height: '480', referrerpolicy: 'no-referrer' })
        : h('span', { class: 'ph', 'aria-hidden': 'true', text: c.nombre.charAt(0) }),
      off ? h('span', { class: 'badge off', text: 'SIN STOCK' })
        : c.promo ? h('span', { class: 'badge', text: 'PROMO' }) : null),
    h('div', { class: 'body' },
      h('h3', { text: c.nombre }),
      c.ingredientes.length ? h('p', { class: 'ing', text: c.ingredientes.join(', ') }) : null,
      h('p', { class: 'price' },
        h('strong', { text: fmt.format(unit(c)) }),
        c.promo && !off ? h('s', { text: fmt.format(c.precio) }) : null),
      h('div', { class: 'actions' },
        off || cerrado
          ? h('button', { class: 'btn ghost wide', type: 'button', disabled: true, text: off ? 'Sin stock por ahora' : 'Cerrado por ahora' })
          : [
            h('button', { class: 'btn ghost', type: 'button', text: 'Agregar', 'aria-label': `Agregar ${c.nombre} al carrito`,
              onclick: () => { if (add(c.id)) toast(`Agregado: ${c.nombre}`); } }),
            h('button', { class: 'btn', type: 'button', text: 'Reservar', 'aria-label': `Reservar ${c.nombre}`,
              onclick: () => { if (add(c.id)) openSheet('confirm'); } }),
          ])));
}

function setFiltro(f) {
  state.filtro = f;
  renderMenu();
  $('#menu').scrollIntoView({ block: 'start' });
}

function renderMenu() {
  const menu = $('#menu');
  const cats = $('#cats');
  menu.replaceChildren();
  cats.replaceChildren();
  if (!state.comidas.length) {
    cats.hidden = true;
    menu.append(h('p', { class: 'empty', text: 'Todavía no hay platos cargados.' }));
    return;
  }

  const hayPromos = state.comidas.some((c) => c.promo && c.disponible);
  const categorias = ordenCats([...new Set(state.comidas.map((c) => c.categoria))]);
  if (state.filtro === 'promos' && !hayPromos) state.filtro = 'todo';
  if (state.filtro.startsWith('cat:') && !categorias.includes(state.filtro.slice(4))) state.filtro = 'todo';

  const chip = (key, label, extra = '') => h('button', {
    class: 'fchip' + extra + (state.filtro === key ? ' on' : ''), type: 'button',
    'aria-pressed': String(state.filtro === key), text: label, onclick: () => setFiltro(key),
  });
  cats.hidden = false;
  cats.append(
    chip('todo', 'Todo'),
    ...(hayPromos ? [chip('promos', 'Promos', ' promo-chip')] : []),
    ...categorias.map((cat) => chip(`cat:${cat}`, cat)));

  let items = state.comidas;
  if (state.filtro === 'promos') items = items.filter((c) => c.promo && c.disponible);
  else if (state.filtro.startsWith('cat:')) items = items.filter((c) => c.categoria === state.filtro.slice(4));

  const groups = new Map();
  for (const c of items) {
    if (!groups.has(c.categoria)) groups.set(c.categoria, []);
    groups.get(c.categoria).push(c);
  }
  let i = 0;
  for (const cat of ordenCats([...groups.keys()])) {
    const list = groups.get(cat);
    const id = `cat-${i++}`;
    const ordenados = [...list].sort((x, y) => Number(y.disponible) - Number(x.disponible)); // sin stock al final
    menu.append(h('section', { class: 'cat', 'aria-labelledby': `${id}-t` },
      h('h2', { id: `${id}-t`, text: cat }),
      h('div', { class: 'grid' }, ordenados.map(card))));
  }
}

function renderBar() {
  const bar = $('#cart-bar');
  const n = cartCount();
  bar.hidden = n === 0;
  $('#cart-count').textContent = String(n);
  $('#cart-total').textContent = n ? fmt.format(cartTotal()) : '';
}

/* ---------- Sheet: carrito → confirmar reserva → éxito ---------- */
const dlg = $('#sheet');
const root = $('#sheet-root');

function openSheet(view) {
  state.view = view;
  state.notice = '';
  state.errors = {};
  renderSheet();
  if (!dlg.open) dlg.showModal();
  $('#sheet-title')?.focus();
}

const head = (title) => h('div', { class: 'sheet-head' },
  h('h2', { id: 'sheet-title', tabindex: '-1', text: title }),
  h('button', { class: 'x', type: 'button', 'aria-label': 'Cerrar', text: '×', onclick: () => dlg.close() }));

const notice = () => (state.notice ? h('p', { class: 'notice', role: 'alert', text: state.notice }) : null);

function viewCart() {
  const lines = [...state.cart].map(([id, q]) => {
    const c = state.byId.get(id);
    const u = unit(c);
    return h('li', { class: 'line' },
      h('div', { class: 'line-info' },
        h('strong', { text: c.nombre }),
        h('span', { class: 'muted', text: `${fmt.format(u)} c/u` })),
      h('span', { class: 'subtotal', text: fmt.format(round(u * q)) }),
      h('div', { class: 'qty' },
        h('button', { class: 'step', type: 'button', 'data-act': 'minus', 'data-id': id, text: '−',
          'aria-label': `Quitar uno de ${c.nombre}`, onclick: () => setQty(id, q - 1, 'minus') }),
        h('output', { 'aria-label': `Cantidad de ${c.nombre}`, text: String(q) }),
        h('button', { class: 'step', type: 'button', 'data-act': 'plus', 'data-id': id, text: '+',
          'aria-label': `Agregar uno de ${c.nombre}`, onclick: () => setQty(id, q + 1, 'plus') })),
      h('input', {
        class: 'nota-in', type: 'text', maxlength: '120', value: state.notes.get(id) || '',
        placeholder: 'Aclaración (ej: sin cebolla)', 'aria-label': `Aclaración para ${c.nombre}`,
        oninput: (e) => { const t = e.target.value; if (t.trim()) state.notes.set(id, t); else state.notes.delete(id); saveCart(); },
      }));
  });
  return [
    head('Tu pedido'),
    h('div', { class: 'sheet-body' }, notice(), h('ul', { class: 'lines' }, lines)),
    h('div', { class: 'sheet-foot' },
      h('div', { class: 'total-row' }, h('span', { text: envioPosible() ? 'Subtotal' : 'Total' }), h('span', { text: fmt.format(cartTotal()) })),
      h('button', { class: 'btn', type: 'button', disabled: !state.abierto, text: state.abierto ? 'Confirmar reserva' : 'Cerrado por ahora', onclick: () => openSheet('confirm') })),
  ];
}

// Copia al portapapeles; si no hay contexto seguro (http), usa execCommand dentro del <dialog> (modal).
async function copiar(texto) {
  try { await navigator.clipboard.writeText(texto); return true; } catch { /* fallback */ }
  const t = h('textarea', { 'aria-hidden': 'true', readonly: true });
  t.value = texto;
  t.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
  dlg.append(t);
  t.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* sin permiso */ }
  t.remove();
  return ok;
}

function transferCard(total) {
  const l = state.local;
  const fila = (k, v) => (v ? h('div', { class: 'transfer-row' }, h('span', { text: k }), h('strong', { text: v })) : null);
  const btn = h('button', { class: 'btn ghost sm', type: 'button', text: 'Copiar alias', onclick: async () => {
    btn.textContent = (await copiar(l.alias_transferencia)) ? '¡Alias copiado!' : 'No se pudo copiar';
    setTimeout(() => { btn.textContent = 'Copiar alias'; }, 1800);
  } });
  return h('div', { class: 'transfer' },
    h('p', { class: 'label', text: 'Datos para transferir' }),
    fila('Alias', l.alias_transferencia),
    fila('A nombre de', l.titular_transferencia),
    fila('Monto', fmt.format(total)),
    btn,
    h('p', { class: 'muted', text: l.whatsapp
      ? `Cuando transfieras, mandá una foto del comprobante por WhatsApp al ${l.whatsapp}.`
      : 'Cuando transfieras, mandale el comprobante al local.' }));
}

function payFieldset() {
  const acepta = !!state.local?.alias_transferencia;
  if (!acepta) state.form.metodo = 'efectivo';
  const info = h('div', { id: 'pago-info' });
  const pintar = () => info.replaceChildren(state.form.metodo === 'transferencia'
    ? transferCard(totalFinal())
    : h('p', { class: 'muted', text: 'Pagás en efectivo cuando recibís tu pedido.' }));
  const opt = (value, label) => h('label', { class: 'pay-opt' },
    h('input', { type: 'radio', name: 'metodo', value, checked: state.form.metodo === value,
      onchange: () => { state.form.metodo = value; pintar(); } }),
    h('span', { text: label }));
  pintar();
  return h('fieldset', { class: 'pay' },
    h('legend', { text: 'Forma de pago' }),
    opt('efectivo', 'Efectivo'),
    acepta ? opt('transferencia', 'Transferencia') : null,
    info);
}

function asegurarTipo() {
  const l = state.local;
  if (!l) return;
  if (state.form.tipo === 'delivery' && l.acepta_delivery === false) state.form.tipo = 'retiro';
  else if (state.form.tipo === 'retiro' && l.acepta_retiro === false) state.form.tipo = 'delivery';
}

function tipoFieldset() {
  const l = state.local;
  const costo = Number(l.costo_envio || 0);
  const opts = [];
  if (l.acepta_delivery !== false) opts.push(['delivery', `Delivery (${costo > 0 ? `+${fmt.format(costo)}` : 'envío gratis'})`]);
  if (l.acepta_retiro !== false) opts.push(['retiro', 'Retiro en el local']);
  if (opts.length < 2) return opts[0]?.[0] === 'retiro' ? h('p', { class: 'muted', text: 'Este local solo ofrece retiro en el local.' }) : null;
  const opt = ([value, label]) => h('label', { class: 'pay-opt' },
    h('input', { type: 'radio', name: 'tipo', value, checked: state.form.tipo === value,
      onchange: () => {
        state.form.tipo = value;
        renderSheet();
        root.querySelector(`input[name="tipo"][value="${value}"]`)?.focus();
      } }),
    h('span', { text: label }));
  return h('fieldset', { class: 'pay' }, h('legend', { text: '¿Cómo lo recibís?' }), opts.map(opt));
}

function field(name, label, attrs, tag = 'input') {
  return h('div', { class: 'field' },
    h('label', { for: `f-${name}`, text: label }),
    h(tag, {
      id: `f-${name}`, name, required: true,
      ...(tag === 'textarea' ? { text: state.form[name] } : { value: state.form[name] }),
      'aria-invalid': state.errors[name] ? 'true' : null, 'aria-describedby': `e-${name}`,
      oninput: (e) => { state.form[name] = e.target.value; },
      ...attrs,
    }),
    h('small', { class: 'err', id: `e-${name}`, text: state.errors[name] || '' }));
}

function viewConfirm() {
  asegurarTipo();
  const envio = envioCosto();
  const entrega = state.form.tipo === 'delivery';
  const fr = (label, val) => h('tr', {}, h('th', { scope: 'row', colspan: '3', text: label }), h('td', { text: val }));
  const filas = [
    ...(entrega ? [fr('Subtotal', fmt.format(cartTotal())), fr('Envío', envio > 0 ? fmt.format(envio) : 'Gratis')] : []),
    fr('Total', fmt.format(totalFinal())),
  ];
  const rows = [...state.cart].map(([id, q]) => {
    const c = state.byId.get(id);
    const u = unit(c);
    return h('tr', {},
      h('th', { scope: 'row' }, c.nombre, state.notes.get(id) ? h('small', { class: 'nota-s', text: state.notes.get(id) }) : null),
      h('td', { text: String(q) }),
      h('td', { text: fmt.format(u) }),
      h('td', { text: fmt.format(round(u * q)) }));
  });
  const table = h('div', { class: 'scroll' },
    h('table', { class: 'sumario' },
      h('caption', { class: 'sr', text: 'Resumen del pedido' }),
      h('thead', {}, h('tr', {}, ['Producto', 'Cant.', 'Precio', 'Subtotal'].map((t) => h('th', { scope: 'col', text: t })))),
      h('tbody', {}, rows),
      h('tfoot', {}, filas)));

  const form = h('form', { class: 'sheet-form', novalidate: true, onsubmit: submit },
    h('div', { class: 'sheet-body' },
      notice(),
      table,
      tipoFieldset(),
      state.form.tipo === 'retiro' ? retiroEn('Retirás en: ') : null,
      h('h3', { text: 'Tus datos' }),
      field('nombre', 'Nombre y apellido', { autocomplete: 'name', maxlength: '100', placeholder: 'Juan Pérez' }),
      field('telefono', 'Teléfono', { type: 'tel', inputmode: 'tel', autocomplete: 'tel', maxlength: '20', placeholder: '3442 123456' }),
      entrega ? field('domicilio', 'Domicilio', { autocomplete: 'off', maxlength: '200', placeholder: 'Calle, número, piso/depto' }) : null,
      field('descripcion', entrega ? 'Detalles de tu casa (opcional)' : 'Comentarios (opcional)',
        { rows: '3', maxlength: '300', required: false,
          placeholder: entrega ? 'Ej: rejas negras, el timbre no funciona, golpear la puerta' : 'Ej: paso a buscarlo a las 21:30' }, 'textarea'),
      payFieldset()),
    h('div', { class: 'sheet-foot' },
      h('div', { class: 'total-row' }, h('span', { text: 'Total' }), h('span', { text: fmt.format(totalFinal()) })),
      h('div', { class: 'foot-actions' },
        h('button', { class: 'btn ghost', type: 'button', text: 'Volver', onclick: () => openSheet('cart') }),
        h('button', { class: 'btn', type: 'submit', id: 'btn-enviar', text: 'Confirmar reserva' }))));
  return [head('Confirmar reserva'), form];
}

function viewOk() {
  const d = state.done;
  const l = state.local;
  const transf = d.metodo === 'transferencia';
  const msg = [
    `Hola! Soy ${d.nombre}. Hice el pedido #${d.id}:`,
    d.lineas.map((x) => `${x.cantidad}× ${x.nombre}${x.nota ? ` (${x.nota})` : ''}`).join('\n'),
    d.envio > 0 ? `Envío: ${fmt.format(d.envio)}` : null,
    `Total: ${fmt.format(d.total)}`,
    d.tipo === 'retiro' ? 'Retira en el local' : `Domicilio: ${d.domicilio}`,
    d.descripcion ? `Detalles: ${d.descripcion}` : null,
    `Tel: ${d.telefono}`,
    transf ? 'Pago: transferencia (te mando el comprobante).' : 'Pago: efectivo.',
  ].filter(Boolean).join('\n');
  return [h('div', { class: 'ok' },
    h('p', { class: 'label', text: 'Reserva enviada' }),
    h('h2', { id: 'sheet-title', tabindex: '-1', text: '¡Recibimos tu pedido!' }),
    h('p', { text: `Pedido #${d.id} · Total ${fmt.format(d.total)}` }),
    d.tipo === 'retiro' ? retiroEn('Retirá tu pedido en: ') : null,
    transf ? transferCard(d.total) : h('p', { class: 'muted', text: d.tipo === 'retiro' ? 'Pagás en efectivo cuando retirás tu pedido.' : 'Pagás en efectivo cuando recibís tu pedido.' }),
    l.whatsapp
      ? h('a', { class: 'btn wa', href: `https://wa.me/${waNumber(l.whatsapp)}?text=${encodeURIComponent(msg)}`,
        target: '_blank', rel: 'noopener', text: transf ? 'Enviar pedido y comprobante por WhatsApp' : 'Enviar pedido por WhatsApp' })
      : null,
    h('p', { class: 'muted', text: d.tipo === 'retiro' ? 'Te avisamos por WhatsApp cuando esté listo para retirar.' : 'Te avisamos por WhatsApp cuando tu pedido salga.' }),
    h('button', { class: 'btn ghost', type: 'button', text: 'Cerrar', onclick: () => dlg.close() }))];
}

function renderSheet() {
  const views = { cart: viewCart, confirm: viewConfirm, ok: viewOk };
  root.replaceChildren(...views[state.view]());
}

function validate(f) {
  const e = {};
  const ok = (s, min, max) => s.length >= min && s.length <= max;
  if (!ok(f.nombre, 2, 100)) e.nombre = 'Ingresá tu nombre y apellido';
  if (!TEL.test(f.telefono) || f.telefono.replace(/\D/g, '').length < 8) e.telefono = 'Teléfono inválido (mínimo 8 números)';
  if (state.form.tipo === 'delivery' && !ok(f.domicilio, 5, 200)) e.domicilio = 'Ingresá tu domicilio completo';
  return e;
}

async function submit(ev) {
  ev.preventDefault();
  const data = Object.fromEntries(Object.entries(state.form).map(([k, v]) => [k, v.trim().replace(/\s+/g, ' ')]));
  state.errors = validate(data);
  state.notice = '';
  if (Object.keys(state.errors).length) {
    renderSheet();
    root.querySelector('[aria-invalid="true"]')?.focus();
    return;
  }

  const btn = $('#btn-enviar');
  btn.disabled = true;
  btn.textContent = 'Enviando…';
  try {
    // El total y los precios los recalcula la función SQL en el servidor.
    const { data: j, error } = await supabase.rpc('crear_pedido', {
      p_local: state.local.slug,
      p_nombre: data.nombre,
      p_apellido: '',
      p_telefono: data.telefono,
      p_domicilio: data.domicilio,
      p_descripcion: data.descripcion || null,
      p_metodo: state.form.metodo,
      p_tipo: state.form.tipo,
      p_items: [...state.cart].map(([comidaId, cantidad]) => ({ comidaId, cantidad, nota: limpiarNota(state.notes.get(comidaId)) })),
    });
    if (!error) {
      const lineas = [...state.cart].map(([id, q]) => ({ nombre: state.byId.get(id).nombre, cantidad: q, nota: limpiarNota(state.notes.get(id)) }));
      state.cart.clear();
      saveCart();
      renderBar();
      state.done = {
        id: j.pedidoId, total: j.total, metodo: state.form.metodo, nombre: data.nombre,
        telefono: data.telefono, domicilio: data.domicilio, descripcion: data.descripcion, lineas,
        tipo: state.form.tipo, envio: Number(j.envio || 0),
      };
      state.view = 'ok';
      renderSheet();
      $('#sheet-title').focus();
      return;
    }
    if (error.hint === 'cerrado' || error.hint === 'tipo_no_disponible') {
      try { applyData(await fetchCarta()); } catch { /* se mantiene la carta actual */ }
      state.notice = error.message;
      state.view = error.hint === 'cerrado' ? 'cart' : 'confirm';
    } else if (error.hint === 'no_disponible') {
      try { applyData(await fetchCarta()); } catch { /* se mantiene la carta actual */ }
      if (!state.cart.size) { dlg.close(); toast('Tus productos ya no están disponibles'); return; }
      state.notice = 'Algún producto ya no está disponible. Revisá tu pedido.';
      state.view = 'cart';
    } else {
      // P0001 = mensajes de validación propios de la función; el resto es genérico.
      state.notice = error.code === 'P0001' ? error.message : 'No pudimos enviar el pedido. Probá de nuevo.';
    }
  } catch {
    state.notice = 'Sin conexión. Revisá tu internet y probá de nuevo.';
  }
  renderSheet();
  $('#sheet-title')?.focus();
}

/* ---------- Eventos globales ---------- */
$('#cart-bar').addEventListener('click', () => openSheet('cart'));
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
dlg.addEventListener('close', () => {
  if (state.view === 'ok') { state.view = 'cart'; state.done = null; }
});
// Mantiene el cartel de "cerrado" al día (cambia solo según los horarios).
setInterval(() => { if (!document.hidden) refrescarEstado(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refrescarEstado(); });

init();
