# PrintX

Open source print shop and cyber cafe management system for automatic print tracking, accurate daily billing, and local record keeping.

Live website: https://printxwebsite-delta.vercel.app/
Website repository: https://github.com/SriramManda/PrintX-Website
Contact: printxmb@gmail.com

## Platforms and Modules

* **Windows (`src/`, `installer/`, `release/`):** C#, .NET Framework 4.8, Windows Service (`PrintXService`), WinForms UI (`PrintXAdmin`), shared billing and SQLite layer (`PrintXCore`), named pipes IPC, and Inno Setup installer for Windows 10, Windows 11, and Windows 7 SP1.
* **macOS (`macos/`):** Native SwiftUI app for Apple Silicon (macOS 13+) with CUPS (`lpstat`) monitoring, SQLite3 storage matching `PrintXCore` defaults, reports, CSV export, and a dashboard shortcut to **QR Drop**.
* **Android Prototype (`android-prototype/`):** Free offline capable Web / PWA mobile prototype mirroring `PrintXCore` billing defaults with live cost preview, quick services, reports, CSV export, and mobile optimized scrolling. Live demo: https://printxwebsite-delta.vercel.app/android/
* **QR Drop (`qr-drop/`):** Drop to shop QR printing module with unique auto generated Shop ID, downloadable QR PNG, QR regeneration, PDF/DOC/DOCX/image/TXT uploads, automatic page counting for PDF/DOCX/TXT, two way alerts, inline preview, and SQLite sync into `printx.db`.

## Downloads

* Windows bundle (.zip): https://printxwebsite-delta.vercel.app/downloads/PrintX-Windows.zip
* macOS app (.dmg): https://printxwebsite-delta.vercel.app/downloads/PrintX-macOS.dmg
* Android Web / PWA prototype: https://printxwebsite-delta.vercel.app/android/

## Database

All modules use local SQLite storage with zero external server required for single shop operation.
