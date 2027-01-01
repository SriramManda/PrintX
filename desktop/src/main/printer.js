'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { normalizePageRangeArg } = require('./billing');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function resolveSumatraPdfPath() {
  const candidates = [
    process.resourcesPath
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'pdf-to-printer', 'dist', 'SumatraPDF-3.4.6-32.exe')
      : null,
    path.join(__dirname, '..', '..', 'node_modules', 'pdf-to-printer', 'dist', 'SumatraPDF-3.4.6-32.exe'),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function mapPaperSize(paperSize) {
  const upper = String(paperSize || 'A4').toUpperCase();
  if (upper === 'A3') return 'A3';
  if (upper === 'LETTER') return 'Letter';
  if (upper === 'LEGAL') return 'Legal';
  return 'A4';
}

function parsePageRangesForElectron(totalPages, rangeStr) {
  const normalized = normalizePageRangeArg(totalPages, rangeStr);
  if (!normalized) return undefined;
  const ranges = [];
  for (const part of normalized.split(',')) {
    const dash = part.match(/^(\d+)-(\d+)$/);
    if (dash) {
      ranges.push({ from: parseInt(dash[1], 10) - 1, to: parseInt(dash[2], 10) - 1 });
    } else if (/^\d+$/.test(part)) {
      const idx = parseInt(part, 10) - 1;
      ranges.push({ from: idx, to: idx });
    }
  }
  return ranges.length > 0 ? ranges : undefined;
}

function runCmd(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err,
      });
    });
  });
}

