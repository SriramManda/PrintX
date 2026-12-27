# PrintX QR Drop

Local drop to shop printing module for PrintX. Each shop automatically receives a unique Shop ID and downloadable QR code. Customers scan the QR code on their phone browser, upload a PDF, DOC, DOCX, image, or text file, select print options, and notify the owner directly with the exact total cost.

## Architecture

1. On first run, the server generates a unique persistent `shop_id` (for example `PX-1GWLC8`) and stores it in SQLite (`qr_settings`).
2. The shop kiosk (`/`) displays the QR code encoding `?shop=<shop_id>`, provides a one click **Download QR PNG** button (`/api/qr/download`), and lets the owner rotate or revoke old QR codes with **Generate New Unique QR ID** (`/api/qr/regenerate`).
3. Customers scan the QR code to open `/scan?shop=<shop_id>` in their phone browser (no app install needed). Uploads are validated against `shop_id` (mismatched or revoked QR codes return HTTP `403`).
4. Both the queue (`qr_jobs`) and settings (`qr_settings`) live in the same SQLite database used by PrintX for macOS (`~/Library/Application Support/PrintX/printx.db`), with automatic syncing into `print_jobs`.
5. The owner kiosk plays a sound chime, shows an alert banner, triggers a desktop popup notification with the total cost, offers inline preview for PDF, image, and text files, and dispatches PDF and image jobs to CUPS (`lp`) when a printer is connected.

## Supported Files and Options

Files: PDF, DOC, DOCX, JPG, PNG, WEBP, TXT (up to 25 MB).

Options: copies, color or black and white, one sided or two sided (duplex discount), paper size (`A4`, `A3`, `Letter`, `Legal`), orientation, page range, finishing (`None`, `Staple`, `Spiral`), optional name, phone, and notes.

## Setup and Run

Compile the offline QR generator on macOS:

```bash
swiftc -O make_qr.swift -framework CoreImage -framework ImageIO -framework UniformTypeIdentifiers -o make_qr
```

Start the server:

```bash
python3 server.py
```

Open `http://localhost:8095/` on the shop laptop to view and download your unique QR code. Phones on the same Wi-Fi network can scan the QR code to open `http://<LAN_IP>:8095/scan?shop=<SHOP_ID>`.

## Notes

SQLite with WAL mode is sufficient for a single shop running offline on a local machine. A cloud relay and database would only be needed later to accept uploads over 4G or 5G from outside the shop Wi-Fi.
