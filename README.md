# LUDO ARENA

LUDO ARENA is being developed as a four-player online Ludo game, while retaining the local four-player mode.

## Current online beta foundation
- Four-player ranked matchmaking using Socket.IO.
- Server-generated dice rolls and server-validated turns and moves.
- Captures, safe squares, home lanes, exact finish roll, and match winner validation.
- A basic rating change after a completed match (+24 winner / -8 each other player).
- A live leaderboard endpoint at `/api/leaderboard`.
- The browser keeps a guest identifier locally so a player can retain the same guest identity in that browser.

## Persistence and release limitations
- For local development without `DATABASE_URL`, ratings are stored in `data/ratings.json` (or `RATING_STORE_PATH`).
- For hosted deployments, set `DATABASE_URL` to a managed PostgreSQL connection string. The server creates the `ludo_players` table automatically and stores ratings there across restarts. Set `PGSSL=disable` only if your database provider explicitly does not use SSL.
- `/health` reports whether the configured persistence connection initialized and which storage mode is active.
- Guest IDs are not verified identities and can be changed or impersonated. Real account authentication, anti-abuse/rate limits, and multi-device testing are still required before public competitive launch.

**This is still a development/beta foundation, not a production global ranking system.** PostgreSQL support is implemented, but a hosted database must still be provisioned and its `DATABASE_URL` configured before rankings become durable on the live host.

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
