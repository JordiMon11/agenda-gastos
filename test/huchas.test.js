// Pruebas de las huchas enlazadas con el banco: detectar de qué hucha es cada movimiento, mover el dinero,
// cambiarlo a otra hucha, deshacerlo (el dinero vuelve) y no contar nunca el dinero dos veces.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-huchas-'));
process.env.DATA_DIR = DIR;
process.env.APP_SECRET = 'clave-de-pruebas';
process.env.OPENBANKING_PROVIDER = 'demo';
delete process.env.DATABASE_URL;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ENABLEBANKING_APP_ID;
delete process.env.BREVO_API_KEY;
delete process.env.SMTP_HOST;

const D = require('../server/dates');
const H = require('../server/huchas');
const C = require('../server/classify');
let server, base, A, acc, viaje, coche;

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
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    if (!r.ok) { const e = new Error(data?.error || r.status); e.status = r.status; throw e; }
    return data;
  };
}
const dmy = (n) => D.ymd(D.addDays(D.today(), -n)).split('-').reverse().join('/');
const ago = (n) => D.ymd(D.addDays(D.today(), -n));
const b64 = (s) => Buffer.from(s).toString('base64');
const analyze = (csv) => A('/imports/analyze', { method: 'POST', body: { fileName: 'extracto.csv', data: b64(csv), accountId: acc.id } });
const commit = (an, edit) => A('/imports/commit', {
  method: 'POST',
  body: { accountId: acc.id, fileName: an.fileName, format: an.format, detected: an.rows.length, rows: an.rows.map((r) => ({ ...r, ...(edit?.(r) || {}), action: r.selected ? 'import' : 'exclude' })) },
});
const piggy = async (name) => (await A('/savings')).find((s) => s.name === name);
const wealth = () => A('/wealth');

before(async () => {
  const { start } = require('../server/index');
  server = await start(0);
  base = `http://127.0.0.1:${server.address().port}`;
  A = client();
  await A('/auth/register', { method: 'POST', body: { name: 'Ana', email: 'ana@huchas.test', password: 'Clave-segura-91' } });
  acc = await A('/accounts', { method: 'POST', body: { name: 'Cuenta Imagin', type: 'corriente', initialBalance: 1000, balanceDate: ago(40), isDefault: true } });
  // Dos huchas creadas a mano (como apartados dentro de la cuenta)
  viaje = await A('/savings', { method: 'POST', body: { name: 'Viaje a Japón', location: 'virtual', accountId: acc.id, initial: 200 } });
  coche = await A('/savings', { method: 'POST', body: { name: 'Coche', location: 'virtual', accountId: acc.id } });
});
after(() => { server?.close(); setTimeout(() => process.exit(0), 50); });

test('1. se reconocen los textos de hucha y su nombre', () => {
  assert.equal(C.typeOf('TRASPASO A HUCHA VIAJE A JAPON', -50), 'piggy');
  assert.equal(C.typeOf('RETIRADA DE HUCHA COCHE', 50), 'piggy');
  assert.equal(C.typeOf('Aportación a apartado Vacaciones', -20), 'piggy');
  assert.equal(C.typeOf('COMPRA MERCADONA', -20), 'card');
  assert.equal(H.nameFromDescription('TRASPASO A HUCHA REGALOS NAVIDAD REF 12345'), 'Regalos Navidad');
  assert.equal(H.nameFromDescription('APORTACION HUCHA'), '');
  // Texto real de Imagin: el nombre de la hucha va al final, y aunque coincida con un comercio (Digi) sigue siendo una hucha
  assert.equal(C.typeOf('Retirada de la hucha DIGI', 20), 'piggy');
  assert.equal(C.typeOf('Aportación a la hucha DIGI', -20), 'piggy');
  assert.equal(H.nameFromDescription('Retirada de la hucha DIGI'), ''); // «digi» es un código de Imagin, no el nombre
});

