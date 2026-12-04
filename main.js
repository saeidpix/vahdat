'use strict';
const { app, BrowserWindow, Menu, ipcMain, dialog, safeStorage } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os');
const crypto = require('crypto');
const __mark = s => { if (process.argv.includes('--smoke') && process.env.SMOKE_OUT) { try { require('fs').writeFileSync(process.env.SMOKE_OUT + '.stage', s); } catch (_) {} } };
__mark('start');
let Database;
try { Database = require('better-sqlite3'); __mark('required'); }
catch (e) {
  if (process.argv.includes('--smoke') && process.env.SMOKE_OUT) { try { require('fs').writeFileSync(process.env.SMOKE_OUT, JSON.stringify({ ok: false, arch: process.arch, error: 'sqlite module: ' + String(e && e.message || e) })); } catch (_) {} process.exit(1); }
  require('electron').dialog.showErrorBox('بارپایانه', 'بخش ذخیره‌سازی برنامه بارگذاری نشد. برنامه را دوباره نصب کنید.\n\n' + String(e && e.message || e)); process.exit(1);
}
const { Store } = require('./storage');
const backup = require('./backup');

const SMOKE = process.argv.includes('--smoke');
// Forms and tables need no GPU; software rendering avoids crashes with old or missing graphics drivers (Windows 7, 32-bit machines).
app.disableHardwareAcceleration();
// 32-bit build: keep graphics inside the main process. On machines without a usable graphics driver the separate GPU process of the 32-bit build fails to start and takes the whole program down.
if (process.arch === 'ia32') app.commandLine.appendSwitch('in-process-gpu');
// Keep existing installations' database path stable when the visible product name changes.
app.setPath('userData', SMOKE ? fs.mkdtempSync(path.join(os.tmpdir(), 'avsmoke-')) : path.join(app.getPath('appData'), 'Barnameh'));

let store, win, cloudBackup, backupBusy = false, restoreBusy = false;
const dbPath = () => path.join(app.getPath('userData'), 'autobenz.db');
const settingsPath = () => path.join(app.getPath('userData'), 'backup-settings.json');
const upgradeDir = () => path.join(app.getPath('userData'), 'upgrade-backups');
const versionPath = () => path.join(app.getPath('userData'), 'data-version.json');
// Highest waybill number ever issued, kept outside the database: after restoring an older backup the numbers issued
// since that backup must not be handed out again.
const SEQ_KEY = 'autobenz-preview-waybill-sequence-v13';
const seqPath = () => path.join(app.getPath('userData'), 'waybill-seq.json');
const readSeqGuard = () => { try { return Number(JSON.parse(fs.readFileSync(seqPath(), 'utf8')).max) || 0; } catch (_) { return 0; } };
let seqGuard = 0;
function guardSeq(v) { let n = 0; try { n = Number(JSON.parse(v)) || 0; } catch (_) {} if (n > seqGuard) { seqGuard = n; try { fs.writeFileSync(seqPath(), JSON.stringify({ max: n })); } catch (_) {} } }
function applySeqGuard() {
  seqGuard = readSeqGuard();
  let cur = 0; try { cur = Number(JSON.parse(store.getAll()[SEQ_KEY] || '0')) || 0; } catch (_) {}
  if (seqGuard > cur) store.set(SEQ_KEY, JSON.stringify(seqGuard)); else if (cur > seqGuard) guardSeq(JSON.stringify(cur));
}
const defaults = () => ({ enabled: true, intervalMinutes: 60, dir: path.join(app.getPath('userData'), 'backups'), lastOk: null, lastError: null, lastFile: null });
function readSettings() { try { return { ...defaults(), ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) }; } catch (_) { return defaults(); } }
function writeSettings(s) {
  const target = settingsPath(), temp = target + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(s, null, 1));
  fs.renameSync(temp, target);
}

