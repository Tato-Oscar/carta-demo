import { supabase } from './supabase.js';
import { waNumber } from './util.js';
import { LOGIN_PAGE } from './config.js';
import { renderCartelQR, renderSoloQR } from './qr.js';

const fmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const $ = (s) => document.querySelector(s);
const round = (n) => Math.round(n * 100) / 100;
const LOCAL_COLS = 'id, nombre, slug, whatsapp, alias_transferencia, titular_transferencia, direccion, abierto, horarios, acepta_delivery, acepta_retiro, costo_envio, orden_categorias';
// Acepta formato argentino: "8.500", "8.500,50", "8500", "8,5".
const parseMonto = (v) => {
  let s = String(v).trim().replace(/\s/g, '');
  s = /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? round(n) : NaN;
};
// getRandomValues anda también fuera de HTTPS/localhost (randomUUID no).
const uid = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

// Nodos con textContent (nunca innerHTML): los datos de pedidos los escribe el público.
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

const S = { localId: null, local: null, tab: 'dashboard', filtro: 'pendiente', rid: 0 };
const panel = $('#panel');
const dlg = $('#dlg');
const root = $('#dlg-root');
const printArea = $('#print-area');

const urlCarta = () => new URL(`./?local=${encodeURIComponent(S.local.slug)}`, location.href).href;

async function copiarTexto(texto) {
  try { await navigator.clipboard.writeText(texto); return true; } catch { /* fallback */ }
  const t = h('textarea', { 'aria-hidden': 'true', readonly: true });
  t.value = texto;
  t.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
  (dlg.open ? dlg : document.body).append(t);
  t.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* sin permiso */ }
  t.remove();
  return ok;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

const fail = (msg, retry) => h('div', { class: 'empty' },
  h('p', { text: msg }),
  retry ? h('button', { class: 'btn', type: 'button', text: 'Reintentar', onclick: retry }) : null);

/* ---------- Arranque + sesión ---------- */
async function boot() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return location.replace(LOGIN_PAGE);

  supabase.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT') location.replace(LOGIN_PAGE); });

  const { data: adm, error } = await supabase
    .from('admins').select(`local_id, locales(${LOCAL_COLS})`).maybeSingle();
  if (error) {
    $('#local-nombre').textContent = 'Error';
    panel.replaceChildren(fail('No pudimos cargar tu panel. Revisá tu conexión.', boot));
    return;
  }
  if (!adm || !adm.locales) {
    $('#local-nombre').textContent = 'Sin local asignado';
    panel.replaceChildren(fail('Tu usuario todavía no tiene un local asignado.'));
    return;
  }
  S.localId = adm.local_id;
  S.local = adm.locales;
  $('#local-nombre').textContent = S.local.nombre;
  const link = $('#ver-carta');
  link.href = `./?local=${encodeURIComponent(S.local.slug)}`;
  link.hidden = false;
  const btnQr = $('#btn-qr');
  if (btnQr) btnQr.hidden = false;
  go('dashboard');
  avisosPedidos();
  pintarEstado();
  initPWA();
}

// Cierra la sesión de ESTE navegador (scope local: no desconecta tus otros dispositivos). Si el servidor responde
// que la sesión ya no existe (403), la librería deja la sesión guardada y el panel parecería no cerrar:
// por eso, pase lo que pase, también se limpia el almacenamiento a mano.
async function cerrarSesion() {
  try { await supabase.auth.signOut({ scope: 'local' }); } catch { /* sin conexión */ }
  try {
    Object.keys(localStorage).filter((k) => k.startsWith('sb-') && k.includes('-auth-token')).forEach((k) => localStorage.removeItem(k));
  } catch { /* sin storage */ }
  location.replace(LOGIN_PAGE);
}
$('#btn-salir').addEventListener('click', (e) => { e.currentTarget.disabled = true; cerrarSesion(); });
$('#btn-pass').addEventListener('click', async () => {
  const p = prompt('Nueva contraseña (mínimo 8 caracteres):');
  if (p == null) return;
  if (p.length < 8) return toast('Mínimo 8 caracteres');
  const { error } = await supabase.auth.updateUser({ password: p });
  toast(error ? 'No se pudo cambiar la contraseña' : 'Contraseña actualizada');
});

/* ---------- Tabs ---------- */
function go(tab) {
  S.tab = tab;
  if (tab === 'pedidos') limpiarNuevos();
  document.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  ({ dashboard: viewDashboard, comidas: viewComidas, pedidos: viewPedidos, estadisticas: viewEstadisticas, ajustes: viewAjustes })[tab]();
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => go(b.dataset.tab)));

/* ---------- Estadísticas + Excel (módulo aparte, se carga al abrir la pestaña) ---------- */
function viewEstadisticas() {
  import('./estadisticas.js')
    .then((m) => m.viewEstadisticas({ supabase, panel, h, fmt, toast, fail, S }))
    .catch(() => panel.replaceChildren(fail('No pudimos cargar las estadísticas.', viewEstadisticas)));
}

/* ---------- Dashboard ---------- */
async function viewDashboard() {
  const rid = ++S.rid;
  panel.replaceChildren(h('p', { class: 'muted', text: 'Cargando…' }));
  const { data, error } = await supabase.rpc('dashboard');
  if (rid !== S.rid) return;
  if (error || !data) return panel.replaceChildren(fail('No pudimos cargar el dashboard.', viewDashboard));

  const stat = (label, value, cls = '') => h('div', { class: `stat ${cls}` }, h('span', { text: label }), h('strong', { text: value }));
  panel.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', { text: 'Resumen' }),
      h('button', { class: 'btn ghost sm', type: 'button', text: 'Actualizar', onclick: viewDashboard })),
    h('div', { class: 'stats' },
      stat('Pedidos', String(data.totalPedidos)),
      stat('Pendientes', String(data.pendientes), 'hl'),
      stat('En preparación', String(data.enPreparacion ?? 0)),
      stat('Ingresos cobrados', fmt.format(data.ingresos.total), 'hl'),
      stat('Por cobrar', fmt.format(data.porCobrar)),
      stat('Hoy', fmt.format(data.ingresos.hoy)),
      stat('Esta semana', fmt.format(data.ingresos.semana)),
      stat('Este mes', fmt.format(data.ingresos.mes)),
      stat('Más pedida', data.masPedida ? `${data.masPedida.nombre} (${data.masPedida.cantidad})` : '—', 'wide')),
    h('p', { class: 'muted', text: 'Los ingresos cuentan los pagos que registrás con el botón "Registrar pago" en Pedidos.' }));
}

/* ---------- Comidas ---------- */
const normComida = (r) => ({
  id: r.id, nombre: r.nombre, categoria: r.categoria, ingredientes: r.ingredientes,
  precio: Number(r.precio), promo: r.promo, precioPromo: r.precio_promo == null ? null : Number(r.precio_promo),
  imagenUrl: r.imagen_url, disponible: r.disponible,
});
let comidas = [];

const pathFromUrl = (u) => { const m = /\/object\/public\/platos\/(.+)$/.exec(u || ''); return m ? decodeURIComponent(m[1]) : null; };
const borrarImagen = (url) => { const p = pathFromUrl(url); if (p) supabase.storage.from('platos').remove([p]).catch(() => {}); };

let cf = 'todas'; // filtro de la lista: todas | sinstock | promos

