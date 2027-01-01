'use strict';

const CURRENCY_SYMBOLS = {
  INR: '₹',
  USD: '$',
  EUR: '€',
  GBP: '£',
};

function currencySymbol(code) {
  return CURRENCY_SYMBOLS[(code || 'INR').toUpperCase()] || '₹';
}

function formatMoney(amount, code = 'INR') {
  const num = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  return `${currencySymbol(code)}${num.toFixed(2)}`;
}

function parsePageRange(totalPages, rangeStr) {
  const total = Math.max(1, parseInt(totalPages, 10) || 1);
  const raw = String(rangeStr || 'all').trim().toLowerCase();
  if (!raw || raw === 'all') {
    return total;
  }

  const chosen = new Set();
  const parts = raw.split(',');
  for (const part of parts) {
    const token = part.trim();
    if (!token) continue;
    const dash = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (dash) {
      let start = Math.max(1, Math.min(total, parseInt(dash[1], 10)));
      let end = Math.max(1, Math.min(total, parseInt(dash[2], 10)));
      if (start > end) [start, end] = [end, start];
      for (let i = start; i <= end; i += 1) chosen.add(i);
    } else if (/^\d+$/.test(token)) {
      const p = parseInt(token, 10);
      if (p >= 1 && p <= total) chosen.add(p);
    }
  }

  return chosen.size > 0 ? chosen.size : total;
}

function calculatePrintCost({
  pages = 1,
  copies = 1,
  mode = 'BW',
  sides = 'ONE_SIDED',
  paperSize = 'A4',
  binding = 'NONE',
  settings = {},
}) {
  const safePages = Math.max(1, parseInt(pages, 10) || 1);
  const safeCopies = Math.max(1, Math.min(200, parseInt(copies, 10) || 1));

  const bwPrice = Number(settings.bw_price ?? 2.0);
  const colorPrice = Number(settings.color_price ?? 10.0);
  const duplexDiscountPct = Number(settings.duplex_discount_percent ?? 10.0);
  const a3Multiplier = Number(settings.a3_multiplier ?? 2.0);
  const stapleFee = Number(settings.staple_fee ?? 5.0);
  const spiralFee = Number(settings.spiral_fee ?? 40.0);

  let perPage = String(mode).toUpperCase() === 'COLOR' ? colorPrice : bwPrice;
  if (String(paperSize).toUpperCase() === 'A3') {
    perPage *= a3Multiplier;
  }
  if (String(sides).toUpperCase() === 'TWO_SIDED' && safePages >= 2 && duplexDiscountPct > 0) {
    perPage *= Math.max(0, 1 - duplexDiscountPct / 100);
  }

  let total = safePages * safeCopies * perPage;

  const bind = String(binding).toUpperCase();
  if (bind === 'STAPLE') {
    total += stapleFee * safeCopies;
  } else if (bind === 'SPIRAL') {
    total += spiralFee * safeCopies;
  }

  return {
    perPage: round2(perPage),
    totalCost: round2(total),
  };
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function localTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function localDateKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function csvCell(val) {
  const s = val == null ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function normalizePageRangeArg(totalPages, rangeStr) {
  const total = Math.max(1, parseInt(totalPages, 10) || 1);
  const raw = String(rangeStr || 'all').trim().toLowerCase();
  if (!raw || raw === 'all') return '';

  const valid = [];
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const dash = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (dash) {
      let start = Math.max(1, Math.min(total, parseInt(dash[1], 10)));
      let end = Math.max(1, Math.min(total, parseInt(dash[2], 10)));
      if (start > end) [start, end] = [end, start];
      valid.push(start === end ? `${start}` : `${start}-${end}`);
    } else if (/^\d+$/.test(token)) {
      const p = parseInt(token, 10);
      if (p >= 1 && p <= total) valid.push(`${p}`);
    }
  }
  return valid.join(',');
}

module.exports = {
  CURRENCY_SYMBOLS,
  currencySymbol,
  formatMoney,
  parsePageRange,
  normalizePageRangeArg,
  calculatePrintCost,
  round2,
  localTimestamp,
  localDateKey,
  csvCell,
};