async function runBackup(tag) {
  if (backupBusy || (restoreBusy && tag !== 'pre-restore')) return { ok: false, error: 'busy' };
  backupBusy = true;
  const s = readSettings();
  try {
    const r = await backup.makeBackup(store, s.dir, tag);
    writeSettings({ ...readSettings(), lastOk: Date.now(), lastError: null, lastFile: r.file });
    return { ok: true, ...r };
  } catch (e) {
    const error = String(e && e.message || e);
    try { writeSettings({ ...readSettings(), lastError: error, lastErrorAt: Date.now() }); }
    catch (settingsError) { console.error('backup settings', settingsError); }
    return { ok: false, error };
  } finally { backupBusy = false; }
}
function schedule() {
  setInterval(() => {
    const s = readSettings();
    if (!s.enabled) return;
    const last = s.lastOk || 0;
    if (Date.now() - last >= Math.max(5, s.intervalMinutes) * 60000) runBackup();
  }, 60000);
  setTimeout(() => { const s = readSettings(); if (s.enabled && Date.now() - (s.lastOk || 0) >= s.intervalMinutes * 60000) runBackup(); }, 20000);
}
// First choice for backups is another fixed drive of this computer (a failed system disk must not take the backups with it).
// The folder is picked automatically until the admin chooses one by hand.
function parseDrives(text) {
  return String(text || '').split(/\r?\n/).map(l => l.trim().split('=')).filter(p => p.length >= 3 && /^[A-Za-z]:$/.test(p[0]))
    .map(p => ({ id: p[0].toUpperCase(), type: Number(p[1]), free: Number(p[2]) || 0 }));
}
function pickBackupDrive(drives, systemRoot) {
  const sys = String(systemRoot || '').slice(0, 2).toUpperCase();
  return drives.filter(d => d.type === 3 && d.id !== sys && d.free > 200 * 1024 * 1024).sort((a, b) => b.free - a.free);
}
function autoBackupDir() {
  return new Promise(resolve => {
    const s = readSettings();
    if (process.platform !== 'win32' || s.dirAuto === false) return resolve(null);
    const cp = require('child_process');
    const cmd = "Get-WmiObject Win32_LogicalDisk | ForEach-Object { $_.DeviceID + '=' + $_.DriveType + '=' + $_.FreeSpace }";
    cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { timeout: 15000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      for (const d of pickBackupDrive(parseDrives(out), path.parse(app.getPath('userData')).root)) {
        const dir = d.id + '\\BarnamehBackup';
        try {
          fs.mkdirSync(dir, { recursive: true });
          const probe = path.join(dir, '.write-test'); fs.writeFileSync(probe, '1'); fs.unlinkSync(probe);
          const cur = readSettings();
          if (cur.dirAuto === false) return resolve(null);
          if (path.resolve(cur.dir).toLowerCase() !== path.resolve(dir).toLowerCase()) { cur.dir = dir; cur.dirAuto = true; writeSettings(cur); }
          return resolve(dir);
        } catch (_) { /* not writable: try the next drive */ }
      }
      resolve(null);
    });
  });
}
function backupState() {
  const s = readSettings();
  const root = p => path.parse(path.resolve(p)).root.toLowerCase();
  const due = Math.max(3 * s.intervalMinutes * 60000, 24 * 3600000);
  const warn = s.enabled ? ((s.lastErrorAt && s.lastErrorAt > (s.lastOk || 0)) ? 'error' : (s.lastOk && Date.now() - s.lastOk > due ? 'stale' : '')) : 'off';
  return { settings: s, warn, list: [...backup.list(s.dir), ...backup.list(upgradeDir())].sort((a,b) => b.time-a.time), upgradeDir: upgradeDir(), sameDrive: root(s.dir) === root(dbPath()), dbPath: dbPath() };
}

