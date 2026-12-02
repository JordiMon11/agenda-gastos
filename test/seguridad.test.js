// Protecciones de seguridad: CSRF, cuerpos comprimidos, cabeceras, contraseñas y sesiones inactivas
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-seg-'));
process.env.APP_SECRET = 'clave-de-pruebas';
for (const k of ['DATABASE_URL', 'BREVO_API_KEY', 'SMTP_HOST', 'MAIL_DIRECT']) delete process.env[k];

const S = require('../server/security');
let server, base, cookie = '';
const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'agenda' };
const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
  const r = await fetch(base + '/api' + p, { method, headers: { ...H, ...(cookie ? { Cookie: cookie } : {}), ...headers }, body });
  const sc = r.headers.get('set-cookie');
  if (sc && /sid=[^;]+/.test(sc)) cookie = /sid=[^;]*/.exec(sc)[0];
  return r;
};

before(async () => {
  server = await require('../server/index').start(0);
  base = `http://127.0.0.1:${server.address().port}`;
  await call('/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Sara', email: 'sara@prueba.test', password: 'Clave-segura-91' }) });
});
after(() => { server?.close(); setTimeout(() => process.exit(0), 50); });

test('otra web no puede modificar datos (CSRF) aunque lleve la cookie', async () => {
  let r = await call('/expenses', { method: 'POST', body: JSON.stringify({ name: 'x', amount: 1 }), headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(r.status, 403);
  r = await call('/expenses', { method: 'POST', body: JSON.stringify({ name: 'x', amount: 1 }), headers: { 'X-Requested-With': '' } });
  assert.equal(r.status, 403);
  r = await call('/expenses', { method: 'POST', body: JSON.stringify({ name: 'x', amount: 1 }), headers: { Origin: 'https://atacante.example' } });
  assert.equal(r.status, 403);
});

test('no se aceptan cuerpos comprimidos (bombas de descompresión, fallos de Brotli)', async () => {
  for (const [enc, data] of [['br', zlib.brotliCompressSync('{"name":"x","amount":1}')], ['gzip', zlib.gzipSync('{"name":"x","amount":1}')]]) {
    const r = await call('/expenses', { method: 'POST', body: data, headers: { 'Content-Encoding': enc } });
    assert.equal(r.status, 415, enc);
  }
});

test('cabeceras de seguridad en todas las respuestas', async () => {
  const r = await fetch(base + '/');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-permitted-cross-domain-policies'), 'none');
  assert.equal(r.headers.get('x-powered-by'), null);
  const api = await call('/me');
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('contraseñas: método fuerte (scrypt 2^17) y las antiguas se mejoran al entrar', async () => {
  const db = require('../server/db').db;
  const u = db.users.find((x) => x.email === 'sara@prueba.test');
  assert.ok(u.salt.startsWith('s2$'), 'las cuentas nuevas usan el método fuerte');
  // Simula una cuenta antigua (método v1) y comprueba que al entrar se vuelve a proteger
  const old = S.hashPassword('Clave-segura-91', 'abcdef0123456789abcdef0123456789');
  Object.assign(u, { salt: old.salt, passHash: old.hash });
  const r = await call('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'sara@prueba.test', password: 'Clave-segura-91' }) });
  assert.equal(r.status, 200);
  assert.ok(u.salt.startsWith('s2$'));
  assert.ok(S.verifyPassword('Clave-segura-91', u.salt, u.passHash));
  const bad = await call('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'sara@prueba.test', password: 'x'.repeat(5000) }) });
  assert.equal(bad.status, 401, 'una contraseña gigante se rechaza sin calcular nada');
});

test('una sesión sin usar 14 días caduca y la cookie mal formada no rompe nada', async () => {
  assert.equal((await call('/me')).status, 200);
  const db = require('../server/db').db;
  for (const s of db.sessions) s.lastSeen = Date.now() - 15 * 86400000;
  assert.equal((await call('/me')).status, 401);
  const r = await fetch(base + '/api/me', { headers: { Cookie: 'sid=%E0%A4%A' } });
  assert.equal(r.status, 401);
});

test('la descarga completa de datos queda registrada', async () => {
  await call('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'sara@prueba.test', password: 'Clave-segura-91' }) });
  assert.equal((await call('/me/export')).status, 200);
  const log = await (await call('/security-log')).json();
  assert.ok(JSON.stringify(log).includes('data_export') || JSON.stringify(log).includes('Copia completa'));
});
