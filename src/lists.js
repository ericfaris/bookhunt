'use strict';

// New-release list radar (issue #33): pull fiction bestseller/new-release
// lists on a schedule, diff them against the previous pull, and surface only
// the NEW entrants — the listwatcher turns those into watchlist watches that
// the existing watcher acquires autonomously. State (list snapshots, which
// books we've already handled, and pending digest events) lives in lists.json
// (gitignored, bind-mounted in Docker), same posture as watchlist.json.
//
// Sources are pluggable modules under src/listsources/ (same pattern as
// notify channels): NYT Books API (Phase 1 anchor), the GMA Book Club monthly
// picks, plus a scraped Goodreads adult-fiction "most read" page (Phase 2). Lists
// refresh weekly-ish, so the diff is what makes the schedule safe to run daily:
// an unchanged list yields no entrants, no watches, no email.
//
// DEDUPE: the same book appears across sources spelled differently
// ("WHISTLER" on NYT, "Whistler: A Novel" on a scraped list), so identity is
// entryKey = cleaned title + first author's last name. The `seen` map keyed
// this way guarantees a book is processed once, ever, across all sources.

const path = require('path');
const datastore = require('./datastore');

const util = require('./listsources/util');
const nyt = require('./listsources/nyt');
const goodreads = require('./listsources/goodreads');
const gma = require('./listsources/gma');

const FILE = process.env.LISTS_FILE || path.join(__dirname, '..', 'lists.json');
const store = datastore.defineStore('lists', { file: FILE, shape: 'object' });

// A list book that never appears on Mobilism shouldn't be watched forever.
const LIST_WATCH_MAX_AGE_MS = Number(process.env.LIST_WATCH_MAX_AGE_MS) || 56 * 24 * 3600 * 1000; // 8 weeks

// Tags stamped onto auto-acquired books so the Library's tag chips group them.
const LIST_TAGS = ['New release'];

/** Every registered source, in pull order: { id, label, tag, configured,
 *  priority, fetch }. Sorted by `priority` (lower first) so the per-pull intake
 *  cap is spent on the highest-signal lists first — NYT, then GMA Book Club,
 *  then Goodreads Most Read. Stable for equal priorities. */
function sources() {
  return [...nyt.sources(), ...gma.sources(), ...goodreads.sources()]
    .map((s, i) => ({ s, i }))
    .sort((a, b) => ((a.s.priority ?? 50) - (b.s.priority ?? 50)) || (a.i - b.i))
    .map((x) => x.s);
}

function isConfigured() {
  return sources().some((s) => s.configured);
}

// --- pure helpers ------------------------------------------------------------

const { titleCase, cleanTitle, authorLastName, entryKey } = util;

/** PURE: entries in `next` whose key wasn't in the previous snapshot. */
function newEntrants(prevKeys, next) {
  const seen = new Set(prevKeys || []);
  return (next || []).filter((e) => e && !seen.has(entryKey(e)));
}

/** PURE: active list-origin watches older than maxAge — due to expire. Age
 *  counts from the later of createdAt and resumedAt (a manual Resume). */
function expiredListWatches(watches, now, maxAgeMs = LIST_WATCH_MAX_AGE_MS) {
  return (watches || []).filter((w) => {
    if (!w || w.status !== 'active' || w.source !== 'list') return false;
    const stamps = [w.createdAt, w.resumedAt].map((t) => Date.parse(t || '')).filter((t) => !Number.isNaN(t));
    return stamps.length > 0 && now - Math.max(...stamps) >= maxAgeMs;
  });
}

// --- state -------------------------------------------------------------------
// { v: 2,
//   snapshots: { <sourceId>: { pulledAt, entries: [{title, author}] } },
//   seen: { <entryKey>: { at, list, disposition } },   // handled once, ever
//   pendingEvents: [ { type, title, author, list, url, at } ],
//   pending: { <entryKey>: { key, title, author, list, tag, queuedAt } },  // awaiting approve/deny
//   intake: [ISO timestamps of entrants queued in the last 7d],           // weekly cap ledger
//   lastRunAt }

/** PURE: v1 state (snapshot key arrays "title|author", seen keyed the same)
 *  → v2 (snapshots store entries; keys derive from entryKey so the key scheme
 *  can evolve without a re-baseline flood). */
function migrateState(state) {
  if (!state || state.v >= 2) return state;
  const splitKey = (k) => {
    const i = String(k).lastIndexOf('|');
    return { title: String(k).slice(0, i), author: String(k).slice(i + 1) };
  };
  const snapshots = {};
  for (const [id, snap] of Object.entries(state.snapshots || {})) {
    snapshots[id] = snap && Array.isArray(snap.keys)
      ? { pulledAt: snap.pulledAt, entries: snap.keys.map(splitKey) }
      : snap;
  }
  const seen = {};
  for (const [k, v] of Object.entries(state.seen || {})) {
    seen[entryKey(splitKey(k))] = v;
  }
  return { ...state, v: 2, snapshots, seen };
}

function readState() {
  const data = store.read();
  if (Object.keys(data).length) {
    // `backfill` was the removed one-time Most Read backfill's state — drop it.
    const { backfill: _removed, ...rest } = data;
    return migrateState({ snapshots: {}, seen: {}, pendingEvents: [], pending: {}, intake: [], lastRunAt: null, ...rest });
  }
  return { v: 2, snapshots: {}, seen: {}, pendingEvents: [], pending: {}, intake: [], lastRunAt: null };
}

function writeState(state) {
  store.write(state);
}

/** Append a digest event (read-modify-write; callers are single-process). */
function recordEvent(ev) {
  const state = readState();
  state.pendingEvents.push({ at: new Date().toISOString(), ...ev });
  writeState(state);
}

/** Pull pending digest events and clear them atomically. */
function drainEvents() {
  const state = readState();
  const events = state.pendingEvents || [];
  if (!events.length) return [];
  state.pendingEvents = [];
  writeState(state);
  return events;
}

// --- approval holding area ---------------------------------------------------

const WEEK_MS = 7 * 24 * 3600 * 1000;

/** PURE: how many entrants were queued within the rolling week ending `now`. */
function intakeInWindow(intake, now = Date.now()) {
  return (intake || []).filter((t) => now - Date.parse(t) < WEEK_MS).length;
}

/** PURE: drop intake stamps older than a week. */
function pruneIntake(intake, now = Date.now()) {
  return (intake || []).filter((t) => now - Date.parse(t) < WEEK_MS);
}

/** Entrants awaiting approval, oldest first. */
function listPending() {
  return Object.values(readState().pending || {})
    .sort((a, b) => Date.parse(a.queuedAt) - Date.parse(b.queuedAt));
}

module.exports = {
  WEEK_MS,
  intakeInWindow,
  pruneIntake,
  listPending,
  LIST_TAGS,
  LIST_WATCH_MAX_AGE_MS,
  sources,
  isConfigured,
  readState,
  writeState,
  recordEvent,
  drainEvents,
  // exported for unit tests
  titleCase,
  cleanTitle,
  authorLastName,
  entryKey,
  newEntrants,
  expiredListWatches,
  migrateState,
  normalizeEntry: nyt.normalizeEntry,
  FILE,
};