// Before an updated app can change existing data, keep and verify a recoverable snapshot.
async function protectUpgrade(hadDatabase) {
  const version = app.getVersion();
  const files = ['main.js', 'preload.js', 'storage.js', 'backup.js', 'updater.js', 'cloud-backup.js', 'remote-backup-upload.js', 'remote-backup-ftps.js', 'remote-backup-crypto.js', 'app/index.html'];
  const digest = crypto.createHash('sha256');
  for (const file of files) { const source = path.join(__dirname, file); if (fs.existsSync(source)) digest.update(file).update(fs.readFileSync(source)); }
  const fingerprint = digest.digest('hex');
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(versionPath(), 'utf8')); } catch (_) {}
  if (previous.version === version && previous.fingerprint === fingerprint) return;
  if (hadDatabase) {
    const dir = upgradeDir();
    fs.mkdirSync(dir, { recursive: true });
    const saved = await backup.makeBackup(store, dir, 'pre-upgrade');
    const testPath = path.join(dir, 'verify-' + process.pid + '.db');
    const restored = await backup.unpackForRestore(saved.file, testPath, Database);
    fs.unlinkSync(restored);
    for (const file of [seqPath(), settingsPath()]) {
      if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dir, path.basename(file) + '-before-' + version));
    }
  }
  const temp = versionPath() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ version, fingerprint }));
  fs.renameSync(temp, versionPath());
}

async function backupBeforeUpdate() {
  if (backupBusy || restoreBusy) throw new Error('پشتیبان‌گیری یا بازیابی دیگری در حال اجراست؛ دوباره تلاش کنید.');
  backupBusy = true;
  try {
    const dir = upgradeDir();
    fs.mkdirSync(dir, { recursive: true });
    const saved = await backup.makeBackup(store, dir, 'pre-update');
    const verified = await backup.unpackForRestore(saved.file, path.join(dir, 'update-check-' + process.pid + '.db'), Database);
    fs.unlinkSync(verified);
    for (const file of [seqPath(), settingsPath()]) {
      if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dir, path.basename(file) + '-before-update-' + app.getVersion()));
    }
  } finally { backupBusy = false; }
}

async function restoreBackupFile(file) {
  if (restoreBusy || backupBusy) return { ok: false, error: 'پشتیبان‌گیری یا بازیابی دیگری در حال اجراست.' };
  restoreBusy = true;
  let tmp = null, closed = false, oldFile = null;
  try {
    tmp = await backup.unpackForRestore(file, dbPath(), Database);
    const pre = await runBackup('pre-restore');
    if (!pre.ok) throw new Error('قبل از بازگردانی بکاپ ایمنی ساخته نشد: ' + pre.error);
    const verified = await backup.unpackForRestore(pre.file, path.join(app.getPath('userData'), 'pre-restore-check-' + process.pid), Database);
    fs.unlinkSync(verified);
    store.close(); closed = true;
    for (const ext of ['-wal', '-shm']) { try { fs.unlinkSync(dbPath() + ext); } catch (_) {} }
    oldFile = dbPath() + '.before-restore-' + Date.now();
    fs.renameSync(dbPath(), oldFile);
    try { fs.renameSync(tmp, dbPath()); tmp = null; }
    catch (err) { fs.renameSync(oldFile, dbPath()); oldFile = null; throw err; }
    app.relaunch(); app.exit(0); return { ok: true };
  } catch (e) {
    if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} }
    if (closed) {
      try { if (!fs.existsSync(dbPath()) && oldFile) fs.renameSync(oldFile, dbPath()); if (!fs.existsSync(dbPath())) throw new Error('فایل اصلی پایگاه داده در دسترس نیست'); store = new Store(dbPath(), Database); }
      catch (reopenError) { return { ok: false, error: 'بازگردانی ناموفق بود و برنامه باید بسته شود؛ نسخه قبلی در پوشه اطلاعات محفوظ است: ' + String(reopenError.message || reopenError) }; }
    }
    return { ok: false, error: String(e && e.message || e) };
  } finally { restoreBusy = false; }
}

