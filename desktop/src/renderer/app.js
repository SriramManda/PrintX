'use strict';

const CURRENCY_SYMBOLS = { INR: '₹', USD: '$', EUR: '€', GBP: '£' };

const state = {
  view: 'dashboard',
  settings: {
    shop_name: 'PrintX Counter',
    bw_price: 2,
    color_price: 10,
    duplex_discount_percent: 10,
    a3_multiplier: 2,
    staple_fee: 5,
    spiral_fee: 40,
    currency: 'INR',
    auto_monitor: true,
    sound_enabled: true,
  },
  qrMode: 'wifi',
  qrInfo: null,
  printers: [],
  printerSession: { granted: false, printer: '', grantedAt: '' },
  queueState: { paused: false, active: null, pending: [] },
  activeModalJob: null,
  modalPayMethod: 'UPI',
};

let sharedAudioCtx = null;
let logSearchTimer = null;
let queueTicker = null;

function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function syncQueueTicker() {
  const hasActive = Boolean(state.queueState && state.queueState.active && state.queueState.active.startedAt);
  if (hasActive && !queueTicker) {
    queueTicker = setInterval(() => {
      if (!state.queueState || !state.queueState.active) {
        clearInterval(queueTicker);
        queueTicker = null;
        return;
      }
      const elapsed = formatElapsed(Date.now() - state.queueState.active.startedAt);
      if ($('queue-active-timer')) $('queue-active-timer').textContent = elapsed;
      if ($('queue-status-badge')) $('queue-status-badge').textContent = `PRINTING · ${elapsed}`;
      const cardTimer = document.querySelector(`[data-job-timer="${CSS.escape(String(state.queueState.active.jobId))}"]`);
      if (cardTimer) cardTimer.textContent = `· ${elapsed}`;
    }, 1000);
  } else if (!hasActive && queueTicker) {
    clearInterval(queueTicker);
    queueTicker = null;
  }
}

function updateQueueUI(qs) {
  state.queueState = qs || { paused: false, active: null, pending: [] };
  const active = state.queueState.active;
  const paused = Boolean(state.queueState.paused);
  const pendingCount = Array.isArray(state.queueState.pending) ? state.queueState.pending.length : 0;

  if ($('queue-status-badge')) {
    if (active) {
      const elapsed = formatElapsed(Date.now() - active.startedAt);
      $('queue-status-badge').className = 'badge blue';
      $('queue-status-badge').textContent = `PRINTING · ${elapsed}`;
    } else if (paused) {
      $('queue-status-badge').className = 'badge amber';
      $('queue-status-badge').textContent = pendingCount ? `PAUSED (${pendingCount})` : 'PAUSED';
    } else if (pendingCount > 0) {
      $('queue-status-badge').className = 'badge blue';
      $('queue-status-badge').textContent = `${pendingCount} QUEUED`;
    } else {
      $('queue-status-badge').className = 'badge';
      $('queue-status-badge').textContent = 'QUEUE IDLE';
    }
  }

  if ($('btn-queue-pause')) {
    $('btn-queue-pause').textContent = paused ? 'Resume Queue' : 'Pause Queue';
    $('btn-queue-pause').className = paused ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm';
  }

  if ($('queue-active-banner')) {
    if (active) {
      $('queue-active-banner').style.display = 'flex';
      $('queue-active-title').textContent = `${active.token} · ${active.filename}`;
      $('queue-active-sub').textContent = `Printing on ${active.printerName || 'default printer'}${pendingCount ? ` · ${pendingCount} waiting next` : ''}`;
      $('queue-active-timer').textContent = formatElapsed(Date.now() - active.startedAt);
    } else {
      $('queue-active-banner').style.display = 'none';
    }
  }

  syncQueueTicker();
}

const VIEW_META = {
  dashboard: { title: 'Overview.', sub: "Today's revenue, live printers, and recent counter activity." },
  qr: { title: 'QR Drop.', sub: 'Customers scan directly from this screen — Wi-Fi & 4G/5G built right in.' },
  prints: { title: 'Print Logs.', sub: 'Auto-detected prints, quick cost calculator, and complete history.' },
  services: { title: 'Services.', sub: 'One-tap billing for photocopy, lamination, scan, binding, and custom items.' },
  reports: { title: 'Reports.', sub: 'Revenue breakdown by print mode, printer, and date range with CSV export.' },
  settings: { title: 'Settings.', sub: 'Configure shop pricing, printers, and relay sync — all stored locally.' },
};

const $ = (id) => document.getElementById(id);

function money(val) {
  const sym = CURRENCY_SYMBOLS[state.settings.currency] || '₹';
  return `${sym}${Number(val || 0).toFixed(2)}`;
}

function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-host').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function playChime() {
  if (!state.settings.sound_enabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new AudioCtx();
    }
    const ctx = sharedAudioCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const notes = [880, 1174.66];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.001, ctx.currentTime + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.14 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.14);
      osc.stop(ctx.currentTime + i * 0.14 + 0.4);
    });
  } catch {
    // Ignore audio errors
  }
}

