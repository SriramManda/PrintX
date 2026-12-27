import SwiftUI
import AppKit
import Foundation
import SQLite3

// MARK: - Models (mirroring PrintXCore)

struct PrintJob: Identifiable, Hashable {
    var id: Int64
    var operatorId: String
    var computerName: String
    var printerName: String
    var documentName: String
    var sourceJobKey: String
    var pages: Int
    var printType: String // "BW" or "COLOR"
    var paperSize: String
    var pricePerPage: Double
    var totalCost: Double
    var needsReview: Bool
    var isDuplex: Bool
    var timestamp: String
}

struct CatalogService: Identifiable, Hashable {
    var id: Int64
    var name: String
    var defaultPrice: Double
    var isActive: Bool
}

struct ServiceEntry: Identifiable, Hashable {
    var id: Int64
    var catalogServiceId: Int64
    var serviceName: String
    var amountCharged: Double
    var notes: String
    var timestamp: String
}

struct AppSettings {
    var bwPricePerPage: Double = 2.0
    var colorPricePerPage: Double = 10.0
    var currency: String = "INR"
    var shopName: String = "PrintX"

    var currencySymbol: String {
        switch currency.uppercased() {
        case "USD": return "$"
        case "EUR": return "€"
        case "GBP": return "£"
        default: return "₹"
        }
    }
}

enum BillingEngine {
    static func calculateCost(pages: Int, ratePerPage: Double) -> Double {
        let p = max(0, pages)
        let r = max(0.0, ratePerPage)
        return (Double(p) * r * 100.0).rounded() / 100.0
    }
}

// MARK: - SQLite Database Manager

final class PrintXDatabase {
    private var db: OpaquePointer?
    private let queue = DispatchQueue(label: "com.printx.macos.db")
    let dbPath: String

