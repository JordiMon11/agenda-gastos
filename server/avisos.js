// Administración ampliada: avisos/noticias con fechas, modo mantenimiento e invitaciones.
//
// • Avisos: varios a la vez; cada uno con tipo, público (todos o solo usuarios dentro de la app),
//   fecha de inicio y de fin (caducan solos), se pueden pausar, editar, borrar uno a uno, borrar
//   los caducados o los anteriores a una fecha, y borrarse solos N días después de caducar.
//   Opcionalmente también se envían por correo a todos los usuarios.
// • Mantenimiento: solo los administradores pueden usar la app; el resto ve un mensaje.
// • Invitaciones: enlaces de un solo uso (opcionalmente para un correo concreto) que permiten
//   registrarse aunque los registros estén cerrados.
const crypto = require('crypto');
const express = require('express');
const store = require('./db');
const { db } = store;
const S = require('./security');
const mailer = require('./mailer');

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const nowIso = () => new Date().toISOString();
const TYPES = ['info', 'warn', 'ok'];
const AUDIENCES = ['todos', 'usuarios'];
const DAY = 86400000;

function ensure() {
  if (!Array.isArray(db.announcements)) db.announcements = [];
  if (!Array.isArray(db.invites)) db.invites = [];
  // El antiguo «aviso único» pasa a ser un aviso más
  if (db.settings?.banner) {
    db.announcements.push({
      id: store.id(), text: db.settings.banner, type: db.settings.bannerType || 'info', audience: 'todos',
      startsAt: nowIso(), endsAt: null, enabled: true, dismissible: false, createdAt: nowIso(), createdBy: null,
    });
    db.settings.banner = '';
    store.save();
  }
}

// ---------- Avisos ----------
function status(a, now = Date.now()) {
  if (!a.enabled) return 'pausado';
  if (a.endsAt && Date.parse(a.endsAt) <= now) return 'caducado';
  if (a.startsAt && Date.parse(a.startsAt) > now) return 'programado';
  return 'activo';
}
function purgeExpired() {
  const days = Number(db.settings?.autoDeleteDays || 0);
  if (!days || !db.announcements?.length) return;
  const limit = Date.now() - days * DAY;
  const before = db.announcements.length;
  db.announcements = db.announcements.filter((a) => !(a.endsAt && Date.parse(a.endsAt) < limit));
  if (db.announcements.length !== before) store.save();
}
// Avisos visibles ahora: en la pantalla de acceso (loggedIn=false) solo los de «todos»
function active(loggedIn) {
  ensure();
  purgeExpired();
  return db.announcements
    .filter((a) => status(a) === 'activo' && (loggedIn || a.audience === 'todos'))
    .sort((a, b) => (b.type === 'warn') - (a.type === 'warn') || String(b.startsAt).localeCompare(String(a.startsAt))) // los importantes primero
    .map((a) => ({ id: a.id, text: a.text, type: a.type, dismissible: !!a.dismissible }));
}

function parseDate(v, field) {
  if (v === null || v === undefined || v === '') return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, `La fecha de ${field} no es válida`);
  return new Date(t).toISOString();
}
function readAnnouncement(b, prev = {}) {
  const text = String(b.text ?? prev.text ?? '').trim().slice(0, 500);
  if (!text) throw new HttpError(400, 'Escribe el texto del aviso');
  const startsAt = b.startsAt === undefined ? prev.startsAt || nowIso() : parseDate(b.startsAt, 'inicio') || nowIso();
  const endsAt = b.endsAt === undefined ? prev.endsAt ?? null : parseDate(b.endsAt, 'fin');
  if (endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) throw new HttpError(400, 'La fecha de fin debe ser posterior a la de inicio');
  return {
    text,
    type: TYPES.includes(b.type) ? b.type : prev.type || 'info',
    audience: AUDIENCES.includes(b.audience) ? b.audience : prev.audience || 'todos',
    startsAt, endsAt,
    enabled: b.enabled === undefined ? prev.enabled !== false : !!b.enabled,
    dismissible: b.dismissible === undefined ? !!prev.dismissible : !!b.dismissible,
  };
}
const view = (a) => ({ ...a, status: status(a) });

async function emailEveryone(a) {
  const users = db.users.filter((u) => !u.blocked && u.email);
  let sent = 0;
  for (const u of users) {
    try { await mailer.send(mailer.announcementEmail(u, a)); sent++; } catch (e) { console.error('[aviso por correo]', u.email, e.message); }
  }
  return sent;
}

// Mete el aviso en la campana de todos al momento (si no, entra en su próxima consulta)
function notifyAll() {
  try {
    const I = require('./insights');
    for (const u of db.users.filter((x) => !x.blocked)) I.refreshNotifications(u);
  } catch (e) { console.error('[avisos] campana', e.message); }
}

