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
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
// Fail closed: no default owner code in source. Set OWNER_CODE in the host env.
const OWNER_CODE = process.env.OWNER_CODE || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_REDIS = !!(REDIS_URL && REDIS_TOKEN);
const REDIS_KEY = 'buyatree:state';
const INDEX_FILE = path.join(__dirname, 'index.html');
// Keep in sync with APP_VERSION in index.html. Clients poll /api/version
// and auto-reload (when safe) after a deploy — no manual refresh needed.
const APP_VERSION = '2026.12.21-12';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// Targeted gifts/grants match usernames forgivingly: case-insensitive and
// ignoring trailing periods, so "Artemthakilla123." (the account's actual
// username, with a trailing dot) matches the "Artemthakilla123" target.
function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase().replace(/\.+$/, '');
}
function usernameMatches(a, b) {
  const na = normalizeUsername(a);
  return !!na && na === normalizeUsername(b);
}

// priceCents / coinsPerHour — all game math is server-side; client values are never trusted.
// Economy v2 (2026-12-20): new trees yield ~11% of price in coins/hour, so
// over a 7-day life gross fruit ≈1.7-1.9x price (10 coins = $1). After the
// 10% cash-out fee + half-price sell-back the player roughly doubles their
// money in a week — generous and fair, not the old 10-17x money printer.
// Existing trees are GRANDFATHERED at their pre-v2 yield (LEGACY_YIELDS,
// stamped onto each tree as yieldCoinsPerHour by migration).
const CATALOG = [
  { id: 'apple',        name: 'Apple Tree',   emoji: '🍎', priceCents: 2000,   coinsPerHour: 2 },
  { id: 'peach',        name: 'Peach Tree',   emoji: '🍑', priceCents: 4500,   coinsPerHour: 5 },
  { id: 'grape',        name: 'Grape Vine',   emoji: '🍇', priceCents: 9000,   coinsPerHour: 10 },
  { id: 'orange',       name: 'Orange Tree',  emoji: '🍊', priceCents: 15000,  coinsPerHour: 17 },
  { id: 'pistachio',    name: 'Pistachio',    emoji: '🌰', priceCents: 32000,  coinsPerHour: 35 },
  { id: 'avocado',      name: 'Avocado Tree', emoji: '🥑', priceCents: 60000,  coinsPerHour: 66 },
  { id: 'golden-mango', name: 'Golden Mango', emoji: '🥭', priceCents: 120000, coinsPerHour: 132 },
];
// Pre-v2 yields, only for grandfathering trees planted before the rebalance.
const LEGACY_YIELDS = {
  'apple': 15, 'peach': 38, 'grape': 80, 'orange': 140,
  'pistachio': 320, 'avocado': 640, 'golden-mango': 1400,
  'christmas-tree': 120, 'golden-christmas-tree': 200,
  'pine-tree': 40, 'frost-pine': 150, 'diamond-pine': 500,
};
const speciesById = Object.fromEntries(CATALOG.map(s => [s.id, s]));

// 🎄 Seasonal species: roulette prizes year-round, buyable in the shop
// during December, and full market citizens (list/ticker/charts/movers,
// bots + news move them, tradable, limit orders, sell-back half market).
// priceCents is the nominal/base value (deci-coins: 12000 = 🪙 1,200).
const SEASONAL_CATALOG = [
  { id: 'christmas-tree',        name: 'Christmas Tree',        emoji: '🎄', priceCents: 40000,  coinsPerHour: 44,  seasonal: true },
  { id: 'golden-christmas-tree', name: 'Golden Christmas Tree', emoji: '🌟', priceCents: 60000,  coinsPerHour: 66,  seasonal: true },
  { id: 'pine-tree',             name: 'Pine Tree',             emoji: '🌲', priceCents: 12000,  coinsPerHour: 13,  seasonal: true },
  { id: 'frost-pine',            name: 'Frost Pine',            emoji: '❄️', priceCents: 45000,  coinsPerHour: 50,  seasonal: true },
  { id: 'diamond-pine',          name: 'Diamond Pine',          emoji: '💎', priceCents: 200000, coinsPerHour: 220, seasonal: true },
];
const SEASONAL_SPECIES_IDS = new Set(SEASONAL_CATALOG.map(s => s.id));
function isSeasonalSpecies(speciesId) { return SEASONAL_SPECIES_IDS.has(speciesId); }
// Special prize-only species (not in the shop): won on the roulettes.
// priceCents is the nominal value; sell-back pays half, like shop trees.
const SPECIAL_CATALOG = [
  ...SEASONAL_CATALOG,
  // CS2 Roulette grand prize (Artemthakilla123 only): best yield in the game.
  { id: 'galil-gun-tree',        name: 'Galil Gun Tree',        emoji: '🔫🌳', priceCents: 250000, coinsPerHour: 400 },
  // CS2 Roulette #2 (Knife & Agents, $100/spin) prize-only species.
  { id: 'knife-tree',            name: 'Knife Tree',            emoji: '🔪🌳', priceCents: 300000, coinsPerHour: 550 },
  { id: 'agents-tree',           name: 'Agents Tree',           emoji: '🕵️🌳', priceCents: 270000, coinsPerHour: 480 },
  { id: 'awp-tree',              name: 'AWP Tree',              emoji: '🎯🌳', priceCents: 200000, coinsPerHour: 350 },
  { id: 'ak47-tree',             name: 'AK-47 Tree',            emoji: '💥🌳', priceCents: 180000, coinsPerHour: 300 },
  // Statkevych Special gym trees (Foul4urs only): prize-only, excluded
  // from trading/market like the CS2 species above.
  { id: 'gym-tree',         name: 'Gym Tree',         emoji: '💪🌳', priceCents: 180000, coinsPerHour: 320 },
  { id: 'dumbbell-oak',          name: 'Dumbbell Oak',          emoji: '🏋️🌳', priceCents: 140000, coinsPerHour: 240 },
  { id: 'protein-pine',          name: 'Protein Pine',          emoji: '🥤🌳', priceCents: 110000, coinsPerHour: 180 },
];
for (const sp of SPECIAL_CATALOG) speciesById[sp.id] = sp;
// 🔫 CS2 species were made for one specific user (Artemthakilla123): they
// can never be player-traded or put in limit orders, and they are hidden
// from the trading market display (market list, ticker, charts) for
// everyone, owner included. They stay in the orchard and roulette prizes,
// internal price tracking continues for sell-back value, and sell-back to
// the game is still allowed.
const CS2_SPECIES_IDS = new Set([
  'galil-gun-tree', 'knife-tree', 'agents-tree', 'awp-tree', 'ak47-tree',
]);
// 💪 Gym species were made for one specific user (Foul4urs, Statkevych
// Special): same exclusion as CS2 — never player-traded, no limit orders,
// hidden from the trading market display for everyone. Orchard, roulette
// prizes, internal price tracking and sell-back all still work.
const GYM_SPECIES_IDS = new Set([
  'gym-tree', 'dumbbell-oak', 'protein-pine',
]);
const EXCLUDED_SPECIES_IDS = new Set([...CS2_SPECIES_IDS, ...GYM_SPECIES_IDS]);
function isCs2Species(speciesId) { return CS2_SPECIES_IDS.has(speciesId); }

// ---------- ❤️ Supporter shop: 💎 Golden Leaves (safe model) ----------
// Real money buys ONLY Golden Leaves, and leaves buy ONLY fixed-price
// items (cosmetics + premium yield trees) — never chance. Coins stay
// free/earned, roulettes take free coins only, and there is NO direct
// conversion either way (leaves <-> coins), so paid chance never exists.
// Cosmetic trees are decorative: 0 yield, bound to the account, excluded
// from market/trades/limit orders/sell-back/quests. Premium yield trees
// (owner, 2026-12-21) are leaves-only, bound the same way (non-tradable,
// non-sellable, excluded from market/limit orders), but grow real fruit
// coins for a fixed 7-day life and count in orchard/quests/leaderboard.
const COSMETIC_TREE_CATALOG = [
  { id: 'cosmetic-sakura', name: 'Sakura Tree', emoji: '🌸', priceCents: 0, coinsPerHour: 0, cosmetic: true },
  { id: 'cosmetic-palm',   name: 'Palm Tree',   emoji: '🌴', priceCents: 0, coinsPerHour: 0, cosmetic: true },
  { id: 'cosmetic-bamboo', name: 'Bamboo',      emoji: '🎋', priceCents: 0, coinsPerHour: 0, cosmetic: true },
];
for (const sp of COSMETIC_TREE_CATALOG) speciesById[sp.id] = sp;
const COSMETIC_SPECIES_IDS = new Set(COSMETIC_TREE_CATALOG.map(sp => sp.id));
function isCosmeticSpecies(speciesId) { return COSMETIC_SPECIES_IDS.has(speciesId); }
for (const id of COSMETIC_SPECIES_IDS) EXCLUDED_SPECIES_IDS.add(id);
// 💎 Premium yield trees: leaves-only, bound, 7-day life, real fruit.
// priceCents 0 = never coin-priced / never on the market (yield ratio 1,
// so fruit pay is exactly the listed coins/hr, no market scaling).
const PREMIUM_TREE_CATALOG = [
  { id: 'premium-starfruit', name: 'Starfruit Tree', emoji: '🌟', priceCents: 0, coinsPerHour: 500, premium: true, priceLeaves: 250, lifespanDays: 7 },
  { id: 'premium-crystal',   name: 'Crystal Tree',   emoji: '🔮', priceCents: 0, coinsPerHour: 1200, premium: true, priceLeaves: 500, lifespanDays: 7 },
  { id: 'premium-galaxy',    name: 'Galaxy Tree',    emoji: '🌌', priceCents: 0, coinsPerHour: 3000, premium: true, priceLeaves: 1000, lifespanDays: 7 },
];
for (const sp of PREMIUM_TREE_CATALOG) speciesById[sp.id] = sp;
const PREMIUM_SPECIES_IDS = new Set(PREMIUM_TREE_CATALOG.map(sp => sp.id));
function isPremiumSpecies(speciesId) { return PREMIUM_SPECIES_IDS.has(speciesId); }
for (const id of PREMIUM_SPECIES_IDS) EXCLUDED_SPECIES_IDS.add(id);
const PREMIUM_TREE_ITEMS = PREMIUM_TREE_CATALOG.map(sp => ({
  id: 'premium-' + sp.id.replace('premium-', ''), kind: 'premium-tree', species: sp.id,
  emoji: sp.emoji, name: sp.name, priceLeaves: sp.priceLeaves,
  coinsPerHour: sp.coinsPerHour, lifespanDays: sp.lifespanDays,
  desc: `🔥 Insane payout: ${sp.coinsPerHour.toLocaleString('en-US')} coins/hr for ${sp.lifespanDays} days. Bound to your orchard — can't be traded or sold.`,
}));
const premiumTreeItemById = Object.fromEntries(PREMIUM_TREE_ITEMS.map(i => [i.id, i]));
function isExcludedSpecies(speciesId) { return EXCLUDED_SPECIES_IDS.has(speciesId); }
function notTradeableMsg(speciesId) {
  if (isPremiumSpecies(speciesId))
    return '💎 Golden Leaves trees are bound to your orchard — they can\'t be traded.';
  return isCosmeticSpecies(speciesId)
    ? '🌸 Decorative supporter trees are bound to your orchard — they can\'t be traded.'
    : CS2_NOT_TRADEABLE_MSG;
}