test('2. al importar, cada movimiento va a la hucha con el mismo nombre (sin tildes ni mayúsculas) y no cuenta como gasto', async () => {
  const before = await wealth();
  const csv = 'Fecha;Concepto;Importe;Saldo\n'
    + `${dmy(10)};TRASPASO A HUCHA VIAJE A JAPON;-100,00;900,00\n`
    + `${dmy(9)};RETIRADA HUCHA COCHE;30,00;930,00\n`
    + `${dmy(8)};APORTACION HUCHA REGALOS NAVIDAD;-40,00;890,00\n`
    + `${dmy(7)};COMPRA MERCADONA;-25,00;865,00\n`;
  const an = await analyze(csv);
  const rows = an.rows;
  assert.equal(rows.filter((r) => r.type === 'piggy').length, 3);
  const r1 = rows.find((r) => /JAPON/.test(r.description));
  assert.equal(r1.piggy.savingId, viaje.id);
  assert.ok(r1.piggy.confidence >= 0.85);
  assert.equal(rows.find((r) => /COCHE/.test(r.description)).piggy.savingId, coche.id);
  assert.equal(rows.find((r) => /NAVIDAD/.test(r.description)).piggy.create, 'Regalos Navidad');
  const res = await commit(an);
  assert.equal(res.piggyMoves, 3);
  assert.equal(res.expenses, 1); // solo Mercadona es un gasto
  assert.deepEqual(res.newPiggies, ['Regalos Navidad']);
  // Las dos huchas que estaban «dentro» de la cuenta pasan a contarse aparte: el banco ya descuenta ese dinero
  assert.deepEqual(res.piggiesNowSeparate.sort(), ['Coche', 'Viaje a Japón']);
  assert.equal((await piggy('Viaje a Japón')).balance, 300);
  assert.equal((await piggy('Coche')).balance, -30); // la hucha se creó a mano sin saldo: lo muestra tal cual
  assert.equal((await piggy('Regalos Navidad')).balance, 40);
  const expenses = await A('/expenses');
  assert.equal(expenses.filter((e) => /HUCHA/.test(e.notes || '')).length, 0, 'ningún movimiento de hucha se guarda como gasto');
  // La cuenta refleja lo que dice el banco y el total no cambia por mover dinero entre la cuenta y las huchas
  const w = await wealth();
  const cuenta = w.accounts.find((a) => a.id === acc.id);
  assert.equal(cuenta.balance, 865);
  assert.equal(w.piggies.find((p) => p.name === 'Viaje a Japón').location, 'separada');
  // Antes: 1000 en la cuenta (+200 de Viaje apartado dentro). Después: 865 + huchas (300 − 30 + 40) = 1175 = 1200 − 25 (Mercadona)
  assert.equal(before.total, 1000);
  assert.equal(w.total, 1175);
  // La cuenta muestra el movimiento de hucha con su nombre
  const moves = await A(`/accounts/${acc.id}/movements`);
  assert.ok(moves.some((m) => m.kind === 'piggy' && m.name === 'A la hucha «Viaje a Japón»'));
});

test('3. si la app se equivoca de hucha, se cambia y el dinero pasa a la correcta', async () => {
  const pb = await A('/piggy/bank');
  const m = pb.recent.find((x) => x.saving === 'Regalos Navidad');
  const r = await A(`/piggy/bank/${m.id}/reassign`, { method: 'POST', body: { savingId: coche.id } });
  assert.equal(r.saving, 'Coche');
  assert.equal((await piggy('Coche')).balance, 10); // −30 + 40
  // La hucha creada sola que se ha quedado vacía desaparece
  assert.equal(await piggy('Regalos Navidad'), undefined);
});

