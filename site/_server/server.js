// True World – Spielserver
// Konten, ein Spielstand pro Zugang (weiterspielen auf jedem Gerät), Verwaltung für den Super-Admin.
// Aufgebaut wie der Server von „Die Erben 1980“. Dazu Erfolge (je Zugang) und eine Bestenliste.
// Gemeinsame Anmeldung über spiele.tonisteiner.com (sso.js) und Spielzeit fürs Benutzerkonto (konto.js).
// Keine externen Abhängigkeiten: node:http, node:crypto, node:sqlite (Node >= 22.5).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +(process.env.PORT || 80);
const DATA_DIR = process.env.DATA_DIR || '/data';
const SITE_DIR = process.env.SITE_DIR || path.join(__dirname, '..');
const ADMIN_USER = (process.env.ADMIN_USER || 'thomas').toLowerCase();
const ADMIN_NAME = process.env.ADMIN_NAME || 'Thomas';
const SESSION_DAYS = 30;
const MAX_BODY = 4 * 1024 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'trueworld.db'));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, display TEXT NOT NULL,
  pass TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0,
  must_change INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, last_login INTEGER);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS saves(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL,
  updated INTEGER NOT NULL, firm TEXT, city TEXT, day INTEGER, money REAL);
CREATE TABLE IF NOT EXISTS slots(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
  firm TEXT, city TEXT, day INTEGER, money REAL, UNIQUE(user_id, name));
CREATE TABLE IF NOT EXISTS profile(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, ach TEXT NOT NULL DEFAULT '{}', updated INTEGER);
CREATE TABLE IF NOT EXISTS scores(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, value REAL NOT NULL,
  extra REAL NOT NULL DEFAULT 0, label TEXT, updated INTEGER NOT NULL, PRIMARY KEY(user_id, kind));
`);
const MAX_SLOTS = 5;
const slotName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40);
const metaOf = k => [String((k || {}).firm || '').slice(0, 40), String((k || {}).city || '').slice(0, 30), (k || {}).day | 0, +(k || {}).money || 0];

const now = () => Date.now();
const genPassword = () => {
  const a = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(14), x => a[x % a.length]).join('');
};
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
function checkPw(pw, stored) {
  try {
    const [, s, h] = stored.split('$');
    const hh = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 32, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(hh, Buffer.from(h, 'base64'));
  } catch { return false; }
}

// ---------- Super-Admin anlegen (einmalig) ----------
(function ensureAdmin() {
  if (db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin=1').get().c > 0) return;
  const pw = process.env.ADMIN_PASSWORD || genPassword();
  db.prepare('INSERT INTO users(username,display,pass,is_admin,must_change,created) VALUES(?,?,?,1,1,?)')
    .run(ADMIN_USER, ADMIN_NAME, hashPw(pw), now());
  if (!process.env.ADMIN_PASSWORD) {
    const f = path.join(DATA_DIR, 'admin-erstpasswort.txt');
    fs.writeFileSync(f, `Benutzer: ${ADMIN_USER}\nErst-Passwort: ${pw}\n(Wird beim ersten Login geändert. Diese Datei wird danach automatisch gelöscht.)\n`, { mode: 0o600 });
    console.log(`Super-Admin "${ADMIN_USER}" angelegt. Erst-Passwort steht in ${f}`);
  }
})();

// ---------- Hilfen ----------
function send(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(obj === undefined ? '' : JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((ok, fail) => {
    let size = 0; const parts = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { fail(Object.assign(new Error('zu groß'), { code: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { const t = Buffer.concat(parts).toString('utf8'); ok(t ? JSON.parse(t) : {}); } catch { fail(Object.assign(new Error('ungültiges JSON'), { code: 400 })); } });
    req.on('error', fail);
  });
}
function cookies(req) {
  const o = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return o;
}
const isHttps = req => (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const sessionCookie = (req, token, maxAge) => `twsid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
function currentUser(req) {
  const t = cookies(req).twsid; if (!t) return null;
  const r = db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?').get(t, now());
  return r && !r.disabled ? r : null;
}
const pub = u => ({ username: u.username, display: u.display, admin: !!u.is_admin, mustChange: !!u.must_change });
const validUser = s => typeof s === 'string' && /^[a-z0-9._-]{3,24}$/.test(s);
const validPw = s => typeof s === 'string' && s.length >= 8 && s.length <= 200;