function registerIpc() {
  const { createUpdater } = require('./updater');
  const { autoUpdater } = require('electron-updater');
  const updates = createUpdater({
    updater: autoUpdater, app, arch: process.arch, backupBeforeInstall: backupBeforeUpdate,
    setWindowEnabled: enabled => { if (win && !win.isDestroyed()) win.setEnabled(enabled); },
    notify: state => { if (win && !win.isDestroyed()) win.webContents.send('updates:state', state); }
  });
  const validUpdateSender = e => win && e.sender === win.webContents;
  ipcMain.handle('cloud:state', e => validUpdateSender(e) ? cloudBackup.state() : null);
  ipcMain.handle('cloud:configure', (e, input) => validUpdateSender(e) ? cloudBackup.configure(input) : null);
  ipcMain.handle('cloud:schedule', (e, input) => validUpdateSender(e) ? cloudBackup.setSchedule(input) : null);
  ipcMain.handle('cloud:run', e => validUpdateSender(e) ? cloudBackup.run({ force: true }) : null);
  ipcMain.handle('cloud:list', e => validUpdateSender(e) ? cloudBackup.list() : null);
  ipcMain.handle('cloud:restore', async (e, id) => {
    if (!validUpdateSender(e)) return { ok: false, error: 'دسترسی نامعتبر است.' };
    let file;
    try {
      win.setEnabled(false);
      file = await cloudBackup.prepareRestore(id);
      return await restoreBackupFile(file);
    } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
    finally { if (file) { try { fs.unlinkSync(file); } catch (_) {} } if (win && !win.isDestroyed()) win.setEnabled(true); }
  });
  ipcMain.handle('updates:state', e => validUpdateSender(e) ? updates.getState() : null);
  ipcMain.handle('updates:check', e => validUpdateSender(e) ? updates.check() : null);
  ipcMain.handle('updates:download', e => validUpdateSender(e) ? updates.download() : null);
  ipcMain.handle('updates:install', e => validUpdateSender(e) ? updates.install() : null);
  ipcMain.on('kv:all', e => { e.returnValue = store.getAll(); });
  const fail = (e, err) => { console.error('storage', err); try { e.sender.send('kv:error', String(err && err.message || err)); } catch (_) {} };
  ipcMain.on('kv:set', (e, k, v) => { try { store.set(k, v); if (k === SEQ_KEY) guardSeq(v); e.returnValue = { ok: true }; } catch (err) { fail(e, err); e.returnValue = { ok: false, error: String(err && err.message || err) }; } });
  ipcMain.on('kv:set-many', (e, entries) => {
    try {
      if (!validUpdateSender(e) || !Array.isArray(entries) || entries.length > 4 ||
          entries.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(value => typeof value !== 'string'))) {
        throw new Error('Invalid storage transaction');
      }
      store.setMany(entries);
      for (const [key, value] of entries) if (key === SEQ_KEY) guardSeq(value);
      e.returnValue = { ok: true };
    } catch (err) { fail(e, err); e.returnValue = { ok: false, error: String(err && err.message || err) }; }
  });
  ipcMain.on('kv:remove', (e, k) => { try { store.remove(k); e.returnValue = { ok: true }; } catch (err) { fail(e, err); e.returnValue = { ok: false, error: String(err && err.message || err) }; } });
  // native, synchronous confirm/alert: avoids the Electron/Windows problem where inputs stop accepting focus after window.confirm()
  ipcMain.on('dlg:confirm', (e, msg) => { e.returnValue = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['بله', 'خیر'], defaultId: 0, cancelId: 1, noLink: true, title: 'بارپایانه', message: String(msg || '') }) === 0; });
  ipcMain.on('dlg:alert', (e, msg) => { dialog.showMessageBoxSync(win, { type: 'info', buttons: ['متوجه شدم'], noLink: true, title: 'بارپایانه', message: String(msg || '') }); e.returnValue = true; });
  // Print only the app window to the Windows default printer, without a dialog.
  ipcMain.handle('waybill:print-silent', e => new Promise(resolve => {
    if (!win || e.sender !== win.webContents) return resolve({ ok: false, error: 'invalid sender' });
    try {
      e.sender.print({ silent: true, printBackground: true, pageSize: 'A4' },
        (success, reason) => resolve({ ok: success, error: reason || '' }));
    } catch (err) { resolve({ ok: false, error: String(err && err.message || err) }); }
  }));
  ipcMain.handle('backup:state', () => backupState());
  ipcMain.handle('backup:set', (_e, patch) => {
    const s = readSettings();
    if (typeof patch.enabled === 'boolean') s.enabled = patch.enabled;
    if (Number.isFinite(+patch.intervalMinutes)) s.intervalMinutes = Math.min(1440, Math.max(5, Math.round(+patch.intervalMinutes)));
    if (typeof patch.dir === 'string' && patch.dir) { s.dir = patch.dir; s.dirAuto = false; }
    writeSettings(s); return backupState();
  });
  ipcMain.handle('backup:choose', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'پوشه‌ی بکاپ (ترجیحاً روی درایو دیگر)', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('backup:run', async () => { const r = await runBackup('manual'); return { result: r, state: backupState() }; });
  ipcMain.handle('backup:restore', async (_e, file) => {
    const s = readSettings();
    const resolved = path.resolve(file);
    if (![path.resolve(s.dir), path.resolve(upgradeDir())].includes(path.dirname(resolved)) || !/\.db\.gz$/.test(resolved)) return { ok: false, error: 'فایل بکاپ معتبر نیست.' };
    return restoreBackupFile(resolved);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1366, height: 820, show: false, title: 'بارپایانه', autoHideMenuBar: false,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: false, nodeIntegration: false, sandbox: false, spellcheck: false }
  });
  const sendMenuCommand = command => {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed())
      win.webContents.send('app-menu:command', command);
  };
  const go = section => ({ click: () => sendMenuCommand(`section:${section}`) });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'File', submenu: [
      { label: 'بارنامه جدید', accelerator: 'Ctrl+N', click: () => sendMenuCommand('new-waybill') },
      { label: 'بارنامه‌های قبلی', click: () => sendMenuCommand('past-waybills') },
      { type: 'separator' },
      { role: 'quit', label: 'خروج از بارپایانه' }
    ] },
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'delete' },
      { type: 'separator' }, { role: 'selectAll' }, { type: 'separator' },
      { label: 'تنظیمات…', accelerator: 'Ctrl+,', click: () => sendMenuCommand('section:تنظیمات') }
    ] },
    { label: 'View', submenu: [
      { label: 'داشبورد اصلی', click: () => sendMenuCommand('dashboard') },
      { type: 'separator' },
      { label: 'صدور بارنامه', accelerator: 'F2', ...go('صدور بارنامه') },
      { label: 'تحویل به راننده', accelerator: 'F3', ...go('تحویل به راننده') },
      { label: 'دریافت در مقصد', accelerator: 'F4', ...go('دریافت در مقصد') },
      { label: 'ترخیص بار', accelerator: 'F5', ...go('ترخیص بار') },
      { label: 'جستجو و پیگیری', accelerator: 'F6', ...go('جستجو و پیگیری') },
      { label: 'گزارش‌ها', accelerator: 'F7', ...go('گزارش‌ها') },
      { label: 'انتخاب گزارش', submenu: [
        { label: 'بارهای دست راننده', click: () => sendMenuCommand('report:list') },
        { label: 'همهٔ بارنامه‌ها', click: () => sendMenuCommand('report:all') },
        { label: 'بارهای در مسیر و منتظر ترخیص', click: () => sendMenuCommand('report:status') },
        { type: 'separator' },
        { label: 'بارهای ارسالی', click: () => sendMenuCommand('report:sent') },
        { label: 'بارهای دریافتی', click: () => sendMenuCommand('report:received') },
        { label: 'خلاصهٔ گزارش', click: () => sendMenuCommand('report:summary') },
        { label: 'عملکرد کاربران و رانندگان', click: () => sendMenuCommand('report:performance') },
        { label: 'مشتریان پرتکرار', click: () => sendMenuCommand('report:customers') },
        { label: 'گزارش مسیرها', click: () => sendMenuCommand('report:routes') },
        { label: 'مشخصات بسته‌ها', click: () => sendMenuCommand('report:packages') },
        { label: 'دریافتی و مانده', click: () => sendMenuCommand('report:collections') },
        { label: 'ویرایش‌ها و ابطال‌ها', click: () => sendMenuCommand('report:audit') }
      ] },
      { label: 'گزارش مالی', ...go('گزارش مالی') },
      { label: 'تنظیمات برنامه', accelerator: 'F8', ...go('تنظیمات') },
      { type: 'separator' }, { role: 'reload' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' }, { role: 'togglefullscreen' }
    ] },
    { label: 'Help', submenu: [
      { label: 'راهنمای کلیدهای میانبر', click: () => dialog.showMessageBox(win, {
        type: 'info', title: 'راهنمای بارپایانه', buttons: ['بستن'], noLink: true,
        message: 'کلیدهای میانبر بارپایانه', detail: 'F2 صدور بارنامه\nF3 تحویل به راننده\nF4 دریافت در مقصد\nF5 ترخیص بار\nF6 جستجو و پیگیری\nF7 گزارش‌ها\nF8 تنظیمات برنامه'
      }) },
      { label: 'درباره بارپایانه', click: () => dialog.showMessageBox(win, {
        type: 'info', title: 'درباره بارپایانه', buttons: ['بستن'], noLink: true,
        message: 'بارپایانه', detail: `سیستم مدیریت بارنامه و تحویل بار\nنسخه ${app.getVersion()}`
      }) }
    ] }
  ]));
  // the window must never leave the app page (a dropped file or a stray link would replace the whole program)
  win.webContents.on('will-navigate', (e, url) => { if (url.split('#')[0] !== win.webContents.getURL().split('#')[0]) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'app', 'index.html'));
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
}