async function viewComidas() {
  const rid = ++S.rid;
  panel.replaceChildren(h('p', { class: 'muted', text: 'Cargando…' }));
  const { data, error } = await supabase.from('comidas').select('*').order('categoria').order('nombre');
  if (rid !== S.rid) return;
  if (error) return panel.replaceChildren(fail('No pudimos cargar las comidas.', viewComidas));
  comidas = data.map(normComida);
  renderComidas();
}

function renderComidas() {
  const sinStock = comidas.filter((c) => !c.disponible).length;
  const filtros = [['todas', `Todas (${comidas.length})`], ['sinstock', `Sin stock (${sinStock})`], ['promos', 'Promos']];
  const orden = ordenCats([...new Set(comidas.map((c) => c.categoria))]);
  const visibles = comidas.filter((c) => (cf === 'sinstock' ? !c.disponible : cf === 'promos' ? c.promo : true))
    .sort((x, y) => orden.indexOf(x.categoria) - orden.indexOf(y.categoria));
  panel.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', { text: 'Comidas' }),
      h('div', { class: 'foot-btns' },
        orden.length > 1
          ? h('button', { class: 'btn ghost', type: 'button', text: 'Ordenar categorías', onclick: openOrden })
          : null,
        h('button', { class: 'btn', type: 'button', text: 'Nueva comida', onclick: () => openForm(null) }))),
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Filtrar comidas' }, filtros.map(([k, t]) =>
      h('button', { class: 'chip' + (cf === k ? ' on' : ''), type: 'button', 'aria-pressed': String(cf === k), text: t,
        onclick: () => { cf = k; renderComidas(); } }))),
    visibles.length
      ? h('ul', { class: 'items' }, visibles.map(comidaRow))
      : h('p', { class: 'empty', text: comidas.length ? 'No hay comidas en este filtro.' : 'Todavía no cargaste comidas. Tocá "Nueva comida".' }));
}

// Categorías en el orden que eligió el local; las nuevas van al final, por orden alfabético.
const ordenCats = (cats) => {
  const o = S.local?.orden_categorias || [];
  const pos = (cat) => { const i = o.indexOf(cat); return i === -1 ? o.length : i; };
  return [...cats].sort((x, y) => pos(x) - pos(y) || x.localeCompare(y, 'es'));
};

function openOrden() {
  const lista = ordenCats([...new Set(comidas.map((x) => x.categoria))]);
  const ul = h('ul', { class: 'orden' });
  const enfocar = (j, dir) => {
    const bs = ul.children[j].querySelectorAll('button');
    const pref = bs[dir < 0 ? 0 : 1];
    (pref.disabled ? bs[dir < 0 ? 1 : 0] : pref).focus();
  };
  const mover = (i, dir) => {
    const j = i + dir;
    [lista[i], lista[j]] = [lista[j], lista[i]];
    pintar();
    enfocar(j, dir);
  };
  function pintar() {
    ul.replaceChildren(...lista.map((cat, i) => h('li', {},
      h('span', { text: cat }),
      h('span', { class: 'orden-btns' },
        h('button', { class: 'step', type: 'button', text: '↑', disabled: i === 0, 'aria-label': `Subir ${cat}`, onclick: () => mover(i, -1) }),
        h('button', { class: 'step', type: 'button', text: '↓', disabled: i === lista.length - 1, 'aria-label': `Bajar ${cat}`, onclick: () => mover(i, 1) })))));
  }
  pintar();
  const save = h('button', { class: 'btn', type: 'button', text: 'Guardar orden', onclick: async () => {
    save.disabled = true;
    const { data, error } = await supabase.from('locales').update({ orden_categorias: lista }).eq('id', S.localId).select(LOCAL_COLS);
    save.disabled = false;
    if (error || !data?.length) return toast('No se pudo guardar el orden');
    S.local = data[0];
    dlg.close();
    toast('Orden guardado');
    renderComidas();
  } });
  root.replaceChildren(
    h('div', { class: 'sheet-head' },
      h('h2', { id: 'dlg-title', tabindex: '-1', text: 'Orden de las categorías' }),
      h('button', { class: 'x', type: 'button', 'aria-label': 'Cerrar', text: '×', onclick: () => dlg.close() })),
    h('div', { class: 'sheet-body' }, h('p', { class: 'muted', text: 'Así las ven tus clientes en la carta, de arriba hacia abajo.' }), ul),
    h('div', { class: 'sheet-foot' }, save));
  dlg.showModal();
}

// Marcar / reponer stock con un toque (ej: se acabó el bacon).
async function toggleStock(c) {
  const nuevo = !c.disponible;
  const { data, error } = await supabase.from('comidas').update({ disponible: nuevo }).eq('id', c.id).select('id');
  if (error || !data?.length) return toast('No se pudo actualizar');
  c.disponible = nuevo;
  toast(nuevo ? `${c.nombre}: disponible de nuevo` : `${c.nombre}: marcada sin stock`);
  renderComidas();
}

function comidaRow(c) {
  return h('li', { class: 'item' + (c.promo ? ' promo' : '') + (c.disponible ? '' : ' off') },
    c.imagenUrl
      ? h('img', { src: c.imagenUrl, alt: '', loading: 'lazy', width: '72', height: '72' })
      : h('span', { class: 'thumb', 'aria-hidden': 'true', text: c.nombre.charAt(0) }),
    h('div', { class: 'item-info' },
      h('strong', { text: c.nombre }),
      h('span', { class: 'muted', text: c.categoria + (c.ingredientes.length ? ' · ' + c.ingredientes.join(', ') : '') }),
      h('span', { class: 'item-price' },
        c.promo
          ? [h('b', { text: fmt.format(c.precioPromo) }), h('s', { text: fmt.format(c.precio) }), h('span', { class: 'tag promo', text: 'PROMO' })]
          : h('b', { text: fmt.format(c.precio) }),
        c.disponible ? null : h('span', { class: 'tag off', text: 'SIN STOCK' }))),
    h('div', { class: 'item-actions' },
      h('button', {
        class: c.disponible ? 'btn ghost sm' : 'btn sm', type: 'button', text: c.disponible ? 'Sin stock' : 'Reponer',
        'aria-label': c.disponible ? `Marcar ${c.nombre} sin stock` : `Marcar ${c.nombre} disponible`,
        onclick: () => toggleStock(c),
      }),
      h('button', { class: 'btn ghost sm', type: 'button', text: 'Editar', 'aria-label': `Editar ${c.nombre}`, onclick: () => openForm(c) }),
      h('button', { class: 'btn danger sm', type: 'button', text: 'Eliminar', 'aria-label': `Eliminar ${c.nombre}`, onclick: () => eliminar(c) })));
}

async function eliminar(c) {
  if (!confirm(`¿Eliminar "${c.nombre}"? Los pedidos anteriores no se modifican.`)) return;
  const { data, error } = await supabase.from('comidas').delete().eq('id', c.id).select('id');
  if (error || !data?.length) return toast('No se pudo eliminar');
  borrarImagen(c.imagenUrl);
  toast('Comida eliminada');
  viewComidas();
}

