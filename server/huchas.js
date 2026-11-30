// Huchas enlazadas con el banco.
//
// Cuando el banco (por la conexión o un extracto) trae un movimiento como «TRASPASO A HUCHA VIAJE» o
// «RETIRADA HUCHA COCHE», la app:
//  1. Sabe que no es un gasto ni un ingreso: es dinero que pasa entre tu cuenta y una hucha.
//  2. Averigua de QUÉ hucha es por el nombre (ignora mayúsculas, tildes y palabras como «hucha» o «ahorro»).
//     Si no existe ninguna con ese nombre, la crea con el nombre que pone el banco.
//  3. Mueve el dinero de esa hucha: aportación si sale de la cuenta, retirada si vuelve a la cuenta.
//  4. Como el banco ya descuenta ese dinero de la cuenta, la hucha pasa a contarse «aparte» (si no, se restaría dos veces).
// Si la app se equivoca, en Revisión puedes cambiarlo a otra hucha (el dinero pasa a la correcta) o decir que no era
// de una hucha (el dinero vuelve y queda como gasto o ingreso normal). Nada se borra sin dejar rastro.
const express = require('express');
const store = require('./db');
const { db } = store;
const { HttpError } = require('./auth');

const of = (list, uid) => list.filter((x) => x.userId === uid);
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const round = (n) => Math.round(n * 100) / 100;
const nowIso = () => new Date().toISOString();
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9ñ]+/g, ' ').trim();

// Palabras que delatan una hucha (Imagin, BBVA, ING, Openbank, Revolut, N26…)
const PIGGY_RE = /\b(hucha|huchas|apartado|apartados|espacio de ahorro|espacios|bolsillo|bolsillos|cofre|vault|pocket|meta de ahorro|objetivo de ahorro|redondeo|round ?up|savings goal)\b/;
const isPiggyText = (desc) => PIGGY_RE.test(norm(desc));
// Palabras que no sirven para distinguir una hucha de otra
const GENERIC = new Set(['hucha', 'huchas', 'apartado', 'apartados', 'espacio', 'espacios', 'ahorro', 'ahorros', 'bolsillo', 'cofre', 'meta', 'objetivo', 'mi', 'mis', 'para', 'de', 'del', 'la', 'el', 'los', 'las', 'a', 'al', 'en', 'traspaso', 'transferencia', 'aportacion', 'retirada', 'desde', 'hacia', 'con', 'por', 'ref', 'concepto', 'imagin', 'savings', 'vault', 'pocket', 'goal',
  // Códigos internos de los bancos que no son el nombre de la hucha («Transfer.hucha.digi» en Imagin)
  'digi', 'digital', 'transfer', 'transf', 'trf', 'trans', 'movimiento', 'mov', 'operacion', 'app', 'online', 'auto', 'automatica', 'automatico', 'programada', 'periodica']);
// Clave del texto del banco para recordar a qué hucha lo mandaste («transfer hucha digi»)
const textKey = (desc) => norm(desc).replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const ruleKey = (accountId, desc) => `${accountId || ''}|${textKey(desc)}`;
// Recuerda la hucha que eliges para un texto del banco: la próxima vez irá sola a esa hucha
function learn(user, accountId, desc, savingId) {
  if (!desc || !savingId) return;
  user.piggyRules = { ...(user.piggyRules || {}), [ruleKey(accountId, desc)]: savingId };
  const keys = Object.keys(user.piggyRules);
  if (keys.length > 300) delete user.piggyRules[keys[0]];
}
const words = (s) => norm(s).split(' ').filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^\d+$/.test(w));

// Nombre de la hucha según el texto del banco: «TRASPASO A HUCHA VIAJE A JAPON REF 123» → «Viaje A Japon»
function nameFromDescription(desc) {
  const t = norm(desc);
  const m = /(?:hucha|apartado|espacio de ahorro|espacio|bolsillo|cofre|vault|pocket|meta de ahorro|objetivo de ahorro|objetivo|meta)\s+(?:de |del |la |el |para )?([a-z0-9ñ][a-z0-9ñ ]{1,40})/.exec(t);
  if (!m) return '';
  const cut = m[1].split(/\s+(?:ref|referencia|concepto|fecha|num|n|op|operacion|id|tarjeta|cuenta|iban|es\d+)\b/)[0];
  const ws = cut.split(' ').filter((w) => w && !/^\d{3,}$/.test(w)).slice(0, 4);
  if (!ws.length || ws.every((w) => GENERIC.has(w))) return '';
  return ws.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ').slice(0, 60);
}

