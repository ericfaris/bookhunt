'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  titleCase,
  normalizeEntry,
  entryKey,
  newEntrants,
  expiredListWatches,
} = require('../src/lists');
const { buildDigest } = require('../src/listwatcher');
const { clampListHours, MIN_LIST_HOURS, MAX_LIST_HOURS, DEFAULT_LIST_HOURS } = require('../src/settings');

// --- titleCase (NYT delivers ALL-CAPS titles) --------------------------------

test('titleCase: converts NYT all-caps to natural casing', () => {
  assert.equal(titleCase('THEO OF GOLDEN'), 'Theo of Golden');
  assert.equal(titleCase('TOMORROW, AND TOMORROW, AND TOMORROW'), 'Tomorrow, and Tomorrow, and Tomorrow');
});

test('titleCase: first and last words are always capitalized, even small words', () => {
  assert.equal(titleCase('THE DEAD ROMANTICS'), 'The Dead Romantics');
  assert.equal(titleCase('SOMETHING TO LIVE FOR'), 'Something to Live For');
});

test('titleCase: handles hyphens and apostrophes', () => {
  assert.equal(titleCase("THE HITCHHIKER'S GUIDE"), "The Hitchhiker's Guide");
  assert.equal(titleCase('MOTHER-DAUGHTER MURDER NIGHT'), 'Mother-Daughter Murder Night');
});

// --- normalizeEntry -----------------------------------------------------------

test('normalizeEntry: maps an NYT book row to {title, author}', () => {
  assert.deepEqual(
    normalizeEntry({ title: 'PROJECT HAIL MARY', author: 'Andy Weir', rank: 1 }),
    { title: 'Project Hail Mary', author: 'Andy Weir' }
  );
});

test('normalizeEntry: junk rows (no title) become null', () => {
  assert.equal(normalizeEntry({ author: 'Nobody' }), null);
  assert.equal(normalizeEntry(null), null);
});

// --- diff ----------------------------------------------------------------------

const week1 = [
  { title: 'Theo of Golden', author: 'Allen Levi' },
  { title: 'Whistler', author: 'Ann Patchett' },
];
const week2 = [
  { title: 'Theo of Golden', author: 'Allen Levi' },
  { title: 'Brand New Book', author: 'Fresh Author' },
];

test('newEntrants: only books absent from the previous snapshot', () => {
  const out = newEntrants(week1.map(entryKey), week2);
  assert.deepEqual(out, [{ title: 'Brand New Book', author: 'Fresh Author' }]);
});

test('newEntrants: unchanged list yields nothing', () => {
  assert.deepEqual(newEntrants(week1.map(entryKey), week1), []);
});

test('newEntrants: empty previous snapshot treats everything as new', () => {
  assert.equal(newEntrants([], week1).length, 2);
});

test('entryKey: case-insensitive identity', () => {
  const e = { title: 'Theo of Golden', author: 'Allen Levi' };
  assert.equal(entryKey(e), entryKey({ title: 'THEO OF GOLDEN', author: 'allen levi' }));
});

// The dedupe the radar lives on: the same book spelled differently across
// sources must resolve to one identity.
test('entryKey: cross-source spellings of the same book agree', () => {
  const nytStyle = { title: 'Whistler', author: 'Ann Patchett' };
  assert.equal(entryKey({ title: 'Whistler: A Novel', author: 'Ann Patchett' }), entryKey(nytStyle));
  assert.equal(entryKey({ title: 'Whistler (Deluxe Edition)', author: 'Patchett, Ann' }), entryKey(nytStyle));
  assert.equal(entryKey({ title: 'Whistler', author: 'Ann Patchett and Someone Else' }), entryKey(nytStyle));
  assert.notEqual(entryKey({ title: 'Whistler', author: 'Someone Different' }), entryKey(nytStyle));
});

test('entryKey: folds diacritics and punctuation', () => {
  assert.equal(
    entryKey({ title: 'Beartown!', author: 'Fredrik Backman' }),
    entryKey({ title: 'Beartöwn', author: 'fredrik BACKMAN' })
  );
});

// --- cleanTitle / authorLastName ---------------------------------------------

