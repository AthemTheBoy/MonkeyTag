'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data'), DBF = path.join(DATA, 'db.json');
fs.mkdirSync(DATA, { recursive: true });

// ---------- Veritabanı (JSON dosyası) ----------
let DB = { users: {}, secret: crypto.randomBytes(32).toString('hex') };
try { DB = JSON.parse(fs.readFileSync(DBF, 'utf8')); } catch (e) {}
let dirty = false;
const save = () => { dirty = true; };
const flush = () => { if (dirty) { dirty = false; fs.writeFileSync(DBF, JSON.stringify(DB)); } };
setInterval(flush, 3000);
process.on('SIGINT', () => { flush(); process.exit(); });
process.on('SIGTERM', () => { flush(); process.exit(); });

// ---------- Ayarlar: görünümler ve güçler seviyeyle açılır ----------
const SKINS = [['Maymun-X', '#b07a45', '#7dffb0', 1], ['Tavşan-7', '#c9a6ff', '#ff6fb1', 2], ['Tilki-9', '#ff8a3c', '#ffd23f', 4], ['Ayı-Pro', '#7a5538', '#59e0ff', 6], ['Ördek-0', '#ffd23f', '#ff4d6d', 9]];
const POWERS = [['ghost', 'Hayalet', 1], ['shock', 'Şok Dalgası', 3], ['freeze', 'Zaman Donması', 6]];
const CFG = { skins: SKINS, powers: POWERS };
const lvl = xp => Math.floor(Math.sqrt(xp / 60)) + 1;
const today = () => new Date().toISOString().slice(0, 10);
const yest = () => new Date(Date.now() - 864e5).toISOString().slice(0, 10);
const dailyXp = u => 50 + 25 * Math.min(6, (u.daily.last === yest() ? u.daily.streak : 0));
const pub = u => ({ name: u.name, xp: u.xp, games: u.games, wins: u.wins, tags: u.tags, skin: u.skin, power: u.power,
  streak: u.daily.last === today() || u.daily.last === yest() ? u.daily.streak : 0, canDaily: u.daily.last !== today(), dailyXp: dailyXp(u) });

// ---------- Kimlik doğrulama ----------
const hash = (p, s) => crypto.scryptSync(p, s, 32).toString('hex');
const mac = b => crypto.createHmac('sha256', DB.secret).update(b).digest('base64url');
const sign = k => { const b = Buffer.from(JSON.stringify({ k, e: Date.now() + 30 * 864e5 })).toString('base64url'); return b + '.' + mac(b); };
function verify(t) {
  try {
    const [b, s] = String(t).split('.');
    const a = Buffer.from(mac(b)), c = Buffer.from(s || '');
    if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) return null;
    const p = JSON.parse(Buffer.from(b, 'base64url'));
    return p.e > Date.now() ? DB.users[p.k] || null : null;
  } catch (e) { return null; }
}
const fails = new Map();
function throttle(ip) {
  const f = fails.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - f.t > 6e5) { f.n = 0; f.t = Date.now(); }
  f.n++; fails.set(ip, f);
  if (f.n > 30) throw Error('Çok fazla deneme, biraz bekle');
}

