// Servidor de correo propio: entrega los correos DIRECTAMENTE al servidor del destinatario
// (Gmail, Outlook, Yahoo...) sin pasar por Brevo ni ningún otro servicio. Sin límite de envíos.
//
// Cómo funciona:
//   1. Busca en el DNS los servidores de correo (MX) del dominio del destinatario.
//   2. Se conecta a ellos por el puerto 25 (cifrado con STARTTLS cuando lo ofrecen).
//   3. Firma cada correo con DKIM para que Gmail/Outlook sepan que es auténtico y no lo manden a spam.
//   4. Si el servidor de destino está ocupado (error temporal), lo reintenta durante 2 días.
//
// Requisitos (ver README, «Correo propio sin límites»):
//   - Un dominio propio con los registros SPF, DKIM y DMARC (los genera `npm run correo`).
//   - Un equipo con el puerto 25 de salida abierto y una IP que no sea de casa (o con DNS inverso).
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const os = require('os');
const nodemailer = require('nodemailer');
const { DATA_DIR } = require('./db');
const V = require('./cifrado');

const KEY_FILE = path.join(DATA_DIR, 'dkim-privada.pem');
const QUEUE_FILE = path.join(DATA_DIR, 'cola-correo.json');
const RETRY_MINUTES = [5, 15, 30, 60, 120, 240, 480, 720, 720, 720]; // ~2 días en total

const enabled = () => /^(1|true|si|sí)$/i.test(process.env.MAIL_DIRECT || '') && !!process.env.MAIL_FROM_EMAIL;
const fromEmail = () => process.env.MAIL_FROM_EMAIL || '';
const fromDomain = () => fromEmail().split('@')[1] || '';
const selector = () => process.env.DKIM_SELECTOR || 'agenda';
const heloName = () => process.env.MAIL_HOSTNAME || (fromDomain() ? `correo.${fromDomain()}` : os.hostname());

// Clave DKIM: de la variable DKIM_PRIVATE_KEY (con \n escritos como texto o reales) o del archivo data/dkim-privada.pem
function dkimKey() {
  const env = process.env.DKIM_PRIVATE_KEY;
  if (env) return env.replace(/\\n/g, '\n');
  try { return fs.readFileSync(KEY_FILE, 'utf8'); } catch { return null; }
}
function dkimOptions() {
  const privateKey = dkimKey();
  return privateKey && fromDomain() ? { domainName: fromDomain(), keySelector: selector(), privateKey } : undefined;
}

// Servidores de correo del destinatario, ordenados por prioridad (si no tiene MX se usa el propio dominio, RFC 5321)
async function mxHosts(domain, resolveMx = dns.resolveMx) {
  try {
    const mx = await resolveMx(domain);
    if (mx.length) return mx.sort((a, b) => a.priority - b.priority).map((m) => m.exchange);
  } catch (e) {
    if (e.code !== 'ENODATA' && e.code !== 'ENOTFOUND') throw Object.assign(e, { temporary: true });
    if (e.code === 'ENOTFOUND') throw Object.assign(new Error(`El dominio ${domain} no existe`), { permanent: true });
  }
  return [domain];
}

const isPermanent = (e) => e.permanent || (e.responseCode >= 500 && e.responseCode < 600);

// Entrega un correo. opts.port y opts.resolveMx solo se cambian en las pruebas.
async function deliver({ to, subject, html, text }, opts = {}) {
  const domain = String(to).split('@')[1];
  if (!domain) throw Object.assign(new Error(`Dirección no válida: ${to}`), { permanent: true });
  const hosts = await mxHosts(domain, opts.resolveMx);
  const name = process.env.MAIL_FROM_NAME || 'Agenda de Gastos';
  let last;
  for (const host of hosts) {
    const t = nodemailer.createTransport({
      host,
      port: opts.port || Number(process.env.MAIL_DIRECT_PORT || 25),
      secure: false, // STARTTLS automático si el servidor lo ofrece
      name: heloName(),
      connectionTimeout: 20000,
      greetingTimeout: 20000,
      socketTimeout: 60000,
      tls: { servername: host, rejectUnauthorized: false }, // muchos servidores de correo usan certificados propios
      dkim: dkimOptions(),
    });
    try {
      const info = await t.sendMail({
        from: { name, address: fromEmail() },
        to,
        subject,
        html,
        text,
        headers: { 'Auto-Submitted': 'auto-generated' },
        messageId: `<${Date.now()}.${Math.random().toString(36).slice(2)}@${fromDomain() || 'localhost'}>`,
      });
      return { sent: true, via: host, response: info.response };
    } catch (e) {
      last = e;
      if (isPermanent(e)) break; // rechazo definitivo: no tiene sentido probar otro servidor
    } finally {
      t.close();
    }
  }
  throw Object.assign(last || new Error('Sin servidores de correo'), { permanent: last ? isPermanent(last) : true });
}

// ---------- Cola de reintentos (se guarda en disco para no perder correos si se reinicia) ----------
let queue = null;
let timer = null;
const loadQueue = () => {
  if (!queue) {
    try {
      const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
      queue = V.isSealed(raw) ? V.openJson(raw, 'cola-correo').value : raw;
    } catch { queue = []; }
  }
  return queue;
};
const saveQueue = () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(V.enabled() ? V.sealJson(queue, 'cola-correo') : queue), { mode: 0o600 }); // cifrada: lleva el contenido de los correos
};

function enqueue(msg, error) {
  loadQueue().push({ ...msg, attempts: 1, next: Date.now() + RETRY_MINUTES[0] * 60000, error: String(error.message || error) });
  saveQueue();
  startRetries();
}

async function processQueue(opts = {}) {
  const q = loadQueue();
  const now = opts.now || Date.now(); // opts.now solo en pruebas
  for (const item of [...q]) {
    if (item.next > now) continue;
    try {
      await deliver(item, opts);
      q.splice(q.indexOf(item), 1);
      console.log(`[correo propio] Entregado tras ${item.attempts + 1} intentos a ${item.to}`);
    } catch (e) {
      item.attempts++;
      item.error = String(e.message);
      if (isPermanent(e) || item.attempts > RETRY_MINUTES.length) {
        q.splice(q.indexOf(item), 1);
        console.error(`[correo propio] No se pudo entregar a ${item.to}: ${e.message}`);
      } else item.next = now + RETRY_MINUTES[item.attempts - 1] * 60000;
    }
  }
  saveQueue();
}

function startRetries() {
  if (timer) return;
  timer = setInterval(() => processQueue().catch((e) => console.error('[correo propio]', e.message)), 60000);
  timer.unref();
}

// Envía; si el fallo es temporal lo deja en la cola para reintentarlo
async function send(msg, opts) {
  try {
    return await deliver(msg, opts);
  } catch (e) {
    if (isPermanent(e)) throw e;
    enqueue(msg, e);
    console.warn(`[correo propio] ${msg.to}: fallo temporal (${e.message}); se reintentará`);
    return { queued: true };
  }
}

function status() {
  return { enabled: enabled(), from: fromEmail(), dkim: !!dkimOptions(), selector: selector(), pending: loadQueue().length };
}

if (enabled() && loadQueue().length) startRetries();

module.exports = { enabled, send, deliver, processQueue, status, mxHosts, dkimKey, KEY_FILE, QUEUE_FILE, selector, fromDomain };
