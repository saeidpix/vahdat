'use strict';
// Operator-side provisioning. Never commit the generated private files.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const [configFile, serverRoot, companyId, branchId, credentialFile] = process.argv.slice(2);
if (!configFile || !serverRoot || !credentialFile || ![companyId, branchId].every(v => /^[A-Za-z0-9_-]{1,64}$/.test(v || '')) || !serverRoot.startsWith('/') || serverRoot.split('/').includes('..') || serverRoot.split('/').includes('public_html')) {
  console.error('Usage: node scripts/provision-cloud-device.js <private-config.json> </absolute/private/server/path> <company-code> <branch-code> <new-credential-file.json>'); process.exit(1);
}
if (path.resolve(configFile) === path.resolve(credentialFile) || fs.existsSync(credentialFile)) throw new Error('Credential output must be a new file.');
const existing = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : { root: serverRoot, devices: {} };
if (existing.root !== serverRoot || !existing.devices || typeof existing.devices !== 'object') throw new Error('Existing server config does not match.');
const deviceId = crypto.randomBytes(16).toString('hex'), token = crypto.randomBytes(32).toString('base64url');
existing.devices[deviceId] = { company: companyId, branch: branchId, token_sha256: crypto.createHash('sha256').update(token).digest('hex') };
const temp = configFile + '.tmp-' + crypto.randomBytes(8).toString('hex');
let createdCredential = false;
try {
  fs.writeFileSync(credentialFile, JSON.stringify({ companyId, branchId, deviceId, token }, null, 2), { mode: 0o600, flag: 'wx' });
  createdCredential = true;
  fs.writeFileSync(temp, JSON.stringify(existing, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, configFile);
} catch (e) { if (createdCredential) { try { fs.unlinkSync(credentialFile); } catch (_) {} } throw e; }
finally { try { fs.unlinkSync(temp); } catch (_) {} }
console.log('Device credential file and server configuration created. Keep both private; deliver the credential through a secure channel.');
