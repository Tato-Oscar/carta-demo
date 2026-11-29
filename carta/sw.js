// Service Worker liviano para instalar el panel como app (PWA) y abrir pedidos al tocar notificaciones.
const CACHE = 'panel-carta-v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Network-first solo para recursos estáticos del mismo origen; nunca intercepta Supabase ni mutaciones.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req)),
  );
});

// Al tocar una notificación del sistema, trae al frente la ventana del panel y abre Pedidos.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  const targetUrl = data.url || './admin.html';

  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const panelClient = list.find((c) => c.url === targetUrl || c.url.includes('admin')) || list[0];
      if (panelClient) {
        panelClient.postMessage({ type: 'abrir-pedidos', pedidoId: data.pedidoId });
        return panelClient.focus();
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
