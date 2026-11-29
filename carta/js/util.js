// Normaliza un teléfono argentino a formato WhatsApp: 549 + característica + número (sin 0 ni 15).
export function waNumber(raw) {
  let d = String(raw).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('54')) {
    d = d.slice(2);
    if (d.startsWith('9') && d.length === 11) return `54${d}`;
  }
  if (d.startsWith('0')) d = d.slice(1);
  if (d.length === 12) {
    for (const k of [2, 3, 4]) {
      if (d.slice(k, k + 2) === '15') { d = d.slice(0, k) + d.slice(k + 2); break; }
    }
  }
  return d.length === 10 ? `549${d}` : d;
}
