// Cifrado en reposo de TODOS los datos: la base de datos completa (usuarios, gastos, ingresos,
// cuentas, huchas, bancos, presupuestos, ajustes...), las fotos de los tickets y la cola de correo.
//
// • Algoritmo: AES-256-GCM (cifrado autenticado: si alguien modifica un solo byte, no se descifra).
// • Clave: se deriva con HKDF-SHA256 a partir de APP_SECRET (variable de entorno del servidor).
//   La clave NUNCA se guarda en la base de datos: quien robe la base de datos (o una copia de Neon)
//   solo verá datos ilegibles.
// • Cada uso tiene su propia clave derivada (base de datos, archivos, cola de correo) y cada dato va
//   ligado a su «contexto» (AAD), así no se puede cambiar un dato cifrado de sitio.
// • Rotación: si cambias APP_SECRET, pon la anterior en APP_SECRET_ANTERIOR; se lee con la antigua
//   y se vuelve a guardar con la nueva automáticamente.
const crypto = require('crypto');
const zlib = require('zlib');

const SALT = Buffer.from('agenda-gastos/cifrado-en-reposo/v1');
const MAGIC = Buffer.from('AGC1'); // cabecera de los archivos cifrados

function derive(secret, purpose) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret)), SALT, Buffer.from(purpose), 32));
}
const keyId = (k) => crypto.createHash('sha256').update(k).digest('hex').slice(0, 8);

function keysFor(purpose) {
  const out = [];
  for (const s of [process.env.APP_SECRET, process.env.APP_SECRET_ANTERIOR]) if (s) out.push(derive(s, purpose));
  return out;
}
const enabled = () => !!process.env.APP_SECRET;

function seal(buf, purpose, aad) {
  const [key] = keysFor(purpose);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(String(aad)));
  const enc = Buffer.concat([c.update(buf), c.final()]);
  return { iv, tag: c.getAuthTag(), enc, kid: keyId(key) };
}
function open({ iv, tag, enc, kid }, purpose, aad) {
  const keys = keysFor(purpose);
  if (!keys.length) throw new Error('Los datos están cifrados y falta APP_SECRET para leerlos');
  const ordered = [...keys].sort((a, b) => (keyId(b) === kid) - (keyId(a) === kid));
  for (const key of ordered) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
      d.setAAD(Buffer.from(String(aad)));
      d.setAuthTag(tag);
      return { data: Buffer.concat([d.update(enc), d.final()]), rotated: key !== keys[0] };
    } catch {}
  }
  throw new Error('No se pueden descifrar los datos: APP_SECRET no es la correcta (si la cambiaste, pon la anterior en APP_SECRET_ANTERIOR)');
}

// ---------- Objetos JSON (la base de datos) ----------
const isSealed = (v) => !!(v && typeof v === 'object' && v.cifrado === 'AES-256-GCM' && typeof v.datos === 'string');
function sealJson(obj, aad) {
  const s = seal(zlib.gzipSync(Buffer.from(JSON.stringify(obj))), 'datos', aad);
  return { cifrado: 'AES-256-GCM', v: 1, clave: s.kid, datos: Buffer.concat([s.iv, s.tag, s.enc]).toString('base64') };
}
function openJson(w, aad) {
  const b = Buffer.from(w.datos, 'base64');
  const r = open({ iv: b.subarray(0, 12), tag: b.subarray(12, 28), enc: b.subarray(28), kid: w.clave }, 'datos', aad);
  return { value: JSON.parse(zlib.gunzipSync(r.data).toString('utf8')), rotated: r.rotated };
}

// ---------- Archivos binarios (fotos de tickets) ----------
const isSealedBuffer = (b) => Buffer.isBuffer(b) && b.length > 32 && b.subarray(0, 4).equals(MAGIC);
function sealBuffer(buf, aad) {
  const s = seal(buf, 'archivos', aad);
  return Buffer.concat([MAGIC, Buffer.from(s.kid, 'hex'), s.iv, s.tag, s.enc]);
}
function openBuffer(b, aad) {
  if (!isSealedBuffer(b)) return b; // archivos antiguos sin cifrar (se cifran solos al migrar)
  return open({ kid: b.subarray(4, 8).toString('hex'), iv: b.subarray(8, 20), tag: b.subarray(20, 36), enc: b.subarray(36) }, 'archivos', aad).data;
}

module.exports = { enabled, isSealed, sealJson, openJson, isSealedBuffer, sealBuffer, openBuffer };
