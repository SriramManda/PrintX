# PrintX QR Drop

Local drop to shop printing module for PrintX. Each shop automatically receives a unique Shop ID and downloadable QR code. Customers scan the QR code on their phone browser, upload a PDF, DOC, DOCX, image, or text file, select print options, and notify the owner directly with the exact total cost.

## Final Workflow

1. On first run, the server generates a unique persistent `shop_id` (for example `PX-1GWLC8`) stored in SQLite (`qr_settings`).
2. The owner kiosk (`/`) displays the QR code encoding `?shop=<shop_id>`, provides **Download QR PNG** (`/api/qr/download`), and lets the owner rotate or revoke old QR codes with **Generate New Unique QR ID** (`/api/qr/regenerate`).
3. Customers scan the QR code to open `/scan?shop=<shop_id>` in their phone browser. Uploads are validated against `shop_id` (mismatched or revoked codes return HTTP `403`).
4. When a job arrives, the owner hears a chime, sees an alert banner and desktop notification, and gets a **Final Confirmation Popup** showing the token, customer details, print specs, total cost, and payment method (`UPI`, `Cash`, or `Pending`).
5. Clicking **Approve and Print Now** atomically writes `payment_status`, `payment_method`, `amount_paid`, and `approved_at` into both `qr_jobs` and `print_jobs` inside SQLite and pushes the job into a single consumer **FIFO print queue worker**.
6. Uploaded files older than 24 hours are automatically removed on startup to protect privacy and bound disk usage.

## Protocols

Local shop Wi-Fi mode (offline, no internet required):
* Phone to shop PC: HTTP multipart `POST` upload (`25 MB` max, strict extension allowlist).
* Notifications: instant kiosk chime, banner, desktop popup, and customer status polling (upgradable to WebSocket).
* Shop PC to printer: CUPS / IPP (port `631`) on macOS and Linux, Windows Spooler API / WMI on Windows, or RAW TCP (port `9100`).

Mobile data mode (4G or 5G future relay):
* Phone to relay: `HTTPS` (TLS 1.3) with signed upload URLs.
* Temporary files: object storage (Cloudflare R2 or S3) with 24 hour auto delete.
* Relay to shop PC: outbound `WSS` (Secure WebSocket) with no router port forwarding.

## System Load and Scale (1,000+ Users per Day)

* 1,000 jobs across a 12 hour day is ~83 jobs/hour (~1.4 jobs/minute). Even a 10x rush is ~14 jobs/minute (~0.25 req/sec).
* At ~2 MB average file size, daily transfer is ~2 GB/day. Automatic 24 hour cleanup keeps active storage around 2 to 4 GB.
* **Single shop:** SQLite in WAL mode handles 1,000+ jobs/day with sub millisecond writes (100,000+ rows/year easily).
* **Multi shop relay:** One small server (2 vCPU, 2 GB RAM) with PostgreSQL and R2/S3 storage handles 10,000+ jobs/day.

## Setup and Run

Compile the offline QR generator on macOS:

```bash
swiftc -O make_qr.swift -framework CoreImage -framework ImageIO -framework UniformTypeIdentifiers -o make_qr
```

Start the server:

```bash
python3 server.py
```

Open `http://localhost:8095/` on the shop laptop. Phones on the same Wi-Fi network scan the QR code to open `http://<LAN_IP>:8095/scan?shop=<SHOP_ID>`.