// einfacher Schutz gegen Passwort-Raten
const fails = new Map();
const tooMany = ip => { const f = fails.get(ip); return f && f.n >= 10 && now() - f.t < 10 * 60e3; };
const noteFail = ip => { const f = fails.get(ip); if (!f || now() - f.t > 10 * 60e3) fails.set(ip, { n: 1, t: now() }); else f.n++; };

// ---------- Gemeinsame Anmeldung (spiele.tonisteiner.com) ----------
const sso = require('./sso.js')(db, { game: 'trueworld', sidName: 'twsid', cookies, sessionCookie, isHttps, hashPw, sessionDays: SESSION_DAYS });
// ---------- Spielzeit und Konto-Übersicht (Benutzerkonto auf spiele.tonisteiner.com) ----------
const konto = require('./konto.js')(db, {
  loescheSpielstaende: uid => { for (const t of ['saves', 'slots', 'scores', 'profile']) db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(uid); },
  game: 'trueworld', currentUser, send, readBody,
  slotInfo: uid => { const r = db.prepare('SELECT COUNT(*) belegt, MAX(updated) zuletzt FROM slots WHERE user_id=?').get(uid); const a = db.prepare('SELECT updated FROM saves WHERE user_id=?').get(uid); return { belegt: r.belegt || 0, max: MAX_SLOTS, autosave: !!a, zuletzt: Math.max(r.zuletzt || 0, a ? a.updated : 0) || null }; } });

