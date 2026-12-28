# PrintX Desktop (All-in-One App)

One single unified desktop application for **Windows 10/11** and **macOS** — built in the exact style of Antigravity / VS Code.

## Zero External Installs Required

Everything is bundled inside **one app**:
- **Auto Print Monitor** (CUPS `lpstat` on macOS/Linux, PowerShell `Get-PrintJob` on Windows — no separate Windows Service!)
- **Built-in SQLite Database** (`sql.js` WebAssembly — real `printx.db` with zero native C++ build errors)
- **Built-in QR Drop Server** (pure Node.js HTTP server on port `8095` — **no Python required!**)
- **Built-in QR Generator** (`qrcode` pure JS — crisp PNG download & live display inside the app)
- **Built-in PDF / DOCX / TXT Page Counter** (`adm-zip` pure JS — no Python required!)
- **Built-in 4G/5G Cloud Relay Sync** (`https://printx-relay.onrender.com` — automatic registration, polling, file download, and immediate cloud deletion)
- **UI/UX matching the PrintX Website** (`#050505` obsidian, `#FFFFFF` pure white, `#F5F5F7` soft grey, `#0066FF` electric blue accent)

## Screens Inside the Single Window
1. **Overview** — Today's revenue, print jobs, QR queue, connected printers, quick rates.
2. **QR Drop** — Shop Wi-Fi QR **and** 4G/5G Anywhere QR side by side, Download PNG, Copy Link, Rotate Shop ID, live incoming job queue, payment confirmation modal (`UPI` / `Cash` / `Pay Later`), sound chime, and **Approve & Print Now**.
3. **Print Logs** — Quick manual print entry with live cost preview, search/filter/date history, one-click B&W↔Color toggle, delete.
4. **Services** — One-tap billing for Photocopy, Color Copy, Lamination, Scan, Spiral Binding, Passport Photo + custom services.
5. **Reports** — Date-range breakdown, B&W vs Color revenue, daily trend chart, printer breakdown, CSV export.
6. **Settings** — Shop name, currency, all 7 print/finishing rates, default printer, relay URL, auto-monitor & sound toggles, reset data.

## Run Locally (Development)

Requires Node.js 18+:

```bash
cd desktop
npm install
npm start
```

## Build Installers (Windows & macOS)

GitHub Actions workflow [build-desktop.yml](../.github/workflows/build-desktop.yml) automatically builds:
- `PrintX-Setup-3.0.0.exe` (Windows 10/11 one-click installer with Desktop & Start Menu shortcuts)
- `PrintX-Windows-3.0.0-x64.zip` (portable Windows folder with `PrintX.exe`)
- `PrintX-macOS-3.0.0-arm64.dmg` & `x64.dmg` (drag-to-Applications macOS app)

Or build manually on the target OS:

```bash
npm run dist:win   # on Windows
npm run dist:mac   # on macOS
```
