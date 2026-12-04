// The shared cache-first helper's ordering rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../shared/cache-first.js';

const { cacheFirst } = globalThis;
console.warn = () => {};

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setImmediate(r));

function run(opts = {}) {
  const peek = deferred();
  const load = deferred();
  const seen = [];
  const done = cacheFirst({
    peek: () => peek.promise,
    load: () => load.promise,
    paint: (v, source) => seen.push(`${source}:${v}`),
    onState: (s) => seen.push(s),
    ...opts,
  });
  return { peek, load, seen, done };
}

test('paints the saved copy while the load is still pending, then the real answer', async () => {
  const r = run();
  r.peek.resolve('old');
  await tick();
  assert.deepEqual(r.seen, ['cache:old']);
  r.load.resolve('new');
  await r.done;
  assert.deepEqual(r.seen, ['cache:old', 'live:new', 'live']);
});

test('a saved copy that arrives after the real answer is ignored', async () => {
  const r = run();
  r.load.resolve('new');
  await tick();
  r.peek.resolve('old');
  await r.done;
  assert.deepEqual(r.seen, ['live:new', 'live']);
});

test('a failed or empty load keeps the saved copy and says so', async () => {
  for (const fail of [(d) => d.reject(new Error('offline')), (d) => d.resolve(null)]) {
    const r = run();
    fail(r.load);
    await tick();
    r.peek.resolve('old');
    await r.done;
    assert.deepEqual(r.seen, ['cache:old', 'failed']);
  }
});

test('nothing saved, or an unreadable copy, just waits for the load', async () => {
  for (const miss of [(d) => d.resolve(null), (d) => d.reject(new Error('corrupt'))]) {
    const r = run();
    miss(r.peek);
    r.load.resolve('new');
    await r.done;
    assert.deepEqual(r.seen, ['live:new', 'live']);
  }
});

test('reports a slow load once it passes slowMs', async () => {
  const r = run({ slowMs: 5 });
  r.peek.resolve('old');
  await new Promise((res) => setTimeout(res, 25));
  assert.deepEqual(r.seen, ['cache:old', 'slow']);
  r.load.resolve('new');
  await r.done;
  assert.deepEqual(r.seen, ['cache:old', 'slow', 'live:new', 'live']);
});

test('a superseded run paints nothing', async () => {
  const r = run({ isCurrent: () => false });
  r.peek.resolve('old');
  r.load.resolve('new');
  await r.done;
  assert.deepEqual(r.seen, []);
});
