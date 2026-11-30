// Estadísticas por rango de fechas + exportación a Excel (.xlsx).
// Se carga solo al abrir la pestaña. Requiere 7-actualizar.sql (función estadisticas y columna pedido_items.opciones).

const TZ = 'America/Argentina/Buenos_Aires';
const XLSX_URL = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm';

const hoyAR = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ }); // AAAA-MM-DD
const sumarDias = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const diaCorto = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const ESTADO_TXT = { pendiente: 'Pendiente', preparando: 'En preparación', salio: 'Salió', cancelado: 'Cancelado' };
const PAGO_TXT = { efectivo: 'Efectivo', transferencia: 'Transferencia' };
const ENTREGA_TXT = { delivery: 'Delivery', retiro: 'Retiro' };

function rangoPreset(key, hoy) {
  if (key === 'hoy') return { desde: hoy, hasta: hoy };
  if (key === '7') return { desde: sumarDias(hoy, -6), hasta: hoy };
  if (key === 'mes') return { desde: `${hoy.slice(0, 7)}-01`, hasta: hoy };
  if (key === 'mespasado') {
    const y = Number(hoy.slice(0, 4));
    const m = Number(hoy.slice(5, 7));
    const ini = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
    const fin = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
    return { desde: ini, hasta: fin };
  }
  return { desde: sumarDias(hoy, -29), hasta: hoy }; // '30'
}
const PRESETS = [['hoy', 'Hoy'], ['7', '7 días'], ['30', '30 días'], ['mes', 'Este mes'], ['mespasado', 'Mes pasado']];

/* ---------- Excel ---------- */
const fechaTxt = (iso) => new Date(iso).toLocaleDateString('es-AR', { timeZone: TZ });
const horaTxt = (iso) => new Date(iso).toLocaleTimeString('es-AR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });

function opcionesTxt(i) {
  return (Array.isArray(i.opciones) ? i.opciones : []).map((o) => o.nombre).join(', ');
}

// Arma el libro (puro, sin DOM): recibe la librería XLSX para poder probarlo fuera del navegador.
export function construirLibro(XLSX, { filas, desde, hasta, local }) {
  const activos = filas.filter((p) => p.estado !== 'cancelado');
  const ventas = activos.reduce((s, p) => s + Number(p.total), 0);
  const cobrado = activos.filter((p) => p.pagado).reduce((s, p) => s + Number(p.total), 0);

  const hojaPedidos = [[
    'N° pedido', 'Fecha', 'Hora', 'Cliente', 'Teléfono', 'Entrega', 'Domicilio', 'Forma de pago', 'Estado', 'Pagado',
    'Fecha de pago', 'Envío', 'Total', 'Detalles de la casa', 'Productos',
  ]];
  for (const p of filas) {
    const items = p.pedido_items || [];
    hojaPedidos.push([
      p.id, fechaTxt(p.created_at), horaTxt(p.created_at),
      [p.cliente_nombre, p.cliente_apellido].filter(Boolean).join(' '), p.cliente_telefono,
      ENTREGA_TXT[p.tipo_entrega] || p.tipo_entrega, p.tipo_entrega === 'retiro' ? 'Retira en el local' : p.cliente_domicilio,
      PAGO_TXT[p.metodo_pago] || p.metodo_pago, ESTADO_TXT[p.estado] || p.estado, p.pagado ? 'Sí' : 'No',
      p.pagado && p.pagado_at ? `${fechaTxt(p.pagado_at)} ${horaTxt(p.pagado_at)}` : '',
      Number(p.costo_envio) || 0, Number(p.total), p.descripcion || '',
      items.map((i) => `${i.cantidad}× ${i.nombre}${opcionesTxt(i) ? ` (${opcionesTxt(i)})` : ''}${i.nota ? ` [${i.nota}]` : ''}`).join('; '),
    ]);
  }

  const hojaProductos = [['N° pedido', 'Fecha', 'Producto', 'Opciones', 'Nota', 'Cantidad', 'Precio unitario', 'Subtotal', 'Estado']];
  for (const p of filas) {
    for (const i of p.pedido_items || []) {
      hojaProductos.push([
        p.id, fechaTxt(p.created_at), i.nombre, opcionesTxt(i), i.nota || '', i.cantidad,
        Number(i.precio_unit), Math.round(Number(i.precio_unit) * i.cantidad * 100) / 100, ESTADO_TXT[p.estado] || p.estado,
      ]);
    }
  }

  const ranking = new Map();
  for (const p of activos) {
    for (const i of p.pedido_items || []) {
      const r = ranking.get(i.nombre) || { cant: 0, monto: 0 };
      r.cant += i.cantidad;
      r.monto += Number(i.precio_unit) * i.cantidad;
      ranking.set(i.nombre, r);
    }
  }
  const hojaResumen = [
    [local || 'Carta digital'],
    ['Período', `${desde} al ${hasta}`],
    ['Pedidos (sin cancelados)', activos.length],
    ['Pedidos cancelados', filas.length - activos.length],
    ['Ventas', Math.round(ventas * 100) / 100],
    ['Cobrado', Math.round(cobrado * 100) / 100],
    ['Por cobrar', Math.round((ventas - cobrado) * 100) / 100],
    ['Ticket promedio', activos.length ? Math.round((ventas / activos.length) * 100) / 100 : 0],
    [],
    ['Producto', 'Cantidad vendida', 'Monto'],
    ...[...ranking.entries()].sort((a, b) => b[1].cant - a[1].cant || a[0].localeCompare(b[0]))
      .map(([nombre, r]) => [nombre, r.cant, Math.round(r.monto * 100) / 100]),
  ];

  const hoja = (aoa, anchos, colsDinero = []) => {
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = anchos.map((wch) => ({ wch }));
    const rango = XLSX.utils.decode_range(ws['!ref']);
    for (let r = 1; r <= rango.e.r; r += 1) {
      for (const c of colsDinero) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        if (cell && typeof cell.v === 'number') cell.z = '#,##0.00';
      }
    }
    return ws;
  };

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, hoja(hojaPedidos, [10, 11, 7, 24, 16, 10, 30, 14, 15, 8, 17, 10, 12, 34, 60], [11, 12]), 'Pedidos');
  XLSX.utils.book_append_sheet(wb, hoja(hojaProductos, [10, 11, 32, 28, 28, 9, 14, 12, 15], [6, 7]), 'Productos');
  const wsRes = hoja(hojaResumen, [30, 18, 14]);
  for (const f of [4, 5, 6, 7]) { const cell = wsRes[XLSX.utils.encode_cell({ r: f, c: 1 })]; if (cell) cell.z = '#,##0.00'; }
  for (let r = 10; r < hojaResumen.length; r += 1) { const cell = wsRes[XLSX.utils.encode_cell({ r, c: 2 })]; if (cell) cell.z = '#,##0.00'; }
  XLSX.utils.book_append_sheet(wb, wsRes, 'Resumen');
  return wb;
}