function updatePrinterSessionUI(ps) {
  state.printerSession = ps || { granted: false, printer: '', grantedAt: '' };
  const granted = Boolean(state.printerSession.granted);
  if ($('printer-session-dot')) {
    $('printer-session-dot').className = `dot ${granted ? 'green' : 'amber'}`;
    $('printer-session-label').textContent = granted ? 'Printer Access Granted' : 'Printer Locked';
  }
  if ($('qr-printer-access-badge')) {
    $('qr-printer-access-badge').className = `badge ${granted ? 'green' : 'amber'}`;
    $('qr-printer-access-badge').textContent = granted ? 'GRANTED' : 'LOCKED';
  }
  if ($('btn-printer-access')) {
    $('btn-printer-access').textContent = granted ? 'Revoke Printer Access' : 'Grant Printer Access Once';
    $('btn-printer-access').className = granted ? 'btn btn-outline-danger btn-sm full-width' : 'btn btn-primary btn-sm full-width';
  }
  if ($('qr-auto-print-toggle')) {
    $('qr-auto-print-toggle').checked = Boolean(granted && state.settings.auto_print);
  }
}

function switchView(viewName) {
  if (!VIEW_META[viewName]) return;
  state.view = viewName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  $('page-title').textContent = VIEW_META[viewName].title;
  $('page-sub').textContent = VIEW_META[viewName].sub;
  refreshActiveView();
}

function updateRelayIndicator(relayStatus) {
  const s = relayStatus || { state: 'idle' };
  const color = s.state === 'connected' ? 'green' : s.state === 'offline' ? 'red' : s.state === 'disabled' ? '' : 'amber';
  const text = s.state === 'connected'
    ? '4G/5G Relay Live'
    : s.state === 'offline'
      ? 'Relay Offline'
      : s.state === 'disabled'
        ? 'Relay Disabled'
        : '4G/5G Connecting…';

  $('relay-dot').className = `dot ${color}`;
  $('relay-label').textContent = text;
  $('relay-label').title = s.lastError || '';
  if ($('qr-relay-dot')) {
    $('qr-relay-dot').className = `dot ${color}`;
    $('qr-relay-status-text').textContent = s.state === 'connected'
      ? `4G/5G Relay Connected (${s.lastSync ? s.lastSync.slice(11) : 'now'})`
      : text;
    $('qr-relay-status-text').title = s.lastError || '';
  }
}

function updateManualEstimate() {
  const pages = Math.max(1, parseInt($('mp-pages').value, 10) || 1);
  const copies = Math.max(1, parseInt($('mp-copies').value, 10) || 1);
  const mode = $('mp-type').value;
  const paper = $('mp-paper').value;
  const duplex = $('mp-duplex').checked;

  let per = mode === 'COLOR' ? Number(state.settings.color_price) : Number(state.settings.bw_price);
  if (paper === 'A3') per *= Number(state.settings.a3_multiplier || 2);
  if (duplex) per *= Math.max(0, 1 - Number(state.settings.duplex_discount_percent || 0) / 100);
  $('manual-est-cost').textContent = money(pages * copies * per);
}

