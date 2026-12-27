# PrintX for macOS

Native macOS edition of **PrintX** built with **SwiftUI**, **CUPS** print monitoring, and **SQLite3**.

## Features

- **Dashboard** — Daily revenue, print job count, service sales, and connected CUPS printers.
- **Print Log** — Automatic CUPS polling (`lpstat`) every 5 seconds plus manual job entry, page steppers, and instant B&W / Color toggle with automatic billing.
- **Services** — Track photocopy, color copy, lamination, scan, spiral binding, passport photo, and custom services.
- **Reports** — Revenue breakdown (B&W vs Color pages, print vs service totals) and CSV export.
- **Settings** — Configurable shop name, B&W rate, Color rate, currency (`INR`, `USD`, `EUR`, `GBP`), and monitoring toggle.
- **Local SQLite Database** — Stored at `~/Library/Application Support/PrintX/printx.db`, matching `PrintXCore` defaults (`₹2.00` B&W, `₹10.00` Color).
- **QR Drop Integration** — Dashboard button opens the local **PrintX QR Drop** kiosk (`http://localhost:8095/`), which writes incoming customer jobs directly into the same `printx.db` database.

## Build from Source

Requires macOS 13+ with Xcode Command Line Tools:

```bash
mkdir -p PrintX.app/Contents/MacOS PrintX.app/Contents/Resources
swiftc -O -parse-as-library main.swift -lsqlite3 -framework SwiftUI -framework AppKit -o PrintX.app/Contents/MacOS/PrintX
cp Info.plist PrintX.app/Contents/Info.plist
codesign --force --deep --sign - PrintX.app
```

## First Launch Note

The prebuilt DMG is ad-hoc signed (not Apple-notarized). On first launch, right-click **PrintX.app** → **Open** (or allow it in **System Settings → Privacy & Security → Open Anyway**).