async function traerPedidos(supabase, desde, hasta) {
  // Argentina no tiene horario de verano: el offset es siempre -03:00.
  const ini = `${desde}T00:00:00-03:00`;
  const fin = `${hasta}T23:59:59.999-03:00`;
  const filas = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase.from('pedidos')
      .select('id, created_at, cliente_nombre, cliente_apellido, cliente_telefono, cliente_domicilio, descripcion, metodo_pago, tipo_entrega, costo_envio, total, estado, pagado, pagado_at, pedido_items(nombre, cantidad, precio_unit, nota, opciones)')
      .gte('created_at', ini).lte('created_at', fin)
      .order('created_at', { ascending: true }).order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    filas.push(...data);
    if (data.length < 1000) break;
  }
  return filas;
}

/* ---------- Gráficos (DOM, sin librerías) ---------- */
function columnas(h, items, { titulo, paso = 1 }) {
  const max = Math.max(1, ...items.map((i) => i.valor));
  return h('div', { class: 'est-chart', role: 'img', 'aria-label': titulo },
    items.map((i, idx) => h('div', { class: 'est-col', title: i.tip },
      h('div', { class: 'est-barwrap' }, h('div', { class: 'est-bar' + (i.valor === 0 ? ' cero' : ''), style: `height:${Math.max(i.valor ? 3 : 0, Math.round((i.valor / max) * 100))}%` })),
      h('span', { class: 'est-etq', text: idx % paso === 0 ? i.etq : '' }))));
}