const LEAF_PACKS = [
  { id: 'leaves-100',  leaves: 100,  amountCents: 299,  label: '100 Golden Leaves' },
  { id: 'leaves-220',  leaves: 220,  amountCents: 499,  label: '220 Golden Leaves' },
  { id: 'leaves-500',  leaves: 500,  amountCents: 999,  label: '500 Golden Leaves' },
  { id: 'leaves-1200', leaves: 1200, amountCents: 1999, label: '1,200 Golden Leaves' },
];
const COSMETIC_ITEMS = [
  { id: 'supporter-badge', kind: 'badge', emoji: '👑❤️', name: 'Supporter Badge', priceLeaves: 100,
    desc: 'Shows 👑❤️ next to your name everywhere.' },
  { id: 'frame-gold', kind: 'frame', emoji: '🟡', name: 'Gold Avatar Frame', priceLeaves: 150,
    desc: 'A shining gold ring around your avatar.' },
  { id: 'frame-diamond', kind: 'frame', emoji: '💎', name: 'Diamond Avatar Frame', priceLeaves: 300,
    desc: 'An icy diamond ring around your avatar.' },
  { id: 'frame-rainbow', kind: 'frame', emoji: '🌈', name: 'Rainbow Avatar Frame', priceLeaves: 500,
    desc: 'An animated rainbow ring around your avatar.' },
  { id: 'skin-sunset', kind: 'skin', emoji: '🌅', name: 'Sunset Orchard Skin', priceLeaves: 200,
    desc: 'Warm sunset colors for your whole orchard.' },
  { id: 'skin-snow', kind: 'skin', emoji: '❄️', name: 'Snow Orchard Skin', priceLeaves: 200,
    desc: 'Cool snowy colors for your whole orchard.' },
  { id: 'skin-neon', kind: 'skin', emoji: '🌃', name: 'Neon Orchard Skin', priceLeaves: 350,
    desc: 'Electric neon colors for your whole orchard.' },
  { id: 'tree-sakura', kind: 'tree', species: 'cosmetic-sakura', emoji: '🌸', name: 'Sakura Tree', priceLeaves: 250,
    desc: 'Decorative orchard tree. No fruit, just pretty.' },
  { id: 'tree-palm', kind: 'tree', species: 'cosmetic-palm', emoji: '🌴', name: 'Palm Tree', priceLeaves: 250,
    desc: 'Decorative orchard tree. No fruit, just pretty.' },
  { id: 'tree-bamboo', kind: 'tree', species: 'cosmetic-bamboo', emoji: '🎋', name: 'Bamboo', priceLeaves: 150,
    desc: 'Decorative orchard tree. No fruit, just pretty.' },
];
const cosmeticItemById = Object.fromEntries(COSMETIC_ITEMS.map(i => [i.id, i]));
const leafPackById = Object.fromEntries(LEAF_PACKS.map(i => [i.id, i]));
// Stripe keys come from the host env only — never hardcode them.
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_API_BASE = (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
function stripeEnabled() { return !!(STRIPE_SECRET_KEY && STRIPE_WEBHOOK_SECRET); }
function ensureCosmetics(user) {
  let changed = false;
  if (!Number.isInteger(user.goldenLeaves) || user.goldenLeaves < 0) {
    user.goldenLeaves = Math.max(0, Math.floor(Number(user.goldenLeaves) || 0)); changed = true;
  }
  if (!user.cosmetics || typeof user.cosmetics !== 'object' || Array.isArray(user.cosmetics)) {
    user.cosmetics = { owned: [], equipped: { badge: false, frame: null, skin: null } }; changed = true;
  }
  const c = user.cosmetics;
  if (!Array.isArray(c.owned)) { c.owned = []; changed = true; }
  c.owned = [...new Set(c.owned.filter(id => cosmeticItemById[id]))];
  if (!c.equipped || typeof c.equipped !== 'object') {
    c.equipped = { badge: false, frame: null, skin: null }; changed = true;
  }
  const eq = c.equipped;
  if (typeof eq.badge !== 'boolean') { eq.badge = false; changed = true; }
  if (eq.badge && !c.owned.includes('supporter-badge')) { eq.badge = false; changed = true; }
  for (const slot of ['frame', 'skin']) {
    if (eq[slot] !== null && !(cosmeticItemById[eq[slot]]
        && cosmeticItemById[eq[slot]].kind === slot && c.owned.includes(eq[slot]))) {
      eq[slot] = null; changed = true;
    }
  }
  if (!Array.isArray(user.purchaseHistory)) { user.purchaseHistory = []; changed = true; }
  return changed;
}
function supporterOf(user) {
  if (!user) return { badge: false, frame: null };
  ensureCosmetics(user);
  return { badge: !!user.cosmetics.equipped.badge, frame: user.cosmetics.equipped.frame };
}

// ---------- 🌱 Land: plot capacity + expansions ----------
// New players start with 12 plots. Expansions are repeatable and the
// price scales +25% per land purchase (any size). Existing players are
// grandfathered on first read: capacity covers every tree they already
// own, rounded up to the next 6 — nobody ever loses a tree to land.
const LAND_START_PLOTS = 12;
const LAND_EXPANSIONS = [
  { plots: 6, baseCoins: 5000 },
  { plots: 12, baseCoins: 12000 },
  { plots: 24, baseCoins: 30000 },
];
function landGrandfatherCapacity(treeCount) {
  return Math.max(LAND_START_PLOTS, Math.ceil((treeCount || 0) / 6) * 6);
}
function ensureLand(user) {
  let changed = false;
  if (!Array.isArray(user.trees)) user.trees = [];
  if (!Number.isInteger(user.landCapacity) || user.landCapacity < 0) {
    user.landCapacity = landGrandfatherCapacity(user.trees.length);
    changed = true;
  }
  // Never strand existing trees: capacity always covers what's planted
  // (prizes/trades/owner grants auto-expand instead of being lost).
  const needed = landGrandfatherCapacity(user.trees.length);
  if (user.landCapacity < needed && user.trees.length > user.landCapacity) {
    user.landCapacity = needed; changed = true;
  }
  if (!Number.isInteger(user.landPurchases) || user.landPurchases < 0) {
    user.landPurchases = 0; changed = true;
  }
  return changed;
}
function landPriceCoins(baseCoins, purchases) {
  return Math.round(baseCoins * Math.pow(1.25, purchases || 0));
}
function landState(user) {
  ensureLand(user);
  const used = user.trees.length;
  return {
    capacity: user.landCapacity, used,
    free: Math.max(0, user.landCapacity - used),
    full: used >= user.landCapacity,
    purchases: user.landPurchases,
    expansions: LAND_EXPANSIONS.map(e => {
      const priceCoins = landPriceCoins(e.baseCoins, user.landPurchases);
      return { plots: e.plots, baseCoins: e.baseCoins, priceCoins,
        priceCents: priceCoins * 10,
        affordable: user.balanceCents >= priceCoins * 10 };
    }),
  };
}
const LAND_FULL_MSG = '🌱 Your land is full — buy more land to plant new trees!';
function landFull(user) { ensureLand(user); return user.trees.length >= user.landCapacity; }

function supportShopState(user) {
  ensureCosmetics(user);
  const owned = new Set(user.cosmetics.owned);
  const eq = user.cosmetics.equipped;
  const isEquipped = item => item.kind === 'badge' ? !!eq.badge
    : item.kind === 'frame' ? eq.frame === item.id
    : item.kind === 'skin' ? eq.skin === item.id
    : owned.has(item.id); // cosmetic trees live in the orchard once owned
  return {
    enabled: stripeEnabled(),
    goldenLeaves: user.goldenLeaves,
    packs: LEAF_PACKS.map(pack => ({ ...pack, priceLabel: '$' + (pack.amountCents / 100).toFixed(2) })),
    items: COSMETIC_ITEMS.map(item => ({
      ...item, owned: owned.has(item.id), equipped: isEquipped(item),
      affordable: user.goldenLeaves >= item.priceLeaves,
    })),
    // 💎 Premium yield trees are repeatable (buy as many as you like),
    // unlike one-time cosmetics — ownedCount is just for display.
    premiumTrees: PREMIUM_TREE_ITEMS.map(item => ({
      ...item,
      ownedCount: user.trees.filter(t => t.species === item.species).length,
      affordable: user.goldenLeaves >= item.priceLeaves,
    })),
    equipped: { ...eq },
    history: user.purchaseHistory.slice(-30).reverse(),
    // Setup hint is owner-only; players just see "Coming soon".
    ownerSetupNote: (!stripeEnabled() && user.isOwner)
      ? 'Owner setup: set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in the host env, and point the Stripe webhook at /api/stripe/webhook.'
      : null,
  };
}
function recordPurchase(user, entry) {
  ensureCosmetics(user);
  user.purchaseHistory.push({ id: crypto.randomBytes(6).toString('hex'), at: now(), ...entry });
  if (user.purchaseHistory.length > 200) user.purchaseHistory = user.purchaseHistory.slice(-200);
}
function grantLeaves(user, leaves, label, extra) {
  ensureCosmetics(user);
  user.goldenLeaves += leaves;
  recordPurchase(user, { kind: 'grant', label, leavesDelta: leaves, ...(extra || {}) });
}
const CS2_NOT_TRADEABLE_MSG = '🌳 Those special trees can\'t be traded — they were made for one specific player.';

// ---------- 🕐 market hours (07:00–21:00 America/Los_Angeles) ----------
// The live market opens every day at 7:00 AM PT and closes at 9:00 PM PT.
// While CLOSED: shop buys, sell-backs and limit-order placement are
// rejected, limit orders don't fill, and prices are frozen (no event
// moves, no mean-reversion drift for closed hours). Player-to-player
// trades (create/accept/cancel/decline) work around the clock, as do
// collecting fruit, roulettes, streak/quests, Instagram rewards and
// limit-order close/cancel.
// All boundary math is done in America/Los_Angeles via Intl, so DST is
// handled correctly; the client counts down from server timestamps.
const MARKET_TIME_ZONE = 'America/Los_Angeles';
const MARKET_OPEN_HOUR = 7;   // 7:00 AM PT
const MARKET_CLOSE_HOUR = 21; // 9:00 PM PT
const MARKET_CLOSED_MSG =
  '🌙 Market closed — opens 7:00 AM PT. Player trades, collecting fruit and roulettes still work!';
function marketNow() {
  // Test hook (never set in prod): freeze the market clock at a timestamp
  // so open/closed boundaries can be exercised deterministically.
  const t = Number(process.env.MARKET_TEST_NOW_MS);
  return Number.isFinite(t) && t > 0 ? t : Date.now();
}
const marketPtFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: MARKET_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function ptParts(ts) {
  const parts = Object.fromEntries(marketPtFmt.formatToParts(new Date(ts))
    .map(x => [x.type, Number(x.value)]));
  return parts; // {year, month, day, hour, minute, second} in PT
}
function ptOffsetMs(ts) {
  const p = ptParts(ts);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - Math.floor(ts / 1000) * 1000;
}
// UTC timestamp of a PT wall-clock time (07:00 / 21:00 are never inside a
// DST gap/overlap, which happen at 2 AM, so this is unambiguous).
function ptWallTimeToUtc(year, month, day, hour) {
  const wall = Date.UTC(year, month - 1, day, hour);
  let utc = wall - ptOffsetMs(wall);
  utc = wall - ptOffsetMs(utc); // refine with the offset at the candidate
  return utc;
}
function ptAddDays(year, month, day, delta) {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
function marketSession(year, month, day) {
  return {
    opensAt: ptWallTimeToUtc(year, month, day, MARKET_OPEN_HOUR),
    closesAt: ptWallTimeToUtc(year, month, day, MARKET_CLOSE_HOUR),
  };
}
function marketHoursState(at) {
  if (at === undefined) at = marketNow();
  const paused = !!(typeof db !== 'undefined' && db.settings && db.settings.marketPaused);
  const p = ptParts(at);
  let session = marketSession(p.year, p.month, p.day);
  let open = false;
  if (at >= session.opensAt && at < session.closesAt) {
    open = true;
  } else if (at >= session.closesAt) {
    const t = ptAddDays(p.year, p.month, p.day, 1);
    session = marketSession(t.year, t.month, t.day); // tomorrow's session
  } // else: before today's open — session is today's upcoming session
  return {
    open: open && !paused,
    paused,
    timeZone: MARKET_TIME_ZONE,
    openHour: MARKET_OPEN_HOUR,
    closeHour: MARKET_CLOSE_HOUR,
    opensAt: session.opensAt,
    closesAt: session.closesAt,
    nextChangeAt: (open && !paused) ? session.closesAt : session.opensAt,
  };
}
function isMarketOpen(at) { return !(db.settings && db.settings.marketPaused) && marketHoursState(at).open; }
// Next 9:00 PM PT close strictly after `at` (today's if still ahead,
// otherwise tomorrow's). Limit orders live only until this moment.
function nextMarketCloseAt(at) {
  if (at === undefined) at = marketNow();
  const p = ptParts(at);
  const today = marketSession(p.year, p.month, p.day);
  if (at < today.closesAt) return today.closesAt;
  const t = ptAddDays(p.year, p.month, p.day, 1);
  return marketSession(t.year, t.month, t.day).closesAt;
}
// 🎄 December season (PT): seasonal trees join the shop + limit-buy list.
function isDecemberSeason(at) { return ptParts(at === undefined ? marketNow() : at).month === 12; }
function shopSpecies(at) {
  return isDecemberSeason(at) ? [...CATALOG, ...SEASONAL_CATALOG] : CATALOG.slice();
}
function isInShop(speciesId, at) { return shopSpecies(at).some(s => s.id === speciesId); }
function rejectIfMarketClosed(res) {
  if (isMarketOpen()) return false;
  sendJson(res, 400, { error: MARKET_CLOSED_MSG });
  return true;
}
// Open-market intervals intersecting [start, end], oldest first.
function marketOpenIntervalsBetween(start, end) {
  const intervals = [];
  if (!(end > start)) return intervals;
  const p = ptParts(start);
  let { year, month, day } = ptAddDays(p.year, p.month, p.day, -1);
  for (let i = 0; i < 10000; i++) {
    const session = marketSession(year, month, day);
    if (session.opensAt >= end) break;
    const from = Math.max(start, session.opensAt);
    const to = Math.min(end, session.closesAt);
    if (to > from) intervals.push([from, to]);
    ({ year, month, day } = ptAddDays(year, month, day, 1));
  }
  return intervals;
}
function marketOpenMsBetween(start, end) {
  return marketOpenIntervalsBetween(start, end)
    .reduce((a, [from, to]) => a + (to - from), 0);
}
// Timestamp at which `openMs` of open-market time has elapsed since start
// (closed hours don't count). Used to advance the reversion cursor without
// losing the partial-hour remainder across a close.
function advanceByOpenMs(start, openMs) {
  let remaining = openMs;
  // Search far enough ahead: worst case every day adds 14 open hours.
  const horizon = start + (Math.ceil(openMs / (14 * HOUR)) + 2) * DAY;
  for (const [from, to] of marketOpenIntervalsBetween(start, horizon)) {
    if (to - from >= remaining) return from + remaining;
    remaining -= to - from;
  }
  return horizon;
}

// ---------- 📈 crypto-style tree market ----------
// Every species (shop + prize-only) has a base price (its catalog nominal)
// and a LIVE market price in db.market, moved by volume like a crypto coin:
// buys push up, sell-backs push down, completed trades push toward the
// trade-implied value. Market-maker bots + random news events keep prices
// wiggling between player actions (price-only, never pay out of the pool).
// Anti-manipulation: max ±8% per player event, clamped to
// 50%–150% of base, slow mean-reversion toward base, owner activity
// never moves prices, and repeat trades between the same pair are dampened
// (wash-trade protection). Fruit pay follows the live price too:
// effective yield = base yield x (live price / base price), so the
// 50%-150% price clamp also bounds fruit pay to 0.5x-1.5x of base.
const ALL_SPECIES = [...CATALOG, ...SPECIAL_CATALOG];
const MARKET_MIN_PCT = 50;          // floor: 50% of base
const MARKET_MAX_PCT = 150;         // cap: 150% of base
const MARKET_MAX_MOVE_PCT = 8;      // max ±8% per player event (bots ±1.5%, news ±10%)
const MARKET_HISTORY_CAP = 200;     // points kept per species
const MARKET_VOLUME_CAP = 500;      // volume events kept per species
function marketBounds(sp) {
  return {
    min: Math.round(sp.priceCents * MARKET_MIN_PCT / 100),
    max: Math.round(sp.priceCents * MARKET_MAX_PCT / 100),
  };
}
function clampMarketPrice(sp, cents) {
  const { min, max } = marketBounds(sp);
  return Math.min(max, Math.max(min, Math.round(cents)));
}
function ensureMarket() {
  let changed = false;
  if (!db.market || typeof db.market !== 'object') { db.market = { species: {}, lastReversionAt: now() }; changed = true; }
  if (!db.market.species || typeof db.market.species !== 'object') { db.market.species = {}; changed = true; }
  if (typeof db.market.lastReversionAt !== 'number') { db.market.lastReversionAt = now(); changed = true; }
  if (typeof db.market.nextBotAt !== 'number' || !(db.market.nextBotAt > 0)) { db.market.nextBotAt = marketNow() + 2 * 60 * 1000; changed = true; }
  if (!db.market.news || typeof db.market.news !== 'object') {
    db.market.news = { active: [], nextEventAt: 0, dayKey: '', todayCount: 0, todayTarget: 3, nextNewsId: 1 };
    changed = true;
  }
  if (!Array.isArray(db.market.news.active)) { db.market.news.active = []; changed = true; }
  if (typeof db.market.news.nextNewsId !== 'number') { db.market.news.nextNewsId = 1; changed = true; }
  for (const sp of ALL_SPECIES) {
    let m = db.market.species[sp.id];
    if (!m || typeof m !== 'object') {
      m = db.market.species[sp.id] = {
        priceCents: sp.priceCents,
        history: [{ at: now(), priceCents: sp.priceCents }],
        volume: [],
      };
      changed = true;
      continue;
    }
    if (typeof m.priceCents !== 'number' || !(m.priceCents > 0)) { m.priceCents = sp.priceCents; changed = true; }
    const clamped = clampMarketPrice(sp, m.priceCents);
    if (clamped !== m.priceCents) { m.priceCents = clamped; changed = true; }
    if (!Array.isArray(m.history)) { m.history = [{ at: now(), priceCents: m.priceCents }]; changed = true; }
    m.history = m.history.filter(h => h && typeof h.at === 'number' && typeof h.priceCents === 'number')
      .map(h => ({ at: h.at, priceCents: h.priceCents,
        ...(h.kind ? { kind: String(h.kind) } : {}),
        ...(h.username ? { username: String(h.username) } : {}),
        ...(h.count ? { count: h.count } : {}),
        ...(h.template ? { template: String(h.template) } : {}),
        ...(typeof h.valueCents === 'number' ? { valueCents: h.valueCents } : {}) }));
    if (m.history.length > MARKET_HISTORY_CAP) {
      m.history = m.history.slice(-MARKET_HISTORY_CAP); changed = true;
    }
    if (!m.history.length) { m.history = [{ at: now(), priceCents: m.priceCents }]; changed = true; }
    if (!Array.isArray(m.volume)) { m.volume = []; changed = true; }
    m.volume = m.volume.filter(v => v && typeof v.at === 'number')
      .map(v => ({ at: v.at, kind: v.kind || 'buy', count: v.count || 1,
        valueCents: Math.round(v.valueCents || 0),
        ...(v.username ? { username: String(v.username) } : {}),
        ...(v.template ? { template: String(v.template) } : {}),
        ...(typeof v.priceCents === 'number' ? { priceCents: v.priceCents } : {}) }));
    if (m.volume.length > MARKET_VOLUME_CAP) {
      m.volume = m.volume.slice(-MARKET_VOLUME_CAP); changed = true;
    }
  }
  if (backfillMarketHistory()) changed = true;
  if (seedSeasonalMarketHistory()) changed = true;
  return changed;
}
// One-time backfill: replay past player events (ledger buys/sell-backs +
// completed trades) through the market formulas so charts show real
// movement from before the market launched instead of a flat line.
// Current live prices are NOT changed — replay only builds history/volume,
// ending with a 'live' point at the current price.
function backfillMarketHistory() {
  if (!db.market || db.market.backfilledAt) return false;
  db.market.backfilledAt = now(); // set first: replay helpers re-enter ensureMarket
  const ledger = (db.commission && Array.isArray(db.commission.ledger)) ? db.commission.ledger : [];
  const trades = Array.isArray(db.trades) ? db.trades : [];
  const byName = Object.fromEntries(ALL_SPECIES.map(sp => [sp.name, sp]));
  const events = {}; // speciesId -> [{at,kind,username,count,valueCents,pct}]
  const add = (speciesId, ev) => { (events[speciesId] = events[speciesId] || []).push(ev); };
  for (const e of ledger) {
    if (!e || typeof e.at !== 'number') continue;
    const sp = byName[e.tree];
    if (!sp) continue;
    if (e.type === 'purchase')
      add(sp.id, { at: e.at, kind: 'buy', username: e.username, count: 1,
        valueCents: e.amountCents || sp.priceCents,
        pct: marketImpactPct(sp.id, e.amountCents || sp.priceCents) });
    else if (e.type === 'sellback')
      add(sp.id, { at: e.at, kind: 'sell', username: e.username, count: 1,
        valueCents: e.amountCents || Math.round(sp.priceCents / 2),
        pct: -marketImpactPct(sp.id, (e.amountCents || sp.priceCents / 2) * 2) });
  }
  for (const t of trades) {
    if (!t || t.status !== 'completed' || typeof t.resolvedAt !== 'number') continue;
    if ((db.users[t.fromKey] || {}).isOwner || (db.users[t.toKey] || {}).isOwner) continue;
    const counts = {};
    for (const snap of [...(t.offerTrees || []), ...(t.requestTrees || [])])
      if (snap && snap.species && speciesById[snap.species])
        counts[snap.species] = (counts[snap.species] || 0) + 1;
    for (const [speciesId, count] of Object.entries(counts))
      add(speciesId, { at: t.resolvedAt, kind: 'trade',
        username: `${t.from} ⇄ ${t.to}`, count,
        valueCents: marketPriceCents(speciesId) * count, pct: 1 });
  }
  for (const sp of ALL_SPECIES) {
    const evs = (events[sp.id] || []).sort((a, b) => a.at - b.at);
    if (!evs.length) continue;
    const m = db.market.species[sp.id];
    let price = sp.priceCents;
    const points = [{ at: evs[0].at - 1, priceCents: price, kind: 'seed' }];
    const volume = [];
    for (const ev of evs) {
      const capped = Math.max(-MARKET_MAX_MOVE_PCT, Math.min(MARKET_MAX_MOVE_PCT, ev.pct));
      price = clampMarketPrice(sp, price * (1 + capped / 100));
      points.push({ at: ev.at, priceCents: price, kind: ev.kind,
        username: ev.username, count: ev.count, valueCents: ev.valueCents });
      volume.push({ at: ev.at, kind: ev.kind, count: ev.count,
        valueCents: ev.valueCents, username: ev.username, priceCents: price });
    }
    // Merge with any real points recorded since market launch (drop the
    // plain seed/drift points the replay supersedes), end at live price.
    const kept = m.history.filter(h => h.kind && h.kind !== 'seed');
    const merged = [...points, ...kept].sort((a, b) => a.at - b.at);
    const deduped = merged.filter((h, i) => i === 0 ||
      h.at !== merged[i - 1].at || h.priceCents !== merged[i - 1].priceCents || h.kind !== merged[i - 1].kind);
    deduped.push({ at: now(), priceCents: m.priceCents, kind: 'live' });
    m.history = deduped.length > MARKET_HISTORY_CAP
      ? deduped.filter((_, i) => i === 0 || i === deduped.length - 1 ||
          i % Math.ceil(deduped.length / MARKET_HISTORY_CAP) === 0).slice(-MARKET_HISTORY_CAP)
      : deduped;
    const volKey = v => `${v.at}|${v.kind}|${v.valueCents}|${v.username || ''}`;
    const seen = new Set(m.volume.map(volKey));
    m.volume = [...volume.filter(v => !seen.has(volKey(v))), ...m.volume]
      .sort((a, b) => a.at - b.at).slice(-MARKET_VOLUME_CAP);
  }
  return true;
}
// One-time seed: seasonal species sat in the market list with almost no
// activity (bots/news rarely targeted prize species, nobody could buy
// them), so their charts were flat lines. Give each a gentle synthetic
// bot-activity wiggle over the last ~36h ending at the live price, so
// charts/volume look alive from day one. Idempotent via flag; species
// with already-rich history are left alone.
function seedSeasonalMarketHistory() {
  if (!db.market || db.market.seasonalSeededAt) return false;
  db.market.seasonalSeededAt = now();
  const at = marketNow();
  // Deterministic wiggle factors (relative), ending at 1 = live price.
  const factors = [0.965, 0.972, 0.961, 0.978, 0.99, 0.984, 1.002, 1.014,
    1.006, 0.995, 1.008, 1.021, 1.013, 1.024, 1.017, 1.009, 1.003, 1];
  for (const sp of SEASONAL_CATALOG) {
    const m = db.market.species[sp.id];
    if (!m) continue;
    const prices = m.history.map(h => h.priceCents);
    const range = prices.length ? (Math.max(...prices) - Math.min(...prices)) / sp.priceCents : 0;
    if (m.history.length >= 8 && range > 0.02) continue; // already alive
    const live = m.priceCents;
    const points = factors.map((f, i) => ({
      at: at - (factors.length - 1 - i) * 2 * HOUR,
      priceCents: clampMarketPrice(sp, live * f),
      kind: 'bot', username: 'Market', count: 1 + (i % 3),
      valueCents: clampMarketPrice(sp, live * f),
    }));
    const kept = m.history.filter(h => h.at > at - 36 * HOUR && h.kind && h.kind !== 'seed');
    m.history = [...points, ...kept].sort((a, b) => a.at - b.at)
      .slice(-MARKET_HISTORY_CAP);
    const vol = points.map(p => ({ at: p.at, kind: 'bot', count: p.count,
      valueCents: p.valueCents, username: 'Market', priceCents: p.priceCents }));
    const volKey = v => `${v.at}|${v.kind}|${v.valueCents}|${v.username || ''}`;
    const seen = new Set(m.volume.map(volKey));
    m.volume = [...vol.filter(v => !seen.has(volKey(v))), ...m.volume]
      .sort((a, b) => a.at - b.at).slice(-MARKET_VOLUME_CAP);
  }
  return true;
}
function marketEntry(speciesId) {
  ensureMarket();
  return db.market.species[speciesId] || null;
}
function marketPriceCents(speciesId) {
  if (isCosmeticSpecies(speciesId) || isPremiumSpecies(speciesId)) return 0; // bound, never market-priced
  const sp = speciesById[speciesId];
  if (!sp) return 0;
  const m = marketEntry(speciesId);
  return m ? clampMarketPrice(sp, m.priceCents) : sp.priceCents;
}
function marketChange24hPct(speciesId) {
  const sp = speciesById[speciesId];
  const m = marketEntry(speciesId);
  if (!sp || !m) return 0;
  const dayAgo = marketNow() - DAY;
  let ref = null;
  for (const h of m.history) if (h.at <= dayAgo) ref = h.priceCents;
  if (ref == null) ref = m.history.length ? m.history[0].priceCents : sp.priceCents;
  if (!ref) return 0;
  return Math.round((marketPriceCents(speciesId) - ref) / ref * 1000) / 10;
}
function recordMarketVolume(m, kind, count, valueCents, username, opts) {
  m.volume.push({ at: (opts && opts.at) || marketNow(), kind, count: count || 1,
    valueCents: Math.round(valueCents || 0),
    ...(username ? { username } : {}),
    ...((opts && opts.template) ? { template: opts.template } : {}),
    priceCents: m.priceCents });
  if (m.volume.length > MARKET_VOLUME_CAP) m.volume = m.volume.slice(-MARKET_VOLUME_CAP);
}
function pushMarketHistory(m, meta, at) {
  m.history.push({ at: at || marketNow(), priceCents: m.priceCents, ...(meta || {}) });
  if (m.history.length > MARKET_HISTORY_CAP) m.history = m.history.slice(-MARKET_HISTORY_CAP);
}
// Move a species price by pct (capped, clamped 50–150% of base) and
// record volume. Returns the new price. opts: {at, maxMovePct, template}
// for lazy bot/news catch-up ticks timestamped in the past.
function moveMarket(speciesId, pct, kind, count, valueCents, username, opts) {
  const sp = speciesById[speciesId];
  const m = marketEntry(speciesId);
  if (!sp || !m) return 0;
  const at = (opts && opts.at) || marketNow();
  if (!isMarketOpen(at)) return m.priceCents; // 🌙 prices frozen while closed
  const cap = (opts && opts.maxMovePct) || MARKET_MAX_MOVE_PCT;
  const cappedPct = Math.max(-cap, Math.min(cap, pct));
  m.priceCents = clampMarketPrice(sp, m.priceCents * (1 + cappedPct / 100));
  recordMarketVolume(m, kind, count, valueCents, username, opts);
  // Always record an event point (even if clamped flat) so charts show
  // real activity with who/what moved the price.
  pushMarketHistory(m, { kind, count: count || 1,
    valueCents: Math.round(valueCents || 0),
    ...(username ? { username } : {}),
    ...((opts && opts.template) ? { template: opts.template } : {}) }, at);
  return m.priceCents;
}
// Buy/sell impact: one tree ≈ ±2.5%, scaled by sqrt(volume relative to
// base price) so bigger orders move more, capped at ±8% by moveMarket.
function marketImpactPct(speciesId, valueCents) {
  const sp = speciesById[speciesId];
  if (!sp) return 0;
  return 2.5 * Math.sqrt(Math.max(0, valueCents) / sp.priceCents);
}
// Hourly mean-reversion: drift 0.5%/hour back toward base so prices don't
// stick at the caps forever. Runs lazily on state reads / money events.
// Only OPEN-market hours count: prices are frozen overnight, and there is
// no catch-up drift jump when the market reopens.
function applyMarketReversion() {
  ensureMarket();
  const at = marketNow();
  if (at <= db.market.lastReversionAt) return false;
  const hours = Math.floor(marketOpenMsBetween(db.market.lastReversionAt, at) / HOUR);
  if (hours < 1) return false; // cursor stays: partial open hour accumulates
  const keep = Math.pow(0.995, hours); // fraction of the gap that remains (slow)
  let changed = false;
  for (const sp of ALL_SPECIES) {
    const m = db.market.species[sp.id];
    const next = clampMarketPrice(sp, sp.priceCents + (m.priceCents - sp.priceCents) * keep);
    if (next !== m.priceCents) {
      m.priceCents = next;
      pushMarketHistory(m, { kind: 'drift' });
      changed = true;
    }
  }
  db.market.lastReversionAt = advanceByOpenMs(db.market.lastReversionAt, hours * HOUR);
  return true;
}

// ---------- 🤖 market-maker bots + 📰 news events ----------
// Simulated small activity so prices wiggle every few minutes during
// market hours even when no player is trading. Price-only: bots/news
// never touch balances or the payout fund. Recorded as kind 'bot'/'news'
// with username 'Market' (no fake player names). Lazy: ticks run on
// state loads with catch-up for elapsed open-market time — no cron.
const BOT_MIN_GAP_MS = 3 * 60 * 1000, BOT_MAX_GAP_MS = 6 * 60 * 1000;
const NEWS_TEMPLATES = [
  { id: 'demand-up', dir: 1 }, { id: 'sunny', dir: 1 }, { id: 'festival', dir: 1 },
  { id: 'rain', dir: -1 }, { id: 'oversupply', dir: -1 }, { id: 'cold-snap', dir: -1 },
];
function visibleMarketSpecies() { return ALL_SPECIES.filter(sp => !isExcludedSpecies(sp.id)); }
function marketBotsEnabled() { return !(db.settings && db.settings.marketBotsEnabled === false); }
// Real player activity in the last 24h — busy days get a bot buy bias.
function playerActivity24h(at) {
  ensureMarket();
  let n = 0;
  for (const sp of visibleMarketSpecies())
    for (const v of db.market.species[sp.id].volume)
      if (v.at > at - DAY && ['buy', 'sell', 'trade'].includes(v.kind)) n++;
  return n;
}
// Weighted species pick for ambient activity. Seasonal trees get a
// December boost (weight 5 vs shop 3) so their prices visibly move in
// season — before this they were picked ~2% of bot ticks each and sat
// flat. Out of season they still wiggle at weight 2.
function pickAmbientSpecies(at) {
  const visible = visibleMarketSpecies();
  const december = isDecemberSeason(at);
  const weights = visible.map(sp =>
    isSeasonalSpecies(sp.id) ? (december ? 5 : 2) : 3);
  let r = Math.random() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < visible.length; i++) {
    r -= weights[i];
    if (r < 0) return visible[i];
  }
  return visible[visible.length - 1];
}
function botTick(at) {
  const sp = pickAmbientSpecies(at);
  const busy = playerActivity24h(at);
  const buyProb = 0.5 + Math.min(0.25, busy * 0.01); // quiet = balanced
  const dir = Math.random() < buyProb ? 1 : -1;
  const pct = dir * (0.3 + Math.random() * 1.2); // ±0.3–1.5%
  const count = 1 + Math.floor(Math.random() * 3);
  moveMarket(sp.id, pct, 'bot', count, marketPriceCents(sp.id) * count, 'Market',
    { at, maxMovePct: 1.5 });
}
function applyMarketBots() {
  ensureMarket();
  const at = marketNow();
  if (!marketBotsEnabled()) {
    // Keep the schedule in the future so re-enabling doesn't burst.
    if (db.market.nextBotAt <= at) { db.market.nextBotAt = at + BOT_MIN_GAP_MS; return true; }
    return false;
  }
  if (db.market.nextBotAt > at) return false;
  // Long idle (server asleep): only catch up the last ~2 hours of ticks.
  if (db.market.nextBotAt < at - 2 * HOUR) db.market.nextBotAt = at - 2 * HOUR;
  let ticks = 0;
  while (db.market.nextBotAt <= at && ticks < 60) {
    const tickAt = db.market.nextBotAt;
    if (isMarketOpen(tickAt)) botTick(tickAt); // 🌙/paused: skip, no burst later
    db.market.nextBotAt = tickAt + BOT_MIN_GAP_MS +
      Math.random() * (BOT_MAX_GAP_MS - BOT_MIN_GAP_MS);
    ticks++;
  }
  if (db.market.nextBotAt <= at) db.market.nextBotAt = at + BOT_MIN_GAP_MS;
  return ticks > 0;
}
function ptDayKey(at) {
  const p = ptParts(at);
  return `${p.year}-${p.month}-${p.day}`;
}
function scheduleNextNews(from) {
  // Next event 45min–3.5h out; if that lands after close, tomorrow morning.
  let next = from + (45 + Math.random() * 165) * 60 * 1000;
  const p = ptParts(next);
  const session = marketSession(p.year, p.month, p.day);
  if (next >= session.closesAt - 30 * 60 * 1000) {
    const t = ptAddDays(p.year, p.month, p.day, 1);
    next = marketSession(t.year, t.month, t.day).opensAt +
      (30 + Math.random() * 120) * 60 * 1000;
  }
  db.market.news.nextEventAt = next;
}
function triggerMarketNews(at, forced) {
  ensureMarket();
  const visible = visibleMarketSpecies();
  const sp = (forced && speciesById[forced.speciesId] && !isExcludedSpecies(forced.speciesId))
    ? speciesById[forced.speciesId]
    : pickAmbientSpecies(at); // 🎄 seasonal boost in December
  const tpl = (forced && NEWS_TEMPLATES.find(t => t.id === forced.template))
    || NEWS_TEMPLATES[Math.floor(Math.random() * NEWS_TEMPLATES.length)];
  const pct = Math.round(tpl.dir * (4 + Math.random() * 6) * 10) / 10; // ±4–10%
  moveMarket(sp.id, pct, 'news', 1, marketPriceCents(sp.id), 'Market',
    { at, maxMovePct: 10, template: tpl.id });
  const item = { id: db.market.news.nextNewsId++, speciesId: sp.id,
    template: tpl.id, pct, at, expiresAt: at + 3 * HOUR };
  db.market.news.active.push(item);
  db.market.news.todayCount = (db.market.news.todayCount || 0) + 1;
  return item;
}
function applyMarketNews() {
  ensureMarket();
  const at = marketNow();
  const news = db.market.news;
  let changed = false;
  const before = news.active.length;
  news.active = news.active.filter(n => n && n.expiresAt > at);
  if (news.active.length !== before) changed = true; // expired headlines drop off
  const dayKey = ptDayKey(at);
  if (news.dayKey !== dayKey) {
    news.dayKey = dayKey;
    news.todayCount = 0;
    news.todayTarget = 2 + Math.floor(Math.random() * 3); // 2–4 events/day
    changed = true;
  }
  if (!news.nextEventAt) { scheduleNextNews(at); changed = true; }
  if (at >= news.nextEventAt) {
    if (isMarketOpen(at) && news.todayCount < news.todayTarget) {
      triggerMarketNews(at);
      changed = true;
    }
    scheduleNextNews(at); // missed/closed slots never burst retroactively
    changed = true;
  }
  return changed;
}
function marketNewsState() {
  ensureMarket();
  const at = marketNow();
  return db.market.news.active.filter(n => n.expiresAt > at).map(n => {
    const sp = speciesById[n.speciesId] || {};
    return { id: n.id, speciesId: n.speciesId, emoji: sp.emoji || '🌳',
      name: sp.name || n.speciesId, template: n.template, pct: n.pct,
      at: n.at, expiresAt: n.expiresAt };
  });
}
// One lazy tick for everything ambient: bots, news, mean-reversion.
function applyMarketActivity() {
  const bots = applyMarketBots();
  const news = applyMarketNews();
  const drift = applyMarketReversion();
  return bots || news || drift;
}
function marketState() {
  ensureMarket();
  const dayAgo = marketNow() - DAY;
  // 🔫 CS2 species are never exposed in the trading market (owner too —
  // identical view). Internal tracking in db.market continues untouched
  // so sell-back value still follows the live price.
  return ALL_SPECIES.filter(sp => !isExcludedSpecies(sp.id)).map(sp => {
    const m = db.market.species[sp.id];
    const vol = m.volume.filter(v => v.at > dayAgo);
    return {
      id: sp.id, name: sp.name, emoji: sp.emoji,
      coinsPerHour: speciesYield(sp), baseCoinsPerHour: sp.coinsPerHour,
      yieldChangePct: yieldChangePct(sp.id),
      inShop: isInShop(sp.id), seasonal: isSeasonalSpecies(sp.id),
      tradable: !isExcludedSpecies(sp.id), cs2: isCs2Species(sp.id), excluded: isExcludedSpecies(sp.id),
      basePriceCents: sp.priceCents,
      priceCents: marketPriceCents(sp.id),
      change24hPct: marketChange24hPct(sp.id),
      volume24hCount: vol.reduce((a, v) => a + (v.count || 1), 0),
      volume24hCents: vol.reduce((a, v) => a + (v.valueCents || 0), 0),
      history: m.history.map(h => ({ at: h.at, priceCents: h.priceCents,
        ...(h.kind ? { kind: h.kind } : {}),
        ...(h.username ? { username: h.username } : {}),
        ...(h.count ? { count: h.count } : {}),
        ...(h.template ? { template: h.template } : {}),
        ...(typeof h.valueCents === 'number' ? { valueCents: h.valueCents } : {}) })),
      // Recent player events for the chart detail view (newest first).
      events: m.volume.slice(-30).reverse().map(v => ({
        at: v.at, kind: v.kind, count: v.count || 1,
        valueCents: v.valueCents || 0,
        ...(v.username ? { username: v.username } : {}),
        ...(v.template ? { template: v.template } : {}),
        ...(typeof v.priceCents === 'number' ? { priceCents: v.priceCents } : {}),
      })),
    };
  });
}
// Roulette prize nominal value follows the live market for tree prizes.
function prizeValueCents(prize) {
  if (prize && prize.species && speciesById[prize.species])
    return marketPriceCents(prize.species);
  return (prize && prize.valueCents) || 0;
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
    { id: 'pine-tree', label: 'Pine Tree (13 coins/hr)', emoji: '🌲', weight: 8,  valueCents: 12000, kind: 'tree', species: 'pine-tree' },
    { id: 'coins-300', label: '300 free coins',          emoji: '🪙', weight: 32, valueCents: 3000,  kind: 'coins', coins: 300 },
    { id: 'booster-1h', label: '2x Booster for 1 hour',  emoji: '⚡', weight: 20, valueCents: 3000,  kind: 'booster', hours: 1 },
    { id: 'skip-1h',   label: 'Skip 1 hour (all trees)', emoji: '⏩', weight: 20, valueCents: 2500,  kind: 'skip', hours: 1 },
    { id: 'coins-150', label: '150 free coins',          emoji: '🪙', weight: 20, valueCents: 1500,  kind: 'coins', coins: 150 },
  ]},
  { id: 'silver', name: 'Silver Roulette', emoji: '🥈', spinCostCents: 25000, prizes: [
    { id: 'frost-pine',     label: 'Frost Pine (50 coins/hr)', emoji: '❄️', weight: 10, valueCents: 45000, kind: 'tree', species: 'frost-pine' },
    { id: 'christmas-tree', label: 'Christmas Tree (44 coins/hr)', emoji: '🎄', weight: 15, valueCents: 40000, kind: 'tree', species: 'christmas-tree' },
    { id: 'coins-1500',     label: '1,500 free coins', emoji: '🪙', weight: 30, valueCents: 15000, kind: 'coins', coins: 1500 },
    { id: 'booster-3h',     label: '2x Booster for 3 hours', emoji: '⚡', weight: 20, valueCents: 10000, kind: 'booster', hours: 3 },
    { id: 'skip-3h',        label: 'Skip 3 hours (all trees)', emoji: '⏩', weight: 25, valueCents: 7500, kind: 'skip', hours: 3 },
  ]},
  { id: 'gold', name: 'Gold Roulette', emoji: '🥇', spinCostCents: 100000, prizes: [
    { id: 'diamond-pine',          label: 'Diamond Pine (220 coins/hr)', emoji: '💎', weight: 10, valueCents: 200000, kind: 'tree', species: 'diamond-pine' },
    { id: 'golden-christmas-tree', label: 'Golden Christmas Tree (66 coins/hr)', emoji: '🌟', weight: 20, valueCents: 60000, kind: 'tree', species: 'golden-christmas-tree' },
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
    user.trees.push(newTree(sp.id));
    return `🎉 You won a ${sp.name}! It's planted in your orchard ${sp.emoji}`;
  }
  if (prize.kind === 'coins') {
    addCoins(user, prize.coins);
    return `🎉 You won ${prize.coins.toLocaleString()} free coins! 🪙`;
  }
  if (prize.kind === 'booster') {
    applyBooster(user, prize.hours);
    return `🎉 You won a 2x Booster for ${prize.hours} hour${prize.hours > 1 ? 's' : ''}! All your trees grow double fruit ⚡`;
  }
  // skip (only trees still producing; expired trees can't grow)
  const liveTrees = user.trees.filter(t => !treeLocked(t) && !treeExpired(t, now()) && !treeFrozen(t, now()));
  if (liveTrees.length > 0) {
    for (const tree of liveTrees) {
      tree.lastCollectAt -= prize.hours * HOUR;
      if (tree.plantedAt) tree.plantedAt -= prize.hours * HOUR;
    }
    return `🎉 You won Skip ${prize.hours} hour${prize.hours > 1 ? 's' : ''}! All your trees just grew ${prize.hours}h of fruit ⏩`;
  }
  const fallback = prize.hours * 250;
  addCoins(user, fallback);
  return `🎉 You won ${fallback.toLocaleString()} free coins! 🪙`;
}

