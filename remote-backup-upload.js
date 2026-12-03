'use strict';
const fs = require('fs'), crypto = require('crypto'), https = require('https'), http = require('http');
const CHUNK = 4 * 1024 * 1024;
const { pipeline } = require('stream/promises');

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const data of fs.createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}

function request(endpoint, action, method, headers, body, allowTestHttp) {
  const url = new URL(endpoint);
  if (url.username || url.password || (url.protocol !== 'https:' && !(allowTestHttp && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) throw new Error('A secure HTTPS endpoint is required.');
  url.search = ''; url.hash = ''; url.searchParams.set('action', action);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { method, headers }, res => {
      let bytes = 0; const chunks = [];
      res.on('data', chunk => { bytes += chunk.length; if (bytes > 65536) { req.destroy(new Error('Server response too large.')); return; } chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch (_) { reject(new Error('Invalid server response.')); }
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error('Upload timed out.')));
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });
}

async function uploadEncryptedBackup({ endpoint, companyId, branchId, deviceId, token, file, uploadId, onProgress = () => {}, allowTestHttp = false }) {
  if (![companyId, branchId, deviceId].every(id => /^[A-Za-z0-9_-]{1,64}$/.test(id || '')) || !/^[A-Za-z0-9_-]{32,128}$/.test(token) || !/^[a-f0-9]{32}$/.test(uploadId)) throw new Error('Invalid upload credentials or ID.');
  const size = (await fs.promises.stat(file)).size;
  if (!size) throw new Error('Backup is empty.');
  const hash = await sha256File(file);
  const headers = { 'X-Device-Token': token, 'X-Device-ID': deviceId, 'X-Upload-ID': uploadId };
  let result = await request(endpoint, 'status', 'GET', headers, null, allowTestHttp);
  if (result.status !== 200 || !result.json.ok) throw new Error('Cannot read upload status.');
  if (result.json.company !== companyId || result.json.branch !== branchId || result.json.device !== deviceId) throw new Error('The device is registered to a different company or branch.');
  if (result.json.complete) {
    result = await request(endpoint, 'commit', 'POST', { ...headers, 'X-File-SHA256': hash, 'X-File-Size': String(size), 'Content-Length': '0' }, null, allowTestHttp);
    if (result.status !== 200 || !result.json.complete) throw new Error('Existing upload does not match this backup.');
    return { size, sha256: hash };
  }
  let offset = result.json.offset;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw new Error('Invalid upload offset.');
  const fd = await fs.promises.open(file, 'r');
  try {
    while (offset < size) {
      const buffer = Buffer.alloc(Math.min(CHUNK, size - offset));
      const read = await fd.read(buffer, 0, buffer.length, offset);
      if (read.bytesRead !== buffer.length) throw new Error('Backup changed while uploading.');
      result = await request(endpoint, 'chunk', 'POST', { ...headers, 'X-Offset': String(offset), 'X-Chunk-SHA256': crypto.createHash('sha256').update(buffer).digest('hex'), 'Content-Type': 'application/octet-stream', 'Content-Length': String(buffer.length) }, buffer, allowTestHttp);
      if (result.status !== 200 || !result.json.ok || result.json.offset !== offset + buffer.length) throw new Error('Chunk upload failed.');
      offset = result.json.offset; onProgress({ sent: offset, size });
    }
  } finally { await fd.close(); }
  result = await request(endpoint, 'commit', 'POST', { ...headers, 'X-File-SHA256': hash, 'X-File-Size': String(size), 'Content-Length': '0' }, null, allowTestHttp);
  if (result.status !== 200 || !result.json.complete) throw new Error('Backup was not confirmed by the server.');
  return { size, sha256: hash };
}
async function listBackups({ endpoint, companyId, branchId, deviceId, token, allowTestHttp = false }) {
  const headers = { 'X-Device-Token': token, 'X-Device-ID': deviceId, 'X-Upload-ID': '0'.repeat(32) };
  const result = await request(endpoint, 'list', 'GET', headers, null, allowTestHttp);
  if (result.status !== 200 || !result.json.ok || result.json.company !== companyId || result.json.branch !== branchId || result.json.device !== deviceId || !Array.isArray(result.json.files)) throw new Error('Cannot list backups for this device.');
  return result.json.files.filter(x => /^[a-f0-9]{32}$/.test(x.id) && Number.isSafeInteger(x.size) && x.size > 0 && Number.isFinite(x.time));
}

async function downloadBackup({ endpoint, deviceId, token, uploadId, destination, allowTestHttp = false }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId) || !/^[A-Za-z0-9_-]{32,128}$/.test(token) || !/^[a-f0-9]{32}$/.test(uploadId)) throw new Error('Invalid download credentials or ID.');
  const url = new URL(endpoint);
  if (url.username || url.password || (url.protocol !== 'https:' && !(allowTestHttp && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) throw new Error('A secure HTTPS endpoint is required.');
  url.search = ''; url.hash = ''; url.searchParams.set('action', 'download');
  const transport = url.protocol === 'https:' ? https : http;
  const temp = destination + '.partial-' + crypto.randomBytes(12).toString('hex');
  try {
    await new Promise((resolve, reject) => {
      const req = transport.request(url, { method: 'GET', headers: { 'X-Device-Token': token, 'X-Device-ID': deviceId, 'X-Upload-ID': uploadId } }, async res => {
        if (res.statusCode !== 200 || !/^application\/octet-stream/i.test(res.headers['content-type'] || '')) { res.resume(); reject(new Error('Backup download failed.')); return; }
        try { await pipeline(res, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 })); resolve(); } catch (e) { reject(e); }
      });
      req.setTimeout(30000, () => req.destroy(new Error('Download timed out.'))); req.on('error', reject); req.end();
    });
    await fs.promises.copyFile(temp, destination, fs.constants.COPYFILE_EXCL);
  } finally { try { fs.unlinkSync(temp); } catch (_) {} }
}
module.exports = { uploadEncryptedBackup, listBackups, downloadBackup };
