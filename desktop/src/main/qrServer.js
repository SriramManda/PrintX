'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { PNG } = require('pngjs');
const { calculatePrintCost, parsePageRange, localTimestamp } = require('./billing');
const { detectPageCount } = require('./pageCounter');

let cachedLogoDataUri = null;
let cachedLogoPng = null;

function loadLogoAssets() {
  const logoPath = path.join(__dirname, 'public', 'icon.png');
  if (!fs.existsSync(logoPath)) return { dataUri: '', png: null };
  if (!cachedLogoDataUri) {
    const raw = fs.readFileSync(logoPath);
    cachedLogoDataUri = `data:image/png;base64,${raw.toString('base64')}`;
    try {
      cachedLogoPng = PNG.sync.read(raw);
    } catch {
      cachedLogoPng = null;
    }
  }
  return { dataUri: cachedLogoDataUri, png: cachedLogoPng };
}

function compositeLogoOnQrPng(qrBuf, logoPng) {
  if (!logoPng) return qrBuf;
  const qr = PNG.sync.read(qrBuf);
  const w = qr.width;
  const h = qr.height;

  // Keep logo + padding comfortably inside Error Correction H (30% recovery)
  const badgeSize = Math.round(Math.min(w, h) * 0.22);
  const logoSize = Math.round(badgeSize * 0.80);
  const badgeRadius = Math.round(badgeSize * 0.22);
  const bx0 = Math.floor((w - badgeSize) / 2);
  const by0 = Math.floor((h - badgeSize) / 2);
  const lx0 = Math.floor((w - logoSize) / 2);
  const ly0 = Math.floor((h - logoSize) / 2);

  // Draw white rounded-square badge with subtle border
  for (let y = by0; y < by0 + badgeSize; y += 1) {
    for (let x = bx0; x < bx0 + badgeSize; x += 1) {
      const dx = Math.max(0, Math.max(bx0 + badgeRadius - x, x - (bx0 + badgeSize - 1 - badgeRadius)));
      const dy = Math.max(0, Math.max(by0 + badgeRadius - y, y - (by0 + badgeSize - 1 - badgeRadius)));
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > badgeRadius + 0.5) continue;
      const isBorder = dist > badgeRadius - 2.5;
      const idx = (y * w + x) * 4;
      const val = isBorder ? 226 : 255;
      qr.data[idx] = val;
      qr.data[idx + 1] = val;
      qr.data[idx + 2] = isBorder ? 232 : 255;
      qr.data[idx + 3] = 255;
    }
  }

  // Bilinear-sample logo onto QR center with rounded-square clip + alpha blending
  // (clips 9% margin off icon.png to trim faint outer corner artifacts cleanly)
  const trim = 0.09;
  const logoRadius = Math.round(logoSize * 0.22);
  for (let y = 0; y < logoSize; y += 1) {
    const sy = (trim + (y / (logoSize - 1)) * (1 - 2 * trim)) * (logoPng.height - 1);
    const sy0 = Math.floor(sy);
    const sy1 = Math.min(logoPng.height - 1, sy0 + 1);
    const fy = sy - sy0;

    for (let x = 0; x < logoSize; x += 1) {
      const cdx = Math.max(0, Math.max(logoRadius - x, x - (logoSize - 1 - logoRadius)));
      const cdy = Math.max(0, Math.max(logoRadius - y, y - (logoSize - 1 - logoRadius)));
      const cdist = Math.sqrt(cdx * cdx + cdy * cdy);
      if (cdist > logoRadius + 0.5) continue;

      const sx = (trim + (x / (logoSize - 1)) * (1 - 2 * trim)) * (logoPng.width - 1);
      const sx0 = Math.floor(sx);
      const sx1 = Math.min(logoPng.width - 1, sx0 + 1);
      const fx = sx - sx0;

      const sample = (px, py, c) => logoPng.data[(py * logoPng.width + px) * 4 + c];
      const bilerp = (c) =>
        (1 - fx) * (1 - fy) * sample(sx0, sy0, c) +
        fx * (1 - fy) * sample(sx1, sy0, c) +
        (1 - fx) * fy * sample(sx0, sy1, c) +
        fx * fy * sample(sx1, sy1, c);

      const alpha = (bilerp(3) / 255) * (cdist > logoRadius - 0.5 ? 0.5 : 1);
      if (alpha <= 0.01) continue;
      const idx = ((ly0 + y) * w + (lx0 + x)) * 4;
      qr.data[idx] = Math.round(bilerp(0) * alpha + qr.data[idx] * (1 - alpha));
      qr.data[idx + 1] = Math.round(bilerp(1) * alpha + qr.data[idx + 1] * (1 - alpha));
      qr.data[idx + 2] = Math.round(bilerp(2) * alpha + qr.data[idx + 2] * (1 - alpha));
      qr.data[idx + 3] = 255;
    }
  }

  return PNG.sync.write(qr);
}

