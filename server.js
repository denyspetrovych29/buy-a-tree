// Buy a Tree — standalone web game. Node.js standard library only, no dependencies.
// Run: node server.js   (PORT env var respected, default 3000)
// Persistence: if UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN are set, the
// whole game state is stored in Upstash Redis (survives host restarts/redeploys).
// Otherwise it falls back to data.json next to this file (DATA_FILE env override).
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// Fail closed: no default owner code in source. Set OWNER_CODE in the host env.
const OWNER_CODE = process.env.OWNER_CODE || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_REDIS = !!(REDIS_URL && REDIS_TOKEN);
const REDIS_KEY = 'buyatree:state';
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

// Special prize-only species (not in the shop): won on the Christmas roulette.
// priceCents is the nominal value; sell-back pays half, like shop trees.
const SPECIAL_CATALOG = [
  { id: 'christmas-tree',        name: 'Christmas Tree',        emoji: '🎄', priceCents: 40000,  coinsPerHour: 120 },
  { id: 'golden-christmas-tree', name: 'Golden Christmas Tree', emoji: '🌟', priceCents: 60000,  coinsPerHour: 200 },
  { id: 'pine-tree',             name: 'Pine Tree',             emoji: '🌲', priceCents: 12000,  coinsPerHour: 40 },
  { id: 'frost-pine',            name: 'Frost Pine',            emoji: '❄️', priceCents: 45000,  coinsPerHour: 150 },
  { id: 'diamond-pine',          name: 'Diamond Pine',          emoji: '💎', priceCents: 200000, coinsPerHour: 500 },
];
for (const sp of SPECIAL_CATALOG) speciesById[sp.id] = sp;

// Christmas roulette, targeted at one player, ONE spin total. She always
// wins a non-cash prize; the house margin (spin cost minus prize nominal
// value, when positive) is recorded as owner commission, visible only in
// the owner dashboard — never in her UI or API state.
// Math: spin $200. Expected prize value =
//   8%*$600 + 17%*$400 + 35%*$100 + 20%*$100 + 20%*$75 = $186 (< $200).
// Expected owner commission per spin =
//   35%*$100 + 20%*$100 + 20%*$125 = $80 (tree prizes pay $0 commission).
const ROULETTE = {
  username: 'Apryidun',
  spinCostCents: 20000,
  prizes: [
    { id: 'golden-christmas-tree', label: 'Golden Christmas Tree', emoji: '🌟', weight: 8,  valueCents: 60000 },
    { id: 'christmas-tree',        label: 'Christmas Tree',        emoji: '🎄', weight: 17, valueCents: 40000 },
    { id: 'coins',                 label: '1,000 free coins',      emoji: '🪙', weight: 35, valueCents: 10000, coins: 1000 },
    { id: 'booster',               label: '2x Booster for 1 hour', emoji: '⚡', weight: 20, valueCents: 10000 },
    { id: 'skip',                  label: 'Skip 3 hours',          emoji: '⏩', weight: 20, valueCents: 7500 },
  ],
};
function rouletteEligible(user) {
  return !user.isOwner && user.username
    && user.username.toLowerCase() === ROULETTE.username.toLowerCase();
}
function rouletteState(user) {
  if (!rouletteEligible(user)) return null;
  const r = user.roulette || {};
  return {
    spinCostCents: ROULETTE.spinCostCents,
    prizes: ROULETTE.prizes.map(p => ({ id: p.id, label: p.label, emoji: p.emoji })),
    spun: !!r.spunAt,
    prizeWon: r.spunAt ? { id: r.prizeId, label: r.prizeLabel, emoji: r.prizeEmoji } : null,
    boosterUntil: (user.booster && user.booster.until > now()) ? user.booster.until : null,
  };
}
function pickRoulettePrize() {
  // Test hook only: ROULETTE_TEST_PRIZE=<prize id> forces a prize.
  // Never set this in production.
  const forced = process.env.ROULETTE_TEST_PRIZE;
  if (forced) {
    const p = ROULETTE.prizes.find(p => p.id === forced);
    if (p) return p;
  }
  let roll = crypto.randomInt(100);
  for (const p of ROULETTE.prizes) {
    if (roll < p.weight) return p;
    roll -= p.weight;
  }
  return ROULETTE.prizes[ROULETTE.prizes.length - 1];
}

