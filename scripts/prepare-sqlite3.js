'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

// sqlite3 6.0.1 must finish extraction before it removes SQLite's VERSION
// file, which shadows the C++ <version> header on case-insensitive volumes.
const manifest = require.resolve('sqlite3/package.json');
const sqliteRequire = createRequire(manifest);
const tarVersion = sqliteRequire('tar/package.json').version;
if (require(manifest).version !== '6.0.1' || !tarVersion.startsWith('8.')) return;

const file = path.join(path.dirname(manifest), 'deps', 'extract.js');
const source = fs.readFileSync(file, 'utf8');
const original = 'tar.extract({\n    sync: true,\n    file: tarball,\n    cwd: dirname,\n});';
const updated = 'tar.extractSync({\n    file: tarball,\n    cwd: dirname,\n});';
if (source.includes(updated)) return;
if (!source.includes(original)) {
  throw new Error('Unexpected sqlite3 6.0.1 extraction script. Review its tar API before rebuilding.');
}
fs.writeFileSync(file, source.replace(original, updated));
console.log('Prepared sqlite3 6.0.1 for synchronous extraction with tar 8.');
