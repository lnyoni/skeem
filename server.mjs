import http from 'node:http';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import settings from './config.js';

const db = new DatabaseSync(process.env.SKEEM_DB || 'skeem-demo.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS payments (
    session TEXT NOT NULL, request TEXT NOT NULL, receipt TEXT NOT NULL,
    PRIMARY KEY(session, request)
  )`);
const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
  .replace('<html lang="en">', '<html lang="en" data-server="true">');
const config = readFileSync(new URL('./config.js', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');

http.createServer(async (req, res) => {
  const send = (status, value, type = 'application/json') => {
    res.writeHead(status, {'Content-Type':type, 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'});
    res.end(type === 'application/json' ? JSON.stringify(value) : value);
  };
  try {
    if (req.method === 'GET' && ['/', '/index.html'].includes(req.url)) return send(200, html, 'text/html; charset=utf-8');
    if (req.method === 'GET' && req.url === '/config.js') return send(200, config, 'application/javascript');
    if (req.url !== '/api/payments') return send(404, {error:'Unknown endpoint'});
    const token = req.headers.cookie?.match(/(?:^|; )skeem_session=([a-f0-9]{64})(?:;|$)/)?.[1];
    let session = token && hash(token);
    if (!session || !db.prepare('SELECT id FROM sessions WHERE id=?').get(session)) {
      if (req.method !== 'GET') return send(401, {error:'Open the demo first'});
      const fresh = randomBytes(32).toString('hex');
      session = hash(fresh);
      db.prepare('INSERT INTO sessions VALUES (?)').run(session);
      res.setHeader('Set-Cookie', 'skeem_session='+fresh+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000'+(process.env.NODE_ENV === 'production' ? '; Secure' : ''));
    }
    if (req.method === 'GET') {
      const rows = db.prepare('SELECT receipt FROM payments WHERE session=? ORDER BY rowid DESC').all(session);
      return send(200, rows.map(row => JSON.parse(row.receipt)));
    }
    if (req.method !== 'POST') return send(405, {error:'Unsupported method'});
    if (req.headers['content-type'] !== 'application/json') return send(415, {error:'Expected JSON'});
    let size = 0;
    const chunks = [];
    for await (const part of req) {
      size += part.length;
      if (size > 4096) return send(413, {error:'Request too large'});
      chunks.push(part);
    }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks)); } catch { return send(400, {error:'Invalid JSON'}); }
    const {key, amount, person, job, note} = input || {};
    if (typeof key !== 'string' || !/^[a-f0-9-]{36}$/.test(key) || !Number.isInteger(amount) ||
        amount < 100 || amount > 1000000 || typeof job !== 'boolean' || typeof note !== 'string' ||
        note.length > 160 || typeof person?.name !== 'string' || !person.name.trim() || person.name.length > 70 ||
        typeof person.phone !== 'string' || !/^[+0-9 ()-]{8,25}$/.test(person.phone)) return send(400, {error:'Invalid demo payment'});
    const payment = {amount, person:{name:person.name.trim(),phone:person.phone}, job, note:job ? note.trim() : ''};
    const existing = db.prepare('SELECT receipt FROM payments WHERE session=? AND request=?').get(session,key);
    if (existing) {
      const saved = JSON.parse(existing.receipt);
      const same = Object.keys(payment).every(k => JSON.stringify(payment[k]) === JSON.stringify(saved[k]));
      return send(same ? 200 : 409, same ? saved : {error:'Request key already used'});
    }
    const receipt = {...payment, rate:settings.rate, fee:settings.feeCents, ref:'SK-'+randomUUID(), paidAt:new Date().toISOString(), status:'simulated'};
    db.prepare('INSERT INTO payments VALUES (?,?,?)').run(session,key,JSON.stringify(receipt));
    send(201, receipt);
  } catch {
    send(500, {error:'Demo storage unavailable'});
  }
}).listen(Number(process.env.PORT || 4300), process.env.HOST || '127.0.0.1');
