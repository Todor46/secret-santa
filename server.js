// Tehnovi Secret Santa: zero-dependency Node server (Node 22+, built-in SQLite)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (ADMIN_PASSWORD.length < 8) {
  console.error('ADMIN_PASSWORD env var is required (min 8 characters).');
  process.exit(1);
}

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.accessSync(DATA_DIR, fs.constants.W_OK);
} catch (e) {
  console.error(`DATA_DIR "${DATA_DIR}" is not writable: ${e.message}. Check the volume mount and permissions.`);
  process.exit(1);
}
console.log(`Using database in ${DATA_DIR}`);
const db = new DatabaseSync(path.join(DATA_DIR, 'santa.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS participants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    wishlist TEXT NOT NULL DEFAULT '',
    giftee_id INTEGER,
    revealed_at TEXT
  );
`);

const DEFAULTS = {
  title: process.env.EVENT_TITLE || 'Tehnovi Secret Santa',
  budget: process.env.BUDGET || '30 EUR',
  date: process.env.EXCHANGE_DATE || '25 December',
  drawn: '0',
};
for (const [k, v] of Object.entries(DEFAULTS)) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(k, v);
}
const getSettings = () =>
  Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
const setSetting = (k, v) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

// ---------- helpers ----------
const newToken = () => crypto.randomBytes(16).toString('base64url');
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Random single cycle: everyone gives to the next person in a shuffled ring.
// Guarantees nobody draws themselves (needs 3+ people to avoid pure swaps).
function drawCycle(ids) {
  const a = ids.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  const map = new Map();
  a.forEach((id, i) => map.set(id, a[(i + 1) % a.length]));
  return map;
}

// naive rate limit for failed admin logins and token guesses
const fails = new Map();
function tooMany(ip) {
  const now = Date.now();
  const rec = (fails.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  fails.set(ip, rec);
  return rec.length >= 20;
}
const noteFail = (ip) => fails.set(ip, [...(fails.get(ip) || []), Date.now()]);

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}
const json = (res, status, obj) => send(res, status, obj);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 20_000) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

const PUBLIC = path.join(__dirname, 'public');
const page = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

// ---------- server ----------
http.createServer(async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // pages
    if (req.method === 'GET' && p === '/') return send(res, 200, page('home.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p.startsWith('/g/')) return send(res, 200, page('index.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/admin') return send(res, 200, page('admin.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, 'ok', 'text/plain');

    // ----- participant API -----
    const m = p.match(/^\/api\/me\/([A-Za-z0-9_-]{16,40})(?:\/(wishlist|reveal))?$/);
    if (m) {
      if (tooMany(ip)) return json(res, 429, { error: 'Too many attempts. Try later.' });
      const me = db.prepare('SELECT * FROM participants WHERE token = ?').get(m[1]);
      if (!me) { noteFail(ip); return json(res, 404, { error: 'Link not valid.' }); }
      const s = getSettings();
      const base = { name: me.name, title: s.title, budget: s.budget, date: s.date, drawn: s.drawn === '1', wishlist: me.wishlist };

      if (req.method === 'GET' && !m[2]) {
        return json(res, 200, { ...base, revealed: !!me.revealed_at });
      }
      if (req.method === 'PUT' && m[2] === 'wishlist') {
        const body = await readBody(req);
        const wishlist = clean(body.wishlist, 1000);
        db.prepare('UPDATE participants SET wishlist = ? WHERE id = ?').run(wishlist, me.id);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && m[2] === 'reveal') {
        if (s.drawn !== '1' || !me.giftee_id) return json(res, 409, { error: 'The draw has not happened yet.' });
        const g = db.prepare('SELECT name, wishlist FROM participants WHERE id = ?').get(me.giftee_id);
        if (!me.revealed_at) db.prepare("UPDATE participants SET revealed_at = datetime('now') WHERE id = ?").run(me.id);
        return json(res, 200, { giftee: { name: g.name, wishlist: g.wishlist } });
      }
      return json(res, 405, { error: 'Method not allowed' });
    }

    // ----- admin API -----
    if (p.startsWith('/api/admin/')) {
      if (tooMany(ip)) return json(res, 429, { error: 'Too many attempts. Try later.' });
      if (!safeEqual(req.headers['x-admin-password'] || '', ADMIN_PASSWORD)) {
        noteFail(ip);
        return json(res, 401, { error: 'Wrong password.' });
      }
      const s = getSettings();
      const drawn = s.drawn === '1';

      // NOTE: no admin endpoint ever returns giftee_id or names of giftees.
      if (req.method === 'GET' && p === '/api/admin/state') {
        const rows = db.prepare('SELECT id, name, token, wishlist, revealed_at FROM participants ORDER BY name COLLATE NOCASE').all();
        return json(res, 200, {
          settings: { title: s.title, budget: s.budget, date: s.date },
          drawn,
          participants: rows.map((r) => ({
            id: r.id, name: r.name, token: r.token,
            hasWishlist: r.wishlist.length > 0, revealed: !!r.revealed_at,
          })),
        });
      }
      if (req.method === 'PUT' && p === '/api/admin/settings') {
        const b = await readBody(req);
        setSetting('title', clean(b.title, 80) || DEFAULTS.title);
        setSetting('budget', clean(b.budget, 40) || DEFAULTS.budget);
        setSetting('date', clean(b.date, 60) || DEFAULTS.date);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/admin/participants') {
        if (drawn) return json(res, 409, { error: 'Draw already done. Reset it first.' });
        const b = await readBody(req);
        const names = (Array.isArray(b.names) ? b.names : []).map((n) => clean(n, 60)).filter(Boolean).slice(0, 200);
        const ins = db.prepare('INSERT INTO participants (name, token) VALUES (?, ?)');
        for (const n of names) ins.run(n, newToken());
        return json(res, 200, { added: names.length });
      }
      const del = p.match(/^\/api\/admin\/participants\/(\d+)$/);
      if (req.method === 'DELETE' && del) {
        if (drawn) return json(res, 409, { error: 'Draw already done. Reset it first.' });
        db.prepare('DELETE FROM participants WHERE id = ?').run(Number(del[1]));
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/admin/draw') {
        if (drawn) return json(res, 409, { error: 'Already drawn.' });
        const ids = db.prepare('SELECT id FROM participants').all().map((r) => r.id);
        if (ids.length < 3) return json(res, 400, { error: 'Need at least 3 participants.' });
        const map = drawCycle(ids);
        const upd = db.prepare('UPDATE participants SET giftee_id = ?, revealed_at = NULL WHERE id = ?');
        db.exec('BEGIN');
        try { for (const [giver, receiver] of map) upd.run(receiver, giver); setSetting('drawn', '1'); db.exec('COMMIT'); }
        catch (e) { db.exec('ROLLBACK'); throw e; }
        return json(res, 200, { ok: true, count: ids.length });
      }
      if (req.method === 'POST' && p === '/api/admin/reset') {
        db.exec('BEGIN');
        db.prepare('UPDATE participants SET giftee_id = NULL, revealed_at = NULL').run();
        setSetting('drawn', '0');
        db.exec('COMMIT');
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'Not found' });
    }

    return send(res, 404, 'Not found', 'text/plain');
  } catch (e) {
    console.error(e);
    return json(res, 400, { error: 'Bad request' });
  }
}).listen(PORT, () => console.log(`Secret Santa listening on :${PORT}`));
