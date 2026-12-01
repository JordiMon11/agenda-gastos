// Pruebas del servidor de correo propio con un servidor SMTP falso en local
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-correo-'));
process.env.DATA_DIR = DIR;
process.env.MAIL_DIRECT = 'true';
process.env.MAIL_FROM_EMAIL = 'avisos@midominio.test';
process.env.DKIM_PRIVATE_KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

const own = require('../server/mailserver');
let server, port;
let reply = { rcpt: '250 OK' };
const received = [];

before(async () => {
  server = net.createServer((sock) => {
    let data = false, buf = '', msg = '';
    sock.write('220 falso ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') { data = false; received.push(msg); msg = ''; sock.write('250 Aceptado\r\n'); } else msg += line + '\r\n';
        } else if (/^EHLO/i.test(line)) sock.write('250-falso\r\n250 8BITMIME\r\n');
        else if (/^MAIL/i.test(line)) sock.write('250 OK\r\n');
        else if (/^RCPT/i.test(line)) sock.write(reply.rcpt + '\r\n');
        else if (/^DATA/i.test(line)) { data = true; sock.write('354 Adelante\r\n'); }
        else if (/^QUIT/i.test(line)) sock.end('221 Adiós\r\n');
        else sock.write('250 OK\r\n');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => server.close());

const resolveMx = async () => [{ exchange: '127.0.0.1', priority: 10 }];

test('entrega directa al servidor del destinatario, firmada con DKIM', async () => {
  reply.rcpt = '250 OK';
  const r = await own.deliver({ to: 'ana@destino.test', subject: 'Hola', html: '<p>Prueba</p>' }, { port, resolveMx });
  assert.equal(r.sent, true);
  const m = received.at(-1);
  assert.match(m, /DKIM-Signature: .*d=midominio\.test/s);
  assert.match(m, /s=agenda/);
  assert.match(m, /From: .*avisos@midominio\.test/);
  assert.match(m, /Subject: Hola/);
});

test('error temporal: queda en cola y se reintenta; error definitivo: no', async () => {
  reply.rcpt = '451 Vuelve luego';
  const r = await own.send({ to: 'beto@destino.test', subject: 'Cola', html: '<p>x</p>' }, { port, resolveMx });
  assert.equal(r.queued, true);
  assert.equal(own.status().pending, 1);

  reply.rcpt = '250 OK';
  const antes = received.length;
  await own.processQueue({ port, resolveMx, now: Date.now() + 10 * 60000 });
  assert.equal(own.status().pending, 0);
  assert.equal(received.length, antes + 1);

  reply.rcpt = '550 No existe';
  await assert.rejects(own.send({ to: 'nadie@destino.test', subject: 'X', html: 'x' }, { port, resolveMx }), /550/);
});