// ¿De qué hucha es? Devuelve { savingId | create, name, confidence, how }
function matchPiggy(user, description, accountId) {
  const piggies = of(db.savings, user.id);
  const text = ` ${norm(description)} `;
  let best = null, bestScore = 0;
  for (const s of piggies) {
    const ws = words(s.name);
    if (!ws.length) continue;
    const hits = ws.filter((w) => text.includes(` ${w} `)).length;
    if (!hits) continue;
    // Todo el nombre aparece tal cual → seguro; solo algunas palabras → bastante seguro
    const full = text.includes(` ${norm(s.name)} `) || hits === ws.length;
    const score = hits / ws.length + (full ? 1 : 0) + (s.linkedAccountId === accountId ? 0.2 : 0);
    if (score > bestScore) { best = { s, full }; bestScore = score; }
  }
  if (best) return { savingId: best.s.id, name: best.s.name, confidence: best.full ? 0.95 : 0.8, how: best.full ? 'El banco nombra esta hucha' : 'El nombre se parece al de esta hucha' };
  // Lo que elegiste la última vez para este mismo texto del banco
  const learned = user.piggyRules?.[ruleKey(accountId, description)];
  const ls = learned && piggies.find((s) => s.id === learned);
  if (ls) return { savingId: ls.id, name: ls.name, confidence: 0.92, how: 'Como elegiste la última vez para este texto del banco' };
  const fromBank = nameFromDescription(description);
  if (fromBank) return { savingId: null, create: fromBank, name: fromBank, confidence: 0.9, how: 'Hucha nueva con el nombre que pone el banco' };
  // El banco no dice el nombre (Imagin pone «Transfer.hucha.digi»):
  // - si esa cuenta ya tiene una sola hucha enlazada con el banco, es esa;
  // - si solo tienes una hucha, o una sola apartada en esa cuenta, seguramente es esa (revísalo una vez);
  // - si no tienes ninguna, se crea «Hucha de <banco>» para que le pongas su nombre.
  const linked = piggies.filter((s) => s.linkedAccountId === accountId);
  if (linked.length === 1) return { savingId: linked[0].id, name: linked[0].name, confidence: 0.9, how: 'Tu banco no dice el nombre: es la hucha de esta cuenta' };
  const inAccount = piggies.filter((s) => s.accountId === accountId);
  const only = !linked.length && (inAccount.length === 1 ? inAccount[0] : piggies.length === 1 ? piggies[0] : null);
  if (only) return { savingId: only.id, name: only.name, confidence: 0.75, how: 'Tu banco no dice el nombre: es tu única hucha, confírmalo una vez' };
  if (!piggies.length) {
    const acc = db.accounts.find((a) => a.id === accountId);
    const name = `Hucha de ${acc?.bankName || acc?.name || 'mi banco'}`.slice(0, 60);
    return { savingId: null, create: name, name, confidence: 0.75, how: 'Tu banco no dice el nombre: ponle el nombre de tu hucha (por ejemplo, Vacaciones)' };
  }
  return { savingId: null, create: 'Hucha sin identificar', name: 'Hucha sin identificar', confidence: 0.3, how: 'Tu banco no dice de qué hucha es: elige cuál (se recordará)' };
}

const balanceOf = (savingId) => round(db.savingMoves.filter((m) => m.savingId === savingId).reduce((a, m) => a + (m.type === 'in' ? m.amount : -m.amount), 0));

