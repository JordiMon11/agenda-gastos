// Envío de correos: Brevo (API HTTPS), SMTP, o si no hay nada configurado se guardan en data/outbox como .html
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const { DATA_DIR } = require('./db');
const own = require('./mailserver');
const gmail = require('./gmail');
const D = require('./dates');

const OUTBOX = path.join(DATA_DIR, 'outbox');
const APP_URL = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || '';
const eur = (n) => new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(n || 0);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const useBrevo = () => !!(process.env.BREVO_API_KEY && process.env.MAIL_FROM_EMAIL);
const useSmtp = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const useOwn = () => own.enabled();
const useGmail = () => gmail.configured();
const configured = () => useGmail() || useOwn() || useBrevo() || useSmtp();
const mode = () => (useGmail() ? 'gmail' : useOwn() ? 'propio' : useBrevo() ? 'brevo' : useSmtp() ? 'smtp' : 'simulado');
let transporter = null;

async function sendBrevo({ to, subject, html, text }) {
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: process.env.MAIL_FROM_EMAIL, name: process.env.MAIL_FROM_NAME || 'Agenda de Gastos' },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
    }),
  });
  if (!r.ok) throw new Error(`Brevo ${r.status}: ${await r.text()}`);
}

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

async function send({ to, subject, html, text = htmlToText(html) }) {
  if (!configured()) {
    fs.mkdirSync(OUTBOX, { recursive: true });
    const file = path.join(OUTBOX, `${Date.now()}-${subject.replace(/[^\w\-áéíóúñ ]/gi, '').slice(0, 40).trim()}.html`);
    fs.writeFileSync(file, `<!-- Para: ${esc(to)} | Asunto: ${esc(subject)} -->\n${html}`);
    console.log(`[correo simulado] Para ${to}: "${subject}" -> ${file}`);
    return { simulated: true, file };
  }
  if (useGmail()) {
    await gmail.send({ to, subject, html, text });
    console.log(`[correo] Enviado con Gmail (${gmail.email()}) a ${to}: "${subject}"`);
    return { sent: true };
  }
  if (useOwn()) {
    const r = await own.send({ to, subject, html, text });
    console.log(`[correo propio] ${r.queued ? 'En cola' : 'Entregado'} a ${to}: "${subject}"`);
    return r.queued ? { queued: true } : { sent: true };
  }
  if (useBrevo()) await sendBrevo({ to, subject, html, text });
  else await getTransporter().sendMail({ from: { name: process.env.MAIL_FROM_NAME || 'Agenda de Gastos', address: process.env.MAIL_FROM || process.env.SMTP_USER }, to, subject, html, text });
  console.log(`[correo] Enviado a ${to}: "${subject}"`);
  return { sent: true };
}

// ---------- Plantillas ----------
// Diseño corporativo con los colores del logo. Tablas e estilos en línea para que se vea igual en Gmail, Outlook y Apple Mail.
const BRAND = { navy: '#0b2d4f', navy2: '#0f3d5e', teal: '#2a9d8f', ink: '#0f172a', text: '#334155', muted: '#64748b', line: '#e6eaf0', bg: '#f1f4f8' };
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const LOGO_URL = APP_URL ? `${APP_URL.replace(/\/+$/, '')}/icons/logo-email.png` : '';
const dot = (color) =>
  `<span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${esc(color)};margin-right:8px;vertical-align:middle"></span>`;