// ---------------- Dashboard ----------------
async function loadDashboard() {
  const d = await window.printx.getDashboard();
  if (d.settings) {
    state.settings = d.settings;
    $('sidebar-shop-name').textContent = d.settings.shop_name;
    $('sidebar-shop-id').textContent = d.settings.shop_id || 'PX-——';
  }
  state.printers = d.printers || [];

  $('dash-today-total').textContent = money(d.today.totalRevenue);
  $('dash-today-breakdown').textContent = `Prints ${money(d.today.printRevenue)} · Services ${money(d.today.serviceRevenue)}`;
  $('dash-today-jobs').textContent = d.today.printJobs;
  $('dash-today-pages').textContent = `${d.today.pages} pages billed`;
  $('dash-qr-pending').textContent = d.pendingQrCount;
  $('dash-all-total').textContent = money(d.allTime.totalRevenue);
  $('dash-all-jobs').textContent = `${d.allTime.printJobs + d.allTime.serviceJobs} total jobs tracked`;

  const qrBadge = $('qr-badge');
  if (d.pendingQrCount > 0) {
    qrBadge.textContent = d.pendingQrCount;
    qrBadge.style.display = 'inline-block';
  } else {
    qrBadge.style.display = 'none';
  }

  $('qr-server-dot').className = `dot ${d.qrServer?.running ? 'green' : 'red'}`;
  $('qr-server-label').textContent = d.qrServer?.running ? `Wi-Fi QR :${d.qrServer.port}` : 'QR Engine Stopped';
  updateRelayIndicator(d.relayStatus);
  updatePrinterSessionUI(d.printerSession);

  // Recent prints
  const tbody = $('dash-recent-prints');
  if (!d.recentPrints.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">No print jobs logged yet. Prints will appear here automatically.</td></tr>';
  } else {
    tbody.innerHTML = d.recentPrints.map((j) => `
      <tr>
        <td><strong>${esc(j.document_name)}</strong><div class="small muted">${esc(j.timestamp.slice(11, 16))} · ${esc(j.printer_name)}</div></td>
        <td><span class="badge ${j.print_type === 'COLOR' ? 'color' : 'bw'}">${j.print_type === 'COLOR' ? 'Color' : 'B&W'}</span></td>
        <td class="mono">${j.pages}</td>
        <td class="mono strong">${money(j.total_cost)}</td>
        <td><span class="badge">${esc(j.source)}</span></td>
      </tr>
    `).join('');
  }

  // Printers
  $('dash-printer-count').textContent = `${state.printers.length} found`;
  if (!state.printers.length) {
    $('dash-printers').innerHTML = '<div class="empty-box">No printers connected yet. You can still log jobs &amp; receive QR uploads.</div>';
  } else {
    $('dash-printers').innerHTML = state.printers.map((p) => `
      <div class="printer-item">
        <div><strong>${esc(p.name)}</strong>${p.isDefault ? ' <span class="badge blue">DEFAULT</span>' : ''}</div>
        <span class="badge ${p.status === 'ready' ? 'green' : 'amber'}">${esc(p.status.toUpperCase())}</span>
      </div>
    `).join('');
  }

  // Rate chips
  $('dash-rate-chips').innerHTML = `
    <div class="rate-chip">B&amp;W / pg<strong>${money(state.settings.bw_price)}</strong></div>
    <div class="rate-chip">Color / pg<strong>${money(state.settings.color_price)}</strong></div>
    <div class="rate-chip">Duplex off<strong>${state.settings.duplex_discount_percent}%</strong></div>
    <div class="rate-chip">A3 rate<strong>${state.settings.a3_multiplier}×</strong></div>
    <div class="rate-chip">Staple<strong>${money(state.settings.staple_fee)}</strong></div>
    <div class="rate-chip">Spiral<strong>${money(state.settings.spiral_fee)}</strong></div>
  `;

  updateManualEstimate();
}

// ---------------- QR Drop ----------------
function renderQrDisplay() {
  if (!state.qrInfo) return;
  const isRelay = state.qrMode === 'relay' && state.qrInfo.relayScanUrl;
  const url = isRelay ? state.qrInfo.relayScanUrl : state.qrInfo.wifiScanUrl;
  const img = isRelay ? state.qrInfo.relayQrDataUrl : state.qrInfo.wifiQrDataUrl;

  $('qr-image').src = img || '';
  $('qr-url-text').textContent = url || 'Not configured';
  $('qr-shop-id').textContent = state.qrInfo.shopId || '—';
  $('qr-mode-caption').textContent = isRelay
    ? 'Works from ANY phone on Jio / Airtel 4G/5G mobile data — no shop Wi-Fi needed.'
    : 'Customers on your shop Wi-Fi scan this to upload straight to this PC — works offline!';

  document.querySelectorAll('.qr-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.qrmode === (isRelay ? 'relay' : 'wifi'));
  });
}

