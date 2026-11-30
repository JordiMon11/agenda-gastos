// Pruebas de las categorías concretas automáticas: diccionario ampliado, código de comercio (MCC) del banco
// y creación automática de la categoría cuando aún no la tienes.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-categorias-'));
process.env.DATA_DIR = DIR;
process.env.APP_SECRET = 'clave-de-pruebas';
process.env.OPENBANKING_PROVIDER = 'demo';
delete process.env.DATABASE_URL;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ENABLEBANKING_APP_ID;
delete process.env.BREVO_API_KEY;
delete process.env.SMTP_HOST;

const D = require('../server/dates');
const C = require('../server/classify');
let server, base, A;
function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const r = await fetch(base + '/api' + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'agenda', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie');
    if (sc && /sid=[^;]+/.test(sc)) cookie = /sid=[^;]*/.exec(sc)[0];
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    if (!r.ok) { const e = new Error(data?.error || r.status); e.status = r.status; throw e; }
    return data;
  };
}
const ago = (n) => D.ymd(D.addDays(D.today(), -n));
const catName = async (id) => (await A('/categories')).find((c) => c.id === id)?.name || null;

before(async () => {
  const { start } = require('../server/index');
  server = await start(0);
  base = `http://127.0.0.1:${server.address().port}`;
  A = client();
  await A('/auth/register', { method: 'POST', body: { name: 'Ana', email: 'ana@categorias.test', password: 'Clave-segura-91' } });
  await A('/accounts', { method: 'POST', body: { name: 'Principal', type: 'corriente', initialBalance: 1000, balanceDate: ago(40), isDefault: true } });
});
after(() => { server?.close(); setTimeout(() => process.exit(0), 50); });

test('1. categorías concretas por comercio', () => {
  const ctx = C.buildContext({ cats: [] });
  const sug = (d) => C.classify({ description: d, amount: -10 }, ctx).suggestedCategory;
  assert.equal(sug('COMPRA TARJ. FARMACIA LDO. RUIZ'), 'Farmacia');
  assert.equal(sug('STARBUCKS COFFEE'), 'Cafeterías');
  assert.equal(sug('GLOVO APP'), 'Comida a domicilio');
  assert.equal(sug('ZALANDO SE'), 'Ropa y calzado');
  assert.equal(sug('ESTANCO N 5'), 'Tabaco');
  assert.equal(sug('CABIFY ESPANA'), 'Taxi y VTC');
  assert.equal(sug('PARKING PLAZA MAYOR'), 'Coche');
  assert.equal(sug('COMERCIAL LOPEZ SL'), '');
});

test('2. el código de comercio (MCC) del banco clasifica lo que el nombre no dice', () => {
  const ctx = C.buildContext({ cats: [] });
  const r = C.classify({ description: 'COMERCIAL LOPEZ SL', amount: -30, mcc: '5912' }, ctx);
  assert.equal(r.suggestedCategory, 'Farmacia');
  assert.equal(r.confidence, C.CONFIDENCE.mcc);
  assert.match(r.rule, /MCC 5912/);
  // Un nombre claro manda sobre el MCC
  assert.equal(C.classify({ description: 'MERCADONA 0452', amount: -30, mcc: '5812' }, ctx).suggestedCategory, 'Supermercado');
  // Una palabra corta y ambigua («BAR») cede ante el MCC
  assert.equal(C.classify({ description: 'BAR', amount: -3, mcc: '5411' }, ctx).suggestedCategory, 'Supermercado');
  // Códigos de aerolíneas por rangos
  assert.equal(C.classify({ description: 'X', amount: -90, mcc: '3005' }, ctx).suggestedCategory, 'Viajes');
});

test('3. un gasto apuntado sin categoría crea sola la categoría concreta', async () => {
  const e = await A('/expenses', { method: 'POST', body: { name: 'Farmacia Ruiz', amount: 12.5, date: ago(1) } });
  assert.equal(await catName(e.categoryId), 'Farmacia');
  const e2 = await A('/expenses', { method: 'POST', body: { name: 'Farmacia del centro', amount: 3, date: ago(1) } });
  assert.equal(e2.categoryId, e.categoryId, 'no se duplica la categoría');
  const c = (await A('/categories')).find((x) => x.name === 'Farmacia');
  assert.equal(c.icon, 'pill');
});

test('4. el banco conectado crea las categorías concretas y usa el MCC', async () => {
  const { url } = await A('/banks/connect', { method: 'POST', body: { provider: 'demo', bank: 'demo-uno' } });
  await fetch(base + url, { redirect: 'manual' });
  const c = (await A('/banks/status')).connections[0];
  await A(`/banks/connections/${c.id}/accounts`, { method: 'POST', body: { accounts: c.accounts.map((a) => ({ externalId: a.externalId, include: true, accountId: 'new', type: a.type })) } });
  const ex = await A('/expenses');
  const by = (re) => ex.find((x) => re.test(`${x.name} ${x.notes || ''}`));
  assert.equal(await catName(by(/REPSOL/).categoryId), 'Gasolina');
  assert.equal(await catName(by(/UBER EATS/).categoryId), 'Comida a domicilio');
  assert.equal(await catName(by(/TIENDA DESCONOCIDA/).categoryId), 'Ropa y calzado'); // solo por el MCC 5651
  assert.equal(by(/TIENDA DESCONOCIDA/).mcc, '5651');
});

test('5. reclasificar pone categorías concretas a lo que no has confirmado', async () => {
  const varios = await A('/categories', { method: 'POST', body: { name: 'Varios', icon: 'tag', color: '#64748b' } });
  const e = await A('/expenses', { method: 'POST', body: { name: 'ESTANCO N 5', amount: 5, date: ago(2), categoryId: varios.id } });
  const { db } = require('../server/db');
  db.expenses.find((x) => x.id === e.id).review = 'auto'; // como si la categoría la hubiera puesto la app
  await A('/review/reclassify', { method: 'POST' });
  assert.equal(await catName(db.expenses.find((x) => x.id === e.id).categoryId), 'Tabaco');
});