// Una hucha que recibe movimientos del banco se cuenta «aparte»: el banco ya ha sacado ese dinero de la cuenta.
// Devuelve una función para deshacer el cambio (para las importaciones «todo o nada»).
function linkToAccount(saving, accountId) {
  const prev = { location: saving.location, accountId: saving.accountId, linkedAccountId: saving.linkedAccountId };
  saving.linkedAccountId = saving.linkedAccountId || accountId;
  const converted = saving.location !== 'separada';
  if (converted) { saving.location = 'separada'; saving.accountId = null; saving.convertedAt = nowIso(); }
  return { converted, undo: () => Object.assign(saving, prev) };
}
function newPiggy(user, name, accountId, extra = {}) {
  const existing = of(db.savings, user.id).find((s) => norm(s.name) === norm(name));
  if (existing) return { saving: existing, created: false };
  const saving = { id: store.id(), userId: user.id, name: String(name).slice(0, 60), goal: null, icon: 'piggy-bank', color: '#16a34a', location: 'separada', accountId: null, linkedAccountId: accountId, createdAt: nowIso(), createdFromBank: true, ...extra };
  return { saving, created: true };
}
// Movimiento de hucha que viene del banco: el importe con signo es el de la cuenta (negativo = sale hacia la hucha)
function bankMove(user, { saving, accountId, amount, date, description, match, review, base = {} }) {
  return {
    id: store.id(), userId: user.id, savingId: saving.id, type: amount < 0 ? 'in' : 'out', amount: round(Math.abs(amount)), date,
    note: String(description || '').slice(0, 200), accountId, fromBank: true,
    match: { how: match?.how || '', confidence: match?.confidence ?? null }, review: review || ((match?.confidence ?? 0) >= 0.85 ? 'auto' : 'review'),
    ...base,
  };
}

// ---------- Movimientos ya guardados que parecen de una hucha (por ejemplo, de antes de existir esta función) ----------
function candidates(user) {
  const out = [];
  const dismissed = new Set(user.piggyDismissed || []);
  for (const e of of(db.expenses, user.id)) {
    if (e.refund || dismissed.has(e.id) || !isPiggyText(`${e.name} ${e.notes || ''}`)) continue;
    out.push({ kind: 'expense', id: e.id, date: e.date, name: e.name, description: e.notes || e.name, amount: -e.amount, accountId: e.accountId || null });
  }
  for (const i of of(db.incomes, user.id)) {
    if (dismissed.has(i.id) || !isPiggyText(`${i.name} ${i.notes || ''}`)) continue;
    out.push({ kind: 'income', id: i.id, date: i.date, name: i.name, description: i.notes || i.name, amount: i.amount, accountId: i.accountId || null });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 200).map((c) => ({ ...c, match: matchPiggy(user, c.description, c.accountId) }));
}

function moveView(user, m) {
  const s = db.savings.find((x) => x.id === m.savingId);
  const acc = db.accounts.find((a) => a.id === m.accountId);
  return { id: m.id, date: m.date, savingId: m.savingId, saving: s?.name || '—', type: m.type, amount: m.amount, accountName: acc?.name || '', note: m.note, review: m.review || 'auto', how: m.match?.how || '', confidence: m.match?.confidence ?? null };
}
const findMove = (req) => {
  const m = db.savingMoves.find((x) => x.id === req.params.id && x.userId === req.user.id && x.fromBank);
  if (!m) throw new HttpError(404, 'Movimiento de hucha no encontrado');
  return m;
};
// Hucha elegida: una existente o una nueva con ese nombre
function pickSaving(req, accountId) {
  const b = req.body || {};
  if (b.savingId) {
    const s = db.savings.find((x) => x.id === b.savingId && x.userId === req.user.id);
    if (!s) throw new HttpError(400, 'Hucha no encontrada');
    return s;
  }
  const name = String(b.newName || '').trim();
  if (!name) throw new HttpError(400, 'Elige una hucha o escribe el nombre de una nueva');
  const { saving, created } = newPiggy(req.user, name, accountId);
  if (created) db.savings.push(saving);
  return saving;
}

