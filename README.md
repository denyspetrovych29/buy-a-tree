# Buy a Tree 🌳

Beta orchard game with real player accounts and automatic owner commission.
Fake money only. Players start with $1,000, buy trees, collect fruit coins
every real hour, and cash out 10 coins = $1. The owner earns 10% commission
on every tree players buy — recorded automatically at purchase time.

Single Node.js app, **standard library only** (no npm dependencies, nothing
to install). Data persists to `data.json` next to `server.js`.

## Run locally

```bash
node server.js
# open http://localhost:3000
```

Optional env vars: `PORT` (default 3000), `OWNER_CODE`, `DATA_FILE`.

## Claim the owner dashboard (do this first!)

1. Open the site, tap **Register**.
2. Pick your username and password.
3. In the **Owner code** field enter your owner code
   (default `ORCHARD-9AF231`, or whatever you set in the `OWNER_CODE` env var).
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
   - `OWNER_CODE` = your secret owner code (pick your own, don't reuse the default)
   - `PORT` is set automatically by Render — don't set it yourself.
5. Deploy. Render gives you a public URL like `https://buy-a-tree.onrender.com`.
   Open it, register your owner account first (above), then send the link to players.

Same recipe works on Railway / Fly.io / any Node host: start command
`node server.js`, set `OWNER_CODE`.

### ⚠️ Persistence warning (important)

The game saves accounts/orchards/commission to a JSON file (`data.json`).
**Free-tier filesystems are usually wiped on every deploy/restart**, which
would erase all players. To keep data permanently on Render:

- Add a **Persistent Disk** to the service (paid plans), mount it e.g. at
  `/data`, and set env var `DATA_FILE=/data/data.json`.
- Or accept resets while it's a beta with friends — just know accounts
  disappear when the service restarts/redeploys. (Free Render services also
  sleep after inactivity and wake on the next visit; fruit keeps growing
  by real clock time either way.)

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
- Owner commission: 10% of every non-owner purchase (owner can change 0–50%
  in the dashboard), pending until the owner grabs it into their balance.

## Security notes

Passwords are hashed with `crypto.scrypt` + per-user salt; sessions are
random tokens in httpOnly cookies; all prices/balances/commission are
computed server-side; usernames are validated and HTML-escaped.
