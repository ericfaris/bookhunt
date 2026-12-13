'use strict';

// Scheduler for the new-release list radar (issue #33). On its cadence it
// pulls each NYT list, seeds a baseline on the first ever pull (silently — no
// 60-book dump), and puts week-over-week NEW entrants into an approval HOLDING
// AREA (lists.json `pending`). Nothing is watched or downloaded until the
// operator approves it (decidePending); approval creates the watchlist watch
// (source: 'list'). The existing watcher then acquires it autonomously —
// verified download → Library, tagged — one per tick, so acquisition politeness
// is inherited rather than reimplemented. Denied entrants are remembered
// (seen) and never re-queued.
//
// Digesting: everything noteworthy (now watching / added to Library / found but
// unverified / expired) is queued as an event in lists.json; each run drains
// the queue into ONE digest email to the operator. Quiet week → no email.

const lists = require('./lists');
const watchlist = require('./watchlist');
const library = require('./library');
const settings = require('./settings');
const smtp = require('./smtp');
const { escapeHtml, emailShell, ctaRow, NAVY, MUTED } = require('./notify/emailkit');
const coverstore = require('./coverstore');

// Deep link into the admin PWA's Watchlist page (the approval queue). Opens in
// the installed app on a phone when link-capturing is on, else in the browser.
const APPROVAL_URL = `${(process.env.PUBLIC_BASE_URL || 'https://bookhunt.mooseflip.com').replace(/\/+$/, '')}/#/watchlist`;

const TICK_MS = Number(process.env.LISTS_TICK_MS) || 3600000; // hourly wake; runs when the pull is due

function operatorEmail() {
  return smtp.operatorEmail(['LISTS_ALERT_EMAIL', 'WATCH_ALERT_EMAIL']);
}

/**
 * PURE: decide what to do with one not-yet-seen new entrant, given the current
 * counters (`watchedThisRun`/`maxPerRun` are the rolling-week intake so far and
 * the weekly cap). Ordering is the contract:
 *   'owned'     — already on the shelf; never queue (checked first).
 *   'skip-full' — standing pool is at the ceiling; hard stop (marked seen, not
 *                 retried). The radar passes an infinite ceiling now that a
 *                 human approves each book; kept for the pure contract.
 *   'defer'     — the weekly intake budget is spent; skip WITHOUT marking seen
 *                 so the entrant is retried on the next pull.
 *   'watch'     — queue it for approval.
 */
function classifyEntrant({ owned, activeCount, maxActive, watchedThisRun, maxPerRun }) {
  if (owned) return 'owned';
  if (activeCount >= maxActive) return 'skip-full';
  if (watchedThisRun >= maxPerRun) return 'defer';
  return 'watch';
}

/**
 * One full radar run: pull lists → diff → enqueue watches → expire stale
 * watches → send the digest. Returns a summary for the API/UI. Never throws
 * for per-list failures (a broken source shouldn't kill the others).
 */
