// Runs the real dashboard scripts against a permissive stub DOM, with a worker
// that never answers unless the test says so.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const html = read('dashboard/dashboard.html');
const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) =>
  read(new URL(m[1], 'file:///dashboard/').pathname.slice(1)));

const settle = () => new Promise((r) => setTimeout(r, 10));

/** An element that accepts whatever the dashboard does to it. */
function element(classNames = '') {
  const classes = new Set(classNames.split(' '));
  const listeners = {};
  const own = {
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    options: [],
    selectedOptions: [],
    children: [],
    style: {},
    dataset: {},
    listeners,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c)),
    },
    querySelector: () => element(),
    querySelectorAll: () => [],
    closest: () => element(),
  };
  return new Proxy(own, {
    get: (t, key) => (key in t || typeof key === 'symbol' ? t[key] : () => element()),
  });
}

/** Open the dashboard over `stored`. `reply` answers getAccount when called. */
function open(stored) {
  const els = {};
  const byId = (id) => {
    const tag = html.match(new RegExp(`<[a-z0-9]+ [^>]*id="${id}"[^>]*>`))?.[0] || '';
    return (els[id] ||= element(tag.match(/class="([^"]*)"/)?.[1]));
  };
  const mem = structuredClone(stored);
  const created = [];
  const asked = { alerts: [], confirms: [] };
  let reply;
  const answer = new Promise((r) => { reply = r; });
  const never = new Promise(() => {});
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '0.0.0' }),
      getURL: (p) => p,
      sendMessage: (msg) => (msg.cmd === 'getAccount' ? answer : never),
    },
    storage: {
      local: {
        get: async (keys) =>
          structuredClone(Object.fromEntries([keys].flat().filter((k) => k in mem).map((k) => [k, mem[k]]))),
        set: async () => {},
      },
      onChanged: { addListener() {} },
    },
  };
  const context = vm.createContext({
    chrome,
    document: {
      getElementById: byId,
      createElement: () => { const e = element(); created.push(e); return e; },
      createTextNode: () => element(),
      createDocumentFragment: () => element(),
      querySelector: () => element(),
      querySelectorAll: () => [],
      addEventListener() {},
      body: element(),
    },
    window: { addEventListener() {}, scrollTo() {} },
    location: { hash: '' },
    history: { replaceState() {} },
    alert: (m) => asked.alerts.push(m),
    confirm: (m) => { asked.confirms.push(m); return false; },
    console: { warn() {}, log() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    URL,
  });
  for (const src of scripts) vm.runInContext(src, context);
  const shown = (id) => !byId(id).classList.contains('hidden');
  // The row checkboxes of the latest render, top to bottom.
  const boxes = (n) => created.filter((e) => e.type === 'checkbox').slice(-n);
  return { el: byId, shown, asked, reply, boxes };
}

const session = { email: 'me@example.com' };
const friends = { a: { key: 'a', name: 'A' }, b: { key: 'b', name: 'B' } };
const free = {
  signedIn: true, email: 'me@example.com', isPro: false,
  removalsLimit: 40, removalsRemaining: 30, checkedAt: Date.now(),
};

test('the page has visible text before any script runs', () => {
  assert.match(html, /id="stats">Loading…</);
});

test('friends and account are drawn while the worker is still silent', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends });
  await settle();
  assert.match(p.el('stats').innerHTML, /<b>2<\/b> friends/);
  assert.equal(p.shown('account'), true);
  assert.equal(p.shown('lock'), false);
  assert.match(p.el('acctUsage').innerHTML, /<b>30<\/b> of 40/);
});

test('signed out: the lock is drawn without the worker', async () => {
  const p = open({ friends });
  await settle();
  assert.equal(p.shown('lock'), true);
});

test('an unconfirmed plan shows no badge and no upgrade pitch', async () => {
  const p = open({ nafsAccount: session, friends });
  await settle();
  assert.match(p.el('acctUsage').textContent, /Checking your plan/);
  assert.equal(p.shown('acctPlan'), false);
  assert.equal(p.shown('acctUpgrade'), false);

  p.el('btnExport').listeners.click();
  assert.match(p.asked.alerts[0], /Still checking/);
  assert.equal(p.asked.confirms.length, 0);

  p.reply({ entitlement: free });
  await settle();
  assert.equal(p.shown('acctPlan'), true);
  assert.match(p.el('acctUsage').innerHTML, /<b>30<\/b> of 40/);
});