function renderQrJobs(jobs) {
  $('qr-job-count').textContent = `${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'}`;
  const list = $('qr-jobs-list');
  if (!jobs.length) {
    list.innerHTML = `
      <div class="empty-box">
        <strong>Waiting for customer scans</strong>
        <p>Ask a customer to point their phone camera at the QR code on the left. Their upload will chime and appear right here.</p>
      </div>
    `;
    return;
  }

  const pendingMap = new Map();
  const pendingList = Array.isArray(state.queueState?.pending) ? state.queueState.pending : [];
  pendingList.forEach((p, idx) => pendingMap.set(String(p.jobId), { position: idx + 1, total: pendingList.length }));
  const activeJobId = state.queueState?.active ? String(state.queueState.active.jobId) : '';

  list.innerHTML = jobs.map((j) => {
    const jid = String(j.id);
    const qMeta = pendingMap.get(jid);
    const isActivePrinting = activeJobId === jid || j.status === 'printing';
    const liveElapsed = isActivePrinting && state.queueState?.active && activeJobId === jid
      ? formatElapsed(Date.now() - state.queueState.active.startedAt)
      : '';

    const statusBadge = {
      awaiting_approval: '<span class="badge amber">APPROVAL NEEDED</span>',
      queued: `<span class="badge blue">QUEUED${qMeta ? ` #${qMeta.position}` : ''}</span>`,
      printing: `<span class="badge blue">PRINTING <span data-job-timer="${esc(jid)}">${liveElapsed ? `· ${liveElapsed}` : ''}</span></span>`,
      printed: '<span class="badge green">PRINTED</span>',
      ready_manual: '<span class="badge amber">PRINT MANUALLY</span>',
      cancelled: '<span class="badge red">CANCELLED</span>',
      error: '<span class="badge red">ERROR</span>',
    }[j.status] || `<span class="badge">${esc(j.status)}</span>`;

    const originBadge = j.origin === 'cloud_4g5g'
      ? '<span class="badge blue">4G/5G</span>'
      : '<span class="badge">WI-FI</span>';

    return `
      <div class="qr-job-card ${esc(j.status)}">
        <div class="qr-job-top">
          <div>
            ${qMeta ? `<span class="queue-pos-badge">#${qMeta.position}</span>` : ''}
            <span class="qr-token">${esc(j.token)}</span>
            ${originBadge}
            ${statusBadge}
            <div style="margin-top:4px; font-weight:600;">${esc(j.filename)}</div>
            <div class="small muted">${esc(j.customer_name)}${j.customer_phone ? ` · ${esc(j.customer_phone)}` : ''} · ${esc(j.created_at.slice(11, 16))}</div>
          </div>
          <div style="text-align:right;">
            <strong class="mono accent" style="font-size:20px;">${money(j.cost)}</strong>
            <div class="small muted">${esc(j.payment_status.toUpperCase())}${j.payment_method !== 'NONE' ? ` (${esc(j.payment_method)})` : ''}</div>
          </div>
        </div>
        <div class="qr-meta-grid">
          <span>${j.pages} pg × ${j.copies}</span>
          <span>· ${j.mode === 'COLOR' ? 'Color' : 'B&W'}</span>
          <span>· ${j.sides === 'TWO_SIDED' ? 'Duplex' : 'Single'}</span>
          <span>· ${esc(j.paper_size)}</span>
          ${j.binding !== 'NONE' ? `<span>· ${esc(j.binding)}</span>` : ''}
          ${j.notes ? `<span>· Note: "${esc(j.notes)}"</span>` : ''}
        </div>
        <div class="qr-job-actions">
          ${j.status === 'awaiting_approval' ? `<button class="btn btn-primary btn-sm" data-act="review" data-id="${esc(j.id)}">Approve &amp; Print</button>` : ''}
          ${qMeta && qMeta.position > 1 ? `<button class="btn btn-ghost btn-sm" data-act="q-top" data-id="${esc(j.id)}" title="Print Next">Print Next</button>` : ''}
          ${qMeta && qMeta.position > 1 ? `<button class="btn btn-ghost btn-sm" data-act="q-up" data-id="${esc(j.id)}" title="Move Up">↑</button>` : ''}
          ${qMeta && qMeta.position < qMeta.total ? `<button class="btn btn-ghost btn-sm" data-act="q-down" data-id="${esc(j.id)}" title="Move Down">↓</button>` : ''}
          ${(isActivePrinting || qMeta) ? `<button class="btn btn-outline-danger btn-sm" data-act="q-stop" data-id="${esc(j.id)}">${isActivePrinting ? 'Stop Print' : 'Cancel'}</button>` : ''}
          <button class="btn btn-ghost btn-sm" data-act="open" data-id="${esc(j.id)}">Open File</button>
          ${j.status === 'awaiting_approval' ? `<button class="btn btn-outline-danger btn-sm" data-act="decline" data-id="${esc(j.id)}">Decline</button>` : ''}
          <span class="small muted" style="align-self:center; margin-left:auto;">${esc(j.dispatch_note)}</span>
        </div>
      </div>
    `;
  }).join('');

  list.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const job = jobs.find((x) => x.id === id);
      if (!job) return;
      if (btn.dataset.act === 'review') openApprovalModal(job);
      if (btn.dataset.act === 'q-top') {
        updateQueueUI(await window.printx.reorderQueue(id, 'top'));
        renderQrJobs(state.qrInfo?.jobs || jobs);
        toast(`Moved ${job.token} to print next`);
      }
      if (btn.dataset.act === 'q-up') {
        updateQueueUI(await window.printx.reorderQueue(id, 'up'));
        renderQrJobs(state.qrInfo?.jobs || jobs);
      }
      if (btn.dataset.act === 'q-down') {
        updateQueueUI(await window.printx.reorderQueue(id, 'down'));
        renderQrJobs(state.qrInfo?.jobs || jobs);
      }
      if (btn.dataset.act === 'q-stop') {
        const res = await window.printx.stopQueueJob(id);
        if (res.queueState) updateQueueUI(res.queueState);
        toast(res.ok ? `Stopped ${job.token}` : (res.error || 'Could not stop job.'));
        loadQrView();
        loadDashboard();
      }
      if (btn.dataset.act === 'open') {
        const res = await window.printx.openQrFile(id);
        if (!res.ok) toast(res.error || 'Could not open file.');
      }
      if (btn.dataset.act === 'decline') {
        await window.printx.rejectQrJob(id, 'Declined by counter');
        toast(`Declined ${job.token}`);
        loadQrView();
      }
    });
  });
}

async function loadQrView() {
  state.qrInfo = await window.printx.getQrInfo();
  if (state.qrInfo.settings) state.settings = state.qrInfo.settings;
  updateQueueUI(state.qrInfo.queueState);
  renderQrDisplay();
  renderQrJobs(state.qrInfo.jobs || []);
  updateRelayIndicator(state.qrInfo.relayStatus);
  updatePrinterSessionUI(state.qrInfo.printerSession);
}

// ---------------- Approval Modal ----------------
function openApprovalModal(job) {
  state.activeModalJob = job;
  state.modalPayMethod = 'UPI';
  $('modal-origin').textContent = job.origin === 'cloud_4g5g' ? '4G / 5G RELAY' : 'SHOP WI-FI';
  $('modal-token').textContent = job.token;
  $('modal-cost').textContent = money(job.cost);
  $('modal-details').innerHTML = `
    <div><strong>File:</strong> ${esc(job.filename)}</div>
    <div><strong>Customer:</strong> ${esc(job.customer_name)}${job.customer_phone ? ` (${esc(job.customer_phone)})` : ''}</div>
    <div><strong>Specs:</strong> ${job.pages} pages × ${job.copies} copies · ${job.mode === 'COLOR' ? 'Color' : 'B&W'} · ${job.sides === 'TWO_SIDED' ? 'Two-sided' : 'One-sided'} · ${esc(job.paper_size)}</div>
    ${job.binding !== 'NONE' ? `<div><strong>Finishing:</strong> ${esc(job.binding)}</div>` : ''}
    ${job.notes ? `<div><strong>Notes:</strong> ${esc(job.notes)}</div>` : ''}
  `;
  document.querySelectorAll('#modal-pay-seg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.pay === 'UPI');
  });
  if ($('modal-grant-session')) {
    $('modal-grant-session').checked = false;
    $('modal-grant-session').closest('.session-grant-check').style.display = state.printerSession.granted ? 'none' : 'flex';
  }
  $('approval-modal').style.display = 'flex';
}

function closeApprovalModal() {
  state.activeModalJob = null;
  $('approval-modal').style.display = 'none';
}

// ---------------- Print Logs ----------------
async function loadPrintLogs() {
  const jobs = await window.printx.listPrintJobs({
    search: $('log-search').value,
    printType: $('log-type-filter').value,
    fromDate: $('log-from').value,
    toDate: $('log-to').value,
  });
  const tbody = $('print-log-tbody');
  if (!jobs.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty">No print jobs match this filter.</td></tr>';
    return;
  }
  tbody.innerHTML = jobs.map((j) => `
    <tr>
      <td class="mono small muted">${esc(j.timestamp.slice(5, 16))}</td>
      <td><strong>${esc(j.document_name)}</strong><div class="small muted">${esc(j.source)}</div></td>
      <td class="small">${esc(j.printer_name)}</td>
      <td><button class="badge ${j.print_type === 'COLOR' ? 'color' : 'bw'}" style="border:none; cursor:pointer;" data-toggle-type="${j.id}" title="Click to toggle B&W / Color">${j.print_type === 'COLOR' ? 'Color' : 'B&W'}</button></td>
      <td class="mono">${j.pages}</td>
      <td class="mono small muted">${money(j.price_per_page)}</td>
      <td class="mono strong">${money(j.total_cost)}</td>
      <td><span class="badge">${esc(j.payment_method)}</span></td>
      <td><button class="icon-btn danger" data-del-print="${j.id}">Delete</button></td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-toggle-type]').forEach((b) => {
    b.addEventListener('click', async () => {
      await window.printx.togglePrintType(Number(b.dataset.toggleType));
      loadPrintLogs();
      loadDashboard();
    });
  });
  tbody.querySelectorAll('[data-del-print]').forEach((b) => {
    b.addEventListener('click', async () => {
      await window.printx.deletePrintJob(Number(b.dataset.delPrint));
      loadPrintLogs();
      loadDashboard();
    });
  });
}