// Permanent roulette wheels for ALL players (repeatable spins, forever).
// Always win a non-cash prize; house margin (spin cost minus prize nominal
// value, when positive) is owner commission — owner dashboard only, never
// mentioned in player UI/API. Owner may spin too, paying no commission.
// Math (expected prize value / expected commission per spin):
//   Bronze $50:   EV $33.20 / commission $22.40
//   Silver $250:  EV $188.75 / commission $103.75
//   Gold   $1000: EV $587.50 / commission $512.50
const WHEELS = [
  { id: 'bronze', name: 'Bronze Roulette', emoji: '🥉', spinCostCents: 5000, prizes: [
    { id: 'pine-tree', label: 'Pine Tree (40 coins/hr)', emoji: '🌲', weight: 8,  valueCents: 12000, kind: 'tree', species: 'pine-tree' },
    { id: 'coins-300', label: '300 free coins',          emoji: '🪙', weight: 32, valueCents: 3000,  kind: 'coins', coins: 300 },
    { id: 'booster-1h', label: '2x Booster for 1 hour',  emoji: '⚡', weight: 20, valueCents: 3000,  kind: 'booster', hours: 1 },
    { id: 'skip-1h',   label: 'Skip 1 hour (all trees)', emoji: '⏩', weight: 20, valueCents: 2500,  kind: 'skip', hours: 1 },
    { id: 'coins-150', label: '150 free coins',          emoji: '🪙', weight: 20, valueCents: 1500,  kind: 'coins', coins: 150 },
  ]},
  { id: 'silver', name: 'Silver Roulette', emoji: '🥈', spinCostCents: 25000, prizes: [
    { id: 'frost-pine',     label: 'Frost Pine (150 coins/hr)', emoji: '❄️', weight: 10, valueCents: 45000, kind: 'tree', species: 'frost-pine' },
    { id: 'christmas-tree', label: 'Christmas Tree (120 coins/hr)', emoji: '🎄', weight: 15, valueCents: 40000, kind: 'tree', species: 'christmas-tree' },
    { id: 'coins-1500',     label: '1,500 free coins', emoji: '🪙', weight: 30, valueCents: 15000, kind: 'coins', coins: 1500 },
    { id: 'booster-3h',     label: '2x Booster for 3 hours', emoji: '⚡', weight: 20, valueCents: 10000, kind: 'booster', hours: 3 },
    { id: 'skip-3h',        label: 'Skip 3 hours (all trees)', emoji: '⏩', weight: 25, valueCents: 7500, kind: 'skip', hours: 3 },
  ]},
  { id: 'gold', name: 'Gold Roulette', emoji: '🥇', spinCostCents: 100000, prizes: [
    { id: 'diamond-pine',          label: 'Diamond Pine (500 coins/hr)', emoji: '💎', weight: 10, valueCents: 200000, kind: 'tree', species: 'diamond-pine' },
    { id: 'golden-christmas-tree', label: 'Golden Christmas Tree (200 coins/hr)', emoji: '🌟', weight: 20, valueCents: 60000, kind: 'tree', species: 'golden-christmas-tree' },
    { id: 'coins-6000',            label: '6,000 free coins', emoji: '🪙', weight: 30, valueCents: 60000, kind: 'coins', coins: 6000 },
    { id: 'booster-6h',            label: '2x Booster for 6 hours', emoji: '⚡', weight: 15, valueCents: 25000, kind: 'booster', hours: 6 },
    { id: 'skip-6h',               label: 'Skip 6 hours (all trees)', emoji: '⏩', weight: 25, valueCents: 20000, kind: 'skip', hours: 6 },
  ]},
];
function wheelsState() {
  return WHEELS.map(w => ({
    id: w.id, name: w.name, emoji: w.emoji, spinCostCents: w.spinCostCents,
    prizes: w.prizes.map(p => ({ id: p.id, label: p.label, emoji: p.emoji })),
  }));
}
function pickWheelPrize(wheel) {
  // Test hook only: WHEEL_TEST_PRIZE=<tierId>:<prizeId>. Never set in production.
  const forced = process.env.WHEEL_TEST_PRIZE;
  if (forced) {
    const [tierId, prizeId] = forced.split(':');
    if (tierId === wheel.id) {
      const p = wheel.prizes.find(p => p.id === prizeId);
      if (p) return p;
    }
  }
  let roll = crypto.randomInt(100);
  for (const p of wheel.prizes) {
    if (roll < p.weight) return p;
    roll -= p.weight;
  }
  return wheel.prizes[wheel.prizes.length - 1];
}
function applyBooster(user, hours) {
  const at = now();
  if (user.booster && user.booster.until > at) user.booster.until += hours * HOUR;
  else user.booster = { startAt: at, until: at + hours * HOUR };
}
function applyWheelPrize(user, prize) {
  if (prize.kind === 'tree') {
    const sp = speciesById[prize.species];
    user.trees.push({ id: db.nextTreeId++, species: sp.id, plantedAt: now(), lastCollectAt: now() });
    return `🎉 You won a ${sp.name}! It's planted in your orchard ${sp.emoji}`;
  }
  if (prize.kind === 'coins') {
    user.coins += prize.coins;
    return `🎉 You won ${prize.coins.toLocaleString()} free coins! 🪙`;
  }
  if (prize.kind === 'booster') {
    applyBooster(user, prize.hours);
    return `🎉 You won a 2x Booster for ${prize.hours} hour${prize.hours > 1 ? 's' : ''}! All your trees grow double fruit ⚡`;
  }
  // skip
  if (user.trees.length > 0) {
    for (const tree of user.trees) {
      tree.lastCollectAt -= prize.hours * HOUR;
      if (tree.plantedAt) tree.plantedAt -= prize.hours * HOUR;
    }
    return `🎉 You won Skip ${prize.hours} hour${prize.hours > 1 ? 's' : ''}! All your trees just grew ${prize.hours}h of fruit ⏩`;
  }
  const fallback = prize.hours * 250;
  user.coins += fallback;
  return `🎉 You won ${fallback.toLocaleString()} free coins! 🪙`;
}

