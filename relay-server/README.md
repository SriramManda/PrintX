# PrintX Central Relay Server

Zero setup multi shop 4G/5G QR Drop relay for PrintX. Deploy this once (on Render, Railway, Fly.io, or any VPS with HTTPS) so every cyber cafe owner only has to install PrintX and grant printer permission.

## How It Works

1. Each installed PrintX app automatically generates a unique `shop_id` and secret `shop_key` (stored locally in SQLite).
2. PrintX registers outbound with this relay (`POST /api/shop/register`) using its hashed secret key.
3. Customers scan `https://<your-relay>/scan?shop=<shop_id>` from any phone on 4G, 5G, or Wi-Fi and upload PDF, DOC, DOCX, JPG, PNG, WEBP, or TXT files with print settings.
4. The shop's PrintX app pulls queued jobs (`GET /api/shop/pull`), downloads each file locally (`GET /api/shop/jobs/<id>/file`), and acknowledges receipt (`POST /api/shop/jobs/<id>/ack`).
5. The relay immediately deletes the temporary file for privacy and keeps only lightweight job status metadata so the customer's phone updates live.

## One Click Cloud Deploy

Use `render.yaml` on Render or `Dockerfile` on Railway / Fly.io. No external database is required for getting started (SQLite WAL handles 10,000+ daily jobs cleanly on a small single instance).
