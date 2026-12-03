'use strict';

// Versioned, authenticated encrypted backup envelope. Keys never leave the device.
const crypto = require('crypto');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const MAGIC = Buffer.from('BRBK01');
const SALT_BYTES = 16, IV_BYTES = 12, TAG_BYTES = 16;

function keyFromPassword(password, salt) {
  if (typeof password !== 'string' || password.length < 16) throw new Error('Recovery password must be at least 16 characters.');
  return crypto.scryptSync(password, salt, 32);
}

async function encryptBackup(source, destination, password) {
  const salt = crypto.randomBytes(SALT_BYTES), iv = crypto.randomBytes(IV_BYTES);
  const header = Buffer.concat([MAGIC, salt, iv]);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFromPassword(password, salt), iv);
  cipher.setAAD(header);
  const temp = destination + '.partial-' + crypto.randomBytes(12).toString('hex');
  const output = fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 });
  output.write(header);
  try {
    await pipeline(fs.createReadStream(source), cipher, output, { end: false });
    output.end(cipher.getAuthTag());
    await new Promise((resolve, reject) => { output.once('finish', resolve); output.once('error', reject); });
    await fs.promises.copyFile(temp, destination, fs.constants.COPYFILE_EXCL);
  } finally { output.destroy(); try { fs.unlinkSync(temp); } catch (_) {} }
}

async function decryptBackup(source, destination, password) {
  const handle = await fs.promises.open(source, 'r');
  let size, header, tag;
  try {
    size = (await handle.stat()).size;
    if (size < MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES) throw new Error('Invalid backup envelope.');
    header = Buffer.alloc(MAGIC.length + SALT_BYTES + IV_BYTES);
    tag = Buffer.alloc(TAG_BYTES);
    await handle.read(header, 0, header.length, 0);
    await handle.read(tag, 0, tag.length, size - TAG_BYTES);
  } finally { await handle.close(); }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid backup envelope.');
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
  const iv = header.subarray(MAGIC.length + SALT_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFromPassword(password, salt), iv);
  decipher.setAAD(header); decipher.setAuthTag(tag);
  const temp = destination + '.partial-' + crypto.randomBytes(12).toString('hex');
  try {
    await pipeline(fs.createReadStream(source, { start: header.length, end: size - TAG_BYTES - 1 }), decipher, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    await fs.promises.copyFile(temp, destination, fs.constants.COPYFILE_EXCL);
  } finally { try { fs.unlinkSync(temp); } catch (_) {} }
}

module.exports = { encryptBackup, decryptBackup };
