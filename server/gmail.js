// Enviar los correos de la app desde una cuenta de Gmail propia (configurable desde Administración → Ajustes).
//
// Dos formas:
//   • «Conectar con Google» (recomendada): usa la API de Gmail por HTTPS. Funciona en Render gratis,
//     que bloquea el envío de correo por SMTP. Hay que crear una vez unas credenciales en Google Cloud.
//   • «Contraseña de aplicación»: SMTP de Gmail. Más fácil, pero solo funciona donde el servidor
//     permite SMTP (tu ordenador, la app de escritorio o Render de pago).
//
// Límite de Gmail: unos 500 correos al día; de sobra para una app de uso privado.
// Las claves se guardan cifradas con APP_SECRET.
const crypto = require('crypto');
const express = require('express');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const store = require('./db');
const { db } = store;
const S = require('./security');

const SCOPES = 'https://www.googleapis.com/auth/gmail.send openid email';
const fromName = () => process.env.MAIL_FROM_NAME || 'Agenda de Gastos';
const cfg = () => db.mailGmail || null;
const configured = () => !!(cfg()?.email && (cfg().refreshTokenEnc || cfg().passEnc));

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const host = req.get('host');
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return `${local ? req.protocol : 'https'}://${host}`;
}
const redirectUri = (req) => `${publicBase(req)}/gmail-conectado`;

// ---------- Envío ----------
let token = null; // { value, exp }
async function accessToken(c) {
  if (token && token.exp > Date.now() + 60000) return token.value;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: c.clientId, client_secret: S.decrypt(c.clientSecretEnc),
      refresh_token: S.decrypt(c.refreshTokenEnc), grant_type: 'refresh_token',
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (j.error === 'invalid_grant') {
      c.error = 'Google ha retirado el permiso. Vuelve a pulsar «Conectar con Google» en Administración → Ajustes.';
      store.save();
    }
    throw new Error(`Gmail: ${j.error_description || j.error || r.status}`);
  }
  token = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.value;
}

const message = (c, { to, subject, html, text }) => ({ from: { name: fromName(), address: c.email }, to, subject, html, text });

