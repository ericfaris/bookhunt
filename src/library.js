'use strict';

// Library aggregation: turn the flat history log into a book-centric view.
//
// The raw history (src/history.js) interleaves `search`, `download`, `notify`
// and `reupload` entries newest-first. The Library wants one row per downloaded
// book, each carrying its full send history inline. This module does that shape
// transformation as a PURE function so it's unit-testable without touching the
// filesystem — `fileExists` is injected (the server passes fs.existsSync; tests
// pass a stub).

const path = require('path');
const { matchScore } = require('./correct');
const { authorMatches } = require('./covers');

// A library book's title must match the query at least this well (the same
// variant-aware scorer the spell-corrector + cover lookup use) before we'll claim
// "you already have this". Gating on title (and corroborating author) keeps a
// search for "The Whistler" from matching a stored "Whistler" by a different author.
const LIBRARY_TITLE_THRESHOLD = 0.7;

/**
 * @param {Array} entries  history.readAll() — newest-first.
 * @param {(savePath:string)=>boolean} fileExists  whether the .epub is on disk.
 * @returns {Array} books, newest-acquired first:
 *   { id, title, author, cover, filename, savePath, url, mode, verified, size,
 *     acquiredAt, filePresent, sends: [{ to, channels, kindlePushed, timestamp }] }
 */
function buildLibrary(entries, fileExists = () => true) {
  const list = Array.isArray(entries) ? entries : [];

  // 1. Collect downloaded books that actually produced a file on disk (savePath
  //    set). Standard/external-link "downloads" have no file and can't be
  //    resent, so they're excluded. Dedupe per file: the most recent download
  //    entry for a given savePath is the representative, but we remember every
  //    download id for that file so sends keyed to an older id still correlate.
  const byKey = new Map();
  // Send correlation lookups (step 2): download id / filename → book.
  const byId = new Map();
  const byFilename = new Map();
  for (const e of list) {
    if (e.type !== 'download' || !e.savePath) continue;
    const key = bookKey(e);
    let book = byKey.get(key);
    if (!book) {
      // entries are newest-first, so the first one we see is the representative.
      book = {
        id: e.id,
        title: e.title || '',
        author: e.author || authorFromFilename(e.filename) || '',
        cover: e.cover || null,
        description: e.description || '',
        filename: e.filename || '',
        savePath: e.savePath,
        url: e.url || null,
        mode: e.mode || 'premium',
        verified: !!e.verified,
        size: e.size || null,
        acquiredAt: e.timestamp,
        sends: [],
      };
      byKey.set(key, book);
    }
    if (e.id && !byId.has(e.id)) byId.set(e.id, book);
    if (e.filename && !byFilename.has(e.filename)) byFilename.set(e.filename, book);
    // Backfill from an older re-download if the representative lacks the field —
    // the newest entry is canonical, but covers/authors fill in where missing.
    if (!book.author && e.author) book.author = e.author;
    if (!book.cover && e.cover) book.cover = e.cover;
    if (!book.description && e.description) book.description = e.description;
  }

  // 2. Attach sends. Prefer an exact downloadId match; fall back to filename for
  //    legacy notify entries written before downloadId was stamped.
  for (const e of list) {
    if (e.type !== 'notify') continue;
    const book = (e.downloadId && byId.get(e.downloadId)) || (e.filename && byFilename.get(e.filename)) || null;
    if (!book) continue;
    book.sends.push({
      to: Array.isArray(e.to) ? e.to : e.to ? [e.to] : [],
      channels: Array.isArray(e.channels) ? e.channels : [],
      kindlePushed: !!e.kindlePushed,
      timestamp: e.timestamp,
    });
  }

  // 3. Finalize: resolve file presence and drop the internal bookkeeping fields.
  const books = [];
  for (const book of byKey.values()) {
    book.filePresent = !!fileExists(book.savePath);
    // sends were pushed newest-first (entries are newest-first); keep that.
    books.push(book);
  }
  return books;
}

// Mobilism filenames embed the author in trailing brackets, e.g.
// "Whistler [Ann Patchett].epub". Pull that out so legacy rows (downloaded
// before author was stored) still get an author — which both shows in the UI and
// disambiguates the cover lookup ("Whistler" → Patchett, not Grisham).
function authorFromFilename(filename) {
  if (!filename) return '';
  const base = String(filename).replace(/\.(epub|pdf|mobi|azw3?|rar|zip)$/i, '');
  const m = base.match(/\[([^\]]+)\]\s*$/);
  return m ? m[1].trim() : '';
}

// Group books by their file. savePath is the natural identity; fall back to a
// filename-derived key if somehow absent.
function bookKey(entry) {
  if (entry.savePath) return 'p:' + path.resolve(entry.savePath);
  return 'f:' + (entry.filename || '');
}

