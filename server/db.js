// Almacenamiento de datos.
// - Online (Render): si existe DATABASE_URL se guarda en PostgreSQL (p. ej. Neon, gratis).
// - Local: si no, se guarda en data/db.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const V = require('./cifrado');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'db.json');
const EMPTY = {
  users: [], sessions: [], categories: [], expenses: [], recurring: [], incomes: [], savings: [], savingMoves: [],
  securityLog: [], adminLog: [], passwordResets: [], settings: { registrationOpen: true, banner: '' },
  accounts: [], transfers: [], budgets: [], notifications: [], receipts: [],
  imports: [], importRules: [], importMappings: [], bankConnections: [],
};
// Colecciones con datos de cada usuario (para exportarlos o borrarlos)
const USER_COLLECTIONS = [
  'sessions', 'categories', 'expenses', 'recurring', 'incomes', 'savings', 'savingMoves', 'securityLog', 'passwordResets',
  'accounts', 'transfers', 'budgets', 'notifications', 'receipts', 'imports', 'importRules', 'importMappings', 'bankConnections',
];

const db = structuredClone(EMPTY); // objeto compartido: nunca se reasigna, solo se modifica
let pool = null;

async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
    await pool.query('CREATE TABLE IF NOT EXISTS app_state (id INT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())');
    await pool.query('CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, mime TEXT NOT NULL, data BYTEA NOT NULL, created_at TIMESTAMPTZ DEFAULT now())');
    await pool.query('CREATE INDEX IF NOT EXISTS blobs_user ON blobs (user_id)');
    // Los datos cifrados van en su propia tabla: así una versión antigua de la app (que no sabe
    // descifrar) nunca puede sobrescribirlos por error.
    await pool.query('CREATE TABLE IF NOT EXISTS app_state_cifrado (id INT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())');
    const c = await pool.query('SELECT data FROM app_state_cifrado WHERE id = 1');
    const r = c.rows[0] ? c : await pool.query('SELECT data FROM app_state WHERE id = 1');
    legacyPlain = !c.rows[0] && !!r.rows[0] && V.enabled();
    if (r.rows[0]) Object.assign(db, structuredClone(EMPTY), readState(r.rows[0].data));
    guardEnvironment();
    migrateBlobs().catch((e) => console.error('[cifrado] fotos:', e.message));
    console.log('   Datos: PostgreSQL ✅');
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
    if (raw) Object.assign(db, readState(raw)); // si no se puede descifrar, lanza error y NO arranca (no se pisan los datos)
    migrateBlobs().catch((e) => console.error('[cifrado] fotos:', e.message));
    console.log(`   Datos: archivo local (${FILE})`);
  }
}

// Cada base de datos queda marcada con su entorno. La web de PRUEBAS se niega a arrancar con la base de datos
// de PRODUCCIÓN (o con cualquier base que ya tenga usuarios y no esté marcada), para no tocar nunca datos reales.
// Lee el estado guardado: descifra si está cifrado; si es antiguo (sin cifrar) se cifrará al guardar
let mustReseal = false;
let legacyPlain = false; // hay datos sin cifrar en la tabla antigua que hay que vaciar tras cifrarlos
function readState(stored) {
  if (V.isSealed(stored)) {
    const { value, rotated } = V.openJson(stored, 'app_state');
    mustReseal = rotated;
    return value;
  }
  mustReseal = V.enabled(); // datos antiguos sin cifrar: se cifran ya
  return stored;
}
const toStore = () => (V.enabled() ? V.sealJson(db, 'app_state') : db);
// Tras arrancar, si hacía falta, se vuelve a guardar todo cifrado (migración automática)
async function sealNowIfNeeded() {
  if (!mustReseal) return;
  mustReseal = false;
  await save();
  console.log('   Cifrado: datos existentes cifrados con AES-256-GCM ✅');
}

function guardEnvironment() {
  const env = process.env.APP_ENV || 'produccion';
  const mark = db.settings?.environment || null;
  if (env === 'pruebas') {
    if (mark === 'produccion' || (!mark && db.users.length)) {
      throw new Error('DATABASE_URL apunta a una base de datos de PRODUCCIÓN (o con datos sin marcar). La web de pruebas necesita su propia base de datos.');
    }
  } else if (mark === 'pruebas') {
    console.warn('⚠️  Esta base de datos está marcada como de PRUEBAS y se está usando en producción.');
  }
  if (!mark) {
    db.settings = { ...(db.settings || {}), environment: env };
    save();
  }
}
const persistent = () => !!pool;

