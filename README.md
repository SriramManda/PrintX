# PrintX

Open source print shop and cyber cafe management system for automatic print tracking, accurate daily billing, and local record keeping.

Live website: https://printxwebsite-delta.vercel.app/
Website repository: https://github.com/SriramManda/PrintX-Website
Contact: printxmb@gmail.com

## Platforms and Modules

* **Desktop App v3.1.0 (`desktop/`):** All in one zero install Electron app for Windows 10/11 and macOS (Apple Silicon). Includes built in QR Drop server and generator (no Python required), one time per session printer access permission with optional auto print (Wi-Fi and 4G/5G), 4G/5G cloud relay sync (Cloudflare Workers default with 10s polling and backoff), auto print monitoring, billing, services, reports, CSV export, and pure WASM SQLite storage (`sql.js`).
* **Windows Legacy (`src/`, `installer/`, `release/`):** C#, .NET Framework 4.8, Windows Service (`PrintXService`), WinForms UI (`PrintXAdmin`), shared billing and SQLite layer (`PrintXCore`), named pipes IPC, and Inno Setup installer for Windows 7 SP1.
* **macOS Legacy (`macos/`):** Native SwiftUI app for Apple Silicon (macOS 14+) with CUPS (`lpstat`) monitoring and SQLite3 storage.
* **Android Prototype (`android-prototype/`):** Free offline capable Web / PWA mobile prototype mirroring `PrintXCore` billing defaults with customizable print and finishing rates, live cost preview, quick services, reports, CSV export, and mobile optimized scrolling. Live demo: https://printxwebsite-delta.vercel.app/android/
* **QR Drop (`qr-drop/`):** Standalone reference implementation of the QR Drop server module.
* **Cloud Relay (`relay-server/` & `relay-cloudflare/`):** Multi shop HTTPS relay enabling 4G/5G QR Drop uploads with automatic temporary file deletion after shop acknowledgement. Primary live endpoint on Cloudflare Workers + D1 (free, zero cold start): https://printx-relay.mandasriram072.workers.dev (backup Docker instance on Render: https://printx-relay.onrender.com).

## Downloads

* Windows 10/11 Installer (.exe): https://github.com/SriramManda/PrintX/releases/download/v3.1.0/PrintX-Setup-3.1.0.exe
* Windows 10/11 Portable (.zip): https://github.com/SriramManda/PrintX/releases/download/v3.1.0/PrintX-Windows-3.1.0-x64.zip
* macOS Apple Silicon (.dmg): https://github.com/SriramManda/PrintX/releases/download/v3.1.0/PrintX-macOS-3.1.0-arm64.dmg
* Windows 7 SP1 Legacy (.zip): https://printxwebsite-delta.vercel.app/downloads/PrintX-Windows.zip
* Android Web / PWA prototype: https://printxwebsite-delta.vercel.app/android/
* All releases and SHA256 checksums: https://github.com/SriramManda/PrintX/releases/tag/v3.1.0

## Database

All modules use local SQLite storage with zero external server required for single shop Wi-Fi operation. The free central relay adds mobile data (4G/5G) support without router configuration.

## License

Free and open source under the [MIT License](LICENSE). Copyright (c) 2026 Sriram Manda.
