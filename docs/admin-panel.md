# Admin panel

A separate app on `127.0.0.1:3230` (`ADMIN_PORT` to change), started by `server.js` in production only. It is never mounted on the public API; the only way in is Tailscale Serve plus the admin password.

## Set up once

1. Deploy (migration 034 runs with the deploy).
2. Set the password on the server: `cd ~/back_coins_x && NODE_ENV=production npm run admin:set-password`. Changing it signs out every admin session.
3. Publish it to the tailnet: `tailscale serve --bg --https=8443 http://127.0.0.1:3230`. Port 443 already belongs to another app. Never use `tailscale funnel`, which is public.

## How the controls work

- **Market speed** runs the pricing engine on its own clock (`game/adminSettings.js`). Events, Director windows and history stay on real time. Market time never runs backwards.
- **Prices** are recomputed from checkpoints every batch, so a price change moves the coin's whole pricing anchor, not just `coins.current_price`.
- **Every action** takes the coin locks first, like the market writer, and lands between two batches.
- **Dead coins stay dead**: replacements are matched one-for-one against recorded deaths.
- **`eventCapHighWater`** remembers the largest event cap ever used, so the deploy schema check accepts older events.
- `goldenCoinIds` / `demonCoinIds` appear in `/api/persistent/runtime` only while the admin controls roles. The frontend must support them first: older builds reject unknown fields.