test('no answer from the worker does not lock a signed-in dashboard', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends });
  await settle();
  p.reply({ ok: false });
  await settle();
  assert.equal(p.shown('lock'), false);
  assert.match(p.el('acctNote').textContent, /saved info/);
});

test('a paused Drive sync links to the settings page', async () => {
  const p = open({ nafsAccount: session, friends, fsDrive: { enabled: true, lastError: 'Not signed in to Google.' } });
  const added = [];
  p.el('syncStatus').appendChild = (child) => added.push(child);
  await settle();
  assert.match(p.el('syncStatus').textContent, /Drive sync paused — Not signed in to Google/);
  assert.ok(added.some((c) => c.href === '#settings' && c.textContent === 'Open settings'));
});

test('failed removals get a copy-logs button beside the count', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends: {
    ...friends, c: { key: 'c', name: 'C', removeFailedAt: 1, removeError: 'x' },
  } });
  await settle();
  assert.match(p.el('stats').innerHTML, /<b>1<\/b> couldn't be removed<\/a> <button[^>]*id="btnCopyFailLogs"/);
});

test('no copy-logs button without failures', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends });
  await settle();
  assert.doesNotMatch(p.el('stats').innerHTML, /btnCopyFailLogs/);
});

test('invert selection flips the ticked rows on the page', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends });
  await settle();
  assert.equal(p.shown('selInvert'), true);
  p.el('selAll').listeners.change();
  assert.equal(p.el('selAll').checked, true);
  p.el('selInvert').listeners.click({ preventDefault() {} });
  assert.equal(p.el('selAll').checked, false);
  assert.equal(p.el('selAll').indeterminate, false);
  p.el('selInvert').listeners.click({ preventDefault() {} });
  assert.equal(p.el('selAll').checked, true);
});

const five = Object.fromEntries([...'abcde'].map((k) => [k, { key: k, name: k.toUpperCase() }]));
/** Click a checkbox the way a browser does: it flips first, then the event fires. */
const click = (cb, shiftKey = false) => { cb.checked = !cb.checked; cb.listeners.click({ shiftKey }); };
const ticks = (p) => p.boxes(5).map((cb) => (cb.checked ? 'x' : '.')).join('');

test('shift+click ticks and unticks everyone between two rows', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends: five });
  await settle();
  const rows = p.boxes(5);
  click(rows[1]);
  click(rows[3], true);
  assert.equal(ticks(p), '.xxx.');
  assert.equal(p.el('btnRemove').textContent, 'Remove selected (3)');
  click(rows[2], true); // upwards, and unticking
  assert.equal(ticks(p), '.x...');
  assert.equal(p.el('btnRemove').textContent, 'Remove selected (1)');
});

test('plain clicks, and shift+click with no starting row, touch one row', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends: five });
  await settle();
  const rows = p.boxes(5);
  click(rows[4], true);
  click(rows[0]);
  assert.equal(ticks(p), 'x...x');
});

test('a shift+click range skips removed rows', async () => {
  const p = open({ nafsAccount: session, nafsEntitlement: free, friends: { ...five, c: { ...five.c, removedAt: 1 } } });
  await settle();
  const rows = p.boxes(5);
  const live = rows.filter((cb) => !cb.disabled);
  assert.equal(live.length, 4);
  click(live[0]);
  click(live[3], true);
  assert.equal(p.el('btnRemove').textContent, 'Remove selected (4)');
  assert.equal(rows.find((cb) => cb.disabled).checked, false);
});

test('removing again within 24 hours of an automatic stop warns first', async () => {
  for (const [settings, warned] of [[{ failureStoppedAt: Date.now() - 1000 }, true], [{}, false]]) {
    const p = open({ nafsAccount: session, nafsEntitlement: free, friends, settings });
    await settle();
    p.el('selAll').listeners.change();
    p.el('btnRemove').listeners.click();
    assert.equal(p.asked.confirms.length, 1);
    assert.match(p.asked.confirms[0], /Unfriend 2 people\?/);
    assert.equal(/WARNING/.test(p.asked.confirms[0]), warned);
  }
});