async function printWithElectronWindow(filePath, ext, job, targetPrinter) {
  let BrowserWindow;
  try {
    ({ BrowserWindow } = require('electron'));
  } catch {
    return { ok: false, note: 'Electron printing engine unavailable — click Open File to print manually.' };
  }
  if (!BrowserWindow) {
    return { ok: false, note: 'Electron printing engine unavailable — click Open File to print manually.' };
  }

  const landscape = String(job.orientation || '').toUpperCase() === 'LANDSCAPE';
  const copies = Math.max(1, Math.min(200, parseInt(job.copies, 10) || 1));
  const color = String(job.mode || 'BW').toUpperCase() === 'COLOR';
  const duplexMode = String(job.sides || '').toUpperCase() === 'TWO_SIDED' ? 'longEdge' : 'simplex';
  const pageSize = mapPaperSize(job.paper_size);

  let htmlContent = '';
  if (IMAGE_EXTS.has(ext)) {
    const imgUrl = pathToFileURL(filePath).href;
    htmlContent = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      @page { size: ${pageSize} ${landscape ? 'landscape' : 'portrait'}; margin: 6mm; }
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #fff; display: flex; align-items: center; justify-content: center; }
      img { max-width: 100%; max-height: 100%; width: auto; height: auto; object-fit: contain; image-orientation: from-image; ${color ? '' : 'filter: grayscale(100%);'} }
    </style></head><body><img src="${escapeHtml(imgUrl)}" alt="" /></body></html>`;
  } else {
    let text = '';
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      return { ok: false, note: 'Could not read text file — click Open File to print manually.' };
    }
    htmlContent = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      @page { size: ${pageSize} ${landscape ? 'landscape' : 'portrait'}; margin: 12mm; }
      html, body { margin: 0; padding: 0; background: #fff; color: #000; }
      pre { margin: 0; font-family: Consolas, "Courier New", monospace; font-size: 10.5pt; line-height: 1.4; white-space: pre-wrap; word-wrap: break-word; }
    </style></head><body><pre>${escapeHtml(text)}</pre></body></html>`;
  }

  let win = null;
  try {
    win = new BrowserWindow({
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out loading file for printing')), 12000);
      win.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        resolve();
      });
      win.webContents.once('did-fail-load', (_evt, _code, desc) => {
        clearTimeout(timer);
        reject(new Error(desc || 'Failed to render file for printing'));
      });
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(htmlContent)}`).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // Ensure images are completely decoded before printing
    if (IMAGE_EXTS.has(ext)) {
      await win.webContents.executeJavaScript(
        'new Promise((r) => { const i = document.querySelector("img"); if (!i || i.complete) return r(); i.onload = r; i.onerror = r; setTimeout(r, 4000); })'
      ).catch(() => {});
    }

    const printOpts = {
      silent: true,
      printBackground: true,
      color,
      copies,
      landscape,
      duplexMode,
      pageSize,
    };
    if (targetPrinter) {
      printOpts.deviceName = targetPrinter;
    }
    if (!IMAGE_EXTS.has(ext)) {
      const pageRanges = parsePageRangesForElectron(job.total_pages || job.pages || 1, job.page_range);
      if (pageRanges) printOpts.pageRanges = pageRanges;
    }

    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, reason: 'Printer timed out while spooling' }), 25000);
      win.webContents.print(printOpts, (success, failureReason) => {
        clearTimeout(timer);
        resolve({ ok: Boolean(success), reason: failureReason || '' });
      });
    });

    if (result.ok) {
      return { ok: true, note: `Sent to ${targetPrinter || 'default Windows printer'}` };
    }
    return {
      ok: false,
      note: result.reason
        ? `Printer error: ${result.reason} — click Open File to print manually.`
        : 'Printer rejected job — click Open File to print manually.',
    };
  } catch (err) {
    return {
      ok: false,
      note: `${err.message || 'Could not auto-print'} — click Open File to print manually.`,
    };
  } finally {
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }
}

class PrintManager {
  constructor(db, onJobDetected, onQueueChange) {
    this.db = db;
    this.onJobDetected = typeof onJobDetected === 'function' ? onJobDetected : () => {};
    this.onQueueChange = typeof onQueueChange === 'function' ? onQueueChange : () => {};
    this.printers = [];
    this.seenKeys = new Set();
    this.pollTimer = null;
    this.polling = false;
    this.queue = [];
    this.processingQueue = false;
    this.paused = false;
    this.activeItem = null;
    this.platform = process.platform;
  }

  getQueueState() {
    const active = this.activeItem
      ? {
          jobId: this.activeItem.job.id,
          token: this.activeItem.job.token,
          filename: this.activeItem.job.filename,
          printerName: this.activeItem.printerName || '',
          startedAt: this.activeItem.startedAt,
          elapsedMs: Math.max(0, Date.now() - this.activeItem.startedAt),
        }
      : null;

    return {
      paused: this.paused,
      active,
      pending: this.queue.map((item, idx) => ({
        position: idx + 1,
        jobId: item.job.id,
        token: item.job.token,
        filename: item.job.filename,
        pages: item.job.pages,
        copies: item.job.copies,
        mode: item.job.mode,
        printerName: item.printerName || '',
        enqueuedAt: item.enqueuedAt || Date.now(),
      })),
    };
  }

  _emitQueueChange() {
    try {
      this.onQueueChange(this.getQueueState());
    } catch {
      // Ignore listener errors
    }
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this._emitQueueChange();
    if (!this.paused) {
      this._drainQueue();
    }
    return this.getQueueState();
  }

  reorderQueue(jobId, direction) {
    const id = String(jobId);
    const idx = this.queue.findIndex((item) => String(item.job.id) === id);
    if (idx === -1) return this.getQueueState();

    if (direction === 'up' && idx > 0) {
      const [item] = this.queue.splice(idx, 1);
      this.queue.splice(idx - 1, 0, item);
    } else if (direction === 'down' && idx < this.queue.length - 1) {
      const [item] = this.queue.splice(idx, 1);
      this.queue.splice(idx + 1, 0, item);
    } else if (direction === 'top' && idx > 0) {
      const [item] = this.queue.splice(idx, 1);
      this.queue.unshift(item);
    }
    this._emitQueueChange();
    return this.getQueueState();
  }

  async stopJob(jobId) {
    const id = String(jobId);

    // 1) If still waiting in queue, remove immediately before printing starts
    const qIdx = this.queue.findIndex((item) => String(item.job.id) === id);
    if (qIdx !== -1) {
      const [removed] = this.queue.splice(qIdx, 1);
      const note = 'Cancelled from queue by owner';
      this.db.updateQrJobStatus(removed.job.id, 'cancelled', note);
      if (removed.onStatus) removed.onStatus('cancelled', note);
      this._emitQueueChange();
      return { ok: true, stopped: 'queued', jobId: removed.job.id, queueState: this.getQueueState() };
    }

    // 2) If currently printing, kill active process and cancel in OS spooler
    if (this.activeItem && String(this.activeItem.job.id) === id) {
      const item = this.activeItem;
      item.cancelled = true;
      const elapsedSec = Math.max(1, Math.round((Date.now() - item.startedAt) / 1000));

      if (typeof item.cancelFn === 'function') {
        try {
          item.cancelFn();
        } catch {
          // Best effort
        }
      }

      if (this.platform === 'win32') {
        // Best-effort: terminate bundled SumatraPDF and remove matching job from Windows print spooler
        await runCmd('taskkill', ['/IM', 'SumatraPDF-3.4.6-32.exe', '/F', '/T'], 4000);
        const safeToken = String(item.job.token || '').replace(/'/g, "''");
        const safeFile = path.basename(String(item.job.filename || '')).replace(/'/g, "''");
        if (safeToken || safeFile) {
          const psCancel = `Get-Printer | ForEach-Object { Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue } | Where-Object { ($_.DocumentName -like '*${safeToken}*') -or ($_.DocumentName -like '*${safeFile}*') } | Remove-PrintJob -ErrorAction SilentlyContinue`;
          await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCancel], 6000);
        }
      } else if (item.cupsRequestId) {
        await runCmd('cancel', [item.cupsRequestId], 5000);
      }

      const note = `Stopped by owner after ${elapsedSec}s`;
      this.db.updateQrJobStatus(item.job.id, 'cancelled', note);
      if (item.onStatus) item.onStatus('cancelled', note);
      this._emitQueueChange();
      return { ok: true, stopped: 'active', jobId: item.job.id, queueState: this.getQueueState() };
    }

    return { ok: false, error: 'Job is not currently queued or printing.', queueState: this.getQueueState() };
  }

  async listPrinters() {
    if (this.platform === 'win32') {
      const ps = 'Get-CimInstance -ClassName Win32_Printer | Select-Object Name, PrinterStatus, WorkOffline, Default | ConvertTo-Json -Compress';
      const res = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 9000);
      if (res.ok && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout.trim());
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          this.printers = arr
            .filter((p) => p && p.Name)
            .map((p) => ({
              name: String(p.Name),
              status: p.WorkOffline
                ? 'offline'
                : (p.PrinterStatus === 3 || p.PrinterStatus === 0 || String(p.PrinterStatus).toLowerCase() === 'normal')
                  ? 'ready'
                  : (p.PrinterStatus === 4 ? 'printing' : String(p.PrinterStatus || 'ready')),
              isDefault: Boolean(p.Default),
            }));
          return this.printers;
        } catch {
          // Fall through to Get-Printer
        }
      }
      const fallbackPs = 'Get-Printer | Select-Object Name, PrinterStatus, Default | ConvertTo-Json -Compress';
      const fbRes = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', fallbackPs], 9000);
      if (fbRes.ok && fbRes.stdout.trim()) {
        try {
          const parsed = JSON.parse(fbRes.stdout.trim());
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          this.printers = arr
            .filter((p) => p && p.Name)
            .map((p) => ({
              name: String(p.Name),
              status: p.PrinterStatus === 0 || String(p.PrinterStatus).toLowerCase() === 'normal' ? 'ready' : String(p.PrinterStatus || 'ready'),
              isDefault: Boolean(p.Default),
            }));
          return this.printers;
        } catch {
          // Fall through
        }
      }
      return this.printers;
    }

    // macOS / Linux via CUPS lpstat
    const [listRes, defRes] = await Promise.all([
      runCmd('lpstat', ['-p']),
      runCmd('lpstat', ['-d']),
    ]);

    let defaultPrinter = '';
    const defMatch = defRes.stdout.match(/system default destination:\s*(.+)/i);
    if (defMatch) defaultPrinter = defMatch[1].trim();

    const found = [];
    for (const line of listRes.stdout.split(/\r?\n/)) {
      const m = line.match(/^printer\s+(\S+)\s+(.*)$/i);
      if (m) {
        const name = m[1];
        const rest = m[2].toLowerCase();
        const status = rest.includes('disabled') ? 'offline' : rest.includes('printing') ? 'printing' : 'ready';
        found.push({ name, status, isDefault: name === defaultPrinter });
      }
    }
    this.printers = found;
    return this.printers;
  }

  startMonitoring(intervalMs = 5000) {
    if (this.pollTimer) return;
    // Seed initial seen jobs silently so opening the app doesn't re-bill old history
    this._pollOnce(true).catch(() => {});
    this.pollTimer = setInterval(() => {
      const settings = this.db.getSettings();
      if (!settings.auto_monitor) return;
      this._pollOnce(false).catch(() => {});
    }, intervalMs);
  }

  stopMonitoring() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async _pollOnce(seedOnly) {
    if (this.polling) return;
    this.polling = true;
    try {
      if (this.platform === 'win32') {
        await this._pollWindows(seedOnly);
      } else {
        await this._pollCups(seedOnly);
      }
    } finally {
      this.polling = false;
    }
  }

  async _pollCups(seedOnly) {
    const res = await runCmd('lpstat', ['-W', 'completed', '-o']);
    if (!res.ok) return;
    const settings = this.db.getSettings();
    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(0, 40)) {
      const m = line.match(/^(\S+-\d+)\s+(\S+)\s+(\d+)\s+(.+)$/);
      if (!m) continue;
      const [, jobKey, user] = m;
      if (this.seenKeys.has(jobKey)) continue;
      this.seenKeys.add(jobKey);
      if (seedOnly) continue;

      const printerName = jobKey.replace(/-\d+$/, '');
      const added = this.db.addPrintJob({
        operator_id: user || 'ADMIN',
        computer_name: os.hostname(),
        printer_name: printerName,
        document_name: `CUPS Print ${jobKey}`,
        source_job_key: `CUPS:${jobKey}`,
        pages: 1,
        print_type: 'BW',
        paper_size: 'A4',
        price_per_page: Number(settings.bw_price || 2),
        total_cost: Number(settings.bw_price || 2),
        needs_review: true,
        source: 'AUTO_CUPS',
      });
      if (added) {
        this.onJobDetected(added);
      }
    }
  }

  async _pollWindows(seedOnly) {
    const ps = 'Get-Printer | ForEach-Object { Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue } | Select-Object Id, PrinterName, DocumentName, UserName, TotalPages | ConvertTo-Json -Compress';
    const res = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 9000);
    if (!res.ok || !res.stdout.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      return;
    }
    const jobs = Array.isArray(parsed) ? parsed : [parsed];
    const settings = this.db.getSettings();
    for (const j of jobs) {
      if (!j || !j.PrinterName || j.Id == null) continue;
      const jobKey = `WIN:${j.PrinterName}:${j.Id}`;
      if (this.seenKeys.has(jobKey)) continue;
      this.seenKeys.add(jobKey);
      if (seedOnly) continue;

      const pages = Math.max(1, parseInt(j.TotalPages, 10) || 1);
      const bwRate = Number(settings.bw_price || 2);
      const added = this.db.addPrintJob({
        operator_id: String(j.UserName || 'ADMIN'),
        computer_name: os.hostname(),
        printer_name: String(j.PrinterName),
        document_name: String(j.DocumentName || `Print Job #${j.Id}`),
        source_job_key: jobKey,
        pages,
        print_type: 'BW',
        paper_size: 'A4',
        price_per_page: bwRate,
        total_cost: Number((pages * bwRate).toFixed(2)),
        needs_review: true,
        source: 'AUTO_WIN',
      });
      if (added) {
        this.onJobDetected(added);
      }
    }
  }

  enqueueQrPrint(job, filePath, printerName, onStatus) {
    // Avoid double-enqueueing the same job ID
    if (
      (this.activeItem && String(this.activeItem.job.id) === String(job.id)) ||
      this.queue.some((q) => String(q.job.id) === String(job.id))
    ) {
      return this.getQueueState();
    }
    this.queue.push({ job, filePath, printerName, onStatus, enqueuedAt: Date.now() });
    this.db.updateQrJobStatus(job.id, 'queued', this.paused ? 'Paused in queue' : 'Queued for printer');
    if (onStatus) onStatus('queued', this.paused ? 'Paused in queue' : 'Queued for printer');
    this._emitQueueChange();
    this._drainQueue();
    return this.getQueueState();
  }

  async _drainQueue() {
    if (this.processingQueue) return;
    this.processingQueue = true;
    try {
      while (this.queue.length > 0 && !this.paused) {
        const item = this.queue.shift();
        const { job, filePath, printerName, onStatus } = item;
        if (!filePath || !fs.existsSync(filePath)) {
          this.db.updateQrJobStatus(job.id, 'error', 'Uploaded file missing on disk');
          if (onStatus) onStatus('error', 'Uploaded file missing on disk');
          this._emitQueueChange();
          continue;
        }

        item.startedAt = Date.now();
        item.cancelled = false;
        item.cancelFn = null;
        item.cupsRequestId = null;
        this.activeItem = item;

        this.db.updateQrJobStatus(job.id, 'printing', 'Sending to printer...');
        if (onStatus) onStatus('printing', 'Sending to printer...');
        this._emitQueueChange();

        const result = await this.dispatchFileToPrinter(filePath, job, printerName, item);
        const elapsedSec = Math.max(1, Math.round((Date.now() - item.startedAt) / 1000));
        this.activeItem = null;

        if (item.cancelled) {
          this._emitQueueChange();
          continue;
        }

        if (result.ok) {
          const noteWithTime = `${result.note} · ${elapsedSec}s`;
          this.db.updateQrJobStatus(job.id, 'printed', noteWithTime);
          if (onStatus) onStatus('printed', noteWithTime);
        } else {
          this.db.updateQrJobStatus(job.id, 'ready_manual', result.note);
          if (onStatus) onStatus('ready_manual', result.note);
        }
        this._emitQueueChange();
      }
    } finally {
      this.activeItem = null;
      this.processingQueue = false;
      this._emitQueueChange();
    }
  }

  async dispatchFileToPrinter(filePath, job, preferredPrinter, activeItem = null) {
    const settings = this.db.getSettings();
    const targetPrinter = preferredPrinter || settings.default_printer || '';
    const rangeArg = normalizePageRangeArg(job.total_pages || job.pages || 1, job.page_range);

    if (this.platform === 'win32') {
      const ext = path.extname(job.filename || filePath).toLowerCase();
      if (this.printers.length === 0) {
        await this.listPrinters().catch(() => {});
      }
      const defaultObj = this.printers.find((p) => p.isDefault) || this.printers[0] || null;
      const resolvedPrinter = targetPrinter || (defaultObj ? defaultObj.name : '');

      if (!resolvedPrinter) {
        return {
          ok: false,
          note: 'No printer connected on Windows — connect a printer in Settings or click Open File to print manually.',
        };
      }

      if (ext === '.doc' || ext === '.docx') {
        return {
          ok: false,
          note: 'Word files (.doc/.docx) cannot print silently — click Open File to print from Word/LibreOffice.',
        };
      }

      // 1) PDFs: print silently via bundled SumatraPDF (pdf-to-printer) with full options
      if (ext === '.pdf') {
        try {
          const pdfToPrinter = require('pdf-to-printer');
          const sumatraPdfPath = resolveSumatraPdfPath();
          const printOpts = {
            printer: resolvedPrinter,
            copies: Math.max(1, Math.min(200, parseInt(job.copies, 10) || 1)),
            monochrome: String(job.mode || 'BW').toUpperCase() !== 'COLOR',
            side: String(job.sides || '').toUpperCase() === 'TWO_SIDED' ? 'duplexlong' : 'simplex',
            orientation: String(job.orientation || '').toUpperCase() === 'LANDSCAPE' ? 'landscape' : 'portrait',
            paperSize: mapPaperSize(job.paper_size),
            scale: 'fit',
            silent: true,
          };
          if (rangeArg) printOpts.pages = rangeArg;
          if (sumatraPdfPath) printOpts.sumatraPdfPath = sumatraPdfPath;
          await pdfToPrinter.print(filePath, printOpts);
          return { ok: true, note: `Sent to ${resolvedPrinter}${rangeArg ? ` (pages ${rangeArg})` : ''}` };
        } catch (err) {
          return {
            ok: false,
            note: `PDF auto-print failed (${err && err.message ? err.message : 'printer error'}) — click Open File to print manually.`,
          };
        }
      }

      // 2) Images & TXT: print natively via hidden Electron BrowserWindow (real spooler callback)
      if (IMAGE_EXTS.has(ext) || ext === '.txt') {
        return printWithElectronWindow(filePath, ext, job, resolvedPrinter);
      }

      return {
        ok: false,
        note: `Cannot auto-print ${ext || 'this file type'} silently — click Open File to print manually.`,
      };
    }

    // macOS / Linux CUPS
    const ext = path.extname(job.filename || filePath).toLowerCase();
    if (ext === '.doc' || ext === '.docx') {
      return {
        ok: false,
        note: 'Word files (.doc/.docx) cannot print silently — click Open File to print from Pages/Word/LibreOffice.',
      };
    }
    if (ext === '.webp') {
      return printWithElectronWindow(filePath, ext, job, targetPrinter);
    }

    const args = [];
    if (targetPrinter) args.push('-d', targetPrinter);
    args.push('-n', String(Math.max(1, Math.min(200, parseInt(job.copies, 10) || 1))));
    args.push('-t', `${job.token} ${path.basename(job.filename || filePath)}`);
    if (rangeArg) {
      args.push('-o', `page-ranges=${rangeArg}`);
    }
    if (job.sides === 'TWO_SIDED') {
      args.push('-o', 'sides=two-sided-long-edge');
    } else {
      args.push('-o', 'sides=one-sided');
    }
    if (job.paper_size) {
      args.push('-o', `media=${job.paper_size}`);
    }
    if (job.orientation === 'LANDSCAPE') {
      args.push('-o', 'orientation-requested=4');
    }
    args.push('-o', job.mode === 'COLOR' ? 'ColorModel=RGB' : 'ColorModel=Gray');
    args.push(filePath);

    const res = await new Promise((resolve) => {
      const child = execFile('lp', args, { timeout: 60000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err,
        });
      });
      if (activeItem) {
        activeItem.cancelFn = () => {
          try {
            child.kill('SIGTERM');
          } catch {
            // Ignore kill error
          }
        };
      }
    });
    if (res.ok) {
      const match = res.stdout.match(/request id is (\S+)/i);
      if (match) {
        if (activeItem) activeItem.cupsRequestId = match[1];
        this.db.mapCupsJobToQr(match[1], job.token);
        this.seenKeys.add(match[1]);
      }
      return { ok: true, note: `Sent to ${targetPrinter || 'default CUPS printer'}${match ? ` (${match[1]})` : ''}` };
    }

    return {
      ok: false,
      note: res.stderr.trim() || 'No printer ready — click Open File to print manually.',
    };
  }
}

module.exports = {
  PrintManager,
};
