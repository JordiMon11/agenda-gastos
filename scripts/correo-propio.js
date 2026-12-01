// Asistente del servidor de correo propio (sin Brevo, sin límites).
//
//   npm run correo -- preparar tudominio.es [IP-pública]   Crea la clave DKIM y te dice qué poner en el DNS
//   npm run correo -- comprobar tudominio.es               Revisa el DNS y si el puerto 25 está abierto
//   npm run correo -- probar tu-correo@gmail.com            Envía un correo de prueba de verdad
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;
const path = require('path');

const own = require('../server/mailserver');
const [cmd, arg, ip] = process.argv.slice(2);
const ok = (t) => console.log(`  ✅ ${t}`);
const bad = (t) => console.log(`  ❌ ${t}`);
const info = (t) => console.log(`     ${t}`);

function publicKeyB64(privatePem) {
  return crypto.createPublicKey(privatePem).export({ type: 'spki', format: 'der' }).toString('base64');
}

function preparar(domain) {
  if (!domain || !domain.includes('.')) return console.log('Uso: npm run correo -- preparar tudominio.es [IP-pública-del-equipo]');
  let pem = own.dkimKey();
  if (!pem) {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.mkdirSync(path.dirname(own.KEY_FILE), { recursive: true });
    fs.writeFileSync(own.KEY_FILE, pem, { mode: 0o600 });
    console.log(`\nClave DKIM creada en ${own.KEY_FILE} (guárdala, no la compartas).`);
  } else console.log('\nYa existe una clave DKIM; se reutiliza.');
  const sel = own.selector();
  const spf = ip ? `v=spf1 ip4:${ip} -all` : 'v=spf1 a mx -all';
  console.log(`
1) Añade estos registros en el panel DNS de tu dominio (${domain}):

   Tipo  Nombre                     Valor
   ----  -------------------------  -----------------------------------------------
   TXT   @                          ${spf}
   TXT   ${sel}._domainkey          v=DKIM1; k=rsa; p=${publicKeyB64(pem)}
   TXT   _dmarc                     v=DMARC1; p=quarantine; adkim=s; aspf=s
   A     correo                     ${ip || '<IP pública del equipo que envía>'}

   Y pide a tu proveedor de internet/servidor que el DNS INVERSO (PTR) de esa IP sea: correo.${domain}

2) Pon estas variables al arrancar la app (archivo .env o en el panel del servidor):

   MAIL_DIRECT=true
   MAIL_FROM_EMAIL=avisos@${domain}
   MAIL_HOSTNAME=correo.${domain}
${process.env.DKIM_PRIVATE_KEY ? '' : `   (la clave DKIM se lee sola de ${own.KEY_FILE}; en un servidor sin disco
    propio, copia su contenido en la variable DKIM_PRIVATE_KEY)\n`}
3) Cuando el DNS se haya actualizado (de minutos a unas horas):  npm run correo -- comprobar ${domain}
`);
}

function puerto25(host) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port: 25, timeout: 10000 });
    s.once('data', (d) => { resolve(String(d).startsWith('220')); s.end(); });
    s.once('timeout', () => { resolve(false); s.destroy(); });
    s.once('error', () => resolve(false));
  });
}

async function txt(name) {
  try { return (await dns.resolveTxt(name)).map((r) => r.join('')); } catch { return []; }
}

async function comprobar(domain) {
  domain = domain || own.fromDomain();
  if (!domain) return console.log('Uso: npm run correo -- comprobar tudominio.es');
  console.log(`\nComprobando ${domain}...\n`);
  let fallos = 0;
  const spf = (await txt(domain)).find((t) => t.startsWith('v=spf1'));
  spf ? ok(`SPF: ${spf}`) : (fallos++, bad('Falta el registro SPF (TXT en @)'));
  const dkim = (await txt(`${own.selector()}._domainkey.${domain}`)).find((t) => t.includes('v=DKIM1'));
  const pem = own.dkimKey();
  if (!dkim) (fallos++, bad(`Falta el registro DKIM (TXT en ${own.selector()}._domainkey)`));
  else if (pem && !dkim.replace(/\s/g, '').includes(publicKeyB64(pem))) (fallos++, bad('El DKIM del DNS no coincide con la clave guardada'));
  else ok('DKIM publicado y coincide con la clave');
  if (!pem) (fallos++, bad('No hay clave DKIM en este equipo: ejecuta «preparar» primero'));
  const dmarc = (await txt(`_dmarc.${domain}`)).find((t) => t.startsWith('v=DMARC1'));
  dmarc ? ok(`DMARC: ${dmarc}`) : (fallos++, bad('Falta el registro DMARC (TXT en _dmarc)'));

  const mx = await own.mxHosts('gmail.com').catch(() => []);
  if (mx[0] && (await puerto25(mx[0]))) ok('El puerto 25 de salida está abierto: se puede entregar a Gmail/Outlook directamente');
  else {
    fallos++;
    bad('El puerto 25 de salida está BLOQUEADO en esta red');
    info('Pasa en casi todas las conexiones de casa y en Render gratis. Hace falta un servidor (VPS) que lo permita.');
  }
  console.log(fallos ? `\n${fallos} cosa(s) por arreglar.\n` : '\nTodo listo. Prueba: npm run correo -- probar tu-correo@gmail.com\n');
  process.exitCode = fallos ? 1 : 0;
}

async function probar(to) {
  if (!to || !to.includes('@')) return console.log('Uso: npm run correo -- probar tu-correo@gmail.com');
  if (!process.env.MAIL_FROM_EMAIL) return console.log('Falta la variable MAIL_FROM_EMAIL (por ejemplo avisos@tudominio.es)');
  try {
    const r = await own.deliver({
      to,
      subject: 'Prueba del correo propio de Agenda de Gastos',
      html: '<p>Si lees esto, tu servidor de correo propio funciona. 🎉</p><p>Mira si ha llegado a la bandeja de entrada o a spam.</p>',
    });
    ok(`Entregado a ${r.via}: ${r.response}`);
  } catch (e) {
    bad(`No se pudo entregar: ${e.message}`);
    process.exitCode = 1;
  }
}

const cmds = { preparar: () => preparar(arg), comprobar: () => comprobar(arg), probar: () => probar(arg) };
(cmds[cmd] || (() => console.log('Órdenes: preparar <dominio> [IP] | comprobar <dominio> | probar <correo>')))();