// ---------------- Services ----------------
async function loadServices() {
  const [catalog, records] = await Promise.all([
    window.printx.listCatalogServices(),
    window.printx.listServiceRecords(),
  ]);

  $('service-catalog-grid').innerHTML = catalog.map((s) => `
    <div class="service-tile">
      <span class="svc-cat">${esc(s.category)}</span>
      <div class="svc-name">${esc(s.name)}</div>
      <div class="svc-price">${money(s.unit_price)}</div>
      <div class="service-tile-actions">
        <button class="btn btn-primary btn-sm" data-sell-id="${s.id}">+1 Sale</button>
        <button class="btn btn-ghost btn-sm" data-del-cat="${s.id}" title="Remove service">×</button>
      </div>
    </div>
  `).join('');

  $('service-catalog-grid').querySelectorAll('[data-sell-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const svc = catalog.find((c) => String(c.id) === btn.dataset.sellId);
      if (!svc) return;
      await window.printx.recordServiceSale({
        service_name: svc.name,
        quantity: 1,
        unit_price: svc.unit_price,
        payment_method: $('svc-payment-method').value,
      });
      toast(`Recorded: ${svc.name} (${money(svc.unit_price)})`);
      loadServices();
      loadDashboard();
    });
  });

  $('service-catalog-grid').querySelectorAll('[data-del-cat]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await window.printx.deleteCatalogService(Number(btn.dataset.delCat));
      loadServices();
    });
  });

  const rtbody = $('service-records-tbody');
  if (!records.length) {
    rtbody.innerHTML = '<tr><td colspan="7" class="empty">Tap any service card above to record a quick sale.</td></tr>';
  } else {
    rtbody.innerHTML = records.map((r) => `
      <tr>
        <td class="mono small muted">${esc(r.timestamp.slice(5, 16))}</td>
        <td><strong>${esc(r.service_name)}</strong></td>
        <td class="mono">${r.quantity}</td>
        <td class="mono small muted">${money(r.unit_price)}</td>
        <td class="mono strong">${money(r.total_price)}</td>
        <td><span class="badge">${esc(r.payment_method)}</span></td>
        <td><button class="icon-btn danger" data-del-svc="${r.id}">Delete</button></td>
      </tr>
    `).join('');
    rtbody.querySelectorAll('[data-del-svc]').forEach((b) => {
      b.addEventListener('click', async () => {
        await window.printx.deleteServiceRecord(Number(b.dataset.delSvc));
        loadServices();
        loadDashboard();
      });
    });
  }
}