test('cleanTitle: strips subtitles and series parentheticals', () => {
  const { cleanTitle } = require('../src/lists');
  assert.equal(cleanTitle('The Calamity Club: A Novel'), 'The Calamity Club');
  assert.equal(cleanTitle('Tempting Venom: An Enemies to Lovers MM Hockey Romance (Vipers Book 3)'), 'Tempting Venom');
  assert.equal(cleanTitle('The Exquisite Torment of Loving Your Enemy (Dearly Beloathed, #2)'), 'The Exquisite Torment of Loving Your Enemy');
  assert.equal(cleanTitle('Whistler'), 'Whistler');
});

// Regression: Goodreads lists franchise continuations as "Vince Flynn: <title>"
// (written by Don Bentley); keeping the part before the colon watched for a
// book called "Vince Flynn".
test('cleanTitle: a franchise-brand prefix yields the real title, not the brand', () => {
  const { cleanTitle } = require('../src/lists');
  assert.equal(cleanTitle('Vince Flynn: Kill Order (Mitch Rapp, #25)'), 'Kill Order');
  assert.equal(cleanTitle("Tom Clancy's: Act of Defiance"), 'Act of Defiance');
  assert.equal(cleanTitle('Clive Cussler: The Heist: A Fargo Adventure'), 'The Heist');
  assert.equal(cleanTitle('VINCE FLYNN: CODE RED'), 'CODE RED');
  // A brand with nothing after the colon keeps the brand rather than ''.
  assert.equal(cleanTitle('Vince Flynn:'), 'Vince Flynn');
  // Ordinary subtitles are untouched.
  assert.equal(cleanTitle('Atomic Habits: An Easy & Proven Way to Build Good Habits'), 'Atomic Habits');
  assert.equal(cleanTitle('Project Hail Mary: A Novel'), 'Project Hail Mary');
});

test('entryKey: a brand-prefixed title dedupes with the plain title', () => {
  const { entryKey } = require('../src/listsources/util');
  assert.equal(
    entryKey({ title: 'Vince Flynn: Kill Order', author: 'Don Bentley' }),
    entryKey({ title: 'KILL ORDER', author: 'Don Bentley' })
  );
});

test('authorLastName: collaborations, suffixes, and Last-First order', () => {
  const { authorLastName } = require('../src/lists');
  assert.equal(authorLastName('Ann Patchett'), 'patchett');
  assert.equal(authorLastName('Patchett, Ann'), 'patchett');
  assert.equal(authorLastName('James Patterson and Bill Clinton'), 'patterson');
  assert.equal(authorLastName('Sammy Davis Jr.'), 'davis');
  assert.equal(authorLastName(''), '');
});

// --- source parsers (fixtures) --------------------------------------------------

// A tooltip's escaped-HTML argument, in the exact `\"`/`\/`/`\n` escaped form
// the live Goodreads page emits inside new Tip($('bookCover…'), "…"). String.raw
// keeps the backslashes literal so the fixture mirrors real page bytes rather
// than a hand-unescaped paraphrase.
function tipBlock(cover, inner) {
  return `new Tip($('bookCover${cover}'), "${inner}", { hook: { target: 'topleft' }, className: 'coverTip' });`;
}

test('goodreads.parse: extracts title/author from Tip tooltip blocks', () => {
  const { parse } = require('../src/listsources/goodreads');
  const html =
    // normal entry
    tipBlock('1_11', String.raw`\n  <h2><a class=\"readable bookTitle\" href=\"https:\/\/www.goodreads.com\/book\/show\/1-the-divorce\">The Divorce<\/a><\/h2>\n  <div>\n    by <a class=\"authorName\" href=\"\/author\/show\/7.Freida_McFadden\">Freida McFadden<\/a><span title=\"Goodreads Author!\">*<\/span>\n  <\/div>`) +
    '\n' +
    // author padded with internal whitespace runs — cleanAuthor must collapse them
    tipBlock('2_22', String.raw`\n  <h2><a class=\"readable bookTitle\" href=\"\/book\/show\/2-the-berry-pickers\">The Berry Pickers<\/a><\/h2>\n  <div>\n    by <a class=\"authorName\" href=\"\/author\/show\/29.Amanda_Peters\">Amanda    Peters<\/a>\n  <\/div>`) +
    '\n' +
    // HTML entity + escaped quote in the title, plus a subtitle after ':' —
    // exercises the escape-aware capture (a naive "([^"]*)" would truncate at \")
    // and the decodeEntities → cleanTitle pipeline (subtitle stripped).
    tipBlock('3_33', String.raw`\n  <h2><a class=\"readable bookTitle\" href=\"\/book\/show\/3-grand-estate\">The \"Grand\" Estate &amp; Garden: A Novel<\/a><\/h2>\n  <div>\n    by <a class=\"authorName\" href=\"\/author\/show\/5.Emily_Henry\">Emily Henry<\/a>\n  <\/div>`);
  assert.deepEqual(parse(html), [
    { title: 'The Divorce', author: 'Freida McFadden' },
    { title: 'The Berry Pickers', author: 'Amanda Peters' },
    { title: 'The "Grand" Estate & Garden', author: 'Emily Henry' },
  ]);
});