// ---------- Invitaciones ----------
const inviteStatus = (i, now = Date.now()) =>
  i.usedAt ? 'usada' : i.revokedAt ? 'anulada' : Date.parse(i.expiresAt) <= now ? 'caducada' : 'pendiente';
function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const host = req.get('host');
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return `${local ? req.protocol : 'https'}://${host}`;
}
function findInvite(token) {
  ensure();
  const hash = S.sha256(String(token || ''));
  return db.invites.find((i) => i.hash === hash) || null;
}
// Lo usa el registro: devuelve la invitación válida para ese correo o lanza un error claro
function checkInvite(token, email) {
  const i = findInvite(token);
  if (!i) throw new HttpError(400, 'La invitación no es válida');
  const st = inviteStatus(i);
  if (st === 'usada') throw new HttpError(400, 'Esta invitación ya se ha usado');
  if (st === 'anulada') throw new HttpError(400, 'Esta invitación ha sido anulada');
  if (st === 'caducada') throw new HttpError(400, 'Esta invitación ha caducado. Pide una nueva al administrador.');
  if (i.email && i.email !== email) throw new HttpError(400, `Esta invitación es para ${i.email}`);
  return i;
}
function useInvite(i, user) {
  i.usedAt = nowIso();
  i.usedBy = user.id;
  i.usedEmail = user.email;
}
const inviteView = (i) => ({
  id: i.id, email: i.email || '', note: i.note || '', createdAt: i.createdAt, expiresAt: i.expiresAt,
  usedAt: i.usedAt || null, usedEmail: i.usedEmail || '', status: inviteStatus(i),
});

// ---------- Mantenimiento ----------
const maintenance = () => (db.settings?.maintenance?.on ? { on: true, message: db.settings.maintenance.message || '' } : { on: false, message: '' });
// Middleware (después de iniciar sesión): bloquea a quien no sea administrador
function maintenanceGuard(req, res, next) {
  const m = maintenance();
  if (!m.on || require('./auth').isAdmin(req.user)) return next();
  if (req.path === '/auth/logout') return next();
  res.status(503).json({ error: m.message || 'La aplicación está en mantenimiento. Vuelve a intentarlo en un rato.', code: 'maintenance' });
}

// ---------- Rutas de administración (se montan bajo /api/admin, que ya exige admin + 2FA) ----------
const router = express.Router();
const audit = (req, action, detail = '') => {
  db.adminLog.push({ id: store.id(), at: nowIso(), ip: S.clientIp(req), adminId: req.user.id, adminEmail: req.user.email, targetId: null, targetEmail: null, action, detail });
  if (db.adminLog.length > 500) db.adminLog.splice(0, db.adminLog.length - 500);
};
const short = (t) => (t.length > 60 ? t.slice(0, 57) + '…' : t);

router.get('/announcements', (req, res) => {
  ensure();
  purgeExpired();
  res.json({
    items: [...db.announcements].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(view),
    autoDeleteDays: Number(db.settings.autoDeleteDays || 0),
  });
});
router.post('/announcements', h(async (req, res) => {
  ensure();
  const a = { id: store.id(), ...readAnnouncement(req.body || {}), createdAt: nowIso(), createdBy: req.user.id };
  db.announcements.push(a);
  notifyAll();
  let emailed = 0;
  if (req.body?.email) {
    emailed = await emailEveryone(a);
    a.emailedAt = nowIso();
    a.emailedCount = emailed;
  }
  audit(req, 'Aviso publicado', `«${short(a.text)}»${emailed ? ` · enviado por correo a ${emailed}` : ''}`);
  await store.save();
  res.json({ item: view(a), emailed });
}));
router.put('/announcements/:id', h(async (req, res) => {
  ensure();
  const a = db.announcements.find((x) => x.id === req.params.id);
  if (!a) throw new HttpError(404, 'Ese aviso ya no existe');
  Object.assign(a, readAnnouncement(req.body || {}, a), { updatedAt: nowIso() });
  audit(req, req.body && Object.keys(req.body).length === 1 && 'enabled' in req.body ? (a.enabled ? 'Aviso reactivado' : 'Aviso pausado') : 'Aviso editado', `«${short(a.text)}»`);
  await store.save();
  res.json({ item: view(a) });
}));
router.delete('/announcements/:id', h(async (req, res) => {
  ensure();
  const a = db.announcements.find((x) => x.id === req.params.id);
  if (!a) throw new HttpError(404, 'Ese aviso ya no existe');
  db.announcements = db.announcements.filter((x) => x !== a);
  audit(req, 'Aviso eliminado', `«${short(a.text)}»`);
  await store.save();
  res.json({ ok: true });
}));
// Borrado en bloque: { mode: 'caducados' | 'antes', date: 'AAAA-MM-DD' } o { mode: 'todos' }
router.post('/announcements/bulk-delete', h(async (req, res) => {
  ensure();
  const { mode, date } = req.body || {};
  let keep;
  if (mode === 'caducados') keep = (a) => status(a) !== 'caducado';
  else if (mode === 'todos') keep = () => false;
  else if (mode === 'antes') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new HttpError(400, 'Elige una fecha');
    const limit = Date.parse(date + 'T00:00:00');
    keep = (a) => Date.parse(a.createdAt) >= limit;
  } else throw new HttpError(400, 'Opción no válida');
  const before = db.announcements.length;
  db.announcements = db.announcements.filter(keep);
  const removed = before - db.announcements.length;
  audit(req, 'Avisos eliminados en bloque', `${removed} · ${mode === 'antes' ? 'creados antes del ' + date : mode}`);
  await store.save();
  res.json({ removed });
}));
router.put('/announcements-settings', h(async (req, res) => {
  const days = Math.max(0, Math.min(365, Math.round(Number(req.body?.autoDeleteDays) || 0)));
  db.settings = { ...db.settings, autoDeleteDays: days };
  audit(req, 'Borrado automático de avisos', days ? `${days} días después de caducar` : 'desactivado');
  purgeExpired();
  await store.save();
  res.json({ autoDeleteDays: days });
}));

