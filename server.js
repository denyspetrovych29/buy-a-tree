// Buy a Tree — standalone web game. Node.js standard library only, no dependencies.
// Run: node server.js   (PORT env var respected, default 3000)
// Data persists to data.json next to this file (override with DATA_FILE env var).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// Fail closed: no default owner code in source. Set OWNER_CODE in the host env.
const OWNER_CODE = process.env.OWNER_CODE || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const INDEX_FILE = path.join(__dirname, 'index.html');
const HOUR = 3600 * 1000;

// priceCents / coinsPerHour — all game math is server-side; client values are never trusted.
const CATALOG = [
  { id: 'apple',        name: 'Apple Tree',   emoji: '🍎', priceCents: 2000,   coinsPerHour: 15 },
  { id: 'peach',        name: 'Peach Tree',   emoji: '🍑', priceCents: 4500,   coinsPerHour: 38 },
  { id: 'grape',        name: 'Grape Vine',   emoji: '🍇', priceCents: 9000,   coinsPerHour: 80 },
  { id: 'orange',       name: 'Orange Tree',  emoji: '🍊', priceCents: 15000,  coinsPerHour: 140 },
  { id: 'pistachio',    name: 'Pistachio',    emoji: '🌰', priceCents: 32000,  coinsPerHour: 320 },
  { id: 'avocado',      name: 'Avocado Tree', emoji: '🥑', priceCents: 60000,  coinsPerHour: 640 },
  { id: 'golden-mango', name: 'Golden Mango', emoji: '🥭', priceCents: 120000, coinsPerHour: 1400 },
];
const speciesById = Object.fromEntries(CATALOG.map(s => [s.id, s]));

// ---------- persistence ----------
function freshDb() {
  return {
    users: {},        // key: username.toLowerCase()
    sessions: {},     // token -> username key
    commission: { ratePercent: 10, pendingCents: 0, collectedCents: 0, ledger: [] },
    nextTreeId: 1,
  };
}
let db;
try {
  db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (!db.users || !db.sessions || !db.commission) db = freshDb();
} catch { db = freshDb(); }

let saveQueued = false;
function save() {
  if (saveQueued) return;
  saveQueued = true;
  setImmediate(() => {
    saveQueued = false;
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(db), err => {
      if (err) return console.error('save failed:', err.message);
      fs.rename(tmp, DATA_FILE, err2 => { if (err2) console.error('save failed:', err2.message); });
    });
  });
}

// ---------- helpers ----------
const now = () => Date.now();
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function passwordMatches(password, user) {
  const candidate = Buffer.from(hashPassword(password, user.salt), 'hex');
  const stored = Buffer.from(user.passHash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}
function newSession(userKey) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = userKey;
  save();
  return token;
}
function sessionUser(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)session=([a-f0-9]{64})/);
  if (!match) return null;
  const key = db.sessions[match[1]];
  return key && db.users[key] ? { key, user: db.users[key], token: match[1] } : null;
}
function ripeHours(tree, at) {
  return Math.max(0, Math.floor((at - tree.lastCollectAt) / HOUR));
}
function treeView(tree, at) {
  const sp = speciesById[tree.species];
  const hours = ripeHours(tree, at);
  return {
    id: tree.id, species: tree.species, name: sp.name, emoji: sp.emoji,
    coinsPerHour: sp.coinsPerHour, sellCents: Math.floor(sp.priceCents / 2),
    ripeCoins: hours * sp.coinsPerHour,
    nextFruitAt: tree.lastCollectAt + (hours + 1) * HOUR,
  };
}
// Records owner commission on a non-owner money event (tree purchase, cash-out,
// sell-back). Returns the commission in cents (0 for the owner / zero amounts).
function recordCommission(user, type, label, amountCents) {
  if (user.isOwner || amountCents <= 0) return 0;
  const commissionCents = Math.round(amountCents * db.commission.ratePercent / 100);
  if (commissionCents > 0) {
    db.commission.pendingCents += commissionCents;
    db.commission.ledger.push({
      username: user.username, type, tree: label,
      amountCents, commissionCents, at: now(),
    });
  }
  return commissionCents;
}
function publicState(sess) {
  const at = now();
  const state = {
    catalog: CATALOG,
    commissionRatePercent: db.commission.ratePercent,
    me: null,
  };
  if (!sess) return state;
  const u = sess.user;
  state.me = {
    username: u.username,
    isOwner: !!u.isOwner,
    balanceCents: u.balanceCents,
    coins: u.coins,
    joinedAt: u.joinedAt,
    trees: u.trees.map(t => treeView(t, at)),
    serverNow: at,
  };
  if (u.isOwner) {
    const byPlayer = {};
    for (const entry of db.commission.ledger) {
      const p = byPlayer[entry.username] || (byPlayer[entry.username] = { username: entry.username, events: 0, purchases: 0, commissionCents: 0 });
      p.events += 1;
      p.purchases += 1; // legacy field name, counts all commission events
      p.commissionCents += entry.commissionCents;
    }
    state.owner = {
      pendingCents: db.commission.pendingCents,
      collectedCents: db.commission.collectedCents,
      ratePercent: db.commission.ratePercent,
      players: Object.values(db.users)
        .sort((a, b) => a.joinedAt - b.joinedAt)
        .map(p => ({
          username: p.username, isOwner: !!p.isOwner,
          balanceCents: p.balanceCents, coins: p.coins,
          treeCount: p.trees.length, joinedAt: p.joinedAt,
        })),
      byPlayer: Object.values(byPlayer).sort((a, b) => b.commissionCents - a.commissionCents),
      ledger: db.commission.ledger.slice(-200).reverse(),
    };
  }
  return state;
}

// ---------- http plumbing ----------
function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extraHeaders || {}));
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 100000) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
const sessionCookie = token =>
  `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`;

