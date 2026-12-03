'use strict';
const fs = require('fs'), path = require('path');
const oldFile = path.resolve(process.argv[2]), newFile = path.resolve(process.argv[3]);
fs.copyFileSync(oldFile, newFile);
fs.appendFileSync(newFile, Buffer.alloc(1024, 0x5a));
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockMap');
buildBlockMap(newFile, 'gzip', newFile + '.blockmap').catch(error => {
  console.error(error);
  process.exitCode = 1;
});
