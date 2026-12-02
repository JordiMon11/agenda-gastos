// Cifrado en reposo: nada legible en disco, migración de datos antiguos, clave incorrecta y rotación
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// Ejecuta un script en un proceso aparte (cada uno con su propia base de datos y APP_SECRET)
function run(dir, env, code) {
  const r = spawnSync(process.execPath, ['-e', code], {
    cwd: ROOT, encoding: 'utf8',
    env: { PATH: process.env.PATH, DATA_DIR: dir, ...env },
  });
  return r.stdout + r.stderr;
}
const START = `
  const store = require('./server/db');
  (async () => {
    await store.init();
    await store.sealNowIfNeeded();
    ${'%BODY%'}
    await store.flush();
  })().catch((e) => { console.log('ERROR:' + e.message); process.exitCode = 3; });`;
const script = (body) => START.replace('%BODY%', body);

test('la base de datos y las fotos se guardan cifradas (sin nada legible)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-cif-'));
  run(dir, { APP_SECRET: 'secreto-1' }, script(`
    store.db.users.push({ id: 'u1', email: 'ana.secreta@correo.test', name: 'Ana' });
    store.db.expenses.push({ id: 'e1', userId: 'u1', name: 'Hipoteca Banco Secreto', amount: 912.34 });
    store.db.accounts.push({ id: 'a1', userId: 'u1', name: 'Cuenta nómina', iban: 'ES9121000418450200051332' });
    store.db.savings.push({ id: 's1', userId: 'u1', name: 'Hucha viaje' });
    store.save();
    await store.putBlob('b1', 'u1', 'image/png', Buffer.from('FOTO-PRIVADA-DEL-TICKET'));
  `));
  const raw = fs.readFileSync(path.join(dir, 'db.json'), 'utf8');
  assert.match(raw, /"cifrado":"AES-256-GCM"/);
  for (const secret of ['ana.secreta', 'Hipoteca', '912.34', 'ES9121', 'Hucha viaje', 'nómina']) assert.ok(!raw.includes(secret), `no debe verse «${secret}»`);
  const blob = fs.readFileSync(path.join(dir, 'blobs', 'b1'), 'utf8');
  assert.ok(!Buffer.from(JSON.parse(blob).data, 'base64').toString().includes('FOTO-PRIVADA'));
  // Con la clave correcta se lee todo
  const out = run(dir, { APP_SECRET: 'secreto-1' }, script(`
    console.log(store.db.expenses[0].name, (await store.getBlob('b1', 'u1')).data.toString());
    console.log('ajena:', await store.getBlob('b1', 'otro-usuario'));
  `));
  assert.match(out, /Hipoteca Banco Secreto FOTO-PRIVADA-DEL-TICKET/);
  assert.match(out, /ajena: null/);
});

test('los datos antiguos sin cifrar se cifran solos al arrancar', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-cif-'));
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: [{ id: 'u1', email: 'viejo@correo.test' }], expenses: [{ id: 'e1', userId: 'u1', name: 'Gasto antiguo' }] }));
  fs.mkdirSync(path.join(dir, 'blobs'));
  fs.writeFileSync(path.join(dir, 'blobs', 'b9'), JSON.stringify({ userId: 'u1', mime: 'image/png', data: Buffer.from('TICKET-ANTIGUO').toString('base64') }));
  const out = run(dir, { APP_SECRET: 'secreto-1' }, script(`await store.migrateBlobs(); console.log(store.db.expenses[0].name, (await store.getBlob('b9', 'u1')).data.toString());`));
  assert.match(out, /Gasto antiguo TICKET-ANTIGUO/);
  const raw = fs.readFileSync(path.join(dir, 'db.json'), 'utf8');
  assert.ok(!raw.includes('viejo@correo') && raw.includes('AES-256-GCM'));
  assert.ok(!Buffer.from(JSON.parse(fs.readFileSync(path.join(dir, 'blobs', 'b9'), 'utf8')).data, 'base64').toString().includes('TICKET-ANTIGUO'));
});

test('con una clave incorrecta NO arranca y no toca los datos; con la anterior se rota', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-cif-'));
  run(dir, { APP_SECRET: 'clave-vieja' }, script(`store.db.expenses.push({ id: 'e1', userId: 'u1', name: 'Dato importante' }); store.save();`));
  const before = fs.readFileSync(path.join(dir, 'db.json'), 'utf8');
  let out = run(dir, { APP_SECRET: 'clave-equivocada' }, script(''));
  assert.match(out, /ERROR:No se pueden descifrar/);
  assert.equal(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'), before, 'los datos no se han pisado');
  out = run(dir, {}, script(''));
  assert.match(out, /ERROR:.*falta APP_SECRET/);
  // Rotación: nueva clave + la anterior en APP_SECRET_ANTERIOR → se lee y se vuelve a cifrar con la nueva
  out = run(dir, { APP_SECRET: 'clave-nueva', APP_SECRET_ANTERIOR: 'clave-vieja' }, script(`console.log(store.db.expenses[0].name);`));
  assert.match(out, /Dato importante/);
  out = run(dir, { APP_SECRET: 'clave-nueva' }, script(`console.log(store.db.expenses[0].name);`));
  assert.match(out, /Dato importante/, 'ya se lee solo con la clave nueva');
});