// ---------------- Reports ----------------
async function loadReports() {
  const rep = await window.printx.getReport({
    fromDate: $('rep-from').value,
    toDate: $('rep-to').value,
  });
  $('rep-total').textContent = money(rep.totalRevenue);
  $('rep-bw-rev').textContent = money(rep.bw.revenue);
  $('rep-bw-meta').textContent = `${rep.bw.pages} pages · ${rep.bw.jobs} jobs`;
  $('rep-color-rev').textContent = money(rep.color.revenue);
  $('rep-color-meta').textContent = `${rep.color.pages} pages · ${rep.color.jobs} jobs`;
  $('rep-svc-rev').textContent = money(rep.services.revenue);
  $('rep-svc-meta').textContent = `${rep.services.jobs} items sold`;

  const maxDay = Math.max(1, ...rep.byDay.map((d) => d.revenue));
  $('rep-daily-bars').innerHTML = rep.byDay.length
    ? rep.byDay.map((d) => `
        <div class="bar-row">
          <span class="mono muted">${esc(d.day.slice(5))}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(4, (d.revenue / maxDay) * 100)}%"></div></div>
          <strong class="mono" style="text-align:right;">${money(d.revenue)}</strong>
        </div>
      `).join('')
    : '<div class="empty-box">No print data in this range yet.</div>';

  const maxP = Math.max(1, ...rep.byPrinter.map((p) => p.revenue));
  $('rep-printer-list').innerHTML = rep.byPrinter.length
    ? rep.byPrinter.map((p) => `
        <div class="bar-row">
          <span class="small" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(p.printer_name)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(4, (p.revenue / maxP) * 100)}%"></div></div>
          <strong class="mono" style="text-align:right;">${money(p.revenue)}</strong>
        </div>
      `).join('')
    : '<div class="empty-box">No printer activity yet.</div>';
}

// ---------------- Settings ----------------
async function loadSettings() {
  const [s, printers] = await Promise.all([
    window.printx.getSettings(),
    window.printx.getPrinters(),
  ]);
  state.settings = s;
  $('set-shop-name').value = s.shop_name || 'PrintX Counter';
  $('set-currency').value = s.currency || 'INR';
  $('set-bw').value = s.bw_price ?? 2;
  $('set-color').value = s.color_price ?? 10;
  $('set-duplex').value = s.duplex_discount_percent ?? 10;
  $('set-a3').value = s.a3_multiplier ?? 2;
  $('set-staple').value = s.staple_fee ?? 5;
  $('set-spiral').value = s.spiral_fee ?? 40;
  $('set-relay-url').value = s.central_relay_url || '';
  $('set-auto-monitor').checked = Boolean(s.auto_monitor);
  $('set-sound').checked = Boolean(s.sound_enabled);

  const sel = $('set-printer');
  sel.innerHTML = '<option value="">System Default</option>' +
    printers.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('');
  sel.value = s.default_printer || '';
}

function refreshActiveView() {
  if (state.view === 'dashboard') loadDashboard();
  if (state.view === 'qr') loadQrView();
  if (state.view === 'prints') loadPrintLogs();
  if (state.view === 'services') loadServices();
  if (state.view === 'reports') loadReports();
  if (state.view === 'settings') loadSettings();
}

// ---------------- Wire Events ----------------
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});
document.querySelectorAll('[data-goto]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.goto));
});

$('btn-refresh').addEventListener('click', () => {
  loadDashboard();
  refreshActiveView();
  toast('Refreshed');
});
$('btn-quick-qr').addEventListener('click', () => switchView('qr'));