// AZ Roulette — Felipon Special Edition: a one-time FREE AutoZone-themed
// spin for player Beerbandit69 AND the owner (identical card, prizes and
// odds for both; each gets their own single spin). Nobody else ever sees
// it. No cost, no commission, no vault impact — it's a gift/joke wheel.
const AZ_ROULETTE = {
  username: 'Beerbandit69',
  name: 'AZ Roulette',
  subtitle: 'Felipon Special Edition',
  freezeMs: 5 * 60 * 1000,
  prizes: [
    { id: 'mop',         label: 'Mop the floor — freeze a tree 5 min', emoji: '🧹', weight: 15, kind: 'freeze' },
    { id: 'oil-witt',    label: 'Oil WITT — +10 coins',                emoji: '🛢️', weight: 30, kind: 'coins', coins: 10 },
    { id: 'battery-witt', label: 'Battery WITT — +20 coins',           emoji: '🔋', weight: 25, kind: 'coins', coins: 20 },
    { id: 'wipers-witt', label: 'Wipers WITT — +30 coins',             emoji: '🌧️', weight: 20, kind: 'coins', coins: 30 },
    { id: 'martin',      label: 'Martin Special call-out — a tree stops working', emoji: '📢', weight: 10, kind: 'martin' },
  ],
};
function azEligible(user) {
  return !!user && (user.isOwner
    || (user.username && user.username.toLowerCase() === AZ_ROULETTE.username.toLowerCase()));
}
function azState(user) {
  if (!azEligible(user)) return null;
  const r = user.azRoulette || {};
  // Once the one spin is used the card disappears entirely — the client
  // keeps it on screen only for the spin/reveal moment itself.
  if (r.spunAt) return null;
  return {
    name: AZ_ROULETTE.name,
    subtitle: AZ_ROULETTE.subtitle,
    prizes: AZ_ROULETTE.prizes.map(p => ({ id: p.id, label: p.label, emoji: p.emoji })),
    used: false,
    spunAt: null,
    result: null,
  };
}
function pickAzPrize() {
  // Test hook only: AZ_TEST_PRIZE=<prizeId>. Never set in production.
  const forced = process.env.AZ_TEST_PRIZE;
  if (forced) {
    const p = AZ_ROULETTE.prizes.find(p => p.id === forced);
    if (p) return p;
  }
  let roll = crypto.randomInt(100);
  for (const p of AZ_ROULETTE.prizes) {
    if (roll < p.weight) return p;
    roll -= p.weight;
  }
  return AZ_ROULETTE.prizes[AZ_ROULETTE.prizes.length - 1];
}
function applyAzPrize(user, prize) {
  const at = now();
  if (prize.kind === 'coins') {
    addCoins(user, prize.coins);
    return `${prize.emoji} ${prize.label.split(' — ')[0]}! You got +${prize.coins} coins 🪙`;
  }
  const liveTrees = user.trees.filter(t => !treeLocked(t) && !treeExpired(t, at) && !treeFrozen(t, at));
  if (liveTrees.length === 0) {
    addCoins(user, 5);
    return prize.kind === 'freeze'
      ? '🧹 Uh oh — you\'ve been assigned to mop the floor! But you have no trees to freeze… the floor is already clean. +5 consolation coins 🪙'
      : '📢 Martin Special call-out! But you have no trees working right now… +5 consolation coins 🪙';
  }
  const tree = liveTrees[crypto.randomInt(liveTrees.length)];
  const sp = speciesById[tree.species];
  if (prize.kind === 'freeze') {
    // Fruit already ripe stays ripe; growth just pauses for 5 minutes.
    if (!Array.isArray(tree.freezes)) tree.freezes = [];
    tree.freezes.push({ from: at, until: at + AZ_ROULETTE.freezeMs });
    return `🧹 Uh oh — you've been assigned to mop the floor! Your ${sp.name} ${sp.emoji} is frozen for 5 minutes 🧊`;
  }
  // Martin Special call-out: the tree stops working (expires right now).
  tree.expiresAt = at;
  return `📢 Martin Special call-out! Your ${sp.name} ${sp.emoji} just stopped working 🌳💤 (you can still sell it back)`;
}

// Golden Roulette — Artemthakilla123 Special Edition: a one-time FREE
// gold-themed spin ONLY for player Artemthakilla123 (not the owner, not
// anyone else). Gold trees + cool usable items. No cost, no commission,
// no vault impact — it's a gift wheel. Card disappears after the spin.
const GOLDEN_ROULETTE = {
  username: 'Artemthakilla123',
  name: '👑 Golden Roulette',
  subtitle: 'Artemthakilla123 Special Edition',
  prizes: [
    { id: 'golden-mango',          label: 'Golden Mango tree (132 coins/hr)',        emoji: '🥭', weight: 10, kind: 'tree', species: 'golden-mango' },
    { id: 'golden-christmas-tree', label: 'Golden Christmas Tree (66 coins/hr)',     emoji: '🌟', weight: 20, kind: 'tree', species: 'golden-christmas-tree' },
    { id: 'diamond-pine',          label: 'Diamond Pine (220 coins/hr)',             emoji: '💎', weight: 5,  kind: 'tree', species: 'diamond-pine' },
    { id: 'booster-6h',            label: '2x Booster for 6 hours',                  emoji: '⚡', weight: 25, kind: 'booster', hours: 6 },
    { id: 'skip-6h',               label: 'Skip 6 hours (all trees)',                emoji: '⏩', weight: 20, kind: 'skip', hours: 6 },
    { id: 'coins-3000',            label: '3,000 free coins',                        emoji: '🪙', weight: 20, kind: 'coins', coins: 3000 },
  ],
};
function goldenEligible(user) {
  return !!user && !user.isOwner
    && usernameMatches(user.username, GOLDEN_ROULETTE.username);
}
function goldenState(user) {
  if (!goldenEligible(user)) return null;
  const r = user.goldenRoulette || {};
  // Once the one spin is used the card disappears entirely — the client
  // keeps it on screen only for the spin/reveal moment itself.
  if (r.spunAt) return null;
  return {
    name: GOLDEN_ROULETTE.name,
    subtitle: GOLDEN_ROULETTE.subtitle,
    prizes: GOLDEN_ROULETTE.prizes.map(p => ({ id: p.id, label: p.label, emoji: p.emoji })),
    used: false,
    spunAt: null,
    result: null,
  };
}
// CS2 Roulette — Artemthakilla123 Case Opening: a second one-time FREE
// spin ONLY for Artemthakilla123, unlocked only AFTER he uses his Golden
// Roulette. CS2 rarity-colored segments; the owner wants him to win the
// best prize, so the outcome is always the Galil Gun Tree (400 coins/hr,
// best in the game) — the other segments are case-opening decoration and
// are never awarded. No cost, no commission, no vault impact. Card
// disappears after the spin.
const CS2_ROULETTE = {
  username: 'Artemthakilla123',
  name: '🔫 CS2 Roulette',
  subtitle: 'Artemthakilla123 Case Opening',
  prizes: [
    { id: 'galil-gun-tree',  label: 'Galil Gun Tree (400 coins/hr)', emoji: '🔫', rarity: 'gold',   kind: 'tree', species: 'galil-gun-tree' },
    { id: 'ak47-tree',       label: 'AK-47 Tree (300 coins/hr)',     emoji: '💥', rarity: 'red' },
    { id: 'awp-tree',        label: 'AWP Tree (350 coins/hr)',       emoji: '🎯', rarity: 'pink' },
    { id: 'knife-tree',      label: 'Knife Tree (250 coins/hr)',     emoji: '🔪', rarity: 'purple' },
    { id: 'stattrak-coins',  label: 'StatTrak Coins — 5,000 coins',  emoji: '⭐', rarity: 'blue' },
    { id: 'smoke-skip',      label: 'Smoke Skip — skip 6 hours',     emoji: '💣', rarity: 'blue' },
  ],
};
function cs2Eligible(user) {
  return !!user && !user.isOwner
    && usernameMatches(user.username, CS2_ROULETTE.username);
}
function cs2Unlocked(user) {
  // Sequential unlock: appears only after the Golden Roulette spin is used.
  return !!(user.goldenRoulette && user.goldenRoulette.spunAt);
}
function cs2State(user) {
  if (!cs2Eligible(user) || !cs2Unlocked(user)) return null;
  const r = user.cs2Roulette || {};
  // Once the one spin is used the card disappears entirely — the client
  // keeps it on screen only for the spin/reveal moment itself.
  if (r.spunAt) return null;
  return {
    name: CS2_ROULETTE.name,
    subtitle: CS2_ROULETTE.subtitle,
    prizes: CS2_ROULETTE.prizes.map(p => ({
      id: p.id, label: p.label, emoji: p.emoji, rarity: p.rarity,
    })),
    used: false,
    spunAt: null,
    result: null,
  };
}
function pickCs2Prize() {
  // Owner's call: Artem always unboxes the best prize, the Galil Gun Tree.
  return CS2_ROULETTE.prizes.find(p => p.id === 'galil-gun-tree');
}

// CS2 Roulette #2 — Knife & Agents: a ONE-TIME paid case ($100/spin)
// for Artemthakilla123 AND the owner (identical card, prizes and odds for
// both, so the owner sees exactly what Artem sees; each gets their own
// single spin, card disappears after use). Nobody else ever sees it.
// Every prize is worth far more than the $100 cost — a profitable gift
// either way. Normal roulette economics for Artem (40% of spend funds
// the payout pool); owner spin pays no commission.
const CS2_PAID_ROULETTE = {
  username: 'Artemthakilla123',
  name: '🔫 CS2 Roulette — Knife & Agents',
  subtitle: 'Artemthakilla123 Case · 1,000 coins/spin',
  spinCostCents: 10000,
  prizes: [
    { id: 'knife-tree',     label: 'Knife Tree (550 coins/hr)',   emoji: '🔪', rarity: 'gold',   art: 'knife', weight: 3,  valueCents: 300000, kind: 'tree', species: 'knife-tree' },
    { id: 'agents-tree',    label: 'Agents Tree (480 coins/hr)',  emoji: '🕵️', rarity: 'red',    art: 'agent', weight: 5,  valueCents: 270000, kind: 'tree', species: 'agents-tree' },
    { id: 'galil-gun-tree', label: 'Galil Gun Tree (400 coins/hr)', emoji: '🔫', rarity: 'pink', weight: 7,  valueCents: 250000, kind: 'tree', species: 'galil-gun-tree' },
    { id: 'awp-tree',       label: 'AWP Tree (350 coins/hr)',     emoji: '🎯', rarity: 'purple', weight: 10, valueCents: 200000, kind: 'tree', species: 'awp-tree' },
    { id: 'ak47-tree',      label: 'AK-47 Tree (300 coins/hr)',   emoji: '💥', rarity: 'purple', weight: 12, valueCents: 180000, kind: 'tree', species: 'ak47-tree' },
    { id: 'stattrak-5000',  label: 'StatTrak — 5,000 coins',      emoji: '⭐', rarity: 'blue',   weight: 28, valueCents: 50000,  kind: 'coins', coins: 5000 },
    { id: 'booster-12h',    label: '2x Booster for 12 hours',     emoji: '⚡', rarity: 'blue',   weight: 20, valueCents: 40000,  kind: 'booster', hours: 12 },
    { id: 'skip-12h',       label: 'Skip 12 hours (all trees)',   emoji: '⏩', rarity: 'blue',   weight: 15, valueCents: 30000,  kind: 'skip', hours: 12 },
  ],
};
function cs2PaidEligible(user) {
  return !!user && (user.isOwner
    || usernameMatches(user.username, CS2_PAID_ROULETTE.username));
}
function cs2PaidState(user) {
  if (!cs2PaidEligible(user)) return null;
  const r = user.cs2PaidRoulette || {};
  // One-time: once the spin is used the card disappears entirely — the
  // client keeps it on screen only for the spin/reveal moment itself.
  if (r.spunAt) return null;
  return {
    name: CS2_PAID_ROULETTE.name,
    subtitle: CS2_PAID_ROULETTE.subtitle,
    spinCostCents: CS2_PAID_ROULETTE.spinCostCents,
    prizes: CS2_PAID_ROULETTE.prizes.map(p => ({
      id: p.id, label: p.label, emoji: p.emoji, rarity: p.rarity,
      art: p.art || null,
    })),
  };
}
function pickCs2PaidPrize() {
  // Test hook only: CS2_PAID_TEST_PRIZE=<prizeId>. Never set in production.
  const forced = process.env.CS2_PAID_TEST_PRIZE;
  if (forced) {
    const p = CS2_PAID_ROULETTE.prizes.find(p => p.id === forced);
    if (p) return p;
  }
  let roll = crypto.randomInt(100);
  for (const p of CS2_PAID_ROULETTE.prizes) {
    if (roll < p.weight) return p;
    roll -= p.weight;
  }
  return CS2_PAID_ROULETTE.prizes[CS2_PAID_ROULETTE.prizes.length - 1];
}
function pickGoldenPrize() {
  // Test hook only: GOLDEN_TEST_PRIZE=<prizeId>. Never set in production.
  const forced = process.env.GOLDEN_TEST_PRIZE;
  if (forced) {
    const p = GOLDEN_ROULETTE.prizes.find(p => p.id === forced);
    if (p) return p;
  }
  let roll = crypto.randomInt(100);
  for (const p of GOLDEN_ROULETTE.prizes) {
    if (roll < p.weight) return p;
    roll -= p.weight;
  }
  return GOLDEN_ROULETTE.prizes[GOLDEN_ROULETTE.prizes.length - 1];
}

// Statkevych Special (Thank You Roulette) — a one-time FREE gift spin ONLY for player
// Foul4urs, thanking him for feedback that helped improve the game.
// Not for the owner, not for anyone else. Cool prizes, no cost, no
// commission, no vault impact. Card disappears after the spin.
const THANK_YOU_ROULETTE = {
  username: 'Foul4urs',
  name: '🎁 Statkevych Special',
  subtitle: 'Only for you, Foul4urs 💚',
  message: 'Thank you for helping us improve the game! Your feedback made Buy a Tree better for everyone — this one free spin is just for you. 💚',
  prizes: [
    { id: 'gym-tree', label: 'Gym Tree (320 coins/hr)', emoji: '💪', weight: 10, kind: 'tree', species: 'gym-tree' },
    { id: 'dumbbell-oak',  label: 'Dumbbell Oak (240 coins/hr)',  emoji: '🏋️', weight: 15, kind: 'tree', species: 'dumbbell-oak' },
    { id: 'protein-pine',  label: 'Protein Pine (180 coins/hr)',  emoji: '🥤', weight: 20, kind: 'tree', species: 'protein-pine' },
    { id: 'coins-10000',   label: '10,000 free coins',            emoji: '🪙', weight: 20, kind: 'coins', coins: 10000 },
    { id: 'booster-24h',   label: '2x Booster for 24 hours',      emoji: '⚡', weight: 15, kind: 'booster', hours: 24 },
    { id: 'skip-24h',      label: 'Skip 24 hours (all trees)',    emoji: '⏩', weight: 20, kind: 'skip', hours: 24 },
  ],
};
function thankYouEligible(user) {
  return !!user && !user.isOwner
    && usernameMatches(user.username, THANK_YOU_ROULETTE.username);
}
function thankYouState(user) {
  if (!thankYouEligible(user)) return null;
  const r = user.thankYouRoulette || {};
  // Once the one spin is used the card disappears entirely — the client
  // keeps it on screen only for the spin/reveal moment itself.
  if (r.spunAt) return null;
  return {
    name: THANK_YOU_ROULETTE.name,
    subtitle: THANK_YOU_ROULETTE.subtitle,
    message: THANK_YOU_ROULETTE.message,
    prizes: THANK_YOU_ROULETTE.prizes.map(p => ({ id: p.id, label: p.label, emoji: p.emoji })),
    used: false,
    spunAt: null,
    result: null,
  };
}
function pickThankYouPrize() {
  // Test hook only: THANKS_TEST_PRIZE=<prizeId>. Never set in production.
  const forced = process.env.THANKS_TEST_PRIZE;
  if (forced) {
    const p = THANK_YOU_ROULETTE.prizes.find(p => p.id === forced);
    if (p) return p;
  }
  let roll = crypto.randomInt(100);
  for (const p of THANK_YOU_ROULETTE.prizes) {
    if (roll < p.weight) return p;
    roll -= p.weight;
  }
  return THANK_YOU_ROULETTE.prizes[THANK_YOU_ROULETTE.prizes.length - 1];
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

// ---------- retention: avatars, daily streak, quests, leaderboard ----------
// Preset avatars only (no photo uploads): emoji icon + ring color, both
// validated server-side against these allowlists.
const AVATAR_ICONS = ['🌳','🦊','🐺','🤖','👾','🦁','🔥','💎','🌲','🐼','🦉','🐸',
  '🚀','⭐','🍎','🥭','🦄','🐲','🎧','⚡','🌙','☀️','🍀','👑'];
const AVATAR_RINGS = [
  { id: 'lime',   label: 'Lime',   hex: '#a3e635' },
  { id: 'gold',   label: 'Gold',   hex: '#fbbf24' },
  { id: 'purple', label: 'Purple', hex: '#a78bfa' },
  { id: 'cyan',   label: 'Cyan',   hex: '#22d3ee' },
  { id: 'pink',   label: 'Pink',   hex: '#f472b6' },
  { id: 'orange', label: 'Orange', hex: '#fb923c' },
];
const DEFAULT_AVATAR = { icon: '🌳', ring: 'lime' };
function validAvatar(a) {
  return a && AVATAR_ICONS.includes(a.icon) && AVATAR_RINGS.some(r => r.id === a.ring);
}
function avatarOf(user) { return validAvatar(user.avatar) ? user.avatar : { ...DEFAULT_AVATAR }; }

// Daily streak: claim once per calendar day (America/Los_Angeles),
// escalating 7-day reward cycle that repeats.
const STREAK_REWARDS = [
  { day: 1, label: '100 coins',          emoji: '🪙', kind: 'coins',   coins: 100 },
  { day: 2, label: '200 coins',          emoji: '🪙', kind: 'coins',   coins: 200 },
  { day: 3, label: '15-min skip',        emoji: '⏩', kind: 'skip15' },
  { day: 4, label: '400 coins',          emoji: '🪙', kind: 'coins',   coins: 400 },
  { day: 5, label: '2x Booster 1h',      emoji: '⚡', kind: 'booster', hours: 1 },
  { day: 6, label: '800 coins',          emoji: '🪙', kind: 'coins',   coins: 800 },
  { day: 7, label: 'FREE Bronze spin',   emoji: '🎡', kind: 'free-spin' },
];
const laDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});
function laDateStr(ts) { return laDateFmt.format(new Date(ts)); } // YYYY-MM-DD in LA
function shiftDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function laNextMidnight(ts) {
  // Offset trick: read LA wall-clock parts, treat them as UTC, derive offset.
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts)).map(p => [p.type, p.value]));
  const wallAsUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day,
    +parts.hour, +parts.minute, +parts.second);
  const offsetMs = wallAsUtc - Math.floor(ts / 1000) * 1000;
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day + 1) - offsetMs;
}
function streakOf(user) {
  const s = user.streak || {};
  return {
    count: typeof s.count === 'number' ? s.count : 0,
    best: typeof s.best === 'number' ? s.best : 0,
    lastClaimDate: typeof s.lastClaimDate === 'string' ? s.lastClaimDate : null,
  };
}
function streakState(user) {
  const at = now();
  const today = laDateStr(at);
  const s = streakOf(user);
  const claimedToday = s.lastClaimDate === today;
  const alive = claimedToday || s.lastClaimDate === shiftDateStr(today, -1);
  const count = alive ? s.count : 0; // missed a day: streak already reset
  const nextDay = claimedToday ? ((count - 1) % 7) + 1 : (count % 7) + 1;
  return {
    count, best: Math.max(s.best, count), claimedToday,
    canClaim: !claimedToday,
    cycleDay: nextDay, // reward day claimed today / claimable now
    nextClaimAt: claimedToday ? laNextMidnight(at) : null,
    rewards: STREAK_REWARDS.map(r => ({ day: r.day, label: r.label, emoji: r.emoji })),
  };
}

// Quests: one-time goals with coin rewards. Progress from server counters
// (stats) or live state (trees owned, best streak).
const QUESTS = [
  { id: 'collect-500',    emoji: '🧺', label: 'Collect 500 coins',        target: 500,  rewardCoins: 100,  metric: 'coinsCollected' },
  { id: 'collect-5000',   emoji: '🧺', label: 'Collect 5,000 coins',      target: 5000, rewardCoins: 750,  metric: 'coinsCollected' },
  { id: 'own-3-trees',    emoji: '🌱', label: 'Own 3 trees',              target: 3,    rewardCoins: 150,  metric: 'treesOwned' },
  { id: 'own-10-trees',   emoji: '🌳', label: 'Own 10 trees',             target: 10,   rewardCoins: 1000, metric: 'treesOwned' },
  { id: 'golden-mango',   emoji: '🥭', label: 'Buy a Golden Mango',       target: 1,    rewardCoins: 500,  metric: 'goldenMango' },
  { id: 'spin-1',         emoji: '🎡', label: 'Spin a roulette',          target: 1,    rewardCoins: 100,  metric: 'spins' },
  { id: 'spin-10',        emoji: '🎡', label: 'Spin roulettes 10 times',  target: 10,   rewardCoins: 600,  metric: 'spins' },
  { id: 'sellback-1',     emoji: '↩️', label: 'Sell a tree back',         target: 1,    rewardCoins: 150,  metric: 'sellbacks' },
  { id: 'streak-7',       emoji: '🔥', label: 'Reach a 7-day streak',     target: 7,    rewardCoins: 1000, metric: 'bestStreak' },
];
function statsOf(user) {
  const s = user.stats || {};
  const num = k => (typeof s[k] === 'number' && s[k] >= 0 ? s[k] : 0);
  return {
    coinsCollected: num('coinsCollected'), spins: num('spins'),
    cashouts: num('cashouts'), sellbacks: num('sellbacks'), goldenMango: num('goldenMango'),
  };
}
function questProgress(user, metric) {
  if (metric === 'treesOwned') return user.trees.filter(t => !isCosmeticSpecies(t.species)).length;
  if (metric === 'bestStreak') return Math.max(streakOf(user).best, streakState(user).count);
  return statsOf(user)[metric] || 0;
}
function questsState(user) {
  const claimed = user.questsClaimed || {};
  return QUESTS.map(q => {
    const progress = Math.min(questProgress(user, q.metric), q.target);
    return {
      id: q.id, emoji: q.emoji, label: q.label, target: q.target,
      rewardCoins: q.rewardCoins, progress,
      complete: progress >= q.target, claimed: !!claimed[q.id],
    };
  });
}

// ---------- 📋 Daily tasks ----------
// 3 tasks per player per PT day, picked deterministically from the pool
// (seeded by username + PT date, so they are stable all day and differ
// per player/day). Progress is tracked server-side in
// user.dailyTasks {date, progress:{metric:n}, claimed:{taskId:ts}} and
// resets at PT midnight (lazy: first read/write on a new PT date).
const DAILY_TASK_POOL = [
  { id: 'collect-300',   emoji: '🧺', label: 'Collect 300 coins',          target: 300,  metric: 'coinsCollected',  rewardCoins: 150 },
  { id: 'collect-1000',  emoji: '🧺', label: 'Collect 1,000 coins',        target: 1000, metric: 'coinsCollected',  rewardLeaves: 5 },
  { id: 'collect-groves',emoji: '🌳', label: 'Collect from 3 groves',      target: 3,    metric: 'grovesCollected', rewardCoins: 180 },
  { id: 'buy-tree',      emoji: '🌱', label: 'Buy a tree',                 target: 1,    metric: 'treesBought',     rewardCoins: 200 },
  { id: 'spin-1',        emoji: '🎡', label: 'Spin a roulette',            target: 1,    metric: 'spins',           rewardCoins: 150 },
  { id: 'spin-3',        emoji: '🎡', label: 'Spin roulettes 3 times',     target: 3,    metric: 'spins',           rewardLeaves: 3 },
  { id: 'trade-1',       emoji: '🤝', label: 'Make a trade with a friend', target: 1,    metric: 'trades',          rewardCoins: 250 },
  { id: 'market-visit',  emoji: '📈', label: 'Visit the Tree Market',      target: 1,    metric: 'marketVisits',    rewardCoins: 100 },
  { id: 'friend-msg',    emoji: '💬', label: 'Send 2 messages to friends', target: 2,    metric: 'friendMessages',  rewardCoins: 150 },
  { id: 'streak-claim',  emoji: '🔥', label: 'Claim your daily streak',    target: 1,    metric: 'streakClaims',    rewardCoins: 200 },
  { id: 'sell-1',        emoji: '↩️', label: 'Sell a tree back',           target: 1,    metric: 'sellbacks',       rewardCoins: 180 },
  { id: 'limit-1',       emoji: '📋', label: 'Place a limit order',        target: 1,    metric: 'limitOrders',     rewardCoins: 200 },
];
function dailyTaskSeed(str) { // FNV-1a -> mulberry32 PRNG (deterministic)
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function dailyTasksFor(username, dateStr) {
  const rand = dailyTaskSeed(String(username || '').toLowerCase() + '|' + dateStr);
  const pool = [...DAILY_TASK_POOL];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 3);
}
function ensureDailyTasks(user, at) {
  const date = laDateStr(at === undefined ? now() : at);
  const d = user.dailyTasks;
  if (!d || typeof d !== 'object' || d.date !== date
      || !d.progress || typeof d.progress !== 'object'
      || !d.claimed || typeof d.claimed !== 'object') {
    user.dailyTasks = { date, progress: {}, claimed: {} };
    return true;
  }
  return false;
}
function recordDaily(user, metric, amount) {
  if (!user || !metric || !(amount > 0)) return;
  ensureDailyTasks(user);
  const cur = user.dailyTasks.progress[metric];
  user.dailyTasks.progress[metric] = (typeof cur === 'number' && cur > 0 ? cur : 0) + amount;
}
function dailyTaskProgress(user, task) {
  ensureDailyTasks(user);
  let n = user.dailyTasks.progress[task.metric] || 0;
  // Streak claimed earlier today (before tasks existed) still counts.
  if (task.metric === 'streakClaims'
      && streakOf(user).lastClaimDate === user.dailyTasks.date) n = Math.max(n, 1);
  return Math.min(n, task.target);
}
function dailyTasksState(user) {
  const at = now();
  ensureDailyTasks(user, at);
  const tasks = dailyTasksFor(user.username, user.dailyTasks.date).map(task => {
    const progress = dailyTaskProgress(user, task);
    const claimed = !!user.dailyTasks.claimed[task.id];
    const complete = progress >= task.target;
    return {
      id: task.id, emoji: task.emoji, label: task.label, target: task.target,
      progress, complete, claimed, claimable: complete && !claimed,
      rewardCoins: task.rewardCoins || 0, rewardLeaves: task.rewardLeaves || 0,
    };
  });
  return {
    date: user.dailyTasks.date, resetsAt: laNextMidnight(at), tasks,
    claimableCount: tasks.filter(t => t.claimable).length,
    doneCount: tasks.filter(t => t.claimed).length,
  };
}

