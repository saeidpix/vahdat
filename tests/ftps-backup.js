'use strict';
const assert=require('assert'), fs=require('fs'), os=require('os'), path=require('path'), crypto=require('crypto');
const {createFtpsTransport}=require('../remote-backup-ftps');
const remote=new Map(); let options;
class Client {
 async access(o){options=o} close(){}
 async list(){return [...remote].map(([name,b])=>({name,size:b.length,isFile:true,modifiedAt:new Date()}));}
 async uploadFrom(src,name){remote.set(name,fs.readFileSync(src));}
 async appendFrom(src,name){let chunks=[]; for await(const b of src)chunks.push(b);remote.set(name,Buffer.concat([remote.get(name),...chunks]));}
 async downloadTo(dst,name){if(!remote.has(name))throw Error('missing');fs.writeFileSync(dst,remote.get(name));}
 async rename(a,b){remote.set(b,remote.get(a));remote.delete(a);}
}
(async()=>{const c={companyId:'test',branchId:'b',deviceId:'d',ftpUser:'test@example.com',token:'test-only-password-123'};const t=createFtpsTransport({Client});const d=fs.mkdtempSync(path.join(os.tmpdir(),'ftps-test-'));const f=path.join(d,'source'); const data=crypto.randomBytes(2048);fs.writeFileSync(f,data);const id=crypto.randomBytes(16).toString('hex');remote.set(id+'.part',data.subarray(0,100));await t.uploadEncryptedBackup({...c,file:f,uploadId:id});assert(options.secure && options.secureOptions.rejectUnauthorized);assert(remote.get(id+'.brbk').equals(data));assert.equal((await t.listBackups(c)).length,1);const output=path.join(d,'output');await t.downloadBackup({...c,uploadId:id,destination:output});assert(fs.readFileSync(output).equals(data));const bad=crypto.randomBytes(16).toString('hex');remote.set(bad+'.part',Buffer.alloc(100));await assert.rejects(t.uploadEncryptedBackup({...c,file:f,uploadId:bad}),/integrity/);assert(!remote.has(bad+'.brbk'));assert(fs.existsSync(f));console.log('FTPS TLS enforcement, resume, integrity check, list and download passed.');})().catch(e=>{console.error(e);process.exitCode=1});