async function prepararImagen(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Formato no soportado (usá JPG, PNG o WebP).');
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1200 / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  let blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.85));
  // Safari viejo no codifica WebP y devuelve PNG: se reintenta en JPEG.
  if (blob && blob.type !== 'image/webp') blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
  if (!blob) throw new Error('No se pudo procesar la imagen.');
  if (blob.size > 2 * 1024 * 1024) throw new Error('La imagen es demasiado pesada.');
  return blob;
}

function openForm(c) {
  const editing = !!c;
  const field = (name, label, attrs = {}, tag = 'input') => {
    const input = h(tag, { id: `c-${name}`, name, ...attrs });
    const err = h('small', { class: 'err', id: `ce-${name}`, role: 'alert' });
    return { input, err, node: h('div', { class: 'field' }, h('label', { for: `c-${name}`, text: label }), input, err) };
  };
  const nombre = field('nombre', 'Nombre', { maxlength: '80', required: true });
  const categoria = field('categoria', 'Categoría', { maxlength: '40', list: 'cats-list', placeholder: 'Ej: Pizzas' });
  const ingredientes = field('ingredientes', 'Ingredientes (separados por coma)', { rows: '3', placeholder: 'carne, queso, lechuga' }, 'textarea');
  const precio = field('precio', 'Precio', { type: 'text', inputmode: 'decimal', required: true, placeholder: '8500' });
  const precioPromo = field('precioPromo', 'Precio promo', { type: 'text', inputmode: 'decimal', placeholder: '7000' });
  const promo = h('input', { type: 'checkbox', id: 'c-promo' });
  const disponible = h('input', { type: 'checkbox', id: 'c-disponible' });
  const archivo = field('imagen', 'Imagen (JPG, PNG o WebP)', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
  const preview = h('img', { class: 'preview', alt: 'Vista previa', hidden: true });
  const formErr = h('p', { class: 'notice', role: 'alert', hidden: true });
  const save = h('button', { class: 'btn', type: 'submit', text: editing ? 'Guardar cambios' : 'Guardar comida' });

  nombre.input.value = c?.nombre ?? '';
  categoria.input.value = c?.categoria ?? '';
  ingredientes.input.value = (c?.ingredientes ?? []).join(', ');
  precio.input.value = c?.precio ?? '';
  precioPromo.input.value = c?.precioPromo ?? '';
  promo.checked = c?.promo ?? false;
  disponible.checked = c?.disponible ?? true;
  precioPromo.input.disabled = !promo.checked;
  if (c?.imagenUrl) { preview.src = c.imagenUrl; preview.hidden = false; }

  promo.addEventListener('change', () => { precioPromo.input.disabled = !promo.checked; if (promo.checked) precioPromo.input.focus(); });
  archivo.input.addEventListener('change', () => {
    const f = archivo.input.files[0];
    if (f) { preview.src = URL.createObjectURL(f); preview.hidden = false; }
  });

  const cats = [...new Set(comidas.map((x) => x.categoria))];
  const num = parseMonto;
  const fields = { nombre, categoria, precio, precioPromo, archivo };
  const setErr = (k, msg) => { fields[k].err.textContent = msg; fields[k].input.setAttribute('aria-invalid', msg ? 'true' : 'false'); };

  const form = h('form', { class: 'sheet-form', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault();
    Object.keys(fields).forEach((k) => setErr(k, ''));
    formErr.hidden = true;

    const v = {
      nombre: nombre.input.value.trim().replace(/\s+/g, ' '),
      categoria: categoria.input.value.trim().replace(/\s+/g, ' ') || 'General',
      ingredientes: ingredientes.input.value.split(',').map((x) => x.trim()).filter(Boolean),
      precio: num(precio.input.value),
      promo: promo.checked,
      precioPromo: promo.checked ? num(precioPromo.input.value) : null,
      disponible: disponible.checked,
    };
    let bad = null;
    const mark = (k, m) => { setErr(k, m); bad = bad || fields[k].input; };
    if (!v.nombre || v.nombre.length > 80) mark('nombre', 'Ingresá el nombre (hasta 80 caracteres)');
    if (v.categoria.length > 40) mark('categoria', 'Máximo 40 caracteres');
    if (!Number.isFinite(v.precio) || v.precio < 0 || v.precio > 10000000) mark('precio', 'Ingresá un precio válido');
    if (v.promo && (!Number.isFinite(v.precioPromo) || v.precioPromo < 0 || v.precioPromo >= v.precio)) mark('precioPromo', 'Tiene que ser menor al precio normal');
    if (v.ingredientes.length > 30 || v.ingredientes.some((x) => x.length > 60)) { formErr.textContent = 'Máximo 30 ingredientes de hasta 60 caracteres.'; formErr.hidden = false; bad = bad || ingredientes.input; }
    if (bad) return bad.focus();

    save.disabled = true;
    save.textContent = 'Guardando…';
    try {
      let imagenUrl = c?.imagenUrl ?? null;
      const file = archivo.input.files[0];
      let subida = null;
      if (file) {
        const blob = await prepararImagen(file);
        const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
        const path = `${S.localId}/${uid()}.${ext}`;
        const up = await supabase.storage.from('platos').upload(path, blob, { contentType: blob.type, cacheControl: '31536000' });
        if (up.error) throw new Error('No se pudo subir la imagen.');
        imagenUrl = supabase.storage.from('platos').getPublicUrl(path).data.publicUrl;
        subida = imagenUrl;
      }
      const row = {
        nombre: v.nombre, categoria: v.categoria, ingredientes: v.ingredientes, precio: v.precio,
        promo: v.promo, precio_promo: v.precioPromo, imagen_url: imagenUrl, disponible: v.disponible,
      };
      const q = editing
        ? supabase.from('comidas').update(row).eq('id', c.id).select('id')
        : supabase.from('comidas').insert({ ...row, local_id: S.localId }).select('id');
      const { data, error } = await q;
      if (error || !data?.length) {
        if (subida) borrarImagen(subida);
        throw new Error('No se pudo guardar la comida.');
      }
      if (subida && c?.imagenUrl) borrarImagen(c.imagenUrl);
      dlg.close();
      toast(editing ? 'Cambios guardados' : 'Comida creada');
      viewComidas();
    } catch (e) {
      formErr.textContent = e.message || 'No se pudo guardar.';
      formErr.hidden = false;
    } finally {
      save.disabled = false;
      save.textContent = editing ? 'Guardar cambios' : 'Guardar comida';
    }
  } },
    h('div', { class: 'sheet-body' },
      formErr,
      nombre.node, categoria.node,
      h('datalist', { id: 'cats-list' }, cats.map((x) => h('option', { value: x }))),
      ingredientes.node, precio.node,
      h('label', { class: 'check' }, promo, h('span', { text: 'Está en promo (se muestra con otro color)' })),
      precioPromo.node,
      h('label', { class: 'check' }, disponible, h('span', { text: 'Hay stock (desmarcá si se acabó algo)' })),
      archivo.node, preview),
    h('div', { class: 'sheet-foot' }, save));

  root.replaceChildren(
    h('div', { class: 'sheet-head' },
      h('h2', { id: 'dlg-title', tabindex: '-1', text: editing ? 'Editar comida' : 'Nueva comida' }),
      h('button', { class: 'x', type: 'button', 'aria-label': 'Cerrar', text: '×', onclick: () => dlg.close() })),
    form);
  dlg.showModal();
  nombre.input.focus();
}
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

