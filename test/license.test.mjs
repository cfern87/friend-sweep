// The plan check is time-limited, and keeps the cached plan when it gives up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../license.js', import.meta.url), 'utf8');

function load(mem, fetch) {
  const limits = [];
  const context = vm.createContext({
    chrome: {
      storage: {
        local: {
          get: async (k) => (k in mem ? { [k]: mem[k] } : {}),
          set: async (items) => { Object.assign(mem, items); },
          remove: async (k) => { delete mem[k]; },
        },
      },
    },
    fetch,
    // Records each limit asked for, and expires it at once.
    AbortSignal: { timeout: (ms) => { limits.push(ms); return AbortSignal.abort(new Error('timed out')); } },
  });
  return { NAFS: vm.runInContext(source + '\nNAFS', context), limits };
}

/** A connection that stalls: settles only when its signal gives up. */
const stalled = (url, init) =>
  new Promise((resolve, reject) => {
    assert.ok(init && init.signal, 'request has no time limit: ' + url);
    if (init.signal.aborted) reject(init.signal.reason);
  });

const day = 24 * 3600 * 1000;
const cachedPro = () => ({ signedIn: true, isPro: true, checkedAt: Date.now() - day });

test('a stalled plan check serves the cached Pro plan', async () => {
  const mem = {
    nafsAccount: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + day },
    nafsEntitlement: cachedPro(),
  };
  const { NAFS, limits } = load(mem, stalled);
  const ent = await NAFS.getEntitlement();
  assert.equal(ent.isPro, true);
  assert.equal(ent.stale, true);
  assert.deepEqual(limits, [6000]);
});

test('a stalled token refresh neither signs out nor downgrades', async () => {
  const mem = {
    nafsAccount: { accessToken: 'a', refreshToken: 'r', expiresAt: 0 },
    nafsEntitlement: cachedPro(),
  };
  const { NAFS, limits } = load(mem, stalled);
  const ent = await NAFS.getEntitlement();
  assert.equal(ent.isPro, true);
  assert.ok(mem.nafsAccount, 'session kept');
  assert.deepEqual(limits, [10000]);
});