const ALLOWED_EXTS = new Set(['.pdf', '.doc', '.docx', '.png', '.jpg', '.jpeg', '.webp', '.txt']);
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

function getLanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('169.254.')) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

/**
 * Minimal, zero-dependency multipart/form-data parser for file uploads.
 */
function parseMultipart(buffer, contentType) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) return { fields: {}, file: null };
  const boundary = Buffer.from(`--${match[1] || match[2]}`);
  const fields = {};
  let file = null;

  let start = buffer.indexOf(boundary);
  while (start !== -1) {
    start += boundary.length;
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break; // closing '--'
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;
    const next = buffer.indexOf(boundary, start);
    if (next === -1) break;

    let partEnd = next;
    if (buffer[partEnd - 2] === 0x0d && buffer[partEnd - 1] === 0x0a) partEnd -= 2;

    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), start);
    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerStr = buffer.slice(start, headerEnd).toString('utf8');
      const body = buffer.slice(headerEnd + 4, partEnd);
      const nameMatch = headerStr.match(/name="([^"]+)"/i);
      const fileMatch = headerStr.match(/filename="([^"]*)"/i);
      if (nameMatch) {
        if (fileMatch && fileMatch[1]) {
          file = {
            field: nameMatch[1],
            filename: path.basename(fileMatch[1]),
            data: body,
          };
        } else {
          fields[nameMatch[1]] = body.toString('utf8');
        }
      }
    }
    start = next;
  }

  return { fields, file };
}