async function run({ force = false } = {}) {
  if (!lists.isConfigured()) return { skipped: 'NYT_API_KEY not set' };
  if (!settings.getListsEnabled()) return { skipped: 'disabled in Settings' };

  const state = lists.readState();
  const due = force || !state.lastRunAt ||
    Date.now() - Date.parse(state.lastRunAt) >= settings.getListPullIntervalMs();
  if (!due) return { skipped: 'not due yet' };

  const summary = { pulled: [], seeded: [], pending: [], watching: [], owned: [], skipped: [], expired: [], errors: [] };

  // Weekly intake cap: bound how many entrants are queued for approval in any
  // rolling 7 days so a churny Goodreads reshuffle can't flood the queue.
  // Overflow is recorded as 'skipped' (with reason) but NOT marked seen, so it's
  // re-evaluated next pull.
  const maxPerWeek = settings.getListMaxPerWeek();
  state.intake = lists.pruneIntake(state.intake);
  let queuedThisWeek = lists.intakeInWindow(state.intake);

  for (const source of lists.sources()) {
    if (!source.configured) continue;
    let entries;
    try {
      entries = await source.fetch();
    } catch (err) {
      console.warn('[lists] pull failed for %s: %s', source.id, err.message);
      summary.errors.push({ list: source.label, error: err.message });
      continue; // keep the old snapshot so nothing is treated as "new" next time
    }
    summary.pulled.push({ list: source.label, count: entries.length });

    const prev = state.snapshots[source.id];
    if (!prev) {
      // First ever pull of this source: baseline only. Acting on it would dump
      // the whole current list into the watchlist at once.
      summary.seeded.push(source.label);
    } else {
      const prevKeys = (prev.entries || []).map(lists.entryKey);
      // Entries deferred by the per-pull intake cap this run — excluded from the
      // snapshot below so they count as new entrants again next pull.
      const deferredKeys = new Set();
      for (const entry of lists.newEntrants(prevKeys, entries)) {
        const key = lists.entryKey(entry);
        // The seen map is updated as we go, so a book surfacing on several
        // sources in the SAME run is still processed exactly once.
        if (state.seen[key]) continue;
        const decision = classifyEntrant({
          owned: library.ownsBook(entry),
          activeCount: 0,
          maxActive: Infinity,
          watchedThisRun: queuedThisWeek,
          maxPerRun: maxPerWeek,
        });
        if (decision === 'owned') {
          state.seen[key] = { at: new Date().toISOString(), list: source.label, disposition: 'owned' };
          summary.owned.push(entry.title);
          continue;
        }
        if (decision === 'defer') {
          // Weekly intake budget spent. DON'T mark seen and DON'T let the snapshot
          // swallow it (deferredKeys, below) — so it re-surfaces as a new entrant
          // on the next pull and gets another shot at a slot.
          deferredKeys.add(key);
          // No digest event: it would repeat on every pull until a slot frees up.
          summary.skipped.push(entry.title);
          continue;
        }
        // Hold for approval — no watch, no download until the operator says so.
        const now = new Date().toISOString();
        state.pending[key] = {
          key, title: entry.title, author: entry.author || '',
          list: source.label, tag: source.tag, queuedAt: now,
        };
        state.intake.push(now);
        queuedThisWeek++;
        state.seen[key] = { at: now, list: source.label, disposition: 'pending' };
        state.pendingEvents.push({
          at: now, type: 'pending',
          title: entry.title, author: entry.author, list: source.label,
        });
        summary.pending.push(entry.title);
      }
      // Persist the pull, but drop the entries we deferred so they re-surface as
      // new entrants next pull (see deferredKeys / the per-pull intake cap).
      state.snapshots[source.id] = {
        pulledAt: new Date().toISOString(),
        entries: deferredKeys.size ? entries.filter((e) => !deferredKeys.has(lists.entryKey(e))) : entries,
      };
      continue;
    }
    state.snapshots[source.id] = { pulledAt: new Date().toISOString(), entries };
  }

  // Expire list watches that never matched.
  for (const w of lists.expiredListWatches(watchlist.readAll(), Date.now())) {
    watchlist.update(w.id, { status: 'expired' });
    state.pendingEvents.push({
      at: new Date().toISOString(), type: 'expired',
      title: w.title, author: w.author, list: w.listLabel || '',
    });
    summary.expired.push(w.title);
  }

  state.lastRunAt = new Date().toISOString();
  lists.writeState(state);

  try {
    summary.digested = await sendDigest();
  } catch (err) {
    console.warn('[lists] digest failed: %s', err.message);
    summary.errors.push({ list: 'digest', error: err.message });
  }

  console.log(
    '[lists] run done — %d queued for approval, %d owned, %d skipped, %d expired, digest %s',
    summary.pending.length, summary.owned.length, summary.skipped.length, summary.expired.length,
    summary.digested ? 'sent' : 'not sent'
  );
  return summary;
}

// --- approval holding area ----------------------------------------------------

/**
 * Approve or deny held entrants. Approve → create the list-origin watch (the
 * watcher then acquires it); deny → remember it as denied so it's never
 * re-queued. Unknown keys are ignored (idempotent under double-clicks).
 * Returns { approved, denied, owned, errors } title lists.
 */
function decidePending(action, keys) {
  const state = lists.readState();
  const out = { approved: [], denied: [], owned: [], errors: [] };
  const now = new Date().toISOString();
  for (const key of keys) {
    const item = state.pending[key];
    if (!item) continue;
    if (action === 'deny') {
      state.seen[key] = { at: now, list: item.list, disposition: 'denied' };
      out.denied.push(item.title);
    } else if (library.ownsBook(item)) {
      state.seen[key] = { at: now, list: item.list, disposition: 'owned' };
      out.owned.push(item.title);
    } else {
      try {
        const watch = watchlist.add({ title: item.title, author: item.author, sort: 'newest' });
        watchlist.update(watch.id, {
          source: 'list',
          listLabel: item.list,
          tags: [...lists.LIST_TAGS, item.tag].filter(Boolean),
        });
        state.seen[key] = { at: now, list: item.list, disposition: 'watching' };
        out.approved.push(item.title);
      } catch (err) {
        // Leave it in the queue so the operator can retry.
        out.errors.push({ title: item.title, error: err.message });
        continue;
      }
    }
    delete state.pending[key];
  }
  lists.writeState(state);
  return out;
}