// Guardado: en PostgreSQL las escrituras se encadenan y se agrupan
let chain = Promise.resolve();
let queued = false;
function save() {
  if (!pool) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(toStore(), null, V.enabled() ? 0 : 2), { mode: 0o600 });
    fs.renameSync(tmp, FILE);
    return chain;
  }
  if (queued) return chain;
  queued = true;
  chain = chain
    .then(async () => {
      queued = false;
      if (V.enabled()) {
        await pool.query(
          'INSERT INTO app_state_cifrado (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
          [JSON.stringify(toStore())]
        );
        // Una vez guardado cifrado, se borran los datos en claro de la tabla antigua
        if (legacyPlain) {
          await pool.query("UPDATE app_state SET data = '{\"movido\":\"app_state_cifrado\"}'::jsonb, updated_at = now() WHERE id = 1");
          legacyPlain = false;
          console.log('   Cifrado: la copia sin cifrar de la tabla antigua se ha borrado ✅');
        }
      } else {
        await pool.query(
          'INSERT INTO app_state (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
          [JSON.stringify(toStore())]
        );
      }
    })
    .catch((e) => console.error('[db] Error guardando:', e.message));
  return chain;
}

const flush = () => chain;
const id = () => crypto.randomUUID();

// ---------- Archivos privados (fotos de tickets) ----------
// Se guardan aparte del estado principal: en PostgreSQL (tabla blobs) o en data/blobs.
// Cada archivo va ligado a su usuario y solo se entrega a ese usuario.
const BLOB_DIR = path.join(DATA_DIR, 'blobs');
const blobFile = (bid) => path.join(BLOB_DIR, String(bid).replace(/[^a-z0-9-]/gi, ''));
// Las fotos se guardan cifradas, ligadas a su id y a su dueño (no se pueden intercambiar)
const blobAad = (bid, userId) => `blob:${bid}:${userId}`;
const sealBlob = (bid, userId, buf) => (V.enabled() ? V.sealBuffer(buf, blobAad(bid, userId)) : buf);
async function putBlob(bid, userId, mime, buf) {
  const data = sealBlob(bid, userId, buf);
  if (pool) return pool.query('INSERT INTO blobs (id, user_id, mime, data) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data', [bid, userId, mime, data]);
  fs.mkdirSync(BLOB_DIR, { recursive: true });
  fs.writeFileSync(blobFile(bid), JSON.stringify({ userId, mime, data: data.toString('base64') }), { mode: 0o600 });
}
async function getBlob(bid, userId) {
  let row = null;
  if (pool) {
    const r = await pool.query('SELECT mime, data FROM blobs WHERE id = $1 AND user_id = $2', [bid, userId]);
    if (r.rows[0]) row = { mime: r.rows[0].mime, data: r.rows[0].data };
  } else {
    try {
      const j = JSON.parse(fs.readFileSync(blobFile(bid), 'utf8'));
      if (j.userId === userId) row = { mime: j.mime, data: Buffer.from(j.data, 'base64') };
    } catch {}
  }
  if (!row) return null;
  return { mime: row.mime, data: V.openBuffer(row.data, blobAad(bid, userId)) };
}
// Cifra las fotos que se guardaron antes de activar el cifrado
async function migrateBlobs() {
  if (!V.enabled()) return;
  let n = 0;
  if (pool) {
    const r = await pool.query("SELECT id, user_id, data FROM blobs WHERE substring(data from 1 for 4) <> 'AGC1'::bytea");
    for (const b of r.rows) { await pool.query('UPDATE blobs SET data = $1 WHERE id = $2', [sealBlob(b.id, b.user_id, b.data), b.id]); n++; }
  } else {
    let files = [];
    try { files = fs.readdirSync(BLOB_DIR); } catch {}
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(BLOB_DIR, f), 'utf8'));
        const buf = Buffer.from(j.data, 'base64');
        if (V.isSealedBuffer(buf)) continue;
        fs.writeFileSync(path.join(BLOB_DIR, f), JSON.stringify({ ...j, data: sealBlob(f, j.userId, buf).toString('base64') }), { mode: 0o600 });
        n++;
      } catch {}
    }
  }
  if (n) console.log(`   Cifrado: ${n} foto(s) de tickets cifradas ✅`);
}
async function delBlobs(ids) {
  ids = ids.filter(Boolean);
  if (!ids.length) return;
  if (pool) return pool.query('DELETE FROM blobs WHERE id = ANY($1)', [ids]);
  for (const b of ids) try { fs.unlinkSync(blobFile(b)); } catch {}
}
// Borra todo lo de un usuario (cuenta eliminada por él mismo o por un administrador)
async function deleteUserData(userId) {
  await delBlobs(db.receipts.filter((r) => r.userId === userId).map((r) => r.imageId));
  for (const k of USER_COLLECTIONS) db[k] = db[k].filter((x) => x.userId !== userId);
  db.users = db.users.filter((x) => x.id !== userId);
  return save();
}

module.exports = { db, init, sealNowIfNeeded, migrateBlobs, save, flush, id, persistent, DATA_DIR, USER_COLLECTIONS, putBlob, getBlob, delBlobs, deleteUserData };