// Big Christmas Event: Dec 25, 2026 00:00 America/Los_Angeles = 08:00 UTC.
const CHRISTMAS_EVENT_AT = Date.UTC(2026, 11, 25, 8, 0, 0);

// Targeted promo for one player: visit the owner's Instagram, unlock a
// one-time 1-hour waiting-time skip for any one tree. Eligibility, click,
// and use are all enforced server-side; flags persist on the user record.
const PROMO = {
  username: 'Apryidun',
  instagramHandle: '@den4.pt',
  instagramUrl: 'https://www.instagram.com/den4.pt',
};
function promoEligible(user) {
  return !user.isOwner && user.username
    && user.username.toLowerCase() === PROMO.username.toLowerCase();
}
function promoState(user) {
  if (!promoEligible(user)) return null;
  const p = user.instagramPromo || {};
  return {
    instagramHandle: PROMO.instagramHandle,
    instagramUrl: PROMO.instagramUrl,
    adClicked: !!p.adClickedAt,
    boosterAvailable: !!p.adClickedAt && !p.skipUsedAt,
    used: !!p.skipUsedAt,
  };
}

// Instagram follow reward for EVERYONE (owner included): visit the owner's
// Instagram, unlock a FREE 5-minute time skip for all your trees (50 coins
// if you have none). Once every 24 hours; cooldown and click-then-apply
// flow enforced server-side, persisted on the user record. Independent of
// Apryidun's one-time promo above. No commission — it's a free reward.
const IG_DAILY = {
  instagramHandle: '@den4.pt',
  instagramUrl: 'https://www.instagram.com/den4.pt',
  cooldownMs: 24 * HOUR,
  skipMs: 5 * 60 * 1000,
  fallbackCoins: 50,
};
function igDailyState(user) {
  const d = user.instagramDaily || {};
  const at = now();
  const nextAvailableAt = d.lastClaimAt ? d.lastClaimAt + IG_DAILY.cooldownMs : null;
  const cooldownPassed = !nextAvailableAt || at >= nextAvailableAt;
  // A click only counts if it happened after the last claim.
  const pendingApply = cooldownPassed && !!d.clickedAt
    && (!d.lastClaimAt || d.clickedAt > d.lastClaimAt);
  return {
    instagramHandle: IG_DAILY.instagramHandle,
    instagramUrl: IG_DAILY.instagramUrl,
    available: cooldownPassed && !pendingApply,
    pendingApply,
    nextAvailableAt: cooldownPassed ? null : nextAvailableAt,
    cooldownRemainingMs: cooldownPassed ? 0 : nextAvailableAt - at,
  };
}

