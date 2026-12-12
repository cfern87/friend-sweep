// The Facebook tab of a removal closes by itself however the removal ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

// background.js with real storage and a record of what it does to tabs. Like
// Chrome, closing a tab fires tabs.onRemoved.
function load(store) {
  const noop = () => Promise.resolve();
  const anything = () => new Proxy(function () {}, {
    get: (_, k) => (k === 'then' ? undefined : anything()),
    apply: () => Promise.resolve(),
  });
  const base = anything();
  const calls = [];
  let onMessage;
  let onRemoved;
  const local = {
    get: async (keys) => structuredClone(Object.fromEntries(
      [].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]))),
    set: async (o) => Object.assign(store, structuredClone(o)),
    remove: async (keys) => [].concat(keys).forEach((k) => delete store[k]),
  };
  const overrides = {
    storage: { local, onChanged: base.onChanged },
    tabs: {
      get: async () => { throw new Error('gone'); },
      create: async () => ({ id: 99 }),
      update: noop,
      sendMessage: async (id, msg) => { calls.push(`${msg.cmd} ${id}`); },
      remove: async (id) => { calls.push(`close ${id}`); await onRemoved(id); },
      onRemoved: { addListener: (fn) => { onRemoved = fn; } },
    },
    runtime: new Proxy({}, {
      get: (_, k) => (k === 'onMessage' ? { addListener: (fn) => { onMessage = fn; } } : base.runtime[k]),
    }),
  };
  const context = vm.createContext({
    chrome: new Proxy({}, { get: (_, k) => overrides[k] || base[k] }),
    console, crypto, structuredClone, setTimeout, clearTimeout, URL,
    importScripts: () => {},
    NAFS: { ALARM: 'nafs', ensureAlarm: noop, getEntitlement: async () => ({ signedIn: true, active: true, maxScanDays: 365 }) },
    FriendSync: { init: () => {} },
    FriendInbound: { init: () => {} },
  });
  vm.runInContext(source, context);
  context.gate = async () => null; // the plan check isn't what's tested here
  const send = (msg) => new Promise((resolve) => onMessage(msg, { tab: { id: 3 } }, resolve));
  return { calls, send };
}

const job = (over) => ({
  type: 'removal', mode: 'batch', status: 'running', tabId: 3, logId: 'log',
  queue: ['a', 'b'], done: ['a'], failed: [], progress: { total: 2, done: 1, failed: 0 }, ...over,
});

test('a completed removal closes its tab', async () => {
  const store = { job: job() };
  const { calls, send } = load(store);
  await send({ cmd: 'removalBatchComplete' });
  assert.deepEqual(calls, ['close 3']);
  assert.equal(store.job.status, 'finished');
});

test('stopping a removal drops the page guard, then closes its tab', async () => {
  const store = { job: job() };
  const { calls, send } = load(store);
  await send({ cmd: 'cancelJob' });
  assert.deepEqual(calls.slice(-2), ['abort 3', 'close 3']);
  assert.equal(store.job, undefined, 'closing the tab must not bring the job back as failed');
});

test('a failed removal closes its tab and keeps its error for the dashboard', async () => {
  const store = { job: job() };
  const { calls, send } = load(store);
  await send({ cmd: 'jobError', error: 'boom' });
  assert.deepEqual(calls, ['abort 3', 'close 3']);
  assert.equal(store.job.status, 'error');
  assert.equal(store.job.error, 'boom');
});

test('a stopped scan leaves its tab open', async () => {
  const { calls, send } = load({ job: job({ type: 'engagementScan' }) });
  await send({ cmd: 'cancelJob' });
  assert.deepEqual(calls, ['abort 3']);
});