test('4. «no era de una hucha»: el dinero vuelve y queda como gasto normal', async () => {
  const pb = await A('/piggy/bank');
  const m = pb.recent.find((x) => x.saving === 'Viaje a Japón' && x.type === 'in');
  const total = (await wealth()).total;
  const r = await A(`/piggy/bank/${m.id}/undo`, { method: 'POST' });
  assert.equal(r.kind, 'expense');
  assert.equal((await piggy('Viaje a Japón')).balance, 200);
  const e = (await A('/expenses')).find((x) => x.id === r.id);
  assert.equal(e.amount, 100);
  assert.equal(e.accountId, acc.id);
  // La cuenta sigue cuadrando con el banco; el total baja 100 porque ahora es un gasto, no dinero apartado
  const w = await wealth();
  assert.equal(w.accounts.find((a) => a.id === acc.id).balance, 865);
  assert.equal(w.total, total - 100);
  // Volver a importar el mismo extracto no lo duplica
  const an = await analyze(`Fecha;Concepto;Importe\n${dmy(10)};TRASPASO A HUCHA VIAJE A JAPON;-100,00\n`);
  assert.ok(['duplicate', 'possible'].includes(an.rows[0].status));
  assert.equal(an.rows[0].selected, false);
});

test('5. gastos antiguos que eran de una hucha se pueden enlazar después', async () => {
  const e = await A('/expenses', { method: 'POST', body: { name: 'Aportación hucha Coche', amount: 25, date: ago(3), accountId: acc.id, notes: 'APORTACION HUCHA COCHE' } });
  const pb = await A('/piggy/bank');
  const c = pb.candidates.find((x) => x.id === e.id);
  assert.ok(c, 'se propone');
  assert.equal(c.match.savingId, coche.id);
  const r = await A('/piggy/candidates/link-all', { method: 'POST' });
  assert.ok(r.linked >= 1);
  assert.equal((await piggy('Coche')).balance, 35);
  assert.equal((await A('/expenses')).some((x) => x.id === e.id), false);
  // Y una hucha con movimientos del banco no se puede borrar sin más (se descuadraría la cuenta)
  await assert.rejects(A(`/savings/${coche.id}`, { method: 'DELETE' }), /movimientos de tu banco/);
});