// ---------- API ----------
async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  // Schreibende Anfragen nur von der eigenen Seite (CSRF-Schutz)
  if (m !== 'GET') {
    const o = req.headers.origin;
    if (o && new URL(o).host !== req.headers.host) return send(res, 403, { error: 'Fremde Herkunft' });
    if (!(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'JSON erwartet' });
  }
  if (await konto.handle(req, res, url)) return;
  if (p === '/api/login' && m === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Versuche – bitte 10 Minuten warten.' });
    const b = await readBody(req);
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(b.username || '').trim().toLowerCase());
    if (!u || !checkPw(String(b.password || ''), u.pass)) {
      // nicht hier bekannt oder anderes Passwort: mit dem Konto von spiele.tonisteiner.com anmelden
      const c = await sso.login(req, res, String(b.username || '').trim().toLowerCase(), String(b.password || ''), ip);
      if (c.user) return send(res, 200, { user: pub(c.user) });
      if (!c.wrong) return send(res, 403, { error: c.error });
      noteFail(ip); return send(res, 401, { error: 'Benutzername oder Passwort falsch.' });
    }
    if (u.disabled) return send(res, 403, { error: 'Dieser Zugang ist gesperrt.' });
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions(token,user_id,created,expires) VALUES(?,?,?,?)').run(token, u.id, now(), now() + SESSION_DAYS * 864e5);
    db.prepare('UPDATE users SET last_login=? WHERE id=?').run(now(), u.id);
    db.prepare('DELETE FROM sessions WHERE expires<?').run(now());
    fails.delete(ip);
    sso.localLogin(req, token);
    return send(res, 200, { user: pub(u) }, { 'Set-Cookie': sessionCookie(req, token, SESSION_DAYS * 86400) });
  }
  if (p === '/api/logout' && m === 'POST') {
    const t = cookies(req).twsid; if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t);
    const central = await sso.logout(req); // auch die gemeinsame Anmeldung beenden
    return send(res, 200, { ok: true }, { 'Set-Cookie': [sessionCookie(req, '', 0), central] });
  }
  const u = currentUser(req);
  if (!u) return send(res, 401, { error: 'Bitte anmelden.' });

  // Jugendschutz aus dem Familien-Abo: Bestenliste für dieses Konto ausgeschaltet
  if ((p === '/api/leaderboard' || p === '/api/score') && u.mp_off) return send(res, 403, { error: 'Die Bestenliste ist für dieses Konto im Familien-Abo ausgeschaltet.' });
  if (p === '/api/me' && m === 'GET') return send(res, 200, { user: pub(u) });
  if (p === '/api/password' && m === 'POST') {
    const b = await readBody(req);
    if (!checkPw(String(b.old || ''), u.pass)) return send(res, 400, { error: 'Das bisherige Passwort stimmt nicht.' });
    if (!validPw(b.new)) return send(res, 400, { error: 'Das neue Passwort braucht mindestens 8 Zeichen.' });
    db.prepare('UPDATE users SET pass=?, must_change=0 WHERE id=?').run(hashPw(b.new), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(u.id, cookies(req).twsid);
    if (u.is_admin) { try { fs.unlinkSync(path.join(DATA_DIR, 'admin-erstpasswort.txt')); } catch {} }
    return send(res, 200, { ok: true });
  }
  if (u.must_change && p !== '/api/me') return send(res, 403, { error: 'Bitte zuerst das Passwort ändern.', mustChange: true });

  // ---------- Spielstand (einer je Zugang) ----------
  if (p === '/api/save' && m === 'GET') {
    const s = db.prepare('SELECT data,updated FROM saves WHERE user_id=?').get(u.id);
    return send(res, 200, s ? { data: s.data, updated: s.updated } : { data: null });
  }
  if (p === '/api/save' && m === 'PUT') {
    const b = await readBody(req), k = b.meta || {};
    if (typeof b.data !== 'string' || !b.data.startsWith('{')) return send(res, 400, { error: 'Kein Spielstand' });
    const cur = db.prepare('SELECT updated,day FROM saves WHERE user_id=?').get(u.id);
    // Schutz gegen gleichzeitiges Spielen auf zwei Geräten
    if (cur && !b.force && (b.base == null || +b.base !== cur.updated))
      return send(res, 409, { error: 'Dieser Spielstand wurde inzwischen auf einem anderen Gerät weitergespielt.', conflict: true, updated: cur.updated, day: cur.day });
    const t = now();
    db.prepare(`INSERT INTO saves(user_id,data,updated,firm,city,day,money) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,updated=excluded.updated,firm=excluded.firm,city=excluded.city,day=excluded.day,money=excluded.money`)
      .run(u.id, b.data, t, String(k.firm || '').slice(0, 40), String(k.city || '').slice(0, 30), k.day | 0, +k.money || 0);
    return send(res, 200, { updated: t });
  }

  // ---------- Eigene Spielstände (bis zu 5 je Zugang, dazu der Autosave oben) ----------
  if (p === '/api/slots' && m === 'GET') {
    const slots = db.prepare('SELECT id,name,created,updated,firm,city,day,money FROM slots WHERE user_id=? ORDER BY updated DESC').all(u.id);
    const auto = db.prepare('SELECT updated,firm,city,day,money FROM saves WHERE user_id=?').get(u.id) || null;
    return send(res, 200, { slots, auto, max: MAX_SLOTS });
  }
  if (p === '/api/slots' && m === 'POST') {
    const b = await readBody(req), name = slotName(b.name);
    if (!name) return send(res, 400, { error: 'Bitte einen Namen für den Spielstand angeben.' });
    if (typeof b.data !== 'string' || !b.data.startsWith('{')) return send(res, 400, { error: 'Kein Spielstand' });
    if (db.prepare('SELECT 1 FROM slots WHERE user_id=? AND name=?').get(u.id, name)) return send(res, 409, { error: `Es gibt schon einen Spielstand „${name}“.` });
    if (db.prepare('SELECT COUNT(*) n FROM slots WHERE user_id=?').get(u.id).n >= MAX_SLOTS) return send(res, 400, { error: `Höchstens ${MAX_SLOTS} eigene Spielstände – bitte zuerst einen überschreiben oder löschen.` });
    const t = now();
    const r = db.prepare('INSERT INTO slots(user_id,name,data,created,updated,firm,city,day,money) VALUES(?,?,?,?,?,?,?,?,?)').run(u.id, name, b.data, t, t, ...metaOf(b.meta));
    return send(res, 200, { id: Number(r.lastInsertRowid), name, updated: t });
  }
  const sm = p.match(/^\/api\/slots\/(\d+)$/);
  if (sm) {
    const sl = db.prepare('SELECT * FROM slots WHERE id=? AND user_id=?').get(+sm[1], u.id);
    if (!sl) return send(res, 404, { error: 'Diesen Spielstand gibt es nicht (mehr).' });
    if (m === 'GET') return send(res, 200, { id: sl.id, name: sl.name, data: sl.data, updated: sl.updated });
    if (m === 'PUT') {
      const b = await readBody(req);
      if (typeof b.data !== 'string' || !b.data.startsWith('{')) return send(res, 400, { error: 'Kein Spielstand' });
      const t = now();
      db.prepare('UPDATE slots SET data=?,updated=?,firm=?,city=?,day=?,money=? WHERE id=?').run(b.data, t, ...metaOf(b.meta), sl.id);
      return send(res, 200, { id: sl.id, updated: t });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM slots WHERE id=?').run(sl.id); return send(res, 200, { ok: true }); }
  }

  // ---------- Erfolge (je Zugang, über alle Spielstände) ----------
  if (p === '/api/profile' && m === 'GET') {
    const r = db.prepare('SELECT ach FROM profile WHERE user_id=?').get(u.id);
    let ach = {}; try { ach = JSON.parse(r ? r.ach : '{}'); } catch {}
    return send(res, 200, { ach });
  }
  if (p === '/api/profile' && m === 'PUT') {
    const b = await readBody(req), inc = b.ach && typeof b.ach === 'object' ? b.ach : null;
    if (!inc) return send(res, 400, { error: 'Keine Erfolge' });
    const r = db.prepare('SELECT ach FROM profile WHERE user_id=?').get(u.id);
    let cur = {}; try { cur = JSON.parse(r ? r.ach : '{}'); } catch {}
    for (const [k, v] of Object.entries(inc).slice(0, 200)) {
      if (!/^[a-z0-9]{2,16}$/.test(k)) continue;
      if (k === 'sz') { if (v && typeof v === 'object') { cur.sz = cur.sz || {}; for (const [z, st] of Object.entries(v).slice(0, 30)) if (/^[a-z0-9]{2,16}$/.test(z)) cur.sz[z] = Math.max(cur.sz[z] || 0, Math.min(3, Math.max(0, st | 0))); } continue; }
      if (!cur[k]) cur[k] = +v || now();
    }
    db.prepare('INSERT INTO profile(user_id,ach,updated) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET ach=excluded.ach,updated=excluded.updated').run(u.id, JSON.stringify(cur), now());
    return send(res, 200, { ach: cur });
  }
  // ---------- Bestenliste ----------
  const KIND = /^(wert|million|sz:[a-z0-9]{2,16})$/;
  const better = (kind, v, e, old) => !old ? true : kind === 'million' ? v < old.value : kind.startsWith('sz:') ? (v > old.value || (v === old.value && e < old.extra)) : v > old.value;
  if (p === '/api/score' && m === 'POST') {
    const b = await readBody(req), kind = String(b.kind || ''), v = +b.value, e = +b.extra || 0;
    if (!KIND.test(kind) || !isFinite(v) || v < 0 || v > 1e13) return send(res, 400, { error: 'Ungültiger Eintrag' });
    const old = db.prepare('SELECT value,extra FROM scores WHERE user_id=? AND kind=?').get(u.id, kind);
    if (better(kind, v, e, old)) db.prepare(`INSERT INTO scores(user_id,kind,value,extra,label,updated) VALUES(?,?,?,?,?,?)
      ON CONFLICT(user_id,kind) DO UPDATE SET value=excluded.value,extra=excluded.extra,label=excluded.label,updated=excluded.updated`).run(u.id, kind, v, e, String(b.label || '').slice(0, 40), now());
    return send(res, 200, { ok: true });
  }
  if (p === '/api/leaderboard' && m === 'GET') {
    const kind = String(url.searchParams.get('kind') || 'wert');
    if (!KIND.test(kind)) return send(res, 400, { error: 'Unbekannte Liste' });
    const ord = kind === 'million' ? 's.value ASC' : kind.startsWith('sz:') ? 's.value DESC, s.extra ASC' : 's.value DESC';
    const rows = db.prepare(`SELECT s.user_id, s.value, s.extra, s.label, u.display FROM scores s JOIN users u ON u.id=s.user_id WHERE s.kind=? AND u.disabled=0 ORDER BY ${ord} LIMIT 20`).all(kind)
      .map(r => ({ value: r.value, extra: r.extra, label: r.label, display: r.display, me: r.user_id === u.id }));
    return send(res, 200, { kind, rows });
  }

  // ---------- Verwaltung (nur Super-Admin) ----------
  if (p.startsWith('/api/admin/')) {
    if (!u.is_admin) return send(res, 403, { error: 'Nur für den Administrator.' });
    if (p === '/api/admin/users' && m === 'GET') {
      const users = db.prepare(`SELECT u.id,u.username,u.display,u.is_admin admin,u.disabled,u.must_change mustChange,u.created,u.last_login lastLogin,
        s.firm,s.city,s.day,s.money,s.updated saveUpdated,(SELECT COUNT(*) FROM slots WHERE user_id=u.id) slots FROM users u LEFT JOIN saves s ON s.user_id=u.id ORDER BY u.is_admin DESC, u.username`).all();
      return send(res, 200, { users });
    }
    if (p === '/api/admin/users' && m === 'POST') {
      const b = await readBody(req);
      const username = String(b.username || '').trim().toLowerCase();
      const display = String(b.display || '').trim().slice(0, 40) || username;
      if (!validUser(username)) return send(res, 400, { error: 'Benutzername: 3–24 Zeichen, nur a–z, 0–9, Punkt, Minus, Unterstrich.' });
      if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return send(res, 409, { error: 'Diesen Benutzernamen gibt es schon.' });
      const pw = genPassword();
      db.prepare('INSERT INTO users(username,display,pass,is_admin,must_change,created) VALUES(?,?,?,0,1,?)').run(username, display, hashPw(pw), now());
      return send(res, 200, { username, display, password: pw });
    }
    const mm = p.match(/^\/api\/admin\/users\/(\d+)\/(reset|toggle|delete)$/);
    if (mm && m === 'POST') {
      const id = +mm[1], t = db.prepare('SELECT * FROM users WHERE id=?').get(id);
      if (!t) return send(res, 404, { error: 'Unbekannter Zugang.' });
      if (mm[2] === 'reset') {
        const pw = genPassword();
        db.prepare('UPDATE users SET pass=?, must_change=1 WHERE id=?').run(hashPw(pw), id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        return send(res, 200, { username: t.username, password: pw });
      }
      if (id === u.id) return send(res, 400, { error: 'Den eigenen Zugang kannst du hier nicht sperren oder löschen.' });
      if (mm[2] === 'toggle') {
        db.prepare('UPDATE users SET disabled=1-disabled WHERE id=?').run(id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        return send(res, 200, { ok: true });
      }
      if (mm[2] === 'delete') { db.prepare('DELETE FROM users WHERE id=?').run(id); return send(res, 200, { ok: true }); }
    }
  }
  return send(res, 404, { error: 'Unbekannt' });
}

// ---------- Statische Dateien ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.pdf': 'application/pdf' };
function serveStatic(req, res, url) {
  let rel; try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel === '/' || rel === '') rel = '/index.html';
  const f = path.normalize(path.join(SITE_DIR, rel));
  if (!f.startsWith(path.normalize(SITE_DIR + path.sep)) || rel.split('/').some(s => s.startsWith('_') || s.startsWith('.'))) { res.writeHead(404); return res.end('Nicht gefunden'); }
  fs.readFile(f, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Nicht gefunden'); }
    if (rel === '/spiel.html') buf = konto.inject(buf); // Spielzeit und Jugendschutz
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream',
      'Cache-Control': path.extname(f) === '.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname !== '/api/logout') await sso.prepare(req, res);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, url);
  } catch (e) {
    if (!res.headersSent) send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 500, { error: e.code ? e.message : 'Serverfehler' });
    if (!e.code) console.error(e);
  }
}).listen(PORT, () => console.log(`True World läuft auf Port ${PORT}`));