// Leaderboard (🏆 Ranks): FRIENDS-ONLY for players (owner, 2026-12-21) —
// a player sees only themself + accepted friends, so the scoreboard never
// grows into a huge list of random people and non-friends' balances/trees
// are never sent to them. The owner sees every player (oversight) but is
// still not ranked themself (the house). No vault data exposed.
function leaderboardState(viewer, viewerKey) {
  const at = now();
  const vKey = viewerKey || viewer.username.toLowerCase();
  let visibleKeys = null; // null = everyone (owner oversight)
  if (!viewer.isOwner) {
    ensureFriends();
    visibleKeys = new Set([vKey]);
    for (const f of db.friendships) {
      if (!f) continue;
      if (f.aKey === vKey) visibleKeys.add(f.bKey);
      else if (f.bKey === vKey) visibleKeys.add(f.aKey);
    }
  }
  const players = Object.entries(db.users)
    .filter(([key, u]) => !u.isOwner && (!visibleKeys || visibleKeys.has(key)))
    .map(([, u]) => ({
      username: u.username,
      avatar: avatarOf(u),
      supporter: supporterOf(u),
      joinedAt: u.joinedAt,
      richestCents: u.balanceCents,
      treeCount: u.trees.filter(t => !isCosmeticSpecies(t.species)).length,
      orchardRate: Math.round(u.trees.filter(t => !treeExpired(t, at))
        .reduce((a, t) => a + treeYield(t), 0) * 10) / 10,
    }));
  const board = (key, fmt) => {
    const sorted = [...players].sort((a, b) => b[key] - a[key] || a.joinedAt - b.joinedAt);
    const myIdx = viewer.isOwner ? -1
      : sorted.findIndex(p => p.username.toLowerCase() === viewer.username.toLowerCase());
    return {
      top: sorted.slice(0, viewer.isOwner ? 20 : 50).map((p, i) => ({
        rank: i + 1, username: p.username, avatar: p.avatar, supporter: p.supporter,
        value: p[key], valueLabel: fmt(p[key]),
        isMe: !viewer.isOwner && p.username.toLowerCase() === viewer.username.toLowerCase(),
      })),
      myRank: viewer.isOwner ? null : (myIdx >= 0 ? myIdx + 1 : null),
      myValue: myIdx >= 0 ? sorted[myIdx][key] : null,
      myValueLabel: myIdx >= 0 ? fmt(sorted[myIdx][key]) : null,
    };
  };
  const moneyLabel = c => '🪙 ' + Math.round(c / 10).toLocaleString('en-US') + ' coins';
  return {
    // Visible count only — never leak how many non-friends exist.
    totalPlayers: players.length,
    visiblePlayers: players.length,
    friendCount: viewer.isOwner ? players.length
      : players.filter(p => p.username.toLowerCase() !== vKey).length,
    friendsOnly: !viewer.isOwner,
    viewerIsOwner: !!viewer.isOwner, // client shows 👑 instead of a rank
    richest: board('richestCents', moneyLabel),
    trees: board('treeCount', v => v + (v === 1 ? ' tree' : ' trees')),
    orchard: board('orchardRate', v => v.toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' coins/hr'),
  };
}

// ---------- persistence ----------
function freshDb() {
  return {
    users: {},        // key: username.toLowerCase()
    sessions: {},     // token -> username key
    commission: { ratePercent: 10, pendingCents: 0, collectedCents: 0, ledger: [] },
    // Owner Vault: commission splits into payout pool (funds player
    // cash-outs/sell-backs) and protected owner profit. Owner-only data.
    vault: { payoutPoolCents: 0, profitCents: 0, splitPct: 50, totalPaidOutCents: 0, totalCommissionCents: 0, seedFundingCents: 0 },
    settings: { treeLifespanDays: 7, tradeFeePct: 5, marketPaused: false, marketBotsEnabled: true },
    nextTreeId: 1,
    grants: {},       // one-time grant key -> timestamp applied (idempotency flags)
    messages: [],     // player questions/concerns for the owner {id, username, text, at, read}
    nextMessageId: 1,
    trades: [],       // player-to-player trade offers (escrowed)
    nextTradeId: 1,
    limitOrders: [],  // 📋 buy/sell limit orders (escrowed/locked)
    nextLimitOrderId: 1,
    friendships: [],  // 👥 [{aKey,bKey,since}]
    friendRequests: [], // 👥 [{id,fromKey,toKey,at}]
    nextFriendRequestId: 1,
    chats: {},        // 💬 threadKey -> {messages:[{id,fromKey,text,at,readBy:[]}]}
    nextChatId: 1,
    stripeSessions: {}, // 💎 credited Stripe checkout session id -> record (idempotency)
    market: { species: {}, lastReversionAt: Date.now(), nextBotAt: 0, news: { active: [], nextEventAt: 0, dayKey: '', todayCount: 0, todayTarget: 3, nextNewsId: 1 } }, // 📈 live tree prices
  };
}
// Player messages (menu → Questions or concerns): max length and a
// per-player daily cap, both enforced server-side. Only the owner can
// read them; they are included in state only for the owner account.
const MESSAGE_MAX_CHARS = 1000;
const MESSAGE_DAILY_LIMIT = 5;
function ensureMessages() {
  if (!Array.isArray(db.messages)) db.messages = [];
  if (typeof db.nextMessageId !== 'number') db.nextMessageId = 1;
}
let db = freshDb();
// Normalize/migrate existing live state in place — never resets anything.
// Returns true if anything changed (caller persists before serving).
function normalizeState() {
  let changed = false;
  if (!db.commission || typeof db.commission !== 'object') { db.commission = freshDb().commission; changed = true; }
  if (!Array.isArray(db.commission.ledger)) { db.commission.ledger = []; changed = true; }
  if (typeof db.commission.ratePercent !== 'number') { db.commission.ratePercent = 10; changed = true; }
  if (typeof db.commission.pendingCents !== 'number') { db.commission.pendingCents = 0; changed = true; }
  if (typeof db.commission.collectedCents !== 'number') { db.commission.collectedCents = 0; changed = true; }
  if (!db.vault || typeof db.vault !== 'object') { db.vault = freshDb().vault; changed = true; }
  for (const k of ['payoutPoolCents','profitCents','totalPaidOutCents','totalCommissionCents','seedFundingCents'])
    if (typeof db.vault[k] !== 'number' || db.vault[k] < 0) { db.vault[k] = 0; changed = true; }
  if (typeof db.vault.splitPct !== 'number' || db.vault.splitPct < 0 || db.vault.splitPct > 100) { db.vault.splitPct = 50; changed = true; }
  if (!db.settings || typeof db.settings !== 'object') { db.settings = freshDb().settings; changed = true; }
  if (typeof db.settings.tradeFeePct !== 'number' || db.settings.tradeFeePct < 0 || db.settings.tradeFeePct > 50) { db.settings.tradeFeePct = 5; changed = true; }
  if (typeof db.settings.marketPaused !== 'boolean') { db.settings.marketPaused = false; changed = true; }
  if (typeof db.settings.marketBotsEnabled !== 'boolean') { db.settings.marketBotsEnabled = true; changed = true; }
  if (typeof db.settings.treeLifespanDays !== 'number' || db.settings.treeLifespanDays <= 0) { db.settings.treeLifespanDays = 7; changed = true; }
  // Economy v2 one-time migration (2026-12-20): commission split 70→50 and
  // daily cap $50→$30, but ONLY if still at the old defaults (owner-customized
  // values are kept). Revenue-to-pool funding starts at 40% (set above).
  // Existing trees keep their pre-v2 yield via LEGACY_YIELDS stamping below.
  if (!db.economyV2At) { db.economyV2At = now(); changed = true; }
  // One-time migration: pending commission moves into the vault by split.
  if (db.commission.pendingCents > 0) {
    const pending = db.commission.pendingCents;
    db.commission.pendingCents = 0;
    if (db.vault.totalCommissionCents === 0)
      db.vault.totalCommissionCents = db.commission.collectedCents + pending;
    db.vault.payoutPoolCents += pending;
    db.commission.ledger.push({
      username: 'Owner', type: 'vault-move', tree: 'Legacy balance moved to payout fund',
      amountCents: pending, commissionCents: 0, at: now(),
    });
    changed = true;
    console.log(`vault: migrated $${(pending/100).toFixed(2)} pending commission`);
  }
  // Existing trees: lifespan starts at deploy time (+lifespan days), so
  // nobody loses production retroactively.
  if (!db.stripeSessions || typeof db.stripeSessions !== 'object' || Array.isArray(db.stripeSessions)) {
    db.stripeSessions = {}; changed = true;
  }
  for (const user of Object.values(db.users)) {
    if (ensureCosmetics(user)) changed = true;
    if (!Array.isArray(user.trees)) { user.trees = []; changed = true; }
    if (!Array.isArray(user.cashoutLog)) { user.cashoutLog = []; changed = true; }
    // Retention fields: normalize without resetting anything. Quest
    // counters backfill from the ledger / current trees where easy.
    if (!validAvatar(user.avatar)) { user.avatar = { ...DEFAULT_AVATAR }; changed = true; }
    if (!user.streak || typeof user.streak !== 'object') {
      user.streak = { count: 0, best: 0, lastClaimDate: null }; changed = true;
    }
    if (!user.questsClaimed || typeof user.questsClaimed !== 'object') {
      user.questsClaimed = {}; changed = true;
    }
    if (ensureDailyTasks(user)) changed = true;
    if (!user.stats || typeof user.stats !== 'object') {
      const mine = db.commission.ledger.filter(e =>
        e.username && e.username.toLowerCase() === (user.username || '').toLowerCase());
      user.stats = {
        coinsCollected: 0,
        spins: mine.filter(e => e.type === 'roulette').length,
        cashouts: mine.filter(e => e.type === 'cashout').length,
        goldenMango: (user.trees.some(t => t.species === 'golden-mango')
          || mine.some(e => e.type === 'purchase' && e.tree === 'Golden Mango')) ? 1 : 0,
      };
      changed = true;
    }
    // AZ Roulette one-time flag (Beerbandit69 + owner): normalize shape.
    if (user.azRoulette !== undefined
        && (!user.azRoulette || typeof user.azRoulette !== 'object'
          || (user.azRoulette.spunAt !== undefined && typeof user.azRoulette.spunAt !== 'number'))) {
      delete user.azRoulette; changed = true;
    }
    // Golden Roulette one-time flag (Artemthakilla123 only): normalize shape.
    if (user.goldenRoulette !== undefined
        && (!user.goldenRoulette || typeof user.goldenRoulette !== 'object'
          || (user.goldenRoulette.spunAt !== undefined && typeof user.goldenRoulette.spunAt !== 'number'))) {
      delete user.goldenRoulette; changed = true;
    }
    // CS2 Roulette one-time flag (Artemthakilla123 only): normalize shape.
    if (user.cs2Roulette !== undefined
        && (!user.cs2Roulette || typeof user.cs2Roulette !== 'object'
          || (user.cs2Roulette.spunAt !== undefined && typeof user.cs2Roulette.spunAt !== 'number'))) {
      delete user.cs2Roulette; changed = true;
    }
    // CS2 Knife & Agents one-time flag (Artemthakilla123 + owner): normalize.
    if (user.cs2PaidRoulette !== undefined
        && (!user.cs2PaidRoulette || typeof user.cs2PaidRoulette !== 'object'
          || (user.cs2PaidRoulette.spunAt !== undefined && typeof user.cs2PaidRoulette.spunAt !== 'number'))) {
      delete user.cs2PaidRoulette; changed = true;
    }
    // Thank You Roulette one-time flag (Foul4urs only): normalize shape.
    if (user.thankYouRoulette !== undefined
        && (!user.thankYouRoulette || typeof user.thankYouRoulette !== 'object'
          || (user.thankYouRoulette.spunAt !== undefined && typeof user.thankYouRoulette.spunAt !== 'number'))) {
      delete user.thankYouRoulette; changed = true;
    }
    for (const tree of user.trees) {
      // Grandfather pre-v2 trees at their original yield, forever.
      if (typeof tree.yieldCoinsPerHour !== 'number' || tree.yieldCoinsPerHour < 0) {
        tree.yieldCoinsPerHour = LEGACY_YIELDS[tree.species]
          ?? (speciesById[tree.species] ? speciesById[tree.species].coinsPerHour : 0);
        changed = true;
      }
      if (typeof tree.expiresAt !== 'number') {
        tree.expiresAt = now() + lifespanMs();
        changed = true;
      }
      if (tree.freezes !== undefined && !Array.isArray(tree.freezes)) {
        delete tree.freezes; changed = true;
      }
      if (Array.isArray(tree.freezes)) {
        // Drop malformed windows and ones fully before the last collect
        // (they can no longer affect growth math).
        const kept = tree.freezes.filter(f => f
          && typeof f.from === 'number' && typeof f.until === 'number'
          && f.until > f.from && f.until > tree.lastCollectAt);
        if (kept.length !== tree.freezes.length) { tree.freezes = kept; changed = true; }
        if (tree.freezes.length === 0) { delete tree.freezes; changed = true; }
      }
    }
  }
  ensureMessages();
  if (!Array.isArray(db.friendships)) { db.friendships = []; changed = true; }
  if (!Array.isArray(db.friendRequests)) { db.friendRequests = []; changed = true; }
  if (typeof db.nextFriendRequestId !== 'number' || db.nextFriendRequestId < 1) { db.nextFriendRequestId = 1; changed = true; }
  if (!db.chats || typeof db.chats !== 'object' || Array.isArray(db.chats)) { db.chats = {}; changed = true; }
  if (typeof db.nextChatId !== 'number' || db.nextChatId < 1) { db.nextChatId = 1; changed = true; }
  for (const user of Object.values(db.users))
    if (typeof user.lastSeenAt !== 'number') { user.lastSeenAt = user.joinedAt || now(); changed = true; }
  if (ensureMarket()) changed = true;
  if (!Array.isArray(db.trades)) { db.trades = []; changed = true; }
  if (typeof db.nextTradeId !== 'number' || db.nextTradeId < 1) {
    db.nextTradeId = db.trades.reduce((a, t) => Math.max(a, (t && t.id) || 0), 0) + 1;
    changed = true;
  }
  // 🔫 CS2 exclusion migration: pending trades containing CS2 trees are
  // cancelled with a full escrow refund/unlock (they can no longer trade).
  for (const trade of db.trades) {
    if (trade && trade.status === 'pending'
        && [...(trade.offerTrees || []), ...(trade.requestTrees || [])]
          .some(t => t && isExcludedSpecies(t.species))) {
      trade.cancelReason = 'cs2-excluded';
      resolveTrade(trade, 'cancelled');
      changed = true;
    }
  }
  if (!Array.isArray(db.limitOrders)) { db.limitOrders = []; changed = true; }
  if (typeof db.nextLimitOrderId !== 'number' || db.nextLimitOrderId < 1) {
    db.nextLimitOrderId = db.limitOrders.reduce((a, o) => Math.max(a, (o && o.id) || 0), 0) + 1;
    changed = true;
  }
  // Open sell-limit orders whose tree vanished (or CS2 slipped in) cancel
  // cleanly; orphan limit locks on trees are cleared.
  for (const order of db.limitOrders) {
    if (!order || order.status !== 'open') continue;
    const owner = db.users[order.userKey];
    if (!owner || isExcludedSpecies(order.species)
        || (order.side === 'sell'
          && !owner.trees.some(t => t.id === order.treeId && t.lockedLimitOrderId === order.id))) {
      cancelLimitOrder(order, 'cancelled');
      changed = true;
    }
  }
  // 📋 Daily-forfeit migration (2026-12-21): orders placed under the old
  // 7-day rule get until the next 9 PM PT close, then the new rule applies.
  if (!db.limitDailyForfeitAt) {
    db.limitDailyForfeitAt = now();
    for (const order of db.limitOrders)
      if (order && order.status === 'open')
        order.expiresAt = nextMarketCloseAt();
    changed = true;
  }
  for (const user of Object.values(db.users))
    for (const tree of user.trees)
      if (tree.lockedLimitOrderId
          && !db.limitOrders.some(o => o && o.id === tree.lockedLimitOrderId && o.status === 'open')) {
        delete tree.lockedLimitOrderId;
        changed = true;
      }
  // 🪙 Coins-only migration (2026-12-20, idempotent): $1 = 10 coins.
  // Internal *Cents fields are kept as deci-coins (10 per coin) so every
  // stored amount converts losslessly: balanceCents/10 = coins, a $20 tree
  // (2000) = 200 coins, the $20,000 pool seed = 200,000 coins. Each
  // player's separate coin pile merges into the one balance; pending
  // trade coin sides merge into their coin amount. Nobody loses value.
  if (!db.coinsOnlyAt) {
    for (const user of Object.values(db.users)) {
      user.balanceCents = Math.round(user.balanceCents || 0) + Math.round(user.coins || 0) * 10;
      user.coins = 0;
      if (user.questsClaimed && user.questsClaimed['cashout-1'] && !user.questsClaimed['sellback-1'])
        user.questsClaimed['sellback-1'] = user.questsClaimed['cashout-1'];
    }
    for (const trade of db.trades) {
      for (const side of [trade.offer, trade.request]) {
        if (side) { side.cents = Math.round(side.cents || 0) + Math.round(side.coins || 0) * 10; side.coins = 0; }
      }
    }
    db.coinsOnlyAt = now();
    changed = true;
    console.log('coins-only: balances merged at $1 = 10 coins');
  }
  return changed;
}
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
  // Owner-approved grant: $10,000 to player "Artemthakilla123." (2026-12-20).
  // v2 key: the v1 attempt (key artemthakilla123-10000-2026-12-20) never
  // credited the account — live balance stayed $2.50 after the username-dot
  // fix deployed, yet its flag/ledger traces made grantAlreadyPaid() treat
  // it as paid. This fresh key pays exactly once regardless of any v1
  // flag or legacy ledger entry; idempotency is via this key + grantKey.
  { key: 'artemthakilla123-10000-v2-2026-12-20', username: 'Artemthakilla123', amountCents: 1000000, ignoreLegacyLedger: true },
];
// Has this grant already paid out? The ledger is the proof of payment
// (new entries carry grantKey; legacy entries match by normalized username
// + amount). A db.grants flag WITHOUT a ledger entry means the grant was
// only marked pending — e.g. the Artemthakilla123 grant, whose target
// missed the account's actual dotted username "Artemthakilla123." — so it
// must still pay out, exactly once.
function grantAlreadyPaid(grant) {
  const ledger = (db.commission && db.commission.ledger) || [];
  return ledger.some(e => e && e.type === 'grant' && (
    e.grantKey === grant.key
    // Legacy entries (no grantKey) only count for grants that don't opt
    // out — a superseding v2 grant must not be blocked by a v1 trace.
    || (!grant.ignoreLegacyLedger && !e.grantKey
      && e.amountCents === grant.amountCents
      && usernameMatches(e.username, grant.username))));
}
// Apply one grant to a specific user if it hasn't been applied yet.
// Username matching is normalized (case-insensitive, trailing periods
// ignored). Returns true when state changed. Caller persists via save().
function applyGrantToUser(grant, user) {
  if (!db.grants || typeof db.grants !== 'object') db.grants = {};
  if (!user || !usernameMatches(user.username, grant.username)) return false;
  if (grantAlreadyPaid(grant)) {
    // Already paid — never grant twice; just make sure the flag is set.
    if (!db.grants[grant.key]) { db.grants[grant.key] = Date.now(); return true; }
    return false;
  }
  user.balanceCents += grant.amountCents;
  db.grants[grant.key] = Date.now();
  // Owner visibility only; a gift, never touches the vault/commission.
  db.commission.ledger.push({
    username: user.username, type: 'grant', grantKey: grant.key,
    tree: `Owner grant +${coinLabel(grant.amountCents)}`,
    amountCents: grant.amountCents, commissionCents: 0, at: Date.now(),
  });
  console.log(`grant: ${user.username} +${coinLabel(grant.amountCents)}`);
  return true;
}
// Pending grants for an account that registers after the grant was set up.
function applyPendingGrantsFor(user) {
  let changed = false;
  for (const grant of ONE_TIME_GRANTS) changed = applyGrantToUser(grant, user) || changed;
  return changed;
}
async function applyOneTimeGrants() {
  if (!db.grants || typeof db.grants !== 'object') db.grants = {};
  let changed = false;
  for (const grant of ONE_TIME_GRANTS) {
    if (grantAlreadyPaid(grant)) continue; // already paid — never grant twice
    const user = Object.values(db.users)
      .find(u => usernameMatches(u.username, grant.username));
    if (!user) {
      console.log(`grant pending: ${grant.username} not found`);
      continue;
    }
    if (applyGrantToUser(grant, user)) changed = true;
  }
  if (changed) await save(); // persist balance + flag before serving traffic
}

// Owner-approved seed funding (2026-12-20): seed the payout pool with
// $20,000 once, so early players can cash out smoothly until purchase/spin
// revenue keeps the pool filled on its own. Deducted from the owner's
// account balance only up to what's available (never drives it negative);
// any remainder is seeded fake-money float. Flagged in db.grants and never
// re-run — future owner earnings stay in the owner's balance. If no owner
// account exists yet, leave the flag unset so it applies at a future startup.
const OWNER_SEED_KEY = 'owner-balance-seed-2026-12-20';
const OWNER_SEED_CENTS = 2000000; // $20,000
async function applyOwnerSeedFunding() {
  if (!db.grants || typeof db.grants !== 'object') db.grants = {};
  if (db.grants[OWNER_SEED_KEY]) return; // already seeded — never seed twice
  const owner = Object.values(db.users).find(u => u.isOwner);
  if (!owner) {
    console.log('owner seed funding pending: no owner account yet');
    return;
  }
  const availableCents = Math.max(0, Math.floor(owner.balanceCents || 0));
  const deductedCents = Math.min(availableCents, OWNER_SEED_CENTS);
  owner.balanceCents = availableCents - deductedCents;
  db.vault.payoutPoolCents += OWNER_SEED_CENTS;
  db.vault.seedFundingCents = (db.vault.seedFundingCents || 0) + OWNER_SEED_CENTS;
  db.commission.ledger.push({
    username: owner.username, type: 'seed-funding',
    tree: 'Seed coins → Payout fund (🪙 200,000 float)',
    amountCents: OWNER_SEED_CENTS, commissionCents: 0, at: Date.now(),
  });
  db.grants[OWNER_SEED_KEY] = Date.now();
  await save(); // persist transfer + flag before serving traffic
  console.log(`owner seed funding: $20,000 → payout pool ($${(deductedCents / 100).toFixed(2)} from owner balance)`);
}

