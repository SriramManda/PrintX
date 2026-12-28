# PrintX Central Relay (Cloudflare Workers + D1, Free & Zero Cold Start)

Free, always-on edge alternative to Render's free tier (~0 ms cold start, persistent SQLite via D1, zero credit card required for D1 chunked mode up to 10 MB/file).

Matches every endpoint of `relay-server/server.py`, so any PrintX shop can switch to it simply by pasting the deployed `https://...workers.dev` URL into **4G / 5G Relay URL** (or updating `central_relay_url` in `qr-drop/server.py`).

## Quick Deploy (3 Commands)

Requires Node.js on any machine:

```bash
cd relay-cloudflare
npx wrangler login
npx wrangler d1 create printx-relay
# Copy the returned database_id into wrangler.toml
npx wrangler d1 execute printx-relay --remote --file=./schema.sql
npx wrangler deploy
```

## Optional: 25 MB Uploads with Free R2

To raise the file limit from 10 MB (D1 chunks) to 25 MB (R2 object storage):

```bash
npx wrangler r2 bucket create printx-relay-uploads
```

Uncomment the `[[r2_buckets]]` block in `wrangler.toml` and run `npx wrangler deploy`.

## Free Limits

* Workers Free: 100,000 requests/day, zero sleep delay.
* D1 Free: 5 GB storage, 5 million reads/day, 100,000 writes/day.
* R2 Free (optional): 10 GB storage/month, zero egress fees.