    private static let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    init() {
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = appSupport.appendingPathComponent("PrintX", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        dbPath = dir.appendingPathComponent("printx.db").path

        if sqlite3_open(dbPath, &db) == SQLITE_OK {
            initializeSchema()
        }
    }

    deinit {
        if db != nil { sqlite3_close(db) }
    }

    private func exec(_ sql: String) {
        sqlite3_exec(db, sql, nil, nil, nil)
    }

    private func initializeSchema() {
        exec("""
        CREATE TABLE IF NOT EXISTS print_jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operator_id TEXT NOT NULL DEFAULT 'ADMIN',
            computer_name TEXT NOT NULL,
            printer_name TEXT NOT NULL,
            document_name TEXT NOT NULL DEFAULT '',
            source_job_key TEXT NOT NULL DEFAULT '' UNIQUE,
            pages INTEGER NOT NULL DEFAULT 1,
            print_type TEXT NOT NULL DEFAULT 'BW',
            paper_size TEXT NOT NULL DEFAULT 'A4',
            price_per_page REAL NOT NULL DEFAULT 2.0,
            total_cost REAL NOT NULL DEFAULT 2.0,
            needs_review INTEGER NOT NULL DEFAULT 0,
            is_duplex INTEGER NOT NULL DEFAULT 0,
            timestamp TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            bw_price_per_page REAL NOT NULL,
            color_price_per_page REAL NOT NULL,
            currency TEXT NOT NULL,
            shop_name TEXT NOT NULL DEFAULT 'PrintX'
        );

        CREATE TABLE IF NOT EXISTS service_catalog (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            service_name TEXT NOT NULL UNIQUE,
            default_price REAL NOT NULL DEFAULT 0,
            is_active INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS service_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            catalog_service_id INTEGER NOT NULL DEFAULT 0,
            service_name TEXT NOT NULL,
            amount_charged REAL NOT NULL DEFAULT 0,
            notes TEXT NOT NULL DEFAULT '',
            timestamp TEXT NOT NULL
        );
        """)

        // Default settings if missing
        exec("""
        INSERT OR IGNORE INTO settings (id, bw_price_per_page, color_price_per_page, currency, shop_name)
        VALUES (1, 2.0, 10.0, 'INR', 'PrintX');
        """)

        // Seed common shop services if catalog empty
        let count = scalarInt("SELECT COUNT(*) FROM service_catalog;")
        if count == 0 {
            let defaults: [(String, Double)] = [
                ("Photocopy (B&W)", 2.0),
                ("Color Copy", 10.0),
                ("Lamination", 30.0),
                ("Document Scan", 10.0),
                ("Spiral Binding", 50.0),
                ("Passport Photo", 60.0)
            ]
            for (name, price) in defaults {
                insertCatalogService(name: name, defaultPrice: price)
            }
        }
    }

    private func scalarInt(_ sql: String) -> Int {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, sqlite3_step(stmt) == SQLITE_ROW {
            return Int(sqlite3_column_int(stmt, 0))
        }
        return 0
    }

    private func colText(_ stmt: OpaquePointer?, _ idx: Int32) -> String {
        guard let c = sqlite3_column_text(stmt, idx) else { return "" }
        return String(cString: c)
    }

    func getSettings() -> AppSettings {
        queue.sync {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            let sql = "SELECT bw_price_per_page, color_price_per_page, currency, shop_name FROM settings WHERE id = 1;"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, sqlite3_step(stmt) == SQLITE_ROW {
                return AppSettings(
                    bwPricePerPage: sqlite3_column_double(stmt, 0),
                    colorPricePerPage: sqlite3_column_double(stmt, 1),
                    currency: colText(stmt, 2),
                    shopName: colText(stmt, 3)
                )
            }
            return AppSettings()
        }
    }

    func saveSettings(_ s: AppSettings) {
        queue.sync {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            let sql = """
            INSERT INTO settings (id, bw_price_per_page, color_price_per_page, currency, shop_name)
            VALUES (1, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              bw_price_per_page = excluded.bw_price_per_page,
              color_price_per_page = excluded.color_price_per_page,
              currency = excluded.currency,
              shop_name = excluded.shop_name;
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_double(stmt, 1, s.bwPricePerPage)
                sqlite3_bind_double(stmt, 2, s.colorPricePerPage)
                sqlite3_bind_text(stmt, 3, s.currency, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_text(stmt, 4, s.shopName, -1, Self.SQLITE_TRANSIENT)
                sqlite3_step(stmt)
            }
        }
    }

    func getCupsQRKeys() -> Set<String> {
        queue.sync {
            var keys = Set<String>()
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            // Ensure table exists before querying
            sqlite3_exec(db, "CREATE TABLE IF NOT EXISTS cups_qr_map (cups_job_key TEXT PRIMARY KEY, qr_token TEXT NOT NULL, created_at TEXT NOT NULL);", nil, nil, nil)
            if sqlite3_prepare_v2(db, "SELECT cups_job_key FROM cups_qr_map;", -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    keys.insert(colText(stmt, 0))
                }
            }
            return keys
        }
    }

    func getPrintJobs() -> [PrintJob] {
        queue.sync {
            var result: [PrintJob] = []
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            let sql = """
            SELECT id, operator_id, computer_name, printer_name, document_name, source_job_key,
                   pages, print_type, paper_size, price_per_page, total_cost, needs_review, is_duplex, timestamp
            FROM print_jobs ORDER BY id DESC;
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    result.append(PrintJob(
                        id: sqlite3_column_int64(stmt, 0),
                        operatorId: colText(stmt, 1),
                        computerName: colText(stmt, 2),
                        printerName: colText(stmt, 3),
                        documentName: colText(stmt, 4),
                        sourceJobKey: colText(stmt, 5),
                        pages: Int(sqlite3_column_int(stmt, 6)),
                        printType: colText(stmt, 7),
                        paperSize: colText(stmt, 8),
                        pricePerPage: sqlite3_column_double(stmt, 9),
                        totalCost: sqlite3_column_double(stmt, 10),
                        needsReview: sqlite3_column_int(stmt, 11) != 0,
                        isDuplex: sqlite3_column_int(stmt, 12) != 0,
                        timestamp: colText(stmt, 13)
                    ))
                }
            }
            return result
        }
    }

    @discardableResult
    func insertPrintJob(_ job: PrintJob) -> Bool {
        queue.sync {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            let sql = """
            INSERT OR IGNORE INTO print_jobs
            (operator_id, computer_name, printer_name, document_name, source_job_key,
             pages, print_type, paper_size, price_per_page, total_cost, needs_review, is_duplex, timestamp)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, job.operatorId, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_text(stmt, 2, job.computerName, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_text(stmt, 3, job.printerName, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_text(stmt, 4, job.documentName, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_text(stmt, 5, job.sourceJobKey, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_int(stmt, 6, Int32(job.pages))
                sqlite3_bind_text(stmt, 7, job.printType, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_text(stmt, 8, job.paperSize, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_double(stmt, 9, job.pricePerPage)
                sqlite3_bind_double(stmt, 10, job.totalCost)
                sqlite3_bind_int(stmt, 11, job.needsReview ? 1 : 0)
                sqlite3_bind_int(stmt, 12, job.isDuplex ? 1 : 0)
                sqlite3_bind_text(stmt, 13, job.timestamp, -1, Self.SQLITE_TRANSIENT)
                if sqlite3_step(stmt) == SQLITE_DONE {
                    return sqlite3_changes(db) > 0
                }
            }
            return false
        }
    }

    func updatePrintJob(id: Int64, pages: Int, printType: String, rate: Double, total: Double, needsReview: Bool) {
        queue.sync {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            let sql = "UPDATE print_jobs SET pages=?, print_type=?, price_per_page=?, total_cost=?, needs_review=? WHERE id=?;"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_int(stmt, 1, Int32(pages))
                sqlite3_bind_text(stmt, 2, printType, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_double(stmt, 3, rate)
                sqlite3_bind_double(stmt, 4, total)
                sqlite3_bind_int(stmt, 5, needsReview ? 1 : 0)
                sqlite3_bind_int64(stmt, 6, id)
                sqlite3_step(stmt)
            }
        }
    }

    func deletePrintJob(id: Int64) {
        queue.sync {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            if sqlite3_prepare_v2(db, "DELETE FROM print_jobs WHERE id=?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_int64(stmt, 1, id)
                sqlite3_step(stmt)
            }
        }
    }

    func getCatalogServices() -> [CatalogService] {
        queue.sync {
            var result: [CatalogService] = []
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            if sqlite3_prepare_v2(db, "SELECT id, service_name, default_price, is_active FROM service_catalog ORDER BY id ASC;", -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    result.append(CatalogService(
                        id: sqlite3_column_int64(stmt, 0),
                        name: colText(stmt, 1),
                        defaultPrice: sqlite3_column_double(stmt, 2),
                        isActive: sqlite3_column_int(stmt, 3) != 0
                    ))
                }
            }
            return result
        }
    }

    private func insertCatalogService(name: String, defaultPrice: Double) {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        if sqlite3_prepare_v2(db, "INSERT OR IGNORE INTO service_catalog (service_name, default_price, is_active) VALUES (?, ?, 1);", -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_text(stmt, 1, name, -1, Self.SQLITE_TRANSIENT)
            sqlite3_bind_double(stmt, 2, defaultPrice)
            sqlite3_step(stmt)
        }
    }

    func addCatalogService(name: String, defaultPrice: Double) {
        queue.sync {
            insertCatalogService(name: name, defaultPrice: defaultPrice)
        }
    }

    func getServiceEntries() -> [ServiceEntry] {
        queue.sync {
            var result: [ServiceEntry] = []
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            let sql = "SELECT id, catalog_service_id, service_name, amount_charged, notes, timestamp FROM service_entries ORDER BY id DESC;"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    result.append(ServiceEntry(
                        id: sqlite3_column_int64(stmt, 0),
                        catalogServiceId: sqlite3_column_int64(stmt, 1),
                        serviceName: colText(stmt, 2),
                        amountCharged: sqlite3_column_double(stmt, 3),
                        notes: colText(stmt, 4),
                        timestamp: colText(stmt, 5)
                    ))
                }
            }
            return result
        }
    }

    func addServiceEntry(catalogId: Int64, name: String, amount: Double, notes: String, timestamp: String) {
        queue.sync {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            let sql = "INSERT INTO service_entries (catalog_service_id, service_name, amount_charged, notes, timestamp) VALUES (?, ?, ?, ?, ?);"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_int64(stmt, 1, catalogId)
                sqlite3_bind_text(stmt, 2, name, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_double(stmt, 3, amount)
                sqlite3_bind_text(stmt, 4, notes, -1, Self.SQLITE_TRANSIENT)
                sqlite3_bind_text(stmt, 5, timestamp, -1, Self.SQLITE_TRANSIENT)
                sqlite3_step(stmt)
            }
        }
    }

    func deleteServiceEntry(id: Int64) {
        queue.sync {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            if sqlite3_prepare_v2(db, "DELETE FROM service_entries WHERE id=?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_int64(stmt, 1, id)
                sqlite3_step(stmt)
            }
        }
    }
}

// MARK: - CUPS Monitor (macOS native printer & job watcher)

enum CUPSMonitor {
    private static func runLPStat(_ args: [String]) -> String {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/lpstat")
        proc.arguments = args
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            return String(data: data, encoding: .utf8) ?? ""
        } catch {
            return ""
        }
    }

    static func installedPrinters() -> [String] {
        let out = runLPStat(["-p"])
        var printers: [String] = []
        for line in out.split(separator: "\n") {
            let parts = line.split(separator: " ")
            if parts.count >= 2 && parts[0] == "printer" {
                printers.append(String(parts[1]))
            }
        }
        return printers
    }

    struct DetectedJob {
        let key: String
        let printer: String
        let user: String
    }

    static func recentJobs() -> [DetectedJob] {
        var jobs: [DetectedJob] = []
        for mode in ["not-completed", "completed"] {
            let out = runLPStat(["-W", mode, "-o"])
            for line in out.split(separator: "\n") {
                let parts = line.split(whereSeparator: { $0 == " " || $0 == "\t" })
                guard parts.count >= 2 else { continue }
                let jobId = String(parts[0]) // e.g. "HP_LaserJet-42"
                let user = String(parts[1])
                let printer: String
                if let dash = jobId.lastIndex(of: "-") {
                    printer = String(jobId[..<dash])
                } else {
                    printer = jobId
                }
                jobs.append(DetectedJob(key: "CUPS:\(jobId)", printer: printer, user: user))
            }
        }
        return jobs
    }
}

// MARK: - App State

final class AppStore: ObservableObject {
    let db = PrintXDatabase()

    @Published var printJobs: [PrintJob] = []
    @Published var catalog: [CatalogService] = []
    @Published var serviceEntries: [ServiceEntry] = []
    @Published var settings: AppSettings = AppSettings()
    @Published var printers: [String] = []
    @Published var monitoringActive: Bool = true
    @Published var lastScanStatus: String = "Monitoring CUPS spooler..."
    @Published var qrDropStatus: String = "Starting QR Drop..."

    private var timer: Timer?
    private var qrServerProcess: Process?

    private static let isoFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return f
    }()

    private static let dayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    static func nowString() -> String {
        isoFormatter.string(from: Date())
    }

    static func todayPrefix() -> String {
        dayFormatter.string(from: Date())
    }

    init() {
        reloadAll()
        scanCUPS()
        startTimer()
        ensureQRDropRunning()
    }

    deinit {
        timer?.invalidate()
        stopQRDrop()
    }

    func ensureQRDropRunning() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self = self else { return }
            if self.isQRDropHealthy() {
                DispatchQueue.main.async { self.qrDropStatus = "QR Drop active (localhost:8095)" }
                return
            }
            guard let resURL = Bundle.main.resourceURL else { return }
            let scriptURL = resURL.appendingPathComponent("qr-drop/server.py")
            guard FileManager.default.fileExists(atPath: scriptURL.path) else {
                DispatchQueue.main.async { self.qrDropStatus = "QR Drop script not bundled" }
                return
            }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            proc.arguments = [scriptURL.path]
            proc.currentDirectoryURL = scriptURL.deletingLastPathComponent()
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            do {
                try proc.run()
                self.qrServerProcess = proc
                Thread.sleep(forTimeInterval: 1.0)
                let ok = self.isQRDropHealthy()
                DispatchQueue.main.async {
                    self.qrDropStatus = ok ? "QR Drop active (localhost:8095)" : "QR Drop starting..."
                }
            } catch {
                DispatchQueue.main.async {
                    self.qrDropStatus = "Could not start QR Drop"
                }
            }
        }
    }

    func stopQRDrop() {
        if let proc = qrServerProcess, proc.isRunning {
            proc.terminate()
            qrServerProcess = nil
        }
    }

    private func isQRDropHealthy() -> Bool {
        guard let url = URL(string: "http://127.0.0.1:8095/api/health") else { return false }
        var req = URLRequest(url: url, timeoutInterval: 1.5)
        req.httpMethod = "GET"
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            if let http = resp as? HTTPURLResponse, http.statusCode == 200 {
                ok = true
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 2.0)
        return ok
    }

    func reloadAll() {
        settings = db.getSettings()
        printJobs = db.getPrintJobs()
        catalog = db.getCatalogServices()
        serviceEntries = db.getServiceEntries()
    }

    func startTimer() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            guard let self = self, self.monitoringActive else { return }
            DispatchQueue.global(qos: .utility).async {
                self.scanCUPS()
            }
        }
    }

    func scanCUPS() {
        let foundPrinters = CUPSMonitor.installedPrinters()
        let detected = CUPSMonitor.recentJobs()
        let qrMappedKeys = db.getCupsQRKeys()
        let host = Host.current().localizedName ?? "Mac"
        let currentSettings = db.getSettings()
        var insertedCount = 0

        for j in detected {
            // Skip CUPS jobs already dispatched and billed by QR Drop (prevents double billing)
            if qrMappedKeys.contains(j.key) { continue }
            let rate = currentSettings.bwPricePerPage
            let job = PrintJob(
                id: 0,
                operatorId: j.user,
                computerName: host,
                printerName: j.printer,
                documentName: j.key.replacingOccurrences(of: "CUPS:", with: "Job "),
                sourceJobKey: j.key,
                pages: 1,
                printType: "BW",
                paperSize: "A4",
                pricePerPage: rate,
                totalCost: BillingEngine.calculateCost(pages: 1, ratePerPage: rate),
                needsReview: true,
                isDuplex: false,
                timestamp: Self.nowString()
            )
            if db.insertPrintJob(job) {
                insertedCount += 1
            }
        }

        DispatchQueue.main.async {
            self.printers = foundPrinters
            if insertedCount > 0 {
                self.printJobs = self.db.getPrintJobs()
                self.lastScanStatus = "Logged \(insertedCount) new CUPS job(s)"
            } else {
                self.lastScanStatus = foundPrinters.isEmpty
                    ? "No printers connected (manual logging active)"
                    : "Watching \(foundPrinters.count) printer(s) via CUPS"
            }
        }
    }

    func addManualJob(printer: String, document: String, pages: Int, isColor: Bool) {
        let type = isColor ? "COLOR" : "BW"
        let rate = isColor ? settings.colorPricePerPage : settings.bwPricePerPage
        let total = BillingEngine.calculateCost(pages: pages, ratePerPage: rate)
        let job = PrintJob(
            id: 0,
            operatorId: "ADMIN",
            computerName: Host.current().localizedName ?? "Mac",
            printerName: printer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Default Printer" : printer,
            documentName: document.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Manual Print Job" : document,
            sourceJobKey: "MANUAL:\(UUID().uuidString)",
            pages: max(1, pages),
            printType: type,
            paperSize: "A4",
            pricePerPage: rate,
            totalCost: total,
            needsReview: false,
            isDuplex: false,
            timestamp: Self.nowString()
        )
        db.insertPrintJob(job)
        printJobs = db.getPrintJobs()
    }

    func toggleJobType(_ job: PrintJob) {
        let newType = job.printType == "COLOR" ? "BW" : "COLOR"
        let rate = newType == "COLOR" ? settings.colorPricePerPage : settings.bwPricePerPage
        let total = BillingEngine.calculateCost(pages: job.pages, ratePerPage: rate)
        db.updatePrintJob(id: job.id, pages: job.pages, printType: newType, rate: rate, total: total, needsReview: false)
        printJobs = db.getPrintJobs()
    }

    func updateJobPages(_ job: PrintJob, pages: Int) {
        let safePages = max(1, pages)
        let rate = job.printType == "COLOR" ? settings.colorPricePerPage : settings.bwPricePerPage
        let total = BillingEngine.calculateCost(pages: safePages, ratePerPage: rate)
        db.updatePrintJob(id: job.id, pages: safePages, printType: job.printType, rate: rate, total: total, needsReview: false)
        printJobs = db.getPrintJobs()
    }

    func deleteJob(_ job: PrintJob) {
        db.deletePrintJob(id: job.id)
        printJobs = db.getPrintJobs()
    }

    func addServiceEntry(service: CatalogService, amount: Double, notes: String) {
        db.addServiceEntry(catalogId: service.id, name: service.name, amount: max(0, amount), notes: notes, timestamp: Self.nowString())
        serviceEntries = db.getServiceEntries()
    }

    func addCustomService(name: String, defaultPrice: Double) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        db.addCatalogService(name: trimmed, defaultPrice: max(0, defaultPrice))
        catalog = db.getCatalogServices()
    }

    func deleteServiceEntry(_ entry: ServiceEntry) {
        db.deleteServiceEntry(id: entry.id)
        serviceEntries = db.getServiceEntries()
    }

    func saveSettings(_ s: AppSettings) {
        db.saveSettings(s)
        settings = db.getSettings()
    }

    func exportCSV() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "printx-report-\(Self.todayPrefix()).csv"
        panel.allowedContentTypes = [.commaSeparatedText]
        if panel.runModal() == .OK, let url = panel.url {
            var csv = "Type,Timestamp,Item/Document,Printer/Notes,Pages,Mode,Amount\n"
            for j in printJobs {
                let doc = j.documentName.replacingOccurrences(of: ",", with: " ")
                let prn = j.printerName.replacingOccurrences(of: ",", with: " ")
                csv += "PRINT,\(j.timestamp),\(doc),\(prn),\(j.pages),\(j.printType),\(String(format: "%.2f", j.totalCost))\n"
            }
            for e in serviceEntries {
                let nm = e.serviceName.replacingOccurrences(of: ",", with: " ")
                let nt = e.notes.replacingOccurrences(of: ",", with: " ")
                csv += "SERVICE,\(e.timestamp),\(nm),\(nt),1,SERVICE,\(String(format: "%.2f", e.amountCharged))\n"
            }
            try? csv.write(to: url, atomically: true, encoding: .utf8)
        }
    }

    // Derived KPIs
    var todayJobs: [PrintJob] {
        let prefix = Self.todayPrefix()
        return printJobs.filter { $0.timestamp.hasPrefix(prefix) }
    }

    var todayServices: [ServiceEntry] {
        let prefix = Self.todayPrefix()
        return serviceEntries.filter { $0.timestamp.hasPrefix(prefix) }
    }

    var todayPrintRevenue: Double { todayJobs.reduce(0) { $0 + $1.totalCost } }
    var todayServiceRevenue: Double { todayServices.reduce(0) { $0 + $1.amountCharged } }
    var totalPrintRevenue: Double { printJobs.reduce(0) { $0 + $1.totalCost } }
    var totalServiceRevenue: Double { serviceEntries.reduce(0) { $0 + $1.amountCharged } }

    func formatMoney(_ val: Double) -> String {
        "\(settings.currencySymbol)\(String(format: "%.2f", val))"
    }
}

// MARK: - Views

enum NavTab: String, CaseIterable, Identifiable {
    case dashboard = "Dashboard"
    case printLog = "Print Log"
    case services = "Services"
    case reports = "Reports"
    case settings = "Settings"

    var id: String { rawValue }
    var icon: String {
        switch self {
        case .dashboard: return "square.grid.2x2"
        case .printLog: return "printer"
        case .services: return "wrench.and.screwdriver"
        case .reports: return "chart.bar"
        case .settings: return "gearshape"
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var store: AppStore
    @State private var selectedTab: NavTab = .dashboard

    var body: some View {
        NavigationSplitView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 10) {
                    RoundedRectangle(cornerRadius: 8)
                        .fill(Color.black)
                        .frame(width: 30, height: 30)
                        .overlay(Text("PX").font(.system(size: 13, weight: .black)).foregroundColor(.white))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(store.settings.shopName.isEmpty ? "PrintX" : store.settings.shopName)
                            .font(.system(size: 15, weight: .bold))
                        Text("macOS Edition")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundColor(.secondary)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 18)

                Divider()

                List(NavTab.allCases, selection: $selectedTab) { tab in
                    Label(tab.rawValue, systemImage: tab.icon)
                        .tag(tab)
                        .padding(.vertical, 2)
                }
                .listStyle(.sidebar)

                Divider()

                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(store.monitoringActive ? Color.green : Color.orange)
                            .frame(width: 8, height: 8)
                        Text(store.monitoringActive ? "CUPS Active" : "Paused")
                            .font(.system(size: 11, weight: .medium))
                    }
                    Text(store.lastScanStatus)
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                        .lineLimit(2)
                    Text(store.qrDropStatus)
                        .font(.system(size: 10))
                        .foregroundColor(.blue)
                        .lineLimit(1)
                }
                .padding(14)
            }
            .navigationSplitViewColumnWidth(min: 200, ideal: 220, max: 260)
        } detail: {
            Group {
                switch selectedTab {
                case .dashboard: DashboardView()
                case .printLog: PrintLogView()
                case .services: ServicesView()
                case .reports: ReportsView()
                case .settings: SettingsView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(NSColor.windowBackgroundColor))
        }
        .frame(minWidth: 960, minHeight: 620)
    }
}

struct KPICard: View {
    let title: String
    let value: String
    let subtitle: String
    let accent: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title.uppercased())
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundColor(.secondary)
            Text(value)
                .font(.system(size: 28, weight: .bold))
                .foregroundColor(accent)
            Text(subtitle)
                .font(.system(size: 11))
                .foregroundColor(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(18)
        .background(Color(NSColor.controlBackgroundColor))
        .cornerRadius(12)
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.primary.opacity(0.08), lineWidth: 1)
        )
    }
}

struct DashboardView: View {
    @EnvironmentObject var store: AppStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Dashboard")
                            .font(.system(size: 28, weight: .black))
                        Text("Real-time overview of print jobs, billing, and shop services.")
                            .foregroundColor(.secondary)
                    }
                    Spacer()
                    Button(action: {
                        if let url = URL(string: "http://localhost:8095/") {
                            NSWorkspace.shared.open(url)
                        }
                    }) {
                        Label("Open QR Drop", systemImage: "qrcode")
                    }
                    Button(action: { store.scanCUPS() }) {
                        Label("Refresh CUPS", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color(red: 0, green: 0.4, blue: 1))
                }

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 200), spacing: 16)], spacing: 16) {
                    KPICard(
                        title: "Today's Revenue",
                        value: store.formatMoney(store.todayPrintRevenue + store.todayServiceRevenue),
                        subtitle: "Prints + Services",
                        accent: Color(red: 0, green: 0.4, blue: 1)
                    )
                    KPICard(
                        title: "Print Jobs Today",
                        value: "\(store.todayJobs.count)",
                        subtitle: "\(store.todayJobs.reduce(0) { $0 + $1.pages }) total pages",
                        accent: .primary
                    )
                    KPICard(
                        title: "Service Revenue",
                        value: store.formatMoney(store.todayServiceRevenue),
                        subtitle: "\(store.todayServices.count) entries today",
                        accent: .green
                    )
                    KPICard(
                        title: "Printers Detected",
                        value: "\(store.printers.count)",
                        subtitle: store.monitoringActive ? "CUPS monitoring on" : "Paused",
                        accent: .primary
                    )
                }

                VStack(alignment: .leading, spacing: 12) {
                    Text("Connected Printers (CUPS)")
                        .font(.system(size: 15, weight: .bold))
                    if store.printers.isEmpty {
                        Text("No printers detected yet. Connect a printer in macOS System Settings or add jobs manually in Print Log.")
                            .font(.system(size: 13))
                            .foregroundColor(.secondary)
                            .padding(16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color(NSColor.controlBackgroundColor))
                            .cornerRadius(10)
                    } else {
                        ForEach(store.printers, id: \.self) { p in
                            HStack {
                                Image(systemName: "printer.fill").foregroundColor(.blue)
                                Text(p).font(.system(size: 13, weight: .medium))
                                Spacer()
                                Text("READY").font(.system(size: 10, weight: .bold, design: .monospaced)).foregroundColor(.green)
                            }
                            .padding(12)
                            .background(Color(NSColor.controlBackgroundColor))
                            .cornerRadius(8)
                        }
                    }
                }

                VStack(alignment: .leading, spacing: 12) {
                    Text("Recent Print Activity")
                        .font(.system(size: 15, weight: .bold))
                    if store.printJobs.isEmpty {
                        Text("No print jobs recorded yet.")
                            .foregroundColor(.secondary)
                            .padding(16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color(NSColor.controlBackgroundColor))
                            .cornerRadius(10)
                    } else {
                        ForEach(store.printJobs.prefix(6)) { job in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(job.documentName).font(.system(size: 13, weight: .semibold))
                                    Text("\(job.printerName) • \(job.pages) pg • \(job.timestamp)")
                                        .font(.system(size: 11))
                                        .foregroundColor(.secondary)
                                }
                                Spacer()
                                Text(job.printType)
                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                    .padding(.horizontal, 8).padding(.vertical, 3)
                                    .background(job.printType == "COLOR" ? Color.blue.opacity(0.15) : Color.gray.opacity(0.2))
                                    .cornerRadius(6)
                                Text(store.formatMoney(job.totalCost))
                                    .font(.system(size: 13, weight: .bold))
                                    .frame(width: 80, alignment: .trailing)
                            }
                            .padding(12)
                            .background(Color(NSColor.controlBackgroundColor))
                            .cornerRadius(8)
                        }
                    }
                }
            }
            .padding(28)
        }
    }
}

struct PrintLogView: View {
    @EnvironmentObject var store: AppStore
    @State private var docName = ""
    @State private var printerName = ""
    @State private var pagesText = "1"
    @State private var isColor = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Print Log").font(.system(size: 28, weight: .black))
                    Text("Toggle B&W / Color or adjust pages to recalculate billing instantly.")
                        .foregroundColor(.secondary)
                }
                Spacer()
                Button(action: { store.scanCUPS() }) {
                    Label("Scan CUPS", systemImage: "arrow.clockwise")
                }
            }

            // Quick add bar
            HStack(spacing: 10) {
                TextField("Document name", text: $docName)
                    .textFieldStyle(.roundedBorder)
                TextField("Printer (optional)", text: $printerName)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 170)
                TextField("Pages", text: $pagesText)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 70)
                Toggle("Color", isOn: $isColor)
                    .toggleStyle(.checkbox)
                Button("Add Job") {
                    let p = Int(pagesText) ?? 1
                    store.addManualJob(printer: printerName, document: docName, pages: p, isColor: isColor)
                    docName = ""
                    pagesText = "1"
                }
                .buttonStyle(.borderedProminent)
                .tint(Color(red: 0, green: 0.4, blue: 1))
            }
            .padding(14)
            .background(Color(NSColor.controlBackgroundColor))
            .cornerRadius(10)

            List {
                ForEach(store.printJobs) { job in
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(job.documentName).font(.system(size: 13, weight: .semibold))
                                if job.needsReview {
                                    Text("REVIEW")
                                        .font(.system(size: 9, weight: .bold))
                                        .padding(.horizontal, 5).padding(.vertical, 2)
                                        .background(Color.orange.opacity(0.2))
                                        .foregroundColor(.orange)
                                        .cornerRadius(4)
                                }
                            }
                            Text("\(job.printerName) • \(job.timestamp)")
                                .font(.system(size: 11))
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                        Stepper(value: Binding(
                            get: { job.pages },
                            set: { store.updateJobPages(job, pages: $0) }
                        ), in: 1...9999) {
                            Text("\(job.pages) pg")
                                .font(.system(size: 12, design: .monospaced))
                                .frame(width: 58, alignment: .trailing)
                        }
                        Button(job.printType) {
                            store.toggleJobType(job)
                        }
                        .buttonStyle(.bordered)
                        .tint(job.printType == "COLOR" ? .blue : .secondary)
                        .frame(width: 72)

                        Text(store.formatMoney(job.totalCost))
                            .font(.system(size: 13, weight: .bold))
                            .frame(width: 82, alignment: .trailing)

                        Button(role: .destructive) {
                            store.deleteJob(job)
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.borderless)
                    }
                    .padding(.vertical, 4)
                }
            }
            .listStyle(.inset)
            .cornerRadius(10)
        }
        .padding(28)
    }
}

struct ServicesView: View {
    @EnvironmentObject var store: AppStore
    @State private var selectedServiceId: Int64 = 0
    @State private var amountText = ""
    @State private var notesText = ""
    @State private var newServiceName = ""
    @State private var newServicePrice = ""

    var selectedService: CatalogService? {
        store.catalog.first(where: { $0.id == selectedServiceId }) ?? store.catalog.first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Services").font(.system(size: 28, weight: .black))
                Text("Record photocopy, lamination, scanning, binding, and custom counter services.")
                    .foregroundColor(.secondary)
            }

            HStack(spacing: 10) {
                Picker("Service", selection: $selectedServiceId) {
                    ForEach(store.catalog) { s in
                        Text("\(s.name) (\(store.formatMoney(s.defaultPrice)))").tag(s.id)
                    }
                }
                .frame(width: 240)
                .onChange(of: selectedServiceId) { _, newId in
                    if let s = store.catalog.first(where: { $0.id == newId }) {
                        amountText = String(format: "%.2f", s.defaultPrice)
                    }
                }

                TextField("Amount", text: $amountText)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 100)
                TextField("Notes (optional)", text: $notesText)
                    .textFieldStyle(.roundedBorder)

                Button("Record Sale") {
                    guard let s = selectedService else { return }
                    let amt = Double(amountText) ?? s.defaultPrice
                    store.addServiceEntry(service: s, amount: amt, notes: notesText)
                    notesText = ""
                }
                .buttonStyle(.borderedProminent)
                .tint(Color(red: 0, green: 0.4, blue: 1))
            }
            .padding(14)
            .background(Color(NSColor.controlBackgroundColor))
            .cornerRadius(10)

            HStack(spacing: 10) {
                TextField("Add custom service name", text: $newServiceName)
                    .textFieldStyle(.roundedBorder)
                TextField("Default price", text: $newServicePrice)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 120)
                Button("Add Service") {
                    store.addCustomService(name: newServiceName, defaultPrice: Double(newServicePrice) ?? 0)
                    newServiceName = ""
                    newServicePrice = ""
                }
            }

            List {
                ForEach(store.serviceEntries) { entry in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.serviceName).font(.system(size: 13, weight: .semibold))
                            Text(entry.notes.isEmpty ? entry.timestamp : "\(entry.notes) • \(entry.timestamp)")
                                .font(.system(size: 11))
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                        Text(store.formatMoney(entry.amountCharged))
                            .font(.system(size: 13, weight: .bold))
                        Button(role: .destructive) {
                            store.deleteServiceEntry(entry)
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.borderless)
                    }
                    .padding(.vertical, 4)
                }
            }
            .listStyle(.inset)
            .cornerRadius(10)
        }
        .padding(28)
        .onAppear {
            if selectedServiceId == 0, let first = store.catalog.first {
                selectedServiceId = first.id
                amountText = String(format: "%.2f", first.defaultPrice)
            }
        }
    }
}

struct ReportsView: View {
    @EnvironmentObject var store: AppStore

    var bwPages: Int { store.printJobs.filter { $0.printType != "COLOR" }.reduce(0) { $0 + $1.pages } }
    var colorPages: Int { store.printJobs.filter { $0.printType == "COLOR" }.reduce(0) { $0 + $1.pages } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Reports").font(.system(size: 28, weight: .black))
                        Text("Revenue summary and CSV export backed by local SQLite storage.")
                            .foregroundColor(.secondary)
                    }
                    Spacer()
                    Button(action: { store.exportCSV() }) {
                        Label("Export CSV", systemImage: "square.and.arrow.up")
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color(red: 0, green: 0.4, blue: 1))
                }

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 210), spacing: 16)], spacing: 16) {
                    KPICard(
                        title: "All-Time Total",
                        value: store.formatMoney(store.totalPrintRevenue + store.totalServiceRevenue),
                        subtitle: "Combined prints & services",
                        accent: Color(red: 0, green: 0.4, blue: 1)
                    )
                    KPICard(
                        title: "Print Revenue",
                        value: store.formatMoney(store.totalPrintRevenue),
                        subtitle: "\(store.printJobs.count) total jobs",
                        accent: .primary
                    )
                    KPICard(
                        title: "Service Revenue",
                        value: store.formatMoney(store.totalServiceRevenue),
                        subtitle: "\(store.serviceEntries.count) total sales",
                        accent: .green
                    )
                }

                VStack(alignment: .leading, spacing: 10) {
                    Text("Page Breakdown").font(.system(size: 15, weight: .bold))
                    HStack(spacing: 16) {
                        KPICard(title: "B&W Pages", value: "\(bwPages)", subtitle: "@ \(store.formatMoney(store.settings.bwPricePerPage)) / page", accent: .primary)
                        KPICard(title: "Color Pages", value: "\(colorPages)", subtitle: "@ \(store.formatMoney(store.settings.colorPricePerPage)) / page", accent: .blue)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("Local Database Path").font(.system(size: 13, weight: .bold))
                    Text(store.db.dbPath)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundColor(.secondary)
                        .textSelection(.enabled)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(NSColor.controlBackgroundColor))
                .cornerRadius(10)
            }
            .padding(28)
        }
    }
}

struct SettingsView: View {
    @EnvironmentObject var store: AppStore
    @State private var shopName = ""
    @State private var bwPrice = ""
    @State private var colorPrice = ""
    @State private var currency = "INR"
    @State private var savedBanner = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Settings").font(.system(size: 28, weight: .black))
                Text("Configure per-page print rates, shop name, currency, and CUPS monitoring.")
                    .foregroundColor(.secondary)

                Form {
                    TextField("Shop Name:", text: $shopName)
                    TextField("B&W Price per Page:", text: $bwPrice)
                    TextField("Color Price per Page:", text: $colorPrice)
                    Picker("Currency:", selection: $currency) {
                        Text("INR (₹)").tag("INR")
                        Text("USD ($)").tag("USD")
                        Text("EUR (€)").tag("EUR")
                        Text("GBP (£)").tag("GBP")
                    }
                    Toggle("Enable automatic CUPS polling (every 5s)", isOn: $store.monitoringActive)
                }
                .padding(20)
                .background(Color(NSColor.controlBackgroundColor))
                .cornerRadius(12)
                .frame(maxWidth: 520)

                HStack(spacing: 14) {
                    Button("Save Settings") {
                        let updated = AppSettings(
                            bwPricePerPage: max(0, Double(bwPrice) ?? store.settings.bwPricePerPage),
                            colorPricePerPage: max(0, Double(colorPrice) ?? store.settings.colorPricePerPage),
                            currency: currency,
                            shopName: shopName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "PrintX" : shopName
                        )
                        store.saveSettings(updated)
                        savedBanner = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                            savedBanner = false
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color(red: 0, green: 0.4, blue: 1))

                    if savedBanner {
                        Text("Saved!")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.green)
                    }
                }
            }
            .padding(28)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onAppear {
            shopName = store.settings.shopName
            bwPrice = String(format: "%.2f", store.settings.bwPricePerPage)
            colorPrice = String(format: "%.2f", store.settings.colorPricePerPage)
            currency = store.settings.currency
        }
    }
}

// MARK: - App Entry

final class AppDelegate: NSObject, NSApplicationDelegate {
    var onTerminate: (() -> Void)?

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        onTerminate?()
    }
}

@main
struct PrintXApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    @StateObject private var store = AppStore()

    var body: some Scene {
        WindowGroup("PrintX") {
            ContentView()
                .environmentObject(store)
                .onAppear {
                    let currentStore = store
                    appDelegate.onTerminate = {
                        currentStore.stopQRDrop()
                    }
                }
        }
        .defaultSize(width: 1080, height: 700)
    }
}
