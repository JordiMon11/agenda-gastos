// Service worker: permite instalar la app y usarla SIN CONEXIÓN.
//  • La app (pantallas, estilos, iconos) se guarda en el dispositivo.
//  • Los datos (/api) van siempre a la red primero; se guarda una copia y, si no hay conexión,
//    se enseña la última copia (con la cabecera X-Sin-Conexion para que la app lo indique).
//  • Lo que se apunta sin conexión lo guarda la propia app y lo envía al volver (ver app.js).
const CACHE = 'agenda-gastos-v14';
const API_CACHE = 'agenda-api-v2'; // v2: se descarta la copia anterior, que podía incluir datos de administración
const SHELL = [
  '/', '/styles.css', '/app.js', '/plan.js', '/receipt.js', '/importar.js', '/dinero.js', '/theme.js', '/icons.js',
  '/vendor/chart.umd.js', '/fonts/inter-latin-standard-normal.woff2', '/manifest.webmanifest',
  '/icons/icon-192.png', '/icons/logo-96.png', '/icons/favicon-32.png',
];
// Datos que NO se guardan nunca en el dispositivo
// (seguridad, sesiones, administración, exportaciones completas, bancos y fotos de tickets)
const NO_CACHE = /^\/api\/(auth|cron|ci|admin|2fa|me\/(password|export)|sessions|security-log|imports|banks|receipts\/[^/]+\/image)/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== API_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const offlineJson = (msg) =>
  new Response(JSON.stringify({ error: msg, code: 'offline' }), { status: 503, headers: { 'Content-Type': 'application/json', 'X-Sin-Conexion': '1' } });

async function apiNetworkFirst(req) {
  const cache = await caches.open(API_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok && (res.headers.get('content-type') || '').includes('json')) cache.put(req, res.clone());
    return res;
  } catch {
    const hit = await cache.match(req);
    if (!hit) return offlineJson('Sin conexión: estos datos aún no se habían guardado en el dispositivo.');
    const headers = new Headers(hit.headers);
    headers.set('X-Sin-Conexion', '1');
    return new Response(await hit.blob(), { status: hit.status, headers });
  }
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api')) {
    if (NO_CACHE.test(url.pathname)) return;
    e.respondWith(apiNetworkFirst(e.request));
    return;
  }
  // Pantallas y archivos: red primero (siempre la última versión) y copia si no hay conexión
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: e.request.mode === 'navigate' }).then((r) => r || (e.request.mode === 'navigate' ? caches.match('/') : undefined)))
  );
});

// Al cerrar sesión la app pide borrar los datos guardados en el dispositivo
self.addEventListener('message', (e) => {
  if (e.data === 'borrar-datos') e.waitUntil(caches.delete(API_CACHE));
});