/* ---------- Pedidos ---------- */
const ESTADO = { pendiente: 'PENDIENTE', preparando: 'EN PREPARACIÓN', salio: 'SALIÓ', cancelado: 'CANCELADO' };
const fecha = (iso) => new Date(iso).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Argentina/Buenos_Aires' });

async function avisar(p) {
  const primero = p.cliente_nombre.split(' ')[0];
  const msg = p.tipo_entrega === 'retiro'
    ? `Hola ${primero}! Tu pedido #${p.id} de ${S.local.nombre} ya está listo para retirar${S.local.direccion ? ` en ${S.local.direccion}` : ''}.`
    : `Hola ${primero}! Tu pedido #${p.id} de ${S.local.nombre} ya salió. ¡Que lo disfrutes!`;
  // window.open va primero y síncrono para que el navegador no lo bloquee como popup.
  window.open(`https://wa.me/${waNumber(p.cliente_telefono)}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
  const { data, error } = await supabase.from('pedidos').update({ estado: 'salio' }).eq('id', p.id).select('id');
  toast(error || !data?.length ? 'No se pudo marcar como "salió"' : `Pedido #${p.id} marcado como salió`);
  viewPedidos(true);
}

async function setPago(p, pagado) {
  if (!pagado && !confirm(`¿Deshacer el pago registrado del pedido #${p.id}?`)) return;
  const { data, error } = await supabase.from('pedidos').update({ pagado }).eq('id', p.id).select('id');
  toast(error || !data?.length ? 'No se pudo actualizar el pago' : pagado ? `Pago del pedido #${p.id} registrado` : `Pago del pedido #${p.id} deshecho`);
  viewPedidos(true);
}

async function setEstado(p, estado, okMsg) {
  const { data, error } = await supabase.from('pedidos').update({ estado }).eq('id', p.id).select('id');
  toast(error || !data?.length ? 'No se pudo actualizar el pedido' : okMsg);
  viewPedidos(true);
}
const marcarSalio = (p) => setEstado(p, 'salio', `Pedido #${p.id} marcado como salió`);
const prepararPedido = (p) => setEstado(p, 'preparando', `Pedido #${p.id} en preparación`);
function cancelar(p) {
  if (!confirm(`¿Cancelar el pedido #${p.id} de ${p.cliente_nombre}?`)) return;
  setEstado(p, 'cancelado', `Pedido #${p.id} cancelado`);
}

function pedidoCard(p) {
  const items = [...(p.pedido_items || [])];
  const transf = p.metodo_pago === 'transferencia';
  const retiro = p.tipo_entrega === 'retiro';
  return h('article', { class: `pedido ${p.estado}` },
    h('div', { class: 'pedido-head' },
      h('strong', { text: `#${p.id}` }),
      h('span', { class: 'muted', text: fecha(p.created_at) }),
      h('span', { class: `tag ${p.estado}`, text: ESTADO[p.estado] })),
    h('div', { class: 'pay-row' },
      h('span', { class: `tag metodo ${retiro ? 'retiro' : 'deliv'}`, text: retiro ? 'RETIRO' : 'DELIVERY' }),
      h('span', { class: `tag metodo ${transf ? 'transf' : 'efvo'}`, text: transf ? 'TRANSFERENCIA' : 'EFECTIVO' }),
      h('span', { class: `tag ${p.pagado ? 'pagado' : 'sincobrar'}`, text: p.pagado ? 'PAGADO' : 'SIN COBRAR' })),
    h('p', {}, h('strong', { text: [p.cliente_nombre, p.cliente_apellido].filter(Boolean).join(' ') }), h('br'),
      h('a', { href: `tel:${p.cliente_telefono.replace(/[^\d+]/g, '')}`, text: p.cliente_telefono }), h('br'),
      h('span', { class: 'muted', text: retiro ? 'Retira en el local' : p.cliente_domicilio })),
    p.descripcion
      ? h('p', { class: 'nota' }, h('span', { class: 'muted', text: 'Detalles de la casa: ' }), p.descripcion)
      : null,
    h('ul', { class: 'p-items' },
      items.flatMap((i) => [
        h('li', {}, h('span', { text: `${i.cantidad}× ${i.nombre}` }), h('span', { text: fmt.format(round(Number(i.precio_unit) * i.cantidad)) })),
        i.nota ? h('li', { class: 'p-nota' }, h('span', { text: `↳ ${i.nota}` })) : null,
      ]),
      Number(p.costo_envio) > 0 ? h('li', {}, h('span', { text: 'Envío' }), h('span', { text: fmt.format(Number(p.costo_envio)) })) : null),
    h('div', { class: 'pedido-foot' },
      h('span', { class: 'total', text: fmt.format(Number(p.total)) }),
      h('div', { class: 'foot-btns' },
        p.estado !== 'cancelado'
          ? h('button', { class: 'btn ghost sm', type: 'button', text: 'Imprimir comanda', 'aria-label': `Imprimir comanda del pedido ${p.id}`, onclick: () => imprimirComanda(p) })
          : null,
        p.estado === 'pendiente'
          ? h('button', { class: 'btn sm prep', type: 'button', text: 'En preparación', 'aria-label': `Pasar el pedido ${p.id} a preparación`, onclick: () => prepararPedido(p) })
          : null,
        p.estado === 'pendiente' || p.estado === 'preparando'
          ? [
            h('button', { class: 'btn wa sm', type: 'button', text: 'Avisar por WhatsApp', onclick: () => avisar(p) }),
            h('button', { class: 'btn ghost sm', type: 'button', text: 'Salió', 'aria-label': `Marcar el pedido ${p.id} como salió sin avisar`, onclick: () => marcarSalio(p) }),
            h('button', { class: 'btn danger sm', type: 'button', text: 'Cancelar', 'aria-label': `Cancelar el pedido ${p.id}`, onclick: () => cancelar(p) }),
          ]
          : null,
        !p.pagado && p.estado !== 'cancelado'
          ? h('button', { class: 'btn sm', type: 'button', text: 'Registrar pago', onclick: () => setPago(p, true) })
          : null,
        p.pagado
          ? h('button', { class: 'btn ghost sm', type: 'button', text: 'Deshacer pago', onclick: () => setPago(p, false) })
          : null)));
}

async function viewPedidos(silent = false) {
  const rid = ++S.rid;
  let list = $('#plist');
  if (!silent || !list) {
    const filtros = [['pendiente', 'Pendientes'], ['preparando', 'En preparación'], ['salio', 'Salieron'], ['porcobrar', 'Sin cobrar'], ['cancelado', 'Cancelados'], ['todos', 'Todos']];
    list = h('div', { class: 'plist', id: 'plist' }, h('p', { class: 'muted', text: 'Cargando…' }));
    panel.replaceChildren(
      h('div', { class: 'toolbar' },
        h('div', { class: 'chips', role: 'group', 'aria-label': 'Filtrar pedidos' }, filtros.map(([k, t]) =>
          h('button', { class: 'chip' + (S.filtro === k ? ' on' : ''), type: 'button', 'aria-pressed': String(S.filtro === k), text: t,
            onclick: () => { S.filtro = k; viewPedidos(); } }))),
        h('div', { class: 'foot-btns' },
          h('button', { class: 'btn ghost sm', type: 'button', text: 'Probar sonido', onclick: () => activarAudio(true, true) }),
          h('button', { class: 'btn ghost sm', type: 'button', text: 'Actualizar', onclick: () => viewPedidos(true) }))),
      list);
  }
  let q = supabase.from('pedidos')
    .select('id, cliente_nombre, cliente_apellido, cliente_telefono, cliente_domicilio, descripcion, metodo_pago, pagado, total, estado, created_at, tipo_entrega, costo_envio, pedido_items(nombre, cantidad, precio_unit, nota)')
    .order('created_at', { ascending: false }).limit(200);
  if (S.filtro === 'porcobrar') q = q.eq('pagado', false).neq('estado', 'cancelado');
  else if (S.filtro !== 'todos') q = q.eq('estado', S.filtro);
  const { data, error } = await q;
  if (rid !== S.rid) return;
  if (error) return list.replaceChildren(fail('No pudimos cargar los pedidos.', () => viewPedidos()));
  list.replaceChildren(...(data.length ? data.map(pedidoCard) : [h('p', { class: 'empty', text: 'No hay pedidos en esta vista.' })]));
}

/* ---------- Abierto / cerrado ---------- */
const btnAbierto = $('#btn-abierto');
async function pintarEstado() {
  if (!S.local || !btnAbierto) return;
  const { data } = await supabase.rpc('estado_local', { p_slug: S.local.slug });
  const manual = S.local.abierto !== false;
  const ahora = typeof data?.abierto === 'boolean' ? data.abierto : manual;
  btnAbierto.hidden = false;
  btnAbierto.className = `btn sm ${ahora ? 'abierto' : 'cerrado'}`;
  btnAbierto.textContent = !manual ? 'Cerrado' : ahora ? 'Abierto' : 'Fuera de horario';
  btnAbierto.title = manual ? 'Tocá para cerrar el local y dejar de recibir pedidos' : 'Tocá para volver a abrir el local';
}
btnAbierto?.addEventListener('click', async () => {
  const nuevo = S.local.abierto === false;
  if (!nuevo && !confirm('¿Cerrar el local? Los clientes no podrán hacer pedidos hasta que lo vuelvas a abrir.')) return;
  const { data, error } = await supabase.from('locales').update({ abierto: nuevo }).eq('id', S.localId).select(LOCAL_COLS);
  if (error || !data?.length) return toast('No se pudo cambiar el estado del local');
  S.local = data[0];
  pintarEstado();
  toast(nuevo ? 'Local abierto: se reciben pedidos' : 'Local cerrado: no se reciben pedidos');
});
setInterval(() => { if (S.local && !document.hidden) pintarEstado(); }, 60000);

/* ---------- Ajustes del local ---------- */
const DIAS = [[1, 'Lunes'], [2, 'Martes'], [3, 'Miércoles'], [4, 'Jueves'], [5, 'Viernes'], [6, 'Sábado'], [0, 'Domingo']];
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

function viewAjustes() {
  ++S.rid;
  const l = S.local;
  const f = (name, label, val, attrs = {}) => {
    const input = h('input', { id: `a-${name}`, name, ...attrs });
    input.value = val ?? '';
    const err = h('small', { class: 'err', id: `ae-${name}`, role: 'alert' });
    return { input, err, node: h('div', { class: 'field' }, h('label', { for: `a-${name}`, text: label }), input, err) };
  };
  const nombre = f('nombre', 'Nombre del local', l.nombre, { maxlength: '80', required: true });
  const whatsapp = f('whatsapp', 'WhatsApp del local (recibe los comprobantes)', l.whatsapp, { type: 'tel', inputmode: 'tel', maxlength: '20', placeholder: '3442 123456' });
  const direccion = f('direccion', 'Dirección del local (la ven tus clientes, sobre todo para retirar)', l.direccion, { maxlength: '150', placeholder: 'Av. Belgrano 123, Rosario del Tala', autocomplete: 'off' });
  const alias = f('alias', 'Alias para transferencias', l.alias_transferencia, { maxlength: '60', placeholder: 'mi.local.mp', autocapitalize: 'none', autocomplete: 'off' });
  const titular = f('titular', 'A nombre de (titular de la cuenta)', l.titular_transferencia, { maxlength: '80', autocomplete: 'off' });
  const envio = f('envio', 'Costo de envío (0 = gratis)', l.costo_envio ?? 0, { type: 'text', inputmode: 'decimal', placeholder: '1500' });
  const chk = (id, label, checked) => {
    const input = h('input', { type: 'checkbox', id });
    input.checked = checked;
    return { input, node: h('label', { class: 'check' }, input, h('span', { text: label })) };
  };
  const delivery = chk('a-delivery', 'Hago delivery', l.acepta_delivery !== false);
  const retiro = chk('a-retiro', 'Se puede retirar en el local', l.acepta_retiro !== false);

  const hor = l.horarios || {};
  const filas = DIAS.map(([dow, dia]) => {
    const turnos = hor[dow] || [];
    const ins = [0, 1].map((i) => ['d', 'h'].map((k) => {
      const inp = h('input', { type: 'time', 'aria-label': `${dia}, turno ${i + 1}, ${k === 'd' ? 'desde' : 'hasta'}` });
      inp.value = turnos[i]?.[k] ?? '';
      return inp;
    }));
    return {
      dow, dia, ins,
      node: h('div', { class: 'dia' },
        h('span', { class: 'dia-n', text: dia }),
        h('div', { class: 'turnos' }, ins.map(([d, hh]) => h('span', { class: 'turno' }, d, h('i', { text: '–', 'aria-hidden': 'true' }), hh)))),
    };
  });
  const copiar = h('button', { class: 'btn ghost sm', type: 'button', text: 'Copiar el lunes al resto', onclick: () => {
    const [lun, ...resto] = filas;
    for (const fila of resto) fila.ins.forEach(([d, hh], i) => { d.value = lun.ins[i][0].value; hh.value = lun.ins[i][1].value; });
  } });
  const leerHorarios = () => {
    const out = {};
    for (const { dow, dia, ins } of filas) {
      const turnos = [];
      for (const [d, hh] of ins) {
        if (!d.value && !hh.value) continue;
        if (!HORA.test(d.value) || !HORA.test(hh.value) || d.value === hh.value) {
          return { error: `Revisá los horarios del ${dia.toLowerCase()}: completá "desde" y "hasta" (distintos).` };
        }
        turnos.push({ d: d.value, h: hh.value });
      }
      if (turnos.length) out[dow] = turnos;
    }
    return { value: Object.keys(out).length ? out : null };
  };

  const msg = h('p', { class: 'notice', role: 'alert', hidden: true });
  const save = h('button', { class: 'btn', type: 'submit', text: 'Guardar ajustes' });
  const fields = { nombre, whatsapp, direccion, alias, titular, envio };
  const setErr = (k, m) => { fields[k].err.textContent = m; fields[k].input.setAttribute('aria-invalid', m ? 'true' : 'false'); };
  const clean = (v) => v.trim().replace(/\s+/g, ' ');

  const form = h('form', { class: 'ajustes', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault();
    Object.keys(fields).forEach((k) => setErr(k, ''));
    msg.hidden = true;
    const v = { nombre: clean(nombre.input.value), whatsapp: clean(whatsapp.input.value), direccion: clean(direccion.input.value), alias: clean(alias.input.value), titular: clean(titular.input.value) };
    const costo = parseMonto(envio.input.value.trim() === '' ? '0' : envio.input.value);
    let bad = null;
    const mark = (k, m) => { setErr(k, m); bad = bad || fields[k].input; };
    if (!v.nombre || v.nombre.length > 80) mark('nombre', 'Ingresá el nombre del local');
    if (v.direccion && (v.direccion.length < 3 || v.direccion.length > 150)) mark('direccion', 'Ingresá una dirección válida (3 a 150 caracteres)');
    else if (retiro.input.checked && !v.direccion) mark('direccion', 'Cargá la dirección para que tus clientes sepan dónde retirar');
    if (v.whatsapp && (!/^[0-9+() -]{8,20}$/.test(v.whatsapp) || v.whatsapp.replace(/\D/g, '').length < 8)) mark('whatsapp', 'Número inválido (mínimo 8 dígitos)');
    if (v.alias && !/^[A-Za-z0-9._-]{3,60}$/.test(v.alias)) mark('alias', 'Solo letras, números, puntos y guiones (3 a 60)');
    if (v.alias && (v.titular.length < 2 || v.titular.length > 80)) mark('titular', 'Ingresá el titular de la cuenta');
    if (!Number.isFinite(costo) || costo < 0 || costo > 1000000) mark('envio', 'Ingresá un monto válido (0 si es gratis)');
    const hs = leerHorarios();
    const errores = [];
    if (!delivery.input.checked && !retiro.input.checked) errores.push('Tenés que ofrecer delivery, retiro o ambos.');
    if (hs.error) errores.push(hs.error);
    if (errores.length) { msg.textContent = errores.join(' '); msg.hidden = false; msg.scrollIntoView({ block: 'center' }); }
    if (bad) return bad.focus();
    if (errores.length) return;

    save.disabled = true;
    save.textContent = 'Guardando…';
    const row = {
      nombre: v.nombre, whatsapp: v.whatsapp || null, direccion: v.direccion || null, alias_transferencia: v.alias || null, titular_transferencia: v.alias ? v.titular : null,
      acepta_delivery: delivery.input.checked, acepta_retiro: retiro.input.checked, costo_envio: costo, horarios: hs.value,
    };
    const { data, error } = await supabase.from('locales').update(row).eq('id', S.localId).select(LOCAL_COLS);
    save.disabled = false;
    save.textContent = 'Guardar ajustes';
    if (error || !data?.length) { msg.textContent = 'No se pudieron guardar los ajustes.'; msg.hidden = false; return; }
    S.local = data[0];
    $('#local-nombre').textContent = S.local.nombre;
    pintarEstado();
    toast('Ajustes guardados');
  } },
    h('h2', { text: 'Ajustes del local' }),
    msg,
    nombre.node,
    whatsapp.node,
    direccion.node,
    h('h3', { text: 'Entrega' }),
    h('p', { class: 'muted', text: 'Elegí cómo reciben los pedidos tus clientes. El envío se suma al total solo en los pedidos con delivery.' }),
    delivery.node,
    retiro.node,
    envio.node,
    h('h3', { text: 'Pago por transferencia' }),
    h('p', { class: 'muted', text: 'Con alias y titular cargados, los clientes pueden elegir transferencia y ven un cartel con estos datos. Sin alias, solo se ofrece efectivo.' }),
    alias.node,
    titular.node,
    h('h3', { text: 'Horarios' }),
    h('p', { class: 'muted', text: 'Hora de Argentina. Dejá vacíos los días que no abrís; un segundo turno es opcional (ej: almuerzo y cena). Si no cargás ningún horario, el local queda abierto siempre, salvo que lo cierres con el botón de arriba.' }),
    copiar,
    filas.map((fila) => fila.node),
    save,
    h('h3', { text: 'QR de la carta' }),
    h('p', { class: 'muted', text: 'Descargá el cartel listo para mesas o vidrieras, o solo el QR para publicar en Instagram.' }),
    h('button', { class: 'btn ghost', type: 'button', text: 'Abrir y descargar QR', onclick: openQR }));
  panel.replaceChildren(form);
}