const button = (label, href = APP_URL) =>
  href
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:10px"><tr><td style="border-radius:10px;background:${BRAND.navy}">
        <a href="${esc(href)}" style="display:inline-block;padding:13px 26px;font-family:${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px">${label}</a>
       </td></tr></table>`
    : '';

const REASONS = {
  avisos: 'Recibes este correo porque tienes activados los avisos en Agenda de Gastos. Puedes cambiarlos en <b>Ajustes → Notificaciones</b>.',
  seguridad: 'Te enviamos este aviso de seguridad para proteger tu cuenta. Estos correos no se pueden desactivar.',
  cuenta: 'Has recibido este correo por una acción relacionada con tu cuenta de Agenda de Gastos.',
};

function layout(preheader, title, body, reason = 'avisos') {
  const year = new Date().getFullYear();
  const logo = LOGO_URL
    ? `<img src="${esc(LOGO_URL)}" width="44" height="44" alt="Agenda de Gastos" style="display:block;border:0;width:44px;height:44px">`
    : `<div style="width:44px;height:44px;border-radius:12px;background:${BRAND.navy};color:#fff;font:800 20px/44px ${FONT};text-align:center">€</div>`;
  const link = (href, label) => `<a href="${esc(href)}" style="color:${BRAND.muted};text-decoration:underline">${label}</a>`;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(title.replace(/<[^>]+>/g, ''))}</title></head>
  <body style="margin:0;padding:0;background:${BRAND.bg};font-family:${FONT};color:${BRAND.ink};-webkit-font-smoothing:antialiased">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.bg};padding:32px 12px"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px">
      <tr><td style="padding:0 4px 18px">
        <table role="presentation" cellpadding="0" cellspacing="0"><tr>
          <td style="vertical-align:middle">${logo}</td>
          <td style="padding-left:12px;vertical-align:middle">
            <div style="font-size:17px;font-weight:800;color:${BRAND.navy};letter-spacing:-.2px">Agenda de Gastos</div>
            <div style="font-size:12px;color:${BRAND.muted}">Tus finanzas, en orden</div>
          </td>
        </tr></table>
      </td></tr>
      <tr><td style="background:#ffffff;border-radius:16px;border:1px solid ${BRAND.line};overflow:hidden">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr><td style="height:5px;line-height:5px;font-size:0;background:${BRAND.navy};background-image:linear-gradient(90deg,${BRAND.navy},${BRAND.teal})">&nbsp;</td></tr>
          <tr><td style="padding:32px 32px 30px">
            <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;font-weight:800;letter-spacing:-.3px;color:${BRAND.ink}">${title}</h1>
            <div style="font-size:15px;line-height:1.65;color:${BRAND.text}">${body}</div>
          </td></tr>
        </table>
      </td></tr>
      <tr><td style="padding:22px 16px 0;color:${BRAND.muted};font-size:12px;line-height:1.6;text-align:center">
        ${REASONS[reason] || REASONS.avisos}<br>
        Este es un mensaje automático: por favor, no respondas a este correo.
        ${APP_URL ? `<br><br>${link(APP_URL, 'Abrir Agenda de Gastos')} &nbsp;·&nbsp; ${link(APP_URL.replace(/\/+$/, '') + '/privacidad.html', 'Privacidad')} &nbsp;·&nbsp; ${link(APP_URL.replace(/\/+$/, '') + '/condiciones.html', 'Condiciones')}` : ''}
        <br><br>© ${year} Agenda de Gastos
      </td></tr>
    </table>
  </td></tr></table></body></html>`;
}