async function send(msg) {
  const c = cfg();
  if (!configured()) throw new Error('Gmail no está configurado');
  if (c.method === 'password') {
    await smtpTransport(c.email, S.decrypt(c.passEnc)).sendMail(message(c, msg));
    return { sent: true };
  }
  const raw = await new MailComposer(message(c, msg)).compile().build();
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { authorization: `Bearer ${await accessToken(c)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ raw: raw.toString('base64url') }),
  });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) token = null;
    throw new Error(`Gmail ${r.status}: ${j.error?.message || 'error al enviar'}`);
  }
  if (c.error) { delete c.error; store.save(); }
  return { sent: true };
}

const smtpTransport = (user, pass) =>
  nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
  });

// ---------- Configuración desde Administración ----------
const router = express.Router();
const onlyAdmin = (req) => {
  if (!require('./auth').isAdmin(req.user) || !req.user.totp) throw new HttpError(403, 'Solo administradores con 2FA');
};
const audit = (req, action) => {
  db.adminLog.push({ id: store.id(), at: new Date().toISOString(), ip: S.clientIp(req), adminId: req.user.id, adminEmail: req.user.email, targetId: null, targetEmail: null, action, detail: '' });
};
const needKey = () => { if (!S.hasKey()) throw new HttpError(500, 'Falta APP_SECRET en el servidor: no se pueden guardar las claves cifradas.'); };
const view = (req) => {
  const c = cfg();
  return {
    configured: configured(), method: c?.method || null, email: c?.email || '', error: c?.error || null,
    clientId: c?.clientId || '', redirectUri: redirectUri(req), updatedAt: c?.updatedAt || null,
  };
};

router.get('/gmail', (req, res) => { onlyAdmin(req); res.json(view(req)); });

// Contraseña de aplicación (SMTP)
router.post('/gmail/password', h(async (req, res) => {
  onlyAdmin(req); needKey();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const pass = String(req.body?.password || '').replace(/\s+/g, '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Escribe la dirección de Gmail');
  if (pass.length !== 16) throw new HttpError(400, 'La contraseña de aplicación tiene 16 letras (Google la muestra en 4 grupos de 4)');
  try {
    await smtpTransport(email, pass).verify();
  } catch (e) {
    if (e.responseCode === 535 || e.code === 'EAUTH')
      throw new HttpError(400, 'Gmail ha rechazado el usuario o la contraseña de aplicación. Revisa que la copiaste bien y que la verificación en dos pasos de Google está activada.');
    throw new HttpError(400, 'Este servidor no puede conectar con Gmail por SMTP (Render gratis lo bloquea). Usa «Conectar con Google», que funciona en cualquier sitio.');
  }
  db.mailGmail = { method: 'password', email, passEnc: S.encrypt(pass), updatedAt: new Date().toISOString() };
  token = null;
  audit(req, `Correo de la app: Gmail ${email} (contraseña de aplicación)`);
  await store.save();
  res.json(view(req));
}));

// Conectar con Google (OAuth): paso 1, devuelve el enlace para dar permiso
const pending = new Map(); // state -> { userId, clientId, clientSecret, exp }
router.post('/gmail/oauth', h(async (req, res) => {
  onlyAdmin(req); needKey();
  const clientId = String(req.body?.clientId || '').trim();
  let clientSecret = String(req.body?.clientSecret || '').trim();
  if (!clientSecret && cfg()?.clientId === clientId && cfg()?.clientSecretEnc) clientSecret = S.decrypt(cfg().clientSecretEnc);
  if (!/\.apps\.googleusercontent\.com$/.test(clientId)) throw new HttpError(400, 'El ID de cliente termina en «.apps.googleusercontent.com». Cópialo de Google Cloud → Credenciales.');
  if (clientSecret.length < 10) throw new HttpError(400, 'Falta el secreto del cliente (Google Cloud → Credenciales → tu cliente OAuth).');
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  const state = crypto.randomBytes(24).toString('hex');
  pending.set(state, { userId: req.user.id, clientId, clientSecret, redirect: redirectUri(req), exp: Date.now() + 15 * 60000 });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri(req), response_type: 'code', scope: SCOPES,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  res.json({ url });
}));

// Paso 2: Google vuelve aquí con el código (ruta pública /gmail-conectado)
async function callback(req, res) {
  const back = (msg, ok) => res.redirect(`/#/admin?gmail=${ok ? 'ok' : 'error'}&msg=${encodeURIComponent(msg)}`);
  const p = pending.get(String(req.query.state || ''));
  pending.delete(String(req.query.state || ''));
  if (!p || p.exp < Date.now()) return back('El enlace ha caducado. Vuelve a pulsar «Conectar con Google».');
  if (req.query.error) return back(req.query.error === 'access_denied' ? 'No diste permiso en Google.' : `Google: ${req.query.error}`);
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: String(req.query.code || ''), client_id: p.clientId, client_secret: p.clientSecret, redirect_uri: p.redirect, grant_type: 'authorization_code' }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error_description || j.error || r.status);
    if (!j.refresh_token) throw new Error('Google no ha dado acceso permanente. Quita el permiso en myaccount.google.com/permissions y vuelve a conectar.');
    if (!String(j.scope || '').includes('gmail.send')) throw new Error('Marca la casilla «Enviar correo electrónico en tu nombre» al dar permiso.');
    const claims = JSON.parse(Buffer.from(String(j.id_token || '').split('.')[1] || '', 'base64url').toString() || '{}');
    if (!claims.email) throw new Error('No se pudo saber qué cuenta de Gmail es');
    db.mailGmail = {
      method: 'oauth', email: claims.email, clientId: p.clientId, clientSecretEnc: S.encrypt(p.clientSecret),
      refreshTokenEnc: S.encrypt(j.refresh_token), updatedAt: new Date().toISOString(),
    };
    token = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    const admin = db.users.find((u) => u.id === p.userId);
    db.adminLog.push({ id: store.id(), at: new Date().toISOString(), ip: S.clientIp(req), adminId: p.userId, adminEmail: admin?.email || '', targetId: null, targetEmail: null, action: `Correo de la app: Gmail ${claims.email} (conectado con Google)`, detail: '' });
    await store.save();
    back(`Gmail conectado: los correos saldrán desde ${claims.email}`, true);
  } catch (e) {
    back(`No se pudo conectar: ${e.message}`);
  }
}

router.delete('/gmail', h(async (req, res) => {
  onlyAdmin(req);
  delete db.mailGmail;
  token = null;
  audit(req, 'Correo de la app: Gmail desconectado');
  await store.save();
  res.json(view(req));
}));

module.exports = { configured, send, router, callback, email: () => cfg()?.email || '' };