/**
 * PURE: remove a downloaded book (and everything correlated to its file) from a
 * flat history list. Identifies the book by a download entry id, then drops ALL
 * download entries sharing that file (re-downloads) plus their sends (by
 * downloadId, or filename for legacy notifies). Returns the surviving entries and
 * the file to delete from disk.
 *
 * @returns {{ entries: Array, savePath: string|null, removed: boolean }}
 */
function removeBook(entries, id) {
  const list = Array.isArray(entries) ? entries : [];
  const target = list.find((e) => e.type === 'download' && e.id === id && e.savePath);
  if (!target) return { entries: list, savePath: null, removed: false };

  const keyPath = path.resolve(target.savePath);
  const ids = new Set();
  const filenames = new Set();
  for (const e of list) {
    if (e.type === 'download' && e.savePath && path.resolve(e.savePath) === keyPath) {
      if (e.id) ids.add(e.id);
      if (e.filename) filenames.add(e.filename);
    }
  }

  const keep = list.filter((e) => {
    if (e.type === 'download' && e.savePath && path.resolve(e.savePath) === keyPath) return false;
    if (e.type === 'notify') {
      if (e.downloadId && ids.has(e.downloadId)) return false;
      if (!e.downloadId && e.filename && filenames.has(e.filename)) return false;
    }
    return true;
  });
  return { entries: keep, savePath: target.savePath, removed: true };
}

/**
 * PURE: find the library books that match a { title, author } query, best first.
 * Used by the search route to surface "you already own this" BEFORE the Mobilism
 * scrape. Title is gated on the variant-aware match score; author (when given)
 * must corroborate. An author-only query returns that author's books. Returns []
 * when nothing matches or the query is empty.
 *
 * `opts.matchScore` / `opts.authorMatches` are injectable for offline tests.
 */
function findInLibrary(books, { title, author } = {}, opts = {}) {
  const list = Array.isArray(books) ? books : [];
  const t = String(title || '').trim();
  const a = String(author || '').trim();
  if (!t && !a) return [];
  const score = opts.matchScore || matchScore;
  const authorOk = opts.authorMatches || authorMatches;

  const scored = [];
  for (const b of list) {
    const tScore = t ? score(t, b.title || '') : 1;
    if (t && tScore < LIBRARY_TITLE_THRESHOLD) continue;
    if (a && !authorOk(a, [b.author || ''])) continue;
    scored.push({ book: b, score: tScore });
  }
  scored.sort((x, y) => y.score - x.score);
  return scored.map((s) => s.book);
}

/**
 * Is this {title, author} already on the shelf? Builds the live Library from the
 * on-disk history + tags and matches it with findInLibrary. Shared by the
 * new-release radar (never re-acquire an owned book) and the manual watch API
 * (don't let the user watch something they already have). Fails OPEN — if the
 * lookup throws, returns false so the caller proceeds; the worst case is
 * watching a book you own, which the watcher's own verification catches, rather
 * than silently dropping a legitimate watch. Lazy-requires history/booktags to
 * avoid a load-time dependency cycle through the pure builder above.
 */
function ownsBook(entry) {
  try {
    // Title/author matching only: findInLibrary ignores filePresent, so an
    // unloaded R2 index is harmless here. Fails open on any error.
    return findInLibrary(currentBooks(), entry).length > 0;
  } catch {
    return false;
  }
}

/**
 * The Library as of now: history → books, with file presence from the storage
 * layer (#47). Sync: in r2 mode presence comes from the key index, so callers
 * that need it current use loadBooks() (or await ensureIndex() first).
 * Lazy requires — history/storage would otherwise form a require cycle.
 */
// The history → books reshape is memoized on the history file's change token:
// every cover image request (Library + reader shelf) needs the book list, and
// re-reading + rebuilding it per image added up across a full page of covers.
// File presence is NOT memoized — it's re-checked per call (a key-index lookup
// in r2 mode), and each call gets fresh shallow copies so callers can't
// corrupt the memo.
let _memo = { sig: null, books: null };

function currentBooks() {
  const history = require('./history');
  const store = require('./storage').get();
  const sig = history.signature();
  if (!sig || sig !== _memo.sig || !_memo.books) {
    _memo = { sig, books: buildLibrary(history.readAll()) };
  }
  return _memo.books.map((b) => ({ ...b, filePresent: !!store.existsSync(b.savePath) }));
}

/** currentBooks() after making sure the storage key index is loaded. */
async function loadBooks() {
  await require('./storage').get().ensureIndex();
  return currentBooks();
}

module.exports = { buildLibrary, currentBooks, loadBooks, removeBook, authorFromFilename, findInLibrary, ownsBook, LIBRARY_TITLE_THRESHOLD };
