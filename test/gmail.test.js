// Pruebas de «Correo de la app con Gmail» simulando las respuestas de Google
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-gmail-'));
process.env.APP_SECRET = 'clave-de-pruebas';
delete process.env.DATABASE_URL;
delete process.env.BREVO_API_KEY;
delete process.env.SMTP_HOST;
delete process.env.MAIL_DIRECT;

const express = require('express');
const store = require('../server/db');
const gmail = require('../server/gmail');
const mailer = require('../server/mailer');

const admin = { id: 'adm', email: 'admin@prueba.test', isAdmin: true, totp: 'x' };
const calls = [];
const realFetch = globalThis.fetch;
let server, base;

before(async () => {
  await store.init();
  store.db.users.push(admin);
  process.env.ADMIN_EMAILS = admin.email;
  const app = express();
  app.use(express.json());
  app.get('/gmail-conectado', (req, res, next) => gmail.callback(req, res).catch(next));
  app.use((req, res, next) => { req.user = admin; next(); });
  app.use('/api/admin', gmail.router);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  // Google simulado: solo se interceptan sus direcciones
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!/googleapis\.com/.test(u)) return realFetch(url, opts);
    calls.push({ url: u, opts });
    const body = String(opts.body || '');
    if (u.includes('oauth2.googleapis.com/token') && body.includes('authorization_code')) {
      const idToken = ['x', Buffer.from(JSON.stringify({ email: 'miagenda@gmail.com' })).toString('base64url'), 'y'].join('.');
      return Response.json({ access_token: 'acc-1', refresh_token: 'ref-1', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.send openid email', id_token: idToken });
    }
    if (u.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'acc-2', expires_in: 3600 });
    if (u.includes('/messages/send')) return Response.json({ id: 'm1' });
    return new Response('{}', { status: 404 });
  };
});
after(() => { globalThis.fetch = realFetch; server?.close(); });

const api = async (p, opts = {}) => {
  const r = await realFetch(base + p, { headers: { 'content-type': 'application/json' }, ...opts, body: opts.body && JSON.stringify(opts.body) });
  return { status: r.status, data: await r.json() };
};

test('conectar con Google: valida datos, da el enlace y guarda la cuenta cifrada', async () => {
  let r = await api('/api/admin/gmail/oauth', { method: 'POST', body: { clientId: 'malo', clientSecret: 'x' } });
  assert.equal(r.status, 400);
  r = await api('/api/admin/gmail/oauth', { method: 'POST', body: { clientId: '123-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secreto' } });
  assert.equal(r.status, 200);
  const url = new URL(r.data.url);
  assert.equal(url.hostname, 'accounts.google.com');
  assert.match(url.searchParams.get('scope'), /gmail\.send/);
  assert.equal(url.searchParams.get('redirect_uri'), `${base}/gmail-conectado`);

  // un «state» inventado no sirve
  let back = await realFetch(`${base}/gmail-conectado?state=falso&code=abc`, { redirect: 'manual' });
  assert.match(back.headers.get('location'), /gmail=error/);

  back = await realFetch(`${base}/gmail-conectado?state=${url.searchParams.get('state')}&code=abc`, { redirect: 'manual' });
  assert.match(back.headers.get('location'), /gmail=ok/);
  const saved = store.db.mailGmail;
  assert.equal(saved.email, 'miagenda@gmail.com');
  assert.ok(!JSON.stringify(saved).includes('ref-1'), 'el permiso se guarda cifrado');
  assert.ok(!JSON.stringify(saved).includes('GOCSPX-secreto'), 'el secreto se guarda cifrado');

  r = await api('/api/admin/gmail');
  assert.equal(r.data.configured, true);
  assert.equal(r.data.email, 'miagenda@gmail.com');
  assert.ok(!JSON.stringify(r.data).includes('Enc'), 'no se devuelven las claves');
});

test('los correos de la app salen por la API de Gmail', async () => {
  assert.equal(mailer.mode(), 'gmail');
  calls.length = 0;
  const r = await mailer.send({ to: 'ana@prueba.test', subject: 'Hola Ana', html: '<p>Prueba</p>' });
  assert.equal(r.sent, true);
  const sendCall = calls.find((c) => c.url.includes('/messages/send'));
  assert.ok(sendCall);
  assert.equal(sendCall.opts.headers.authorization, 'Bearer acc-1');
  const raw = Buffer.from(JSON.parse(sendCall.opts.body).raw, 'base64url').toString();
  assert.match(raw, /To: ana@prueba\.test/);
  assert.match(raw, /From: .*miagenda@gmail\.com/);
  assert.match(raw, /Subject: Hola Ana/);
});

test('contraseña de aplicación: valida la longitud; desconectar vuelve al modo anterior', async () => {
  const r = await api('/api/admin/gmail/password', { method: 'POST', body: { email: 'x@gmail.com', password: 'corta' } });
  assert.equal(r.status, 400);
  await api('/api/admin/gmail', { method: 'DELETE' });
  assert.equal(store.db.mailGmail, undefined);
  assert.equal(mailer.mode(), 'simulado');
});