// --- digest email ------------------------------------------------------------

const SECTIONS = [
  { type: 'pending', head: 'Awaiting your approval', line: (e) => `${e.title}${e.author ? ' — ' + e.author : ''} (${e.list})` },
  { type: 'added', head: 'Added to your Library', line: (e) => `${e.title}${e.author ? ' — ' + e.author : ''}` },
  { type: 'watching', head: 'Now watching — not yet available on Mobilism', line: (e) => `${e.title}${e.author ? ' — ' + e.author : ''} (${e.list})` },
  { type: 'unverified', head: 'Found but couldn’t verify — not added', line: (e) => `${e.title}${e.author ? ' — ' + e.author : ''}` },
  { type: 'expired', head: 'Stopped watching — never became available', line: (e) => `${e.title}${e.author ? ' — ' + e.author : ''}` },
  { type: 'skipped', head: 'Skipped', line: (e) => `${e.title}${e.author ? ' — ' + e.author : ''} (${e.list}${e.note ? ' · ' + e.note : ''})` },
];

// Sections whose books get a cover thumbnail (the interesting ones); the
// housekeeping sections (unverified/expired/skipped) stay as plain lists.
const COVER_SECTIONS = new Set(['pending', 'added', 'watching']);

/** PURE: pending events → { subject, text, html, attachments } (null when
 *  nothing to say). Events may carry a `coverBuffer` (see sendDigest, which
 *  downloads it) — covers ride as inline CID images so they render even when
 *  a client blocks remote images, matching the reader emails. No cover buffer
 *  falls back to the placeholder, same as a lookup miss. */
function buildDigest(events) {
  const byType = (t) => (events || []).filter((e) => e.type === t);
  if (!events || !events.length) return null;
  const added = byType('added').length;
  const watching = byType('watching').length;
  const pending = byType('pending').length;

  const bits = [];
  if (pending) bits.push(`${pending} awaiting approval`);
  if (added) bits.push(`${added} added`);
  if (watching) bits.push(`${watching} now watched`);
  const subject = `BookHunt new releases — ${bits.length ? bits.join(', ') : 'activity summary'}`;

  const textParts = [];
  const bodyRows = [];
  if (pending) {
    textParts.push(`Review and approve: ${APPROVAL_URL}`);
    bodyRows.push(ctaRow(APPROVAL_URL, `Review ${pending} book${pending === 1 ? '' : 's'}`));
  }
  const attachments = [];
  for (const s of SECTIONS) {
    const evs = byType(s.type);
    if (!evs.length) continue;
    textParts.push(`${s.head}\n${evs.map((e) => `  • ${s.line(e)}`).join('\n')}`);
    const head = `<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:${NAVY}">${s.head}</p>`;
    if (COVER_SECTIONS.has(s.type)) {
      const rows = evs.map((e) => {
        let coverCell;
        if (e.coverBuffer) {
          const cid = `cover${attachments.length}@radar`;
          attachments.push({ filename: `cover${attachments.length}.jpg`, content: e.coverBuffer, cid });
          coverCell = `<img src="cid:${cid}" alt="" width="54"
            style="width:54px;height:auto;display:block;border-radius:7px;box-shadow:0 3px 10px rgba(0,0,0,0.18)">`;
        } else {
          coverCell = `<div style="width:54px;height:80px;border-radius:7px;
            background:linear-gradient(135deg,#1c2a56,#2a3a72);text-align:center;line-height:80px;font-size:24px">📖</div>`;
        }
        const sub = [e.author, e.list].filter(Boolean).join(' · ');
        return `<tr>
          <td valign="top" width="54" style="padding:0 16px 14px 0">${coverCell}</td>
          <td valign="top" style="padding:0 0 14px">
            <p style="margin:0 0 3px;font-size:15px;font-weight:700;color:${NAVY};line-height:1.3">${escapeHtml(e.title)}</p>
            ${sub ? `<p style="margin:0;font-size:13px;color:${MUTED};line-height:1.4">${escapeHtml(sub)}</p>` : ''}
          </td>
        </tr>`;
      }).join('');
      bodyRows.push(
        `<tr><td style="padding:14px 28px 0">${head}` +
        `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${rows}</table></td></tr>`
      );
    } else {
      bodyRows.push(
        `<tr><td style="padding:14px 28px 0">${head}` +
        `<ul style="margin:0;padding-left:20px;font-size:14px;color:#6b727e;line-height:1.7">` +
        evs.map((e) => `<li>${escapeHtml(s.line(e))}</li>`).join('') + '</ul></td></tr>'
      );
    }
  }
  bodyRows.push('<tr><td style="padding:0 0 18px"></td></tr>');
  const html = emailShell(
    'New-release radar',
    bodyRows.join(''),
    'Compiled from the NYT bestseller, GMA Book Club and Goodreads adult-fiction lists. To remove a title, delete it from your Library.',
    'Automated digest from your BookHunt server'
  );
  return { subject, text: textParts.join('\n\n'), html, attachments };
}

