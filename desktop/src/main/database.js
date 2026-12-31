'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const initSqlJs = require('sql.js');
const { localTimestamp, localDateKey, round2 } = require('./billing');

const DEFAULT_SETTINGS = {
  shop_name: 'PrintX Counter',
  shop_id: '',
  shop_key: '',
  bw_price: 2.0,
  color_price: 10.0,
  duplex_discount_percent: 10.0,
  a3_multiplier: 2.0,
  staple_fee: 5.0,
  spiral_fee: 40.0,
  currency: 'INR',
  auto_monitor: true,
  default_printer: '',
  auto_print: false,
  central_relay_url: 'https://printx-relay.mandasriram072.workers.dev',
  sound_enabled: true,
  qr_port: 8095,
  owner_pin_hash: '',
};

const DEFAULT_CATALOG_SERVICES = [
  { name: 'Photocopy (B&W)', unit_price: 2.0, category: 'Copy' },
  { name: 'Color Copy', unit_price: 10.0, category: 'Copy' },
  { name: 'Lamination (A4)', unit_price: 20.0, category: 'Finishing' },
  { name: 'Document Scan', unit_price: 10.0, category: 'Digital' },
  { name: 'Spiral Binding', unit_price: 40.0, category: 'Finishing' },
  { name: 'Passport Photo', unit_price: 50.0, category: 'Photo' },
];

function normalizeCurrencyCode(val) {
  const s = String(val || 'INR').trim().toUpperCase();
  const map = { '₹': 'INR', '$': 'USD', '€': 'EUR', '£': 'GBP', INR: 'INR', USD: 'USD', EUR: 'EUR', GBP: 'GBP' };
  return map[s] || map[String(val || '').trim()] || 'INR';
}

function generateShopId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return `PX-${code}`;
}

function generateShopKey() {
  return crypto.randomBytes(24).toString('hex');
}

function hashPin(pin) {
  return crypto.createHash('sha256').update(`printx-pin:${String(pin).trim()}`).digest('hex');
}

