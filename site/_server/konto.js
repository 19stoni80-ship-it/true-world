// Spielzeit und Konto-Übersicht für das Benutzerkonto auf spiele.tonisteiner.com
// - Das Spiel schickt jede Minute, die wirklich gespielt wird (Fenster sichtbar, in den letzten
//   5 Minuten bedient), ein kurzes Lebenszeichen: POST /api/spielzeit { sek }.
//   Das kleine Skript dafür hängt der Server beim Ausliefern von spiel.html an (inject).
// - Das Benutzerkonto (andere Subdomain) liest GET /api/konto mit den Cookies der Person
//   (gleiche Website tonisteiner.com, CORS nur für KONTO_ORIGIN): Spielzeit und Spielstände.
// - Jugendschutz: Bei jedem Lebenszeichen meldet das Spiel die heutige Spielzeit an den Konto-Dienst
//   und erfährt, ob die Person dieses Spiel noch spielen darf (Mindestalter, Tageslimit der Eltern).
//   Ist es gesperrt, zeigt das Spiel einen Hinweis und die Sitzung wird beim nächsten Aufruf beendet.
'use strict';

module.exports = function konto(db, opt) {
  const ORIGINS = String(process.env.KONTO_ORIGIN || 'https://spiele.tonisteiner.com').split(',').map(s => s.trim()).filter(Boolean);
  const { game, currentUser, send, readBody, slotInfo, loescheSpielstaende } = opt;
  const now = () => Date.now();
  db.exec(`CREATE TABLE IF NOT EXISTS spielzeit(
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, tag TEXT NOT NULL,
    sek INTEGER NOT NULL DEFAULT 0, zuletzt INTEGER NOT NULL, PRIMARY KEY(user_id, tag));`);
  const tag = t => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Vienna' }); // JJJJ-MM-TT
  const last = new Map(); // user_id -> Zeit des letzten angenommenen Lebenszeichens
  const SSO = String(process.env.SSO_URL || 'http://abo-sale').replace(/\/+$/, '');
  const KONTO = ORIGINS[0] + '/konto';
  const tsidOf = req => { const m = /(?:^|;\s*)tsid=([^;]+)/.exec(req.headers.cookie || ''); return m ? decodeURIComponent(m[1]) : null; };
  // beim Konto-Dienst nachfragen (meldet optional die heutige Spielzeit in diesem Spiel); null = nicht erreichbar
  async function central(req, heute) {
    const t = tsidOf(req); if (!t || process.env.SSO_URL === 'off') return null;
    try {
      const q = heute == null ? '' : `?spiel=${encodeURIComponent(game)}&heute=${heute}`;
      const r = await fetch(SSO + '/api/me' + q, { headers: { cookie: 'tsid=' + encodeURIComponent(t) }, signal: AbortSignal.timeout(2500) });
      if (!r.ok) return null; const j = await r.json(); return j && j.user || null;
    } catch { return null; }
  }
  const sperre = cu => cu && cu.gesperrt && cu.gesperrt[game] || null;

  function cors(req) {
    const o = req.headers.origin;
    return o && ORIGINS.includes(o) ? { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {};
  }

  // true, wenn die Anfrage hier erledigt wurde
  async function handle(req, res, url) {
    const p = url.pathname, m = req.method;
    if (p === '/api/konto' && m === 'GET') {
      const h = cors(req), u = currentUser(req);
      if (!u) { send(res, 401, { error: 'Bitte anmelden.' }, h); return true; }
      const t = now(), seit30 = tag(t - 29 * 864e5);
      const g = db.prepare('SELECT COALESCE(SUM(sek),0) s, MAX(zuletzt) z, MIN(tag) ab FROM spielzeit WHERE user_id=?').get(u.id);
      const d = db.prepare('SELECT COALESCE(SUM(sek),0) s FROM spielzeit WHERE user_id=? AND tag>=?').get(u.id, seit30);
      send(res, 200, {
        game, user: u.username,
        spielzeit: { gesamt: g.s, tage30: d.s, zuletzt: g.z || null, seit: g.ab || null },
        spielstaende: slotInfo(u.id),
      }, h);
      return true;
    }
    if (p === '/api/spielzeit' && m === 'POST') {
      const u = currentUser(req);
      if (!u) { send(res, 401, { error: 'Bitte anmelden.' }); return true; }
      const b = await readBody(req), t = now();
      let sek = Math.floor(+b.sek || 0);
      if (!(sek > 0)) { send(res, 200, { ok: true, sek: 0 }); return true; }
      // nie mehr zählen, als seit dem letzten Lebenszeichen vergangen ist (höchstens 90 s am Stück)
      const prev = last.get(u.id);
      sek = Math.min(sek, 90, prev ? Math.ceil((t - prev) / 1000) + 5 : 90);
      if (sek <= 0) { send(res, 200, { ok: true, sek: 0 }); return true; }
      last.set(u.id, t);
      db.prepare('INSERT INTO spielzeit(user_id,tag,sek,zuletzt) VALUES(?,?,?,?) ON CONFLICT(user_id,tag) DO UPDATE SET sek=sek+excluded.sek, zuletzt=excluded.zuletzt')
        .run(u.id, tag(t), sek, t);
      // Tageslimit und Mindestalter beim Konto-Dienst prüfen
      const heute = db.prepare('SELECT sek FROM spielzeit WHERE user_id=? AND tag=?').get(u.id, tag(t)).sek;
      const cu = await central(req, heute), st = sperre(cu);
      if (st) db.prepare('UPDATE sessions SET sso_checked=0 WHERE user_id=? AND sso IS NOT NULL').run(u.id); // beim nächsten Aufruf neu prüfen
      send(res, 200, { ok: true, sek, sperre: st, rest: cu && cu.limit ? cu.limit.rest : null, konto: KONTO });
      return true;
    }
    if (p === '/api/spielzeit/status' && m === 'GET') {
      const cu = await central(req, null);
      send(res, 200, { sperre: sperre(cu), rest: cu && cu.limit ? cu.limit.rest : null, konto: KONTO });
      return true;
    }
    return false;
  }

  // Lebenszeichen im Spiel: zählt nur, wenn das Fenster sichtbar ist und in den letzten 5 Minuten bedient wurde
  const SCRIPT = `<script>/* Spielzeit und Jugendschutz für das Benutzerkonto */(function(){var act=Date.now(),acc=0,t=Date.now(),warned=false,shown=false;
function on(){act=Date.now()}['pointerdown','keydown','wheel','touchstart','mousemove'].forEach(function(e){addEventListener(e,on,{passive:true,capture:true})});
function tick(){var n=Date.now(),d=Math.min(30,Math.round((n-t)/1000));t=n;if(!shown&&document.visibilityState==='visible'&&n-act<3e5)acc+=d}
function box(html,block){var o=document.createElement('div');o.setAttribute('role',block?'alertdialog':'status');o.setAttribute('aria-live','assertive');
o.style.cssText=block?'position:fixed;inset:0;z-index:2147483647;background:rgba(20,18,15,.88);display:grid;place-items:center;padding:20px;font:17px/1.5 system-ui,sans-serif':'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:2147483647;background:#1d1a16;color:#f4efe6;padding:12px 18px;border-radius:12px;font:15px/1.4 system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.4);max-width:92vw';
o.innerHTML=block?'<div style="background:#fffdf8;color:#1d1a16;max-width:440px;border-radius:16px;padding:26px 28px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.5)">'+html+'</div>':html;document.body.appendChild(o);if(!block)setTimeout(function(){o.remove()},9000);return o}
function stop(s,konto){if(shown||!s)return;shown=true;var h=s.grund==='limit'?'<div style="font-size:42px">🌙</div><h2 style="margin:6px 0 8px">Für heute ist Schluss</h2><p style="margin:0 0 16px">Die Spielzeit für heute ('+s.min+' Minuten) ist aufgebraucht. Morgen geht es weiter!</p>':s.grund==='alter'?'<div style="font-size:42px">🔒</div><h2 style="margin:6px 0 8px">Dieses Spiel ist ab '+s.ab+' Jahren</h2><p style="margin:0 0 16px">Es wird für dein Konto ab dem Jahr '+s.frei+' freigeschaltet.</p>':'<div style="font-size:42px">🔒</div><h2 style="margin:6px 0 8px">Jahrgang fehlt</h2><p style="margin:0 0 16px">Bitte zuerst im Familien-Abo den Jahrgang eintragen lassen.</p>';
box(h+'<a href="'+konto+'" style="display:inline-block;background:#d63a2a;color:#fff;text-decoration:none;font-weight:700;padding:11px 18px;border-radius:10px">Zu „Mein Konto“</a>',true)}
function check(j){if(!j)return;if(j.sperre)return stop(j.sperre,j.konto);if(j.rest!=null&&j.rest<=300&&!warned){warned=true;box('⏰ Noch '+Math.max(1,Math.ceil(j.rest/60))+' Minuten Spielzeit für heute – am besten jetzt speichern.')}}
function flush(k){tick();if(acc<1)return;var s=acc;acc=0;try{fetch('/api/spielzeit',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',keepalive:!!k,body:JSON.stringify({sek:s})}).then(function(r){return r.ok?r.json():null}).then(check).catch(function(){})}catch(e){}}
setInterval(tick,15e3);setInterval(function(){flush(false)},60e3);
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='hidden')flush(true);else{t=Date.now();on()}});
addEventListener('pagehide',function(){flush(true)});
fetch('/api/spielzeit/status',{credentials:'same-origin'}).then(function(r){return r.ok?r.json():null}).then(check).catch(function(){});})();</script>`;
  function inject(buf) {
    const s = buf.toString('utf8'), i = s.lastIndexOf('</body>');
    return Buffer.from(i < 0 ? s + SCRIPT : s.slice(0, i) + SCRIPT + s.slice(i), 'utf8');
  }
  // ---------- Aufbewahrung: jede Nacht (3 Uhr Wien) und kurz nach dem Start ----------
  // Der Konto-Dienst nennt die Konten, deren Zugang zu diesem Spiel seit 6 Monaten beendet ist (oder die
  // gelöscht wurden). Deren Spielstände werden hier gelöscht; gelöschte Konten werden zusätzlich anonymisiert.
  async function aufraeumen() {
    if (process.env.SSO_URL === 'off') return;
    let j;
    try { const r = await fetch(SSO + '/api/intern/loeschen?spiel=' + game, { signal: AbortSignal.timeout(10000) }); if (!r.ok) return; j = await r.json(); }
    catch (e) { console.error('Aufräumen: Konto-Dienst nicht erreichbar', e.message); return; }
    const done = [];
    for (const f of j.faellig || []) {
      const name = String(f.username || '').toLowerCase();
      const u = db.prepare('SELECT id, is_admin FROM users WHERE username=?').get(name);
      if (u && u.is_admin) continue; // Admin-Zugang des Spiels nie anfassen
      if (u) {
        db.exec('BEGIN');
        try {
          loescheSpielstaende(u.id);
          if (f.sofort) {
            db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
            db.prepare('DELETE FROM spielzeit WHERE user_id=?').run(u.id);
            db.prepare("UPDATE users SET username=?, display='Gelöschtes Konto', disabled=1, pass='-' WHERE id=?").run('del-' + u.id + '-' + Date.now().toString(36), u.id);
          }
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); console.error('Aufräumen:', name, e.message); continue; }
      }
      done.push(f.username);
      console.log(`Aufräumen ${game}: Spielstände von ${name} gelöscht${f.sofort ? ' (Konto gelöscht)' : ' (6 Monate ohne Zugang)'}`);
    }
    if (done.length) {
      try { await fetch(SSO + '/api/intern/geloescht?spiel=' + game, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernames: done }), signal: AbortSignal.timeout(10000) }); }
      catch (e) { console.error('Aufräumen: Rückmeldung fehlgeschlagen', e.message); }
    }
  }
  let lastRun = '';
  setTimeout(() => { aufraeumen(); lastRun = tag(now()); }, +process.env.AUFRAEUMEN_START_MS || 120000).unref();
  setInterval(() => {
    const t = now(), h = +new Date(t).toLocaleString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', hour12: false });
    if (h === 3 && lastRun !== tag(t)) { lastRun = tag(t); aufraeumen(); }
  }, 10 * 60 * 1000).unref();

  return { handle, inject, aufraeumen };
};