test('6. el banco conectado también reparte el dinero en sus huchas', async () => {
  const { url } = await A('/banks/connect', { method: 'POST', body: { provider: 'demo', bank: 'demo-uno' } });
  const r = await fetch(base + url, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const st = await A('/banks/status');
  const c = st.connections.find((x) => x.bank === 'Banco Demo Uno');
  await A(`/banks/connections/${c.id}/accounts`, { method: 'POST', body: { accounts: c.accounts.map((a) => ({ externalId: a.externalId, include: true, accountId: 'new', type: a.type })) } });
  const japon = (await A('/savings')).find((s) => /japon/i.test(s.name.normalize('NFD').replace(/[̀-ͯ]/g, '')));
  assert.ok(japon, 'la hucha del banco se reconoce');
  const pb = await A('/piggy/bank');
  assert.ok(pb.recent.some((m) => m.note === 'TRASPASO A HUCHA VIAJE JAPON' && m.type === 'in' && m.amount === 80));
  assert.ok(pb.recent.some((m) => m.note === 'RETIRADA DE HUCHA VIAJE JAPON' && m.type === 'out' && m.amount === 30));
  // El traspaso a la cuenta de ahorro (que el banco da como cuenta aparte) sigue siendo un traspaso entre cuentas
  assert.ok((await A('/transfers')).some((t) => /AHORRO/.test(t.note || '')));
});

test('7. revertir la importación devuelve el dinero de las huchas y quita las huchas que creó', async () => {
  const an = await analyze(`Fecha;Concepto;Importe\n${dmy(2)};APORTACION HUCHA MOTO NUEVA;-60,00\n`);
  const res = await commit(an);
  assert.deepEqual(res.newPiggies, ['Moto Nueva']);
  assert.equal((await piggy('Moto Nueva')).balance, 60);
  await A(`/imports/${res.id}/revert`, { method: 'POST', body: { confirm: true } });
  assert.equal(await piggy('Moto Nueva'), undefined);
});

test('8. Imagin no dice el nombre («Transfer.hucha.digi»): eliges la hucha una vez y después va sola', async () => {
  assert.equal(C.typeOf('Transfer.hucha.digi', -50), 'piggy');
  assert.equal(H.nameFromDescription('Transfer.hucha.digi'), '');
  const imagin = await A('/accounts', { method: 'POST', body: { name: 'Cuenta Imagin 2', type: 'corriente', initialBalance: 500, balanceDate: ago(40), bankName: 'Imagin' } });
  const imp = (csv) => A('/imports/analyze', { method: 'POST', body: { fileName: 'imagin.csv', data: b64(csv), accountId: imagin.id } })
    .then((an) => A('/imports/commit', { method: 'POST', body: { accountId: imagin.id, fileName: an.fileName, format: an.format, detected: an.rows.length, rows: an.rows.map((r) => ({ ...r, action: r.selected ? 'import' : 'exclude' })) } }).then((res) => ({ an, res })));
  const first = await imp(`Fecha;Concepto;Importe\n${dmy(6)};Transfer.hucha.digi;-50,00\n${dmy(5)};Transfer.hucha.digi;-20,00\n`);
  assert.equal(first.an.rows[0].type, 'piggy');
  assert.equal(first.an.rows[0].piggy.create, 'Hucha sin identificar'); // tienes varias huchas y el banco no dice cuál
  assert.equal(first.res.piggyMoves, 2);
  // La eliges una vez («Vacaciones», nueva): ese movimiento y el otro igual sin confirmar pasan a ella
  const pb = await A('/piggy/bank');
  const m = pb.review.find((x) => x.note === 'Transfer.hucha.digi');
  const r = await A(`/piggy/bank/${m.id}/reassign`, { method: 'POST', body: { newName: 'Vacaciones' } });
  assert.equal(r.saving, 'Vacaciones');
  assert.equal(r.alsoMoved, 1);
  assert.equal((await piggy('Vacaciones')).balance, 70);
  assert.equal(await piggy('Hucha sin identificar'), undefined);
  // La próxima vez va sola a «Vacaciones», también las retiradas
  const second = await imp(`Fecha;Concepto;Importe\n${dmy(1)};Transfer.hucha.digi;-10,00\n${dmy(0)};Transfer.hucha.digi;5,00\n`);
  assert.equal(second.an.rows[0].piggy.name, 'Vacaciones');
  assert.ok(second.an.rows[0].piggy.confidence >= 0.85);
  assert.equal((await piggy('Vacaciones')).balance, 75);
});

test('9. sin ninguna hucha, se crea «Hucha de <banco>» y se le puede poner nombre', async () => {
  const B = client();
  await B('/auth/register', { method: 'POST', body: { name: 'Beto', email: 'beto@huchas.test', password: 'Otra-clave-segura-72' } });
  const a = await B('/accounts', { method: 'POST', body: { name: 'Nómina', type: 'corriente', initialBalance: 100, balanceDate: ago(40), bankName: 'Imagin', isDefault: true } });
  const an = await B('/imports/analyze', { method: 'POST', body: { fileName: 'i.csv', data: b64(`Fecha;Concepto;Importe\n${dmy(3)};Transfer.hucha.digi;-40,00\n`), accountId: a.id } });
  assert.equal(an.rows[0].piggy.create, 'Hucha de Imagin');
  await B('/imports/commit', { method: 'POST', body: { accountId: a.id, fileName: 'i.csv', format: an.format, detected: 1, rows: an.rows.map((r) => ({ ...r, action: 'import' })) } });
  const pb = await B('/piggy/bank');
  const p = pb.piggies.find((x) => x.name === 'Hucha de Imagin');
  assert.equal(p.auto, true);
  await B(`/piggy/${p.id}/rename`, { method: 'POST', body: { name: 'Vacaciones' } });
  const an2 = await B('/imports/analyze', { method: 'POST', body: { fileName: 'i2.csv', data: b64(`Fecha;Concepto;Importe\n${dmy(1)};Transfer.hucha.digi;-15,00\n`), accountId: a.id } });
  assert.equal(an2.rows[0].piggy.name, 'Vacaciones');
  assert.ok(an2.rows[0].piggy.confidence >= 0.85);
  // Los datos de Beto no se mezclan con los de Ana
  assert.equal((await A('/savings')).some((s) => s.id === p.id), false);
});
