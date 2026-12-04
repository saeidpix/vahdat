'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), http = require('http'), net = require('net'), cp = require('child_process');
const { encryptBackup, decryptBackup } = require('../remote-backup-crypto');
const { uploadEncryptedBackup, listBackups, downloadBackup } = require('../remote-backup-upload');
const { createCloudBackup } = require('../cloud-backup');

function call(url, options, body) { return new Promise((resolve, reject) => { const req = http.request(url, options, res => { const chunks=[]; res.on('data', x=>chunks.push(x)); res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())})); }); req.on('error',reject); req.end(body); }); }
async function waitForServer(port) { for(let i=0;i<100;i++){ try { await call(`http://127.0.0.1:${port}/backup.php`,{},null); return; } catch (_) { await new Promise(r=>setTimeout(r,100)); } } throw new Error('PHP server did not start.'); }
async function run() {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'barresan-test-')), root=path.join(dir,'private'), cfg=path.join(dir,'config.json'); fs.mkdirSync(root);
  const token=crypto.randomBytes(32).toString('base64url'), token2=crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(cfg,JSON.stringify({root,devices:{device1:{company:'company1',branch:'branch1',token_sha256:crypto.createHash('sha256').update(token).digest('hex')},device2:{company:'company2',branch:'branch2',token_sha256:crypto.createHash('sha256').update(token2).digest('hex')}}}));
  const probe=net.createServer(); await new Promise(r=>probe.listen(0,'127.0.0.1',r)); const port=probe.address().port; await new Promise(r=>probe.close(r));
  const server=cp.spawn('php',['-S',`127.0.0.1:${port}`,'-t',path.resolve(__dirname,'../server')],{windowsHide:true,env:{...process.env,BARRESAN_BACKUP_TEST:'1',BARRESAN_BACKUP_CONFIG:cfg},stdio:'ignore'});
  try {
    await waitForServer(port); const endpoint=`http://127.0.0.1:${port}/backup.php`, id=crypto.randomBytes(16).toString('hex');
    const source=path.join(dir,'source'), encrypted=path.join(dir,'encrypted'), restored=path.join(dir,'restored'); fs.writeFileSync(source,crypto.randomBytes(5*1024*1024+257));
    await encryptBackup(source,encrypted,'strong recovery password');
    const common={'X-Device-Token':token,'X-Device-ID':'device1','X-Upload-ID':id};
    let r=await call(endpoint+'?action=status',{headers:{...common,'X-Device-Token':token2}},null); assert.equal(r.status,401);
    const first=fs.readFileSync(encrypted).subarray(0,1024);
    r=await call(endpoint+'?action=chunk',{method:'POST',headers:{...common,'X-Offset':'0','X-Chunk-SHA256':crypto.createHash('sha256').update(first).digest('hex'),'Content-Length':String(first.length)}},first); assert.equal(r.status,200);
    const result=await uploadEncryptedBackup({endpoint,companyId:'company1',branchId:'branch1',deviceId:'device1',ftpUser:'test@example.com',token,file:encrypted,uploadId:id,allowTestHttp:true}); assert.equal(result.size,fs.statSync(encrypted).size);
    const saved=path.join(root,'company1','branch1','device1',id+'.brbk'); assert(fs.existsSync(saved));
    const listing=await listBackups({endpoint,companyId:'company1',branchId:'branch1',deviceId:'device1',ftpUser:'test@example.com',token,allowTestHttp:true});assert(listing.some(x=>x.id===id));
    await assert.rejects(listBackups({endpoint,companyId:'company2',branchId:'branch1',deviceId:'device1',ftpUser:'test@example.com',token,allowTestHttp:true}));
    const downloaded=path.join(dir,'downloaded');await downloadBackup({endpoint,deviceId:'device1',ftpUser:'test@example.com',token,uploadId:id,destination:downloaded,allowTestHttp:true});
    await decryptBackup(downloaded,restored,'strong recovery password'); assert(fs.readFileSync(source).equals(fs.readFileSync(restored)));
    await uploadEncryptedBackup({endpoint,companyId:'company1',branchId:'branch1',deviceId:'device1',ftpUser:'test@example.com',token,file:encrypted,uploadId:id,allowTestHttp:true});
    r=await call(endpoint+'?action=status',{headers:{'X-Device-Token':token2,'X-Device-ID':'device2','X-Upload-ID':id}},null); assert.equal(r.body.offset,0); assert.equal(r.body.complete,false);
    let timestamp=Date.now(), snapshots=0;
    const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
    const client=createCloudBackup({userData:path.join(dir,'user'),safeStorage,endpoint,transport:require('../remote-backup-upload'),now:()=>timestamp,makeSnapshot:async out=>{snapshots++;fs.mkdirSync(out,{recursive:true});const file=path.join(out,'snapshot-'+snapshots+'.gz');fs.writeFileSync(file,'sample backup '+snapshots);return {file}}});
    await client.configure({companyId:'company1',branchId:'branch1',deviceId:'device1',ftpUser:'test@example.com',token,recoveryPassword:'strong recovery password',intervalDays:1},{allowTestHttp:true});
    let state=await client.run({force:true,allowTestHttp:true}); assert(state.lastOk); assert.equal(state.pending,false); assert.equal(snapshots,1);
    const config=JSON.parse(fs.readFileSync(cfg,'utf8')); config.devices.device1.token_sha256='0'.repeat(64);fs.writeFileSync(cfg,JSON.stringify(config));
    timestamp+=86400000; state=await client.run({force:true,allowTestHttp:true}); assert.equal(state.pending,true);assert(state.lastError);assert.equal(snapshots,2);
    config.devices.device1.token_sha256=crypto.createHash('sha256').update(token).digest('hex');fs.writeFileSync(cfg,JSON.stringify(config));
    state=await client.run({force:true,allowTestHttp:true}); assert.equal(state.pending,false);assert.equal(state.lastError,null);assert.equal(snapshots,2);
    assert(!fs.readFileSync(path.join(dir,'user','cloud-backup','settings.json'),'utf8').includes(token));
    const online=await client.list({allowTestHttp:true});assert(online.length>=2);
    const cloudEntry=online.find(x=>x.id!==id);assert(cloudEntry);
    const recovered=await client.prepareRestore(cloudEntry.id,{allowTestHttp:true});assert(fs.readFileSync(recovered,'utf8').startsWith('sample backup '));
    console.log('Encrypted backup, authentication, interrupted upload resume, tenant isolation and recovery passed.');
  } finally { server.kill(); }
}
run().catch(e=>{console.error(e);process.exitCode=1});