const router = express.Router();
router.get('/piggy/bank', (req, res) => {
  const u = req.user;
  const moves = of(db.savingMoves, u.id).filter((m) => m.fromBank).sort((a, b) => b.date.localeCompare(a.date));
  res.json({
    review: moves.filter((m) => m.review === 'review').map((m) => moveView(u, m)),
    recent: moves.slice(0, 30).map((m) => moveView(u, m)),
    candidates: candidates(u),
    piggies: of(db.savings, u.id).map((s) => ({ id: s.id, name: s.name, balance: balanceOf(s.id), location: s.location || 'virtual', linkedAccountId: s.linkedAccountId || null, auto: !!s.createdFromBank })),
  });
});
// Es de otra hucha: el dinero pasa de la que eligió la app a la correcta
router.post('/piggy/bank/:id/reassign', h(async (req, res) => {
  const m = findMove(req);
  const from = db.savings.find((s) => s.id === m.savingId);
  const s = pickSaving(req, m.accountId);
  linkToAccount(s, m.accountId);
  m.savingId = s.id;
  m.review = 'confirmed';
  m.match = { how: 'Elegida por ti', confidence: 1 };
  // Se recuerda para este texto del banco, y los movimientos iguales que aún no has confirmado van también a esa hucha
  learn(req.user, m.accountId, m.note, s.id);
  const key = textKey(m.note);
  const fromIds = new Set([from?.id]);
  let alsoMoved = 0;
  for (const x of of(db.savingMoves, req.user.id)) {
    if (x === m || !x.fromBank || x.review === 'confirmed' || x.accountId !== m.accountId || textKey(x.note) !== key || x.savingId === s.id) continue;
    fromIds.add(x.savingId);
    x.savingId = s.id;
    x.review = 'confirmed';
    x.match = { how: 'Elegida por ti (mismo texto del banco)', confidence: 1 };
    alsoMoved++;
  }
  // La hucha que se creó sola y se ha quedado vacía y sin movimientos se quita para no ensuciar
  for (const id of fromIds) {
    const f = db.savings.find((x) => x.id === id);
    if (f && f.id !== s.id && f.createdFromBank && !db.savingMoves.some((x) => x.savingId === f.id)) db.savings.splice(db.savings.indexOf(f), 1);
  }
  await store.save();
  res.json({ ...moveView(req.user, m), alsoMoved });
}));
// Cambiar el nombre de una hucha (por ejemplo, «Hucha de Imagin» → «Vacaciones»)
router.post('/piggy/:id/rename', h(async (req, res) => {
  const s = db.savings.find((x) => x.id === req.params.id && x.userId === req.user.id);
  if (!s) throw new HttpError(404, 'Hucha no encontrada');
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Escribe el nombre');
  if (of(db.savings, req.user.id).some((x) => x.id !== s.id && norm(x.name) === norm(name))) throw new HttpError(400, 'Ya tienes una hucha con ese nombre: elígela en la lista');
  s.name = name;
  delete s.createdFromBank; // ya es tuya: no se borra sola
  // Al ponerle nombre confirmas que sus movimientos del banco son de esta hucha (y se recuerda para la próxima vez)
  for (const m of of(db.savingMoves, req.user.id)) {
    if (m.savingId !== s.id || !m.fromBank || m.review === 'confirmed') continue;
    m.review = 'confirmed';
    learn(req.user, m.accountId, m.note, s.id);
  }
  await store.save();
  res.json({ id: s.id, name: s.name });
}));
router.post('/piggy/bank/:id/confirm', h(async (req, res) => {
  const m = findMove(req);
  m.review = 'confirmed';
  learn(req.user, m.accountId, m.note, m.savingId);
  await store.save();
  res.json(moveView(req.user, m));
}));
// No era de una hucha: el dinero vuelve y el movimiento queda como gasto o ingreso normal de la cuenta
router.post('/piggy/bank/:id/undo', h(async (req, res) => {
  const m = findMove(req);
  const u = req.user;
  const from = db.savings.find((s) => s.id === m.savingId);
  const common = { userId: u.id, date: m.date, accountId: m.accountId, notes: m.note, fingerprint: m.fingerprint, importId: m.importId, bankRef: m.bankRef || '', createdAt: m.createdAt || nowIso(), review: 'pending', cls: { rule: 'No era de una hucha (corregido por ti)', source: 'manual', confidence: 0 } };
  let back;
  if (m.type === 'in') { // salió de la cuenta → era un gasto
    back = { id: store.id(), name: (m.note || 'Movimiento').slice(0, 100), amount: m.amount, categoryId: null, place: '', paymentMethod: 'transfer', tags: [], movementType: 'expense', ...common };
    db.expenses.push(back);
  } else {
    back = { id: store.id(), name: (m.note || 'Movimiento').slice(0, 100), amount: m.amount, source: 'otros', movementType: 'income', counterparty: '', ...common };
    db.incomes.push(back);
  }
  db.savingMoves.splice(db.savingMoves.indexOf(m), 1);
  // Para que la próxima vez no lo vuelva a proponer
  u.piggyDismissed = [...(u.piggyDismissed || []), back.id].slice(-500);
  if (from && from.createdFromBank && !db.savingMoves.some((x) => x.savingId === from.id)) db.savings.splice(db.savings.indexOf(from), 1);
  await store.save();
  res.json({ ok: true, kind: m.type === 'in' ? 'expense' : 'income', id: back.id });
}));
// Un gasto o ingreso que ya tenías y que en realidad es de una hucha → se convierte en movimiento de hucha
function convert(u, kind, id, saving, match) {
  const coll = kind === 'income' ? db.incomes : db.expenses;
  const x = coll.find((y) => y.id === id && y.userId === u.id);
  if (!x) return null;
  const amount = kind === 'income' ? x.amount : -x.amount;
  if (!(Math.abs(amount) > 0) || x.recurringId) return null; // un pago fijo no se toca
  linkToAccount(saving, x.accountId || null);
  const m = bankMove(u, { saving, accountId: x.accountId || null, amount, date: x.date, description: x.notes || x.name, match, review: 'confirmed', base: { fingerprint: x.fingerprint, importId: x.importId, bankRef: x.bankRef, createdAt: x.createdAt } });
  coll.splice(coll.indexOf(x), 1);
  db.savingMoves.push(m);
  if (match?.how === 'Elegida por ti') learn(u, x.accountId || null, x.notes || x.name, saving.id);
  return m;
}
router.post('/piggy/candidates/link', h(async (req, res) => {
  const u = req.user;
  const b = req.body || {};
  const kind = b.kind === 'income' ? 'income' : 'expense';
  const x = (kind === 'income' ? db.incomes : db.expenses).find((y) => y.id === b.id && y.userId === u.id);
  if (!x) throw new HttpError(404, 'Movimiento no encontrado');
  const saving = pickSaving(req, x.accountId || null);
  const m = convert(u, kind, b.id, saving, { how: 'Elegida por ti', confidence: 1 });
  if (!m) throw new HttpError(400, 'Este movimiento no se puede pasar a una hucha (por ejemplo, es un pago fijo)');
  await store.save();
  res.json(moveView(u, m));
}));
router.post('/piggy/candidates/dismiss', h(async (req, res) => {
  const id = String(req.body?.id || '');
  req.user.piggyDismissed = [...new Set([...(req.user.piggyDismissed || []), id])].slice(-500);
  await store.save();
  res.json({ ok: true });
}));
// Enlazar de golpe todos los que la app reconoce con seguridad
router.post('/piggy/candidates/link-all', h(async (req, res) => {
  const u = req.user;
  let n = 0;
  for (const c of candidates(u)) {
    if (c.match.confidence < 0.85) continue;
    let saving = c.match.savingId && db.savings.find((s) => s.id === c.match.savingId);
    if (!saving) { const r = newPiggy(u, c.match.create, c.accountId); saving = r.saving; if (r.created) db.savings.push(saving); }
    if (convert(u, c.kind, c.id, saving, c.match)) n++;
  }
  await store.save();
  res.json({ linked: n });
}));

module.exports = { router, learn, textKey, isPiggyText, nameFromDescription, matchPiggy, linkToAccount, newPiggy, bankMove, candidates, balanceOf };
