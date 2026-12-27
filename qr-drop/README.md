# PrintX QR Drop

Local drop to shop printing module for PrintX. Customers scan a QR code on the shop laptop, upload a PDF, DOC, DOCX, image, or text file from their phone browser, choose print settings, and receive a pickup token while the shop owner gets an instant alert with the total cost.

## Architecture

1. Customer scans the counter QR code and opens `/scan` in their phone browser (no app installation required).
2. The local Python server validates the upload, auto counts pages for PDF, DOCX, and TXT files, and computes the exact price.
3. Both the queue (`qr_jobs`) and settings (`qr_settings`) are stored in the same SQLite database used by PrintX for macOS (`~/Library/Application Support/PrintX/printx.db`), with automatic syncing into `print_jobs`.
4. The shop kiosk (`/`) plays a sound chime, displays an alert banner, shows a desktop notification with the total price, supports inline file preview, and dispatches PDF and image jobs to CUPS (`lp`) when a printer is connected.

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

Open `http://localhost:8095/` on the shop laptop and display the QR code. Phones on the same Wi-Fi network can scan the QR code to open `http://<LAN_IP>:8095/scan`.

## Notes

SQLite with WAL mode is sufficient for a single shop running offline on a local machine. A cloud relay and database would only be needed later to accept uploads over 4G or 5G from outside the shop Wi-Fi.
