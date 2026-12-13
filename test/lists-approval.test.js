'use strict';

// Approval holding area: radar entrants queue instead of becoming watches;
// approve creates the watch, deny is remembered.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lists-approval-'));
process.env.STORAGE = 'local';
process.env.DATA_STORE = 'file';
process.env.LISTS_FILE = path.join(TMP, 'lists.json');
process.env.WATCHLIST_FILE = path.join(TMP, 'watchlist.json');
process.env.SETTINGS_FILE = path.join(TMP, 'settings.json');

const lists = require('../src/lists');
const watchlist = require('../src/watchlist');
const library = require('../src/library');
const settings = require('../src/settings');
const listwatcher = require('../src/listwatcher');

let entries = [];
lists.isConfigured = () => true;
lists.sources = () => [{ id: 'fake', label: 'Fake List', tag: 'Fake', configured: true, fetch: async () => entries }];
library.ownsBook = () => false;
const book = (n) => ({ title: `Book Number ${n}`, author: `Writer${n} Smith${String.fromCharCode(97 + n)}` });

test('first pull seeds a baseline; later new entrants are queued, not watched', async () => {
  entries = [book(1), book(2)];
  await listwatcher.run({ force: true });
  assert.equal(lists.listPending().length, 0);

  entries = [book(1), book(2), book(3), book(4)];
  const summary = await listwatcher.run({ force: true });
  assert.equal(summary.pending.length, 2);
  assert.equal(lists.listPending().length, 2);
  assert.equal(watchlist.readAll().length, 0, 'nothing is watched before approval');
});

test('re-running does not re-queue held entrants', async () => {
  const summary = await listwatcher.run({ force: true });
  assert.equal(summary.pending.length, 0);
  assert.equal(lists.listPending().length, 2);
});

test('approve creates a list-origin watch; deny is remembered and never re-queued', async () => {
  const [a, b] = lists.listPending();
  const out = listwatcher.decidePending('approve', [a.key]);
  assert.deepEqual(out.approved, [a.title]);
  const w = watchlist.readAll();
  assert.equal(w.length, 1);
  assert.equal(w[0].source, 'list');
  assert.ok(w[0].tags.includes('New release'));

  assert.deepEqual(listwatcher.decidePending('deny', [b.key]).denied, [b.title]);
  assert.equal(lists.listPending().length, 0);
  assert.equal(watchlist.readAll().length, 1);

  // Dropped off then back on the list: still not re-queued.
  entries = [book(1), book(2)];
  await listwatcher.run({ force: true });
  entries = [book(1), book(2), book(3), book(4)];
  const again = await listwatcher.run({ force: true });
  assert.equal(again.pending.length, 0);
});

test('deciding an unknown/already-decided key is a no-op', () => {
  const out = listwatcher.decidePending('approve', ['nope|nobody']);
  assert.deepEqual(out, { approved: [], denied: [], owned: [], errors: [] });
});

test('approving a book acquired meanwhile resolves as owned, no watch', async () => {
  entries = [book(1), book(2), book(3), book(4), book(5)];
  await listwatcher.run({ force: true });
  const [p] = lists.listPending();
  library.ownsBook = () => true;
  const out = listwatcher.decidePending('approve', [p.key]);
  library.ownsBook = () => false;
  assert.deepEqual(out.owned, [p.title]);
  assert.equal(watchlist.readAll().length, 1);
});

test('weekly cap: overflow is deferred (not seen) and retried once budget frees', async () => {
  settings.setListMaxPerWeek(3);
  // Already queued this week: book 3,4 (earlier), 5 → intake = 3 → full.
  entries = [book(1), book(2), book(3), book(4), book(5), book(6), book(7)];
  const full = await listwatcher.run({ force: true });
  assert.equal(full.pending.length, 0);
  assert.equal(full.skipped.length, 2);

  // Age the ledger past a week: budget frees and the deferred entrants queue.
  const st = lists.readState();
  st.intake = st.intake.map(() => new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString());
  lists.writeState(st);
  const next = await listwatcher.run({ force: true });
  assert.equal(next.pending.length, 2);
});