const routes = {
  'GET /api/state': (req, res) => sendJson(res, 200, publicState(sessionUser(req))),

  'POST /api/register': async (req, res) => {
    const { username, password, ownerCode } = await readBody(req);
    if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{2,24}$/.test(username.trim()))
      return sendJson(res, 400, { error: 'Username must be 2–24 characters: letters, numbers, _ . -' });
    if (typeof password !== 'string' || password.length < 4 || password.length > 200)
      return sendJson(res, 400, { error: 'Password must be at least 4 characters.' });
    const name = username.trim();
    const key = name.toLowerCase();
    if (db.users[key]) return sendJson(res, 409, { error: 'That username is taken.' });
    const wantsOwner = typeof ownerCode === 'string' && ownerCode.length > 0;
    if (wantsOwner && ownerCode !== OWNER_CODE)
      return sendJson(res, 403, { error: 'Wrong owner code.' });
    if (wantsOwner && Object.values(db.users).some(u => u.isOwner))
      return sendJson(res, 409, { error: 'The owner account already exists.' });
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[key] = {
      username: name, salt, passHash: hashPassword(password, salt),
      balanceCents: 100000, coins: 0, trees: [],
      joinedAt: now(), isOwner: wantsOwner,
    };
    const token = newSession(key);
    sendJson(res, 200, publicState({ key, user: db.users[key] }), { 'Set-Cookie': sessionCookie(token) });
  },

  'POST /api/login': async (req, res) => {
    const { username, password } = await readBody(req);
    if (typeof username !== 'string' || typeof password !== 'string')
      return sendJson(res, 400, { error: 'Enter your username and password.' });
    const key = username.trim().toLowerCase();
    const user = db.users[key];
    if (!user || !passwordMatches(password, user))
      return sendJson(res, 401, { error: 'Wrong username or password.' });
    const token = newSession(key);
    sendJson(res, 200, publicState({ key, user }), { 'Set-Cookie': sessionCookie(token) });
  },

  'POST /api/logout': (req, res) => {
    const sess = sessionUser(req);
    if (sess) { delete db.sessions[sess.token]; save(); }
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
  },

  'POST /api/buy': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { species } = await readBody(req);
    const sp = speciesById[species];
    if (!sp) return sendJson(res, 400, { error: 'Unknown tree.' });
    const u = sess.user;
    if (u.balanceCents < sp.priceCents) return sendJson(res, 400, { error: 'Not enough money for that tree.' });
    u.balanceCents -= sp.priceCents;
    u.trees.push({ id: db.nextTreeId++, species: sp.id, plantedAt: now(), lastCollectAt: now() });
    recordCommission(u, 'purchase', sp.name, sp.priceCents);
    save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/collect': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { treeId } = await readBody(req);
    const at = now();
    let gained = 0;
    for (const tree of sess.user.trees) {
      if (treeId != null && tree.id !== treeId) continue;
      const hours = ripeHours(tree, at);
      if (hours > 0) {
        gained += hours * speciesById[tree.species].coinsPerHour;
        tree.lastCollectAt += hours * HOUR;
      }
    }
    sess.user.coins += gained;
    save();
    const state = publicState(sess);
    state.collectedCoins = gained;
    sendJson(res, 200, state);
  },

  'POST /api/cashout': (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const dollars = Math.floor(sess.user.coins / 10);
    const grossCents = dollars * 100;
    sess.user.coins -= dollars * 10;
    const commissionCents = recordCommission(sess.user, 'cashout', 'Coins cash-out', grossCents);
    sess.user.balanceCents += grossCents - commissionCents;
    save();
    const state = publicState(sess);
    state.cashedOutCents = grossCents - commissionCents; // net amount the player received
    state.cashOutGrossCents = grossCents;
    state.cashOutCommissionCents = commissionCents;
    sendJson(res, 200, state);
  },

  'POST /api/sell': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { treeId } = await readBody(req);
    const idx = sess.user.trees.findIndex(t => t.id === treeId);
    if (idx < 0) return sendJson(res, 404, { error: 'Tree not found.' });
    const [tree] = sess.user.trees.splice(idx, 1);
    const sp = speciesById[tree.species];
    const refundCents = Math.floor(sp.priceCents / 2);
    const commissionCents = recordCommission(sess.user, 'sellback', sp.name, refundCents);
    sess.user.balanceCents += refundCents - commissionCents;
    save();
    const state = publicState(sess);
    state.soldCents = refundCents - commissionCents; // net amount the player received
    state.sellRefundCents = refundCents;
    state.sellCommissionCents = commissionCents;
    sendJson(res, 200, state);
  },

  'POST /api/owner/grab': (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const amount = db.commission.pendingCents;
    db.commission.pendingCents = 0;
    db.commission.collectedCents += amount;
    sess.user.balanceCents += amount;
    save();
    const state = publicState(sess);
    state.grabbedCents = amount;
    sendJson(res, 200, state);
  },

  'POST /api/owner/rate': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const { ratePercent } = await readBody(req);
    if (typeof ratePercent !== 'number' || ratePercent < 0 || ratePercent > 50)
      return sendJson(res, 400, { error: 'Rate must be between 0 and 50%.' });
    db.commission.ratePercent = ratePercent;
    save();
    sendJson(res, 200, publicState(sess));
  },
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' && req.method === 'GET') {
      fs.readFile(INDEX_FILE, (err, html) => {
        if (err) { res.writeHead(500); return res.end('index.html missing'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      });
      return;
    }
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return sendJson(res, 404, { error: 'Not found.' });
    await handler(req, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Server error.' });
  }
});

server.listen(PORT, () => console.log(`Buy a Tree running on port ${PORT}, data file: ${DATA_FILE}`));
