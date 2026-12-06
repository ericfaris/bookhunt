'use strict';

const path = require('path');
const datastore = require('./datastore');

// Overridable so tests can exercise the real read/mutate/write cycle against a
// temp file instead of the live history. Unset in production → the real file.
const HISTORY_FILE = process.env.HISTORY_FILE || path.join(__dirname, '..', 'history.json');

// A repeat download of the same file within this window updates the existing
// history entry rather than adding another one.
const REDOWNLOAD_WINDOW_MS = 10 * 60 * 1000;

const store = datastore.defineStore('history', { file: HISTORY_FILE, shape: 'array' });

// Activity-log entry types that only feed the History view. They were ~60% of
// the file and grew forever — and every write ships the whole store to Atlas —
// so only the newest KEEP_PER_TYPE of each are kept. Downloads, sends and
// re-upload requests (the Library and re-upload views) are never pruned.
const PRUNABLE_TYPES = new Set(['search', 'watch-hit']);
const KEEP_PER_TYPE = Number(process.env.HISTORY_KEEP_PER_TYPE) || 300;

/** PURE: drop all but the newest `keep` entries of each prunable type
 *  (entries are newest-first). Returns the same array when nothing is cut. */
function pruneEntries(entries, keep = KEEP_PER_TYPE) {
  const seen = new Map();
  let cut = false;
  const out = entries.filter((e) => {
    if (!e || !PRUNABLE_TYPES.has(e.type)) return true;
    const n = (seen.get(e.type) || 0) + 1;
    seen.set(e.type, n);
    if (n > keep) { cut = true; return false; }
    return true;
  });
  return cut ? out : entries;
}

function readAll() {
  return store.read();
}

/** Change token for memoizing derived views (see datastore signature()). */
function signature() {
  return store.signature();
}

/** The download entry with this id (optionally only one with a stored file). */
function findDownload(id, { withFile = false } = {}) {
  if (!id) return null;
  return readAll().find((e) => e.id === id && e.type === 'download' && (!withFile || e.savePath)) || null;
}

function writeAll(entries) {
  store.write(entries);
}

/**
 * Read-modify-write in ONE synchronous step, against a FRESH read of the file.
 *
 * Never do `const e = readAll(); await something(); writeAll(e);` — the snapshot
 * goes stale across the await and writing it back silently erases every entry
 * appended in that window (a watcher auto-download, a Kindle send, a search).
 * Do the slow work first, then call mutate() with the result.
 *
 * `fn` receives the fresh entries and may mutate them in place, return a
 * replacement array, or return false to abort without writing. Returns the
 * persisted array.
 */
function mutate(fn) {
  return store.mutate(fn);
}

/**
 * Append an entry and persist. Returns the stored entry (with id + timestamp).
 */
function add(entry) {
  const stored = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    timestamp: new Date().toISOString(),
    ...entry,
  };
  mutate((entries) => {
    entries.unshift(stored);
    return PRUNABLE_TYPES.has(stored.type) ? pruneEntries(entries) : entries;
  });
  return stored;
}

/** Record a search so it can be re-run with one click. */
function logSearch({ title, author, sort, resultCount }) {
  return add({ type: 'search', title, author, sort, resultCount });
}

/** Record a completed download. `author`/`cover` (when known from the search
 *  result) ride along so the Library can show a cover without a fresh lookup.
 *  The title is cleaned at ingest (forum-topic artifacts like "(.ePUB)" /
 *  "… by Author" / leading "- " stripped) so the Library, reader shelf, and
 *  emails never show scraper noise. */
function logDownload({ title, author, filename, savePath, url, mode, verified, size, cover, description }) {
  const titles = require('./titles');
  const clean = titles.displayTitle({ title, author, filename });
  const fields = { title: clean, author, filename, savePath, url, mode, verified, size, cover };
  if (description) fields.description = description;
  // Re-downloading the same file from the same link moments later (a second
  // click after sending) overwrote the same file — refresh the existing entry
  // instead of logging a duplicate "Downloaded" line. Keeping its id keeps any
  // send already tied to it (notify.downloadId) pointing at the book.
  const cutoff = Date.now() - REDOWNLOAD_WINDOW_MS;
  let existing = null;
  mutate((entries) => {
    existing = entries.find((e) => e.type === 'download'
      && e.url === url && e.filename === filename && e.savePath === savePath
      && Date.parse(e.timestamp) >= cutoff);
    if (!existing) return false;
    Object.assign(existing, fields);
  });
  return existing || add({ type: 'download', ...fields });
}

/**
 * Record a notification / Kindle push send. `downloadId` ties the send back to
 * the exact download entry it came from, so the Library view can correlate
 * sends to books precisely (older entries without it fall back to filename
 * matching).
 */
function logNotify({ downloadId, title, filename, to, kindlePushed, channels }) {
  return add({ type: 'notify', downloadId, title, filename, to, kindlePushed, channels });
}

module.exports = { REDOWNLOAD_WINDOW_MS, KEEP_PER_TYPE, pruneEntries, readAll, signature, findDownload, writeAll, mutate, add, logSearch, logDownload, logNotify };
