'use strict';

const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

/**
 * Pure-JS document page counter (zero Python / external tools needed).
 * Supports PDF, DOCX, TXT, and images.
 * Returns { pages: number, autoDetected: boolean }
 */
function detectPageCount(filePath, extOverride) {
  const ext = (extOverride || path.extname(filePath) || '').toLowerCase();

  try {
    if (ext === '.pdf') {
      return countPdfPages(filePath);
    }
    if (ext === '.docx') {
      return countDocxPages(filePath);
    }
    if (ext === '.txt') {
      return countTextPages(filePath);
    }
    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      return { pages: 1, autoDetected: true };
    }
  } catch {
    // Fall back safely if file is malformed or encrypted
  }

  return { pages: 1, autoDetected: false };
}

function countPdfPages(filePath) {
  const buf = fs.readFileSync(filePath);
  // Latin-1 preserves raw byte indices cleanly for PDF structure markers
  const text = buf.toString('latin1');

  // Prefer /Count inside /Pages dictionary — allow wide window for 100+ page /Kids arrays
  // and handle both key orders: (/Type /Pages ... /Count N) and (/Count N ... /Type /Pages)
  const counts = [];
  for (const m of text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,6000}?\/Count\s+(\d+)/g)) {
    const n = parseInt(m[1], 10);
    if (n > 0 && n < 50000) counts.push(n);
  }
  for (const m of text.matchAll(/\/Count\s+(\d+)\s*[\s\S]{0,6000}?\/Type\s*\/Pages\b/g)) {
    const n = parseInt(m[1], 10);
    if (n > 0 && n < 50000) counts.push(n);
  }
  if (counts.length > 0) {
    return { pages: Math.max(...counts), autoDetected: true };
  }

  // Fallback: count leaf /Type /Page objects (exclude /Pages)
  const pageMatches = text.match(/\/Type\s*\/Page\b(?!\s*s\b)/g);
  if (pageMatches && pageMatches.length > 0) {
    return { pages: pageMatches.length, autoDetected: true };
  }

  return { pages: 1, autoDetected: false };
}

function countDocxPages(filePath) {
  const zip = new AdmZip(filePath);
  const appXmlEntry = zip.getEntry('docProps/app.xml');
  if (appXmlEntry) {
    const xml = appXmlEntry.getData().toString('utf8');
    const match = xml.match(/<Pages>(\d+)<\/Pages>/i);
    if (match) {
      const n = parseInt(match[1], 10);
      if (n > 0) return { pages: n, autoDetected: true };
    }
  }
  return { pages: 1, autoDetected: false };
}

function countTextPages(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.trim()) return { pages: 1, autoDetected: true };
  const lines = content.split(/\r?\n/);
  // Estimate ~48 lines per A4 printed page
  return { pages: Math.max(1, Math.ceil(lines.length / 48)), autoDetected: true };
}

module.exports = {
  detectPageCount,
};