/* ---------- Imprimir comanda para la cocina ---------- */
window.addEventListener('afterprint', () => {
  printArea?.replaceChildren();
  delete document.body.dataset.printMode;
});

function imprimirComanda(p) {
  if (!printArea) return window.print();
  const items = [...(p.pedido_items || [])];
  const retiro = p.tipo_entrega === 'retiro';
  const transf = p.metodo_pago === 'transferencia';
  const cliente = [p.cliente_nombre, p.cliente_apellido].filter(Boolean).join(' ');

  const ticket = h('section', { class: 'comanda' },
    h('header', { class: 'comanda-head' },
      h('p', { class: 'comanda-local', text: S.local?.nombre || 'Comanda' }),
      h('p', { class: 'comanda-sub', text: 'COMANDA DE COCINA' }),
      h('p', { class: 'comanda-num', text: `PEDIDO #${p.id}` }),
      h('p', { class: 'comanda-fecha', text: fecha(p.created_at) }),
      h('p', { class: 'comanda-tipo', text: retiro ? 'RETIRO EN EL LOCAL' : 'DELIVERY' })),
    h('hr', { class: 'comanda-sep' }),
    h('ul', { class: 'comanda-items' },
      items.map((i) => h('li', {},
        h('div', { class: 'comanda-linea' },
          h('strong', { class: 'comanda-cant', text: `${i.cantidad}×` }),
          h('span', { class: 'comanda-nom', text: i.nombre }),
          h('span', { class: 'comanda-subt', text: fmt.format(round(Number(i.precio_unit) * i.cantidad)) })),
        i.nota ? h('p', { class: 'comanda-nota-item', text: `» ${i.nota}` }) : null))),
    p.descripcion
      ? h('p', { class: 'comanda-nota' }, h('strong', { text: retiro ? 'COMENTARIOS: ' : 'DETALLES: ' }), p.descripcion)
      : null,
    h('hr', { class: 'comanda-sep' }),
    h('div', { class: 'comanda-cliente' },
      h('p', {}, h('strong', { text: 'Cliente: ' }), cliente),
      h('p', {}, h('strong', { text: 'Tel: ' }), p.cliente_telefono),
      !retiro ? h('p', {}, h('strong', { text: 'Dir: ' }), p.cliente_domicilio) : null),
    h('hr', { class: 'comanda-sep' }),
    h('div', { class: 'comanda-totales' },
      Number(p.costo_envio) > 0
        ? h('p', { class: 'comanda-row' }, h('span', { text: 'Envío' }), h('span', { text: fmt.format(Number(p.costo_envio)) }))
        : null,
      h('p', { class: 'comanda-row comanda-total' }, h('span', { text: 'TOTAL' }), h('span', { text: fmt.format(Number(p.total)) })),
      h('p', { class: 'comanda-pago', text: `${transf ? 'TRANSFERENCIA' : 'EFECTIVO'} · ${p.pagado ? 'PAGADO' : 'SIN COBRAR'}` })));

  document.body.dataset.printMode = 'comanda';
  printArea.replaceChildren(ticket);
  window.print();
}

