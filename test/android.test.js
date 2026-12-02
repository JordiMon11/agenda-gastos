// App de Android: verificación del token de GitHub Actions, clave de firma y assetlinks
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-android-'));
process.env.APP_SECRET = 'clave-de-pruebas';
delete process.env.DATABASE_URL;

const { verifyGithubToken } = require('../server/android');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
const keys = async () => [jwk];
const now = Math.floor(Date.now() / 1000);
const good = { iss: 'https://token.actions.githubusercontent.com', aud: 'agenda-gastos', repository: 'JordiMon11/agenda-gastos', ref: 'refs/heads/main', exp: now + 300, iat: now };
function jwt(claims, key = privateKey, kid = 'k1') {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
}

let server, base;
before(async () => { server = await require('../server/index').start(0); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { server?.close(); setTimeout(() => process.exit(0), 50); });

test('solo acepta tokens de GitHub Actions de este repositorio y de la rama main', async () => {
  assert.equal((await verifyGithubToken(jwt(good), { keys })).repository, 'JordiMon11/agenda-gastos');
  const bad = async (c, msg, key) => assert.rejects(verifyGithubToken(jwt({ ...good, ...c }, key), { keys }), msg);
  await bad({ repository: 'otro/repo' }, /Repositorio/);
  await bad({ ref: 'refs/heads/rama-de-alguien' }, /rama principal/);
  await bad({ aud: 'otra-cosa' }, /Audiencia/);
  await bad({ iss: 'https://falso.example' }, /Emisor/);
  await bad({ exp: now - 600 }, /caducado/);
  await bad({}, /Firma/, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey);
  await assert.rejects(verifyGithubToken('basura', { keys }), /no válido/);
});

test('la clave de firma no se entrega sin token y assetlinks publica la huella', async () => {
  let r = await fetch(base + '/ci/android-key');
  assert.equal(r.status, 401);
  r = await fetch(base + '/ci/android-key', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x.y.z' }, body: '{}' });
  assert.equal(r.status, 401);
  assert.deepEqual(await (await fetch(base + '/.well-known/assetlinks.json')).json(), []);
  const fp = Array.from({ length: 32 }, () => 'AB').join(':');
  require('../server/db').db.androidKey = { fingerprint: fp, alias: 'agenda' };
  const links = await (await fetch(base + '/.well-known/assetlinks.json')).json();
  assert.equal(links[0].target.package_name, 'com.agendagastos.app');
  assert.deepEqual(links[0].target.sha256_cert_fingerprints, [fp]);
});
