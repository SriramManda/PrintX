# PrintX

Open source print shop and cyber cafe management system for automatic print tracking, accurate daily billing, and local record keeping.

Live website: https://printxwebsite-delta.vercel.app/
Website repository: https://github.com/SriramManda/PrintX-Website
Contact: printxmb@gmail.com

## Platforms and Modules

* **Windows (`src/`, `installer/`, `release/`):** C#, .NET Framework 4.8, Windows Service (`PrintXService`), WinForms UI (`PrintXAdmin`), shared billing and SQLite layer (`PrintXCore`), named pipes IPC, and Inno Setup installer for Windows 10, Windows 11, and Windows 7 SP1.
* **macOS (`macos/`):** Native SwiftUI app for Apple Silicon (macOS 14+) with CUPS (`lpstat`) monitoring, SQLite3 storage matching `PrintXCore` defaults, full customizable pricing synced with QR Drop, reports, CSV export, and a dashboard shortcut to **QR Drop**.
* **Android Prototype (`android-prototype/`):** Free offline capable Web / PWA mobile prototype mirroring `PrintXCore` billing defaults with customizable print and finishing rates, live cost preview, quick services, reports, CSV export, and mobile optimized scrolling. Live demo: https://printxwebsite-delta.vercel.app/android/
* **QR Drop (`qr-drop/`):** Drop to shop QR printing module with unique auto generated Shop ID, downloadable QR PNG, QR regeneration, editable shop name and pricing rates, PDF/DOC/DOCX/image/TXT uploads, automatic page counting for PDF/DOCX/TXT, final approval popup (`UPI`, `Cash`, `Pending`), two way alerts, inline preview, opt-in PIN remote owner access, and SQLite sync into `printx.db`.
* **Cloud Relay (`relay-server/` & `relay-cloudflare/`):** Multi shop HTTPS relay enabling 4G/5G QR Drop uploads with automatic temporary file deletion after shop acknowledgement. Primary live endpoint on Cloudflare Workers + D1 (free, zero cold start): https://printx-relay.mandasriram072.workers.dev (backup Docker instance on Render: https://printx-relay.onrender.com).

## Downloads

* Windows bundle (.zip): https://printxwebsite-delta.vercel.app/downloads/PrintX-Windows.zip
* macOS app (.dmg): https://printxwebsite-delta.vercel.app/downloads/PrintX-macOS.dmg
* Android Web / PWA prototype: https://printxwebsite-delta.vercel.app/android/

## Database

All modules use local SQLite storage with zero external server required for single shop Wi-Fi operation. The free central relay adds mobile data (4G/5G) support without router configuration.

## License

Free and open source under the [MIT License](LICENSE). Copyright (c) 2026 Sriram Manda.