/* ---------- QR de la carta (mesas, vidrieras, Instagram) ---------- */
function descargarCanvas(canvas, filename) {
  canvas.toBlob((blob) => {
    if (!blob) return toast('No se pudo generar la imagen');
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }, 'image/png');
}

async function openQR() {
  if (!S.local) return;
  try { await document.fonts?.ready; } catch { /* sin fonts API */ }
  const url = urlCarta();
  const cartel = renderCartelQR({ url, nombre: S.local.nombre, direccion: S.local.direccion });
  cartel.className = 'qr-preview';
  cartel.setAttribute('aria-label', `Código QR de la carta de ${S.local.nombre}`);

  const slugFile = (S.local.slug || 'carta').replace(/[^a-z0-9_-]/gi, '-');
  const btnCopiar = h('button', { class: 'btn ghost', type: 'button', text: 'Copiar link', onclick: async () => {
    btnCopiar.textContent = (await copiarTexto(url)) ? '¡Link copiado!' : 'No se pudo copiar';
    setTimeout(() => { btnCopiar.textContent = 'Copiar link'; }, 1800);
  } });

  const imprimirCartel = async () => {
    if (!printArea) return;
    const img = h('img', { class: 'qr-print-img', src: cartel.toDataURL('image/png'), alt: `QR de ${S.local.nombre}` });
    document.body.dataset.printMode = 'qr';
    printArea.replaceChildren(h('div', { class: 'qr-print' }, img));
    try { await img.decode(); } catch { /* imagen ya lista */ }
    window.print();
  };

  root.replaceChildren(
    h('div', { class: 'sheet-head' },
      h('h2', { id: 'dlg-title', tabindex: '-1', text: 'QR de tu carta' }),
      h('button', { class: 'x', type: 'button', 'aria-label': 'Cerrar', text: '×', onclick: () => dlg.close() })),
    h('div', { class: 'sheet-body qr-body' },
      h('p', { class: 'muted', text: 'Descargá el cartel listo para pegar en mesas o vidrieras, o bajá solo el QR para subir a Instagram.' }),
      cartel,
      h('p', { class: 'qr-url', text: url })),
    h('div', { class: 'sheet-foot qr-foot' },
      h('button', { class: 'btn', type: 'button', text: 'Descargar cartel (mesas / vidriera)', onclick: () => {
        descargarCanvas(cartel, `qr-cartel-${slugFile}.png`);
        toast('Descargando cartel QR');
      } }),
      h('div', { class: 'qr-foot-row' },
        h('button', { class: 'btn ghost', type: 'button', text: 'Solo QR (Instagram)', onclick: () => {
          descargarCanvas(renderSoloQR(url), `qr-${slugFile}.png`);
          toast('Descargando imagen QR');
        } }),
        h('button', { class: 'btn ghost', type: 'button', text: 'Imprimir cartel', onclick: imprimirCartel }),
        btnCopiar)));
  dlg.showModal();
  $('#dlg-title')?.focus();
}
$('#btn-qr')?.addEventListener('click', openQR);