// ---------- persistence ----------
function freshDb() {
  return {
    users: {},        // key: username.toLowerCase()
    sessions: {},     // token -> username key
    commission: { ratePercent: 10, pendingCents: 0, collectedCents: 0, ledger: [] },
    nextTreeId: 1,
    grants: {},       // one-time grant key -> timestamp applied (idempotency flags)
  };
}
let db = freshDb();
function validDb(obj) {
  return obj && obj.users && obj.sessions && obj.commission && typeof obj.nextTreeId === 'number';
}

// Upstash Redis REST: POST a command array, e.g. ["GET","key"] / ["SET","key","value"],
// with a Bearer token; response is { result: ... }.
function redisCommand(args) {
  return new Promise((resolve, reject) => {
    const url = new URL(REDIS_URL);
    const body = JSON.stringify(args);
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'http:' ? 80 : 443),
      path: url.pathname === '/' ? '/' : url.pathname,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${REDIS_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 10000,
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { return reject(new Error(`Redis: bad response (HTTP ${res.statusCode})`)); }
        if (res.statusCode !== 200 || parsed.error)
          return reject(new Error(`Redis error: ${parsed.error || 'HTTP ' + res.statusCode}`));
        resolve(parsed.result);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Redis request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

async function loadDb() {
  if (USE_REDIS) {
    // Throws on failure: caller exits rather than starting empty and
    // overwriting real accounts on the first save.
    const raw = await redisCommand(['GET', REDIS_KEY]);
    if (raw == null) { db = freshDb(); await save(); return; }
    const parsed = JSON.parse(raw);
    if (!validDb(parsed)) throw new Error('Redis state has unexpected shape; refusing to overwrite it.');
    db = parsed;
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (validDb(parsed)) db = parsed;
  } catch { /* no data file yet: start fresh */ }
}

// Writes are serialized through a chain so concurrent mutations can't
// interleave or lose updates. Each save snapshots the state at call time
// and resolves only after the write lands; handlers await it and a
// failure surfaces as HTTP 500 (state stays in memory, next save retries
// the full state, so it self-heals once the store is back).
let writeChain = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(db);
  const write = USE_REDIS
    ? () => redisCommand(['SET', REDIS_KEY, snapshot])
    : () => new Promise((resolve, reject) => {
        const tmp = DATA_FILE + '.tmp';
        fs.writeFile(tmp, snapshot, err => {
          if (err) return reject(err);
          fs.rename(tmp, DATA_FILE, err2 => err2 ? reject(err2) : resolve());
        });
      });
  const result = writeChain.then(write, write);
  writeChain = result.catch(err => console.error('save failed:', err.message));
  return result;
}

// ---------- one-time grants (idempotent startup migrations) ----------
// Owner-approved grant: $10,000 to player "Apryidun" (2026-12-19). Applied
// once, the first time the server starts with that account present; the flag
// in db.grants prevents any repeat. If the account doesn't exist yet, the
// flag is left unset so the grant applies at a future startup instead.
const ONE_TIME_GRANTS = [
  { key: 'apryidun-10000-2026-12-19', username: 'Apryidun', amountCents: 1000000 },
];
async function applyOneTimeGrants() {
  if (!db.grants || typeof db.grants !== 'object') db.grants = {};
  let changed = false;
  for (const grant of ONE_TIME_GRANTS) {
    if (db.grants[grant.key]) continue; // already applied — never grant twice
    const user = db.users[grant.username.toLowerCase()]
      || Object.values(db.users).find(u => u.username && u.username.toLowerCase() === grant.username.toLowerCase());
    if (!user) {
      console.log(`grant pending: ${grant.username} not found`);
      continue;
    }
    user.balanceCents += grant.amountCents;
    db.grants[grant.key] = Date.now();
    changed = true;
    console.log(`grant: ${grant.username} +$${(grant.amountCents / 100).toLocaleString('en-US')}`);
  }
  if (changed) await save(); // persist balance + flag before serving traffic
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
  db.sessions[token] = userKey; // caller persists via await save()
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
// Ripe coins including the 2x booster: growth time that fell inside the
// booster window earns double. Bonus is proportional to the overlap
// between the ripe period and the booster window.
function ripeCoinsFor(user, tree, at) {
  const sp = speciesById[tree.species];
  const hours = ripeHours(tree, at);
  let coins = hours * sp.coinsPerHour;
  const b = user.booster;
  if (b && hours > 0) {
    const ripeEnd = tree.lastCollectAt + hours * HOUR;
    const overlapMs = Math.max(0, Math.min(ripeEnd, b.until) - Math.max(tree.lastCollectAt, b.startAt));
    coins += Math.floor(sp.coinsPerHour * overlapMs / HOUR);
  }
  return coins;
}
function treeView(tree, at, user) {
  const sp = speciesById[tree.species];
  const hours = ripeHours(tree, at);
  return {
    id: tree.id, species: tree.species, name: sp.name, emoji: sp.emoji,
    coinsPerHour: sp.coinsPerHour, sellCents: Math.floor(sp.priceCents / 2),
    ripeCoins: ripeCoinsFor(user, tree, at),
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
    christmasEventAt: CHRISTMAS_EVENT_AT,
    serverNow: at,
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
    trees: u.trees.map(t => treeView(t, at, u)),
    promo: promoState(u),
    instagramDaily: igDailyState(u),
    roulette: rouletteState(u),
    wheels: wheelsState(),
    boosterUntil: (u.booster && u.booster.until > at) ? u.booster.until : null,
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
    await save();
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
    await save();
    sendJson(res, 200, publicState({ key, user }), { 'Set-Cookie': sessionCookie(token) });
  },

  'POST /api/logout': async (req, res) => {
    const sess = sessionUser(req);
    if (sess) { delete db.sessions[sess.token]; await save(); }
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
  },

  'POST /api/buy': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { species } = await readBody(req);
    const sp = CATALOG.find(s => s.id === species);
    if (!sp) return sendJson(res, 400, { error: 'Unknown tree.' });
    const u = sess.user;
    if (u.balanceCents < sp.priceCents) return sendJson(res, 400, { error: 'Not enough money for that tree.' });
    u.balanceCents -= sp.priceCents;
    u.trees.push({ id: db.nextTreeId++, species: sp.id, plantedAt: now(), lastCollectAt: now() });
    recordCommission(u, 'purchase', sp.name, sp.priceCents);
    await save();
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
        gained += ripeCoinsFor(sess.user, tree, at);
        tree.lastCollectAt += hours * HOUR;
      }
    }
    sess.user.coins += gained;
    await save();
    const state = publicState(sess);
    state.collectedCoins = gained;
    sendJson(res, 200, state);
  },

  'POST /api/cashout': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const dollars = Math.floor(sess.user.coins / 10);
    const grossCents = dollars * 100;
    sess.user.coins -= dollars * 10;
    const commissionCents = recordCommission(sess.user, 'cashout', 'Coins cash-out', grossCents);
    sess.user.balanceCents += grossCents - commissionCents;
    await save();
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
    await save();
    const state = publicState(sess);
    state.soldCents = refundCents - commissionCents; // net amount the player received
    state.sellRefundCents = refundCents;
    state.sellCommissionCents = commissionCents;
    sendJson(res, 200, state);
  },

  'POST /api/promo/instagram-click': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    if (!promoEligible(sess.user)) return sendJson(res, 403, { error: 'This offer is not available for your account.' });
    const p = sess.user.instagramPromo || (sess.user.instagramPromo = {});
    if (p.skipUsedAt) return sendJson(res, 400, { error: 'This one-time offer has already been used.' });
    if (!p.adClickedAt) p.adClickedAt = now();
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/promo/skip': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    if (!promoEligible(sess.user)) return sendJson(res, 403, { error: 'This offer is not available for your account.' });
    const p = sess.user.instagramPromo || {};
    if (!p.adClickedAt) return sendJson(res, 400, { error: 'Visit the Instagram page first to unlock your skip.' });
    if (p.skipUsedAt) return sendJson(res, 400, { error: 'Your one-time skip has already been used.' });
    const { treeId } = await readBody(req);
    const tree = sess.user.trees.find(t => t.id === treeId);
    if (!tree) return sendJson(res, 404, { error: 'Tree not found.' });
    // Advance this tree by one hour of growth: shifting its timestamps back
    // makes exactly one extra hour of fruit ripe under the existing math.
    tree.lastCollectAt -= HOUR;
    if (tree.plantedAt) tree.plantedAt -= HOUR;
    sess.user.instagramPromo.skipUsedAt = now();
    sess.user.instagramPromo.skipTreeId = tree.id;
    await save();
    const state = publicState(sess);
    state.skippedTreeId = tree.id;
    sendJson(res, 200, state);
  },

  'POST /api/instagram-daily/click': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const st = igDailyState(sess.user);
    if (!st.available && !st.pendingApply) {
      const hrs = Math.ceil(st.cooldownRemainingMs / HOUR);
      return sendJson(res, 400, { error: `Your next free Instagram skip is in about ${hrs} hour${hrs === 1 ? '' : 's'}.` });
    }
    const d = sess.user.instagramDaily || (sess.user.instagramDaily = {});
    if (!st.pendingApply) d.clickedAt = now();
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/instagram-daily/apply': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    const st = igDailyState(u);
    if (!st.pendingApply) {
      if (st.available)
        return sendJson(res, 400, { error: 'Visit the Instagram page first to unlock your free skip.' });
      const hrs = Math.ceil(st.cooldownRemainingMs / HOUR);
      return sendJson(res, 400, { error: `Your next free Instagram skip is in about ${hrs} hour${hrs === 1 ? '' : 's'}.` });
    }
    let message;
    if (u.trees.length > 0) {
      // Advance every tree by 5 minutes of growth under the existing math.
      for (const tree of u.trees) {
        tree.lastCollectAt -= IG_DAILY.skipMs;
        if (tree.plantedAt) tree.plantedAt -= IG_DAILY.skipMs;
      }
      message = '⏩ 5-minute skip applied! All your trees just grew 5 minutes of fruit 🌱';
    } else {
      u.coins += IG_DAILY.fallbackCoins;
      message = `🪙 You got ${IG_DAILY.fallbackCoins} free coins! Plant a tree to start growing 🌱`;
    }
    u.instagramDaily.lastClaimAt = now();
    delete u.instagramDaily.clickedAt;
    await save();
    const state = publicState(sess);
    state.instagramSkipMessage = message;
    sendJson(res, 200, state);
  },

  'POST /api/roulette/spin': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    if (!rouletteEligible(u)) return sendJson(res, 403, { error: 'This game is not available for your account.' });
    if (u.roulette && u.roulette.spunAt)
      return sendJson(res, 400, { error: 'You already used your one Christmas spin 🎄' });
    if (u.balanceCents < ROULETTE.spinCostCents)
      return sendJson(res, 400, { error: 'You need $200 to spin the Christmas roulette.' });
    u.balanceCents -= ROULETTE.spinCostCents;
    const prize = pickRoulettePrize();
    let message;
    if (prize.id === 'golden-christmas-tree' || prize.id === 'christmas-tree') {
      u.trees.push({ id: db.nextTreeId++, species: prize.id, plantedAt: now(), lastCollectAt: now() });
      message = `🎉 You won a ${prize.label}! It's planted in your orchard 🎄`;
    } else if (prize.id === 'coins') {
      u.coins += prize.coins;
      message = `🎉 You won ${prize.coins.toLocaleString()} free coins! 🪙`;
    } else if (prize.id === 'booster') {
      u.booster = { startAt: now(), until: now() + HOUR };
      message = '🎉 You won a 2x Booster! All your trees grow double fruit for 1 hour ⚡';
    } else { // skip
      if (u.trees.length > 0) {
        for (const tree of u.trees) {
          tree.lastCollectAt -= 3 * HOUR;
          if (tree.plantedAt) tree.plantedAt -= 3 * HOUR;
        }
        message = '🎉 You won Skip 3 hours! All your trees just grew 3 hours of fruit ⏩';
      } else {
        u.coins += 750;
        message = '🎉 You won 750 free coins! 🪙';
      }
    }
    u.roulette = { spunAt: now(), prizeId: prize.id, prizeLabel: prize.label, prizeEmoji: prize.emoji };
    // House margin -> owner commission (owner dashboard only, never shown to her).
    const commissionCents = Math.max(0, ROULETTE.spinCostCents - prize.valueCents);
    if (commissionCents > 0) {
      db.commission.pendingCents += commissionCents;
      db.commission.ledger.push({
        username: u.username, type: 'roulette', tree: prize.label,
        amountCents: ROULETTE.spinCostCents, commissionCents, at: now(),
      });
    }
    await save();
    const state = publicState(sess);
    state.roulettePrize = { id: prize.id, label: prize.label, emoji: prize.emoji, message };
    sendJson(res, 200, state);
  },

  'POST /api/wheel/spin': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { tier } = await readBody(req);
    const wheel = WHEELS.find(w => w.id === tier);
    if (!wheel) return sendJson(res, 400, { error: 'Unknown roulette.' });
    const u = sess.user;
    if (u.balanceCents < wheel.spinCostCents)
      return sendJson(res, 400, { error: `You need $${wheel.spinCostCents / 100} to spin the ${wheel.name}.` });
    u.balanceCents -= wheel.spinCostCents;
    const prize = pickWheelPrize(wheel);
    const message = applyWheelPrize(u, prize);
    // House margin -> owner commission (dashboard only). Owner pays none.
    if (!u.isOwner) {
      const commissionCents = Math.max(0, wheel.spinCostCents - prize.valueCents);
      if (commissionCents > 0) {
        db.commission.pendingCents += commissionCents;
        db.commission.ledger.push({
          username: u.username, type: 'roulette',
          tree: `${wheel.name}: ${prize.label}`,
          amountCents: wheel.spinCostCents, commissionCents, at: now(),
        });
      }
    }
    await save();
    const state = publicState(sess);
    state.wheelPrize = { tier: wheel.id, id: prize.id, label: prize.label, emoji: prize.emoji, message };
    sendJson(res, 200, state);
  },

  'POST /api/owner/grab': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const amount = db.commission.pendingCents;
    db.commission.pendingCents = 0;
    db.commission.collectedCents += amount;
    sess.user.balanceCents += amount;
    await save();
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
    await save();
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

(async () => {
  try {
    await loadDb();
    await applyOneTimeGrants();
  } catch (err) {
    // Never start empty over existing data: exit so the host restarts us.
    console.error('Failed to load game state:', err.message);
    process.exit(1);
  }
  server.listen(PORT, () => console.log(
    `Buy a Tree running on port ${PORT}, storage: ${USE_REDIS ? 'Upstash Redis' : DATA_FILE}`));
})();