test('goodreads.parse: multi-author byline takes the first authorName anchor', () => {
  const { parse } = require('../src/listsources/goodreads');
  const html = tipBlock('4_44', String.raw`\n  <h2><a class=\"readable bookTitle\" href=\"\/book\/show\/4-co\">Co Authored<\/a><\/h2>\n  <div>\n    by <a class=\"authorName\" href=\"\/author\/show\/1.James_Patterson\">James Patterson<\/a>, <a class=\"authorName\" href=\"\/author\/show\/2.Bill_Clinton\">Bill Clinton<\/a>\n  <\/div>`);
  assert.deepEqual(parse(html), [{ title: 'Co Authored', author: 'James Patterson' }]);
});

test('goodreads.parse: a page with no Tip blocks yields zero entries (fetch turns that into an error)', () => {
  const { parse } = require('../src/listsources/goodreads');
  assert.deepEqual(parse('<html><body>bot check</body></html>'), []);
});

test('goodreads.fetchGenrePage: rejects on non-OK and on 0-book parse, resolves on a valid body', async () => {
  const goodreads = require('../src/listsources/goodreads');
  const savedFetch = global.fetch;
  const validBody = tipBlock('9_99', String.raw`<h2><a class=\"readable bookTitle\" href=\"\/book\/show\/9-x\">Real Book<\/a><\/h2><div>by <a class=\"authorName\" href=\"\/author\/show\/9.A_Author\">A Author<\/a><\/div>`);
  try {
    global.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
    await assert.rejects(goodreads.sources()[0].fetch(), /responded 503/);

    global.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>no tips here</html>' });
    await assert.rejects(goodreads.sources()[0].fetch(), /parsed to 0 books/);

    global.fetch = async () => ({ ok: true, status: 200, text: async () => validBody });
    assert.deepEqual(await goodreads.sources()[0].fetch(), [{ title: 'Real Book', author: 'A Author' }]);
  } finally {
    global.fetch = savedFetch;
  }
});

test('goodreads.sources: only the Most Read page, with the expected id/tag', () => {
  const { sources } = require('../src/listsources/goodreads');
  const s = sources();
  assert.equal(s.length, 1);
  // Regression guard: the Goodreads New Releases page was removed on request
  // (2026-11-08) and must not come back by accident.
  assert.deepEqual(s.map((x) => x.id), ['goodreads-most-read-adult-fiction']);
  for (const x of s) {
    assert.equal(x.tag, 'Goodreads Adult Fiction');
    assert.equal(x.configured, true);
    assert.equal(typeof x.fetch, 'function');
  }
});

// --- state migration (v1 → v2) ---------------------------------------------------

