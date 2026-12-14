'use strict';
// The approval queue must show a decent-size cover per book (served by the
// existing /cover-image/lookup route). Static guard against regressions.
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../public/style.css'), 'utf8');

test('renderPending renders a cover image via the lookup route', () => {
  const body = app.slice(app.indexOf('function renderPending'), app.indexOf('let pendingKeys'));
  assert.match(body, /pending-cover/);
  assert.match(body, /lookupCoverUrl\(it\.title, it\.author\)/);
});

test('pending cover is at least 80px wide', () => {
  const m = css.match(/\.pending-cover\s*{[^}]*width:\s*(\d+)px/);
  assert.ok(m && Number(m[1]) >= 80);
});