// QR controls
document.querySelectorAll('.qr-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.qrMode = tab.dataset.qrmode;
    renderQrDisplay();
  });
});

$('btn-download-qr').addEventListener('click', async () => {
  if (!state.qrInfo) return;
  const isRelay = state.qrMode === 'relay' && state.qrInfo.relayScanUrl;
  const url = isRelay ? state.qrInfo.relayScanUrl : state.qrInfo.wifiScanUrl;
  const res = await window.printx.saveQrPng(url, isRelay ? '4G5G' : 'WiFi');
  if (res.ok) toast('Saved QR code PNG');
});

$('btn-copy-qr').addEventListener('click', async () => {
  if (!state.qrInfo) return;
  const isRelay = state.qrMode === 'relay' && state.qrInfo.relayScanUrl;
  const url = isRelay ? state.qrInfo.relayScanUrl : state.qrInfo.wifiScanUrl;
  await window.printx.copyText(url);
  toast('QR upload link copied');
});

$('btn-rotate-qr').addEventListener('click', async () => {
  if (!confirm('Generate a new Shop ID? Old printed QR posters will stop working.')) return;
  await window.printx.regenerateShopId();
  await loadQrView();
  await loadDashboard();
  toast('New Shop QR ID generated');
});

$('btn-sync-relay').addEventListener('click', async () => {
  const st = await window.printx.syncRelayNow();
  updateRelayIndicator(st);
  toast(st.state === 'connected' ? '4G/5G Relay synced' : `Relay: ${st.lastError || st.state}`);
});

$('btn-queue-pause').addEventListener('click', async () => {
  const wantPause = !Boolean(state.queueState?.paused);
  const nextState = await window.printx.setQueuePaused(wantPause);
  updateQueueUI(nextState);
  toast(wantPause ? 'Queue paused — active job will finish, next jobs wait' : 'Queue resumed');
  if (state.view === 'qr') renderQrJobs(state.qrInfo?.jobs || []);
});

$('btn-queue-stop-active').addEventListener('click', async () => {
  const active = state.queueState?.active;
  if (!active) return;
  const res = await window.printx.stopQueueJob(active.jobId);
  if (res.queueState) updateQueueUI(res.queueState);
  toast(res.ok ? `Stopped ${active.token}` : (res.error || 'Could not stop print.'));
  loadQrView();
  loadDashboard();
});

$('btn-printer-access').addEventListener('click', async () => {
  const grant = !state.printerSession.granted;
  const res = await window.printx.setPrinterSession({ granted: grant });
  state.settings = res.settings;
  updatePrinterSessionUI(res.printerSession);
  toast(grant ? 'Printer access granted for this session' : 'Printer access locked & Auto-Print turned off');
});

$('qr-auto-print-toggle').addEventListener('change', async (e) => {
  const want = e.target.checked;
  if (want && !state.printerSession.granted) {
    const res = await window.printx.setPrinterSession({ granted: true, autoPrint: true });
    state.settings = res.settings;
    updatePrinterSessionUI(res.printerSession);
    toast('Printer access granted & Auto-Print enabled for this session');
    return;
  }
  state.settings = await window.printx.saveSettings({ auto_print: want });
  updatePrinterSessionUI(state.printerSession);
  toast(want ? 'Auto-Print enabled (Wi-Fi & 4G/5G)' : 'Auto-Print disabled — confirmation popup active');
});

// Modal controls
document.querySelectorAll('#modal-pay-seg button').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.modalPayMethod = btn.dataset.pay;
    document.querySelectorAll('#modal-pay-seg button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

$('modal-open-file').addEventListener('click', async () => {
  if (!state.activeModalJob) return;
  const res = await window.printx.openQrFile(state.activeModalJob.id);
  if (!res.ok) toast(res.error || 'Cannot preview file.');
});

$('modal-decline').addEventListener('click', async () => {
  if (!state.activeModalJob) return;
  await window.printx.rejectQrJob(state.activeModalJob.id, 'Declined by counter');
  closeApprovalModal();
  loadQrView();
  loadDashboard();
});

$('modal-approve').addEventListener('click', async () => {
  if (!state.activeModalJob) return;
  const job = state.activeModalJob;
  const payStatus = state.modalPayMethod === 'PENDING' ? 'pending' : 'paid';
  const res = await window.printx.approveQrJob(job.id, {
    paymentMethod: state.modalPayMethod,
    paymentStatus: payStatus,
    grantSession: Boolean($('modal-grant-session')?.checked),
  });
  if (res.printerSession) updatePrinterSessionUI(res.printerSession);
  closeApprovalModal();
  if (res.ok) {
    toast(`Approved ${job.token} (${state.modalPayMethod}) — printing!`);
  } else {
    toast(res.error || 'Approval failed.');
  }
  loadQrView();
  loadDashboard();
});

// Manual print entry
['mp-pages', 'mp-copies', 'mp-type', 'mp-paper', 'mp-duplex'].forEach((id) => {
  $(id).addEventListener('input', updateManualEstimate);
  $(id).addEventListener('change', updateManualEstimate);
});

$('manual-print-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await window.printx.addPrintJob({
    document_name: $('mp-doc').value.trim(),
    pages: Number($('mp-pages').value),
    copies: Number($('mp-copies').value),
    print_type: $('mp-type').value,
    paper_size: $('mp-paper').value,
    is_duplex: $('mp-duplex').checked,
    payment_method: $('mp-payment').value,
    payment_status: $('mp-payment').value === 'PENDING' ? 'pending' : 'paid',
  });
  $('mp-doc').value = '';
  $('mp-pages').value = 1;
  $('mp-copies').value = 1;
  updateManualEstimate();
  toast('Print job added');
  loadPrintLogs();
  loadDashboard();
});

