'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync('app/index.html', 'utf8');
function extract(start, end) {
  const first = html.indexOf(start), last = html.indexOf(end, first);
  assert(first >= 0 && last > first);
  return html.slice(first, last);
}

const local = { id:'7', createdAt:'2026-11-01T09:00:00Z', origin:'تهران', destination:'آمل', status:'در مسیر' };
const recKey = 'waybills', auditKey = 'autobenz-audit-v25';
const data = new Map([[recKey, JSON.stringify([local])]]);
const elements = new Map();
const get = id => {
  if (!elements.has(id)) elements.set(id, { value:'', hidden:true, focus() {},
    addEventListener(type, handler) { this[type] = handler; },
    classList:{toggle() {}, add() {}, remove() {}, contains:()=>false} });
  return elements.get(id);
};
const events = [];
let failSave = false;
const read = (key, fallback) => data.has(key) ? JSON.parse(data.get(key)) : fallback;
const window = {
  scrollTo() {},
  v23Can: () => true, v23Alert: (...args) => events.push(args),
  v23UserLogin: () => 'operator', v23UserName: () => 'کاربر شعبه',
  abvIsQr: s => s.startsWith('ABV16.'),
  autobenzDesktop: { saveEntries(entries) {
    if (failSave) throw Error('injected storage error');
    for (const [key, value] of entries) data.set(key, value);
  } }
};
const context = vm.createContext({
  window, document:{getElementById:get, addEventListener() {}, querySelectorAll:()=>[], body:{classList:get('body').classList}},
  localStorage:{getItem:key=>data.get(key)??null},
  normalizeWaybillRecords:r=>r, safeRead:read, safeWrite(){throw Error('use transactional save');},
  v24Origin:()=> 'تهران', renderDashboard(){}, navigate(){}, scrollTo(){}, shamsi:()=> '',
  digits:String, fmtNum:String, esc:s=>String(s).replace(/"/g,'&quot;'), latin:String, numeric:s=>s,
  maxMoney:999999999999, recKey, records:[local], prefs:{ companyPercent:50, keeperStoragePercent:20 },
  v16QrRecord:r=>({id:r.id,ts:r.createdAt,o:r.origin,d:r.destination}),
  TextDecoder, atob, console:{error(){}, warn(){}}
});
vm.runInContext(extract('<script id="v16-destination-handler">', '</script>').split('\n').slice(1).join('\n'), context);
vm.runInContext(extract('<script id="v22-release-script">', '</script>').split('\n').slice(1).join('\n'), context);
vm.runInContext(`const AUDK=${JSON.stringify(auditKey)},userName=window.v23UserName;\n`+
  extract(' function saveWithAudit(updates,events)', ' function auditAdd(event)'), context);

const qr = ({ o, d='تهران' }) => 'ABV16.B.' + Buffer.from(JSON.stringify({
  v:16,id:'7',ts:'2026-11-01T09:00:00Z',o,d,sn:'فرستنده',rn:'گیرنده',rm:'09120000000',
  pk:[['کارتن','',1,'']],pf:100,zf:250,sf:20,cf:30,of:0,tt:400,no:''
})).toString('base64url');
async function receive(text) {
  get('v16ScanInput').value = text;
  await get('v16Decode').onclick();
  return get('v16ReceiveResult').textContent;
}

(async () => {
  for (const origin of ['آمل','بابل','قائمشهر','ساری']) {
    assert.match(await receive(qr({o:origin})), /منتظر ترخیص/);
  }
  assert.match(await receive(qr({o:'آمل'})), /قبلاً/);
  assert.match(await receive(qr({o:'تهران',d:'بابل'})), /شعبه مبدأ/);
  assert.match(await receive(qr({o:'آمل',d:'بابل'})), /شعبهٔ مقصد/);
  assert.deepEqual(read(recKey), [local]);
  assert.equal(read(auditKey).length, 4);

  vm.runInContext("navigate('ترخیص بار')", context);
  assert.match(get('v22WaitCount').textContent, /^4 /);
  const barcode = qr({o:'بابل'});
  get('v22QrScan').value = barcode;
  await get('v22QrRead').click();
  assert.match(get('v22QrStatus').textContent, /مطابقت دارد/);
  get('v22Paid').checked = false;
  get('v22Confirm').onclick();
  assert.match(get('v22Msg').textContent, /ابتدا دریافت مبلغ/);
  get('v22Paid').checked = true;
  failSave = true;
  get('v22Confirm').onclick();
  assert.match(get('v22Msg').textContent, /ذخیره اطلاعات ممکن نبود/);
  assert.equal(read(auditKey).length, 4);
  assert.equal(window.v16IncomingWaybills().filter(r=>r.status==='ترخیص‌شده').length, 0);
  failSave = false;
  get('v22Confirm').onclick();
  assert.match(get('v22Msg').textContent, /ترخیص شد/);
  const incoming = window.v16IncomingWaybills();
  assert.equal(incoming.find(r=>r.origin==='بابل').status, 'ترخیص‌شده');
  assert.equal(incoming.filter(r=>r.status==='منتظر ترخیص').length, 3);
  assert.equal(read(auditKey).at(-1).amount, 300);
  assert.deepEqual(read(recKey), [local]);
  assert.match(await receive(barcode), /قبلاً/);
  console.log('Cross-branch receipt, duplicate numbers, blocked routes, failed save, and release passed.');
})().catch(error=>{console.error(error);process.exitCode=1});
