'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { localTimestamp } = require('./billing');

function requestJson(urlStr, { method = 'GET', headers = {}, body = null, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const lib = parsed.protocol === 'https:' ? https : http;
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = lib.request(
      parsed,
      {
        method,
        timeout,
        headers: {
          ...headers,
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': payload.length,
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : {};
          } catch {
            json = { raw: text };
          }
          resolve({ status: res.statusCode || 0, data: json });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Relay timeout'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function downloadBinary(urlStr, { headers = {}, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request(parsed, { method: 'GET', timeout, headers }, (res) => {
      if ((res.statusCode || 0) >= 400) {
        return reject(new Error(`Relay download failed (${res.statusCode})`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('Relay download timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Outbound Cloud Relay sync client for 4G/5G QR Drop.
 * Uses only Node's built-in http/https — zero extra tools required.
 */
class RelaySyncClient {
  constructor({ db, uploadsDir, onNewJob, onStatusChange, shouldAutoPrint }) {
    this.db = db;
    this.uploadsDir = uploadsDir;
    this.onNewJob = typeof onNewJob === 'function' ? onNewJob : () => {};
    this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : () => {};
    this.shouldAutoPrint = typeof shouldAutoPrint === 'function' ? shouldAutoPrint : () => false;
    this.timer = null;
    this.syncing = false;
    this.stopped = false;
    this.baseIntervalMs = 20000;
    this.currentIntervalMs = 20000;
    this.maxBackoffMs = 60000;
    this.consecutiveErrors = 0;
    this.lastRegisteredAt = 0;
    this.registerIntervalMs = 5 * 60 * 1000;
    this.status = {
      state: 'idle', // idle | connected | offline | disabled
      lastSync: null,
      lastError: null,
    };
  }

  getStatus() {
    return { ...this.status };
  }

  _setStatus(state, lastError = null) {
    this.status = {
      state,
      lastSync: state === 'connected' ? localTimestamp() : this.status.lastSync,
      lastError,
    };
    this.onStatusChange(this.getStatus());
  }

  _scheduleNext(delayMs) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      await this.syncNow();
      this._scheduleNext(this.currentIntervalMs);
    }, delayMs);
    if (this.timer.unref) this.timer.unref();
  }

  start(intervalMs = 20000) {
    this.stopped = false;
    this.baseIntervalMs = Math.max(5000, intervalMs);
    this.currentIntervalMs = this.baseIntervalMs;
    if (this.timer) return;
    // Register & pull shortly after app start, then poll at 20s (keeps 15+ 24/7 shops under 100k req/day free tier)
    this._scheduleNext(1200);
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async registerShop() {
    const s = this.db.getSettings({ includeSecrets: true });
    const base = String(s.central_relay_url || '').trim().replace(/\/+$/, '');
    if (!base) {
      this._setStatus('disabled', null);
      return false;
    }
    try {
      const res = await requestJson(`${base}/api/shop/register`, {
        method: 'POST',
        body: {
          shop_id: s.shop_id,
          shop_key: s.shop_key,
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
        },
        timeout: 15000,
      });
      if (res.status >= 200 && res.status < 300) {
        this.lastRegisteredAt = Date.now();
        this.consecutiveErrors = 0;
        this.currentIntervalMs = this.baseIntervalMs;
        this._setStatus('connected', null);
        return true;
      }
      this.consecutiveErrors += 1;
      this.currentIntervalMs = Math.min(this.maxBackoffMs, this.baseIntervalMs * Math.pow(2, Math.min(3, this.consecutiveErrors)));
      this._setStatus('offline', res.data?.error || `HTTP ${res.status}`);
      return false;
    } catch (err) {
      this.consecutiveErrors += 1;
      this.currentIntervalMs = Math.min(this.maxBackoffMs, this.baseIntervalMs * Math.pow(2, Math.min(3, this.consecutiveErrors)));
      this._setStatus('offline', err.message || 'Unreachable');
      return false;
    }
  }

  async ackJob(jobId, { status, payment_status, dispatch_note, delete_file = false }) {
    const s = this.db.getSettings({ includeSecrets: true });
    const base = String(s.central_relay_url || '').trim().replace(/\/+$/, '');
    if (!base || !s.shop_id || !s.shop_key) return;
    try {
      await requestJson(`${base}/api/shop/jobs/${encodeURIComponent(jobId)}/ack`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.shop_key}` },
        body: {
          shop_id: s.shop_id,
          status,
          payment_status,
          dispatch_note,
          delete_file,
        },
      });
    } catch {
      // Non-fatal
    }
  }

  async syncNow() {
    if (this.syncing) return;
    const s = this.db.getSettings({ includeSecrets: true });
    const base = String(s.central_relay_url || '').trim().replace(/\/+$/, '');
    if (!base) {
      this._setStatus('disabled', null);
      return;
    }
    this.syncing = true;
    try {
      // Only re-register on startup, offline recovery, or every 5 minutes (saves ~50% relay traffic)
      const needsRegister =
        this.lastRegisteredAt === 0 ||
        this.status.state !== 'connected' ||
        Date.now() - this.lastRegisteredAt > this.registerIntervalMs;

      if (needsRegister) {
        const ok = await this.registerShop();
        if (!ok) return;
      }

      let pullRes = await requestJson(
        `${base}/api/shop/pull?shop=${encodeURIComponent(s.shop_id)}`,
        { headers: { Authorization: `Bearer ${s.shop_key}` } }
      );
      if (pullRes.status === 401 || pullRes.status === 404) {
        const ok = await this.registerShop();
        if (!ok) return;
        pullRes = await requestJson(
          `${base}/api/shop/pull?shop=${encodeURIComponent(s.shop_id)}`,
          { headers: { Authorization: `Bearer ${s.shop_key}` } }
        );
      }
      if (pullRes.status !== 200) {
        this.consecutiveErrors += 1;
        this.currentIntervalMs = Math.min(this.maxBackoffMs, this.baseIntervalMs * Math.pow(2, Math.min(3, this.consecutiveErrors)));
        this._setStatus('offline', pullRes.data?.error || `HTTP ${pullRes.status}`);
        return;
      }

      const jobs = Array.isArray(pullRes.data?.jobs) ? pullRes.data.jobs : [];
      for (const rj of jobs) {
        if (!rj || !rj.id) continue;
        // Skip if already downloaded
        if (this.db.getQrJob(`relay_${rj.id}`)) continue;

        const ext = rj.ext || path.extname(rj.filename || '').toLowerCase() || '.pdf';
        const storedName = `relay_${rj.id}${ext}`;
        const storedPath = path.join(this.uploadsDir, storedName);

        try {
          const raw = await downloadBinary(
            `${base}/api/shop/jobs/${encodeURIComponent(rj.id)}/file?shop=${encodeURIComponent(s.shop_id)}`,
            { headers: { Authorization: `Bearer ${s.shop_key}` } }
          );
          fs.writeFileSync(storedPath, raw);
        } catch (err) {
          console.error('[Relay] File download failed:', err.message);
          continue;
        }

        const autoGo = Boolean(this.shouldAutoPrint());
        const saved = this.db.addQrJob({
          id: `relay_${rj.id}`,
          token: rj.token || undefined,
          filename: rj.filename || 'document',
          stored_name: storedName,
          ext,
          size_bytes: rj.size_bytes || 0,
          total_pages: rj.total_pages || 1,
          pages: rj.pages || 1,
          page_range: rj.page_range || 'all',
          copies: rj.copies || 1,
          mode: rj.mode || 'BW',
          sides: rj.sides || 'ONE_SIDED',
          paper_size: rj.paper_size || 'A4',
          orientation: rj.orientation || 'PORTRAIT',
          binding: rj.binding || 'NONE',
          customer_name: rj.customer_name || 'Walk-in Customer',
          customer_phone: rj.customer_phone || '',
          notes: rj.notes || '',
          shop_id: s.shop_id,
          origin: 'cloud_4g5g',
          cost: rj.cost || 0,
          status: autoGo ? 'printing' : 'awaiting_approval',
          payment_status: 'pending',
          dispatch_note: autoGo
            ? 'Auto-print (session access granted) — queued for printer'
            : 'Received via 4G/5G Relay — waiting for approval',
          created_at: rj.created_at || localTimestamp(),
        });

        await this.ackJob(rj.id, {
          status: autoGo ? 'printing' : 'received',
          payment_status: 'pending',
          dispatch_note: autoGo
            ? 'Auto-print (session access granted) — sending to printer'
            : 'Received by shop PC — waiting for approval',
          delete_file: true,
        });

        this.onNewJob(saved, { autoPrint: autoGo });
      }

      this.consecutiveErrors = 0;
      this.currentIntervalMs = this.baseIntervalMs;
      this._setStatus('connected', null);
    } catch (err) {
      this.consecutiveErrors += 1;
      this.currentIntervalMs = Math.min(this.maxBackoffMs, this.baseIntervalMs * Math.pow(2, Math.min(3, this.consecutiveErrors)));
      this._setStatus('offline', err.message || 'Sync error');
    } finally {
      this.syncing = false;
    }
  }
}

module.exports = {
  RelaySyncClient,
};