// Versión en texto plano (la usan algunos lectores de correo y mejora la entrega: menos spam)
function htmlToText(html) {
  return String(html)
    .replace(/<(style|head|title)[\s\S]*?<\/\1>/gi, '')
    .replace(/<div style="display:none[\s\S]*?<\/div>/i, '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, label) => `${label.replace(/<[^>]+>/g, '').trim()} (${href})`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h1|li|table)>/gi, '\n')
    .replace(/<\/td>/gi, '  ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#847;|&zwnj;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const row = (label, value) =>
  `<tr><td style="padding:12px 0;color:${BRAND.muted};border-bottom:1px solid ${BRAND.line}">${label}</td>
   <td style="padding:12px 0;text-align:right;font-weight:600;color:${BRAND.ink};border-bottom:1px solid ${BRAND.line}">${value}</td></tr>`;
const details = (rows) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 22px;font-size:14px;border-top:1px solid ${BRAND.line}">${rows}</table>`;
const P = (html, last) => `<p style="margin:0 0 ${last ? 0 : 14}px">${html}</p>`;
const note = (html) => `<p style="margin:20px 0 0;color:${BRAND.muted};font-size:13px;line-height:1.6">${html}</p>`;
const callout = (html, tone = 'info') => {
  const t = { info: ['#eef6f5', BRAND.teal], warn: ['#fff7ed', '#ea580c'], danger: ['#fef2f2', '#dc2626'] }[tone];
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 20px"><tr>
    <td style="background:${t[0]};border-left:4px solid ${t[1]};border-radius:8px;padding:14px 16px;font-size:14px;line-height:1.6;color:${BRAND.ink}">${html}</td></tr></table>`;
};
const big = (txt) => `<div style="font-size:36px;font-weight:800;color:${BRAND.navy};letter-spacing:-.6px;margin:4px 0 14px">${txt}</div>`;
const hello = (user) => `Hola, ${esc(String(user.name || '').split(' ')[0] || 'hola')}:`;

function welcomeEmail(user) {
  return {
    to: user.email,
    subject: 'Bienvenido a Agenda de Gastos',
    html: layout(
      'Tu cuenta está lista. Esto es lo que recibirás en este correo.',
      'Te damos la bienvenida',
      `${P(hello(user))}
       ${P('Tu cuenta de <b>Agenda de Gastos</b> se ha creado correctamente y está vinculada a esta dirección de correo. A partir de ahora te escribiremos aquí para:')}
       <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px">
        <tr><td style="padding:6px 0">${dot(BRAND.navy)}<b>Recordarte tus pagos fijos</b> antes de cada cobro.</td></tr>
        <tr><td style="padding:6px 0">${dot(BRAND.teal)}<b>Enviarte un resumen semanal</b> cada lunes con tus gastos.</td></tr>
        <tr><td style="padding:6px 0">${dot('#94a3b8')}<b>Avisarte de la actividad importante</b> de tu cuenta.</td></tr>
       </table>
       ${button('Empezar ahora')}
       ${note('Puedes elegir qué correos recibes en <b>Ajustes → Notificaciones</b>. Te recomendamos activar la verificación en dos pasos en <b>Seguridad</b>.')}`,
      'cuenta'
    ),
  };
}

function reminderEmail(user, rec, due, daysLeft, cat) {
  const whenShort = daysLeft === 0 ? 'hoy' : daysLeft === 1 ? 'mañana' : `en ${daysLeft} días`;
  return {
    to: user.email,
    subject: `Recordatorio de pago: ${rec.name} · ${eur(rec.amount)} ${whenShort}`,
    html: layout(
      `${rec.name} (${eur(rec.amount)}) se cobra ${whenShort}.`,
      `Próximo pago: ${esc(rec.name)}`,
      `${P(hello(user))}
       ${P(`Te recordamos que <b>${whenShort}</b> se cargará el siguiente pago:`)}
       ${big(eur(rec.amount))}
       ${details(`${row('Concepto', esc(rec.name))}
        ${row('Fecha de cobro', esc(D.fmtLong(due)))}
        ${row('Categoría', dot(cat.color) + esc(cat.name))}
        ${rec.place ? row('Comercio', esc(rec.place)) : ''}`)}
       ${callout('Comprueba que tienes saldo suficiente en la cuenta para evitar devoluciones o comisiones.')}
       ${button('Ver mis pagos fijos')}`
    ),
  };
}

function weeklyEmail(user, s) {
  const diff = s.prevTotal ? ((s.total - s.prevTotal) / s.prevTotal) * 100 : null;
  const diffTxt =
    diff === null
      ? ''
      : `<span style="display:inline-block;padding:5px 12px;border-radius:99px;font-size:13px;font-weight:600;background:${diff > 0 ? '#fef2f2' : '#ecfdf5'};color:${diff > 0 ? '#dc2626' : '#047857'}">${diff > 0 ? '▲ +' : '▼ −'}${Math.abs(diff).toFixed(0)}% respecto a la semana anterior</span>`;
  const max = Math.max(1, ...s.byDay.map((d) => d.total));
  const days = s.byDay
    .map(
      (d) => `<tr><td style="padding:6px 0;width:84px;color:${BRAND.muted};font-size:13px">${d.name}</td>
      <td style="padding:6px 0"><div style="background:#e7f3f1;border-radius:6px"><div style="background:${BRAND.teal};height:10px;border-radius:6px;width:${Math.max(d.total ? 3 : 0, Math.round((d.total / max) * 100))}%"></div></div></td>
      <td style="padding:6px 0 6px 12px;text-align:right;width:90px;font-size:13px;font-weight:600;color:${BRAND.ink}">${eur(d.total)}</td></tr>`
    )
    .join('');
  const cats = s.byCategory
    .map((c) => row(`${dot(c.color)}${esc(c.name)} <span style="color:#94a3b8">· ${c.count}</span>`, eur(c.total)))
    .join('');
  const h2 = (t) => `<div style="font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:${BRAND.muted};margin:26px 0 8px">${t}</div>`;
  return {
    to: user.email,
    subject: `Tu resumen semanal: ${eur(s.total)} en gastos`,
    html: layout(
      `Del ${s.from} al ${s.to} gastaste ${eur(s.total)}.`,
      'Resumen semanal',
      `${P(`${hello(user)} este es el resumen de tus gastos del <b>${esc(s.from)}</b> al <b>${esc(s.to)}</b>.`)}
       ${big(eur(s.total))}
       ${diffTxt}
       ${h2('En cifras')}
       ${details(`${row('Número de gastos', s.count)}
        ${row('Media diaria', eur(s.avgPerDay))}
        ${s.top ? row('Mayor gasto', `${esc(s.top.name)} · ${eur(s.top.amount)}`) : ''}`)}
       ${h2('Por día')}
       <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${days}</table>
       ${h2('Por categoría')}
       ${details(cats || `<tr><td style="padding:12px 0;color:#94a3b8">No registraste gastos esta semana.</td></tr>`)}
       ${button('Ver el informe completo')}`
    ),
  };
}

const when = () => new Date().toLocaleString('es-ES', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Europe/Madrid' });
const notYou = (extra = '') =>
  callout(`<b>¿No has sido tú?</b> Entra en la app, ve a <b>Seguridad</b>, cierra las demás sesiones y cambia tu contraseña de inmediato.${extra}`, 'warn');

function newLoginEmail(user, device, ip) {
  return {
    to: user.email,
    subject: 'Aviso de seguridad: nuevo inicio de sesión',
    html: layout(
      `Se ha accedido a tu cuenta desde ${device}.`,
      'Nuevo inicio de sesión en tu cuenta',
      `${P(hello(user))}
       ${P('Hemos detectado un inicio de sesión en tu cuenta desde un dispositivo que no habías usado antes:')}
       ${details(`${row('Dispositivo', esc(device))}${row('Dirección IP', esc(ip))}${row('Fecha y hora', esc(when()))}`)}
       ${P('Si has sido tú, no tienes que hacer nada.')}
       ${notYou()}`,
      'seguridad'
    ),
  };
}
function lockedEmail(user, ip) {
  return {
    to: user.email,
    subject: 'Aviso de seguridad: acceso bloqueado temporalmente',
    html: layout(
      'Hemos bloqueado el acceso durante 15 minutos tras varios intentos fallidos.',
      'Acceso bloqueado temporalmente',
      `${P(hello(user))}
       ${P('Se han producido <b>5 intentos seguidos</b> de inicio de sesión con una contraseña incorrecta. Para proteger tu cuenta, hemos bloqueado el acceso durante <b>15 minutos</b>.')}
       ${details(`${row('Dirección IP', esc(ip))}${row('Fecha y hora', esc(when()))}`)}
       ${callout('Si no has sido tú, te recomendamos cambiar tu contraseña y activar la <b>verificación en dos pasos</b> en el apartado <b>Seguridad</b>.', 'warn')}`,
      'seguridad'
    ),
  };
}
function securityChangeEmail(user, text) {
  return {
    to: user.email,
    subject: 'Aviso de seguridad: cambio en tu cuenta',
    html: layout(
      text,
      'Cambio de seguridad en tu cuenta',
      `${P(hello(user))}
       ${callout(esc(text), 'info')}
       ${details(row('Fecha y hora', esc(when())))}
       ${notYou()}`,
      'seguridad'
    ),
  };
}

function resetEmail(user, link) {
  return {
    to: user.email,
    subject: 'Restablece tu contraseña',
    html: layout(
      'Enlace para crear una contraseña nueva. Caduca en 1 hora.',
      'Restablecer contraseña',
      `${P(hello(user))}
       ${P('Hemos recibido una solicitud para restablecer la contraseña de tu cuenta. Pulsa el botón para crear una nueva:')}
       ${button('Crear contraseña nueva', link)}
       ${note(`Por seguridad, el enlace caduca en <b>1 hora</b> y solo puede usarse una vez. Si el botón no funciona, copia esta dirección en tu navegador:<br><a href="${esc(link)}" style="color:${BRAND.navy};word-break:break-all">${esc(link)}</a>`)}
       ${note('Si no has solicitado este cambio, ignora este correo: tu contraseña seguirá siendo la misma.')}`,
      'cuenta'
    ),
  };
}

function testEmail(user) {
  return {
    to: user.email,
    subject: 'Prueba de correo de Agenda de Gastos',
    html: layout(
      'Los correos de la aplicación funcionan correctamente.',
      'Todo funciona correctamente',
      `${P(hello(user))}
       ${P('Este es un correo de prueba. Si lo estás leyendo, el envío de correos de Agenda de Gastos está bien configurado y recibirás tus avisos sin problemas.', true)}
       ${note('Si lo has encontrado en la carpeta de spam, márcalo como «No es spam» para que los próximos lleguen a tu bandeja de entrada.')}`,
      'cuenta'
    ),
  };
}


function announcementEmail(user, a) {
  const tone = { warn: 'warn', ok: 'info', info: 'info' }[a.type] || 'info';
  const subj = { warn: 'Aviso importante', ok: 'Novedades', info: 'Aviso' }[a.type] || 'Aviso';
  const first = a.text.split(/[.!?\n]/)[0].slice(0, 70);
  return {
    to: user.email,
    subject: `${subj}: ${first}`,
    html: layout(
      a.text.slice(0, 120),
      { warn: 'Aviso importante', ok: 'Buenas noticias', info: 'Aviso para los usuarios' }[a.type] || 'Aviso',
      `${P(hello(user))}
       ${callout(esc(a.text).replace(/\n/g, '<br>'), tone)}
       ${a.endsAt ? note(`Este aviso estará visible en la app hasta el ${esc(new Date(a.endsAt).toLocaleString('es-ES', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Madrid' }))}.`) : ''}
       ${button('Abrir Agenda de Gastos')}`,
      'cuenta'
    ),
  };
}

function inviteEmail(email, inviter, link, expiresAt) {
  const exp = new Date(expiresAt).toLocaleString('es-ES', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Madrid' });
  return {
    to: email,
    subject: `${inviter.name || 'El administrador'} te invita a Agenda de Gastos`,
    html: layout(
      'Tienes una invitación para crear tu cuenta en Agenda de Gastos.',
      'Te han invitado a Agenda de Gastos',
      `${P('Hola:')}
       ${P(`<b>${esc(inviter.name || 'El administrador')}</b> te ha invitado a usar <b>Agenda de Gastos</b>, una aplicación privada para organizar tus gastos, pagos fijos y ahorros.`)}
       ${P('Pulsa el botón para crear tu cuenta:')}
       ${button('Aceptar la invitación', link)}
       ${note(`La invitación es personal, sirve una sola vez y caduca el <b>${esc(exp)}</b>. Si el botón no funciona, copia esta dirección en tu navegador:<br><a href="${esc(link)}" style="color:${BRAND.navy};word-break:break-all">${esc(link)}</a>`)}
       ${note('Si no esperabas esta invitación, puedes ignorar este correo.')}`,
      'cuenta'
    ),
  };
}

module.exports = { send, configured, mode, useBrevo, welcomeEmail, reminderEmail, weeklyEmail, testEmail, newLoginEmail, lockedEmail, securityChangeEmail, resetEmail, announcementEmail, inviteEmail, htmlToText, OUTBOX };