/* ---------- PWA: instalar panel como app ---------- */
let swReg = null;
let deferredInstall = null;
const btnInstalar = $('#btn-instalar');
const esStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const esIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

function openGuiaIOS() {
  root.replaceChildren(
    h('div', { class: 'sheet-head' },
      h('h2', { id: 'dlg-title', tabindex: '-1', text: 'Instalar en iPhone / iPad' }),
      h('button', { class: 'x', type: 'button', 'aria-label': 'Cerrar', text: '×', onclick: () => dlg.close() })),
    h('div', { class: 'sheet-body' },
      h('p', { text: 'Para tener el panel como app en tu pantalla de inicio:' }),
      h('ol', { class: 'ios-steps' },
        h('li', { text: 'Tocá el botón Compartir (el cuadrado con la flecha hacia arriba) en Safari.' }),
        h('li', { text: 'Bajá y elegí «Agregar a pantalla de inicio».' }),
        h('li', { text: 'Tocá «Agregar» arriba a la derecha.' }))),
    h('div', { class: 'sheet-foot' },
      h('button', { class: 'btn', type: 'button', text: 'Entendido', onclick: () => dlg.close() })));
  dlg.showModal();
  $('#dlg-title')?.focus();
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  if (btnInstalar && !esStandalone()) btnInstalar.hidden = false;
});
window.addEventListener('appinstalled', () => {
  deferredInstall = null;
  if (btnInstalar) btnInstalar.hidden = true;
  toast('Panel instalado como app');
});
btnInstalar?.addEventListener('click', async () => {
  if (deferredInstall) {
    deferredInstall.prompt();
    const res = await deferredInstall.userChoice.catch(() => null);
    deferredInstall = null;
    if (res?.outcome === 'accepted') btnInstalar.hidden = true;
  } else if (esIOS()) {
    openGuiaIOS();
  }
});

let pwaIniciado = false;
function initPWA() {
  if (pwaIniciado) return;
  pwaIniciado = true;
  if (btnInstalar && !esStandalone() && (deferredInstall || esIOS())) btnInstalar.hidden = false;
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').then((reg) => { swReg = reg; }).catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'abrir-pedidos') {
        go('pedidos');
        if (S.tab === 'pedidos' && !dlg.open) viewPedidos(true);
      }
    });
  }
}

/* ---------- Avisos de pedidos nuevos (Realtime + respaldo + sonido + notificaciones) ---------- */
// Los navegadores no dejan sonar hasta que la persona toca la pantalla una vez en cada visita.
// Además, las notificaciones del sistema avisan incluso si el dueño tiene otra pestaña o app abierta.
let audioCtx = null;
let nuevos = 0;
let parpadeo = null;
let notifOculta = false;
let ultimoPedidoId = 0;
let ultimoIdInicializado = false;
let pollPedidosTimer = null;
let realtimeChannel = null;
const pedidosAvisados = new Set();
const tituloBase = document.title;

const avisoSonido = h('button', { class: 'aviso-sonido', type: 'button', hidden: true,
  text: '🔕 Sonido desactivado · tocá acá para activar avisos de pedidos',
  onclick: () => activarAudio(true, true) });
const avisoNotif = h('div', { class: 'aviso-notif', hidden: true },
  h('button', { class: 'aviso-notif-btn', type: 'button',
    text: '🔔 Activá notificaciones del celular/PC para enterarte con otra pantalla abierta',
    onclick: () => pedirPermisoNotif(true) }),
  h('button', { class: 'aviso-notif-x', type: 'button', 'aria-label': 'Ocultar aviso de notificaciones', text: '×',
    onclick: () => { notifOculta = true; ajustarAvisos(); } }));
const avisoPedido = h('button', { class: 'aviso-pedido', type: 'button', hidden: true, onclick: () => go('pedidos') });
const avisos = h('div', { class: 'avisos', role: 'status' }, avisoPedido, avisoSonido, avisoNotif);
document.body.prepend(avisos);

const audioListo = () => audioCtx?.state === 'running';
const soportaNotif = () => 'Notification' in window && window.isSecureContext;

function ajustarAvisos() {
  avisoSonido.hidden = audioListo();
  avisoNotif.hidden = !audioListo() || notifOculta || !soportaNotif() || Notification.permission !== 'default';
  document.documentElement.style.setProperty('--avisos-h', `${avisos.offsetHeight}px`);
}