// Exercise the real differential downloader against a local range-enabled server.
async function smokeUpdater() {
  const http = require('http'), crypto = require('crypto');
  const installer = process.env.SMOKE_INSTALLER, changedInstaller = process.env.SMOKE_CHANGED_INSTALLER;
  if (!installer || !changedInstaller || !fs.existsSync(installer + '.blockmap') || !fs.existsSync(changedInstaller + '.blockmap')) throw new Error('updater test installers missing');
  const bytes = fs.readFileSync(changedInstaller), oldBlockmap = fs.readFileSync(installer + '.blockmap'), newBlockmap = fs.readFileSync(changedInstaller + '.blockmap');
  const hash = crypto.createHash('sha512').update(bytes).digest('base64');
  const arch = process.arch, oldLocal = process.env.LOCALAPPDATA;
  const [major, minor, patch] = app.getVersion().split('.').map(Number);
  const nextVersion = [major, minor, patch + 1].join('.');
  process.env.LOCALAPPDATA = app.getPath('userData');
  let server, servedBytes = 0; const sockets = new Set();
  try {
    server = http.createServer((req, res) => {
      const pathname = req.url.split('?')[0];
      if (pathname.startsWith('/latest-')) {
        const url = 'http://127.0.0.1:' + server.address().port + '/v' + nextVersion + '/BarPayaneh-Setup-' + nextVersion + '-' + arch + '.exe';
        const body = 'version: ' + nextVersion + '\nfiles:\n  - url: ' + url + '\n    sha512: ' + hash + '\n    size: ' + bytes.length + '\npath: ' + url + '\nsha512: ' + hash + '\n';
        res.writeHead(200, { 'Content-Type': 'text/yaml' }); res.end(body);
      } else if (pathname.endsWith('.blockmap')) {
        const map = pathname.includes('/v' + nextVersion + '/') ? newBlockmap : oldBlockmap;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': map.length }); res.end(map);
      } else if (pathname.endsWith('.exe')) {
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
        if (range) {
          const first=Number(range[1]), last=Math.min(Number(range[2]),bytes.length-1), part=bytes.subarray(first,last+1);
          servedBytes+=part.length; res.writeHead(206, { 'Content-Range': 'bytes '+first+'-'+last+'/'+bytes.length, 'Accept-Ranges':'bytes', 'Content-Length':part.length }); res.end(part);
        } else {
          servedBytes+=bytes.length; res.writeHead(200, { 'Content-Length':bytes.length }); res.end(bytes);
        }
      } else { res.writeHead(404); res.end(); }
    });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const { autoUpdater } = require('electron-updater');
    const { createUpdater } = require('./updater');
    const updates = createUpdater({ updater: autoUpdater, app, arch, backupBeforeInstall: async () => {}, notify: () => {}, setWindowEnabled: () => {} });
    autoUpdater.setFeedURL({ provider: 'generic', url: 'http://127.0.0.1:' + server.address().port + '/', channel: 'latest-' + arch, useMultipleRangeRequest: false });
    const cfg = await autoUpdater.configOnDisk.value;
    const cache = path.join(process.env.LOCALAPPDATA, cfg.updaterCacheDirName || app.getName());
    fs.mkdirSync(cache, { recursive: true });
    fs.copyFileSync(installer, path.join(cache, 'installer.exe'));
    const bounded = (p, label) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out')), 30000))]);
    const checked = await bounded(updates.check(), 'update check');
    if (checked.phase !== 'available') throw new Error('check: ' + checked.phase + ' ' + (checked.error || ''));
    const downloaded = await bounded(updates.download(), 'update download');
    if (downloaded.phase !== 'downloaded') throw new Error('download: ' + downloaded.phase + ' ' + (downloaded.error || ''));
    if (servedBytes <= 0 || servedBytes >= bytes.length) throw new Error('expected a partial differential download; received ' + servedBytes + ' bytes');
    return { checked: checked.phase, downloaded: downloaded.phase, installerBytes: bytes.length, transferredBytes: servedBytes };
  } finally {
    if (server) { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal;
  }
}

async function smoke() {
  __mark('smoke-begin');
  const out = { electron: process.versions.electron, node: process.versions.node, arch: process.arch };
  try { const d = pickBackupDrive(parseDrives('C:=3=5000000000\r\nD:=3=900000000000\r\nE:=5=0\r\nF:=2=8000000000\r\n'), 'C:\\'); out.drivePick = d.map(x => x.id).join(','); } catch (e) { out.drivePick = 'ERR ' + e; }
  __mark('drive-pick-done');
  if (process.platform === 'win32') { try { out.autoDir = await Promise.race([new Promise(r => require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', "Get-WmiObject Win32_LogicalDisk | ForEach-Object { $_.DeviceID + '=' + $_.DriveType + '=' + $_.FreeSpace }"], { timeout: 15000, windowsHide: true }, (e, o) => r(e ? 'ERR ' + e.message : JSON.stringify(parseDrives(o))))), new Promise(r => setTimeout(() => r('timeout'), 20000))]); } catch (e) { out.autoDir = 'ERR ' + e; } }
  __mark('powershell-done');
  try {
    const arr = []; for (let i = 1; i <= 2000; i++) arr.unshift({ id: String(i), status: 'صادرشده', n: 'گیرنده ' + i });
    __mark('store-open');
    store.set('k', 'v'); store.set('autobenz-preview-waybills-v2', JSON.stringify(arr));
    arr.unshift({ id: '2001', status: 'x' }); store.set('autobenz-preview-waybills-v2', JSON.stringify(arr));
    const all = store.getAll(); const w = JSON.parse(all['autobenz-preview-waybills-v2']);
    out.rows = w.length; out.firstId = w[0].id; out.kv = all.k;
    __mark('before-backup');
    const b = await runBackup('smoke'); out.backup = b;
    __mark('after-backup');
    const tmp = await backup.unpackForRestore(b.file, path.join(app.getPath('userData'), 'r.db'), Database);
    const s2 = new Store(tmp, Database); out.restoredRows = JSON.parse(s2.getAll()['autobenz-preview-waybills-v2']).length; s2.close();
    await protectUpgrade(true);
    const upgradeSnapshots = backup.list(upgradeDir());
    out.upgradeBackupCount = upgradeSnapshots.length;
    const upgradeCopy = await backup.unpackForRestore(upgradeSnapshots[0].file, path.join(app.getPath('userData'), 'upgrade-check.db'), Database);
    const s3 = new Store(upgradeCopy, Database);
    out.upgradeRestoredRows = JSON.parse(s3.getAll()['autobenz-preview-waybills-v2']).length;
    s3.close(); fs.unlinkSync(upgradeCopy);
    out.versionMarker = JSON.parse(fs.readFileSync(versionPath(), 'utf8')).version;
    out.ok = out.drivePick === 'D:' && out.rows === 2001 && out.firstId === '2001' && out.kv === 'v' && b.ok && out.restoredRows === 2001
      && out.upgradeBackupCount === 1 && out.upgradeRestoredRows === 2001 && out.versionMarker === app.getVersion();
    await backupBeforeUpdate();
    const preUpdate = backup.list(upgradeDir()).find(x => x.tag === 'pre-update');
    if (!preUpdate) throw new Error('pre-update backup missing');
    const testUpdate = await backup.unpackForRestore(preUpdate.file, path.join(app.getPath('userData'), 'pre-update-smoke.db'), Database);
    const s4 = new Store(testUpdate, Database);
    out.preUpdateRestoredRows = JSON.parse(s4.getAll()['autobenz-preview-waybills-v2']).length;
    s4.close(); fs.unlinkSync(testUpdate);
    out.ok = out.ok && out.preUpdateRestoredRows === 2001;
    out.updaterIntegration = await smokeUpdater();
    out.ok = out.ok && out.updaterIntegration.checked === 'available' && out.updaterIntegration.downloaded === 'downloaded';
  } catch (e) { out.ok = false; out.error = String(e && e.stack || e); }
  console.log('SMOKE_RESULT ' + JSON.stringify(out));
  if (process.env.SMOKE_OUT) { try { fs.writeFileSync(process.env.SMOKE_OUT, JSON.stringify(out)); } catch (_) {} }
  try { store.close(); } catch (_) {}
  app.exit(out.ok ? 0 : 1);
}

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async () => {
  const hadDatabase = fs.existsSync(dbPath());
  store = new Store(dbPath(), Database);
  if (SMOKE) return smoke();
  try { await protectUpgrade(hadDatabase); }
  catch (e) {
    dialog.showErrorBox('بارپایانه', 'پشتیبان ایمنی پیش از به‌روزرسانی ساخته یا بررسی نشد؛ برنامه برای محافظت از اطلاعات باز نمی‌شود. فضای دیسک و دسترسی پوشه اطلاعات را بررسی کنید.\n\n' + String(e && e.message || e));
    try { store.close(); } catch (_) {}
    app.exit(1); return;
  }
  applySeqGuard();
  cloudBackup = require('./cloud-backup').createCloudBackup({
    userData: app.getPath('userData'), safeStorage,
    makeSnapshot: async dir => {
      if (backupBusy || restoreBusy) throw new Error('پشتیبان‌گیری یا بازیابی دیگری در حال اجراست.');
      backupBusy = true;
      try { return await backup.makeBackup(store, dir, 'cloud'); }
      finally { backupBusy = false; }
    }
  });
  registerIpc(); createWindow(); autoBackupDir().catch(() => {}); schedule();
  setTimeout(() => cloudBackup.run().catch(console.error), 20000);
  setInterval(() => cloudBackup.run().catch(console.error), 5 * 60000);
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
});
app.on('window-all-closed', () => { try { store && store.close(); } catch (_) {} app.quit(); });
