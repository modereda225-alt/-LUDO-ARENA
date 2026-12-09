# LUDO ARENA

LUDO ARENA is being developed as a four-player online Ludo game, while retaining the local four-player mode.

## Current online beta foundation
- Four-player ranked matchmaking using Socket.IO.
- Server-generated dice rolls and server-validated turns and moves.
- Captures, safe squares, home lanes, exact finish roll, and match winner validation.
- A basic rating change after a completed match (+24 winner / -8 each other player).
- A live leaderboard endpoint at `/api/leaderboard`.
- The browser keeps a guest identifier locally so a player can retain the same guest identity in that browser.

## Important release limitation
**This is not yet a production global ranking system.** Accounts and ratings currently live in server memory and reset when the server restarts. Guest IDs are not verified identities and can be changed. The leaderboard is therefore a development/beta leaderboard, not a durable cross-device world ranking. Before public launch, connect persistent storage and real account authentication (for example, a managed PostgreSQL/Supabase project), add reconnect handling, anti-abuse/rate limits, and run multi-device tests.

## Run locally
Requires Node.js 20 or newer.

```bash
npm install
npm start
```

Open `http://localhost:3000`. The local game remains on the home page; ranked online play is at `/online.html`.

## Health check
- `GET /health`
- `GET /api/leaderboard`