$('log-search').addEventListener('input', () => {
  clearTimeout(logSearchTimer);
  logSearchTimer = setTimeout(loadPrintLogs, 180);
});
['log-type-filter', 'log-from', 'log-to'].forEach((id) => {
  $(id).addEventListener('input', loadPrintLogs);
  $(id).addEventListener('change', loadPrintLogs);
});

// Services
$('btn-toggle-add-svc').addEventListener('click', () => {
  const form = $('add-catalog-form');
  form.style.display = form.style.display === 'none' ? 'grid' : 'none';
});
$('add-catalog-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await window.printx.addCatalogService({
    name: $('cat-name').value.trim(),
    unit_price: Number($('cat-price').value),
    category: $('cat-category').value.trim() || 'General',
  });
  $('cat-name').value = '';
  $('cat-price').value = '';
  $('add-catalog-form').style.display = 'none';
  toast('Service added');
  loadServices();
});

// Reports
$('btn-rep-apply').addEventListener('click', loadReports);
$('btn-export-csv').addEventListener('click', async () => {
  const res = await window.printx.exportCsv({
    fromDate: $('rep-from').value,
    toDate: $('rep-to').value,
  });
  if (res.ok) toast('Report exported to CSV');
});

// Settings
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  state.settings = await window.printx.saveSettings({
    shop_name: $('set-shop-name').value.trim(),
    currency: $('set-currency').value,
    bw_price: Number($('set-bw').value),
    color_price: Number($('set-color').value),
    duplex_discount_percent: Number($('set-duplex').value),
    a3_multiplier: Number($('set-a3').value),
    staple_fee: Number($('set-staple').value),
    spiral_fee: Number($('set-spiral').value),
    default_printer: $('set-printer').value,
    central_relay_url: $('set-relay-url').value.trim(),
    auto_monitor: $('set-auto-monitor').checked,
    sound_enabled: $('set-sound').checked,
  });
  toast('Settings saved & synced with QR Drop');
  loadDashboard();
});

$('btn-show-db').addEventListener('click', () => window.printx.showDbInFolder());
$('btn-reset-data').addEventListener('click', async () => {
  if (!confirm('Reset all print logs, service sales, and QR history? Your shop settings and Shop ID stay safe.')) return;
  await window.printx.resetData();
  toast('Transactional data cleared');
  loadDashboard();
  refreshActiveView();
});

// Live push events from Electron main process
window.printx.onEvent('qr:new-job', (job) => {
  playChime();
  if (job.status === 'printing') {
    toast(`Auto-printing ${job.token}: ${job.filename}`);
  } else {
    toast(`New QR Job ${job.token}: ${job.filename}`);
    if (!state.activeModalJob) openApprovalModal(job);
  }
  loadDashboard();
  if (state.view === 'qr') loadQrView();
});

window.printx.onEvent('printer:session', (ps) => {
  updatePrinterSessionUI(ps);
});

window.printx.onEvent('qr:job-updated', (job) => {
  if (job && job.status === 'ready_manual') {
    toast(`${job.token}: ${job.dispatch_note || 'Auto-print failed — click Open File to print manually.'}`);
  } else if (job && job.status === 'error') {
    toast(`${job.token}: ${job.dispatch_note || 'Print failed.'}`);
  } else if (job && job.status === 'printed') {
    toast(`${job.token} sent to printer!`);
  }
  if (state.view === 'qr') loadQrView();
  loadDashboard();
});

window.printx.onEvent('print:detected', (job) => {
  toast(`Auto-detected print: ${job.document_name} (${job.pages} pg)`);
  loadDashboard();
  if (state.view === 'prints') loadPrintLogs();
});

window.printx.onEvent('relay:status', (status) => {
  updateRelayIndicator(status);
});

window.printx.onEvent('queue:updated', (qs) => {
  updateQueueUI(qs);
  if (state.view === 'qr' && state.qrInfo) {
    renderQrJobs(state.qrInfo.jobs || []);
  }
});

// Boot
loadDashboard();
