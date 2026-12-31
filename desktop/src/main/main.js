'use strict';

const { app, BrowserWindow, ipcMain, Notification, dialog, shell, clipboard, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { PrintXDatabase } = require('./database');
const { PrintManager } = require('./printer');
const { QrDropServer } = require('./qrServer');
const { RelaySyncClient } = require('./relaySync');
const { calculatePrintCost, csvCell, localDateKey, localTimestamp } = require('./billing');

// Single-instance lock so opening PrintX again focuses the existing window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let db = null;
let printerManager = null;
let qrServer = null;
let relayClient = null;
let uploadsDir = '';
let maintenanceTimer = null;

function appendErrorLog(kind, err) {
  try {
    const dir = path.join(app.getPath('appData'), 'PrintX');
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'printx-error.log');
    // Cap log file at 512 KB so it never fills disk over 10+ years of 24/7 operation
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 512 * 1024) {
      fs.renameSync(logPath, `${logPath}.old`);
    }
    const line = `[${localTimestamp()}] [${kind}] ${err && err.stack ? err.stack : String(err)}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // Logging is best-effort
  }
}

// Keep the app alive for unattended 24/7 shop operation on transient unexpected errors
process.on('uncaughtException', (err) => {
  appendErrorLog('uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  appendErrorLog('unhandledRejection', reason);
});

// In-memory only: resets automatically on every PrintX launch so the owner grants printer access once per session.
const printerSession = {
  granted: false,
  printer: '',
  grantedAt: '',
};

function canAutoPrint() {
  if (!db) return false;
  const s = db.getSettings();
  return Boolean(s.auto_print && printerSession.granted);
}

function getPrinterSession() {
  return { ...printerSession };
}

function setPrinterSession({ granted, printer, autoPrint } = {}) {
  const isGranted = Boolean(granted);
  if (typeof printer === 'string') {
    db.updateSettings({ default_printer: printer });
  }
  const s = db.getSettings();
  printerSession.granted = isGranted;
  printerSession.printer = isGranted ? (s.default_printer || '') : '';
  printerSession.grantedAt = isGranted ? localTimestamp() : '';
  if (typeof autoPrint === 'boolean') {
    db.updateSettings({ auto_print: isGranted && autoPrint });
  } else if (!isGranted) {
    db.updateSettings({ auto_print: false });
  }
  const snapshot = getPrinterSession();
  sendToRenderer('printer:session', snapshot);
  return { printerSession: snapshot, settings: db.getSettings() };
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function showOsNotification(title, body) {
  try {
    if (Notification.isSupported()) {
      const n = new Notification({
        title,
        body,
        icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
      });
      n.on('click', () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      });
      n.show();
    }
  } catch {
    // Notifications are best-effort
  }
}

async function createWindow() {
  const iconPath = path.join(
    __dirname,
    '..',
    '..',
    'build',
    process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  );

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1020,
    minHeight: 680,
    backgroundColor: '#050505',
    title: 'PrintX — The Ultimate Print Manager',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (process.argv.includes('--dev')) {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Self-heal if the Chromium renderer crashes or hangs on a 24/7 shop PC
  let lastReloadAt = 0;
  mainWindow.webContents.on('render-process-gone', (_evt, details) => {
    appendErrorLog('render-process-gone', JSON.stringify(details || {}));
    if (mainWindow && !mainWindow.isDestroyed() && Date.now() - lastReloadAt > 10000) {
      lastReloadAt = Date.now();
      mainWindow.reload();
    }
  });
  mainWindow.on('unresponsive', () => {
    appendErrorLog('window-unresponsive', 'Renderer became unresponsive');
  });
}

async function bootstrapServices() {
  const dataDir = path.join(app.getPath('appData'), 'PrintX');
  uploadsDir = path.join(dataDir, 'uploads');
  const dbPath = path.join(dataDir, 'printx.db');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  db = new PrintXDatabase(dbPath);
  await db.init();

  printerManager = new PrintManager(
    db,
    (newJob) => {
      sendToRenderer('print:detected', newJob);
      showOsNotification('New Print Detected', `${newJob.document_name} (${newJob.pages} pg) — ${newJob.printer_name}`);
    },
    (queueState) => {
      sendToRenderer('queue:updated', queueState);
    }
  );
  printerManager.startMonitoring(5000);
  printerManager.listPrinters().catch(() => {});

  const dispatchQrToPrinter = (job, preferredPrinter = '') => {
    const filePath = path.join(uploadsDir, job.stored_name);
    printerManager.enqueueQrPrint(job, filePath, preferredPrinter || printerSession.printer || '', (status, note) => {
      const updated = db.getQrJob(job.id);
      sendToRenderer('qr:job-updated', updated);
      if (String(job.id).startsWith('relay_')) {
        const relayJobId = String(job.id).replace(/^relay_/, '');
        relayClient.ackJob(relayJobId, {
          status,
          payment_status: updated ? updated.payment_status : job.payment_status,
          dispatch_note: note,
        }).catch(() => {});
      }
    });
  };

  const handleIncomingQrJob = (job, opts = {}) => {
    if (opts && opts.autoPrint && canAutoPrint()) {
      db.recordPrintLedgerForQr(job, {
        paymentStatus: 'pending',
        paymentMethod: 'NONE',
        printerName: printerSession.printer || '',
      });
      dispatchQrToPrinter(job, printerSession.printer || '');
      sendToRenderer('qr:new-job', job);
      showOsNotification(
        `Auto-Printing ${job.token}`,
        `${job.customer_name}: ${job.filename} (${job.pages} pg × ${job.copies})`
      );
      return;
    }
    // Guard against the rare race where session access was revoked mid-sync
    if (job.status === 'printing') {
      db.updateQrJobStatus(job.id, 'awaiting_approval', 'Waiting for owner approval');
      job = db.getQrJob(job.id) || job;
    }
    sendToRenderer('qr:new-job', job);
    showOsNotification(
      `New QR Job ${job.token}`,
      `${job.customer_name} uploaded ${job.filename} (${job.pages} pg × ${job.copies})`
    );
  };

  qrServer = new QrDropServer({
    db,
    uploadsDir,
    onNewJob: handleIncomingQrJob,
    shouldAutoPrint: canAutoPrint,
  });
  await qrServer.start();

  relayClient = new RelaySyncClient({
    db,
    uploadsDir,
    onNewJob: handleIncomingQrJob,
    onStatusChange: (status) => sendToRenderer('relay:status', status),
    shouldAutoPrint: canAutoPrint,
  });
  relayClient.start(20000);

  // Daily background DB pruning so 24/7 PCs that rarely restart stay fast for 10+ years
  if (maintenanceTimer) clearInterval(maintenanceTimer);
  maintenanceTimer = setInterval(() => {
    try {
      if (db) {
        db._pruneOldOperationalData();
        db.persistSync();
      }
    } catch (err) {
      appendErrorLog('maintenance', err);
    }
  }, 24 * 3600 * 1000);
  if (maintenanceTimer.unref) maintenanceTimer.unref();
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    hostname: os.hostname(),
    dbPath: db ? db.dbPath : '',
    uploadsDir,
  }));

  ipcMain.handle('dashboard:get', async () => {
    const summary = db.getDashboardSummary();
    const printers = await printerManager.listPrinters();
    return {
      ...summary,
      printers,
      settings: db.getSettings(),
      printerSession: getPrinterSession(),
      qrServer: qrServer.getUrls(),
      relayStatus: relayClient.getStatus(),
    };
  });

  ipcMain.handle('printers:list', () => printerManager.listPrinters());
  ipcMain.handle('printer:getSession', () => getPrinterSession());
  ipcMain.handle('printer:setSession', (_evt, payload) => setPrinterSession(payload || {}));

  ipcMain.handle('settings:get', () => db.getSettings());
  ipcMain.handle('settings:save', async (_evt, patch) => {
    const updated = db.updateSettings(patch || {});
    // Push updated pricing immediately to the Cloud Relay
    relayClient.registerShop().catch(() => {});
    return updated;
  });
  ipcMain.handle('settings:regenerateShopId', async () => {
    const updated = db.regenerateShopId();
    relayClient.registerShop().catch(() => {});
    return updated;
  });

  ipcMain.handle('prints:list', (_evt, filter) => db.listPrintJobs(filter || {}));
  ipcMain.handle('prints:add', (_evt, job) => {
    const settings = db.getSettings();
    const mode = String(job.print_type || 'BW').toUpperCase() === 'COLOR' ? 'COLOR' : 'BW';
    const pages = Math.max(1, parseInt(job.pages, 10) || 1);
    const copies = Math.max(1, parseInt(job.copies, 10) || 1);
    const { perPage, totalCost } = calculatePrintCost({
      pages,
      copies,
      mode,
      sides: job.is_duplex ? 'TWO_SIDED' : 'ONE_SIDED',
      paperSize: job.paper_size || 'A4',
      binding: job.binding || 'NONE',
      settings,
    });
    return db.addPrintJob({
      ...job,
      pages: pages * copies,
      print_type: mode,
      price_per_page: perPage,
      total_cost: totalCost,
      source: 'MANUAL',
    });
  });
  ipcMain.handle('prints:toggleType', (_evt, id) => db.togglePrintJobType(id));
  ipcMain.handle('prints:updatePages', (_evt, id, pages) => db.updatePrintJobPages(id, pages));
  ipcMain.handle('prints:delete', (_evt, id) => db.deletePrintJob(id));

  ipcMain.handle('services:catalogList', () => db.listCatalogServices());
  ipcMain.handle('services:catalogAdd', (_evt, svc) => db.addCatalogService(svc || {}));
  ipcMain.handle('services:catalogDelete', (_evt, id) => db.deleteCatalogService(id));
  ipcMain.handle('services:recordSale', (_evt, sale) => db.recordServiceSale(sale || {}));
  ipcMain.handle('services:recordsList', () => db.listServiceRecords(200));
  ipcMain.handle('services:recordDelete', (_evt, id) => db.deleteServiceRecord(id));

  ipcMain.handle('qr:info', async () => {
    const urls = qrServer.getUrls();
    const [wifiQrDataUrl, relayQrDataUrl] = await Promise.all([
      qrServer.generateQrDataUrl(urls.wifiScanUrl),
      urls.relayScanUrl ? qrServer.generateQrDataUrl(urls.relayScanUrl) : Promise.resolve(''),
    ]);
    return {
      ...urls,
      wifiQrDataUrl,
      relayQrDataUrl,
      printerSession: getPrinterSession(),
      queueState: printerManager.getQueueState(),
      settings: db.getSettings(),
      relayStatus: relayClient.getStatus(),
      jobs: db.listQrJobs(100),
    };
  });

  ipcMain.handle('qr:jobs', () => db.listQrJobs(100));

  ipcMain.handle('queue:state', () => printerManager.getQueueState());
  ipcMain.handle('queue:pause', (_evt, paused) => printerManager.setPaused(Boolean(paused)));
  ipcMain.handle('queue:reorder', (_evt, id, direction) => printerManager.reorderQueue(id, direction));
  ipcMain.handle('queue:stop', async (_evt, id) => {
    const res = await printerManager.stopJob(id);
    if (res.ok) {
      const updated = db.getQrJob(id);
      if (updated) {
        sendToRenderer('qr:job-updated', updated);
        if (String(id).startsWith('relay_')) {
          const relayJobId = String(id).replace(/^relay_/, '');
          relayClient.ackJob(relayJobId, {
            status: 'cancelled',
            payment_status: updated.payment_status,
            dispatch_note: updated.dispatch_note,
          }).catch(() => {});
        }
      }
    }
    return res;
  });

  ipcMain.handle('qr:approve', async (_evt, id, opts = {}) => {
    if (opts.grantSession) {
      setPrinterSession({
        granted: true,
        printer: opts.printerName || db.getSettings().default_printer || '',
      });
    }
    const existing = db.getQrJob(id);
    const alreadyDispatched = existing && ['printing', 'printed', 'ready_manual'].includes(existing.status);
    const job = db.approveQrJob(id, {
      paymentMethod: opts.paymentMethod || 'UPI',
      paymentStatus: opts.paymentStatus || 'paid',
      amountPaid: opts.amountPaid,
      printerName: opts.printerName || printerSession.printer || '',
    });
    if (!job) return { ok: false, error: 'Job not found' };

    // Notify relay if this job originated from 4G/5G
    if (String(job.id).startsWith('relay_')) {
      const relayJobId = String(job.id).replace(/^relay_/, '');
      relayClient.ackJob(relayJobId, {
        status: alreadyDispatched ? job.status : 'printing',
        payment_status: job.payment_status,
        dispatch_note: alreadyDispatched
          ? `Payment recorded (${job.payment_method}) — ${job.dispatch_note}`
          : `Approved (${job.payment_method}) — sending to printer`,
      }).catch(() => {});
    }

    if (!alreadyDispatched) {
      const filePath = path.join(uploadsDir, job.stored_name);
      printerManager.enqueueQrPrint(job, filePath, opts.printerName || printerSession.printer || '', (status, note) => {
        const updated = db.getQrJob(job.id);
        sendToRenderer('qr:job-updated', updated);
        if (String(job.id).startsWith('relay_')) {
          const relayJobId = String(job.id).replace(/^relay_/, '');
          relayClient.ackJob(relayJobId, {
            status,
            payment_status: updated ? updated.payment_status : job.payment_status,
            dispatch_note: note,
          }).catch(() => {});
        }
      });
    }

    sendToRenderer('qr:job-updated', job);
    return { ok: true, job, printerSession: getPrinterSession() };
  });

  ipcMain.handle('qr:reject', (_evt, id, reason) => {
    const job = db.rejectQrJob(id, reason || 'Declined by owner');
    if (job && String(job.id).startsWith('relay_')) {
      const relayJobId = String(job.id).replace(/^relay_/, '');
      relayClient.ackJob(relayJobId, {
        status: 'cancelled',
        payment_status: 'cancelled',
        dispatch_note: job.dispatch_note,
      }).catch(() => {});
    }
    sendToRenderer('qr:job-updated', job);
    return { ok: true, job };
  });

  ipcMain.handle('qr:openFile', async (_evt, id) => {
    const job = db.getQrJob(id);
    if (!job || !job.stored_name) return { ok: false, error: 'File not found' };
    const fullPath = path.join(uploadsDir, job.stored_name);
    if (!fs.existsSync(fullPath)) return { ok: false, error: 'File was already removed or expired.' };
    await shell.openPath(fullPath);
    return { ok: true };
  });

  ipcMain.handle('qr:savePng', async (_evt, url, label) => {
    const s = db.getSettings();
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Save Shop QR Code PNG',
      defaultPath: `PrintX-QR-${s.shop_id}-${label || 'shop'}.png`,
      filters: [{ name: 'PNG Image', extensions: ['png'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false };
    const png = await qrServer.generateQrPngBuffer(url);
    fs.writeFileSync(res.filePath, png);
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.handle('relay:syncNow', async () => {
    await relayClient.syncNow();
    return relayClient.getStatus();
  });

  ipcMain.handle('reports:get', (_evt, filter) => db.getReport(filter || {}));

  ipcMain.handle('reports:exportCsv', async (_evt, filter) => {
    const report = db.getReport(filter || {});
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Export PrintX Report (CSV)',
      defaultPath: `PrintX-Report-${localDateKey()}.csv`,
      filters: [{ name: 'CSV Spreadsheet', extensions: ['csv'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false };

    const lines = [
      ['Kind', 'Timestamp', 'Item / Document', 'Printer / Category', 'Mode', 'Pages / Qty', 'Paper', 'Unit Price', 'Total Cost', 'Payment', 'Source'].map(csvCell).join(','),
    ];
    for (const r of report.printRows) {
      lines.push([
        'PRINT', r.timestamp, r.document_name, r.printer_name, r.print_type,
        r.pages, r.paper_size, r.price_per_page, r.total_cost, r.payment_method, r.source,
      ].map(csvCell).join(','));
    }
    for (const s of report.serviceRows) {
      lines.push([
        'SERVICE', s.timestamp, s.service_name, 'Service', 'N/A',
        s.quantity, 'N/A', s.unit_price, s.total_price, s.payment_method, 'COUNTER',
      ].map(csvCell).join(','));
    }
    fs.writeFileSync(res.filePath, lines.join('\r\n'), 'utf8');
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.handle('data:reset', () => db.resetTransactionalData());
  ipcMain.handle('shell:openExternal', (_evt, url) => shell.openExternal(String(url)));
  ipcMain.handle('shell:showDb', () => {
    if (db && db.dbPath) shell.showItemInFolder(db.dbPath);
  });
  ipcMain.handle('clipboard:write', (_evt, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  try {
    await bootstrapServices();
    registerIpc();
    await createWindow();
  } catch (err) {
    dialog.showErrorBox('PrintX Startup Error', String(err && err.stack ? err.stack : err));
    app.quit();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', async () => {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
  if (printerManager) printerManager.stopMonitoring();
  if (relayClient) relayClient.stop();
  if (qrServer) await qrServer.stop();
  if (db) db.close();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