test('migrateState: v1 key-array snapshots and seen map survive the key-scheme change', () => {
  const { migrateState } = require('../src/lists');
  const v1 = {
    snapshots: { 'hardcover-fiction': { pulledAt: 'T', keys: ['theo of golden|allen levi'] } },
    seen: { 'theo of golden|allen levi': { at: 'T', disposition: 'watching' } },
    pendingEvents: [],
    lastRunAt: 'T',
  };
  const v2 = migrateState(v1);
  assert.equal(v2.v, 2);
  const entries = v2.snapshots['hardcover-fiction'].entries;
  assert.deepEqual(entries, [{ title: 'theo of golden', author: 'allen levi' }]);
  // The migrated snapshot must key identically to a fresh pull of the same book,
  // or migration itself would flood the watchlist with "new" entrants.
  assert.equal(entryKey(entries[0]), entryKey({ title: 'Theo of Golden', author: 'Allen Levi' }));
  assert.ok(v2.seen[entryKey({ title: 'Theo of Golden', author: 'Allen Levi' })]);
  assert.equal(migrateState(v2), v2, 'already-migrated state passes through');
});

// --- expiry ---------------------------------------------------------------------

test('expiredListWatches: only ACTIVE list-origin watches past max age', () => {
  const now = Date.parse('2026-07-04T00:00:00Z');
  const old = new Date(now - 60 * 24 * 3600 * 1000).toISOString(); // 60 days
  const fresh = new Date(now - 5 * 24 * 3600 * 1000).toISOString();
  const watches = [
    { id: 'a', status: 'active', source: 'list', createdAt: old },
    { id: 'b', status: 'active', source: 'list', createdAt: fresh },
    { id: 'c', status: 'fulfilled', source: 'list', createdAt: old },
    { id: 'd', status: 'active', createdAt: old }, // hand-added — never expires
  ];
  assert.deepEqual(expiredListWatches(watches, now).map((w) => w.id), ['a']);
});

test('expiredListWatches: a resumed watch ages from resumedAt, not createdAt', () => {
  const now = Date.parse('2026-10-23T12:00:00Z');
  const day = 24 * 3600 * 1000;
  const old = new Date(now - 90 * day).toISOString();
  const watches = [
    { id: 'resumed', status: 'active', source: 'list', createdAt: old, resumedAt: new Date(now - day).toISOString() },
    { id: 'resumedLongAgo', status: 'active', source: 'list', createdAt: old, resumedAt: new Date(now - 60 * day).toISOString() },
    { id: 'junkResume', status: 'active', source: 'list', createdAt: old, resumedAt: 'garbage' },
  ];
  assert.deepEqual(expiredListWatches(watches, now).map((w) => w.id), ['resumedLongAgo', 'junkResume']);
});

// --- digest ---------------------------------------------------------------------

test('buildDigest: null when there is nothing to say (quiet week = no email)', () => {
  assert.equal(buildDigest([]), null);
  assert.equal(buildDigest(null), null);
});

test('buildDigest: sections and counts reflect the events', () => {
  const msg = buildDigest([
    { type: 'added', title: 'Theo of Golden', author: 'Allen Levi' },
    { type: 'watching', title: 'Brand New Book', author: 'Fresh Author', list: 'NYT Hardcover Fiction' },
    { type: 'unverified', title: 'Fuzzy File', author: '' },
    { type: 'expired', title: 'Never Showed', author: 'Ghost Writer' },
  ]);
  assert.match(msg.subject, /1 added/);
  assert.match(msg.subject, /1 now watched/);
  assert.match(msg.text, /Added to your Library[\s\S]*Theo of Golden — Allen Levi/);
  assert.match(msg.text, /Now watching[\s\S]*Brand New Book — Fresh Author \(NYT Hardcover Fiction\)/);
  assert.match(msg.text, /couldn.t verify[\s\S]*Fuzzy File/);
  assert.match(msg.text, /Stopped watching[\s\S]*Never Showed/);
  // added/watching render as cover rows (title + author·list), the rest as lists
  assert.match(msg.html, /Theo of Golden<\/p>[\s\S]*?Allen Levi/);
  assert.match(msg.html, /Fresh Author · NYT Hardcover Fiction/);
  assert.match(msg.html, /<li>Never Showed — Ghost Writer<\/li>/);
});

test('buildDigest: a fetched cover buffer becomes an inline CID image + attachment', () => {
  const msg = buildDigest([
    { type: 'added', title: 'With Cover', author: 'A', coverBuffer: Buffer.from('jpeg-bytes') },
    { type: 'watching', title: 'No Cover', author: 'B', list: 'L' },
  ]);
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].content, msg.attachments[0].content); // present
  assert.ok(Buffer.isBuffer(msg.attachments[0].content));
  assert.match(msg.html, new RegExp(`cid:${msg.attachments[0].cid}`));
  assert.match(msg.html, /📖/); // the coverless book gets the placeholder
});

