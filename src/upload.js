'use strict';

// Manual ePUB upload (the non-premium route: you download from Mobilism by hand,
// then drop the file here). The upload becomes a normal Library book — a
// `download` history entry with mode 'upload' — so tags, Send, the reader shelf,
// "you already own this" and watch-closing all work unchanged.
//
// What we add for you: title/author/description from the ePUB's own OPF (author
// falls back to a "[Author]" filename), a cover (the book's embedded cover when
// it has one, else a verified catalog cover), and a catalog blurb when the OPF
// has none. All of it fails soft — a lookup outage never blocks the upload.

const fs = require('fs');
const path = require('path');

const downloader = require('./downloader');
const epub = require('./epub');
const history = require('./history');
const library = require('./library');
const storage = require('./storage');
const titles = require('./titles');
const covers = require('./covers');

const MAX_UPLOAD_BYTES = 60 * 1024 * 1024;
const MIN_UPLOAD_BYTES = 1024;
const META_TIMEOUT_MS = 10_000;
const MAX_DESCRIPTION = 4000;
const MIN_OPF_DESCRIPTION = 40; // shorter than this is usually a tagline, not a blurb

/** PURE: a safe, Mobilism-style "Title [Author].epub" basename. */
function safeFilename(title, author) {
  const clean = (s) =>
    String(s || '')
      .replace(/[\u0000-\u001f\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+/, '');
  const t = clean(title).slice(0, 120) || 'Untitled';
  const a = clean(author).slice(0, 60);
  return `${t}${a ? ` [${a}]` : ''}.epub`;
}

/** PURE: pick a basename not already taken ("X.epub" → "X (2).epub"…). */
function uniqueName(name, exists) {
  if (!exists(name)) return name;
  const base = name.replace(/\.epub$/i, '');
  for (let n = 2; n < 100; n++) {
    const candidate = `${base} (${n}).epub`;
    if (!exists(candidate)) return candidate;
  }
  return `${base} (${Date.now()}).epub`;
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms).unref())]);
}

/**
 * @param {Buffer} buf  the raw uploaded file
 * @param {{originalName?:string, force?:boolean}} opts
 * @param {object} deps injectable for tests: { store, resolveMeta }
 * @returns {Promise<{status:number, body:object}>}
 */
async function ingestEpub(buf, opts = {}, deps = {}) {
  const store = deps.store || storage.get();
  const resolveMeta = deps.resolveMeta || covers.resolveMeta;

  if (!Buffer.isBuffer(buf) || !buf.length) return { status: 400, body: { error: 'No file received.' } };
  if (buf.length > MAX_UPLOAD_BYTES) return { status: 413, body: { error: 'That file is too large (60 MB max).' } };
  if (buf.length < MIN_UPLOAD_BYTES || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    return { status: 400, body: { error: 'That doesn’t look like an ePUB.' } };
  }
  const meta = epub.parseEpubBuffer(buf);
  if (!meta.ok) return { status: 400, body: { error: 'That ePUB couldn’t be read (damaged or not an ePUB).' } };

  // Title/author: the book's own metadata, then the filename.
  const original = path.basename(String(opts.originalName || '')).replace(/\.epub$/i, '');
  const author = meta.author || library.authorFromFilename(`${original}.epub`) || '';
  const title = titles.displayTitle({ title: meta.title || '', author, filename: `${original}.epub` }) || original;
  if (!title.trim()) return { status: 400, body: { error: 'Couldn’t work out a title for that ePUB.' } };

  await store.ensureIndex();

  // Already own it? (title + author match against files that are really there.)
  if (!opts.force) {
    const books = library.buildLibrary(history.readAll(), (p) => store.existsSync(p)).filter((b) => b.filePresent);
    const owned = library.findInLibrary(books, { title, author });
    if (owned.length) {
      const b = owned[0];
      return {
        status: 409,
        body: { error: `You already have “${b.title}”.`, duplicate: { id: b.id, title: b.title, author: b.author || '' } },
      };
    }
  }

  // Cover + blurb. The embedded cover is the true art for THIS file, so when it
  // has one the Library serves that; otherwise use a verified catalog cover. The
  // catalog lookup is author-gated (a title alone picks the wrong "Whistler").
  const embedded = epub.extractCoverImage(buf);
  let catalog = { cover: null, description: null };
  if (author) {
    try { catalog = (await withTimeout(resolveMeta({ title, author }), META_TIMEOUT_MS)) || catalog; } catch { /* fail soft */ }
  }
  const description = (meta.description && meta.description.length >= MIN_OPF_DESCRIPTION
    ? meta.description
    : catalog.description || meta.description || ''
  ).slice(0, MAX_DESCRIPTION);
  const cover = embedded ? null : catalog.cover || null;
  const coverSource = embedded ? 'epub' : cover ? 'catalog' : 'generated';

  const name = uniqueName(safeFilename(title, author), (n) => store.existsSync(path.join(downloader.DOWNLOAD_PATH, n)));
  const savePath = path.join(downloader.DOWNLOAD_PATH, name);
  if (store.mode === 'local') fs.mkdirSync(downloader.DOWNLOAD_PATH, { recursive: true });
  await store.putBuffer(buf, savePath);

  const entry = history.logDownload({
    title, author, filename: name, savePath, url: null, mode: 'upload', verified: false, size: buf.length, cover, description,
  });

  return {
    status: 201,
    body: { ok: true, id: entry.id, title: entry.title, author, filename: name, coverSource, hasDescription: !!description },
  };
}

module.exports = { ingestEpub, safeFilename, uniqueName, MAX_UPLOAD_BYTES };
