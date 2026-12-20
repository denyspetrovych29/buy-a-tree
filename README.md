# Buy a Tree 🌳

Beta orchard game with real player accounts and automatic owner commission.
Fake money only. Players start with $1,000, buy trees, collect fruit coins
every real hour, and cash out 10 coins = $1. The owner earns 10% commission
on tree purchases, coin cash-outs, and tree sell-backs — recorded automatically.

Single Node.js app, **standard library only** (no npm dependencies, nothing
to install). Game state persists to **Upstash Redis** when configured
(recommended — survives host restarts/redeploys), otherwise to a local
`data.json` file.

## Run locally

```bash
node server.js
# open http://localhost:3000
```

Optional env vars: `PORT` (default 3000), `OWNER_CODE`, `DATA_FILE`,
`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (see Persistence).

## Claim the owner dashboard (do this first!)

1. Open the site, tap **Register**.
2. Pick your username and password.
3. In the **Owner code** field enter the secret code you set in the
   `OWNER_CODE` env var on your host. Never commit that code to the repo.
4. You're the owner: you get the dashboard with all players, pending
   commission + Grab button, commission by player, and the full ledger.
   Only one owner account can ever be created, so register yours before
   sharing the link. Players register with the owner-code field left blank.

## Deploy on Render (free)

1. Put this folder in a GitHub repo (or use Render's manual deploy / drag-and-drop
   if offered). Files needed: `server.js`, `index.html`, `package.json`.
2. On [render.com](https://render.com): **New → Web Service**, connect the repo.
3. Settings:
   - **Runtime:** Node
   - **Build command:** *(leave empty — nothing to build)*
   - **Start command:** `node server.js`
   - **Instance type:** Free
4. Environment variables:
   - `OWNER_CODE` = your secret owner code (pick your own; there is no default)
   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (see Persistence)
   - `PORT` is set automatically by Render — don't set it yourself.
5. Deploy. Render gives you a public URL like `https://buy-a-tree.onrender.com`.
   Open it, register your owner account first (above), then send the link to players.

Same recipe works on Railway / Fly.io / any Node host: start command
`node server.js`, set `OWNER_CODE`.

### Persistence (important — read before sharing the link)

**Free-tier filesystems are wiped on every deploy/restart.** If the game
saves to a local file, all accounts/orchards/commission disappear whenever
the host restarts the service. The free fix is an external database:

**Upstash Redis (free tier, recommended):**

1. Create a free account at [upstash.com](https://upstash.com) and create a
   **Redis** database (any region; the free plan is plenty for this game).
2. On the database page, copy the **REST URL** and **REST Token**
   (shown under "REST API").
3. On your host (e.g. Render → your service → Environment), set:
   - `UPSTASH_REDIS_REST_URL` = the REST URL (starts with `https://`)
   - `UPSTASH_REDIS_REST_TOKEN` = the REST token
4. Redeploy/restart. The startup log should say `storage: Upstash Redis`.

With those two env vars set, the whole game state lives in Redis under one
key (`buyatree:state`), every change is written before the player gets a
response, and **accounts survive restarts, redeploys, and free-tier
sleep/wake**. If Redis is unreachable at startup the server exits (so the
host restarts it) instead of starting empty over your data.

Without the env vars the game falls back to a local `data.json` file
(override path with `DATA_FILE`) — fine for local development, but on a
free host it will reset. (Alternative on paid plans: attach a persistent
disk and set `DATA_FILE` to a path on it.)

## Game rules

| Tree | Price | Fruit |
|---|---|---|
| 🍎 Apple | $20 | 15 coins/hr |
| 🍑 Peach | $45 | 38 coins/hr |
| 🍇 Grape Vine | $90 | 80 coins/hr |
| 🍊 Orange | $150 | 140 coins/hr |
| 🌰 Pistachio | $320 | 320 coins/hr |
| 🥑 Avocado | $600 | 640 coins/hr |
| 🥭 Golden Mango | $1,200 | 1,400 coins/hr |

- Fruit ripens once per real hour per tree and stacks while you're away. No time-skip.
- Cash out: 10 coins = $1. Sell a tree back for half price.
- Owner commission: 10% of every non-owner tree purchase, coin cash-out, and tree sell-back (owner can change 0–50%
  in the dashboard), pending until the owner grabs it into their balance.

## Security notes

Passwords are hashed with `crypto.scrypt` + per-user salt; sessions are
random tokens in httpOnly cookies; all prices/balances/commission are
computed server-side; usernames are validated and HTML-escaped.
