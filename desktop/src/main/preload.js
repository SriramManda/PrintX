'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('printx', {
  // Dashboard & Info
  getDashboard: () => ipcRenderer.invoke('dashboard:get'),
  getPrinters: () => ipcRenderer.invoke('printers:list'),
  getPrinterSession: () => ipcRenderer.invoke('printer:getSession'),
  setPrinterSession: (payload) => ipcRenderer.invoke('printer:setSession', payload),
  getAppInfo: () => ipcRenderer.invoke('app:info'),

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  regenerateShopId: () => ipcRenderer.invoke('settings:regenerateShopId'),

  // Print Logs & History
  listPrintJobs: (filter) => ipcRenderer.invoke('prints:list', filter),
  addPrintJob: (job) => ipcRenderer.invoke('prints:add', job),
  togglePrintType: (id) => ipcRenderer.invoke('prints:toggleType', id),
  updatePrintPages: (id, pages) => ipcRenderer.invoke('prints:updatePages', id, pages),
  deletePrintJob: (id) => ipcRenderer.invoke('prints:delete', id),

  // Services
  listCatalogServices: () => ipcRenderer.invoke('services:catalogList'),
  addCatalogService: (svc) => ipcRenderer.invoke('services:catalogAdd', svc),
  deleteCatalogService: (id) => ipcRenderer.invoke('services:catalogDelete', id),
  recordServiceSale: (sale) => ipcRenderer.invoke('services:recordSale', sale),
  listServiceRecords: () => ipcRenderer.invoke('services:recordsList'),
  deleteServiceRecord: (id) => ipcRenderer.invoke('services:recordDelete', id),

  // QR Drop & Cloud Relay
  getQrInfo: () => ipcRenderer.invoke('qr:info'),
  listQrJobs: () => ipcRenderer.invoke('qr:jobs'),
  approveQrJob: (id, opts) => ipcRenderer.invoke('qr:approve', id, opts),
  rejectQrJob: (id, reason) => ipcRenderer.invoke('qr:reject', id, reason),
  getQueueState: () => ipcRenderer.invoke('queue:state'),
  setQueuePaused: (paused) => ipcRenderer.invoke('queue:pause', paused),
  reorderQueue: (id, direction) => ipcRenderer.invoke('queue:reorder', id, direction),
  stopQueueJob: (id) => ipcRenderer.invoke('queue:stop', id),
  openQrFile: (id) => ipcRenderer.invoke('qr:openFile', id),
  saveQrPng: (url, label) => ipcRenderer.invoke('qr:savePng', url, label),
  syncRelayNow: () => ipcRenderer.invoke('relay:syncNow'),

  // Reports & Export
  getReport: (filter) => ipcRenderer.invoke('reports:get', filter),
  exportCsv: (filter) => ipcRenderer.invoke('reports:exportCsv', filter),
  resetData: () => ipcRenderer.invoke('data:reset'),

  // Utilities
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  showDbInFolder: () => ipcRenderer.invoke('shell:showDb'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),

  // Live events pushed from main process
  onEvent: (channel, handler) => {
    const allowed = new Set([
      'qr:new-job',
      'qr:job-updated',
      'print:detected',
      'relay:status',
      'printer:session',
      'queue:updated',
    ]);
    if (!allowed.has(channel)) return () => {};
    const listener = (_evt, payload) => handler(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
