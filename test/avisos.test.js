// Pruebas de administración: avisos con fechas, invitaciones y modo mantenimiento
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-avisos-'));
process.env.APP_SECRET = 'clave-de-pruebas';
for (const k of ['DATABASE_URL', 'ANTHROPIC_API_KEY', 'BREVO_API_KEY', 'SMTP_HOST', 'MAIL_DIRECT']) delete process.env[k];

let server, base, ADM, USR;
function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const r = await fetch(base + '/api' + p, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'agenda', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc && /sid=[^;]+/.test(sc)) cookie = /sid=[^;]*/.exec(sc)[0];
    const data = await r.json().catch(() => null);
    return { status: r.status, data };
  };
}
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const ahead = (h) => new Date(Date.now() + h * 3600e3).toISOString();

before(async () => {
  const { start } = require('../server/index');
  server = await start(0);
  base = `http://127.0.0.1:${server.address().port}`;
  ADM = client();
  USR = client();
  await ADM('/auth/register', { method: 'POST', body: { name: 'Admin', email: 'admin@prueba.test', password: 'Clave-segura-91' } });
  await USR('/auth/register', { method: 'POST', body: { name: 'Usu', email: 'usu@prueba.test', password: 'Otra-clave-segura-72' } });
  // la administración exige 2FA: se marca directamente en la base de datos de pruebas
  require('../server/db').db.users.find((u) => u.email === 'admin@prueba.test').totp = 'x';
});
after(() => { server?.close(); setTimeout(() => process.exit(0), 50); });

test('avisos: público, solo usuarios, programado, caducado y pausado', async () => {
  const mk = async (body) => (await ADM('/admin/announcements', { method: 'POST', body })).data.item;
  const pub = await mk({ text: 'Para todos', type: 'info' });
  const inApp = await mk({ text: 'Solo dentro', audience: 'usuarios', dismissible: true });
  const later = await mk({ text: 'Mañana', startsAt: ahead(24) });
  const old = await mk({ text: 'Ya pasó', startsAt: ago(48), endsAt: ago(1) });
  assert.equal(later.status, 'programado');
  assert.equal(old.status, 'caducado');

  const cfg = (await USR('/public-config')).data;
  assert.deepEqual(cfg.announcements.map((a) => a.text), ['Para todos']);
  const mine = (await USR('/announcements')).data.map((a) => a.text).sort();
  assert.deepEqual(mine, ['Para todos', 'Solo dentro']);
  assert.equal((await USR('/announcements')).data.find((a) => a.id === inApp.id).dismissible, true);

  await ADM('/admin/announcements/' + pub.id, { method: 'PUT', body: { enabled: false } });
  assert.equal((await USR('/public-config')).data.announcements.length, 0, 'pausado no se ve');

  const bad = await ADM('/admin/announcements', { method: 'POST', body: { text: 'x', startsAt: ahead(2), endsAt: ahead(1) } });
  assert.equal(bad.status, 400);
  assert.equal((await USR('/admin/announcements')).status, 403, 'un usuario normal no puede gestionarlos');
});

test('avisos: borrar caducados, por fecha, todos y borrado automático', async () => {
  let r = await ADM('/admin/announcements/bulk-delete', { method: 'POST', body: { mode: 'caducados' } });
  assert.equal(r.data.removed, 1);
  await ADM('/admin/announcements', { method: 'POST', body: { text: 'Caduca', startsAt: ago(100), endsAt: ago(50) } });
  r = await ADM('/admin/announcements-settings', { method: 'PUT', body: { autoDeleteDays: 1 } });
  assert.equal(r.data.autoDeleteDays, 1);
  let list = (await ADM('/admin/announcements')).data.items;
  assert.ok(!list.some((a) => a.text === 'Caduca'), 'se borra solo pasado el plazo');
  const tomorrow = new Date(Date.now() + 86400e3).toISOString().slice(0, 10);
  r = await ADM('/admin/announcements/bulk-delete', { method: 'POST', body: { mode: 'antes', date: tomorrow } });
  assert.equal(r.data.removed, list.length);
  await ADM('/admin/announcements', { method: 'POST', body: { text: 'Uno más' } });
  r = await ADM('/admin/announcements/bulk-delete', { method: 'POST', body: { mode: 'todos' } });
  assert.equal(r.data.removed, 1);
  const one = (await ADM('/admin/announcements', { method: 'POST', body: { text: 'Borrar uno' } })).data.item;
  assert.equal((await ADM('/admin/announcements/' + one.id, { method: 'DELETE' })).status, 200);
  assert.equal((await ADM('/admin/announcements')).data.items.length, 0);
});