// ---------- helpers ----------
const now = () => Date.now();
// 🪙 Coins-only: *Cents fields store deci-coins (10 per coin).
function addCoins(user, coins) { user.balanceCents += Math.round(coins * 10); }
function coinLabel(cents) {
  const coins = cents / 10;
  return '🪙 ' + coins.toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' coins';
}
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function passwordMatches(password, user) {
  const candidate = Buffer.from(hashPassword(password, user.salt), 'hex');
  const stored = Buffer.from(user.passHash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}
// Sessions are signed, stateless tokens (v2.<userKey>.<exp>.<hmac>) so a
// login survives server restarts, redeploys and whole-state overwrites —
// it no longer depends on db.sessions being saved/loaded intact. Legacy
// random tokens in db.sessions are still accepted. Logout revokes by
// storing the token hash in db.revokedSessions until it would expire.
const SESSION_TTL_MS = 30 * DAY;
const SESSION_SECRET = process.env.SESSION_SECRET || OWNER_CODE || REDIS_TOKEN
  || 'buy-a-tree-local-dev-secret';
function sessionSignature(payload) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
}
function newSession(userKey) {
  const exp = now() + SESSION_TTL_MS;
  const payload = 'v2.' + Buffer.from(userKey, 'utf8').toString('base64url') + '.' + exp;
  return payload + '.' + sessionSignature(payload);
}
function sessionUser(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!match) return null;
  let token;
  try { token = decodeURIComponent(match[1].trim()); } catch { return null; }
  if (/^[a-f0-9]{64}$/.test(token)) { // legacy server-side session
    const key = db.sessions && db.sessions[token];
    return key && db.users[key] ? { key, user: db.users[key], token } : null;
  }
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v2') return null;
  const payload = parts.slice(0, 3).join('.');
  const sig = Buffer.from(parts[3]);
  const want = Buffer.from(sessionSignature(payload));
  if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) return null;
  const exp = Number(parts[2]);
  if (!Number.isFinite(exp) || exp <= now()) return null;
  const revoked = db.revokedSessions || {};
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  if (revoked[hash] && revoked[hash] > now()) return null;
  let key;
  try { key = Buffer.from(parts[1], 'base64url').toString('utf8'); } catch { return null; }
  return key && db.users[key] ? { key, user: db.users[key], token } : null;
}
function revokeSession(token) {
  if (!token) return;
  if (db.sessions) delete db.sessions[token]; // legacy
  if (!db.revokedSessions || typeof db.revokedSessions !== 'object') db.revokedSessions = {};
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  db.revokedSessions[hash] = now() + SESSION_TTL_MS;
  for (const [h, exp] of Object.entries(db.revokedSessions))
    if (!(exp > now())) delete db.revokedSessions[h];
}
function lifespanMs() { return (db.settings ? db.settings.treeLifespanDays : 7) * DAY; }
function newTree(speciesId) {
  const at = now();
  const sp = speciesById[speciesId];
  return {
    id: db.nextTreeId++, species: speciesId, plantedAt: at, lastCollectAt: at,
    // Cosmetic trees are permanent decorations (no expiry, no yield).
    // Premium Golden Leaves trees live a fixed 7 days, whatever the
    // owner's general tree-lifespan setting is.
    expiresAt: isCosmeticSpecies(speciesId) ? at + 100 * 365 * DAY
      : isPremiumSpecies(speciesId) ? at + speciesById[speciesId].lifespanDays * DAY
      : at + lifespanMs(),
    cosmetic: isCosmeticSpecies(speciesId) || undefined,
    premium: isPremiumSpecies(speciesId) || undefined,
    bound: (isCosmeticSpecies(speciesId) || isPremiumSpecies(speciesId)) || undefined,
    yieldCoinsPerHour: sp ? sp.coinsPerHour : 0, // locked in at planting
  };
}
// A tree's locked-in BASE yield (grandfathered trees keep theirs);
// catalog is fallback. Fruit pay scales this by the live market price.
function treeBaseYield(tree) {
  if (typeof tree.yieldCoinsPerHour === 'number') return tree.yieldCoinsPerHour;
  const sp = speciesById[tree.species];
  return sp ? sp.coinsPerHour : 0;
}
// 📈 Fruit follows the market: live price / base price. The market clamp
// (50%-150% of base) bounds this to 0.5x-1.5x. Special excluded species
// (CS2/gym/prize) use their internal tracked price the same way; if no
// tracked price exists the ratio is 1 (fixed base yield).
function marketYieldRatio(speciesId) {
  const sp = speciesById[speciesId];
  if (!sp || !(sp.priceCents > 0)) return 1;
  const entry = db.market && db.market.species && db.market.species[speciesId];
  if (!entry || typeof entry.priceCents !== 'number' || !(entry.priceCents > 0)) return 1;
  return Math.min(1.5, Math.max(0.5, marketPriceCents(speciesId) / sp.priceCents));
}
function yieldChangePct(speciesId) {
  return Math.round((marketYieldRatio(speciesId) - 1) * 1000) / 10;
}
const roundYield = v => Math.round(v * 10) / 10; // deci-coin/hr precision
// Effective (live) yield for a species' catalog base yield.
function speciesYield(sp) {
  return sp ? roundYield(sp.coinsPerHour * marketYieldRatio(sp.id)) : 0;
}
// Effective (live) yield for one tree: locked base yield x price ratio.
// Grandfathered trees scale from their locked yield the same way.
function treeYield(tree) {
  return roundYield(treeBaseYield(tree) * marketYieldRatio(tree.species));
}
// A tree is locked while escrowed in a pending trade OR an open sell
// limit order: no sell/collect/re-offer/skip until it resolves.
function treeLocked(tree) { return !!(tree.lockedTradeId || tree.lockedLimitOrderId); }
function treeExpired(tree, at) {
  return typeof tree.expiresAt === 'number' && at >= tree.expiresAt;
}
// AZ mop freeze: tree.freezes = [{from, until}] windows where growth is
// paused. Fruit already ripe stays ripe; frozen time simply doesn't count
// toward growth (and boosters don't double it, skips don't unfreeze it).
function treeFrozen(tree, at) {
  return Array.isArray(tree.freezes)
    && tree.freezes.some(f => at >= f.from && at < f.until);
}
function frozenUntil(tree, at) {
  if (!Array.isArray(tree.freezes)) return null;
  const active = tree.freezes.filter(f => at >= f.from && at < f.until);
  return active.length ? Math.max(...active.map(f => f.until)) : null;
}
function frozenOverlapMs(tree, from, to) {
  if (!Array.isArray(tree.freezes) || to <= from) return 0;
  return tree.freezes.reduce((a, f) =>
    a + Math.max(0, Math.min(to, f.until) - Math.max(from, f.from)), 0);
}
// Wall-clock time at which `growthMs` of effective (non-frozen) growth has
// elapsed since `start`: frozen windows inside the span push it out.
function growthWallTime(tree, start, growthMs) {
  let t = start + growthMs;
  for (let i = 0; i < 10; i++) {
    const pushed = start + growthMs + frozenOverlapMs(tree, start, t);
    if (pushed === t) break;
    t = pushed;
  }
  return t;
}
function ripeHours(tree, at) {
  // Growth stops at expiry; fruit grown before expiry stays collectable.
  // Frozen time doesn't grow anything.
  const end = typeof tree.expiresAt === 'number' ? Math.min(at, tree.expiresAt) : at;
  const effectiveMs = (end - tree.lastCollectAt) - frozenOverlapMs(tree, tree.lastCollectAt, end);
  return Math.max(0, Math.floor(effectiveMs / HOUR));
}
// Ripe coins at the LIVE effective yield (base yield x price ratio),
// including the 2x booster: growth time that fell inside the
// booster window earns double. Bonus is proportional to the overlap
// between the ripe period and the booster window (frozen time excluded).
function ripeCoinsFor(user, tree, at) {
  const yieldPerHour = treeYield(tree);
  const hours = ripeHours(tree, at);
  let coins = hours * yieldPerHour;
  const b = user.booster;
  if (b && hours > 0) {
    const ripeEnd = Math.min(growthWallTime(tree, tree.lastCollectAt, hours * HOUR),
      typeof tree.expiresAt === 'number' ? tree.expiresAt : Infinity);
    const from = Math.max(tree.lastCollectAt, b.startAt);
    const to = Math.min(ripeEnd, b.until);
    const overlapMs = Math.max(0, to - from) - frozenOverlapMs(tree, from, to);
    coins += yieldPerHour * Math.max(0, overlapMs) / HOUR;
  }
  return Math.round(coins * 10) / 10; // deci-coin precision, like balances
}
function treeView(tree, at, user) {
  const sp = speciesById[tree.species];
  const hours = ripeHours(tree, at);
  const expired = treeExpired(tree, at);
  const frozen = !expired && treeFrozen(tree, at);
  const fUntil = frozen ? frozenUntil(tree, at) : null;
  const cosmetic = isCosmeticSpecies(tree.species);
  const premium = isPremiumSpecies(tree.species);
  return {
    id: tree.id, species: tree.species, name: sp.name, emoji: sp.emoji,
    cosmetic, premium, bound: cosmetic || premium,
    lifespanDays: premium ? sp.lifespanDays : null,
    coinsPerHour: treeYield(tree), baseCoinsPerHour: treeBaseYield(tree),
    yieldChangePct: yieldChangePct(tree.species),
    sellCents: (cosmetic || premium) ? 0 : Math.floor(marketPriceCents(tree.species) / 2),
    priceCents: marketPriceCents(tree.species), basePriceCents: sp.priceCents,
    change24hPct: marketChange24hPct(tree.species), locked: treeLocked(tree),
    lockedLimitOrder: !!tree.lockedLimitOrderId, tradable: !isExcludedSpecies(tree.species),
    ripeCoins: cosmetic ? 0 : ripeCoinsFor(user, tree, at),
    nextFruitAt: (expired || cosmetic) ? null : growthWallTime(tree, tree.lastCollectAt, (hours + 1) * HOUR),
    expiresAt: tree.expiresAt || null,
    expired,
    frozen,
    frozenUntil: fUntil,
    frozenMsLeft: fUntil ? Math.max(0, fUntil - at) : 0,
    msLeft: (expired || cosmetic) ? 0 : Math.max(0, (tree.expiresAt || at) - at),
  };
}
// 🪙 No owner commission: the game runs player-to-player. Money players
// spend (tree buys, roulette spins) and fees (trade fee, sell-back spread)
// recycle into the payout fund, which pays sell-backs. The legacy profit
// bucket is frozen — no new income ever lands there.
function recordCommission(user, type, label, amountCents) {
  // Ledger event only (owner visibility); no cut is taken.
  if (amountCents > 0) db.commission.ledger.push({
    username: user.username, type, tree: label,
    amountCents, commissionCents: 0, at: now(),
  });
  return 0;
}
function fundPoolFromRevenue(user, label, spendCents) {
  if (spendCents <= 0) return 0;
  db.vault.payoutPoolCents += spendCents;
  db.commission.ledger.push({
    username: user.username, type: 'pool-funding',
    tree: `Payout fund: ${label}`,
    amountCents: spendCents, commissionCents: 0, at: now(),
  });
  return spendCents;
}
const PAYOUT_PAUSED_MSG = '💸 Sell-backs are paused for a bit while the payout fund refills. Try again later.';
// Pay a player out of the payout pool. Caller checks pool >= net first.
function payFromPool(user, label, netCents) {
  db.vault.payoutPoolCents -= netCents;
  db.vault.totalPaidOutCents += netCents;
  db.commission.ledger.push({
    username: user.username, type: 'payout', tree: label,
    amountCents: netCents, commissionCents: -netCents, at: now(),
  });
}
function cashoutUsedCents(user, at) {
  const dayAgo = at - DAY;
  return (user.cashoutLog || []).filter(e => e.at > dayAgo)
    .reduce((a, e) => a + e.netCents, 0);
}
// ---------- player-to-player trading (🤝 Trades) ----------
// Offers escrow the sender's $/coins/trees immediately (trees locked:
// no sell/collect/re-offer/skip, fruit keeps growing and transfers ripe).
// The requested side is validated at accept time; if it no longer holds,
// the trade fails and escrow is fully refunded. Offers expire after 48h.
// Fee: 5% of trade value, where each side's value = $ + coins/10 + tree
// nominal values, and trade value = average of the two sides (for a gift,
// the full gift side). The RECEIVER pays the fee on accept, deducted from
// incoming $ first, then incoming coins, then their balance, then their
// coins; if they can't cover it the accept is blocked (offer stays
// pending). Fee goes to the owner's protected profit bucket (never the
// pool). Owner's own trades pay no fee.
function tradeFeePct() { return (db.settings && typeof db.settings.tradeFeePct === 'number') ? db.settings.tradeFeePct : 5; }
const TRADE_EXPIRY_MS = Number(process.env.TRADE_EXPIRY_MS) > 0
  ? Number(process.env.TRADE_EXPIRY_MS) : 48 * HOUR; // test hook, never set in prod
const TRADE_MIN_ACCOUNT_AGE_MS = 24 * HOUR;
const TRADE_MAX_PENDING_OUT = 10;
const TRADE_MAX_COMPLETED_PER_DAY = 25;
const TRADE_MESSAGE_MAX = 200;
function ensureTrades() {
  if (!Array.isArray(db.trades)) db.trades = [];
  if (typeof db.nextTradeId !== 'number' || db.nextTradeId < 1) db.nextTradeId = 1;
}
function tradeAgeOk(user) {
  return user.isOwner || (now() - (user.joinedAt || 0)) >= TRADE_MIN_ACCOUNT_AGE_MS;
}
function sideValueCents(side, treeSnapshots) {
  // Tree value = LIVE market price (snapshots carry the species id).
  return side.cents + (side.coins || 0) * 10
    + (treeSnapshots || []).reduce((a, t) =>
        a + (t.species && speciesById[t.species] ? marketPriceCents(t.species) : (t.priceCents || 0)), 0);
}
function tradeValueCents(trade) {
  const offerV = sideValueCents(trade.offer, trade.offerTrees);
  const requestV = sideValueCents(trade.request, trade.requestTrees);
  if (offerV === 0 || requestV === 0) return Math.max(offerV, requestV); // gift
  return Math.round((offerV + requestV) / 2);
}
function tradeFeeCents(trade, fromUser, toUser) {
  if (fromUser.isOwner || toUser.isOwner) return 0;
  return Math.round(tradeValueCents(trade) * tradeFeePct() / 100);
}
function treeSnapshot(tree, ownerUser, at) {
  const sp = speciesById[tree.species];
  return {
    id: tree.id, species: tree.species, name: sp.name, emoji: sp.emoji,
    coinsPerHour: treeYield(tree), baseCoinsPerHour: treeBaseYield(tree),
    yieldChangePct: yieldChangePct(tree.species),
    priceCents: marketPriceCents(tree.species),
    basePriceCents: sp.priceCents, change24hPct: marketChange24hPct(tree.species),
    ripeCoins: ripeCoinsFor(ownerUser, tree, at),
    tradable: !isExcludedSpecies(tree.species),
    expiresAt: tree.expiresAt || null,
    expired: treeExpired(tree, at),
    frozen: !treeExpired(tree, at) && treeFrozen(tree, at),
    msLeft: treeExpired(tree, at) ? 0 : Math.max(0, (tree.expiresAt || at) - at),
  };
}
function refundEscrow(trade) {
  const sender = db.users[trade.fromKey];
  if (sender) {
    sender.balanceCents += trade.offer.cents + (trade.offer.coins || 0) * 10;
    for (const t of sender.trees)
      if (t.lockedTradeId === trade.id) delete t.lockedTradeId;
  }
}
function resolveTrade(trade, status) {
  trade.status = status;
  trade.resolvedAt = now();
  if (status !== 'completed') refundEscrow(trade);
}
// Expire stale pending offers (auto refund/unlock). Returns true if changed.
function expireTrades() {
  ensureTrades();
  let changed = false;
  for (const trade of db.trades) {
    if (trade.status === 'pending' && now() >= trade.expiresAt) {
      resolveTrade(trade, 'expired');
      changed = true;
    }
  }
  return changed;
}
function completedTradesToday(userKey) {
  const dayAgo = now() - DAY;
  return db.trades.filter(t => t.status === 'completed'
    && t.resolvedAt > dayAgo && (t.fromKey === userKey || t.toKey === userKey)).length;
}
function tradeView(trade, viewerKey) {
  const fromUser = db.users[trade.fromKey];
  const toUser = db.users[trade.toKey];
  const liveTrees = trees => (trees || []).map(t => {
    if (!(trade.status === 'pending' && t.species && speciesById[t.species])) return t;
    // Live effective yield from the snapshot's locked base yield
    // (pre-v21 snapshots stored the base yield as coinsPerHour).
    const baseYield = typeof t.baseCoinsPerHour === 'number' ? t.baseCoinsPerHour : t.coinsPerHour;
    return { ...t, priceCents: marketPriceCents(t.species),
      change24hPct: marketChange24hPct(t.species),
      baseCoinsPerHour: baseYield,
      coinsPerHour: roundYield(baseYield * marketYieldRatio(t.species)),
      yieldChangePct: yieldChangePct(t.species) };
  });
  return {
    id: trade.id, status: trade.status,
    from: trade.from, to: trade.to,
    fromAvatar: fromUser ? avatarOf(fromUser) : { ...DEFAULT_AVATAR },
    toAvatar: toUser ? avatarOf(toUser) : { ...DEFAULT_AVATAR },
    fromSupporter: supporterOf(fromUser), toSupporter: supporterOf(toUser),
    direction: trade.fromKey === viewerKey ? 'outgoing' : 'incoming',
    offer: { cents: trade.offer.cents, coins: trade.offer.coins, trees: liveTrees(trade.offerTrees) },
    request: { cents: trade.request.cents, coins: trade.request.coins, trees: liveTrees(trade.requestTrees) },
    message: trade.message || '',
    valueCents: trade.status === 'completed' && typeof trade.valueCents === 'number'
      ? trade.valueCents : tradeValueCents(trade),
    feeCents: trade.status === 'completed' ? (trade.feeCents || 0)
      : (fromUser && toUser ? tradeFeeCents(trade, fromUser, toUser) : 0),
    createdAt: trade.createdAt, expiresAt: trade.expiresAt,
    resolvedAt: trade.resolvedAt || null,
  };
}

// ---------- 👥 friends + 💬 friend chat ----------
// Trades are friends-only (owner exempt both ways). Chat is friends-only
// for everyone. All persisted in db (Upstash/file) like the rest.
const CHAT_MAX_CHARS = 500;
const CHAT_HISTORY_CAP = 200;
const CHAT_RATE_MAX = 20;          // messages per minute per sender
const ONLINE_WINDOW_MS = 2 * 60 * 1000;
function ensureFriends() {
  if (!Array.isArray(db.friendships)) db.friendships = [];
  if (!Array.isArray(db.friendRequests)) db.friendRequests = [];
  if (typeof db.nextFriendRequestId !== 'number' || db.nextFriendRequestId < 1) db.nextFriendRequestId = 1;
  if (!db.chats || typeof db.chats !== 'object' || Array.isArray(db.chats)) db.chats = {};
  if (typeof db.nextChatId !== 'number' || db.nextChatId < 1) db.nextChatId = 1;
}
function areFriends(aKey, bKey) {
  ensureFriends();
  return db.friendships.some(f => f
    && ((f.aKey === aKey && f.bKey === bKey) || (f.aKey === bKey && f.bKey === aKey)));
}
function chatThreadKey(aKey, bKey) { return [aKey, bKey].sort().join('|'); }
function chatThread(aKey, bKey, create) {
  ensureFriends();
  const key = chatThreadKey(aKey, bKey);
  if (!db.chats[key] && create) db.chats[key] = { messages: [] };
  return db.chats[key] || { messages: [] };
}
function playerCard(p, at) {
  return {
    username: p.username, avatar: avatarOf(p), supporter: supporterOf(p), isOwner: !!p.isOwner,
    treeCount: p.trees.filter(t => !isCosmeticSpecies(t.species)).length,
    lastSeenAt: p.lastSeenAt || p.joinedAt || null,
    online: !!p.lastSeenAt && at - p.lastSeenAt < ONLINE_WINDOW_MS,
  };
}
function friendsState(viewer, viewerKey) {
  ensureFriends();
  const at = now();
  const friendKeys = db.friendships
    .filter(f => f && (f.aKey === viewerKey || f.bKey === viewerKey))
    .map(f => f.aKey === viewerKey ? f.bKey : f.aKey)
    .filter(k => db.users[k]);
  const incomingReq = db.friendRequests.filter(r => r && r.toKey === viewerKey && db.users[r.fromKey]);
  const outgoingReq = db.friendRequests.filter(r => r && r.fromKey === viewerKey && db.users[r.toKey]);
  const relOf = key => friendKeys.includes(key) ? 'friend'
    : incomingReq.some(r => r.fromKey === key) ? 'incoming'
    : outgoingReq.some(r => r.toKey === key) ? 'outgoing' : 'none';
  let unreadTotal = 0;
  const chats = {};
  const friends = friendKeys.map(key => {
    const p = db.users[key];
    const msgs = chatThread(viewerKey, key).messages || [];
    const unread = msgs.filter(m => m.fromKey === key && !(m.readBy || []).includes(viewerKey)).length;
    unreadTotal += unread;
    const last = msgs[msgs.length - 1] || null;
    chats[p.username] = msgs.slice(-CHAT_HISTORY_CAP).map(m => ({
      id: m.id, from: db.users[m.fromKey] ? db.users[m.fromKey].username : m.fromKey,
      mine: m.fromKey === viewerKey, text: m.text, at: m.at,
    }));
    return { ...playerCard(p, at), unread,
      lastMessage: last ? { text: last.text, at: last.at, mine: last.fromKey === viewerKey } : null };
  }).sort((a, b) => ((b.lastMessage || {}).at || 0) - ((a.lastMessage || {}).at || 0)
    || a.username.localeCompare(b.username));
  return {
    friends,
    incomingRequests: incomingReq.map(r => ({ id: r.id, at: r.at, ...playerCard(db.users[r.fromKey], at) })),
    outgoingRequests: outgoingReq.map(r => ({ id: r.id, at: r.at, ...playerCard(db.users[r.toKey], at) })),
    pendingCount: incomingReq.length,
    unreadTotal,
    chats,
    // No discover list anymore (owner, 2026-12-21): sending every player
    // to everyone doesn't scale. Adding friends is by name search only
    // (POST /api/friends/search). Kept as [] for older cached clients.
    discover: [],
  };
}

// 🔍 Friend search by name (owner, 2026-12-21): partial, case-insensitive
// username match, min 2 chars, max 10 results, never includes self (or
// blocked players, if a block list ever exists). This replaces the old
// discover-everyone list.
const FRIEND_SEARCH_MIN = 2;
const FRIEND_SEARCH_MAX = 10;
function friendSearch(viewer, viewerKey, rawQ) {
  const q = typeof rawQ === 'string' ? rawQ.trim().toLowerCase() : '';
  if (q.length < FRIEND_SEARCH_MIN)
    return { query: q, minChars: FRIEND_SEARCH_MIN, results: [] };
  ensureFriends();
  const at = now();
  const blocked = new Set([]
    .concat(Array.isArray(viewer.blockedKeys) ? viewer.blockedKeys : [])
    .concat(Array.isArray(viewer.blockList) ? viewer.blockList : [])
    .map(k => String(k).toLowerCase()));
  const relationOf = key => areFriends(viewerKey, key) ? 'friend'
    : db.friendRequests.some(r => r && r.fromKey === key && r.toKey === viewerKey) ? 'incoming'
    : db.friendRequests.some(r => r && r.fromKey === viewerKey && r.toKey === key) ? 'outgoing'
    : 'none';
  const results = Object.entries(db.users)
    .filter(([key, p]) => key !== viewerKey && !blocked.has(key)
      && !(Array.isArray(p.blockedKeys) && p.blockedKeys.map(k => String(k).toLowerCase()).includes(viewerKey))
      && p.username.toLowerCase().includes(q))
    .sort((a, b) => {
      const an = a[1].username.toLowerCase(), bn = b[1].username.toLowerCase();
      const rank = n => n === q ? 0 : n.startsWith(q) ? 1 : 2;
      return rank(an) - rank(bn) || an.localeCompare(bn);
    })
    .slice(0, FRIEND_SEARCH_MAX)
    .map(([key, p]) => ({ ...playerCard(p, at), relation: relationOf(key) }));
  return { query: q, minChars: FRIEND_SEARCH_MIN, results };
}

function tradesState(viewer, viewerKey) {
  ensureTrades();
  const at = now();
  const mine = db.trades.filter(t => t.fromKey === viewerKey || t.toKey === viewerKey);
  const pending = mine.filter(t => t.status === 'pending')
    .sort((a, b) => b.createdAt - a.createdAt);
  const history = mine.filter(t => t.status !== 'pending')
    .sort((a, b) => (b.resolvedAt || 0) - (a.resolvedAt || 0)).slice(0, 20);
  return {
    feePct: tradeFeePct(),
    canTrade: true, // 🤝 player trades: no account-age lock, 24/7
    unlockAt: null,
    incomingCount: pending.filter(t => t.toKey === viewerKey).length,
    pendingOutCount: pending.filter(t => t.fromKey === viewerKey).length,
    maxPendingOut: TRADE_MAX_PENDING_OUT,
    completedToday: completedTradesToday(viewerKey),
    maxCompletedPerDay: TRADE_MAX_COMPLETED_PER_DAY,
    friendsOnly: true,
    players: Object.entries(db.users)
      .filter(([key, p]) => key !== viewerKey
        && (viewer.isOwner || p.isOwner || areFriends(viewerKey, key)))
      .sort((a, b) => a[1].joinedAt - b[1].joinedAt)
      .map(([, p]) => ({
        username: p.username, avatar: avatarOf(p), supporter: supporterOf(p), isOwner: !!p.isOwner,
        isFriend: areFriends(viewerKey, p.username.toLowerCase()),
        // 🔫 CS2 trees are excluded from trade pickers entirely.
        trees: p.trees.filter(t => !isExcludedSpecies(t.species)).map(t => ({
          ...treeSnapshot(t, p, at), locked: treeLocked(t),
        })),
      })),
    incoming: pending.filter(t => t.toKey === viewerKey).map(t => tradeView(t, viewerKey)),
    outgoing: pending.filter(t => t.fromKey === viewerKey).map(t => tradeView(t, viewerKey)),
    history: history.map(t => tradeView(t, viewerKey)),
  };
}
function parseTradeSide(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cents = raw.cents === undefined ? 0 : raw.cents;
  const coins = raw.coins === undefined ? 0 : raw.coins;
  const treeIds = raw.treeIds === undefined ? [] : raw.treeIds;
  if (!Number.isInteger(cents) || cents < 0 || cents > 100000000) return null;
  if (!Number.isInteger(coins) || coins < 0 || coins > 100000000) return null;
  if (!Array.isArray(treeIds) || treeIds.length > 50
      || !treeIds.every(id => Number.isInteger(id))) return null;
  if (new Set(treeIds).size !== treeIds.length) return null;
  return { cents: cents + coins * 10, coins: 0, treeIds }; // coins-only: one amount
}
function sideIsEmpty(side) {
  return side.cents === 0 && side.coins === 0 && side.treeIds.length === 0;
}

// ---------- 📋 limit orders (buy limit / sell limit) ----------
// Robinhood-style limit orders in the Trades tab:
//  - BUY limit: shop species only, qty 1–10, limit price per tree. The
//    full escrow (limit × qty) is deducted on placement; the order fills
//    automatically when live market price ≤ limit, buying at the market
//    price and refunding the difference. Normal purchase commission +
//    pool funding apply on fill; the fill moves the market like a buy.
//  - SELL limit: one own tree (locked while open), limit = market-price
//    target. When market price ≥ limit it fills as a SELL-BACK: pays
//    half the live market price minus the 10% fee, from the payout pool
//    (pool-only; if the pool can't cover it the order stays open with a
//    note). Full-market payout was rejected on purpose: a $0.01 limit
//    would instantly sell at ~90% instead of the normal 50% sell-back
//    and drain the pool — half-market keeps the economy identical to a
//    manual sell-back, just automated at your target price.
// Orders are checked on every price-moving event (buy/sell/trade fill
// all return through publicState) and on every state read. Max 10 open
// per player, 24h account rule. DAILY FORFEIT (owner, 2026-12-21):
// orders expire at the 9:00 PM PT market close the same day; an
// unfilled BUY order's escrow goes 100% to the payout fund (no refund),
// an unfilled SELL order just unlocks the tree. Closing manually before
// 9 PM still refunds/unlocks. Owner orders are exempt (full refund);
// owner fills never move prices.
// 🔫 CS2 species can never be in a limit order (buy or sell).
const LIMIT_MAX_OPEN = 10;
const LIMIT_MAX_QTY = 10;
const LIMIT_ORDER_EXPIRY_MS = Number(process.env.LIMIT_ORDER_EXPIRY_MS) > 0
  ? Number(process.env.LIMIT_ORDER_EXPIRY_MS) : 0; // test hook, never set in prod