/** Drain pending events into one operator email. Returns true when sent. */
async function sendDigest() {
  if (!smtp.isConfigured()) return false;
  const to = operatorEmail();
  if (!to) return false;
  const events = lists.drainEvents();
  // Enrich the cover-worthy events with a cover URL (disk-cached lookup;
  // resolveCover never throws — a miss just leaves the placeholder) and then
  // download the image bytes ourselves (fetchCoverImage also never throws —
  // a dead/502ing cover host just falls back to the placeholder instead of
  // handing nodemailer a live URL that can sink the whole send).
  for (const e of events) {
    if (COVER_SECTIONS.has(e.type)) {
      // Same stored-image chain as the rest of the app (catalog lookup +
      // on-disk image cache); generated jackets arrive as PNG for email.
      try {
        const img = await coverstore.getEmailCoverImage({ title: e.title, author: e.author, cover: e.cover || null }, { epub: false });
        if (img) { e.coverBuffer = img.bytes; e.coverMime = img.mime; }
      } catch { /* placeholder */ }
    }
  }
  const msg = buildDigest(events);
  if (!msg) return false;
  try {
    await smtp.getTransport().sendMail({ from: smtp.FROM, to, ...msg });
    return true;
  } catch (err) {
    // Put the events back so they aren't lost — next run retries.
    const state = lists.readState();
    state.pendingEvents = [...events, ...state.pendingEvents];
    lists.writeState(state);
    throw err;
  }
}

// Debounced flush for events recorded between runs (the watcher acquires one
// book per tick, so a burst of fulfillments batches into one email instead of
// one email per book — and instead of waiting a day for the next pull).
let _digestTimer = null;
function scheduleDigestSoon(delayMs = Number(process.env.LISTS_DIGEST_DEBOUNCE_MS) || 1800000) {
  if (_digestTimer) return;
  _digestTimer = setTimeout(async () => {
    _digestTimer = null;
    try {
      await sendDigest();
      await require('./reader').notifyNewBooks(); // readers hear about acquisitions too
    } catch (err) {
      console.warn('[lists] digest failed: %s', err.message);
    }
  }, delayMs);
  if (_digestTimer.unref) _digestTimer.unref();
}

// --- scheduler ----------------------------------------------------------------

let _inFlight = false;
async function tick() {
  if (_inFlight) return;
  _inFlight = true;
  try {
    await run();
    // Reader portal (issue #34): tell subscribed readers about newly shelved
    // books — radar acquisitions AND manual downloads. Self-throttled per
    // reader, so the hourly tick is a safe place to fire it.
    const notified = await require('./reader').notifyNewBooks();
    if (notified) console.log('[reader] new-book emails sent to %d reader(s)', notified);
  } catch (err) {
    console.warn('[lists] tick failed:', err.message);
  } finally {
    _inFlight = false;
  }
}

let _timer = null;
function start() {
  if (process.env.LISTS_ENABLED === 'false') {
    console.log('[lists] disabled (LISTS_ENABLED=false)');
    return;
  }
  if (!lists.isConfigured()) {
    console.log('[lists] new-release radar off — set NYT_API_KEY to enable');
    return;
  }
  if (_timer) return;
  _timer = setInterval(tick, TICK_MS);
  if (_timer.unref) _timer.unref();
  // First tick shortly after boot so a restart doesn't postpone a due pull.
  const boot = setTimeout(tick, 15000);
  if (boot.unref) boot.unref();
  // The digest debounce timer is in-memory: a restart between an acquisition
  // and its flush would silently park the news until the next daily run. Flush
  // any events that survived the restart soon after boot instead.
  if ((lists.readState().pendingEvents || []).length) scheduleDigestSoon(120000);
  console.log(
    `[lists] new-release radar on — pull every ${settings.getListPullIntervalHours()}h (configurable in Settings)`
  );
}

module.exports = {
  APPROVAL_URL, start, tick, run, decidePending, sendDigest, scheduleDigestSoon, buildDigest, classifyEntrant, operatorEmail,
};