test('buildDigest: a cover URL with no buffer (fetch failed) falls back to the placeholder', () => {
  const msg = buildDigest([
    { type: 'added', title: 'Dead Cover', author: 'A', cover: 'https://covers.example/c.jpg' },
  ]);
  assert.equal(msg.attachments.length, 0);
  assert.match(msg.html, /📖/);
});

test('buildDigest: escapes HTML in titles', () => {
  const msg = buildDigest([{ type: 'added', title: 'Cat<script>alert(1)</script>', author: '' }]);
  assert.ok(!msg.html.includes('<script>'));
  assert.ok(msg.html.includes('&lt;script&gt;'));
});

// --- politeness floor for list-origin watches ------------------------------------

test('dueWatchesMixed: list watches respect the floor even on a tight user cadence', () => {
  const { dueWatchesMixed } = require('../src/watchlist');
  const now = Date.parse('2026-07-04T12:00:00Z');
  const twoHoursAgo = new Date(now - 2 * 3600 * 1000).toISOString();
  const twoDaysAgo = new Date(now - 48 * 3600 * 1000).toISOString();
  const watches = [
    { id: 'hand', status: 'active', lastCheckedAt: twoHoursAgo },
    { id: 'list-recent', status: 'active', source: 'list', lastCheckedAt: twoHoursAgo },
    { id: 'list-stale', status: 'active', source: 'list', lastCheckedAt: twoDaysAgo },
  ];
  // User cadence: 15 minutes. Hand watch is due; the recently-checked list
  // watch is NOT (24h floor); the stale list watch is.
  const due = dueWatchesMixed(watches, now, 15 * 60000, 24 * 3600 * 1000);
  assert.deepEqual(due.map((w) => w.id), ['list-stale', 'hand']);
});

test('dueWatchesMixed: a never-checked list watch is immediately due', () => {
  const { dueWatchesMixed } = require('../src/watchlist');
  const watches = [{ id: 'new', status: 'active', source: 'list', lastCheckedAt: null }];
  const due = dueWatchesMixed(watches, Date.now(), 15 * 60000, 24 * 3600 * 1000);
  assert.deepEqual(due.map((w) => w.id), ['new']);
});

// --- settings clamp ---------------------------------------------------------------

test('clampListHours: clamps to bounds and falls back on junk', () => {
  assert.equal(clampListHours(0), MIN_LIST_HOURS);
  assert.equal(clampListHours(10000), MAX_LIST_HOURS);
  assert.equal(clampListHours('nope'), DEFAULT_LIST_HOURS);
  assert.equal(clampListHours(24), 24);
});

// --- source priority (spend the per-pull intake budget on the best lists first) ---

test('sources: ordered NYT → Goodreads Most Read, no Goodreads New Releases', () => {
  const { sources } = require('../src/lists');
  const ids = sources().map((s) => s.id);
  assert.ok(!ids.includes('goodreads-new-releases-adult-fiction'), 'New Releases source is removed');
  const mr = ids.indexOf('goodreads-most-read-adult-fiction');
  assert.ok(mr > 0, 'Most Read is registered');
  // Every NYT source (priority 1) precedes the Goodreads page.
  const lastNyt = ids.reduce((acc, id, i) => (id.startsWith('goodreads-') ? acc : i), -1);
  assert.ok(lastNyt < mr, 'NYT sources come before Goodreads');
});

// --- classifyEntrant (the radar intake gate) --------------------------------------

test('classifyEntrant: an owned book is never watched, whatever the counters', () => {
  const { classifyEntrant } = require('../src/listwatcher');
  assert.equal(
    classifyEntrant({ owned: true, activeCount: 0, maxActive: 40, watchedThisRun: 0, maxPerRun: 10 }),
    'owned'
  );
});

test('classifyEntrant: a full standing pool hard-stops (skip-full) before the per-run budget', () => {
  const { classifyEntrant } = require('../src/listwatcher');
  assert.equal(
    classifyEntrant({ owned: false, activeCount: 40, maxActive: 40, watchedThisRun: 0, maxPerRun: 10 }),
    'skip-full'
  );
});

