// The failed-job "Retry" in background.js: what it re-queues, and that it goes
// ahead of anything the error was holding up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

// A chrome.* stand-in: storage is real, everything else does nothing.
function load(store) {
  const noop = () => Promise.resolve();
  const anything = () => new Proxy(function () {}, {
    get: (_, k) => (k === 'then' ? undefined : anything()),
    apply: () => Promise.resolve(),
  });
  const local = {
    get: async (keys) => structuredClone(Object.fromEntries(
      [].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]))),
    set: async (o) => Object.assign(store, structuredClone(o)),
    remove: async (keys) => [].concat(keys).forEach((k) => delete store[k]),
  };
  const base = anything();
  const chrome = new Proxy({}, {
    get: (_, k) => k === 'storage'
      ? { local, onChanged: base.onChanged }
      : k === 'tabs'
        ? { get: async () => { throw new Error('gone'); }, create: async () => ({ id: 7 }), remove: noop, update: noop, onRemoved: base.onRemoved }
        : base[k],
  });
  const context = vm.createContext({
    chrome, console, crypto, structuredClone, setTimeout, clearTimeout, URL,
    importScripts: () => {},
    NAFS: { ALARM: 'nafs', ensureAlarm: noop, getEntitlement: async () => ({ maxScanDays: 365 }) },
    FriendSync: { init: () => {} },
    FriendInbound: { init: () => {} },
  });
  vm.runInContext(source, context);
  return context;
}

test('retrying a failed scan restarts it, ahead of the queue, keeping its window and chain', async () => {
  const store = {
    job: { type: 'engagementScan', status: 'error', days: 30, chainDays: 30, chain: ['friendScan'], tabId: 3 },
    jobQueue: [
      { kind: 'scan', type: 'engagementScan', id: 'dup' },
      { kind: 'removal', friendKeys: ['a'], id: 'later' },
    ],
  };
  const res = await load(store).retryFailedJob();
  assert.equal(res.ok, true);
  assert.equal(store.job.status, 'running');
  assert.equal(store.job.type, 'engagementScan');
  assert.equal(store.job.days, 30);
  assert.deepEqual(store.job.chain, ['friendScan']);
  assert.equal(store.job.tabId, 7);
  assert.deepEqual(store.jobQueue.map((q) => q.id), ['later']);
});

test('a failed removal retries only the friends it never settled', () => {
  const item = load({}).retryItem({
    type: 'removal', status: 'error', current: 'c', queue: ['a', 'b', 'c', 'd'], done: ['a'], failed: [{ key: 'b' }],
  });
  assert.deepEqual([...item.friendKeys], ['c', 'd']);
});

test('there is nothing to retry without a failed job', async () => {
  const store = { job: { type: 'friendScan', status: 'running' } };
  const res = await load(store).retryFailedJob();
  assert.equal(res.ok, false);
  assert.equal(store.job.status, 'running');
});
