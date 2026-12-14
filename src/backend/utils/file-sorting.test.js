const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compareFiles, modifiedTimestamp, normalizeSort, sortFiles } = require('./file-sorting');

test('normalizeSort accepts name/modified/size/type and defaults unknown values to name asc', () => {
    assert.deepEqual(normalizeSort('type', 'desc'), { sort: 'type', order: 'desc', directoriesFirst: false });
    assert.deepEqual(normalizeSort('bogus', 'desc'), { sort: 'name', order: 'desc', directoriesFirst: false });
    assert.deepEqual(normalizeSort('name', 'asc', 'true'), { sort: 'name', order: 'asc', directoriesFirst: true });
    assert.equal(normalizeSort(undefined, undefined).sort, 'name');
});

test('type sorting keeps directories first in both directions and groups files by extension', () => {
    const files = [
        { name: 'notes.txt', path: 'notes.txt', size: 10 },
        { name: 'docs', path: 'docs', isDirectory: true },
        { name: 'LICENSE', path: 'LICENSE', size: 20 },
        { name: 'photo.PNG', path: 'photo.PNG', size: 30 },
        { name: 'data.csv', path: 'data.csv', size: 40 }
    ];
    // Ascending: directory first, then csv < png < txt < extension-less.
    assert.deepEqual(sortFiles(files, 'type').map(file => file.name), ['docs', 'data.csv', 'photo.PNG', 'notes.txt', 'LICENSE']);
    // Descending: the directory still leads; file groups reverse (extension-less first).
    assert.deepEqual(sortFiles(files, 'type', 'desc').map(file => file.name), ['docs', 'LICENSE', 'notes.txt', 'photo.PNG', 'data.csv']);
});

test('type sorting breaks ties with natural name order and compares extensions case-insensitively', () => {
    const files = [
        { name: 'b.txt', path: 'b.txt' },
        { name: 'a.TXT', path: 'a.TXT' },
        { name: 'file10.log', path: 'file10.log' },
        { name: 'file2.log', path: 'file2.log' }
    ];
    assert.deepEqual(sortFiles(files, 'type').map(file => file.name), ['file2.log', 'file10.log', 'a.TXT', 'b.txt']);
});

test('modified sorting uses timestamps and size sorting uses byte counts with name tie-breaks', () => {
    const files = [
        { name: 'old.txt', path: 'old.txt', modified: '2020-01-01T00:00:00Z', size: 50 },
        { name: 'new.txt', path: 'new.txt', modified: 1767225600000, size: 50 },
        { name: 'big.zip', path: 'big.zip', modified: 1767225600000, size: 500 },
        { name: 'small.zip', path: 'small.zip', modified: 1767225600000, size: 5 }
    ];
    assert.deepEqual(sortFiles(files, 'modified').map(file => file.name), ['old.txt', 'big.zip', 'new.txt', 'small.zip']);
    assert.deepEqual(sortFiles(files, 'size').map(file => file.name), ['small.zip', 'new.txt', 'old.txt', 'big.zip']);
    assert.deepEqual(sortFiles(files, 'size', 'desc').map(file => file.name), ['big.zip', 'old.txt', 'new.txt', 'small.zip']);
});

test('modifiedTimestamp normalizes numbers, numeric strings, and ISO dates', () => {
    assert.equal(modifiedTimestamp(1767225600000), 1767225600000);
    assert.equal(modifiedTimestamp('1767225600000'), 1767225600000);
    assert.equal(modifiedTimestamp('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(modifiedTimestamp(''), 0);
    assert.equal(modifiedTimestamp(null), 0);
});

test('compareFiles keeps the directory-first flag independent from the type key', () => {
    const dir = { name: 'zdir', path: 'zdir', isDirectory: true };
    const file = { name: 'afile', path: 'afile' };
    assert.equal(compareFiles(dir, file, 'name', 'asc', true), -1);
    assert.equal(compareFiles(file, dir, 'name', 'asc', true), 1);
    // Without the flag, plain name order applies even for directory/file mixes.
    assert.equal(compareFiles(dir, file, 'name', 'asc'), 1);
});