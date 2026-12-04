// The "Copy failure logs" report the dashboard puts on the clipboard.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../shared/removal-report.js';

const { buildRemovalFailureReport, failedRemovals } = globalThis;

const friends = {
  a: { key: 'a', name: 'Ann', removeFailedAt: 2000, removeError: 'no data in response', removeAttempts: 2,
       profileId: '111', url: 'https://www.facebook.com/ann', removeLog: ['12:00:00.000 mode=batch API', '12:00:01.000 FAILED: no data in response'] },
  b: { key: 'b', name: 'Bob', removeFailedAt: 3000, removeError: 'no data in response' },
  c: { key: 'c', name: 'Cat', removeFailedAt: 1000, removedAt: 4000, removeError: 'old' },
  d: { key: 'd', name: 'Dan' },
};

test('only current failures are listed, newest first', () => {
  assert.deepEqual(failedRemovals(friends).map((f) => f.key), ['b', 'a']);
});

test('the report carries each error, its log and an error tally', () => {
  const text = buildRemovalFailureReport(friends, { version: '9.9.9', now: 5000 });
  assert.match(text, /extension v9\.9\.9 · 2 friends couldn't be removed/);
  assert.match(text, /2× no data in response/);
  assert.match(text, /=== 2\/2: Ann ===/);
  assert.match(text, /profileId: 111/);
  assert.match(text, /attempts: 2/);
  assert.match(text, /  12:00:01\.000 FAILED: no data in response/);
  assert.match(text, /=== 1\/2: Bob ===[\s\S]*log: \(none/);
  assert.doesNotMatch(text, /Cat|Dan/);
});