function limitOrderExpiryAt() {
  return LIMIT_ORDER_EXPIRY_MS > 0
    ? marketNow() + LIMIT_ORDER_EXPIRY_MS
    : nextMarketCloseAt(); // today 9:00 PM PT (placement is open-hours only)
}
function ensureLimitOrders() {
  if (!Array.isArray(db.limitOrders)) db.limitOrders = [];
  if (typeof db.nextLimitOrderId !== 'number' || db.nextLimitOrderId < 1) db.nextLimitOrderId = 1;
}
function cancelLimitOrder(order, status) {
  const user = db.users[order.userKey];
  if (user) {
    if (order.side === 'buy' && order.escrowCents > 0)
      user.balanceCents += order.escrowCents; // full escrow refund
    if (order.side === 'sell')
      for (const t of user.trees)
        if (t.lockedLimitOrderId === order.id) delete t.lockedLimitOrderId;
  }
  order.escrowCents = 0;
  order.status = status;
  order.resolvedAt = now();
}
function expireLimitOrders() {
  ensureLimitOrders();
  let changed = false;
  const at = marketNow();
  for (const order of db.limitOrders) {
    if (order.status !== 'open' || at < order.expiresAt) continue;
    const user = db.users[order.userKey];
    const sp = speciesById[order.species];
    // If the target was actually hit by the close (price is frozen
    // overnight), fill instead of forfeiting — it did hit the price.
    if (user && sp && !isExcludedSpecies(order.species)) {
      const price = marketPriceCents(order.species);
      const hit = order.side === 'buy' ? price <= order.limitCents
        : price >= order.limitCents;
      const sellPayable = order.side !== 'sell' || user.isOwner
        || db.vault.payoutPoolCents >= Math.floor(price / 2);
      if (hit && sellPayable) {
        if (order.side === 'buy') fillBuyLimit(order, user);
        else fillSellLimit(order, user);
        changed = true;
        continue;
      }
    }
    if (order.side === 'buy' && user && !user.isOwner && order.escrowCents > 0) {
      // 💸 Daily forfeit: unfilled buy escrow -> payout fund, 100%.
      const forfeitedCents = order.escrowCents;
      db.vault.payoutPoolCents += forfeitedCents;
      order.forfeitedCents = forfeitedCents;
      order.escrowCents = 0;
      order.status = 'forfeited';
      order.resolvedAt = now();
      order.note = `⚠️ Price didn't hit by 9:00 PM PT — ${coinLabel(forfeitedCents)} escrow went to the payout fund.`;
      db.commission.ledger.push({
        username: user.username, type: 'limit-order',
        tree: `📋 Buy limit forfeited at market close: ${order.qty}× ${sp ? sp.name : order.species} — ${coinLabel(forfeitedCents)} escrow to payout fund`,
        amountCents: forfeitedCents, commissionCents: 0, at: now(),
      });
    } else {
      // Sell orders unlock the tree; owner buy orders refund in full.
      cancelLimitOrder(order, 'expired');
      order.note = order.side === 'sell'
        ? '⌛ Market closed — price didn\'t hit by 9:00 PM PT, tree unlocked.'
        : '⌛ Market closed — escrow refunded.';
    }
    changed = true;
  }
  return changed;
}
function fillBuyLimit(order, user) {
  const sp = speciesById[order.species];
  const priceCents = marketPriceCents(order.species);
  const totalCents = priceCents * order.qty;
  const refundCents = Math.max(0, order.escrowCents - totalCents);
  user.balanceCents += refundCents; // escrow difference back
  for (let i = 0; i < order.qty; i++) user.trees.push(newTree(order.species));
  if (order.species === 'golden-mango') {
    user.stats = statsOf(user);
    user.stats.goldenMango += order.qty;
  }
  recordCommission(user, 'purchase', `${sp.name} (limit order)`, totalCents);
  fundPoolFromRevenue(user, `${sp.name} (limit order)`, totalCents);
  db.commission.ledger.push({
    username: user.username, type: 'limit-order',
    tree: `📋 Buy limit filled: ${order.qty}× ${sp.name} @ ${coinLabel(priceCents)} (limit ${coinLabel(order.limitCents)})`,
    amountCents: totalCents, commissionCents: 0, at: now(),
  });
  if (!user.isOwner)
    moveMarket(order.species, marketImpactPct(order.species, totalCents),
      'buy', order.qty, totalCents, user.username);
  order.status = 'filled';
  order.resolvedAt = now();
  order.fillPriceCents = priceCents;
  order.fillTotalCents = totalCents;
  order.refundCents = refundCents;
  order.escrowCents = 0;
  delete order.note;
}
function fillSellLimit(order, user) {
  const sp = speciesById[order.species];
  const priceCents = marketPriceCents(order.species);
  const refundCents = Math.floor(priceCents / 2); // sell-back: half market
  const feeCents = 0; // no fee: sell-back pays half market from the payout fund
  const netCents = refundCents;
  const idx = user.trees.findIndex(t => t.id === order.treeId
    && t.lockedLimitOrderId === order.id);
  if (idx < 0) { cancelLimitOrder(order, 'cancelled'); return true; }
  user.trees.splice(idx, 1);
  if (!user.isOwner) {
    payFromPool(user, `Sell limit payout: ${sp.name}`, netCents);
    recordCommission(user, 'sellback', `${sp.name} (limit order)`, refundCents);
  }
  user.balanceCents += netCents;
  user.stats = statsOf(user); user.stats.sellbacks += 1;
  db.commission.ledger.push({
    username: user.username, type: 'limit-order',
    tree: `📋 Sell limit filled: ${sp.name} @ market ${coinLabel(priceCents)} (limit ${coinLabel(order.limitCents)}) — sell-back ${coinLabel(netCents)}`,
    amountCents: netCents, commissionCents: 0, at: now(),
  });
  if (!user.isOwner)
    moveMarket(order.species, -marketImpactPct(order.species, priceCents),
      'sell', 1, refundCents, user.username);
  order.status = 'filled';
  order.resolvedAt = now();
  order.fillPriceCents = priceCents;
  order.payoutCents = netCents;
  order.feeCents = feeCents;
  delete order.note;
  return true;
}
// Fill every order whose target is met, oldest first, re-scanning after
// each fill (fills move prices and can trigger further orders). Sell
// orders the pool can't cover stay open with a note. Returns changed.
function processLimitOrders() {
  ensureLimitOrders();
  let changed = expireLimitOrders();
  if (!isMarketOpen()) return changed; // 🌙 no fills while closed; fill at open
  const blockedSell = new Set();
  for (let guard = 0; guard < 100; guard++) {
    const order = db.limitOrders
      .filter(o => o.status === 'open' && !blockedSell.has(o.id))
      .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
      .find(o => {
        const price = marketPriceCents(o.species);
        return o.side === 'buy' ? price <= o.limitCents : price >= o.limitCents;
      });
    if (!order) break;
    const user = db.users[order.userKey];
    if (!user || isExcludedSpecies(order.species)) {
      cancelLimitOrder(order, 'cancelled');
      changed = true;
      continue;
    }
    if (order.side === 'sell' && !user.isOwner) {
      const refundCents = Math.floor(marketPriceCents(order.species) / 2);
      const netCents = refundCents;
      if (db.vault.payoutPoolCents < netCents) {
        if (!order.note) {
          order.note = '💸 Target hit, but the payout pool is refilling — order stays open.';
          changed = true;
        }
        blockedSell.add(order.id);
        continue;
      }
    }
    if (order.side === 'buy') fillBuyLimit(order, user);
    else fillSellLimit(order, user);
    blockedSell.clear(); // pool/prices changed: re-check blocked sells
    changed = true;
  }
  return changed;
}
function limitOrderView(order) {
  const sp = speciesById[order.species];
  return {
    id: order.id, side: order.side, status: order.status,
    species: order.species,
    name: sp ? sp.name : order.species, emoji: sp ? sp.emoji : '🌳',
    qty: order.qty || 1, treeId: order.treeId || null,
    limitCents: order.limitCents,
    marketPriceCents: marketPriceCents(order.species),
    escrowCents: order.escrowCents || 0,
    createdAt: order.createdAt, expiresAt: order.expiresAt,
    resolvedAt: order.resolvedAt || null,
    fillPriceCents: order.fillPriceCents || null,
    fillTotalCents: order.fillTotalCents || null,
    refundCents: order.refundCents || 0,
    forfeitedCents: order.forfeitedCents || 0,
    payoutCents: order.payoutCents || null,
    feeCents: order.feeCents || 0,
    note: order.note || '',
    tree: order.treeSnapshot || null,
  };
}
function limitOrdersState(viewer, viewerKey) {
  ensureLimitOrders();
  const mine = db.limitOrders.filter(o => o.userKey === viewerKey);
  return {
    canTrade: tradeAgeOk(viewer),
    maxOpen: LIMIT_MAX_OPEN, maxQty: LIMIT_MAX_QTY,
    openCount: mine.filter(o => o.status === 'open').length,
    open: mine.filter(o => o.status === 'open')
      .sort((a, b) => b.createdAt - a.createdAt).map(limitOrderView),
    history: mine.filter(o => o.status !== 'open')
      .sort((a, b) => (b.resolvedAt || 0) - (a.resolvedAt || 0))
      .slice(0, 20).map(limitOrderView),
  };
}

function publicState(sess) {
  const marketChanged = applyMarketActivity();
  const tradesChanged = expireTrades();
  // 📋 Limit orders fill on price-moving events (every such route returns
  // through here) and on state reads (mean-reversion can hit a target).
  const ordersChanged = processLimitOrders();
  if (tradesChanged || marketChanged || ordersChanged) save().catch(() => {});
  const at = now();
  const state = {
    catalog: shopSpecies().map(sp => ({
      ...sp, tradable: true, seasonal: isSeasonalSpecies(sp.id),
      coinsPerHour: speciesYield(sp), baseCoinsPerHour: sp.coinsPerHour,
      yieldChangePct: yieldChangePct(sp.id),
      priceCents: marketPriceCents(sp.id), basePriceCents: sp.priceCents,
      change24hPct: marketChange24hPct(sp.id),
    })),
    market: marketState(),
    marketNews: marketNewsState(), // 📰 active headlines (banner + ticker)
    marketBotsEnabled: marketBotsEnabled(),
    marketHours: marketHoursState(), // 🕐 open/closed + next change (PT)
    treeLifespanDays: db.settings.treeLifespanDays,
    tradeFeePct: tradeFeePct(),
    marketPaused: !!db.settings.marketPaused,
    christmasEventAt: CHRISTMAS_EVENT_AT,
    serverNow: at,
    me: null,
  };
  if (!sess) return state;
  const u = sess.user;
  u.lastSeenAt = at; // 👥 online-ish presence (persisted on next save)
  state.me = {
    username: u.username,
    isOwner: !!u.isOwner,
    balanceCents: u.balanceCents,
    coins: u.balanceCents / 10,
    joinedAt: u.joinedAt,
    trees: u.trees.map(t => treeView(t, at, u)),
    land: landState(u),
    promo: promoState(u),
    instagramDaily: igDailyState(u),
    wheels: wheelsState(),
    boosterUntil: (u.booster && u.booster.until > at) ? u.booster.until : null,
    avatar: avatarOf(u),
    goldenLeaves: (ensureCosmetics(u), u.goldenLeaves),
    supporter: supporterOf(u),
    supportShop: supportShopState(u),
    avatarOptions: { icons: AVATAR_ICONS, rings: AVATAR_RINGS },
    azRoulette: azState(u), // null for everyone except Beerbandit69 + owner
    goldenRoulette: goldenState(u), // null for everyone except Artemthakilla123
    cs2Roulette: cs2State(u), // Artemthakilla123 only, after his Golden spin
    cs2PaidRoulette: cs2PaidState(u), // Artemthakilla123 + owner, one-time $100 spin
    thankYouRoulette: thankYouState(u), // null for everyone except Foul4urs
    streak: streakState(u),
    quests: questsState(u),
    dailyTasks: dailyTasksState(u),
    leaderboard: leaderboardState(u, sess.key),
    trades: tradesState(u, sess.key),
    friends: friendsState(u, sess.key),
    limitOrders: limitOrdersState(u, sess.key),
    serverNow: at,
  };
  if (u.isOwner) {
    const byPlayer = {};
    for (const entry of db.commission.ledger) {
      if (!(entry.commissionCents > 0)) continue; // payouts/vault moves aren't commission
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
          username: p.username, isOwner: !!p.isOwner, avatar: avatarOf(p), supporter: supporterOf(p),
          balanceCents: p.balanceCents, coins: p.balanceCents / 10,
          goldenLeaves: (ensureCosmetics(p), p.goldenLeaves),
          treeCount: p.trees.length, joinedAt: p.joinedAt,
          landCapacity: (ensureLand(p), p.landCapacity),
        })),
      byPlayer: Object.values(byPlayer).sort((a, b) => b.commissionCents - a.commissionCents),
      ledger: db.commission.ledger.slice(-200).reverse(),
      vault: {
        payoutPoolCents: db.vault.payoutPoolCents,
        profitCents: db.vault.profitCents,
        splitPct: db.vault.splitPct,
        totalPaidOutCents: db.vault.totalPaidOutCents,
        totalCommissionCents: db.vault.totalCommissionCents,
        tradeFeePct: tradeFeePct(),
    marketPaused: !!db.settings.marketPaused,
        treeLifespanDays: db.settings.treeLifespanDays,
        ownerBalanceCents: u.balanceCents,
        seedFundingCents: db.vault.seedFundingCents || 0,
        seedAppliedAt: (db.grants && db.grants[OWNER_SEED_KEY]) || null,
        recentPayouts: db.commission.ledger.filter(e => e.type === 'payout').slice(-20).reverse(),
      },
      species: ALL_SPECIES.map(sp => ({ id: sp.id, name: sp.name, emoji: sp.emoji,
        coinsPerHour: speciesYield(sp), baseCoinsPerHour: sp.coinsPerHour,
        yieldChangePct: yieldChangePct(sp.id) })),
      settings: { treeLifespanDays: db.settings.treeLifespanDays, tradeFeePct: tradeFeePct(), marketPaused: !!db.settings.marketPaused, marketBotsEnabled: marketBotsEnabled() },
      messages: (Array.isArray(db.messages) ? db.messages : []).slice(-200).reverse(),
      unreadMessages: (Array.isArray(db.messages) ? db.messages : []).filter(m => !m.read).length,
    };
  }
  return state;
}