function resolveWasmPath() {
  const candidates = [
    path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
    process.resourcesPath
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
      : null,
    process.resourcesPath
      ? path.join(process.resourcesPath, 'sql-wasm.wasm')
      : null,
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class PrintXDatabase {
  constructor(dbFilePath) {
    this.dbPath = dbFilePath;
    this.SQL = null;
    this.db = null;
    this.saveTimer = null;
  }

  async init() {
    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true });

    const wasmPath = resolveWasmPath();
    this.SQL = await initSqlJs(wasmPath ? { locateFile: () => wasmPath } : undefined);

    if (fs.existsSync(this.dbPath)) {
      const fileBuf = fs.readFileSync(this.dbPath);
      this.db = new this.SQL.Database(fileBuf);
    } else {
      this.db = new this.SQL.Database();
    }

    this._createSchema();
    this._seedDefaults();
    this._pruneOldOperationalData();
    this.persistSync();
    return this;
  }

  _pruneOldOperationalData() {
    // Keep financial ledgers (print_jobs, service_records) intact for 10+ years,
    // while pruning old transient mapping/QR queue rows so sql.js stays fast in RAM.
    try {
      const mapCutoff = localTimestamp(new Date(Date.now() - 30 * 24 * 3600 * 1000));
      const qrCutoff = localTimestamp(new Date(Date.now() - 365 * 24 * 3600 * 1000));
      this.db.run('DELETE FROM cups_qr_map WHERE created_at < ?;', [mapCutoff]);
      this.db.run("DELETE FROM qr_jobs WHERE status IN ('printed', 'cancelled', 'error') AND created_at < ?;", [qrCutoff]);
    } catch {
      // Non-fatal
    }
  }

  persistSync() {
    if (!this.db) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const data = Buffer.from(this.db.export());
    const tmpPath = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, this.dbPath);
  }

  schedulePersist() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        this.persistSync();
      } catch (err) {
        console.error('[DB] persist failed:', err);
      }
    }, 120);
  }

  _run(sql, params = []) {
    this.db.run(sql, params);
    this.schedulePersist();
  }

  _all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  _get(sql, params = []) {
    const rows = this._all(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  _createSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS print_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operator_id TEXT NOT NULL DEFAULT 'ADMIN',
        computer_name TEXT NOT NULL DEFAULT '',
        printer_name TEXT NOT NULL DEFAULT '',
        document_name TEXT NOT NULL DEFAULT '',
        source_job_key TEXT NOT NULL DEFAULT '',
        pages INTEGER NOT NULL DEFAULT 1,
        print_type TEXT NOT NULL DEFAULT 'BW',
        paper_size TEXT NOT NULL DEFAULT 'A4',
        price_per_page REAL NOT NULL DEFAULT 2.0,
        total_cost REAL NOT NULL DEFAULT 2.0,
        needs_review INTEGER NOT NULL DEFAULT 0,
        is_duplex INTEGER NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL DEFAULT 'paid',
        payment_method TEXT NOT NULL DEFAULT 'CASH',
        source TEXT NOT NULL DEFAULT 'MANUAL',
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS service_catalog (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        unit_price REAL NOT NULL DEFAULT 0.0,
        category TEXT NOT NULL DEFAULT 'General',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS service_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_name TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL DEFAULT 0.0,
        total_price REAL NOT NULL DEFAULT 0.0,
        payment_method TEXT NOT NULL DEFAULT 'CASH',
        notes TEXT NOT NULL DEFAULT '',
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS qr_jobs (
        id TEXT PRIMARY KEY,
        token_num INTEGER NOT NULL UNIQUE,
        token TEXT NOT NULL UNIQUE,
        filename TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        ext TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        total_pages INTEGER NOT NULL DEFAULT 1,
        pages INTEGER NOT NULL DEFAULT 1,
        page_range TEXT NOT NULL DEFAULT 'all',
        copies INTEGER NOT NULL DEFAULT 1,
        mode TEXT NOT NULL DEFAULT 'BW',
        sides TEXT NOT NULL DEFAULT 'ONE_SIDED',
        paper_size TEXT NOT NULL DEFAULT 'A4',
        orientation TEXT NOT NULL DEFAULT 'PORTRAIT',
        binding TEXT NOT NULL DEFAULT 'NONE',
        customer_name TEXT NOT NULL DEFAULT 'Walk-in Customer',
        customer_phone TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        shop_id TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'wifi',
        cost REAL NOT NULL DEFAULT 0.0,
        amount_paid REAL NOT NULL DEFAULT 0.0,
        payment_status TEXT NOT NULL DEFAULT 'pending',
        payment_method TEXT NOT NULL DEFAULT 'NONE',
        approved_at TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        dispatch_note TEXT NOT NULL DEFAULT 'Waiting for owner approval',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS qr_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cups_qr_map (
        cups_job_key TEXT PRIMARY KEY,
        qr_token TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    // Safe forward migrations for existing printx.db files
    this._ensureColumns('print_jobs', {
      payment_status: "TEXT NOT NULL DEFAULT 'paid'",
      payment_method: "TEXT NOT NULL DEFAULT 'CASH'",
      source: "TEXT NOT NULL DEFAULT 'MANUAL'",
      source_job_key: "TEXT NOT NULL DEFAULT ''",
      is_duplex: 'INTEGER NOT NULL DEFAULT 0',
      needs_review: 'INTEGER NOT NULL DEFAULT 0',
    });

    this._ensureColumns('qr_jobs', {
      shop_id: "TEXT NOT NULL DEFAULT ''",
      origin: "TEXT NOT NULL DEFAULT 'wifi'",
      amount_paid: 'REAL NOT NULL DEFAULT 0.0',
      payment_status: "TEXT NOT NULL DEFAULT 'pending'",
      payment_method: "TEXT NOT NULL DEFAULT 'NONE'",
      approved_at: "TEXT NOT NULL DEFAULT ''",
    });

    this._ensureColumns('service_records', {
      payment_method: "TEXT NOT NULL DEFAULT 'CASH'",
      notes: "TEXT NOT NULL DEFAULT ''",
    });

    // Migrate legacy service_catalog (service_name / default_price / is_active) cleanly
    const catCols = new Set(this._all('PRAGMA table_info(service_catalog);').map((r) => r.name));
    if (catCols.has('service_name') && !catCols.has('active')) {
      const legacyRows = this._all('SELECT * FROM service_catalog ORDER BY id ASC;');
      const now = localTimestamp();
      this.db.run('ALTER TABLE service_catalog RENAME TO service_catalog_legacy;');
      this.db.run(`
        CREATE TABLE service_catalog (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          unit_price REAL NOT NULL DEFAULT 0.0,
          category TEXT NOT NULL DEFAULT 'General',
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );
      `);
      for (const r of legacyRows) {
        this.db.run(
          'INSERT INTO service_catalog (id, name, unit_price, category, active, created_at) VALUES (?, ?, ?, ?, ?, ?);',
          [
            r.id,
            String(r.service_name || r.name || 'Service'),
            Number(r.default_price ?? r.unit_price ?? 0),
            String(r.category || 'General'),
            r.is_active == null ? 1 : Number(r.is_active),
            String(r.created_at || now),
          ]
        );
      }
      this.db.run('DROP TABLE service_catalog_legacy;');
    } else {
      this._ensureColumns('service_catalog', {
        name: "TEXT NOT NULL DEFAULT 'Service'",
        unit_price: 'REAL NOT NULL DEFAULT 0.0',
        category: "TEXT NOT NULL DEFAULT 'General'",
        active: 'INTEGER NOT NULL DEFAULT 1',
        created_at: "TEXT NOT NULL DEFAULT ''",
      });
    }

    // Performance indexes for fast dashboards/reports over multi-year (10+ yr) local history
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_print_jobs_ts ON print_jobs(timestamp);
      CREATE INDEX IF NOT EXISTS idx_print_jobs_source_key ON print_jobs(source_job_key);
      CREATE INDEX IF NOT EXISTS idx_service_records_ts ON service_records(timestamp);
      CREATE INDEX IF NOT EXISTS idx_qr_jobs_created ON qr_jobs(created_at);
      CREATE INDEX IF NOT EXISTS idx_qr_jobs_status ON qr_jobs(status);
    `);
  }

  _ensureColumns(table, cols) {
    const existing = new Set(this._all(`PRAGMA table_info(${table});`).map((r) => r.name));
    for (const [col, ddl] of Object.entries(cols)) {
      if (!existing.has(col)) {
        this.db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl};`);
      }
    }
  }

  _seedDefaults() {
    for (const [k, defaultVal] of Object.entries(DEFAULT_SETTINGS)) {
      const existing = this._get('SELECT value FROM qr_settings WHERE key = ?;', [k]);
      if (!existing) {
        let val = defaultVal;
        if (k === 'shop_id') val = generateShopId();
        if (k === 'shop_key') val = generateShopKey();
        this.db.run('INSERT INTO qr_settings (key, value) VALUES (?, ?);', [k, JSON.stringify(val)]);
      }
    }

    // Backfill empty shop_id / shop_key / relay url if migrating old db
    const ensureNonEmpty = (key, factory) => {
      const row = this._get('SELECT value FROM qr_settings WHERE key = ?;', [key]);
      let parsed = '';
      try {
        parsed = row ? JSON.parse(row.value) : '';
      } catch {
        parsed = '';
      }
      if (!parsed) {
        this.db.run(
          'INSERT INTO qr_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
          [key, JSON.stringify(factory())]
        );
      }
    };

    ensureNonEmpty('shop_id', generateShopId);
    ensureNonEmpty('shop_key', generateShopKey);
    ensureNonEmpty('central_relay_url', () => DEFAULT_SETTINGS.central_relay_url);

    // Upgrade legacy sleeping Render default relay URL to zero-cold-start Cloudflare Workers
    const relayRow = this._get("SELECT value FROM qr_settings WHERE key = 'central_relay_url';");
    if (relayRow) {
      let relayVal = '';
      try {
        relayVal = JSON.parse(relayRow.value);
      } catch {
        relayVal = relayRow.value;
      }
      if (String(relayVal || '').trim().replace(/\/+$/, '') === 'https://printx-relay.onrender.com') {
        this.db.run(
          "INSERT INTO qr_settings (key, value) VALUES ('central_relay_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
          [JSON.stringify(DEFAULT_SETTINGS.central_relay_url)]
        );
      }
    }

    // Normalize legacy symbol-based currency values (e.g. "₹" -> "INR")
    const curRow = this._get("SELECT value FROM qr_settings WHERE key = 'currency';");
    if (curRow) {
      let curVal = '';
      try {
        curVal = JSON.parse(curRow.value);
      } catch {
        curVal = curRow.value;
      }
      const norm = normalizeCurrencyCode(curVal);
      if (norm !== curVal) {
        this.db.run(
          "INSERT INTO qr_settings (key, value) VALUES ('currency', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
          [JSON.stringify(norm)]
        );
      }
    }

    const catCount = this._get('SELECT COUNT(*) AS cnt FROM service_catalog;');
    if (!catCount || Number(catCount.cnt) === 0) {
      const now = localTimestamp();
      for (const svc of DEFAULT_CATALOG_SERVICES) {
        this.db.run(
          'INSERT INTO service_catalog (name, unit_price, category, active, created_at) VALUES (?, ?, ?, 1, ?);',
          [svc.name, svc.unit_price, svc.category, now]
        );
      }
    }
  }

  // ---------------- Settings ----------------
  getSettings({ includeSecrets = false } = {}) {
    const rows = this._all('SELECT key, value FROM qr_settings;');
    const out = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      try {
        out[row.key] = JSON.parse(row.value);
      } catch {
        out[row.key] = row.value;
      }
    }
    if (!includeSecrets) {
      delete out.shop_key;
      delete out.owner_pin_hash;
    }
    out.currency = normalizeCurrencyCode(out.currency);
    out.has_owner_pin = Boolean(this._getRawSetting('owner_pin_hash'));
    return out;
  }

  _getRawSetting(key) {
    const row = this._get('SELECT value FROM qr_settings WHERE key = ?;', [key]);
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  updateSettings(patch) {
    const allowed = [
      'shop_name',
      'bw_price',
      'color_price',
      'duplex_discount_percent',
      'a3_multiplier',
      'staple_fee',
      'spiral_fee',
      'currency',
      'auto_monitor',
      'auto_print',
      'default_printer',
      'central_relay_url',
      'sound_enabled',
    ];
    for (const k of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) {
        let v = patch[k];
        if (['bw_price', 'color_price', 'duplex_discount_percent', 'a3_multiplier', 'staple_fee', 'spiral_fee'].includes(k)) {
          v = Math.max(0, Number(v) || 0);
        }
        if (k === 'shop_name') {
          v = String(v || 'PrintX Counter').trim().slice(0, 60);
        }
        if (k === 'currency') {
          v = ['INR', 'USD', 'EUR', 'GBP'].includes(String(v).toUpperCase()) ? String(v).toUpperCase() : 'INR';
        }
        if (k === 'central_relay_url') {
          v = String(v || '').trim().replace(/\/+$/, '');
        }
        if (k === 'auto_monitor' || k === 'auto_print' || k === 'sound_enabled') {
          v = Boolean(v);
        }
        this._run(
          'INSERT INTO qr_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
          [k, JSON.stringify(v)]
        );
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'owner_pin')) {
      const pin = String(patch.owner_pin || '').trim();
      const hashed = pin ? hashPin(pin) : '';
      this._run(
        'INSERT INTO qr_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
        ['owner_pin_hash', JSON.stringify(hashed)]
      );
    }
    this.persistSync();
    return this.getSettings();
  }

  regenerateShopId() {
    const shopId = generateShopId();
    const shopKey = generateShopKey();
    this._run(
      'INSERT INTO qr_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
      ['shop_id', JSON.stringify(shopId)]
    );
    this._run(
      'INSERT INTO qr_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
      ['shop_key', JSON.stringify(shopKey)]
    );
    this.persistSync();
    return this.getSettings();
  }

  verifyOwnerPin(pin) {
    const saved = this._getRawSetting('owner_pin_hash');
    if (!saved) return false;
    return hashPin(pin) === saved;
  }

  // ---------------- Print Jobs ----------------
  addPrintJob(job) {
    const rawSourceKey = String(job.source_job_key || '').trim();
    if (rawSourceKey) {
      const dup = this._get('SELECT id FROM print_jobs WHERE source_job_key = ?;', [rawSourceKey]);
      if (dup) return null;
      const mapped = this._get('SELECT qr_token FROM cups_qr_map WHERE cups_job_key = ?;', [rawSourceKey]);
      if (mapped) return null;
    }
    const sourceKey = rawSourceKey || `MANUAL:${Date.now()}:${crypto.randomBytes(3).toString('hex')}`;

    const pages = Math.max(1, parseInt(job.pages, 10) || 1);
    const printType = String(job.print_type || 'BW').toUpperCase() === 'COLOR' ? 'COLOR' : 'BW';
    const settings = this.getSettings();
    const defaultPrice = printType === 'COLOR' ? Number(settings.color_price) : Number(settings.bw_price);
    const pricePerPage = job.price_per_page != null ? Number(job.price_per_page) : defaultPrice;
    const totalCost = job.total_cost != null ? round2(job.total_cost) : round2(pages * pricePerPage);
    const ts = job.timestamp || localTimestamp();

    this._run(
      `INSERT INTO print_jobs
        (operator_id, computer_name, printer_name, document_name, source_job_key, pages, print_type, paper_size, price_per_page, total_cost, needs_review, is_duplex, payment_status, payment_method, source, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        job.operator_id || 'ADMIN',
        job.computer_name || os.hostname(),
        job.printer_name || 'Default Printer',
        String(job.document_name || 'Untitled Print').slice(0, 160),
        sourceKey,
        pages,
        printType,
        String(job.paper_size || 'A4'),
        round2(pricePerPage),
        totalCost,
        job.needs_review ? 1 : 0,
        job.is_duplex ? 1 : 0,
        job.payment_status || 'paid',
        job.payment_method || 'CASH',
        job.source || 'MANUAL',
        ts,
      ]
    );
    const row = this._get('SELECT * FROM print_jobs ORDER BY id DESC LIMIT 1;');
    this.persistSync();
    return row;
  }

  listPrintJobs({ limit = 250, search = '', printType = 'ALL', fromDate = '', toDate = '' } = {}) {
    const clauses = [];
    const params = [];
    if (printType && printType !== 'ALL') {
      clauses.push('print_type = ?');
      params.push(printType.toUpperCase());
    }
    if (fromDate) {
      clauses.push('substr(timestamp, 1, 10) >= ?');
      params.push(fromDate);
    }
    if (toDate) {
      clauses.push('substr(timestamp, 1, 10) <= ?');
      params.push(toDate);
    }
    if (search && search.trim()) {
      clauses.push('(document_name LIKE ? OR printer_name LIKE ? OR source LIKE ?)');
      const like = `%${search.trim()}%`;
      params.push(like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(1000, Math.max(1, parseInt(limit, 10) || 250)));
    return this._all(`SELECT * FROM print_jobs ${where} ORDER BY timestamp DESC, id DESC LIMIT ?;`, params);
  }

  togglePrintJobType(id) {
    const job = this._get('SELECT * FROM print_jobs WHERE id = ?;', [id]);
    if (!job) return null;
    const settings = this.getSettings();
    const nextType = job.print_type === 'COLOR' ? 'BW' : 'COLOR';
    let perPage = nextType === 'COLOR' ? Number(settings.color_price) : Number(settings.bw_price);
    if (String(job.paper_size).toUpperCase() === 'A3') perPage *= Number(settings.a3_multiplier || 2);
    if (Number(job.is_duplex) === 1 && Number(settings.duplex_discount_percent) > 0) {
      perPage *= Math.max(0, 1 - Number(settings.duplex_discount_percent) / 100);
    }
    const total = round2(Number(job.pages) * perPage);
    this._run(
      'UPDATE print_jobs SET print_type = ?, price_per_page = ?, total_cost = ?, needs_review = 0 WHERE id = ?;',
      [nextType, round2(perPage), total, id]
    );
    this.persistSync();
    return this._get('SELECT * FROM print_jobs WHERE id = ?;', [id]);
  }

  updatePrintJobPages(id, pages) {
    const job = this._get('SELECT * FROM print_jobs WHERE id = ?;', [id]);
    if (!job) return null;
    const safePages = Math.max(1, parseInt(pages, 10) || 1);
    const total = round2(safePages * Number(job.price_per_page));
    this._run('UPDATE print_jobs SET pages = ?, total_cost = ? WHERE id = ?;', [safePages, total, id]);
    this.persistSync();
    return this._get('SELECT * FROM print_jobs WHERE id = ?;', [id]);
  }

  deletePrintJob(id) {
    this._run('DELETE FROM print_jobs WHERE id = ?;', [id]);
    this.persistSync();
    return true;
  }

  // ---------------- Services Catalog & Records ----------------
  listCatalogServices() {
    return this._all('SELECT * FROM service_catalog WHERE active = 1 ORDER BY id ASC;');
  }

  addCatalogService({ name, unit_price, category }) {
    this._run(
      'INSERT INTO service_catalog (name, unit_price, category, active, created_at) VALUES (?, ?, ?, 1, ?);',
      [String(name || '').trim().slice(0, 80), Math.max(0, Number(unit_price) || 0), String(category || 'General').slice(0, 40), localTimestamp()]
    );
    this.persistSync();
    return this.listCatalogServices();
  }

  deleteCatalogService(id) {
    this._run('UPDATE service_catalog SET active = 0 WHERE id = ?;', [id]);
    this.persistSync();
    return this.listCatalogServices();
  }

  recordServiceSale({ service_name, quantity = 1, unit_price = 0, payment_method = 'CASH', notes = '' }) {
    const qty = Math.max(1, parseInt(quantity, 10) || 1);
    const unit = Math.max(0, Number(unit_price) || 0);
    const total = round2(qty * unit);
    this._run(
      'INSERT INTO service_records (service_name, quantity, unit_price, total_price, payment_method, notes, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?);',
      [String(service_name || 'Service').slice(0, 80), qty, round2(unit), total, String(payment_method || 'CASH'), String(notes || '').slice(0, 160), localTimestamp()]
    );
    const row = this._get('SELECT * FROM service_records ORDER BY id DESC LIMIT 1;');
    this.persistSync();
    return row;
  }

  listServiceRecords(limit = 200) {
    return this._all('SELECT * FROM service_records ORDER BY timestamp DESC, id DESC LIMIT ?;', [limit]);
  }

  deleteServiceRecord(id) {
    this._run('DELETE FROM service_records WHERE id = ?;', [id]);
    this.persistSync();
    return true;
  }

  // ---------------- QR Jobs ----------------
  nextQrToken(prefix = 'PX-W') {
    const row = this._get('SELECT MAX(token_num) AS max_num FROM qr_jobs;');
    const nextNum = row && row.max_num ? Number(row.max_num) + 1 : 101;
    return { tokenNum: nextNum, token: `${prefix}${nextNum}` };
  }

  addQrJob(job) {
    const origin = String(job.origin || 'wifi');
    const defaultPrefix = origin === 'cloud_4g5g' ? 'PX-C' : 'PX-W';
    const next = this.nextQrToken(defaultPrefix);

    // For cloud relay jobs, preserve the exact token shown on the customer's phone whenever possible.
    let finalToken = job.token ? String(job.token).trim() : next.token;
    let finalNum = Number(job.token_num) > 0 ? Number(job.token_num) : next.tokenNum;

    // Guarantee unique token_num in SQLite without altering a non-colliding cloud token string.
    if (this._get('SELECT id FROM qr_jobs WHERE token_num = ?;', [finalNum])) {
      finalNum = next.tokenNum;
    }
    if (this._get('SELECT id FROM qr_jobs WHERE token = ?;', [finalToken])) {
      finalToken = `${defaultPrefix}${finalNum}`;
    }

    const row = {
      id: String(job.id || Date.now()),
      token_num: finalNum,
      token: finalToken,
      filename: String(job.filename || 'document'),
      stored_name: String(job.stored_name || ''),
      ext: String(job.ext || ''),
      size_bytes: Number(job.size_bytes || 0),
      total_pages: Math.max(1, Number(job.total_pages || 1)),
      pages: Math.max(1, Number(job.pages || 1)),
      page_range: String(job.page_range || 'all'),
      copies: Math.max(1, Number(job.copies || 1)),
      mode: String(job.mode || 'BW').toUpperCase() === 'COLOR' ? 'COLOR' : 'BW',
      sides: String(job.sides || 'ONE_SIDED').toUpperCase() === 'TWO_SIDED' ? 'TWO_SIDED' : 'ONE_SIDED',
      paper_size: String(job.paper_size || 'A4'),
      orientation: String(job.orientation || 'PORTRAIT'),
      binding: String(job.binding || 'NONE'),
      customer_name: String(job.customer_name || 'Walk-in Customer').slice(0, 60),
      customer_phone: String(job.customer_phone || '').slice(0, 24),
      notes: String(job.notes || '').slice(0, 200),
      shop_id: String(job.shop_id || this._getRawSetting('shop_id') || ''),
      origin: String(job.origin || 'wifi'),
      cost: round2(job.cost || 0),
      amount_paid: round2(job.amount_paid || 0),
      payment_status: String(job.payment_status || 'pending'),
      payment_method: String(job.payment_method || 'NONE'),
      approved_at: String(job.approved_at || ''),
      status: String(job.status || 'awaiting_approval'),
      dispatch_note: String(job.dispatch_note || 'Waiting for owner approval'),
      created_at: job.created_at || localTimestamp(),
    };

    if (this._get('SELECT id FROM qr_jobs WHERE id = ?;', [row.id])) {
      return this._get('SELECT * FROM qr_jobs WHERE id = ?;', [row.id]);
    }

    this._run(
      `INSERT INTO qr_jobs
       (id, token_num, token, filename, stored_name, ext, size_bytes, total_pages, pages, page_range, copies,
        mode, sides, paper_size, orientation, binding, customer_name, customer_phone, notes, shop_id, origin,
        cost, amount_paid, payment_status, payment_method, approved_at, status, dispatch_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        row.id, row.token_num, row.token, row.filename, row.stored_name, row.ext, row.size_bytes,
        row.total_pages, row.pages, row.page_range, row.copies, row.mode, row.sides, row.paper_size,
        row.orientation, row.binding, row.customer_name, row.customer_phone, row.notes, row.shop_id, row.origin,
        row.cost, row.amount_paid, row.payment_status, row.payment_method, row.approved_at, row.status,
        row.dispatch_note, row.created_at,
      ]
    );
    this.persistSync();
    return row;
  }

  getQrJob(id) {
    return this._get('SELECT * FROM qr_jobs WHERE id = ?;', [String(id)]);
  }

  getQrJobByToken(token) {
    return this._get('SELECT * FROM qr_jobs WHERE token = ?;', [String(token)]);
  }

  listQrJobs(limit = 100) {
    return this._all('SELECT * FROM qr_jobs ORDER BY created_at DESC, token_num DESC LIMIT ?;', [limit]);
  }

  recordPrintLedgerForQr(job, { paymentStatus = 'pending', paymentMethod = 'NONE', printerName = '', timestamp = null } = {}) {
    if (!job) return null;
    const sourceKey = `QR:${job.token}`;
    const existingPrint = this._get('SELECT * FROM print_jobs WHERE source_job_key = ?;', [sourceKey]);
    if (existingPrint) return existingPrint;
    const now = timestamp || localTimestamp();
    const billedPages = Math.max(1, Number(job.pages) * Number(job.copies));
    const perPage = round2(Number(job.cost) / billedPages);
    this._run(
      `INSERT INTO print_jobs
        (operator_id, computer_name, printer_name, document_name, source_job_key, pages, print_type, paper_size, price_per_page, total_cost, needs_review, is_duplex, payment_status, payment_method, source, timestamp)
       VALUES ('QR-DROP', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'QR_DROP', ?);`,
      [
        job.customer_name || 'QR Customer',
        printerName || this._getRawSetting('default_printer') || 'Default Printer',
        `[${job.token}] ${job.filename}`,
        sourceKey,
        billedPages,
        job.mode,
        job.paper_size,
        perPage,
        round2(job.cost),
        job.sides === 'TWO_SIDED' ? 1 : 0,
        paymentStatus,
        paymentMethod,
        now,
      ]
    );
    this.persistSync();
    return this._get('SELECT * FROM print_jobs WHERE source_job_key = ?;', [sourceKey]);
  }

  approveQrJob(id, { paymentMethod = 'UPI', paymentStatus = 'paid', amountPaid = null, printerName = '' } = {}) {
    const job = this.getQrJob(id);
    if (!job) return null;
    const now = localTimestamp();
    const paidAmount = amountPaid != null ? round2(amountPaid) : (paymentStatus === 'paid' ? round2(job.cost) : 0);

    this._run(
      `UPDATE qr_jobs
       SET status = CASE WHEN status IN ('printed', 'printing', 'ready_manual') THEN status ELSE 'queued' END,
           payment_status = ?,
           payment_method = ?,
           amount_paid = ?,
           approved_at = ?,
           dispatch_note = CASE WHEN status IN ('printed', 'printing', 'ready_manual') THEN dispatch_note ELSE 'Approved — sending to printer' END
       WHERE id = ?;`,
      [paymentStatus, paymentMethod, paidAmount, now, id]
    );

    // Record into print_jobs atomically (or update payment if already auto-printed)
    const sourceKey = `QR:${job.token}`;
    const existingPrint = this._get('SELECT id FROM print_jobs WHERE source_job_key = ?;', [sourceKey]);
    if (existingPrint) {
      if (printerName) {
        this._run(
          'UPDATE print_jobs SET payment_status = ?, payment_method = ?, printer_name = ? WHERE id = ?;',
          [paymentStatus, paymentMethod, printerName, existingPrint.id]
        );
      } else {
        this._run(
          'UPDATE print_jobs SET payment_status = ?, payment_method = ? WHERE id = ?;',
          [paymentStatus, paymentMethod, existingPrint.id]
        );
      }
      this.persistSync();
    } else {
      this.recordPrintLedgerForQr(job, { paymentStatus, paymentMethod, printerName, timestamp: now });
    }

    return this.getQrJob(id);
  }

  updateQrJobStatus(id, status, note) {
    this._run('UPDATE qr_jobs SET status = ?, dispatch_note = ? WHERE id = ?;', [status, String(note || ''), id]);
    this.persistSync();
    return this.getQrJob(id);
  }

  rejectQrJob(id, reason = 'Declined by owner') {
    this._run("UPDATE qr_jobs SET status = 'cancelled', dispatch_note = ? WHERE id = ?;", [reason, id]);
    this.persistSync();
    return this.getQrJob(id);
  }

  mapCupsJobToQr(cupsJobKey, qrToken) {
    this._run(
      'INSERT OR REPLACE INTO cups_qr_map (cups_job_key, qr_token, created_at) VALUES (?, ?, ?);',
      [String(cupsJobKey), String(qrToken), localTimestamp()]
    );
  }

  // ---------------- Dashboard & Reports ----------------
  getDashboardSummary() {
    const today = localDateKey();
    const todayPrints = this._get(
      "SELECT COUNT(*) AS jobs, COALESCE(SUM(pages), 0) AS pages, COALESCE(SUM(total_cost), 0) AS revenue FROM print_jobs WHERE substr(timestamp, 1, 10) = ?;",
      [today]
    );
    const todayServices = this._get(
      "SELECT COUNT(*) AS jobs, COALESCE(SUM(total_price), 0) AS revenue FROM service_records WHERE substr(timestamp, 1, 10) = ?;",
      [today]
    );
    const pendingQr = this._get(
      "SELECT COUNT(*) AS cnt FROM qr_jobs WHERE status IN ('awaiting_approval', 'queued', 'printing');"
    );
    const allPrints = this._get(
      'SELECT COUNT(*) AS jobs, COALESCE(SUM(pages), 0) AS pages, COALESCE(SUM(total_cost), 0) AS revenue FROM print_jobs;'
    );
    const allServices = this._get(
      'SELECT COUNT(*) AS jobs, COALESCE(SUM(total_price), 0) AS revenue FROM service_records;'
    );

    const recentPrints = this._all('SELECT * FROM print_jobs ORDER BY timestamp DESC, id DESC LIMIT 8;');
    const recentServices = this._all('SELECT * FROM service_records ORDER BY timestamp DESC, id DESC LIMIT 5;');

    return {
      today: {
        printJobs: Number(todayPrints?.jobs || 0),
        pages: Number(todayPrints?.pages || 0),
        printRevenue: round2(todayPrints?.revenue || 0),
        serviceJobs: Number(todayServices?.jobs || 0),
        serviceRevenue: round2(todayServices?.revenue || 0),
        totalRevenue: round2(Number(todayPrints?.revenue || 0) + Number(todayServices?.revenue || 0)),
      },
      allTime: {
        printJobs: Number(allPrints?.jobs || 0),
        pages: Number(allPrints?.pages || 0),
        printRevenue: round2(allPrints?.revenue || 0),
        serviceJobs: Number(allServices?.jobs || 0),
        serviceRevenue: round2(allServices?.revenue || 0),
        totalRevenue: round2(Number(allPrints?.revenue || 0) + Number(allServices?.revenue || 0)),
      },
      pendingQrCount: Number(pendingQr?.cnt || 0),
      recentPrints,
      recentServices,
      dbPath: this.dbPath,
    };
  }

  getReport({ fromDate = '', toDate = '' } = {}) {
    const pClauses = [];
    const pParams = [];
    const sClauses = [];
    const sParams = [];

    if (fromDate) {
      pClauses.push('substr(timestamp, 1, 10) >= ?');
      pParams.push(fromDate);
      sClauses.push('substr(timestamp, 1, 10) >= ?');
      sParams.push(fromDate);
    }
    if (toDate) {
      pClauses.push('substr(timestamp, 1, 10) <= ?');
      pParams.push(toDate);
      sClauses.push('substr(timestamp, 1, 10) <= ?');
      sParams.push(toDate);
    }

    const pWhere = pClauses.length ? `WHERE ${pClauses.join(' AND ')}` : '';
    const sWhere = sClauses.length ? `WHERE ${sClauses.join(' AND ')}` : '';

    const bw = this._get(`SELECT COUNT(*) AS jobs, COALESCE(SUM(pages),0) AS pages, COALESCE(SUM(total_cost),0) AS revenue FROM print_jobs ${pWhere ? pWhere + " AND print_type = 'BW'" : "WHERE print_type = 'BW'"};`, pParams);
    const color = this._get(`SELECT COUNT(*) AS jobs, COALESCE(SUM(pages),0) AS pages, COALESCE(SUM(total_cost),0) AS revenue FROM print_jobs ${pWhere ? pWhere + " AND print_type = 'COLOR'" : "WHERE print_type = 'COLOR'"};`, pParams);
    const svc = this._get(`SELECT COUNT(*) AS jobs, COALESCE(SUM(total_price),0) AS revenue FROM service_records ${sWhere};`, sParams);
    const byPrinter = this._all(`SELECT printer_name, COUNT(*) AS jobs, COALESCE(SUM(pages),0) AS pages, COALESCE(SUM(total_cost),0) AS revenue FROM print_jobs ${pWhere} GROUP BY printer_name ORDER BY revenue DESC;`, pParams);
    const byDay = this._all(`SELECT substr(timestamp, 1, 10) AS day, COALESCE(SUM(total_cost),0) AS revenue, COALESCE(SUM(pages),0) AS pages, COUNT(*) AS jobs FROM print_jobs ${pWhere} GROUP BY day ORDER BY day DESC LIMIT 30;`, pParams);
    const printRows = this._all(`SELECT * FROM print_jobs ${pWhere} ORDER BY timestamp DESC;`, pParams);
    const serviceRows = this._all(`SELECT * FROM service_records ${sWhere} ORDER BY timestamp DESC;`, sParams);

    return {
      bw: { jobs: Number(bw?.jobs || 0), pages: Number(bw?.pages || 0), revenue: round2(bw?.revenue || 0) },
      color: { jobs: Number(color?.jobs || 0), pages: Number(color?.pages || 0), revenue: round2(color?.revenue || 0) },
      services: { jobs: Number(svc?.jobs || 0), revenue: round2(svc?.revenue || 0) },
      totalRevenue: round2(Number(bw?.revenue || 0) + Number(color?.revenue || 0) + Number(svc?.revenue || 0)),
      byPrinter,
      byDay,
      printRows,
      serviceRows,
    };
  }

  resetTransactionalData() {
    this.db.run('DELETE FROM print_jobs;');
    this.db.run('DELETE FROM service_records;');
    this.db.run('DELETE FROM qr_jobs;');
    this.db.run('DELETE FROM cups_qr_map;');
    this.persistSync();
    return true;
  }

  close() {
    if (this.db) {
      this.persistSync();
      this.db.close();
      this.db = null;
    }
  }
}

module.exports = {
  PrintXDatabase,
  DEFAULT_SETTINGS,
};