test('classifyEntrant: a spent per-pull budget defers (retried next pull), not skip-full', () => {
  const { classifyEntrant } = require('../src/listwatcher');
  assert.equal(
    classifyEntrant({ owned: false, activeCount: 5, maxActive: 40, watchedThisRun: 10, maxPerRun: 10 }),
    'defer'
  );
});

test('classifyEntrant: room in both budgets → watch', () => {
  const { classifyEntrant } = require('../src/listwatcher');
  assert.equal(
    classifyEntrant({ owned: false, activeCount: 5, maxActive: 40, watchedThisRun: 3, maxPerRun: 10 }),
    'watch'
  );
});

test('buildDigest: skipped section shows the per-title reason note', () => {
  const msg = buildDigest([
    { type: 'skipped', title: 'Flooded Book', author: 'A', list: 'Goodreads Most Read (Adult Fiction)', note: 'daily intake limit reached' },
  ]);
  assert.ok(msg.text.includes('daily intake limit reached'));
  assert.ok(msg.html.includes('daily intake limit reached'));
});

// --- Most Read backfill removed (2026-10-16) ----------------------------------
// The one-time backfill finished in Aug 2026 and was removed: no route, no
// Settings control, no radar drain step, no digest section.

test('backfill removed: no exports, no Settings button, no digest section', () => {
  const lists = require('../src/lists');
  const lw = require('../src/listwatcher');
  for (const k of ['BACKFILL_TAG', 'defaultBackfill', 'buildBackfillQueue']) assert.equal(lists[k], undefined, k);
  for (const k of ['drainBackfill', 'backfillDrawCount', 'classifyBackfillEntry']) assert.equal(lw[k], undefined, k);
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(!html.includes('setBackfillRun') && !js.includes('/api/lists/backfill'), 'UI control gone');
  // A leftover "backfill-done" event in old state renders nothing.
  const msg = buildDigest([{ type: 'backfill-done', count: 88 }]);
  assert.ok(!msg || !String(msg.html).includes('Backfill complete'));
});

// --- approval holding area ---------------------------------------------------

test('intakeInWindow / pruneIntake: only the rolling week counts', () => {
  const lists = require('../src/lists');
  const now = Date.parse('2026-12-13T12:00:00Z');
  const day = 24 * 3600 * 1000;
  const intake = [new Date(now - 8 * day).toISOString(), new Date(now - 6 * day).toISOString(), new Date(now - 1000).toISOString()];
  assert.equal(lists.intakeInWindow(intake, now), 2);
  assert.equal(lists.pruneIntake(intake, now).length, 2);
});

test('settings: weekly cap defaults to 20 and clamps', () => {
  const settings = require('../src/settings');
  assert.equal(settings.DEFAULT_LIST_PER_WEEK, 20);
  assert.equal(settings.clampListPerWeek('junk'), 20);
  assert.equal(settings.clampListPerWeek(0), settings.MIN_LIST_PER_WEEK);
  assert.equal(settings.clampListPerWeek(9999), settings.MAX_LIST_PER_WEEK);
});

test('buildDigest: pending entrants get an "Awaiting your approval" section + subject', () => {
  const msg = buildDigest([{ type: 'pending', title: 'Held Book', author: 'A', list: 'NYT' }]);
  assert.ok(msg.subject.includes('1 awaiting approval'));
  assert.ok(msg.text.includes('Awaiting your approval'));
});

test('buildDigest: pending entrants carry a deep link to the Watchlist approval queue', () => {
  const { APPROVAL_URL } = require('../src/listwatcher');
  assert.ok(APPROVAL_URL.endsWith('/#/watchlist'));
  const msg = buildDigest([{ type: 'pending', title: 'Held Book', author: 'A', list: 'NYT' }]);
  assert.ok(msg.text.includes(APPROVAL_URL));
  assert.ok(msg.html.includes(`href="${APPROVAL_URL}"`));
  const none = buildDigest([{ type: 'added', title: 'X', author: 'A' }]);
  assert.ok(!none.html.includes(APPROVAL_URL));
});
