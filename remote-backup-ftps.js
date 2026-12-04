'use strict';
// FTPS accounts must be restricted by the host to one device's private folder.
const fs = require('fs'), crypto = require('crypto'), path = require('path');
const ftp = require('basic-ftp');
const { sha256File } = (() => ({ sha256File: async file => { const h=crypto.createHash('sha256'); for await (const b of fs.createReadStream(file)) h.update(b); return h.digest('hex'); } }))();
function createFtpsTransport({ Client = ftp.Client } = {}) {
function valid(c) {
  if (!/^[A-Za-z0-9._@-]{1,128}$/.test(c.ftpUser || '') || typeof c.token !== 'string' || c.token.length < 16 || /[\r\n]/.test(c.token)) throw new Error('Invalid FTPS credentials.');
  if (![c.companyId,c.branchId,c.deviceId].every(v=>/^[A-Za-z0-9_-]{1,64}$/.test(v || ''))) throw new Error('Invalid device identity.');
}
async function connect(c) {
  valid(c); const client = new Client(60000);
  try { await client.access({host:'cpdl1.mihanbank.com',port:21,user:c.ftpUser,password:c.token,secure:true,secureOptions:{rejectUnauthorized:true}}); return client; }
  catch(e) { client.close(); throw e; }
}
function idOk(id) { if (!/^[a-f0-9]{32}$/.test(id || '')) throw new Error('Invalid backup ID.'); }
async function listBackups(c) {
  const client=await connect(c); try { const files=await client.list(); return files.filter(f=>f.isFile && /^[a-f0-9]{32}\.brbk$/.test(f.name) && Number.isSafeInteger(f.size) && f.size>0).map(f=>({id:f.name.slice(0,32),size:f.size,time:f.modifiedAt ? f.modifiedAt.getTime() : 0})); } finally { client.close(); }
}
async function uploadEncryptedBackup(c) {
  idOk(c.uploadId); const client=await connect(c); const final=c.uploadId+'.brbk', part=c.uploadId+'.part'; const temp=path.join(path.dirname(c.file),'.verify-'+crypto.randomBytes(12).toString('hex'));
  try {
    const size=(await fs.promises.stat(c.file)).size, hash=await sha256File(c.file); if (!size) throw new Error('Empty backup.');
    const files=await client.list(); const completed=files.find(f=>f.name===final && f.isFile);
    if (!completed) {
      const existing=files.find(f=>f.name===part && f.isFile); const offset=existing ? existing.size : 0;
      if (!Number.isSafeInteger(offset) || offset<0 || offset>size) throw new Error('Invalid partial upload size.');
      if (offset===0) await client.uploadFrom(c.file,part);
      else if(offset<size) await client.appendFrom(fs.createReadStream(c.file,{start:offset}),part);
    }
    // Verify actual remote bytes before marking a snapshot complete, including a resumed upload.
    await client.downloadTo(temp, completed ? final : part);
    if ((await fs.promises.stat(temp)).size!==size || await sha256File(temp)!==hash) throw new Error('Remote backup integrity verification failed; original local backup is retained.');
    if (!completed) await client.rename(part,final);
    return {size,sha256:hash};
  } finally {client.close();try{fs.unlinkSync(temp);}catch(_){}}
}
async function downloadBackup(c) {
  idOk(c.uploadId); const client=await connect(c), tmp=c.destination+'.partial-'+crypto.randomBytes(12).toString('hex');
  try { await client.downloadTo(tmp,c.uploadId+'.brbk'); await fs.promises.copyFile(tmp,c.destination,fs.constants.COPYFILE_EXCL); }
  finally {client.close();try{fs.unlinkSync(tmp);}catch(_){}}
}
return {uploadEncryptedBackup,listBackups,downloadBackup};
}
module.exports={...createFtpsTransport(), createFtpsTransport};
