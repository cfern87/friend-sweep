// How many friends one removal takes, and when it stops itself: the worker and
// content script's shared loop, with Facebook replaced by scripted outcomes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

function load(store) {
  let onMessage;
  const alarms = [];
  const anything = () => new Proxy(function () {}, {
    get: (_, k) => (k === 'then' ? undefined : anything()),
    apply: () => Promise.resolve(),
  });
  const base = anything();
  const local = {
    get: async (keys) => structuredClone(Object.fromEntries(
      [].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]))),
    set: async (o) => Object.assign(store, structuredClone(o)),
    remove: async (keys) => [].concat(keys).forEach((k) => delete store[k]),
  };
  const special = {
    storage: { local, onChanged: base.onChanged },
    alarms: { create: (name) => alarms.push(name), clear: async () => {}, get: async () => null, onAlarm: { addListener() {} } },
    tabs: {
      get: async () => { throw new Error('gone'); }, create: async () => ({ id: 7 }),
      update: async () => {}, remove: async () => {}, sendMessage: async () => {}, onRemoved: { addListener() {} },
    },
    runtime: new Proxy({}, {
      get: (_, k) => k === 'onMessage' ? { addListener: (fn) => { onMessage = fn; } }
        : k === 'getManifest' ? () => ({ version: '0.0.0' }) : base[k],
    }),
  };
  const context = vm.createContext({
    chrome: new Proxy({}, { get: (_, k) => special[k] || base[k] }),
    console, crypto, structuredClone, setTimeout, clearTimeout, URL, navigator: { userAgent: 'test' },
    importScripts: () => vm.runInContext(read('shared/failure-streak.js'), context),
    NAFS: {
      ALARM: 'nafs', ensureAlarm: async () => {}, recordRemoval() {},
      allowRemovals: async (n) => ({ allowed: n }), getEntitlement: async () => ({}),
    },
    FriendSync: { init() {} },
    FriendInbound: { init() {} },
  });
  vm.runInContext(read('background.js'), context);
  const send = (msg, sender = {}) => new Promise((r) => onMessage(msg, sender, r));
  return { context, send, alarms };
}

const people = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, { key: `f${i}`, name: `F${i}` }]));
const running = (n, extra) => ({
  type: 'removal', mode: 'batch', status: 'running', tabId: 7, queue: Object.keys(people(n)),
  done: [], failed: [], current: null, progress: { total: n, done: 0, failed: 0 }, ...extra,
});
const results = async (w, outcomes) => {
  const stops = [];
  for (const [i, c] of [...outcomes].entries()) {
    stops.push((await w.send({ cmd: 'removalResult', friendKey: `f${i}`, ok: c === '.', error: 'boom' })).stop);
  }
  return stops;
};

test('one removal takes the whole selection, up to the daily limit', async () => {
  const store = { friends: people(90), settings: { maxRemovalsPerRun: 25, maxRemovalsPerDay: 80 } };
  const res = await load(store).context.prepareRemoval(Object.keys(store.friends));
  assert.equal(res.queued, 80);
  assert.equal(store.job.queue.length, 80);
  assert.match(store.job.warnings[0], /10 of your selection were held back/);
});

test('five failures in a row stop the removal by default', async () => {
  const store = { friends: people(10), job: running(10) };
  const stops = await results(load(store), '.xxxxx');
  assert.deepEqual(stops, [false, false, false, false, false, true]);
  assert.equal(store.job.status, 'error');
  assert.match(store.job.error, /after 5 failed removals in a row/);
  assert.ok(store.settings.failureStoppedAt > 0);
  assert.equal(store.settings._ts.failureStoppedAt, store.settings.failureStoppedAt);
});

test('a success starts the count again', async () => {
  const store = { friends: people(10), job: running(10) };
  const stops = await results(load(store), 'xxxx.xxxx');
  assert.ok(!stops.includes(true));
  assert.equal(store.job.status, 'running');
  assert.equal(store.settings, undefined);
});

test('the limit comes from Settings', async () => {
  const store = { friends: people(10), job: running(10), settings: { failureStreakLimit: 2 } };
  assert.deepEqual(await results(load(store), 'xx'), [false, true]);
});

test('the per-profile flow stops too, with no next step scheduled', async () => {
  const store = {
    friends: people(3), settings: { failureStreakLimit: 2 },
    job: running(3, { mode: 'legacy', queue: ['f1', 'f2'], current: 'f0' }),
  };
  const w = load(store);
  await results(w, 'x');
  assert.equal(store.job.status, 'running');
  assert.deepEqual(w.alarms.filter((a) => a === 'removal-step'), ['removal-step']);
  store.job.current = 'f1';
  store.job.queue = ['f2'];
  const { stop } = await w.send({ cmd: 'removalResult', friendKey: 'f1', ok: false, error: 'boom' });
  assert.equal(stop, true);
  assert.equal(store.job.status, 'error');
  assert.equal(w.alarms.filter((a) => a === 'removal-step').length, 1);
  assert.deepEqual([...w.context.retryItem(store.job).friendKeys], ['f2']);
});

test('a reloaded tab is only given the friends not handled yet', async () => {
  const store = { friends: people(4), job: running(4, { done: ['f0'], failed: [{ key: 'f1' }] }) };
  const res = await load(store).send({ cmd: 'getJob' }, { tab: { id: 7, url: 'https://www.facebook.com/me/friends' } });
  assert.deepEqual([...res.friends].map((f) => f.key), ['f2', 'f3']);
});

test('limit range and the 24-hour window', () => {
  const ctx = vm.createContext({});
  vm.runInContext(read('shared/failure-streak.js'), ctx);
  const S = ctx.FailureStreak;
  assert.deepEqual([0, 500, 3.6, NaN, '7', undefined].map((v) => S.clampLimit(v)), [1, 100, 4, 5, 5, 5]);
  assert.equal(S.riskyUntil({ failureStoppedAt: 1000 }, 2000), 1000 + S.RISK_WINDOW_MS);
  assert.equal(S.riskyUntil({ failureStoppedAt: 1000 }, 1000 + S.RISK_WINDOW_MS), 0);
  assert.equal(S.riskyUntil({}, 2000), 0);
});