function listaBarras(h, items) {
  const max = Math.max(1, ...items.map((i) => i.valor));
  return h('ol', { class: 'est-top' }, items.map((i) => h('li', {},
    h('div', { class: 'est-top-linea' }, h('span', { text: i.nombre }), h('strong', { text: i.texto })),
    h('div', { class: 'est-top-barra' }, h('div', { style: `width:${Math.round((i.valor / max) * 100)}%` })))));
}

function rellenarDias(desde, hasta, porDia) {
  const mapa = new Map((porDia || []).map((d) => [String(d.dia).slice(0, 10), d]));
  const out = [];
  for (let d = desde; d <= hasta && out.length < 400; d = sumarDias(d, 1)) {
    const x = mapa.get(d);
    out.push({ dia: d, pedidos: x ? Number(x.pedidos) : 0, ventas: x ? Number(x.ventas) : 0 });
  }
  return out;
}

/* ---------- Vista ---------- */
export async function viewEstadisticas(ctx) {
  const { supabase, panel, h, fmt, toast, fail, S } = ctx;
  const hoy = hoyAR();
  const st = { preset: '30', ...rangoPreset('30', hoy) };

  const inpDesde = h('input', { type: 'date', id: 'est-desde', max: hoy, value: st.desde });
  const inpHasta = h('input', { type: 'date', id: 'est-hasta', max: hoy, value: st.hasta });
  const chips = PRESETS.map(([k, t]) => h('button', { class: 'chip', type: 'button', 'data-k': k, text: t, onclick: () => elegirPreset(k) }));
  const btnExcel = h('button', { class: 'btn sm', type: 'button', text: 'Exportar a Excel', onclick: () => exportar() });
  const cuerpo = h('div', { class: 'est-body' });

  const marcar = () => chips.forEach((c) => {
    const on = c.dataset.k === st.preset;
    c.classList.toggle('on', on);
    c.setAttribute('aria-pressed', String(on));
  });
  function elegirPreset(k) {
    st.preset = k;
    Object.assign(st, rangoPreset(k, hoy));
    inpDesde.value = st.desde;
    inpHasta.value = st.hasta;
    marcar();
    cargar();
  }
  function cambioFechas() {
    if (!inpDesde.value || !inpHasta.value) return;
    if (inpDesde.value > inpHasta.value) { toast('La fecha "desde" no puede ser posterior a "hasta"'); inpDesde.value = st.desde; inpHasta.value = st.hasta; return; }
    st.preset = '';
    st.desde = inpDesde.value;
    st.hasta = inpHasta.value;
    marcar();
    cargar();
  }
  inpDesde.addEventListener('change', cambioFechas);
  inpHasta.addEventListener('change', cambioFechas);

  panel.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', { text: 'Estadísticas' }), btnExcel),
    h('div', { class: 'est-controles' },
      h('div', { class: 'chips', role: 'group', 'aria-label': 'Período' }, chips),
      h('div', { class: 'est-fechas' },
        h('label', { for: 'est-desde' }, h('span', { text: 'Desde' }), inpDesde),
        h('label', { for: 'est-hasta' }, h('span', { text: 'Hasta' }), inpHasta))),
    cuerpo);
  marcar();

  async function cargar() {
    const rid = ++S.rid;
    cuerpo.replaceChildren(h('p', { class: 'muted', text: 'Cargando…' }));
    const { data, error } = await supabase.rpc('estadisticas', { p_desde: st.desde, p_hasta: st.hasta });
    if (rid !== S.rid) return;
    if (error || !data) {
      cuerpo.replaceChildren(fail('No pudimos cargar las estadísticas. Revisá que la base tenga la actualización 7.', cargar));
      return;
    }
    pintar(data);
  }

  function pintar(d) {
    const stat = (label, value, cls = '') => h('div', { class: `stat ${cls}` }, h('span', { text: label }), h('strong', { text: value }));
    const total = Math.max(1, Number(d.pedidos));
    const pct = (n) => `${Math.round((Number(n) / total) * 100)}%`;

    const dias = rellenarDias(d.desde, d.hasta, d.porDia);
    const paso = Math.max(1, Math.ceil(dias.length / 10));
    const grafDias = columnas(h, dias.map((x) => ({
      etq: diaCorto(x.dia), valor: x.ventas, tip: `${diaCorto(x.dia)}: ${fmt.format(x.ventas)} · ${x.pedidos} pedido${x.pedidos === 1 ? '' : 's'}`,
    })), { titulo: 'Ventas por día', paso });

    const horasMapa = new Map((d.porHora || []).map((x) => [Number(x.hora), Number(x.pedidos)]));
    const grafHoras = columnas(h, Array.from({ length: 24 }, (_, hh) => ({
      etq: String(hh).padStart(2, '0'), valor: horasMapa.get(hh) || 0, tip: `${String(hh).padStart(2, '0')} h: ${horasMapa.get(hh) || 0} pedidos`,
    })), { titulo: 'Pedidos por hora del día', paso: 3 });

    const tabla = h('table', { class: 'sumario' },
      h('caption', { class: 'sr', text: 'Ventas por día' }),
      h('thead', {}, h('tr', {}, ['Día', 'Pedidos', 'Ventas'].map((t) => h('th', { scope: 'col', text: t })))),
      h('tbody', {}, dias.filter((x) => x.pedidos > 0).map((x) => h('tr', {},
        h('th', { scope: 'row', text: diaCorto(x.dia) }), h('td', { text: String(x.pedidos) }), h('td', { text: fmt.format(x.ventas) })))));

    const grupos = (arr, clave, etiquetas) => (arr || []).map((x) => h('li', {},
      h('span', { text: etiquetas[x[clave]] || x[clave] }),
      h('strong', { text: `${x.pedidos} · ${pct(x.pedidos)} · ${fmt.format(Number(x.ventas))}` })));

    cuerpo.replaceChildren(
      h('div', { class: 'stats' },
        stat('Pedidos', String(d.pedidos)),
        stat('Ventas', fmt.format(Number(d.ventas)), 'hl'),
        stat('Cobrado', fmt.format(Number(d.cobrado)), 'hl'),
        stat('Ticket promedio', fmt.format(Number(d.ticketPromedio))),
        stat('Cancelados', String(d.cancelados))),
      ...(Number(d.pedidos) === 0
        ? [h('p', { class: 'empty', text: 'No hay pedidos en este período.' })]
        : [
          h('section', { class: 'est-card' }, h('h3', { text: 'Ventas por día' }), grafDias,
            h('details', {}, h('summary', { text: 'Ver datos en tabla' }), h('div', { class: 'scroll' }, tabla))),
          h('section', { class: 'est-card' }, h('h3', { text: 'Platos más vendidos' }),
            (d.topPlatos || []).length
              ? listaBarras(h, d.topPlatos.map((x) => ({ nombre: x.nombre, valor: Number(x.cantidad), texto: `${x.cantidad} u. · ${fmt.format(Number(x.monto))}` })))
              : h('p', { class: 'muted', text: 'Sin datos.' })),
          h('section', { class: 'est-card' }, h('h3', { text: 'Horas pico' }), grafHoras),
          h('div', { class: 'est-doble' },
            h('section', { class: 'est-card' }, h('h3', { text: 'Forma de pago' }), h('ul', { class: 'est-lista' }, grupos(d.porPago, 'metodo', PAGO_TXT))),
            h('section', { class: 'est-card' }, h('h3', { text: 'Delivery y retiro' }), h('ul', { class: 'est-lista' }, grupos(d.porEntrega, 'tipo', ENTREGA_TXT)))),
        ]),
      h('p', { class: 'muted', text: 'Ventas = pedidos no cancelados. Cobrado = los que registraste como pagados. Fechas en hora de Argentina.' }));
  }

  async function exportar() {
    btnExcel.disabled = true;
    const original = btnExcel.textContent;
    btnExcel.textContent = 'Generando…';
    try {
      const [filas, mod] = await Promise.all([traerPedidos(supabase, st.desde, st.hasta), import(XLSX_URL)]);
      const XLSX = mod.default ?? mod;
      const wb = construirLibro(XLSX, { filas, desde: st.desde, hasta: st.hasta, local: S.local?.nombre });
      XLSX.writeFile(wb, `pedidos_${S.local?.slug || 'carta'}_${st.desde}_a_${st.hasta}.xlsx`);
      toast(`Excel generado (${filas.length} pedido${filas.length === 1 ? '' : 's'})`);
    } catch {
      toast('No se pudo generar el Excel. Revisá tu conexión.');
    } finally {
      btnExcel.disabled = false;
      btnExcel.textContent = original;
    }
  }

  cargar();
}