class QrDropServer {
  constructor({ db, uploadsDir, onNewJob, shouldAutoPrint }) {
    this.db = db;
    this.uploadsDir = uploadsDir;
    this.publicDir = path.join(__dirname, 'public');
    this.onNewJob = typeof onNewJob === 'function' ? onNewJob : () => {};
    this.shouldAutoPrint = typeof shouldAutoPrint === 'function' ? shouldAutoPrint : () => false;
    this.server = null;
    this.port = 8095;
    this.running = false;
    this.lastError = null;
    this.qrCache = new Map();
    fs.mkdirSync(this.uploadsDir, { recursive: true });
    this.cleanupExpiredUploads();
    // Periodically purge uploaded files older than 24h for 24/7 cyber cafes
    this.cleanupTimer = setInterval(() => this.cleanupExpiredUploads(), 6 * 3600 * 1000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  cleanupExpiredUploads(maxAgeHours = 24) {
    try {
      const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
      for (const name of fs.readdirSync(this.uploadsDir)) {
        const full = path.join(this.uploadsDir, name);
        const stat = fs.statSync(full);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  getUrls() {
    const settings = this.db.getSettings();
    const sid = encodeURIComponent(settings.shop_id || '');
    const lanIp = getLanIp();
    const relayBase = String(settings.central_relay_url || '').trim().replace(/\/+$/, '');
    return {
      shopId: settings.shop_id || '',
      lanIp,
      port: this.port,
      running: this.running,
      wifiScanUrl: `http://${lanIp}:${this.port}/scan?shop=${sid}`,
      localScanUrl: `http://127.0.0.1:${this.port}/scan?shop=${sid}`,
      relayScanUrl: relayBase ? `${relayBase}/scan?shop=${sid}` : '',
      lastError: this.lastError,
    };
  }

  async generateQrDataUrl(text) {
    const key = String(text || '');
    if (this.qrCache.has(key)) return this.qrCache.get(key);

    const { dataUri } = loadLogoAssets();
    let finalUrl = '';
    if (dataUri) {
      try {
        const svg = await QRCode.toString(key, {
          type: 'svg',
          width: 512,
          margin: 2,
          color: { dark: '#050505', light: '#FFFFFF' },
          errorCorrectionLevel: 'H',
        });
        const vbMatch = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/i);
        const vbSize = vbMatch ? parseFloat(vbMatch[1]) : 41;
        const badgeSize = vbSize * 0.22;
        const logoSize = badgeSize * 0.80;
        const bx = (vbSize - badgeSize) / 2;
        const by = (vbSize - badgeSize) / 2;
        const lx = (vbSize - logoSize) / 2;
        const ly = (vbSize - logoSize) / 2;
        const radius = badgeSize * 0.22;
        const logoRadius = logoSize * 0.22;
        const imgPad = logoSize * 0.11;
        const overlay =
          `<defs><clipPath id="px-logo-clip"><rect x="${lx.toFixed(2)}" y="${ly.toFixed(2)}" width="${logoSize.toFixed(2)}" height="${logoSize.toFixed(2)}" rx="${logoRadius.toFixed(2)}" ry="${logoRadius.toFixed(2)}"/></clipPath></defs>` +
          `<rect x="${bx.toFixed(2)}" y="${by.toFixed(2)}" width="${badgeSize.toFixed(2)}" height="${badgeSize.toFixed(2)}" rx="${radius.toFixed(2)}" ry="${radius.toFixed(2)}" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="${(vbSize * 0.008).toFixed(3)}"/>` +
          `<image href="${dataUri}" x="${(lx - imgPad).toFixed(2)}" y="${(ly - imgPad).toFixed(2)}" width="${(logoSize + 2 * imgPad).toFixed(2)}" height="${(logoSize + 2 * imgPad).toFixed(2)}" clip-path="url(#px-logo-clip)" preserveAspectRatio="xMidYMid slice"/>`;
        const brandedSvg = svg.replace('</svg>', `${overlay}</svg>`);
        finalUrl = `data:image/svg+xml;base64,${Buffer.from(brandedSvg, 'utf8').toString('base64')}`;
      } catch {
        finalUrl = '';
      }
    }

    if (!finalUrl) {
      finalUrl = await QRCode.toDataURL(key, {
        width: 512,
        margin: 2,
        color: { dark: '#050505', light: '#FFFFFF' },
        errorCorrectionLevel: 'H',
      });
    }

    if (this.qrCache.size > 16) this.qrCache.clear();
    this.qrCache.set(key, finalUrl);
    return finalUrl;
  }

  async generateQrPngBuffer(text) {
    const rawQr = await QRCode.toBuffer(String(text || ''), {
      width: 900,
      margin: 2,
      color: { dark: '#050505', light: '#FFFFFF' },
      errorCorrectionLevel: 'H',
    });
    const { png } = loadLogoAssets();
    return compositeLogoOnQrPng(rawQr, png);
  }

  start() {
    if (this.server) return Promise.resolve(this.getUrls());
    const preferredPort = Number(this.db.getSettings().qr_port || 8095);

    return new Promise((resolve) => {
      const tryListen = (portToTry) => {
        const srv = http.createServer((req, res) => this._handle(req, res));
        srv.on('error', (err) => {
          if (err.code === 'EADDRINUSE' && portToTry < preferredPort + 20) {
            tryListen(portToTry + 1);
          } else {
            this.lastError = err.message;
            this.running = false;
            resolve(this.getUrls());
          }
        });
        srv.listen(portToTry, '0.0.0.0', () => {
          this.server = srv;
          this.port = portToTry;
          this.running = true;
          this.lastError = null;
          resolve(this.getUrls());
        });
      };
      tryListen(preferredPort);
    });
  }

  stop() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    return new Promise((resolve) => {
      if (!this.server) {
        this.running = false;
        return resolve();
      }
      this.server.close(() => {
        this.server = null;
        this.running = false;
        resolve();
      });
    });
  }

  _sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  _sendFile(res, filePath, contentType) {
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': data.length,
      });
      res.end(data);
    });
  }

  _handle(req, res) {
    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    const pathname = parsedUrl.pathname;

    if (req.method === 'GET') {
      if (pathname === '/' || pathname === '/scan' || pathname === '/scan/' || pathname === '/scan.html') {
        return this._sendFile(res, path.join(this.publicDir, 'scan.html'), 'text/html; charset=utf-8');
      }
      if (pathname === '/scan.css' || pathname === '/styles.css') {
        return this._sendFile(res, path.join(this.publicDir, 'scan.css'), 'text/css; charset=utf-8');
      }
      if (pathname === '/icon.png') {
        return this._sendFile(res, path.join(this.publicDir, 'icon.png'), 'image/png');
      }
      if (pathname === '/api/health') {
        const s = this.db.getSettings();
        return this._sendJson(res, 200, { ok: true, shop_id: s.shop_id, version: '3.1.6' });
      }
      if (pathname === '/api/info') {
        const s = this.db.getSettings();
        return this._sendJson(res, 200, {
          shop_id: s.shop_id,
          shop_name: s.shop_name,
          settings: {
            bw_price: s.bw_price,
            color_price: s.color_price,
            duplex_discount_percent: s.duplex_discount_percent,
            a3_multiplier: s.a3_multiplier,
            staple_fee: s.staple_fee,
            spiral_fee: s.spiral_fee,
            currency: s.currency,
          },
        });
      }
      if (pathname === '/api/status') {
        const token = (parsedUrl.searchParams.get('token') || '').trim();
        const job = token ? this.db.getQrJobByToken(token) : null;
        if (!job) return this._sendJson(res, 404, { error: 'Token not found' });
        return this._sendJson(res, 200, {
          token: job.token,
          status: job.status,
          payment_status: job.payment_status,
          dispatch_note: job.dispatch_note,
          cost: job.cost,
          filename: job.filename,
        });
      }
      return this._sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method === 'POST' && pathname === '/api/upload') {
      return this._handleUpload(req, res);
    }

    this._sendJson(res, 404, { error: 'Not found' });
  }

  _handleUpload(req, res) {
    const ctype = req.headers['content-type'] || '';
    if (!ctype.includes('multipart/form-data')) {
      return this._sendJson(res, 400, { error: 'Expected multipart/form-data upload.' });
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_UPLOAD_BYTES + 1024 * 256) {
        aborted = true;
        this._sendJson(res, 413, { error: 'File too large. Maximum allowed size is 25 MB.' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const buf = Buffer.concat(chunks);
        const { fields, file } = parseMultipart(buf, ctype);
        const settings = this.db.getSettings();

        const providedShop = String(fields.shop_id || '').trim();
        if (providedShop && providedShop !== settings.shop_id) {
          return this._sendJson(res, 403, { error: 'This QR code has expired or belongs to another shop. Please scan the latest QR on the counter.' });
        }

        if (!file || !file.data || file.data.length === 0) {
          return this._sendJson(res, 400, { error: 'Please select a file to upload.' });
        }
        if (file.data.length > MAX_UPLOAD_BYTES) {
          return this._sendJson(res, 400, { error: 'Maximum file size is 25 MB.' });
        }

        const ext = path.extname(file.filename).toLowerCase();
        if (!ALLOWED_EXTS.has(ext)) {
          return this._sendJson(res, 400, { error: 'Supported files: PDF, DOC, DOCX, JPG, PNG, WEBP, TXT.' });
        }

        const jobId = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const storedName = `${jobId}${ext}`;
        const storedPath = path.join(this.uploadsDir, storedName);
        fs.writeFileSync(storedPath, file.data);

        const detected = detectPageCount(storedPath, ext);
        const manualRaw = parseInt(fields.manual_pages, 10);
        const totalPages = detected.autoDetected
          ? detected.pages
          : (Number.isFinite(manualRaw) && manualRaw >= 1 ? manualRaw : 1);

        const pageRange = String(fields.page_range || 'all').trim().slice(0, 40);
        const pages = parsePageRange(totalPages, pageRange);
        const copies = Math.max(1, Math.min(200, parseInt(fields.copies, 10) || 1));
        const mode = String(fields.mode || 'BW').toUpperCase() === 'COLOR' ? 'COLOR' : 'BW';
        const sides = String(fields.sides || 'ONE_SIDED').toUpperCase() === 'TWO_SIDED' ? 'TWO_SIDED' : 'ONE_SIDED';
        const paperSize = ['A4', 'A3', 'Letter', 'Legal'].includes(fields.paper_size) ? fields.paper_size : 'A4';
        const orientation = String(fields.orientation || 'PORTRAIT').toUpperCase() === 'LANDSCAPE' ? 'LANDSCAPE' : 'PORTRAIT';
        const binding = ['NONE', 'STAPLE', 'SPIRAL'].includes(fields.binding) ? fields.binding : 'NONE';

        const { totalCost } = calculatePrintCost({
          pages,
          copies,
          mode,
          sides,
          paperSize,
          binding,
          settings,
        });

        const autoGo = Boolean(this.shouldAutoPrint());
        const saved = this.db.addQrJob({
          id: jobId,
          filename: file.filename,
          stored_name: storedName,
          ext,
          size_bytes: file.data.length,
          total_pages: totalPages,
          pages,
          page_range: pageRange,
          copies,
          mode,
          sides,
          paper_size: paperSize,
          orientation,
          binding,
          customer_name: String(fields.customer_name || 'Walk-in Customer').trim().slice(0, 60),
          customer_phone: String(fields.customer_phone || '').trim().slice(0, 24),
          notes: String(fields.notes || '').trim().slice(0, 200),
          shop_id: settings.shop_id,
          origin: 'wifi',
          cost: totalCost,
          status: autoGo ? 'printing' : 'awaiting_approval',
          payment_status: 'pending',
          dispatch_note: autoGo
            ? 'Auto-print (session access granted) — queued for printer'
            : 'Received at counter — waiting for approval',
          created_at: localTimestamp(),
        });

        this.onNewJob(saved, { autoPrint: autoGo });
        return this._sendJson(res, 201, { job: saved });
      } catch (err) {
        return this._sendJson(res, 500, { error: err.message || 'Upload failed.' });
      }
    });
  }
}

module.exports = {
  QrDropServer,
  getLanIp,
};
