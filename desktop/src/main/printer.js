'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizePageRangeArg } = require('./billing');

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

class PrintManager {
  constructor(db, onJobDetected) {
    this.db = db;
    this.onJobDetected = typeof onJobDetected === 'function' ? onJobDetected : () => {};
    this.printers = [];
    this.seenKeys = new Set();
    this.pollTimer = null;
    this.polling = false;
    this.queue = [];
    this.processingQueue = false;
    this.platform = process.platform;
  }

  async listPrinters() {
    if (this.platform === 'win32') {
      const ps = 'Get-Printer | Select-Object Name, PrinterStatus, Default | ConvertTo-Json -Compress';
      const res = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 9000);
      if (res.ok && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout.trim());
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
    this.queue.push({ job, filePath, printerName, onStatus });
    this._drainQueue();
  }

  async _drainQueue() {
    if (this.processingQueue) return;
    this.processingQueue = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        const { job, filePath, printerName, onStatus } = item;
        if (!filePath || !fs.existsSync(filePath)) {
          this.db.updateQrJobStatus(job.id, 'error', 'Uploaded file missing on disk');
          if (onStatus) onStatus('error', 'Uploaded file missing on disk');
          continue;
        }
        this.db.updateQrJobStatus(job.id, 'printing', 'Sending to printer...');
        if (onStatus) onStatus('printing', 'Sending to printer...');

        const result = await this.dispatchFileToPrinter(filePath, job, printerName);
        if (result.ok) {
          this.db.updateQrJobStatus(job.id, 'printed', result.note);
          if (onStatus) onStatus('printed', result.note);
        } else {
          this.db.updateQrJobStatus(job.id, 'ready_manual', result.note);
          if (onStatus) onStatus('ready_manual', result.note);
        }
      }
    } finally {
      this.processingQueue = false;
    }
  }

  async dispatchFileToPrinter(filePath, job, preferredPrinter) {
    const settings = this.db.getSettings();
    const targetPrinter = preferredPrinter || settings.default_printer || '';
    const rangeArg = normalizePageRangeArg(job.total_pages || job.pages || 1, job.page_range);

    if (this.platform === 'win32') {
      // Windows Shell PrintTo cannot enforce custom page ranges silently — let the owner print exact pages via Open File.
      if (rangeArg) {
        return {
          ok: false,
          note: `Custom page range (${rangeArg}) — click Open File and print pages ${rangeArg} manually.`,
        };
      }
      const safePath = filePath.replace(/'/g, "''");
      const safePrinter = targetPrinter.replace(/'/g, "''");
      const psCmd = safePrinter
        ? `Start-Process -FilePath '${safePath}' -Verb PrintTo -ArgumentList '${safePrinter}' -WindowStyle Hidden`
        : `Start-Process -FilePath '${safePath}' -Verb Print -WindowStyle Hidden`;
      const res = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], 15000);
      if (res.ok) {
        return { ok: true, note: `Sent to ${targetPrinter || 'default Windows printer'}` };
      }
      return { ok: false, note: 'Could not auto-print this file type — click Open File to print manually.' };
    }

    // macOS / Linux CUPS
    const args = [];
    if (targetPrinter) args.push('-d', targetPrinter);
    args.push('-n', String(Math.max(1, parseInt(job.copies, 10) || 1)));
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

    const res = await runCmd('lp', args, 15000);
    if (res.ok) {
      const match = res.stdout.match(/request id is (\S+)/i);
      if (match) {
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