router.get('/maintenance', (req, res) => res.json(maintenance()));
router.put('/maintenance', h(async (req, res) => {
  const on = !!req.body?.on;
  const message = String(req.body?.message ?? db.settings.maintenance?.message ?? '').trim().slice(0, 300);
  db.settings = { ...db.settings, maintenance: { on, message, since: on ? db.settings.maintenance?.since || nowIso() : null } };
  // Al activarlo se cierran las sesiones de quien no es administrador para que no se queden a medias
  if (on) {
    const A = require('./auth');
    const admins = new Set(db.users.filter(A.isAdmin).map((u) => u.id));
    db.sessions = db.sessions.filter((s) => admins.has(s.userId));
  }
  audit(req, on ? 'Modo mantenimiento ACTIVADO' : 'Modo mantenimiento desactivado', message);
  await store.save();
  res.json(maintenance());
}));

router.get('/invites', (req, res) => {
  ensure();
  res.json([...db.invites].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(inviteView));
});
router.post('/invites', h(async (req, res) => {
  ensure();
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new HttpError(400, 'El correo no es válido');
  if (email && db.users.some((u) => u.email === email)) throw new HttpError(409, 'Ya existe una cuenta con ese correo');
  const days = [1, 3, 7, 14, 30].includes(Number(req.body?.days)) ? Number(req.body.days) : 7;
  const token = crypto.randomBytes(24).toString('base64url');
  const i = {
    id: store.id(), hash: S.sha256(token), email, note: String(req.body?.note || '').trim().slice(0, 80),
    createdAt: nowIso(), createdBy: req.user.id, expiresAt: new Date(Date.now() + days * DAY).toISOString(),
  };
  db.invites.push(i);
  const link = `${publicBase(req)}/#/invitacion/${token}`;
  let emailed = false;
  if (email && req.body?.send !== false) {
    try { await mailer.send(mailer.inviteEmail(email, req.user, link, i.expiresAt)); emailed = true; } catch (e) { console.error('[invitación]', e.message); }
  }
  audit(req, 'Invitación creada', `${email || 'enlace abierto'} · ${days} días${emailed ? ' · enviada por correo' : ''}`);
  await store.save();
  res.json({ item: inviteView(i), link, emailed });
}));
router.post('/invites/:id/revoke', h(async (req, res) => {
  ensure();
  const i = db.invites.find((x) => x.id === req.params.id);
  if (!i) throw new HttpError(404, 'Esa invitación ya no existe');
  if (!i.usedAt) i.revokedAt = nowIso();
  audit(req, 'Invitación anulada', i.email || 'enlace abierto');
  await store.save();
  res.json({ item: inviteView(i) });
}));
router.delete('/invites/:id', h(async (req, res) => {
  ensure();
  db.invites = db.invites.filter((x) => x.id !== req.params.id);
  await store.save();
  res.json({ ok: true });
}));

// Ruta pública: comprobar una invitación antes de registrarse
const publicRouter = express.Router();
publicRouter.get('/invites/check', (req, res) => {
  const i = findInvite(req.query.token);
  const st = i ? inviteStatus(i) : 'no válida';
  res.json({ valid: st === 'pendiente', status: st, email: st === 'pendiente' ? i.email || '' : '' });
});

module.exports = { ensure, active, maintenance, maintenanceGuard, checkInvite, useInvite, router, publicRouter, status, inviteStatus };
