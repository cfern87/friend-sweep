// Runs the real popup scripts against a stub DOM and chrome, to check what is
// on screen while the worker has not answered.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const html = read('popup/popup.html');
const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => read(new URL(m[1], 'file:///popup/').pathname.slice(1)));

const settle = () => new Promise((r) => setTimeout(r, 10));

/** The elements popup.html declares, with the classes it gives them. */
function stubDom() {
  const els = {};
  for (const [tag] of html.matchAll(/<[a-z0-9]+ [^>]*id="[^"]+"[^>]*>/g)) {
    const id = tag.match(/id="([^"]+)"/)[1];
    const classes = new Set((tag.match(/class="([^"]*)"/)?.[1] || '').split(' '));
    const listeners = {};
    els[id] = {
      innerHTML: '',
      textContent: '',
      listeners,
      addEventListener: (type, fn) => { listeners[type] = fn; },
      classList: {
        add: (c) => classes.add(c),
        contains: (c) => classes.has(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      },
    };
  }
  els.stat.textContent = 'Loading…';
  return els;
}

/** Open the popup over `stored`. `reply` answers getAccount when called. */
function open(stored = {}) {
  const els = stubDom();
  const mem = structuredClone(stored);
  let reply, refuse;
  const answer = new Promise((a, b) => { reply = a; refuse = b; });
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '0.0.0' }),
      sendMessage: (msg) => (msg.cmd === 'getAccount' ? answer : Promise.resolve({ ok: true })),
    },
    storage: {
      local: {
        get: async (keys) =>
          structuredClone(Object.fromEntries([keys].flat().filter((k) => k in mem).map((k) => [k, mem[k]]))),
        set: async (items) => { Object.assign(mem, structuredClone(items)); },
      },
      onChanged: { addListener() {} },
    },
  };
  const context = vm.createContext({
    chrome,
    document: { getElementById: (id) => els[id] },
    window: { close() {} },
    console: { warn() {} },
    setTimeout,
    clearTimeout,
  });
  for (const src of scripts) vm.runInContext(src, context);
  const shown = (id) => !els[id].classList.contains('hidden');
  return { els, mem, shown, reply, refuse };
}

const session = { email: 'me@example.com', accessToken: 'a', refreshToken: 'r', expiresAt: 0 };
const pro = { signedIn: true, email: 'me@example.com', isPro: true, checkedAt: Date.now() };
const free = { signedIn: true, email: 'me@example.com', isPro: false, removalsLimit: 40, removalsRemaining: 30, checkedAt: Date.now() };

test('the static page has visible content before any script runs', () => {
  assert.equal(stubDom().booting.classList.contains('hidden'), false);
});

test('signed in: plan and counts are drawn while the worker is still silent', async () => {
  const p = open({
    nafsAccount: session,
    nafsEntitlement: free,
    nafsPendingRemovals: 5,
    popupSnapshot: { total: 12, events: 3, removed: 1 },
  });
  await settle();
  assert.equal(p.shown('signedIn'), true);
  assert.equal(p.shown('booting'), false);
  assert.match(p.els.acct.innerHTML, /Free.*me@example\.com.*<b>25<\/b> of 40/);
  assert.equal(p.shown('upgrade'), true);
});

test('signed out: the sign-in button is drawn without the worker', async () => {
  const p = open();
  await settle();
  assert.equal(p.shown('signedOut'), true);
  assert.equal(p.shown('signedIn'), false);
});

test("the worker's answer replaces the saved plan", async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free });
  await settle();
  p.reply({ entitlement: pro });
  await settle();
  assert.match(p.els.acct.innerHTML, /Pro.*Unlimited removals/);
  assert.equal(p.shown('upgrade'), false);
  assert.equal(p.shown('note'), false);
});

test('a revoked session drops back to the sign-in gate', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: pro });
  await settle();
  p.reply({ entitlement: { signedIn: false } });
  await settle();
  assert.equal(p.shown('signedOut'), true);
  assert.equal(p.shown('signedIn'), false);
});

test('an unreachable worker keeps the saved screen instead of signing out', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: pro });
  await settle();
  p.refuse(new Error('no receiving end'));
  await settle();
  assert.equal(p.shown('signedIn'), true);
  assert.equal(p.shown('signedOut'), false);
  assert.match(p.els.note.textContent, /saved info/);
});

test("another account's plan, or a long-stale Pro, is not shown as fact", async () => {
  for (const ent of [{ ...pro, email: 'other@example.com' }, { ...pro, checkedAt: 0 }]) {
    const p = open({ nafsAccount: session, nafsEntitlement: ent });
    await settle();
    assert.match(p.els.acct.innerHTML, /Checking your plan/);
    assert.equal(p.shown('upgrade'), false);
  }
});

test('counts are recomputed from the friend list and saved for next time', async () => {
  const p = open({
    nafsAccount: session,
    friends: { a: {}, b: { removedAt: 5 } },
    engagement: { x: {} },
    popupSnapshot: { total: 99, events: 99, removed: 99 },
  });
  await settle();
  assert.match(p.els.stat.innerHTML, /<b>2<\/b> friends.*<b>1<\/b> events.*<b>1<\/b> removed/);
  assert.deepEqual(p.mem.popupSnapshot, { total: 2, events: 1, removed: 1 });
});

test('the pages read the same storage keys license.js writes', () => {
  const license = read('license.js');
  const shared = read('shared/account-cache.js');
  for (const name of ['SESSION_KEY', 'ENT_KEY', 'PENDING_KEY']) {
    const line = new RegExp(`const ${name} = "([^"]+)"`);
    assert.equal(shared.match(line)[1], license.match(line)[1], name);
  }
});

test('a wipe removes the saved counts', () => {
  assert.match(read('sync.js'), /storage\.local\.remove\(\[[^\]]*"popupSnapshot"/);
});