// Campanita clara de dos tonos (La5 → Re6) con envolvente suave para escucharse bien en cocina.
function beep(veces = 3) {
  if (!audioListo()) return;
  const now = audioCtx.currentTime;
  for (let i = 0; i < veces; i++) {
    const base = now + i * 0.42;
    [[880, 0, 0.16], [1174.66, 0.13, 0.24]].forEach(([freq, off, dur]) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(freq, base + off);
      g.gain.setValueAtTime(0.001, base + off);
      g.gain.linearRampToValueAtTime(0.42, base + off + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, base + off + dur);
      o.connect(g).connect(audioCtx.destination);
      o.start(base + off);
      o.stop(base + off + dur + 0.02);
    });
  }
}

async function pedirPermisoNotif(conFeedback = false) {
  if (!soportaNotif()) return;
  if (Notification.permission === 'default') {
    try {
      const perm = await Notification.requestPermission();
      if (conFeedback) {
        toast(perm === 'granted' ? 'Notificaciones activadas' : 'Notificaciones bloqueadas en el navegador');
      }
    } catch { /* sin soporte */ }
  } else if (conFeedback && Notification.permission === 'denied') {
    toast('Habilitá las notificaciones en la configuración del navegador');
  }
  ajustarAvisos();
}

function activarAudio(confirmar = false, pedirNotif = false) {
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      audioCtx.onstatechange = ajustarAvisos;
    }
    if (audioCtx.state !== 'running') {
      audioCtx.resume().then(() => {
        ajustarAvisos();
        if (confirmar) { beep(1); toast('Sonido de pedidos activo'); }
      }).catch(() => {});
    } else if (confirmar) {
      beep(1);
      toast('Sonido de pedidos activo');
    }
  } catch { /* sin audio */ }
  if (pedirNotif) pedirPermisoNotif(false);
  ajustarAvisos();
}
const desbloquear = (ev) => {
  if (ev.target?.closest?.('.aviso-sonido, .aviso-notif')) return;
  if (!audioListo()) activarAudio();
};
document.addEventListener('pointerdown', desbloquear);
document.addEventListener('keydown', desbloquear);

function notificarSistema(pedido) {
  if (!soportaNotif() || Notification.permission !== 'granted') return;
  const id = pedido?.id;
  const title = `Nuevo pedido${id ? ` #${id}` : ''} · ${S.local?.nombre || 'Carta'}`;
  const partes = [];
  if (pedido?.cliente_nombre) partes.push(pedido.cliente_nombre);
  if (pedido?.total != null) partes.push(fmt.format(Number(pedido.total)));
  if (pedido?.tipo_entrega) partes.push(pedido.tipo_entrega === 'retiro' ? 'Retiro' : 'Delivery');
  const opts = {
    body: partes.length ? partes.join(' · ') : 'Tocá para abrir el pedido en el panel.',
    icon: 'fotos/panel-icon-192.png',
    badge: 'fotos/panel-icon-192.png',
    tag: id ? `pedido-${id}` : 'pedido-nuevo',
    renotify: true,
    requireInteraction: true,
    vibrate: [220, 100, 220, 100, 320],
    data: { url: location.href, pedidoId: id },
  };
  if (swReg?.showNotification) {
    swReg.showNotification(title, opts).catch(() => {});
  } else {
    try {
      const n = new Notification(title, opts);
      n.onclick = () => { window.focus(); go('pedidos'); n.close(); };
    } catch { /* sin soporte directo */ }
  }
}

function pintarNuevos() {
  avisoPedido.hidden = nuevos === 0;
  avisoPedido.textContent = `🔔 ${nuevos === 1 ? 'Nuevo pedido' : `${nuevos} pedidos nuevos`} · tocá para verlo`;
  if ('setAppBadge' in navigator) {
    (nuevos > 0 ? navigator.setAppBadge(nuevos) : navigator.clearAppBadge()).catch(() => {});
  }
  if (nuevos && !parpadeo) {
    let tic = 0;
    parpadeo = setInterval(() => {
      tic += 1;
      document.title = tic % 2 ? `🔔 (${nuevos}) Nuevo pedido` : tituloBase;
      if (tic % 30 === 0) beep(2); // recordatorio cada 30 s mientras haya pedidos sin ver
    }, 1000);
  }
  if (!nuevos) { clearInterval(parpadeo); parpadeo = null; document.title = tituloBase; }
  ajustarAvisos();
}
function limpiarNuevos() { nuevos = 0; pintarNuevos(); }

function onNuevoPedido(payload) {
  const row = payload?.new || {};
  const id = Number(row.id || 0);
  if (id) {
    if (pedidosAvisados.has(id)) return;
    pedidosAvisados.add(id);
    if (id > ultimoPedidoId) ultimoPedidoId = id;
  }
  beep(3);
  try { navigator.vibrate?.([220, 100, 220, 100, 320]); } catch { /* sin vibración */ }
  if (document.hidden || S.tab !== 'pedidos') notificarSistema(row);
  toast(`Nuevo pedido${id ? ` #${id}` : ''}`);
  if (S.tab === 'pedidos' && !document.hidden) {
    if (!dlg.open) viewPedidos(true);
  } else {
    nuevos += 1;
    pintarNuevos();
  }
}

// Respaldo periódico: si Realtime se desconecta (ej: celular en segundo plano), detecta igual los pedidos nuevos.
async function verificarNuevosPedidos() {
  if (!S.localId) return;
  if (!ultimoIdInicializado) {
    const { data, error } = await supabase.from('pedidos').select('id').eq('local_id', S.localId).order('id', { ascending: false }).limit(1);
    if (error) return;
    ultimoPedidoId = Number(data?.[0]?.id || 0);
    ultimoIdInicializado = true;
    return;
  }
  const { data, error } = await supabase
    .from('pedidos')
    .select('id, cliente_nombre, total, tipo_entrega')
    .eq('local_id', S.localId)
    .gt('id', ultimoPedidoId)
    .order('id', { ascending: true })
    .limit(20);
  if (error || !data?.length) return;
  for (const row of data) onNuevoPedido({ new: row });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  ajustarAvisos();
  verificarNuevosPedidos();
  if (S.tab === 'pedidos') { limpiarNuevos(); if (!dlg.open) viewPedidos(true); }
});

async function avisosPedidos() {
  // Guarda el último pedido ya existente para no sonar por pedidos viejos al abrir el panel.
  const { data, error } = await supabase.from('pedidos').select('id').eq('local_id', S.localId).order('id', { ascending: false }).limit(1);
  if (!error) {
    ultimoPedidoId = Number(data?.[0]?.id || 0);
    ultimoIdInicializado = true;
  }

  if (realtimeChannel) supabase.removeChannel(realtimeChannel);
  realtimeChannel = supabase.channel(`pedidos-${S.localId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'pedidos', filter: `local_id=eq.${S.localId}` }, onNuevoPedido)
    .subscribe();

  clearInterval(pollPedidosTimer);
  pollPedidosTimer = setInterval(verificarNuevosPedidos, 20000);

  // Mantiene la pantalla encendida mientras el panel está abierto (si el navegador lo permite).
  const pedirLock = async () => { try { await navigator.wakeLock?.request('screen'); } catch { /* sin permiso */ } };
  pedirLock();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pedirLock(); });
  ajustarAvisos();
}

// Refresca la lista de pedidos cada 30 s mientras estés mirando esa pestaña.
setInterval(() => { if (S.tab === 'pedidos' && !document.hidden && !dlg.open) viewPedidos(true); }, 30000);

boot();