test('invitaciones: registro cerrado, correo concreto y un solo uso', async () => {
  await ADM('/admin/settings', { method: 'PUT', body: { registrationOpen: false } });
  const NEW = client();
  const body = { name: 'Nueva', email: 'nueva@prueba.test', password: 'Pino-Rojo-segura-55' };
  assert.equal((await NEW('/auth/register', { method: 'POST', body })).status, 403);

  const inv = (await ADM('/admin/invites', { method: 'POST', body: { email: 'nueva@prueba.test', days: 7 } })).data;
  const token = inv.link.split('/invitacion/')[1];
  assert.equal((await NEW('/invites/check?token=' + token)).data.valid, true);
  let r = await NEW('/auth/register', { method: 'POST', body: { ...body, email: 'otra@prueba.test', invite: token } });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /es para nueva@prueba\.test/);
  r = await NEW('/auth/register', { method: 'POST', body: { ...body, invite: token } });
  assert.equal(r.status, 200);
  // (el registro está limitado a 5 por conexión y hora, así que el resto se comprueba sin registrar)
  assert.equal((await client()('/invites/check?token=' + token)).data.status, 'usada');
  const listed = (await ADM('/admin/invites')).data;
  assert.equal(listed[0].status, 'usada');
  assert.ok(!JSON.stringify(listed).includes(token), 'el enlace no se guarda en claro');

  const open = (await ADM('/admin/invites', { method: 'POST', body: { days: 1 } })).data;
  await ADM(`/admin/invites/${open.item.id}/revoke`, { method: 'POST' });
  assert.equal((await client()('/invites/check?token=' + open.link.split('/invitacion/')[1])).data.status, 'anulada');
  assert.equal((await client()('/invites/check?token=inventado')).data.valid, false);
  await ADM('/admin/settings', { method: 'PUT', body: { registrationOpen: true } });
});

test('modo mantenimiento: solo entran los administradores', async () => {
  await ADM('/admin/maintenance', { method: 'PUT', body: { on: true, message: 'Volvemos en 10 minutos' } });
  const r = await USR('/me');
  assert.ok([401, 503].includes(r.status), 'la sesión del usuario se cierra o queda bloqueada');
  const USR2 = client();
  await USR2('/auth/login', { method: 'POST', body: { email: 'usu@prueba.test', password: 'Otra-clave-segura-72' } });
  const blocked = await USR2('/me');
  assert.equal(blocked.status, 503);
  assert.equal(blocked.data.code, 'maintenance');
  assert.equal(blocked.data.error, 'Volvemos en 10 minutos');
  assert.equal((await ADM('/me')).status, 200, 'el administrador sigue dentro');
  assert.equal((await USR2('/public-config')).data.maintenance.on, true);
  await ADM('/admin/maintenance', { method: 'PUT', body: { on: false } });
  assert.equal((await USR2('/me')).status, 200);
});

test('los avisos del administrador llegan a la campana de cada usuario', async () => {
  const a = (await ADM('/admin/announcements', { method: 'POST', body: { text: 'Mañana hay novedades', type: 'ok' } })).data.item;
  const U = client(); // la sesión anterior se cerró con el modo mantenimiento
  await U('/auth/login', { method: 'POST', body: { email: 'usu@prueba.test', password: 'Otra-clave-segura-72' } });
  const n = (await U('/notifications')).data;
  const mine = n.list.find((x) => x.key === `ann:${a.id}`);
  assert.ok(mine, 'aparece en la campana');
  assert.equal(mine.title, 'Novedades');
  assert.equal(mine.body, 'Mañana hay novedades');
  assert.equal(mine.read, false);
  await ADM('/admin/announcements/' + a.id, { method: 'DELETE' });
});