// ---------- http plumbing ----------
function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  const headers = Object.assign(
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    extraHeaders || {});
  // Gzip larger payloads (owner state with ledger) when the client accepts it.
  if (res._gzip && body.length > 1024) {
    headers['Content-Encoding'] = 'gzip';
    res.writeHead(status, headers);
    return res.end(zlib.gzipSync(body));
  }
  res.writeHead(status, headers);
  res.end(body);
}
// index.html is read once at startup and served from memory (gzipped copy +
// ETag), instead of a disk read on every page load. Served Cache-Control:
// no-store so browsers/PWAs always fetch the fresh shell after a deploy.
let indexCache = null;
function loadIndex() {
  const html = fs.readFileSync(INDEX_FILE);
  indexCache = {
    html,
    gz: zlib.gzipSync(html, { level: 9 }),
    etag: '"' + crypto.createHash('sha1').update(html).digest('hex') + '"',
  };
}
// PWA static files (manifest, service worker, icons). Whitelist only —
// no directory traversal surface. Read once at startup, served from memory
// with ETag revalidation like index.html. The service worker and manifest
// are no-cache so updates reach players immediately; icons cache for a day
// (the SW refreshes them in the background anyway).
const STATIC_FILES = {
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8', cache: 'no-cache' },
  '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8', cache: 'no-store, must-revalidate', extra: { 'Service-Worker-Allowed': '/' } },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/icon-maskable-512.png': { file: 'icon-maskable-512.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/apple-touch-icon-precomposed.png': { file: 'apple-touch-icon.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml; charset=utf-8', cache: 'public, max-age=86400' },
  '/favicon.ico': { file: 'icon-192.png', type: 'image/png', cache: 'public, max-age=86400' },
};
const staticCache = {};
function serveStatic(req, res, pathname) {
  const spec = STATIC_FILES[pathname];
  if (!spec) return false;
  let entry = staticCache[pathname];
  if (!entry) {
    try {
      const body = fs.readFileSync(path.join(__dirname, spec.file));
      entry = staticCache[pathname] = {
        body,
        gz: /\.(js|svg|webmanifest)$/.test(spec.file) ? zlib.gzipSync(body, { level: 9 }) : null,
        etag: '"' + crypto.createHash('sha1').update(body).digest('hex') + '"',
      };
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found.');
      return true;
    }
  }
  const headers = Object.assign(
    { 'Content-Type': spec.type, 'Cache-Control': spec.cache, 'ETag': entry.etag },
    spec.extra || {});
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  if (req.method === 'HEAD') {
    headers['Content-Length'] = entry.body.length;
    res.writeHead(200, headers);
    res.end();
    return true;
  }
  if (res._gzip && entry.gz) {
    headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(entry.gz);
    return true;
  }
  headers['Content-Length'] = entry.body.length;
  res.writeHead(200, headers);
  res.end(entry.body);
  return true;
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
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > 1000000) req.destroy(); else chunks.push(chunk); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// 💎 Stripe webhook signature: header "t=<unix>,v1=<hex hmac>" over
// "<t>.<raw body>" with the webhook secret. 5-minute tolerance.
function verifyStripeSignature(rawBody, header) {
  if (!STRIPE_WEBHOOK_SECRET || typeof header !== 'string') return false;
  const parts = {};
  for (const piece of header.split(',')) {
    const i = piece.indexOf('=');
    if (i > 0) parts[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac('sha256', STRIPE_WEBHOOK_SECRET)
    .update(parts.t + '.').update(rawBody).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function sessionCookie(req, token) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = proto === 'https' || !!req.socket.encrypted;
  const expires = new Date(now() + SESSION_TTL_MS).toUTCString();
  return `session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; `
    + `Max-Age=${SESSION_TTL_MS / 1000}; Expires=${expires}` + (secure ? '; Secure' : '');
}

const routes = {
  // Lightweight update check: no auth, no state, never cached.
  'GET /api/version': (req, res) => {
    if (!indexCache) { try { loadIndex(); } catch {} }
    sendJson(res, 200, {
      version: APP_VERSION,
      build: indexCache ? indexCache.etag.replace(/"/g, '') : null,
    });
  },

  'GET /api/state': (req, res) => {
    const sess = sessionUser(req);
    // Sliding renewal: every visit extends the 30-day login.
    const headers = sess ? { 'Set-Cookie': sessionCookie(req, newSession(sess.key)) } : undefined;
    sendJson(res, 200, publicState(sess), headers);
  },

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
      balanceCents: 100000, coins: 0, trees: [], cashoutLog: [],
      avatar: { ...DEFAULT_AVATAR },
      goldenLeaves: 0, landCapacity: LAND_START_PLOTS, landPurchases: 0,
      cosmetics: { owned: [], equipped: { badge: false, frame: null, skin: null } },
      purchaseHistory: [],
      streak: { count: 0, best: 0, lastClaimDate: null },
      stats: { coinsCollected: 0, spins: 0, cashouts: 0, sellbacks: 0, goldenMango: 0 },
      dailyTasks: { date: laDateStr(now()), progress: {}, claimed: {} },
      questsClaimed: {},
      joinedAt: now(), isOwner: wantsOwner,
    };
    applyPendingGrantsFor(db.users[key]); // e.g. Artemthakilla123 $10,000 grant
    const token = newSession(key);
    await save();
    sendJson(res, 200, publicState({ key, user: db.users[key] }), { 'Set-Cookie': sessionCookie(req, token) });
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
    sendJson(res, 200, publicState({ key, user }), { 'Set-Cookie': sessionCookie(req, token) });
  },

  'POST /api/logout': async (req, res) => {
    const sess = sessionUser(req);
    if (sess) { revokeSession(sess.token); await save(); }
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const secure = proto === 'https' || !!req.socket.encrypted;
    sendJson(res, 200, { ok: true }, { 'Set-Cookie':
      'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
      + (secure ? '; Secure' : '') });
  },

  'POST /api/buy': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { species } = await readBody(req);
    const sp = shopSpecies().find(s => s.id === species);
    if (!sp) return sendJson(res, 400, { error: isSeasonalSpecies(species)
      ? '🎄 Seasonal trees are in the shop during December only.'
      : 'Unknown tree.' });
    if (rejectIfMarketClosed(res)) return; // 🌙 no shop buys while closed
    const u = sess.user;
    if (landFull(u)) return sendJson(res, 400, { error: LAND_FULL_MSG, landFull: true });
    applyMarketReversion();
    const priceCents = marketPriceCents(sp.id); // 📈 live market price
    if (u.balanceCents < priceCents) return sendJson(res, 400, { error: 'Not enough coins for that tree.' });
    u.balanceCents -= priceCents;
    u.trees.push(newTree(sp.id));
    recordDaily(u, 'treesBought', 1);
    if (sp.id === 'golden-mango') { u.stats = statsOf(u); u.stats.goldenMango += 1; }
    recordCommission(u, 'purchase', sp.name, priceCents);
    fundPoolFromRevenue(u, sp.name, priceCents);
    if (!u.isOwner) moveMarket(sp.id, marketImpactPct(sp.id, priceCents), 'buy', 1, priceCents, u.username);
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/collect': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { treeId, treeIds } = await readBody(req);
    const at = now();
    // 📁 Folder collect: treeIds collects just that species stack.
    const onlyIds = Array.isArray(treeIds)
      ? new Set(treeIds.filter(id => Number.isInteger(id)).slice(0, 500)) : null;
    let gained = 0;
    for (const tree of sess.user.trees) {
      if (treeLocked(tree)) continue; // escrowed/locked: fruit stays on the tree
      if (onlyIds && !onlyIds.has(tree.id)) continue;
      if (!onlyIds && treeId != null && tree.id !== treeId) continue;
      const hours = ripeHours(tree, at);
      if (hours > 0) {
        gained += ripeCoinsFor(sess.user, tree, at);
        // Advance past exactly `hours` of effective growth (frozen windows
        // inside the span don't count), so nothing is lost or duplicated.
        tree.lastCollectAt = growthWallTime(tree, tree.lastCollectAt, hours * HOUR);
        if (Array.isArray(tree.freezes)) {
          tree.freezes = tree.freezes.filter(f => f.until > tree.lastCollectAt);
          if (tree.freezes.length === 0) delete tree.freezes;
        }
      }
    }
    addCoins(sess.user, gained);
    if (gained > 0) { sess.user.stats = statsOf(sess.user); sess.user.stats.coinsCollected += gained;
      recordDaily(sess.user, 'coinsCollected', gained);
      recordDaily(sess.user, 'collectActions', 1);
      if (onlyIds) recordDaily(sess.user, 'grovesCollected', 1); }
    await save();
    const state = publicState(sess);
    state.collectedCoins = gained;
    sendJson(res, 200, state);
  },

  'POST /api/cashout': async (req, res) => {
    // 🪙 Coins-only: cash-out no longer exists — coins are the balance.
    return sendJson(res, 410, { error: '🪙 Coins are your balance now — no cash-out needed!' });
  },

  'POST /api/sell': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { treeId } = await readBody(req);
    const u = sess.user;
    const idx = u.trees.findIndex(t => t.id === treeId);
    if (idx < 0) return sendJson(res, 404, { error: 'Tree not found.' });
    const tree = u.trees[idx];
    if (isCosmeticSpecies(tree.species))
      return sendJson(res, 400, { error: '🌸 Decorative supporter trees are bound to your orchard — they can\'t be sold.' });
    if (isPremiumSpecies(tree.species))
      return sendJson(res, 400, { error: '💎 Golden Leaves trees are bound to your orchard — they can\'t be sold.' });
    if (treeLocked(tree)) return sendJson(res, 400, { error: '🔒 That tree is locked in a pending trade or limit order — cancel it first.' });
    if (rejectIfMarketClosed(res)) return; // 🌙 no sell-backs while closed
    const sp = speciesById[tree.species];
    applyMarketReversion();
    const refundCents = Math.floor(marketPriceCents(tree.species) / 2); // half live market, no fee
    const commissionCents = 0;
    const netCents = refundCents;
    // Sell-back money leaves the game, so it pays from the payout pool too.
    if (!u.isOwner && db.vault.payoutPoolCents < netCents)
      return sendJson(res, 400, { error: PAYOUT_PAUSED_MSG }); // tree kept
    u.trees.splice(idx, 1);
    if (!u.isOwner) {
      payFromPool(u, `Sell-back payout: ${sp.name}`, netCents);
      recordCommission(u, 'sellback', sp.name, refundCents);
    }
    u.balanceCents += netCents;
    u.stats = statsOf(u); u.stats.sellbacks += 1; recordDaily(u, 'sellbacks', 1);
    if (!u.isOwner) moveMarket(tree.species, -marketImpactPct(tree.species, marketPriceCents(tree.species)), 'sell', 1, refundCents, u.username);
    await save();
    const state = publicState(sess);
    state.soldCents = netCents;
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
    if (isCosmeticSpecies(tree.species))
      return sendJson(res, 400, { error: '🌸 Decorative trees don\'t grow fruit — pick a fruit tree.' });
    if (treeLocked(tree))
      return sendJson(res, 400, { error: '🔒 That tree is locked in a pending trade or limit order.' });
    if (treeExpired(tree, now()))
      return sendJson(res, 400, { error: 'That tree has expired 💤 Pick a tree that is still growing.' });
    if (treeFrozen(tree, now()))
      return sendJson(res, 400, { error: 'That tree is frozen 🧹🧊 Pick a tree that is still growing.' });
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
    const liveTrees = u.trees.filter(t => !isCosmeticSpecies(t.species) && !treeLocked(t) && !treeExpired(t, now()) && !treeFrozen(t, now()));
    if (liveTrees.length > 0) {
      // Advance every growing tree by 5 minutes under the existing math.
      for (const tree of liveTrees) {
        tree.lastCollectAt -= IG_DAILY.skipMs;
        if (tree.plantedAt) tree.plantedAt -= IG_DAILY.skipMs;
      }
      message = '⏩ 5-minute skip applied! All your trees just grew 5 minutes of fruit 🌱';
    } else {
      addCoins(u, IG_DAILY.fallbackCoins);
      message = `🪙 You got ${IG_DAILY.fallbackCoins} free coins! Plant a tree to start growing 🌱`;
    }
    u.instagramDaily.lastClaimAt = now();
    delete u.instagramDaily.clickedAt;
    await save();
    const state = publicState(sess);
    state.instagramSkipMessage = message;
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
      return sendJson(res, 400, { error: `You need ${coinLabel(wheel.spinCostCents)} to spin the ${wheel.name}.` });
    u.balanceCents -= wheel.spinCostCents;
    u.stats = statsOf(u); u.stats.spins += 1; recordDaily(u, 'spins', 1);
    const prize = pickWheelPrize(wheel);
    const message = applyWheelPrize(u, prize);
    fundPoolFromRevenue(u, wheel.name, wheel.spinCostCents); // spin cost recycles to payout fund
    db.commission.ledger.push({
      username: u.username, type: 'roulette',
      tree: `${wheel.name}: ${prize.label}`,
      amountCents: wheel.spinCostCents, commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.wheelPrize = { tier: wheel.id, id: prize.id, label: prize.label, emoji: prize.emoji, message };
    sendJson(res, 200, state);
  },

  // AZ Roulette — Felipon Special Edition: one FREE spin for Beerbandit69
  // and the owner (identical for both). No cost, no commission, no vault.
  'POST /api/az-roulette/spin': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    if (!azEligible(u))
      return sendJson(res, 403, { error: 'This roulette is not available for your account.' });
    if (u.azRoulette && u.azRoulette.spunAt)
      return sendJson(res, 400, { error: '🔧 You already used your one AZ Roulette spin!' });
    const prize = pickAzPrize();
    const message = applyAzPrize(u, prize);
    u.azRoulette = {
      spunAt: now(), prizeId: prize.id, label: prize.label,
      emoji: prize.emoji, message,
    };
    u.stats = statsOf(u); u.stats.spins += 1; recordDaily(u, 'spins', 1);
    // Owner visibility only; $0 — free gift, never touches the vault.
    db.commission.ledger.push({
      username: u.username, type: 'az-roulette',
      tree: `AZ Roulette: ${prize.label}`,
      amountCents: 0, commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.azPrize = { id: prize.id, label: prize.label, emoji: prize.emoji, message };
    sendJson(res, 200, state);
  },

  // Golden Roulette — Artemthakilla123 Special Edition: one FREE spin,
  // only for Artemthakilla123. No cost, no commission, no vault impact.
  'POST /api/golden-roulette/spin': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    if (!goldenEligible(u))
      return sendJson(res, 403, { error: 'This roulette is not available for your account.' });
    if (u.goldenRoulette && u.goldenRoulette.spunAt)
      return sendJson(res, 400, { error: '👑 You already used your one Golden Roulette spin!' });
    const prize = pickGoldenPrize();
    const message = applyWheelPrize(u, prize);
    if (prize.species === 'golden-mango') { u.stats = statsOf(u); u.stats.goldenMango += 1; }
    u.goldenRoulette = {
      spunAt: now(), prizeId: prize.id, label: prize.label,
      emoji: prize.emoji, message,
    };
    u.stats = statsOf(u); u.stats.spins += 1; recordDaily(u, 'spins', 1);
    // Owner visibility only; $0 — free gift, never touches the vault.
    db.commission.ledger.push({
      username: u.username, type: 'golden-roulette',
      tree: `Golden Roulette: ${prize.label}`,
      amountCents: 0, commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.goldenPrize = { id: prize.id, label: prize.label, emoji: prize.emoji, message };
    sendJson(res, 200, state);
  },

  // CS2 Roulette — Artemthakilla123 Case Opening: one FREE spin, only for
  // Artemthakilla123, only after his Golden Roulette spin. Always awards
  // the Galil Gun Tree (owner's call). No cost/commission/vault impact.
  'POST /api/cs2-roulette/spin': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    if (!cs2Eligible(u))
      return sendJson(res, 403, { error: 'This roulette is not available for your account.' });
    if (u.cs2Roulette && u.cs2Roulette.spunAt)
      return sendJson(res, 400, { error: '🔫 You already opened your CS2 case!' });
    if (!cs2Unlocked(u))
      return sendJson(res, 400, { error: '👑 Use your Golden Roulette first — then the case unlocks!' });
    const prize = pickCs2Prize();
    applyWheelPrize(u, prize); // plants the Galil Gun Tree, yield locked in
    const message = '🔫💛 UNBOXED: Galil Gun Tree! 400 coins/hr — the rarest drop in the orchard! 🌳';
    u.cs2Roulette = {
      spunAt: now(), prizeId: prize.id, label: prize.label,
      emoji: prize.emoji, message,
    };
    u.stats = statsOf(u); u.stats.spins += 1; recordDaily(u, 'spins', 1);
    // Owner visibility only; $0 — free gift, never touches the vault.
    db.commission.ledger.push({
      username: u.username, type: 'cs2-roulette',
      tree: `CS2 Roulette: ${prize.label}`,
      amountCents: 0, commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.cs2Prize = { id: prize.id, label: prize.label, emoji: prize.emoji, message };
    sendJson(res, 200, state);
  },

  // CS2 Roulette #2 — Knife & Agents: ONE-TIME $100 case for
  // Artemthakilla123 and the owner (identical for both, each their own
  // single spin, card disappears after). Every prize >> $100 value.
  // Artem's spin funds the pool from revenue; owner pays no commission.
  'POST /api/cs2-paid-roulette/spin': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    if (!cs2PaidEligible(u))
      return sendJson(res, 403, { error: 'This roulette is not available for your account.' });
    if (u.cs2PaidRoulette && u.cs2PaidRoulette.spunAt)
      return sendJson(res, 400, { error: '🔫 You already opened your Knife & Agents case!' });
    const cost = CS2_PAID_ROULETTE.spinCostCents;
    if (u.balanceCents < cost)
      return sendJson(res, 400, { error: `You need ${coinLabel(cost)} to open this case.` });
    u.balanceCents -= cost;
    u.stats = statsOf(u); u.stats.spins += 1; recordDaily(u, 'spins', 1);
    const prize = pickCs2PaidPrize();
    const message = applyWheelPrize(u, prize);
    u.cs2PaidRoulette = {
      spunAt: now(), prizeId: prize.id, label: prize.label,
      emoji: prize.emoji, message,
    };
    fundPoolFromRevenue(u, CS2_PAID_ROULETTE.name, cost); // cost recycles to payout fund
    db.commission.ledger.push({
      username: u.username, type: 'cs2-paid-roulette',
      tree: `CS2 Knife & Agents: ${prize.label}`,
      amountCents: cost, commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.cs2PaidPrize = {
      id: prize.id, label: prize.label, emoji: prize.emoji,
      rarity: prize.rarity, art: prize.art || null, message,
    };
    sendJson(res, 200, state);
  },

  // Thank You Roulette: one FREE spin, only for Foul4urs, thanking him
  // for helping improve the game. No cost, no commission, no vault impact.
  'POST /api/thank-you-roulette/spin': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    if (!thankYouEligible(u))
      return sendJson(res, 403, { error: 'This roulette is not available for your account.' });
    if (u.thankYouRoulette && u.thankYouRoulette.spunAt)
      return sendJson(res, 400, { error: '🎁 You already used your Statkevych Special spin!' });
    const prize = pickThankYouPrize();
    const message = applyWheelPrize(u, prize);
    if (prize.species === 'golden-mango') { u.stats = statsOf(u); u.stats.goldenMango += 1; }
    u.thankYouRoulette = {
      spunAt: now(), prizeId: prize.id, label: prize.label,
      emoji: prize.emoji, message,
    };
    u.stats = statsOf(u); u.stats.spins += 1; recordDaily(u, 'spins', 1);
    // Owner visibility only; $0 — free gift, never touches the vault.
    db.commission.ledger.push({
      username: u.username, type: 'thank-you-roulette',
      tree: `Statkevych Special: ${prize.label}`,
      amountCents: 0, commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.thankYouPrize = { id: prize.id, label: prize.label, emoji: prize.emoji, message };
    sendJson(res, 200, state);
  },

  'POST /api/avatar': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { icon, ring } = await readBody(req);
    if (!AVATAR_ICONS.includes(icon) || !AVATAR_RINGS.some(r => r.id === ring))
      return sendJson(res, 400, { error: 'Pick an avatar and ring color from the list.' });
    sess.user.avatar = { icon, ring };
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/streak/claim': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    const today = laDateStr(now());
    const s = streakOf(u);
    if (s.lastClaimDate === today)
      return sendJson(res, 400, { error: '🔥 Daily reward already claimed — come back tomorrow!' });
    const count = s.lastClaimDate === shiftDateStr(today, -1) ? s.count + 1 : 1;
    u.streak = { count, best: Math.max(s.best, count), lastClaimDate: today };
    recordDaily(u, 'streakClaims', 1);
    const reward = STREAK_REWARDS[(count - 1) % 7];
    let message;
    if (reward.kind === 'coins') {
      addCoins(u, reward.coins);
      message = `🔥 Day ${reward.day} streak reward: ${reward.coins.toLocaleString()} free coins! 🪙`;
    } else if (reward.kind === 'skip15') {
      const liveTrees = u.trees.filter(t => !treeLocked(t) && !treeExpired(t, now()) && !treeFrozen(t, now()));
      if (liveTrees.length > 0) {
        for (const tree of liveTrees) {
          tree.lastCollectAt -= 15 * 60 * 1000;
          if (tree.plantedAt) tree.plantedAt -= 15 * 60 * 1000;
        }
        message = '🔥 Day 3 streak reward: 15-minute skip! All your trees just grew 15 minutes of fruit ⏩';
      } else {
        addCoins(u, 150);
        message = '🔥 Day 3 streak reward: 150 free coins! 🪙';
      }
    } else if (reward.kind === 'booster') {
      applyBooster(u, reward.hours);
      message = '🔥 Day 5 streak reward: 2x Booster for 1 hour! All your trees grow double fruit ⚡';
    } else { // free Bronze spin: no charge, no commission
      const wheel = WHEELS.find(w => w.id === 'bronze');
      const prize = pickWheelPrize(wheel);
      const prizeMessage = applyWheelPrize(u, prize);
      u.stats = statsOf(u); u.stats.spins += 1; recordDaily(u, 'spins', 1);
      message = `🔥 Day 7 streak reward: FREE Bronze spin! ${prizeMessage}`;
      const state = publicState(sess);
      state.streakReward = { day: reward.day, label: reward.label, message };
      state.wheelPrize = { tier: wheel.id, id: prize.id, label: prize.label, emoji: prize.emoji, message: prizeMessage };
      await save();
      return sendJson(res, 200, state);
    }
    await save();
    const state = publicState(sess);
    state.streakReward = { day: reward.day, label: reward.label, message };
    sendJson(res, 200, state);
  },

  'POST /api/quest/claim': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { id } = await readBody(req);
    const quest = QUESTS.find(q => q.id === id);
    if (!quest) return sendJson(res, 400, { error: 'Unknown quest.' });
    const u = sess.user;
    if (!u.questsClaimed || typeof u.questsClaimed !== 'object') u.questsClaimed = {};
    if (u.questsClaimed[quest.id])
      return sendJson(res, 400, { error: 'Quest reward already claimed.' });
    if (questProgress(u, quest.metric) < quest.target)
      return sendJson(res, 400, { error: 'Quest not complete yet — keep going! 🌱' });
    u.questsClaimed[quest.id] = now();
    addCoins(u, quest.rewardCoins);
    await save();
    const state = publicState(sess);
    state.questReward = { id: quest.id, label: quest.label, rewardCoins: quest.rewardCoins };
    sendJson(res, 200, state);
  },

  'POST /api/daily-tasks/claim': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { id } = await readBody(req);
    const u = sess.user;
    ensureDailyTasks(u);
    const task = dailyTasksFor(u.username, u.dailyTasks.date).find(t => t.id === id);
    if (!task) return sendJson(res, 400, { error: 'That task is not on today\'s board.' });
    if (u.dailyTasks.claimed[task.id])
      return sendJson(res, 400, { error: 'Daily task reward already claimed.' });
    if (dailyTaskProgress(u, task) < task.target)
      return sendJson(res, 400, { error: 'Daily task not complete yet — keep going! 🌱' });
    u.dailyTasks.claimed[task.id] = now(); // claim first: anti double-claim
    if (task.rewardCoins) addCoins(u, task.rewardCoins);
    if (task.rewardLeaves)
      grantLeaves(u, task.rewardLeaves, `📋 Daily task: ${task.label}`);
    await save();
    const state = publicState(sess);
    state.dailyTaskReward = {
      id: task.id, label: task.label,
      rewardCoins: task.rewardCoins || 0, rewardLeaves: task.rewardLeaves || 0,
    };
    sendJson(res, 200, state);
  },

  // 📈 Market-visit daily task: client pings when the Market panel opens.
  // Progress is capped at the task target, so repeat pings are harmless.
  'POST /api/daily-tasks/market-visit': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const before = dailyTasksState(sess.user).claimableCount;
    recordDaily(sess.user, 'marketVisits', 1);
    await save();
    const state = publicState(sess);
    state.dailyTaskNewClaimable = state.me.dailyTasks.claimableCount > before;
    sendJson(res, 200, state);
  },

  // ---------- 🤝 player-to-player trading ----------
  'POST /api/trades/create': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    expireTrades();
    const u = sess.user;
    const body = await readBody(req);
    // 🤝 Player trades work any time: no 24h account-age lock and no
    // dependence on market hours (shop/limit/prices still follow them).
    const toKey = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
    const receiver = db.users[toKey];
    if (!receiver) return sendJson(res, 404, { error: 'Player not found.' });
    if (toKey === sess.key) return sendJson(res, 400, { error: 'You can\'t trade with yourself 😅' });
    // 👥 Friend-only trading (owner exempt both ways for practicality).
    if (!u.isOwner && !receiver.isOwner && !areFriends(sess.key, toKey))
      return sendJson(res, 403, { error: 'You can only trade with friends. Add them first 👥' });
    const offer = parseTradeSide(body.offer);
    const request = parseTradeSide(body.request);
    if (!offer || !request) return sendJson(res, 400, { error: 'Check the amounts — whole numbers only, no negatives.' });
    if (sideIsEmpty(offer) && sideIsEmpty(request))
      return sendJson(res, 400, { error: 'Add something to the trade first 🤝' });
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message.length > TRADE_MESSAGE_MAX)
      return sendJson(res, 400, { error: `Message is too long — max ${TRADE_MESSAGE_MAX} characters.` });
    ensureTrades();
    const pendingOut = db.trades.filter(t => t.status === 'pending' && t.fromKey === sess.key).length;
    if (pendingOut >= TRADE_MAX_PENDING_OUT)
      return sendJson(res, 400, { error: `You already have ${TRADE_MAX_PENDING_OUT} pending offers — cancel one first.` });
    if (u.balanceCents < offer.cents) return sendJson(res, 400, { error: 'You don\'t have that many coins to offer.' });
    const at = now();
    const offerTrees = [];
    for (const id of offer.treeIds) {
      const tree = u.trees.find(t => t.id === id);
      if (!tree) return sendJson(res, 400, { error: 'One of your offered trees was not found.' });
      if (isExcludedSpecies(tree.species)) return sendJson(res, 400, { error: notTradeableMsg(tree.species) });
      if (treeLocked(tree)) return sendJson(res, 400, { error: `🔒 Your ${speciesById[tree.species].name} is already locked in another trade or limit order.` });
      offerTrees.push(tree);
    }
    const requestTrees = [];
    for (const id of request.treeIds) {
      const tree = receiver.trees.find(t => t.id === id);
      if (!tree) return sendJson(res, 400, { error: 'One of the requested trees was not found.' });
      if (isExcludedSpecies(tree.species)) return sendJson(res, 400, { error: notTradeableMsg(tree.species) });
      if (treeLocked(tree)) return sendJson(res, 400, { error: `🔒 That ${speciesById[tree.species].name} is locked in another trade or limit order.` });
      requestTrees.push(tree);
    }
    // Escrow the offered side right away.
    const trade = {
      id: db.nextTradeId++,
      fromKey: sess.key, toKey, from: u.username, to: receiver.username,
      offer: { cents: offer.cents, coins: offer.coins, treeIds: offer.treeIds },
      request: { cents: request.cents, coins: request.coins, treeIds: request.treeIds },
      offerTrees: offerTrees.map(t => treeSnapshot(t, u, at)),
      requestTrees: requestTrees.map(t => treeSnapshot(t, receiver, at)),
      message, status: 'pending',
      createdAt: at, expiresAt: at + TRADE_EXPIRY_MS, resolvedAt: null, feeCents: 0,
    };
    u.balanceCents -= offer.cents;
    for (const tree of offerTrees) tree.lockedTradeId = trade.id;
    db.trades.push(trade);
    recordDaily(u, 'trades', 1);
    await save();
    const state = publicState(sess);
    state.tradeMessage = `🤝 Offer sent to ${receiver.username}! Your side is held safely until they accept, decline, or it expires in 48h.`;
    sendJson(res, 200, state);
  },

  'POST /api/trades/accept': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    expireTrades();
    const u = sess.user; // receiver
    const { id } = await readBody(req);
    // 🤝 Accepting works any time too (no age lock, market hours or not).
    // Prices stay frozen while closed: moveMarket() is a no-op then.
    ensureTrades();
    const trade = db.trades.find(t => t.id === id);
    if (!trade) return sendJson(res, 404, { error: 'Trade not found.' });
    if (trade.toKey !== sess.key)
      return sendJson(res, 403, { error: 'This offer isn\'t for you.' });
    if (trade.status !== 'pending')
      return sendJson(res, 400, { error: 'This offer is no longer pending.' });
    if ([...(trade.offerTrees || []), ...(trade.requestTrees || [])]
        .some(t => t && isExcludedSpecies(t.species))) {
      trade.cancelReason = 'cs2-excluded';
      resolveTrade(trade, 'cancelled'); // full escrow refund/unlock
      await save();
      const state = publicState(sess);
      state.tradeMessage = '🌳 Trade cancelled — those special trees can no longer be traded. Everything was returned.';
      return sendJson(res, 200, state);
    }
    const sender = db.users[trade.fromKey];
    if (!sender) {
      resolveTrade(trade, 'failed');
      await save();
      return sendJson(res, 400, { error: 'The other player no longer exists — trade cancelled.' });
    }
    if (completedTradesToday(sess.key) >= TRADE_MAX_COMPLETED_PER_DAY
        || completedTradesToday(trade.fromKey) >= TRADE_MAX_COMPLETED_PER_DAY)
      return sendJson(res, 400, { error: `🤝 Daily trade limit reached (${TRADE_MAX_COMPLETED_PER_DAY}/day). Try again tomorrow.` });
    // Validate the requested side still holds; if not, fail + refund escrow.
    const requestTrees = [];
    let invalid = null;
    if (u.balanceCents < trade.request.cents + (trade.request.coins || 0) * 10) invalid = 'you no longer have enough coins for this trade';
    else {
      for (const treeId of trade.request.treeIds) {
        const tree = u.trees.find(t => t.id === treeId);
        if (!tree) { invalid = 'one of your requested trees is gone'; break; }
        if (treeLocked(tree)) { invalid = `your ${speciesById[tree.species].name} got locked in another trade or limit order`; break; }
        requestTrees.push(tree);
      }
    }
    const offerTrees = [];
    if (!invalid) {
      for (const treeId of trade.offer.treeIds) {
        const tree = sender.trees.find(t => t.id === treeId && t.lockedTradeId === trade.id);
        if (!tree) { invalid = 'the offered trees are no longer available'; break; }
        offerTrees.push(tree);
      }
    }
    if (invalid) {
      resolveTrade(trade, 'failed'); // refunds sender escrow
      await save();
      const state = publicState(sess);
      state.tradeMessage = `❌ Trade failed — ${invalid}. Nothing was exchanged and ${sender.username}'s side was returned.`;
      return sendJson(res, 200, state);
    }
    // Fee: receiver pays in coins, from incoming coins first, then balance.
    // The fee recycles into the payout fund (no owner commission).
    const feeCents = tradeFeeCents(trade, sender, u);
    const offerCentsTotal = trade.offer.cents + (trade.offer.coins || 0) * 10;
    const requestCentsTotal = trade.request.cents + (trade.request.coins || 0) * 10;
    const feeFromOffer = Math.min(feeCents, offerCentsTotal);
    const feeFromBalance = feeCents - feeFromOffer;
    if (u.balanceCents - requestCentsTotal < feeFromBalance)
      return sendJson(res, 400, { error: `🤝 This trade has a ${tradeFeePct()}% fee of ${coinLabel(feeCents)} and you can't cover it right now. Earn a bit more, or decline the offer.` });
    // Atomic swap.
    sender.trees = sender.trees.filter(t => !trade.offer.treeIds.includes(t.id));
    u.trees = u.trees.filter(t => !trade.request.treeIds.includes(t.id));
    for (const tree of offerTrees) { delete tree.lockedTradeId; u.trees.push(tree); }
    for (const tree of requestTrees) { delete tree.lockedTradeId; sender.trees.push(tree); }
    u.balanceCents += (offerCentsTotal - feeFromOffer) - requestCentsTotal - feeFromBalance;
    sender.balanceCents += requestCentsTotal;
    trade.feeCents = feeCents;
    trade.valueCents = tradeValueCents(trade);
    for (const t of [...trade.offerTrees, ...trade.requestTrees])
      if (t.species && speciesById[t.species]) t.priceCents = marketPriceCents(t.species);
    trade.status = 'completed';
    trade.resolvedAt = now();
    // 📈 Market: completed trades push each species toward its trade-implied
    // value (opposite side's value per tree). Owner trades never move
    // prices; repeat trades between the same pair are dampened (wash trades).
    if (!sender.isOwner && !u.isOwner) {
      const pairKey = [trade.fromKey, trade.toKey].sort().join('|');
      const recentPair = db.trades.filter(t => t !== trade && t.status === 'completed'
        && t.resolvedAt > now() - DAY
        && [t.fromKey, t.toKey].sort().join('|') === pairKey).length;
      const dampen = Math.max(0.2, 1 / (1 + recentPair));
      const offerSideV = sideValueCents(trade.offer, trade.offerTrees);
      const requestSideV = sideValueCents(trade.request, trade.requestTrees);
      const moveSide = (snapshots, oppositeValue) => {
        if (!snapshots.length) return;
        const bySpecies = {};
        for (const t of snapshots) bySpecies[t.species] = (bySpecies[t.species] || 0) + 1;
        for (const [speciesId, count] of Object.entries(bySpecies)) {
          if (!speciesById[speciesId]) continue;
          const market = marketPriceCents(speciesId);
          let pct;
          if (oppositeValue > 0) {
            const implied = oppositeValue / snapshots.length;
            pct = (implied - market) / market * 10; // 10% of the gap, capped ±5%
          } else {
            pct = 1; // gift: small volume bump, never a crash
          }
          moveMarket(speciesId, pct * dampen, 'trade', count,
            Math.round((oppositeValue || market * snapshots.length) * count / snapshots.length),
            `${sender.username} ⇄ ${u.username}`);
        }
      };
      moveSide(trade.offerTrees, requestSideV);
      moveSide(trade.requestTrees, offerSideV);
    }
    if (feeCents > 0) {
      db.vault.payoutPoolCents += feeCents; // fee recycles to players via the payout fund
      db.commission.ledger.push({
        username: u.username, type: 'trade-fee',
        tree: `Trade fee ${tradeFeePct()}%: ${sender.username} ⇄ ${u.username}`,
        amountCents: tradeValueCents(trade), commissionCents: feeCents, at: now(),
      });
    }
    const summarize = (side, trees) => [
      (side.cents + (side.coins || 0) * 10) ? coinLabel(side.cents + (side.coins || 0) * 10) : null,
      ...trees.map(t => `${t.emoji} ${t.name}`),
    ].filter(Boolean).join(' + ') || 'nothing (gift)';
    db.commission.ledger.push({
      username: sender.username, type: 'trade',
      tree: `Trade with ${u.username}: gave ${summarize(trade.offer, trade.offerTrees)} ⇄ got ${summarize(trade.request, trade.requestTrees)}`,
      amountCents: tradeValueCents(trade), commissionCents: 0, at: now(),
    });
    db.commission.ledger.push({
      username: u.username, type: 'trade',
      tree: `Trade with ${sender.username}: gave ${summarize(trade.request, trade.requestTrees)} ⇄ got ${summarize(trade.offer, trade.offerTrees)}`,
      amountCents: tradeValueCents(trade), commissionCents: 0, at: now(),
    });
    recordDaily(u, 'trades', 1); recordDaily(sender, 'trades', 1);
    await save();
    const state = publicState(sess);
    state.tradeMessage = `🤝 Trade complete with ${sender.username}!` +
      (feeCents > 0 ? ` (${tradeFeePct()}% fee ${coinLabel(feeCents)})` : '');
    sendJson(res, 200, state);
  },

  'POST /api/trades/cancel': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    expireTrades();
    const { id } = await readBody(req);
    ensureTrades();
    const trade = db.trades.find(t => t.id === id);
    if (!trade) return sendJson(res, 404, { error: 'Trade not found.' });
    if (trade.fromKey !== sess.key)
      return sendJson(res, 403, { error: 'Only the sender can cancel this offer.' });
    if (trade.status !== 'pending')
      return sendJson(res, 400, { error: 'This offer is no longer pending.' });
    resolveTrade(trade, 'cancelled'); // full escrow refund/unlock
    await save();
    const state = publicState(sess);
    state.tradeMessage = '🤝 Offer cancelled — everything was returned to you.';
    sendJson(res, 200, state);
  },

  'POST /api/trades/decline': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    expireTrades();
    const { id } = await readBody(req);
    ensureTrades();
    const trade = db.trades.find(t => t.id === id);
    if (!trade) return sendJson(res, 404, { error: 'Trade not found.' });
    if (trade.toKey !== sess.key)
      return sendJson(res, 403, { error: 'This offer isn\'t for you.' });
    if (trade.status !== 'pending')
      return sendJson(res, 400, { error: 'This offer is no longer pending.' });
    resolveTrade(trade, 'declined'); // sender escrow refunded/unlocked
    await save();
    const state = publicState(sess);
    state.tradeMessage = `🤝 Offer from ${trade.from} declined — their side was returned.`;
    sendJson(res, 200, state);
  },


  // ---------- 📋 limit orders ----------
  'POST /api/limit-orders/create': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const u = sess.user;
    if (!tradeAgeOk(u))
      return sendJson(res, 400, { error: '📋 Limit orders unlock 24 hours after you join — hang tight! 🌱' });
    const body = await readBody(req);
    if (rejectIfMarketClosed(res)) return; // 🌙 no limit-order placement while closed
    ensureLimitOrders();
    processLimitOrders();
    const openCount = db.limitOrders
      .filter(o => o.status === 'open' && o.userKey === sess.key).length;
    if (openCount >= LIMIT_MAX_OPEN)
      return sendJson(res, 400, { error: `You already have ${LIMIT_MAX_OPEN} open limit orders — close one first.` });
    const side = body.side;
    const limitCents = body.limitCents;
    if (!['buy', 'sell'].includes(side)
        || !Number.isInteger(limitCents) || limitCents <= 0 || limitCents > 100000000)
      return sendJson(res, 400, { error: 'Check the limit price — a whole amount of coins above 0.' });
    const at = now();
    let order;
    if (side === 'buy') {
      const sp = shopSpecies().find(s => s.id === body.species);
      if (!sp) {
        if (isExcludedSpecies(body.species))
          return sendJson(res, 400, { error: notTradeableMsg(body.species) });
        if (isSeasonalSpecies(body.species))
          return sendJson(res, 400, { error: '🎄 Seasonal trees are in the shop during December only.' });
        return sendJson(res, 400, { error: 'Buy limits are for shop trees only.' });
      }
      const qty = body.qty === undefined ? 1 : body.qty;
      if (!Number.isInteger(qty) || qty < 1 || qty > LIMIT_MAX_QTY)
        return sendJson(res, 400, { error: `Quantity must be 1–${LIMIT_MAX_QTY}.` });
      ensureLand(u);
      if (u.trees.length + qty > u.landCapacity)
        return sendJson(res, 400, { error: LAND_FULL_MSG, landFull: true });
      const escrowCents = limitCents * qty;
      if (u.balanceCents < escrowCents)
        return sendJson(res, 400, { error: `Not enough coins — needs ${coinLabel(escrowCents)} held (limit × qty).` });
      u.balanceCents -= escrowCents;
      order = {
        id: db.nextLimitOrderId++, userKey: sess.key, username: u.username,
        side, species: sp.id, qty, treeId: null, treeSnapshot: null,
        limitCents, escrowCents, status: 'open',
        createdAt: at, expiresAt: limitOrderExpiryAt(), resolvedAt: null,
      };
    } else {
      const tree = u.trees.find(t => t.id === body.treeId);
      if (!tree) return sendJson(res, 404, { error: 'Tree not found.' });
      if (isExcludedSpecies(tree.species))
        return sendJson(res, 400, { error: notTradeableMsg(tree.species) });
      if (treeLocked(tree))
        return sendJson(res, 400, { error: `🔒 Your ${speciesById[tree.species].name} is already locked in a trade or limit order.` });
      order = {
        id: db.nextLimitOrderId++, userKey: sess.key, username: u.username,
        side, species: tree.species, qty: 1, treeId: tree.id,
        treeSnapshot: treeSnapshot(tree, u, at),
        limitCents, escrowCents: 0, status: 'open',
        createdAt: at, expiresAt: limitOrderExpiryAt(), resolvedAt: null,
      };
      tree.lockedLimitOrderId = order.id;
    }
    db.limitOrders.push(order);
    recordDaily(u, 'limitOrders', 1); recordDaily(u, 'marketVisits', 1);
    processLimitOrders(); // fills immediately if the target is already met
    await save();
    const state = publicState(sess);
    const sp = speciesById[order.species];
    state.limitOrderMessage = order.status === 'filled'
      ? (side === 'buy'
          ? `📋 Buy limit filled instantly: ${order.qty}× ${sp.emoji} ${sp.name} @ ${coinLabel(order.fillPriceCents)}!`
          : `📋 Sell limit filled instantly: ${sp.emoji} ${sp.name} sold back for ${coinLabel(order.payoutCents)}!`)
      : (side === 'buy'
          ? `📋 Buy limit open: ${order.qty}× ${sp.emoji} ${sp.name} at ≤ ${coinLabel(limitCents)} — ⚠️ if price doesn't hit by 9:00 PM PT today, escrow coins go to the payout fund. Close before then for a full refund.`
          : `📋 Sell limit open: ${sp.emoji} ${sp.name} sells back automatically when market ≥ ${coinLabel(limitCents)} (pays half market). Expires at 9:00 PM PT today — tree unlocks if unfilled.`);
    sendJson(res, 200, state);
  },

  'POST /api/limit-orders/cancel': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { id } = await readBody(req);
    ensureLimitOrders();
    processLimitOrders();
    const order = db.limitOrders.find(o => o.id === id);
    if (!order) return sendJson(res, 404, { error: 'Limit order not found.' });
    if (order.userKey !== sess.key)
      return sendJson(res, 403, { error: 'This order isn\'t yours.' });
    if (order.status !== 'open')
      return sendJson(res, 400, { error: 'This order is no longer open.' });
    cancelLimitOrder(order, 'cancelled'); // close: escrow refund / tree unlock
    await save();
    const state = publicState(sess);
    state.limitOrderMessage = '📋 Order closed — coins refunded / tree unlocked.';
    sendJson(res, 200, state);
  },


  // 🔍 Search players by name to add as friends (partial, min 2 chars).
  'POST /api/friends/search': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    sendJson(res, 200, friendSearch(sess.user, sess.key, body.q));
  },

  // 👥 Send a friend request (reverse pending request = instant accept).
  'POST /api/friends/request': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    const toKey = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
    const target = db.users[toKey];
    if (!target) return sendJson(res, 404, { error: 'Player not found.' });
    if (toKey === sess.key) return sendJson(res, 400, { error: "You can't add yourself 😅" });
    ensureFriends();
    if (areFriends(sess.key, toKey))
      return sendJson(res, 400, { error: `You and ${target.username} are already friends 👥` });
    const reverse = db.friendRequests.find(r => r.fromKey === toKey && r.toKey === sess.key);
    if (reverse) {
      db.friendRequests = db.friendRequests.filter(r => r !== reverse);
      db.friendships.push({ aKey: sess.key, bKey: toKey, since: now() });
      await save();
      const state = publicState(sess);
      state.friendMessage = `👥 You and ${target.username} are now friends!`;
      return sendJson(res, 200, state);
    }
    if (db.friendRequests.some(r => r.fromKey === sess.key && r.toKey === toKey))
      return sendJson(res, 400, { error: `Request to ${target.username} already sent ⏳` });
    db.friendRequests.push({ id: db.nextFriendRequestId++, fromKey: sess.key, toKey, at: now() });
    await save();
    const state = publicState(sess);
    state.friendMessage = `👥 Friend request sent to ${target.username}!`;
    sendJson(res, 200, state);
  },

  'POST /api/friends/accept': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    ensureFriends();
    const fromKey = typeof body.from === 'string' ? body.from.trim().toLowerCase() : '';
    const reqRec = db.friendRequests.find(r => r.toKey === sess.key
      && (r.id === body.id || (fromKey && r.fromKey === fromKey)));
    if (!reqRec) return sendJson(res, 404, { error: 'Friend request not found.' });
    db.friendRequests = db.friendRequests.filter(r =>
      !((r.fromKey === reqRec.fromKey && r.toKey === sess.key)
        || (r.fromKey === sess.key && r.toKey === reqRec.fromKey)));
    if (!areFriends(sess.key, reqRec.fromKey))
      db.friendships.push({ aKey: sess.key, bKey: reqRec.fromKey, since: now() });
    await save();
    const state = publicState(sess);
    const other = db.users[reqRec.fromKey];
    state.friendMessage = `👥 You and ${other ? other.username : 'them'} are now friends!`;
    sendJson(res, 200, state);
  },

  'POST /api/friends/decline': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    ensureFriends();
    const fromKey = typeof body.from === 'string' ? body.from.trim().toLowerCase() : '';
    const before = db.friendRequests.length;
    db.friendRequests = db.friendRequests.filter(r => !(r.toKey === sess.key
      && (r.id === body.id || (fromKey && r.fromKey === fromKey))));
    if (db.friendRequests.length === before)
      return sendJson(res, 404, { error: 'Friend request not found.' });
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/friends/cancel': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    ensureFriends();
    const toKey = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
    const before = db.friendRequests.length;
    db.friendRequests = db.friendRequests.filter(r => !(r.fromKey === sess.key
      && (r.id === body.id || (toKey && r.toKey === toKey))));
    if (db.friendRequests.length === before)
      return sendJson(res, 404, { error: 'Friend request not found.' });
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/friends/remove': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    ensureFriends();
    const otherKey = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const before = db.friendships.length;
    db.friendships = db.friendships.filter(f => !(
      (f.aKey === sess.key && f.bKey === otherKey)
      || (f.aKey === otherKey && f.bKey === sess.key)));
    if (db.friendships.length === before)
      return sendJson(res, 404, { error: 'That player is not in your friends.' });
    await save();
    sendJson(res, 200, publicState(sess));
  },

  // 💬 DM a friend (friends only, rate-limited, history capped).
  'POST /api/friends/chat/send': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    const toKey = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
    const target = db.users[toKey];
    if (!target) return sendJson(res, 404, { error: 'Player not found.' });
    if (!areFriends(sess.key, toKey))
      return sendJson(res, 403, { error: 'You can only chat with friends 👥' });
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return sendJson(res, 400, { error: 'Write a message first.' });
    if (text.length > CHAT_MAX_CHARS)
      return sendJson(res, 400, { error: `Message is too long — max ${CHAT_MAX_CHARS} characters.` });
    const thread = chatThread(sess.key, toKey, true);
    const minuteAgo = now() - 60 * 1000;
    const sentRecently = thread.messages.filter(m => m.fromKey === sess.key && m.at > minuteAgo).length
      + Object.values(db.chats).reduce((a, t) => a + (t.messages || [])
          .filter(m => m.fromKey === sess.key && m.at > minuteAgo).length, 0)
      - thread.messages.filter(m => m.fromKey === sess.key && m.at > minuteAgo).length;
    if (sentRecently >= CHAT_RATE_MAX)
      return sendJson(res, 429, { error: 'Slow down a bit 💬 Try again in a minute.' });
    thread.messages.push({ id: db.nextChatId++, fromKey: sess.key, text, at: now(), readBy: [sess.key] });
    recordDaily(sess.user, 'friendMessages', 1);
    if (thread.messages.length > CHAT_HISTORY_CAP)
      thread.messages = thread.messages.slice(-CHAT_HISTORY_CAP);
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/friends/chat/read': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const body = await readBody(req);
    const withKey = typeof body.with === 'string' ? body.with.trim().toLowerCase() : '';
    if (!db.users[withKey]) return sendJson(res, 404, { error: 'Player not found.' });
    if (!areFriends(sess.key, withKey))
      return sendJson(res, 403, { error: 'You can only chat with friends 👥' });
    let changed = false;
    for (const m of chatThread(sess.key, withKey).messages || []) {
      if (m.fromKey === withKey && !(m.readBy || []).includes(sess.key)) {
        m.readBy = [...(m.readBy || []), sess.key];
        changed = true;
      }
    }
    if (changed) await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/message': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first to send a message.' });
    const { text } = await readBody(req);
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) return sendJson(res, 400, { error: 'Write a message first.' });
    if (clean.length > MESSAGE_MAX_CHARS)
      return sendJson(res, 400, { error: `Message is too long — max ${MESSAGE_MAX_CHARS} characters.` });
    ensureMessages();
    const dayAgo = now() - 24 * HOUR;
    const sentToday = db.messages.filter(m =>
      m.username.toLowerCase() === sess.user.username.toLowerCase() && m.at > dayAgo).length;
    if (sentToday >= MESSAGE_DAILY_LIMIT)
      return sendJson(res, 429, { error: `You've reached the limit of ${MESSAGE_DAILY_LIMIT} messages per day. Try again tomorrow.` });
    db.messages.push({
      id: db.nextMessageId++, username: sess.user.username,
      text: clean, at: now(), read: false,
    });
    await save();
    const state = publicState(sess);
    state.messageSent = true;
    sendJson(res, 200, state);
  },

  'POST /api/owner/message/read': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const { id } = await readBody(req);
    ensureMessages();
    const msg = db.messages.find(m => m.id === id);
    if (!msg) return sendJson(res, 404, { error: 'Message not found.' });
    msg.read = true;
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/owner/message/delete': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const { id } = await readBody(req);
    ensureMessages();
    const idx = db.messages.findIndex(m => m.id === id);
    if (idx < 0) return sendJson(res, 404, { error: 'Message not found.' });
    db.messages.splice(idx, 1);
    await save();
    sendJson(res, 200, publicState(sess));
  },


  // ---------- ❤️ Supporter shop (💎 Golden Leaves, fixed-price items) ----------
  'POST /api/support/checkout': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    if (!stripeEnabled())
      return sendJson(res, 503, { error: '💎 Golden Leaves are coming soon — the supporter shop is not open yet.' });
    const { packId } = await readBody(req);
    const pack = leafPackById[packId];
    if (!pack) return sendJson(res, 400, { error: 'Unknown Golden Leaves pack.' });
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
      || (req.socket.encrypted ? 'https' : 'http');
    const base = (process.env.PUBLIC_BASE_URL || `${proto}://${req.headers.host || 'localhost'}`).replace(/\/+$/, '');
    const form = new URLSearchParams({
      mode: 'payment',
      success_url: `${base}/?support=success`,
      cancel_url: `${base}/?support=cancelled`,
      client_reference_id: sess.key,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': String(pack.amountCents),
      'line_items[0][price_data][product_data][name]': `💎 ${pack.label} — Buy a Tree supporter shop`,
      'line_items[0][price_data][product_data][description]':
        'Virtual items only. No cash value, cannot be converted to coins.',
      'metadata[userKey]': sess.key,
      'metadata[username]': sess.user.username,
      'metadata[packId]': pack.id,
      'metadata[leaves]': String(pack.leaves),
    });
    let stripeRes, data;
    try {
      stripeRes = await fetch(`${STRIPE_API_BASE}/v1/checkout/sessions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      data = await stripeRes.json().catch(() => ({}));
    } catch {
      return sendJson(res, 502, { error: 'Could not reach the payment provider. Try again in a minute.' });
    }
    if (!stripeRes.ok || !data.url) {
      console.error('stripe checkout failed:', stripeRes.status, data && data.error && data.error.message);
      return sendJson(res, 502, { error: 'Could not start checkout. Try again in a minute.' });
    }
    sendJson(res, 200, { url: data.url, sessionId: data.id || null });
  },

  // Stripe calls this server-to-server; signature-verified, idempotent by
  // checkout session id (Stripe retries webhooks — credit exactly once).
  'POST /api/stripe/webhook': async (req, res) => {
    const raw = await readRawBody(req);
    if (!verifyStripeSignature(raw, req.headers['stripe-signature']))
      return sendJson(res, 400, { error: 'Invalid signature.' });
    let event;
    try { event = JSON.parse(raw.toString('utf8')); }
    catch { return sendJson(res, 400, { error: 'Bad payload.' }); }
    if (event.type === 'checkout.session.completed'
        || event.type === 'checkout.session.async_payment_succeeded') {
      const session = (event.data && event.data.object) || {};
      const paid = session.payment_status === 'paid'
        || session.payment_status === 'no_payment_required'
        || event.type === 'checkout.session.async_payment_succeeded';
      const meta = session.metadata || {};
      const pack = leafPackById[meta.packId];
      const user = db.users[meta.userKey] || db.users[session.client_reference_id];
      // Leaves come from OUR pack catalog, never from the payload amount.
      if (paid && pack && user && session.id) {
        if (!db.stripeSessions || typeof db.stripeSessions !== 'object') db.stripeSessions = {};
        if (!db.stripeSessions[session.id]) {
          db.stripeSessions[session.id] = {
            userKey: meta.userKey || session.client_reference_id,
            packId: pack.id, leaves: pack.leaves,
            amountCents: pack.amountCents, at: now(),
          };
          ensureCosmetics(user);
          user.goldenLeaves += pack.leaves;
          recordPurchase(user, {
            kind: 'pack', label: pack.label, leavesDelta: pack.leaves,
            amountCents: pack.amountCents, sessionId: session.id,
          });
          db.commission.ledger.push({
            username: user.username, type: 'supporter-pack',
            tree: `💎 ${pack.label} ($${(pack.amountCents / 100).toFixed(2)})`,
            amountCents: 0, commissionCents: 0, at: now(),
          });
          await save();
        }
      }
    }
    sendJson(res, 200, { received: true });
  },


  // 🌱 Buy more land: +6/+12/+24 plots, price scales +25% per purchase.
  // Coins recycle into the payout fund like other game spending.
  'POST /api/land/buy': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { plots } = await readBody(req);
    const exp = LAND_EXPANSIONS.find(e => e.plots === plots);
    if (!exp) return sendJson(res, 400, { error: 'Pick a land expansion: +6, +12 or +24 plots.' });
    const u = sess.user;
    ensureLand(u);
    const priceCoins = landPriceCoins(exp.baseCoins, u.landPurchases);
    const priceCents = priceCoins * 10;
    if (u.balanceCents < priceCents)
      return sendJson(res, 400, { error: `Not enough coins — that land costs 🪙 ${priceCoins.toLocaleString('en-US')}.` });
    u.balanceCents -= priceCents;
    u.landCapacity += exp.plots;
    u.landPurchases += 1;
    recordCommission(u, 'land', `🌱 Land +${exp.plots} plots (now ${u.landCapacity})`, priceCents);
    fundPoolFromRevenue(u, `Land +${exp.plots} plots`, priceCents);
    await save();
    const state = publicState(sess);
    state.landMessage = `🌱 Land expanded! +${exp.plots} plots — you now have ${u.landCapacity} plots.`;
    sendJson(res, 200, state);
  },

  'POST /api/support/buy-cosmetic': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { itemId } = await readBody(req);
    const item = cosmeticItemById[itemId];
    if (!item) return sendJson(res, 400, { error: 'Unknown cosmetic.' });
    const u = sess.user;
    ensureCosmetics(u);
    if (u.cosmetics.owned.includes(item.id))
      return sendJson(res, 400, { error: 'You already own that cosmetic.' });
    if (item.kind === 'tree' && landFull(u))
      return sendJson(res, 400, { error: LAND_FULL_MSG, landFull: true });
    if (u.goldenLeaves < item.priceLeaves)
      return sendJson(res, 400, { error: `Not enough Golden Leaves — you need 💎 ${item.priceLeaves.toLocaleString('en-US')}.` });
    u.goldenLeaves -= item.priceLeaves;
    u.cosmetics.owned.push(item.id);
    // Auto-equip what was just bought (trees plant themselves).
    if (item.kind === 'badge') u.cosmetics.equipped.badge = true;
    if (item.kind === 'frame') u.cosmetics.equipped.frame = item.id;
    if (item.kind === 'skin') u.cosmetics.equipped.skin = item.id;
    if (item.kind === 'tree') u.trees.push(newTree(item.species));
    recordPurchase(u, {
      kind: 'cosmetic', label: `${item.emoji} ${item.name}`,
      leavesDelta: -item.priceLeaves, itemId: item.id,
    });
    await save();
    const state = publicState(sess);
    state.supportMessage = `✅ ${item.emoji} ${item.name} is yours!`;
    sendJson(res, 200, state);
  },

  // 💎 Premium yield trees: leaves-only, repeatable, bound on planting.
  // No market-hours gate (not a market buy) and no coin price ever.
  'POST /api/support/buy-premium-tree': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { itemId } = await readBody(req);
    const item = premiumTreeItemById[itemId];
    if (!item) return sendJson(res, 400, { error: 'Unknown Golden Leaves tree.' });
    const u = sess.user;
    ensureCosmetics(u);
    if (landFull(u)) return sendJson(res, 400, { error: LAND_FULL_MSG, landFull: true });
    if (u.goldenLeaves < item.priceLeaves)
      return sendJson(res, 400, { error: `Not enough Golden Leaves — you need 💎 ${item.priceLeaves.toLocaleString('en-US')}.` });
    u.goldenLeaves -= item.priceLeaves;
    recordDaily(u, 'treesBought', 1);
    const tree = newTree(item.species);
    u.trees.push(tree);
    recordPurchase(u, {
      kind: 'premium-tree', label: `${item.emoji} ${item.name}`,
      leavesDelta: -item.priceLeaves, itemId: item.id, treeId: tree.id,
    });
    db.commission.ledger.push({
      username: u.username, type: 'supporter-tree',
      tree: `💎 ${item.emoji} ${item.name} (${item.priceLeaves.toLocaleString('en-US')} leaves, ${item.coinsPerHour}/hr, ${item.lifespanDays} days)`,
      amountCents: 0, commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.supportMessage = `✅ ${item.emoji} ${item.name} planted! ${item.coinsPerHour} coins/hr for ${item.lifespanDays} days 💎`;
    sendJson(res, 200, state);
  },

  'POST /api/support/equip': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess) return sendJson(res, 401, { error: 'Log in first.' });
    const { itemId } = await readBody(req);
    const item = cosmeticItemById[itemId];
    if (!item || item.kind === 'tree')
      return sendJson(res, 400, { error: 'That cosmetic can\'t be equipped.' });
    const u = sess.user;
    ensureCosmetics(u);
    if (!u.cosmetics.owned.includes(item.id))
      return sendJson(res, 400, { error: 'You don\'t own that cosmetic yet.' });
    const eq = u.cosmetics.equipped;
    if (item.kind === 'badge') eq.badge = !eq.badge;
    else eq[item.kind] = eq[item.kind] === item.id ? null : item.id; // tap again to unequip
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/owner/vault/move': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const body = await readBody(req);
    const { direction } = body;
    if (!['pool-to-profit', 'profit-to-pool', 'balance-to-pool', 'profit-to-balance'].includes(direction))
      return sendJson(res, 400, { error: 'Unknown move direction.' });
    // balance-to-pool defaults to the owner's entire balance when no
    // amount is given; every other move needs an explicit amount.
    let amountCents = body.amountCents;
    if (direction === 'balance-to-pool' && (amountCents === undefined || amountCents === null))
      amountCents = Math.max(0, Math.floor(sess.user.balanceCents || 0));
    if (!Number.isInteger(amountCents) || amountCents <= 0)
      return sendJson(res, 400, { error: 'Enter an amount of coins above 0.' });
    let ledgerType = 'vault-move';
    let ledgerLabel;
    if (direction === 'pool-to-profit') {
      return sendJson(res, 400, { error: 'The payout fund belongs to players now — it only pays sell-backs.' });
    } else if (direction === 'profit-to-pool') {
      if (db.vault.profitCents < amountCents)
        return sendJson(res, 400, { error: 'Not enough in your profit.' });
      db.vault.profitCents -= amountCents;
      db.vault.payoutPoolCents += amountCents;
      ledgerLabel = 'My profit → Payout pool';
    } else if (direction === 'balance-to-pool') {
      if (sess.user.balanceCents < amountCents)
        return sendJson(res, 400, { error: 'Not enough in your balance.' });
      sess.user.balanceCents -= amountCents;
      db.vault.payoutPoolCents += amountCents;
      db.vault.seedFundingCents = (db.vault.seedFundingCents || 0) + amountCents;
      ledgerType = 'seed-funding';
      ledgerLabel = 'Owner balance → Payout pool (seed money)';
    } else { // profit-to-balance
      if (db.vault.profitCents < amountCents)
        return sendJson(res, 400, { error: 'Not enough in your profit.' });
      db.vault.profitCents -= amountCents;
      sess.user.balanceCents += amountCents;
      ledgerLabel = 'My profit → Owner balance';
    }
    db.commission.ledger.push({
      username: sess.user.username, type: ledgerType,
      tree: ledgerLabel,
      amountCents, commissionCents: 0, at: now(),
    });
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/owner/vault/settings': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const body = await readBody(req);
    if (body.tradeFeePct !== undefined) {
      if (typeof body.tradeFeePct !== 'number' || body.tradeFeePct < 0 || body.tradeFeePct > 50)
        return sendJson(res, 400, { error: 'Trade fee must be between 0 and 50%.' });
      db.settings.tradeFeePct = body.tradeFeePct;
    }
    if (body.marketPaused !== undefined) db.settings.marketPaused = !!body.marketPaused;
    if (body.marketBotsEnabled !== undefined) db.settings.marketBotsEnabled = !!body.marketBotsEnabled;
    if (body.treeLifespanDays !== undefined) {
      if (typeof body.treeLifespanDays !== 'number' || body.treeLifespanDays <= 0 || body.treeLifespanDays > 365)
        return sendJson(res, 400, { error: 'Tree lifespan must be between 0 and 365 days.' });
      db.settings.treeLifespanDays = body.treeLifespanDays;
    }
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/owner/rate': async (req, res) =>
    sendJson(res, 410, { error: 'No commission anymore — the game runs player-to-player.' }),

  // 👑 Owner tools: give coins / spawn trees (self or any player), top up
  // the payout fund, reset market prices. Owner never needs to buy trees.
  'POST /api/owner/grant': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const body = await readBody(req);
    const target = body.username
      ? Object.values(db.users).find(u => usernameMatches(u.username, body.username))
      : sess.user;
    if (!target) return sendJson(res, 404, { error: 'Player not found.' });
    const coins = Number(body.coins) || 0;
    if (!Number.isFinite(coins) || coins < 0 || coins > 100000000)
      return sendJson(res, 400, { error: 'Enter a coin amount.' });
    const leaves = body.leaves === undefined ? 0 : Number(body.leaves);
    if (!Number.isInteger(leaves) || leaves < 0 || leaves > 1000000)
      return sendJson(res, 400, { error: 'Enter a Golden Leaves amount.' });
    const landPlots = body.landPlots === undefined ? 0 : Number(body.landPlots);
    if (!Number.isInteger(landPlots) || landPlots < 0 || landPlots > 10000)
      return sendJson(res, 400, { error: 'Enter a land plots amount.' });
    let tree = null;
    if (body.species) {
      if (!speciesById[body.species]) return sendJson(res, 400, { error: 'Unknown tree.' });
      tree = newTree(body.species);
      target.trees.push(tree);
      if (body.species === 'golden-mango') { target.stats = statsOf(target); target.stats.goldenMango += 1; }
    }
    if (landPlots > 0) { ensureLand(target); target.landCapacity += landPlots; }
    if (coins > 0) addCoins(target, coins);
    if (leaves > 0) grantLeaves(target, leaves, 'Owner grant');
    if (!tree && coins <= 0 && leaves <= 0 && landPlots <= 0) return sendJson(res, 400, { error: 'Pick coins, Golden Leaves, land and/or a tree to give.' });
    db.commission.ledger.push({
      username: target.username, type: 'grant',
      tree: `Owner gave ${[coins > 0 ? coinLabel(coins * 10) : null, leaves > 0 ? '💎 ' + leaves.toLocaleString('en-US') + ' Golden Leaves' : null, landPlots > 0 ? '🌱 +' + landPlots + ' land plots' : null, tree ? speciesById[tree.species].emoji + ' ' + speciesById[tree.species].name : null].filter(Boolean).join(' + ')}`,
      amountCents: Math.round(coins * 10), commissionCents: 0, at: now(),
    });
    await save();
    const state = publicState(sess);
    state.ownerGrantMessage = `✅ Gave ${target.username} ${[coins > 0 ? coinLabel(coins * 10) : null, leaves > 0 ? '💎 ' + leaves.toLocaleString('en-US') + ' Golden Leaves' : null, landPlots > 0 ? '🌱 +' + landPlots + ' land plots' : null, tree ? speciesById[tree.species].name : null].filter(Boolean).join(' + ')}`;
    sendJson(res, 200, state);
  },

  'POST /api/owner/pool/topup': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    const { coins } = await readBody(req);
    if (!Number.isFinite(coins) || coins <= 0 || coins > 100000000)
      return sendJson(res, 400, { error: 'Enter a coin amount above 0.' });
    db.vault.payoutPoolCents += Math.round(coins * 10);
    db.vault.seedFundingCents = (db.vault.seedFundingCents || 0) + Math.round(coins * 10);
    db.commission.ledger.push({
      username: sess.user.username, type: 'seed-funding',
      tree: `Owner topped up payout fund ${coinLabel(coins * 10)}`,
      amountCents: Math.round(coins * 10), commissionCents: 0, at: now(),
    });
    await save();
    sendJson(res, 200, publicState(sess));
  },

  'POST /api/owner/market/reset': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    ensureMarket();
    for (const sp of ALL_SPECIES) {
      const m = db.market.species[sp.id];
      m.priceCents = sp.priceCents;
      pushMarketHistory(m, { kind: 'reset' });
    }
    db.commission.ledger.push({
      username: sess.user.username, type: 'vault-move',
      tree: 'Market prices reset to base', amountCents: 0, commissionCents: 0, at: now(),
    });
    await save();
    sendJson(res, 200, publicState(sess));
  },

  // 📰 Owner: fire a market news event right now (random species/headline).
  'POST /api/owner/market/event': async (req, res) => {
    const sess = sessionUser(req);
    if (!sess || !sess.user.isOwner) return sendJson(res, 403, { error: 'Owner only.' });
    if (rejectIfMarketClosed(res)) return;
    const body = await readBody(req).catch(() => ({}));
    const item = triggerMarketNews(marketNow(), body || {});
    scheduleNextNews(marketNow());
    await save();
    const state = publicState(sess);
    const sp = speciesById[item.speciesId];
    state.ownerMarketMessage = `📰 News fired: ${sp.emoji} ${sp.name} ${item.pct > 0 ? '+' : ''}${item.pct}%`;
    sendJson(res, 200, state);
  },
};

const server = http.createServer(async (req, res) => {
  try {
    res._gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' && req.method === 'GET') {
      if (!indexCache) {
        try { loadIndex(); }
        catch { res.writeHead(500); return res.end('index.html missing'); }
      }
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        // no-store (not just no-cache): installed PWAs must always fetch
        // the fresh shell after a deploy, never a stored copy.
        'Cache-Control': 'no-store, must-revalidate',
        'ETag': indexCache.etag,
      };
      if (req.headers['if-none-match'] === indexCache.etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      if (res._gzip) {
        headers['Content-Encoding'] = 'gzip';
        res.writeHead(200, headers);
        return res.end(indexCache.gz);
      }
      res.writeHead(200, headers);
      return res.end(indexCache.html);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') &&
        serveStatic(req, res, url.pathname)) return;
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
    if (normalizeState()) await save(); // vault/tree-lifespan migration, no reset
    await applyOneTimeGrants();
    await applyOwnerSeedFunding();
  } catch (err) {
    // Never start empty over existing data: exit so the host restarts us.
    console.error('Failed to load game state:', err.message);
    process.exit(1);
  }
  server.listen(PORT, () => console.log(
    `Buy a Tree running on port ${PORT}, storage: ${USE_REDIS ? 'Upstash Redis' : DATA_FILE}`));
})();
