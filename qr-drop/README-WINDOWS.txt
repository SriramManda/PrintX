PrintX for Windows 11 / 10 - Quick Start
========================================
1. Extract this entire ZIP into a permanent folder (for example C:\PrintX\).
   Keep all DLLs, EXEs, Start-QR-Drop.bat, and the qr-drop\ folder together.

2. Desktop Print Manager (Windows Printers):
   Run PrintXAdmin.exe (keep PrintXService.exe and all DLLs in the same folder).
   If Windows SmartScreen appears, click "More info" then "Run anyway".
   Windows 7 SP1 users: read WINDOWS7-PREREQS.txt before launching.

3. QR Drop (Customer Phone Uploads over 4G/5G and Wi-Fi):
   - Install Python 3 once from https://www.python.org/downloads/
     (check "Add python.exe to PATH" during install).
   - Double-click Start-QR-Drop.bat. It checks Python, installs qrcode[pil]
     if missing, starts the server, and opens http://localhost:8095/ automatically.
   - Keep the terminal window open while your shop is receiving jobs.

4. Shop Setup inside QR Drop:
   - Click "Edit Shop Name & Prices" to set your Shop Name, B&W, Color,
     Two-sided discount %, A3 multiplier, Staple fee, and Spiral binding fee.
   - The "4G / 5G" tab uses the free, zero-cold-start PrintX cloud relay by default:
     https://printx-relay.mandasriram072.workers.dev (Cloudflare Workers + D1).
     Backup relay: https://printx-relay.onrender.com (no router setup needed).
   - Click "Download QR PNG", print it, and stick it on your counter.
   - Click "Enable Sound & Alerts" once so new jobs chime instantly.

5. Printing & Records on Windows:
   - PDFs and images are sent to your selected Windows printer via PrintTo
     when your default app supports it. If not (or for .doc/.docx, exact copies,
     duplex, grayscale, or page ranges), click Preview or Download and press Ctrl+P.
   - QR Drop saves its Windows database in %USERPROFILE%\PrintXData\printx.db.
