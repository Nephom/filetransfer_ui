const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const esbuild = require('esbuild');
const { publicDirectory, checkBrowserBuild, buildBrowser } = require('../../../scripts/build-browser');

function loadSource(relative) {
    const filename = path.resolve(__dirname, relative);
    const result = esbuild.buildSync({ entryPoints: [filename], bundle: true, platform: 'node', format: 'cjs', loader: { '.js': 'jsx' }, write: false });
    const module = new Module(filename);
    module.paths = Module._nodeModulePaths(path.dirname(filename));
    module._compile(result.outputFiles[0].text, filename);
    return module.exports;
}
const { classifyTransferError, deleteGroups, sortFiles, createRequestGate } = loadSource('../public/components/FileBrowser.js');
const { virtualRange } = loadSource('../public/components/VirtualFileList.js');
const { buildBrowserUploadManifest, buildBrowserManifestPages, planBrowserUploadChildren, rebindBrowserUploadManifest, sha256FallbackHex } = loadSource('../public/upload-batching.js');

test('HTTP 400 upload validation errors are classified for retry/discard actions', () => {
    assert.equal(classifyTransferError(Object.assign(new Error('Invalid upload manifest chunk count'), { status: 400 })), 'validation');
});

test('browser upload manifest hashes chunks, sorts UTF-8 paths, and preserves empty directories', async () => {
    const a = Object.assign(new Blob(['abc']), { name: 'a.txt', lastModified: 1 });
    const z = Object.assign(new Blob(['']), { name: 'z.txt', lastModified: 2 });
    const manifest = await buildBrowserUploadManifest([
        { file: z, relativePath: 'folder/z.txt' }, { file: a, relativePath: 'folder/a.txt' }
    ], ['folder/empty', 'folder'], 1024 * 1024);
    assert.deepEqual(manifest.files.map(file => file.path), ['folder/a.txt', 'folder/z.txt']);
    assert.equal(manifest.totalSize, 3);
    assert.equal(manifest.files[0].chunkHashes[0], 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(manifest.files[0].manifestHash, '7776d946f7888be8d8ab2ef503e8be0423c27b8d790d7ff1f1e94b7a3989d699');
    assert.deepEqual(manifest.files[1].chunkHashes, []);
    assert.deepEqual(manifest.directories, ['folder', 'folder/empty']);
    assert.equal(sha256FallbackHex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('browser manifest hashing honors cancellation before reserving a server session', async () => {
    const controller = new AbortController();
    controller.abort();
    const file = Object.assign(new Blob(['data']), { name: 'cancel.txt', lastModified: 1 });
    await assert.rejects(
        buildBrowserUploadManifest([{ file, relativePath: 'cancel.txt' }], [], 1024 * 1024, controller.signal),
        error => error.name === 'AbortError'
    );
});

test('browser child planning caps count and keeps exact destination collisions together', () => {
    const files = Array.from({ length: 1001 }, (_, index) => ({ fileId: String(index), path: `file-${String(index).padStart(4, '0')}` }));
    const children = planBrowserUploadChildren(files, 500);
    assert.deepEqual(children.map(child => child.length), [500, 500, 1]);
    const collision = planBrowserUploadChildren([
        { fileId: 'z', path: 'z.txt' }, { fileId: 'same-1', path: 'a.txt' }, { fileId: 'same-2', path: 'a.txt' }
    ], 2);
    assert.deepEqual(collision.map(child => child.map(file => file.fileId)), [['same-1', 'same-2'], ['z']]);
    assert.throws(() => planBrowserUploadChildren(Array.from({ length: 501 }, (_, index) => ({ fileId: String(index), path: 'same.txt' })), 500), /same.txt/);
});

test('browser manifest pages rebind unfinished source files to persisted server IDs', async () => {
    const file = Object.assign(new Blob(['abc']), { name: 'a.txt', lastModified: 10 });
    const manifest = await buildBrowserUploadManifest([{ file, relativePath: 'a.txt' }], [], 1024 * 1024);
    const pages = buildBrowserManifestPages(manifest.files, ['d1', 'd2'], 1);
    assert.deepEqual(pages.map(page => [page.fileOffset, page.directoryOffset]), [[0, 0], [1, 1]]);
    assert.deepEqual(Object.keys(pages[0].files[0]).sort(), ['chunkHashes', 'fileId', 'name', 'path', 'size']);
    const rebound = rebindBrowserUploadManifest(manifest.files, [{ ...manifest.files[0], fileId: 'server-file', index: 0, chunkSize: 1024 * 1024, uploadedOffset: 2, status: 'uploading' }]);
    assert.equal(rebound[0].fileId, 'server-file');
    assert.throws(() => rebindBrowserUploadManifest([{ ...manifest.files[0], chunkHashes: ['f'.repeat(64)] }], []), /source does not match/);
});

test('delete identities retain full paths and group legacy payloads by actual parent', () => {
    assert.deepEqual(deleteGroups([
        { name: 'same.txt', path: 'a/same.txt', isDirectory: false },
        { name: 'same.txt', path: 'b/same.txt', isDirectory: false },
        { name: 'other.txt', path: 'a/other.txt', isDirectory: false }
    ], 'unrelated'), [
        { currentPath: 'a', items: [{ name: 'same.txt', path: 'a/same.txt', isDirectory: false }, { name: 'other.txt', path: 'a/other.txt', isDirectory: false }] },
        { currentPath: 'b', items: [{ name: 'same.txt', path: 'b/same.txt', isDirectory: false }] }
    ]);
    assert.equal(deleteGroups([{ name: 'legacy' }], 'parent')[0].items[0].path, 'parent/legacy');
});

test('stable numeric sorting preserves source records and distinguishes duplicate basenames', () => {
    const records = [{ name: 'file10', path: 'z/file10' }, { name: 'file2', path: 'b/file2' }, { name: 'file2', path: 'a/file2' }];
    assert.deepEqual(sortFiles(records).map(file => file.path), ['a/file2', 'b/file2', 'z/file10']);
    assert.equal(records[0].name, 'file10');
    assert.equal(sortFiles([{ name: 'z', isDirectory: true }, { name: 'a' }], 'directory', 'desc')[0].name, 'z');
});

test('shared sort utility orders name/modified/type/size identically for both browser styles', () => {
    const { sortFiles: sharedSort } = loadSource('../public/components/file-sort-utils.js');
    const files = [
        { name: 'notes.txt', path: 'notes.txt', modified: 3000, size: 10 },
        { name: 'docs', path: 'docs', isDirectory: true, modified: 1000, size: 0 },
        { name: 'LICENSE', path: 'LICENSE', modified: 2000, size: 99 },
        { name: 'photo.PNG', path: 'photo.PNG', modified: 4000, size: 30 },
        { name: 'data.csv', path: 'data.csv', modified: 500, size: 40 }
    ];
    // The browser component re-exports the shared utility; each bundle loads its
    // own module instance, so verify behavioral equivalence instead of identity.
    assert.deepEqual(sharedSort(files, 'name'), sortFiles(files, 'name'));
    assert.deepEqual(sharedSort(files, 'name').map(file => file.name), ['data.csv', 'docs', 'LICENSE', 'notes.txt', 'photo.PNG']);
    assert.deepEqual(sharedSort(files, 'modified').map(file => file.name), ['data.csv', 'docs', 'LICENSE', 'notes.txt', 'photo.PNG']);
    assert.deepEqual(sharedSort(files, 'size').map(file => file.name), ['docs', 'notes.txt', 'photo.PNG', 'data.csv', 'LICENSE']);
    // Type: directory leads in both directions; extensions group case-insensitively; extension-less last (asc).
    assert.deepEqual(sharedSort(files, 'type').map(file => file.name), ['docs', 'data.csv', 'photo.PNG', 'notes.txt', 'LICENSE']);
    assert.deepEqual(sharedSort(files, 'type', 'desc').map(file => file.name), ['docs', 'LICENSE', 'notes.txt', 'photo.PNG', 'data.csv']);
    // Descending reverses non-directory comparisons only.
    assert.deepEqual(sharedSort(files, 'size', 'desc').map(file => file.name), ['LICENSE', 'data.csv', 'photo.PNG', 'notes.txt', 'docs']);
});

test('directory and search generations invalidate success, failure, selection and finalization together', () => {
    const gate = createRequestGate();
    const directory = gate.begin();
    const action = gate.capture();
    const search = gate.begin();
    assert.equal(directory.signal.aborted, true);
    assert.equal(directory.current(), false);
    assert.equal(action(), false);
    assert.equal(search.current(), true);
    gate.invalidate();
    assert.equal(search.signal.aborted, true);
    assert.equal(search.current(), false);
    assert.equal(gate.begin().current(), true);
});

test('virtual windows bound table nodes, clamp scroll, and handle empty and partial grid rows', () => {
    const table = virtualRange(10000, 1, 40, 600, 200000);
    assert.equal(table.start, 4996);
    assert.equal(table.end - table.start, 23);
    const grid = virtualRange(10000, 6, 162, 600, 200000);
    assert.ok(grid.end - grid.start <= 78);
    assert.equal(virtualRange(0, 1, 40, 600, 100).end, 0);
    const partial = virtualRange(11, 3, 162, 200, 999999);
    assert.equal(partial.rows, 4);
    assert.equal(partial.top, 448);
    assert.equal(virtualRange(11, 3, 162, 200, 999999, 4, 10).top, 438);
    assert.equal(partial.end, 11);
    assert.equal(virtualRange(11, 2, 162, 200, 999999).rows, 6);
});

test('readiness import has no CLI/build effects and uses no dev dependencies', () => {
    const output = execFileSync(process.execPath, ['-e', `const Module = require('module'); const original = Module._load; Module._load = function(name, ...args) { if (['esbuild', 'react', 'react-dom'].includes(name)) throw Error('runtime dev dependency'); return original.call(this, name, ...args); }; const api = require('./scripts/build-browser'); if (!require('path').isAbsolute(api.publicDirectory)) throw Error('relative path');`], { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8' });
    assert.equal(output, '');
});

test('readiness checks hashes and completeness without modifying artifacts', () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-readiness-'));
    try {
        assert.throws(() => checkBrowserBuild(temporary), /npm run build:browser/);
        if (fs.existsSync(publicDirectory)) {
            const manifest = checkBrowserBuild();
            fs.cpSync(publicDirectory, temporary, { recursive: true });
            assert.deepEqual(checkBrowserBuild(temporary), manifest);
            fs.appendFileSync(path.join(temporary, manifest.entry), 'tampered');
            assert.throws(() => checkBrowserBuild(temporary), /invalid asset/);
        } else {
            throw new Error('Run npm run build:browser before readiness regression tests.');
        }
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test('shell entrypoints parse and check browser assets before restart kill', () => {
    const root = path.resolve(__dirname, '../../..');
    for (const file of ['build.sh', 'scripts/runtime.sh', 'start.sh', 'restart.sh']) execFileSync('bash', ['-n', path.join(root, file)]);
    const restart = fs.readFileSync(path.join(root, 'restart.sh'), 'utf8');
    assert.ok(restart.indexOf('check_browser_build || exit 1') < restart.indexOf('kill -TERM'));
    assert.doesNotMatch(restart, /npm run build:browser/);
});

test('upgrade backend test gate excludes fileapi_ui desktop checks', () => {
    const root = path.resolve(__dirname, '../../..');
    const build = fs.readFileSync(path.join(root, 'build.sh'), 'utf8');
    assert.match(build, /find "\$ROOT_DIR\/src" -type f -name '\*\.test\.js'/);
    assert.match(build, /desktop checks under fileapi_ui\/checks out of this gate/);
    assert.doesNotMatch(build, /find "\$ROOT_DIR\/fileapi_ui"/);
});

test('failed compilation leaves the prior browser build ready', async () => {
    const previous = checkBrowserBuild();
    const load = Module._load;
    try {
        Module._load = function(name, ...args) {
            if (name === 'esbuild') return { build: async () => { throw new Error('fixture compilation failure'); } };
            return load.call(this, name, ...args);
        };
        await assert.rejects(buildBrowser(), /fixture compilation failure/);
        assert.deepEqual(checkBrowserBuild(), previous);
    } finally { Module._load = load; }
});

test('invalid replacement assets leave a test-owned running process untouched', async () => {
    const root = path.resolve(__dirname, '../../..');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-restart-'));
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
        fs.mkdirSync(path.join(temporary, 'scripts'));
        for (const name of ['restart.sh', 'start.sh', 'scripts/runtime.sh', 'scripts/build-browser.js']) fs.copyFileSync(path.join(root, name), path.join(temporary, name));
        fs.writeFileSync(path.join(temporary, 'server.pid'), String(child.pid));
        for (const script of ['restart.sh', 'start.sh']) {
            const result = spawnSync('bash', [path.join(temporary, script)], { cwd: temporary, encoding: 'utf8', timeout: 5000 });
            assert.equal(result.status, 1);
            assert.match(result.stderr, /npm run build:browser/);
            assert.equal(process.kill(child.pid, 0), true);
        }
        assert.equal(fs.existsSync(path.join(temporary, 'server.log')), false);
    } finally {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        fs.rmSync(temporary, { recursive: true, force: true });
    }
});

if (process.env.BROWSER_INSTALL_CHECK === '1') test('lockfile installs reproducibly in a disposable directory without lifecycle scripts', () => {
    const root = path.resolve(__dirname, '../../..');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-'));
    try {
        for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, name), path.join(temporary, name));
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));
        execFileSync('npm', ['ci', '--ignore-scripts', '--include=dev', '--include=optional', '--no-audit', '--no-fund'], { cwd: temporary, env, timeout: 120000, stdio: 'pipe' });
        const localRequire = Module.createRequire(path.join(temporary, 'package.json'));
        assert.equal(localRequire('react/package.json').version, '18.3.1');
        assert.equal(localRequire('react-dom/package.json').version, '18.3.1');
        assert.equal(typeof localRequire('busboy'), 'function');
        assert.ok(localRequire('esbuild').transformSync('<div />', { loader: 'jsx' }).code.includes('createElement'));
        assert.equal(fs.readFileSync(path.join(temporary, 'package-lock.json'), 'utf8'), fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});
