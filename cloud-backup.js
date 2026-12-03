'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { encryptBackup, decryptBackup } = require('./remote-backup-crypto');
const defaultTransport = require('./remote-backup-ftps');

function createCloudBackup({ userData, safeStorage, makeSnapshot, endpoint = 'https://dl.kharazino.ir/barresan-backup/backup.php', now = () => Date.now(), transport = defaultTransport }) {
  const { uploadEncryptedBackup, listBackups, downloadBackup } = transport;
  const dir = path.join(userData, 'cloud-backup'), settingsFile = path.join(dir, 'settings.json'), secretsFile = path.join(dir, 'secrets.bin'), queueFile = path.join(dir, 'pending.json');
  let busy = false;
  const read = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; } };
  function atomic(file, content) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = file + '.tmp-' + crypto.randomBytes(8).toString('hex');
    try { fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file); }
    finally { try { fs.unlinkSync(tmp); } catch (_) {} }
  }
  const settings = () => read(settingsFile, { enabled: false, intervalDays: 1 });
  const publicState = () => { const s = settings(); return { ...s, configured: fs.existsSync(secretsFile), pending: fs.existsSync(queueFile), busy }; };
  async function configure(input, { allowTestHttp = false } = {}) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows secure credential storage is unavailable.');
    if (fs.existsSync(secretsFile)) throw new Error('Cloud backup is already configured; changing recovery keys is not supported.');
    for (const k of ['companyId', 'branchId', 'deviceId']) if (!/^[A-Za-z0-9_-]{1,64}$/.test(input[k] || '')) throw new Error('Invalid company, branch or device code.');
    if (!/^[A-Za-z0-9._@-]{1,128}$/.test(input.ftpUser || '') || typeof input.token !== 'string' || input.token.length < 16 || /[\r\n]/.test(input.token)) throw new Error('Invalid FTPS credentials.');
    if (typeof input.recoveryPassword !== 'string' || input.recoveryPassword.length < 16) throw new Error('Recovery password must be at least 16 characters.');
    await listBackups({ endpoint, companyId:input.companyId, branchId:input.branchId, deviceId:input.deviceId, ftpUser:input.ftpUser, token:input.token, allowTestHttp });
    const secret = safeStorage.encryptString(JSON.stringify({ token: input.token, ftpUser: input.ftpUser, recoveryPassword: input.recoveryPassword }));
    atomic(secretsFile, secret);
    try { atomic(settingsFile, JSON.stringify({ enabled: true, intervalDays: input.intervalDays === 7 ? 7 : 1, companyId: input.companyId, branchId: input.branchId, deviceId: input.deviceId, lastOk: null, lastError: null, lastAttempt: null })); }
    catch (e) { try { fs.unlinkSync(secretsFile); } catch (_) {} throw e; }
    return publicState();
  }
  function setSchedule(patch) {
    const s = settings(); if (!fs.existsSync(secretsFile)) throw new Error('Cloud backup is not configured.');
    if (typeof patch.enabled === 'boolean') s.enabled = patch.enabled;
    if ([1, 7].includes(Number(patch.intervalDays))) s.intervalDays = Number(patch.intervalDays);
    atomic(settingsFile, JSON.stringify(s)); return publicState();
  }
  async function run({ force = false, allowTestHttp = false } = {}) {
    if (busy) return publicState();
    let s = settings(); if (!s.enabled || !fs.existsSync(secretsFile)) return publicState();
    if (!force && now() - (s.lastAttempt || 0) < 15 * 60000) return publicState();
    if (!force && !fs.existsSync(queueFile) && now() - (s.lastOk || 0) < s.intervalDays * 86400000) return publicState();
    busy = true;
    try {
      s.lastAttempt = now(); atomic(settingsFile, JSON.stringify(s));
      const secret = JSON.parse(safeStorage.decryptString(fs.readFileSync(secretsFile)));
      let pending = read(queueFile, null);
      if (!pending) {
        const snapshot = await makeSnapshot(dir);
        const id = crypto.randomBytes(16).toString('hex'), file = path.join(dir, id + '.brbk');
        try { await encryptBackup(snapshot.file, file, secret.recoveryPassword); }
        finally { try { fs.unlinkSync(snapshot.file); } catch (_) {} }
        pending = { id, file }; atomic(queueFile, JSON.stringify(pending));
      }
      if (!/^[a-f0-9]{32}$/.test(pending.id) || path.resolve(pending.file) !== path.resolve(dir, pending.id + '.brbk')) throw new Error('Invalid pending backup.');
      const result = await uploadEncryptedBackup({ endpoint, companyId: s.companyId, branchId: s.branchId, deviceId: s.deviceId, ftpUser: secret.ftpUser, token: secret.token, file: pending.file, uploadId: pending.id, allowTestHttp });
      // Persist confirmation before removing the queue; a repeated commit is safe if interrupted.
      s = settings(); s.lastOk = now(); s.lastSize = result.size; s.lastError = null; atomic(settingsFile, JSON.stringify(s));
      fs.unlinkSync(queueFile); fs.unlinkSync(pending.file);
    } catch (e) { s = settings(); s.lastError = String(e && e.message || e); try { atomic(settingsFile, JSON.stringify(s)); } catch (_) {} }
    finally { busy = false; }
    return publicState();
  }
  function connection() {
    const s = settings();
    if (!fs.existsSync(secretsFile)) throw new Error('Cloud backup is not configured.');
    const secret = JSON.parse(safeStorage.decryptString(fs.readFileSync(secretsFile)));
    return { endpoint, companyId:s.companyId, branchId:s.branchId, deviceId:s.deviceId, ftpUser:secret.ftpUser, token:secret.token, recoveryPassword:secret.recoveryPassword };
  }
  async function list({ allowTestHttp = false } = {}) {
    const c=connection(); return listBackups({ ...c, allowTestHttp });
  }
  async function prepareRestore(id, { allowTestHttp = false } = {}) {
    if (busy) throw new Error('A backup operation is already running.');
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid backup ID.');
    busy=true;
    const nonce=crypto.randomBytes(12).toString('hex');
    const encrypted=path.join(dir,'restore-'+nonce+'.brbk'), plaintext=path.join(dir,'restore-'+nonce+'.db.gz');
    try {
      const c=connection();
      const files=await listBackups({ ...c, allowTestHttp });
      if (!files.some(x=>x.id===id)) throw new Error('Backup is not available for this device.');
      await downloadBackup({ ...c, uploadId:id, destination:encrypted, allowTestHttp });
      await decryptBackup(encrypted,plaintext,c.recoveryPassword);
      return plaintext;
    } catch (e) { try { fs.unlinkSync(plaintext); } catch (_) {} throw e; }
    finally { try { fs.unlinkSync(encrypted); } catch (_) {} busy=false; }
  }
  return { configure, setSchedule, run, list, prepareRestore, state: publicState };
}
module.exports = { createCloudBackup };
