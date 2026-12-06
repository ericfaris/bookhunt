'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bookhunt-upload-'));
process.env.HISTORY_FILE = path.join(TMP, 'history.json');
process.env.RECIPIENTS_FILE = path.join(TMP, 'recipients.json');
process.env.DOWNLOAD_PATH = path.join(TMP, 'downloads');
process.env.CF_ACCESS_TEAM_DOMAIN = '';
process.env.CF_ACCESS_AUD = '';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { storedZip, CONTAINER } = require('./helpers');
const epub = require('../src/epub');
const history = require('../src/history');
const library = require('../src/library');
const { ingestEpub, safeFilename, uniqueName } = require('../src/upload');
const { app } = require('../src/server');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

function book({ title = 'The Hobbit', author = 'J. R. R. Tolkien', description = '', cover = false } = {}) {
  const opf = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title>${title}</dc:title>${author ? `<dc:creator>${author}</dc:creator>` : ''}
${description ? `<dc:description>${description}</dc:description>` : ''}
${cover ? '<meta name="cover" content="cov"/>' : ''}
</metadata><manifest>${cover ? '<item id="cov" href="cover.png" media-type="image/png"/>' : ''}</manifest></package>`;
  return storedZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'META-INF/container.xml', data: CONTAINER },
    { name: 'OEBPS/content.opf', data: opf },
    ...(cover ? [{ name: 'OEBPS/cover.png', data: PNG }] : []),
    { name: 'pad.bin', data: Buffer.alloc(1500, 0x20) },
  ]);
}

function fakeStore() {
  const files = new Map();
  return {
    mode: 'memory', files,
    ensureIndex: async () => {},
    existsSync: (p) => files.has(path.basename(p)),
    putBuffer: async (buf, p) => { files.set(path.basename(p), buf); },
  };
}
const noMeta = async () => ({ cover: null, description: null });

beforeEach(() => history.writeAll([]));

test('safeFilename: Mobilism style, strips path/control chars, never dot-leading', () => {
  assert.equal(safeFilename('The Hobbit', 'J. R. R. Tolkien'), 'The Hobbit [J. R. R. Tolkien].epub');
  assert.equal(safeFilename('A/B:C*?', ''), 'A B C.epub');
  assert.equal(safeFilename('../../etc/passwd', 'x'), 'etc passwd [x].epub');
  assert.equal(safeFilename('', ''), 'Untitled.epub');
  assert.ok(safeFilename('x'.repeat(500), 'y'.repeat(500)).length < 200);
});

test('uniqueName: appends (2), (3)… when taken', () => {
  const taken = new Set(['A.epub', 'A (2).epub']);
  assert.equal(uniqueName('A.epub', (n) => taken.has(n)), 'A (3).epub');
  assert.equal(uniqueName('B.epub', (n) => taken.has(n)), 'B.epub');
});

test('plainDescription: unescapes and strips HTML from OPF blurbs', () => {
  assert.equal(epub.plainDescription('&lt;p&gt;A &lt;b&gt;great&lt;/b&gt; tale &amp;amp; more&lt;/p&gt;'), 'A great tale & more');
  assert.equal(epub.plainDescription('<![CDATA[<p>Hi</p>]]>'), 'Hi');
  assert.equal(epub.plainDescription(''), '');
});

test('parseEpubBuffer returns the OPF description', () => {
  const m = epub.parseEpubBuffer(book({ description: '&lt;p&gt;Bilbo goes there and back again.&lt;/p&gt;' }));
  assert.equal(m.description, 'Bilbo goes there and back again.');
  assert.equal(epub.parseEpubBuffer(book()).description, '');
});

test('ingest: rejects empty, non-zip, too-small and unreadable files without storing', async () => {
  const store = fakeStore();
  for (const buf of [undefined, Buffer.alloc(0), Buffer.from('not an epub '.repeat(200)), Buffer.from('PK'), storedZip([{ name: 'a.txt', data: 'x'.repeat(2000) }])]) {
    const r = await ingestEpub(buf, {}, { store, resolveMeta: noMeta });
    assert.equal(r.status, 400);
  }
  assert.equal(store.files.size, 0);
  assert.equal(history.readAll().length, 0);
});

test('ingest: stores the file as "Title [Author].epub" and logs an upload entry', async () => {
  const store = fakeStore();
  const r = await ingestEpub(book(), { originalName: 'whatever.epub' }, { store, resolveMeta: noMeta });
  assert.equal(r.status, 201);
  assert.equal(r.body.filename, 'The Hobbit [J. R. R. Tolkien].epub');
  assert.ok(store.files.has(r.body.filename));
  const [e] = history.readAll();
  assert.equal(e.type, 'download');
  assert.equal(e.mode, 'upload');
  assert.equal(e.title, 'The Hobbit');
  assert.equal(e.author, 'J. R. R. Tolkien');
  assert.equal(e.size, book().length);
  assert.equal(e.url, null);
  assert.equal(library.buildLibrary(history.readAll(), () => true).length, 1);
});

test('ingest: embedded cover wins (no catalog URL stored); otherwise a catalog cover is stored', async () => {
  const meta = async () => ({ cover: 'https://img.example/c.jpg', description: 'Catalog blurb that is comfortably long enough.' });
  const a = await ingestEpub(book({ cover: true }), {}, { store: fakeStore(), resolveMeta: meta });
  assert.equal(a.body.coverSource, 'epub');
  assert.equal(history.readAll()[0].cover, null);

  history.writeAll([]);
  const b = await ingestEpub(book(), {}, { store: fakeStore(), resolveMeta: meta });
  assert.equal(b.body.coverSource, 'catalog');
  assert.equal(history.readAll()[0].cover, 'https://img.example/c.jpg');

  history.writeAll([]);
  const c = await ingestEpub(book(), {}, { store: fakeStore(), resolveMeta: noMeta });
  assert.equal(c.body.coverSource, 'generated');
});

test('ingest: description prefers a real OPF blurb, falls back to the catalog', async () => {
  const meta = async () => ({ cover: null, description: 'From the catalog: a long enough synopsis here.' });
  const long = '&lt;p&gt;Bilbo Baggins is a hobbit who enjoys a quiet life until Gandalf arrives.&lt;/p&gt;';
  await ingestEpub(book({ description: long }), {}, { store: fakeStore(), resolveMeta: meta });
  assert.match(history.readAll()[0].description, /^Bilbo Baggins is a hobbit/);

  history.writeAll([]);
  await ingestEpub(book({ description: 'Short.' }), {}, { store: fakeStore(), resolveMeta: meta });
  assert.match(history.readAll()[0].description, /^From the catalog/);
});

test('ingest: no author → no catalog lookup (a title alone picks the wrong book); author from filename', async () => {
  let called = 0;
  const meta = async () => { called++; return { cover: null, description: null }; };
  await ingestEpub(book({ author: '' }), { originalName: 'x.epub' }, { store: fakeStore(), resolveMeta: meta });
  assert.equal(called, 0);

  history.writeAll([]);
  const r = await ingestEpub(book({ author: '' }), { originalName: 'The Hobbit [Tolkien].epub' }, { store: fakeStore(), resolveMeta: meta });
  assert.equal(r.body.author, 'Tolkien');
  assert.equal(called, 1);
});

test('ingest: lookup failure or hang never blocks the upload', async () => {
  const boom = async () => { throw new Error('catalog down'); };
  const r = await ingestEpub(book(), {}, { store: fakeStore(), resolveMeta: boom });
  assert.equal(r.status, 201);
});

test('ingest: duplicate of a book you own → 409 unless force; filename collisions get (2)', async () => {
  const store = fakeStore();
  assert.equal((await ingestEpub(book(), {}, { store, resolveMeta: noMeta })).status, 201);
  const dup = await ingestEpub(book(), {}, { store, resolveMeta: noMeta });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.duplicate.title, 'The Hobbit');
  assert.equal(store.files.size, 1);

  const forced = await ingestEpub(book(), { force: true }, { store, resolveMeta: noMeta });
  assert.equal(forced.status, 201);
  assert.equal(forced.body.filename, 'The Hobbit [J. R. R. Tolkien] (2).epub');
  assert.equal(store.files.size, 2);
});

test('ingest: a duplicate whose file is gone does not block re-adding it', async () => {
  const store = fakeStore();
  await ingestEpub(book(), {}, { store, resolveMeta: noMeta });
  store.files.clear(); // file removed from storage; history row remains
  const r = await ingestEpub(book(), {}, { store, resolveMeta: noMeta });
  assert.equal(r.status, 201);
});

// --- the real route ----------------------------------------------------------
function post(port, p, body, type = 'application/epub+zip') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': type, 'Content-Length': body.length } },
      (res) => {
        let s = '';
        res.on('data', (c) => { s += c; });
        res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(s); } catch { return null; } })() }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}
const listen = () => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });

test('POST /api/library/upload: raw ePUB lands in the Library (and on disk); second try is 409; ?force=1 adds', async () => {
  const server = await listen();
  const port = server.address().port;
  try {
    const name = encodeURIComponent('Anything.epub');
    const ok = await post(port, `/api/library/upload?name=${name}`, book({ title: 'Dune', author: 'Frank Herbert' }));
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.filename, 'Dune [Frank Herbert].epub');
    assert.ok(fs.existsSync(path.join(process.env.DOWNLOAD_PATH, 'Dune [Frank Herbert].epub')));

    const lib = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: '/api/library' }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(JSON.parse(s)));
    }));
    const b = lib.books.find((x) => x.title === 'Dune');
    assert.ok(b);
    assert.equal(b.mode, 'upload');
    assert.equal(b.filePresent, true);

    assert.equal((await post(port, `/api/library/upload?name=${name}`, book({ title: 'Dune', author: 'Frank Herbert' }))).status, 409);
    assert.equal((await post(port, `/api/library/upload?name=${name}&force=1`, book({ title: 'Dune', author: 'Frank Herbert' }))).status, 201);

    const bad = await post(port, '/api/library/upload?name=x.epub', Buffer.from('definitely not a zip '.repeat(100)), 'application/octet-stream');
    assert.equal(bad.status, 400);
    const empty = await post(port, '/api/library/upload?name=x.epub', Buffer.alloc(0));
    assert.equal(empty.status, 400);
  } finally {
    server.close();
  }
});