const API = {
  'POST /api/register': (b, u, ip) => {
    throttle(ip);
    const n = String(b.name || '').trim(), p = String(b.pass || '');
    if (!/^\w{3,14}$/.test(n)) throw Error('İsim 3-14 karakter olmalı (harf, rakam, _)');
    if (p.length < 6) throw Error('Şifre en az 6 karakter olmalı');
    const k = n.toLowerCase();
    if (DB.users[k]) throw Error('Bu isim alınmış');
    const salt = crypto.randomBytes(16).toString('hex');
    DB.users[k] = { name: n, salt, pw: hash(p, salt), xp: 0, games: 0, wins: 0, tags: 0, skin: 0, power: 'ghost', daily: { last: '', streak: 0 } };
    save();
    return { token: sign(k), user: pub(DB.users[k]), cfg: CFG };
  },
  'POST /api/login': (b, u, ip) => {
    throttle(ip);
    const k = String(b.name || '').trim().toLowerCase(), x = DB.users[k];
    if (!x || hash(String(b.pass || ''), x.salt) !== x.pw) throw Error('İsim ya da şifre yanlış');
    return { token: sign(k), user: pub(x), cfg: CFG };
  },
  'GET /api/me': (b, u) => ({ user: pub(u), cfg: CFG }),
  'POST /api/daily': (b, u) => {
    if (u.daily.last === today()) throw Error('Bugünkü ödülü zaten aldın');
    const gain = dailyXp(u);
    u.daily.streak = u.daily.last === yest() ? u.daily.streak + 1 : 1;
    u.daily.last = today(); u.xp += gain; save();
    return { gain, user: pub(u) };
  },
  'POST /api/set': (b, u) => {
    const L = lvl(u.xp);
    if (b.skin !== undefined) { const i = +b.skin; if (!SKINS[i] || SKINS[i][3] > L) throw Error('Bu görünüm kilitli'); u.skin = i; }
    if (b.power !== undefined) { const p = POWERS.find(x => x[0] === b.power); if (!p || p[2] > L) throw Error('Bu güç kilitli'); u.power = p[0]; }
    save();
    return { user: pub(u) };
  }
};

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
  }
  if (!url.startsWith('/api/')) { res.writeHead(404); return res.end(); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 1e4) req.destroy(); });
  req.on('end', () => {
    let b = {}; try { b = body ? JSON.parse(body) : {}; } catch (e) {}
    const key = req.method + ' ' + url, h = API[key];
    if (!h) { res.writeHead(404); return res.end(); }
    const usr = verify((req.headers.authorization || '').replace('Bearer ', ''));
    let out;
    if (!usr && !/register|login/.test(key)) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"e":"Oturum gerekli"}'); }
    else { try { out = h(b, usr, req.socket.remoteAddress); } catch (e) { out = { e: e.message }; } }
    res.writeHead(out.e ? 400 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

// ---------- Oyun motoru (sunucu yetkili) ----------
const HW = 800, R = 18;
const hyp = Math.hypot, cl = (v, a, b) => Math.max(a, Math.min(b, v)), rn = (a, b) => a + Math.random() * (b - a);
const OBS = [];
(() => {
  let s = 7; const r = () => (s = s * 16807 % 2147483647) / 2147483647;
  for (let i = 0, t = 0; i < 22 && t < 800; t++) {
    const x = (r() * 2 - 1) * (HW - 90), y = (r() * 2 - 1) * (HW - 90);
    if (hyp(x, y) < 160 || OBS.some(o => hyp(o.x - x, o.y - y) < 150)) continue;
    const k = i % 3; OBS.push({ x: Math.round(x), y: Math.round(y), k, r: k === 0 ? 34 : k === 1 ? 38 : 32 }); i++;
  }
})();
const BOTS = ['Bobo', 'Coco', 'Kiko', 'Mango', 'Zazu', 'Nana', 'Rafiki', 'Abu', 'Peel', 'Tarzan', 'Kong', 'Luna', 'Pip', 'Ziggy', 'Banjo', 'Momo'];

function collide(m) {
  m.x = cl(m.x, -HW + R, HW - R); m.y = cl(m.y, -HW + R, HW - R);
  for (const o of OBS) { const dx = m.x - o.x, dy = m.y - o.y, d = hyp(dx, dy), mn = o.r + R; if (d < mn && d > 0) { m.x = o.x + dx / d * mn; m.y = o.y + dy / d * mn; } }
}
function drive(m, dx, dy, spr, dsh, dt) {
  for (const k of ['imm', 'stun', 'boost', 'slow', 'gh', 'dcd', 'pcd']) m[k] = Math.max(0, m[k] - dt);
  if (m.gh > 0) m.imm = Math.max(m.imm, .15);
  if (m.stun > 0) { dx = dy = 0; spr = dsh = 0; }
  let l = hyp(dx, dy); if (l > 1) { dx /= l; dy /= l; l = 1; }
  const mv = l > .01;
  let sp = 230 * (m.it ? 1.08 : 1) * (m.boost > 0 ? 1.4 : 1) * (m.gh > 0 ? 1.25 : 1) * (m.slow > 0 ? .5 : 1);
  if (m.stam <= .5) m.exh = true; if (m.stam >= 25) m.exh = false;
  if (spr && mv && !m.exh) { sp *= 1.5; m.stam = Math.max(0, m.stam - 30 * dt); } else if (m.ds <= 0) m.stam = Math.min(100, m.stam + 18 * dt);
  if (dsh && m.dcd <= 0 && m.stun <= 0 && mv) { m.ds = .22; m.ddx = dx / l; m.ddy = dy / l; m.dcd = 4; }
  let tx = dx * sp, ty = dy * sp, k = 12;
  if (m.ds > 0) { m.ds -= dt; tx = m.ddx * 760; ty = m.ddy * 760; k = 40; }
  const a = 1 - Math.exp(-k * dt);
  m.vx += (tx - m.vx) * a; m.vy += (ty - m.vy) * a;
  m.x += m.vx * dt; m.y += m.vy * dt; collide(m);
  if (hyp(m.vx, m.vy) > 40) m.ang = Math.atan2(m.vy, m.vx);
}
function usePower(rm, m) {
  if (m.pcd > 0 || m.stun > 0 || rm.st !== 'play') return;
  if (m.pw === 'ghost') { m.gh = 3; m.pcd = 14; }
  else if (m.pw === 'shock') { for (const o of rm.ms) if (o !== m && o.gh <= 0 && hyp(o.x - m.x, o.y - m.y) < 180) o.stun = Math.max(o.stun, 1.3); m.pcd = 16; }
  else { for (const o of rm.ms) if (o !== m && o.gh <= 0) o.slow = 3; m.pcd = 20; }
  rm.ev.push(['p', m.id, m.pw[0], Math.round(m.x), Math.round(m.y)]);
}
function think(rm, m) {
  const a = m.ai, sk = a.sk; a.spr = 0; let dx = 0, dy = 0;
  if (m.it) {
    let b = null, bs = 1e9;
    for (const o of rm.ms) { if (o === m || o.it) continue; let d = hyp(o.x - m.x, o.y - m.y); if (o.imm > .4) d += 400; d += (1 - sk) * Math.random() * 100; if (d < bs) { bs = d; b = o; } }
    if (b) {
      const dist = hyp(b.x - m.x, b.y - m.y), lead = cl(dist / 270, 0, .7) * sk, tx = b.x + b.vx * lead - m.x, ty = b.y + b.vy * lead - m.y, l = hyp(tx, ty) || 1;
      dx = tx / l; dy = ty / l; a.spr = dist < 200 && m.stam > 15 ? 1 : 0;
      if (dist > 60 && dist < 120 && m.dcd <= 0 && Math.random() < .35 * sk) a.dsh = 1;
      if (dist < 130 && m.pcd <= 0 && (m.pw === 'shock' || (m.pw === 'freeze' && dist > 90)) && Math.random() < .4) usePower(rm, m);
    }
  } else {
    let th = null, td = 1e9;
    for (const o of rm.ms) { if (!o.it) continue; const d = hyp(o.x - m.x, o.y - m.y); if (d < td) { td = d; th = o; } }
    if (th && td < 170 + 110 * sk) {
      const ax = (m.x - th.x) / td, ay = (m.y - th.y) / td;
      if (Date.now() > a.ju) { a.js = -a.js; a.ju = Date.now() + rn(600, 1600); }
      const e = HW - 160, px = cl((Math.abs(m.x) - e) / 160, 0, 1), py = cl((Math.abs(m.y) - e) / 160, 0, 1);
      dx = ax - ay * a.js * .45 * sk - Math.sign(m.x) * px * 1.6; dy = ay + ax * a.js * .45 * sk - Math.sign(m.y) * py * 1.6;
      const l = hyp(dx, dy) || 1; dx /= l; dy /= l;
      a.spr = td < 160 && m.stam > 10 ? 1 : 0;
      if (td < 70 && m.dcd <= 0 && Math.random() < .5 * sk) a.dsh = 1;
      if (td < 110 && m.pcd <= 0 && m.pw === 'ghost' && Math.random() < .5) usePower(rm, m);
    } else {
      let nb = null, nd = 450;
      for (const b of rm.bn) { const d = hyp(b.x - m.x, b.y - m.y); if (d < nd) { nd = d; nb = b; } }
      if (nb) { dx = (nb.x - m.x) / nd; dy = (nb.y - m.y) / nd; }
      else {
        if (Date.now() > a.wu || hyp(a.wx - m.x, a.wy - m.y) < 40) { a.wx = rn(-HW * .8, HW * .8); a.wy = rn(-HW * .8, HW * .8); a.wu = Date.now() + rn(3000, 6000); }
        const l = hyp(a.wx - m.x, a.wy - m.y) || 1; dx = (a.wx - m.x) / l * .6; dy = (a.wy - m.y) / l * .6;
      }
    }
  }
  for (const o of OBS) {
    const ox = m.x - o.x, oy = m.y - o.y, d = hyp(ox, oy), lim = o.r + R + 70;
    if (d < lim && d > 0) { const w = 1 - (d - o.r - R) / 70, tg = (dx * -oy + dy * ox) >= 0 ? 1 : -1; dx += ox / d * w * 1.2 + (-oy / d) * tg * w * 1.2; dy += oy / d * w * 1.2 + (ox / d) * tg * w * 1.2; }
  }
  const l = hyp(dx, dy); if (l > 1) { dx /= l; dy /= l; }
  a.dx = dx; a.dy = dy;
}

const rooms = new Map();
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => { let c; do { c = Array.from({ length: 5 }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join(''); } while (rooms.has(c)); return c; };
const TARGET = 8, MAXH = 12, ROUND = +process.env.ROUND || 90;

class Room {
  constructor(id, train) {
    this.id = id; this.train = train; this.ms = []; this.bn = []; this.ev = []; this.nid = 1;
    this.st = 'wait'; this.tl = 0; this.cd = 0; this.bt = 3; this.rosterDirty = true;
    this.iv = setInterval(() => this.tick(1 / 30), 33);
  }
  humans() { return this.ms.filter(m => m.human); }
  mk(name, user) {
    const m = { id: this.nid++, x: 0, y: 0, vx: 0, vy: 0, ang: 0, name, human: !!user, user: user || null, ws: null,
      skin: user ? user.skin : Math.floor(Math.random() * SKINS.length), pw: user ? user.power : POWERS[Math.floor(Math.random() * 3)][0],
      in: { dx: 0, dy: 0, spr: 0, dash: 0, pow: 0 }, ai: { sk: rn(.55, 1), th: 0, dx: 0, dy: 0, spr: 0, dsh: 0, wx: 0, wy: 0, wu: 0, ju: 0, js: 1 } };
    this.reset(m); return m;
  }
  reset(m) {
    const a = Math.random() * 6.28;
    Object.assign(m, { x: Math.cos(a) * 560, y: Math.sin(a) * 560, vx: 0, vy: 0, it: false, score: 0, tags: 0, stam: 100, exh: false, imm: 0, stun: 0, boost: 0, slow: 0, gh: 0, ds: 0, dcd: 0, pcd: 0 });
    m.ang = Math.atan2(-m.y, -m.x); collide(m);
  }
  balance() {
    let bots = this.ms.filter(m => !m.human);
    while (this.ms.length > TARGET && bots.length) {
      const v = bots.find(b => !b.it) || bots[0];
      this.ms.splice(this.ms.indexOf(v), 1); bots = bots.filter(b => b !== v);
    }
    while (this.ms.length < TARGET) { const used = new Set(this.ms.map(m => m.name)); const nm = BOTS.find(n => !used.has(n)) || 'Bot' + this.nid; this.ms.push(this.mk(nm, null)); }
    this.rosterDirty = true;
  }
  add(ws, user) {
    const m = this.mk(user.name, user); m.ws = ws; this.ms.push(m); this.balance();
    if (this.st === 'wait') this.startRound();
    return m;
  }
  remove(m) {
    this.ms.splice(this.ms.indexOf(m), 1);
    if (!this.humans().length) { clearInterval(this.iv); rooms.delete(this.id); return; }
    this.balance();
  }
  startRound() {
    this.ms = this.ms.filter(m => m.human); this.balance();
    this.ms.forEach(m => this.reset(m));
    const f = this.ms[Math.floor(Math.random() * this.ms.length)]; f.it = true;
    this.bn = []; this.ev = []; this.st = 'count'; this.cd = 3.5; this.tl = ROUND; this.bt = 3; this.rosterDirty = true;
  }
  finish() {
    this.st = 'end'; this.cd = 9;
    this.ms.forEach(m => { if (m.it) m.score = Math.max(0, m.score - 5); });
    const b = [...this.ms].sort((a, c) => c.score - a.score);
    this.send({ t: 'end', b: b.map(m => [m.id, m.name, Math.round(m.score), m.tags]) });
    b.forEach((m, i) => {
      if (!m.human || !m.user) return;
      const u = m.user, before = lvl(u.xp), rank = i + 1;
      let xp = 15 + m.score * .9 + m.tags * 8 + (rank === 1 ? 40 : rank <= 3 ? 15 : 0);
      if (this.train) xp *= .4;
      xp = Math.round(xp);
      u.xp += xp; u.games++; u.tags += m.tags; if (rank === 1 && !this.train) u.wins++;
      save();
      if (m.ws.readyState === 1) m.ws.send(JSON.stringify({ t: 'reward', xp, rank, train: this.train ? 1 : 0, up: lvl(u.xp) > before ? lvl(u.xp) : 0, user: pub(u) }));
    });
  }
  send(o) { const s = JSON.stringify(o); for (const m of this.ms) if (m.human && m.ws.readyState === 1) m.ws.send(s); }
  tick(dt) {
    if (this.rosterDirty) {
      this.rosterDirty = false;
      this.send({ t: 'r', m: this.ms.map(m => [m.id, m.name, m.skin, m.human ? 1 : 0, m.user ? lvl(m.user.xp) : 0, m.pw]) });
    }
    const ms = this.ms;
    if (this.st === 'count') { this.cd -= dt; ms.forEach(m => drive(m, 0, 0, 0, 0, dt)); if (this.cd <= 0) this.st = 'play'; }
    else if (this.st === 'end') { this.cd -= dt; ms.forEach(m => drive(m, 0, 0, 0, 0, dt)); if (this.cd <= 0) this.startRound(); }
    else if (this.st === 'play') this.play(dt);
    const snap = { t: 's', st: this.st, tl: Math.round(this.tl * 10) / 10, cd: Math.round(this.cd * 10) / 10,
      m: ms.map(m => [m.id, Math.round(m.x * 10) / 10, Math.round(m.y * 10) / 10, Math.round(m.ang * 100), m.it ? 1 : 0, +m.imm.toFixed(1), +m.stun.toFixed(1), +m.boost.toFixed(1), +m.slow.toFixed(1), +m.gh.toFixed(1), m.ds > 0 ? 1 : 0, Math.round(m.stam), +m.dcd.toFixed(1), +m.pcd.toFixed(1), Math.round(m.score), m.tags]),
      b: this.bn.map(b => [Math.round(b.x), Math.round(b.y)]), e: this.ev };
    this.ev = [];
    this.send(snap);
  }
  play(dt) {
    const ms = this.ms; this.tl -= dt;
    ms.forEach(m => { if (!m.it) m.score += dt; });
    for (const m of ms) {
      if (m.human) { const i = m.in; drive(m, i.dx, i.dy, i.spr, i.dash, dt); i.dash = 0; if (i.pow) { usePower(this, m); i.pow = 0; } }
      else { const a = m.ai; a.th -= dt; if (a.th <= 0) { a.th = rn(.08, .2) / a.sk; think(this, m); } drive(m, a.dx, a.dy, a.spr, a.dsh, dt); a.dsh = 0; }
    }
    for (let i = 0; i < ms.length; i++) for (let j = i + 1; j < ms.length; j++) {
      const a = ms[i], b = ms[j], d = hyp(b.x - a.x, b.y - a.y);
      if (d < 2 * R && d > 0) { const p = (2 * R - d) / 2, nx = (b.x - a.x) / d, ny = (b.y - a.y) / d; a.x -= nx * p; a.y -= ny * p; b.x += nx * p; b.y += ny * p; }
    }
    if (!ms.some(m => m.it)) { const f = ms[Math.floor(Math.random() * ms.length)]; f.it = true; f.stun = 1; }
    for (const it of ms) {
      if (!it.it || it.stun > 0) continue;
      for (const v of ms) {
        if (v.it || v.imm > 0 || hyp(it.x - v.x, it.y - v.y) >= R * 2 + 8) continue;
        it.tags++; it.it = false; it.imm = 2.5; v.it = true; v.stun = 1.2;
        this.ev.push(['t', it.id, v.id, Math.round(v.x), Math.round(v.y)]);
        break;
      }
    }
    this.bt -= dt;
    if (this.bt <= 0 && this.bn.length < 4) {
      this.bt = 7;
      for (let k = 0; k < 15; k++) { const x = rn(-HW + 60, HW - 60), y = rn(-HW + 60, HW - 60); if (OBS.some(o => hyp(o.x - x, o.y - y) < o.r + 40)) continue; this.bn.push({ x, y }); break; }
    }
    for (let i = this.bn.length - 1; i >= 0; i--) {
      const b = this.bn[i];
      for (const m of ms) if (hyp(m.x - b.x, m.y - b.y) < R + 16) { m.boost = 4; m.stam = 100; this.ev.push(['b', m.id, Math.round(b.x), Math.round(b.y)]); this.bn.splice(i, 1); break; }
    }
    if (this.tl <= 0) this.finish();
  }
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 2048 });
wss.on('connection', ws => {
  ws.alive = true; ws.user = null; ws.room = null; ws.m = null;
  ws.on('pong', () => { ws.alive = true; });
  const leave = () => { if (ws.room && ws.m) ws.room.remove(ws.m); ws.room = ws.m = null; };
  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch (e) { return; }
    if (d.t === 'auth') { ws.user = verify(d.token); return ws.send(JSON.stringify({ t: 'auth', ok: !!ws.user })); }
    if (!ws.user) return;
    if (d.t === 'join') {
      leave();
      const train = !!d.train; let id = String(d.room || '').toUpperCase();
      if (train) id = 'T' + newCode();
      else if (!id) id = newCode();
      if (!/^[A-Z0-9]{3,8}$/.test(id)) return ws.send(JSON.stringify({ t: 'err', m: 'Oda kodu 3-8 harf/rakam olmalı' }));
      let rm = rooms.get(id);
      if (!rm) { if (rooms.size > 300) return ws.send(JSON.stringify({ t: 'err', m: 'Sunucu dolu' })); rm = new Room(id, train); rooms.set(id, rm); }
      if (rm.train !== train) return ws.send(JSON.stringify({ t: 'err', m: 'Bu oda kodu kullanımda' }));
      if (rm.humans().length >= MAXH) return ws.send(JSON.stringify({ t: 'err', m: 'Oda dolu' }));
      if (rm.humans().some(h => h.user === ws.user)) return ws.send(JSON.stringify({ t: 'err', m: 'Bu hesap odada zaten oyunda' }));
      ws.room = rm; ws.m = rm.add(ws, ws.user);
      ws.send(JSON.stringify({ t: 'joined', room: rm.id, train: train ? 1 : 0, id: ws.m.id, obs: OBS }));
    } else if (d.t === 'leave') leave();
    else if (d.t === 'in' && ws.m) {
      const i = ws.m.in;
      i.dx = cl(+d.dx || 0, -1, 1); i.dy = cl(+d.dy || 0, -1, 1); i.spr = d.spr ? 1 : 0;
      if (d.dash) i.dash = 1; if (d.pow) i.pow = 1;
    }
  });
  ws.on('close', leave);
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 30000);

server.listen(PORT, () => console.log('Monkey Tag çalışıyor: http://localhost:' + PORT));
