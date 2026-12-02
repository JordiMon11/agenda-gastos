// App de Android (TWA: la web dentro de una app instalable de verdad).
//
// • /.well-known/assetlinks.json: demuestra a Android que la app y la web son del mismo dueño,
//   así la app se abre a pantalla completa, sin barra del navegador.
// • /ci/android-key: guarda y entrega la clave con la que se firma la app. Debe ser SIEMPRE la
//   misma (si cambia, el móvil no deja actualizar). Se guarda cifrada en la base de datos y solo la
//   pueden pedir los procesos automáticos (GitHub Actions) de este repositorio en la rama main,
//   que se identifican con un token OIDC firmado por GitHub.
const crypto = require('crypto');
const express = require('express');
const store = require('./db');
const { db } = store;
const S = require('./security');

const PACKAGE = 'com.agendagastos.app';
const REPO = (process.env.GITHUB_REPOSITORY || 'JordiMon11/agenda-gastos').toLowerCase();
const ISSUER = 'https://token.actions.githubusercontent.com';
const AUDIENCE = 'agenda-gastos';

let jwks = { at: 0, keys: [] };
async function githubKeys(force) {
  if (!force && Date.now() - jwks.at < 3600e3 && jwks.keys.length) return jwks.keys;
  const r = await fetch(`${ISSUER}/.well-known/jwks`);
  if (!r.ok) throw new Error('No se pudieron leer las claves de GitHub');
  jwks = { at: Date.now(), keys: (await r.json()).keys || [] };
  return jwks.keys;
}

// Comprueba un token OIDC de GitHub Actions: firma RS256, emisor, audiencia, caducidad, repositorio y rama
async function verifyGithubToken(token, opts = {}) {
  const [h64, p64, s64] = String(token || '').split('.');
  if (!h64 || !p64 || !s64) throw new Error('Token no válido');
  const header = JSON.parse(Buffer.from(h64, 'base64url'));
  const claims = JSON.parse(Buffer.from(p64, 'base64url'));
  if (header.alg !== 'RS256') throw new Error('Algoritmo no permitido');
  const keysOf = opts.keys || githubKeys;
  let jwk = (await keysOf()).find((k) => k.kid === header.kid);
  if (!jwk && !opts.keys) jwk = (await githubKeys(true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('Clave de firma desconocida');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h64}.${p64}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s64, 'base64url'));
  if (!ok) throw new Error('Firma no válida');
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== ISSUER) throw new Error('Emisor no válido');
  if (![].concat(claims.aud).includes(AUDIENCE)) throw new Error('Audiencia no válida');
  if (!claims.exp || claims.exp < now - 30 || (claims.nbf && claims.nbf > now + 30)) throw new Error('Token caducado');
  if (String(claims.repository || '').toLowerCase() !== REPO) throw new Error('Repositorio no permitido');
  if (claims.ref !== 'refs/heads/main') throw new Error('Solo desde la rama principal');
  return claims;
}

const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const router = express.Router();

async function ciAuth(req) {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  try {
    return await verifyGithubToken(token);
  } catch (e) {
    const err = new Error(`No autorizado: ${e.message}`);
    err.status = 401;
    throw err;
  }
}

// Devuelve la clave guardada ({ exists: false } si aún no hay)
router.get('/ci/android-key', h(async (req, res) => {
  await ciAuth(req);
  const k = db.androidKey;
  if (!k) return res.json({ exists: false });
  res.json({ exists: true, keystore: S.decrypt(k.keystoreEnc), password: S.decrypt(k.passwordEnc), alias: k.alias, fingerprint: k.fingerprint });
}));
// Guarda la clave la primera vez (si ya hay una, se devuelve la existente y no se cambia)
router.post('/ci/android-key', h(async (req, res) => {
  const claims = await ciAuth(req);
  if (!S.hasKey()) return res.status(500).json({ error: 'Falta APP_SECRET: no se puede guardar cifrada' });
  if (!db.androidKey) {
    const { keystore, password, alias, fingerprint } = req.body || {};
    if (!/^[A-Za-z0-9+/=]{100,20000}$/.test(String(keystore || ''))) return res.status(400).json({ error: 'keystore no válido' });
    if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(String(fingerprint || ''))) return res.status(400).json({ error: 'huella no válida' });
    db.androidKey = {
      keystoreEnc: S.encrypt(String(keystore)), passwordEnc: S.encrypt(String(password || '')), alias: String(alias || 'agenda').slice(0, 40),
      fingerprint, createdAt: new Date().toISOString(), createdBy: `${claims.repository}@${claims.run_id || ''}`,
    };
    await store.save();
  }
  const k = db.androidKey;
  res.json({ exists: true, keystore: S.decrypt(k.keystoreEnc), password: S.decrypt(k.passwordEnc), alias: k.alias, fingerprint: k.fingerprint });
}));

router.get('/.well-known/assetlinks.json', (req, res) => {
  const fp = db.androidKey?.fingerprint;
  res.set('Cache-Control', 'public, max-age=3600');
  res.json(fp ? [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: PACKAGE, sha256_cert_fingerprints: [fp] },
  }] : []);
});

module.exports = { router, verifyGithubToken, PACKAGE };
