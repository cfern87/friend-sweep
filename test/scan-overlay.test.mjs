// A scan covers the page with the same "don't close this window" notice
// as a removal, and asks before the tab is closed — except when the extension
// itself is about to move or close the tab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../content/scanner.js', import.meta.url), 'utf8');

function element() {
  const found = new Map();
  const handlers = {};
  return {
    style: {}, dataset: {}, textContent: '', hidden: false, className: '', removed: false, handlers,
    classList: { toggle() {} },
    firstElementChild: { style: {} },
    lastElementChild: { style: {} },
    append() {}, appendChild() {}, setAttribute() {},
    remove() { this.removed = true; },
    addEventListener(type, fn) { handlers[type] = fn; },
    querySelectorAll: () => [],
    querySelector(sel) {
      if (!found.has(sel)) found.set(sel, element());
      return found.get(sel);
    },
  };
}

// Runs the content script with `job`; `onSend(msg, page)` sees every message it
// sends along with what the page looks like at that moment.
function run(job, { graph, onSend = () => {}, body = { scrollHeight: 0 } } = {}) {
  const page = { created: [], guarded: false, sent: [] };
  page.overlay = () => page.created.filter((el) => /friendsweep-overlay/.test(el.className)).at(-1);
  page.text = (sel) => page.overlay().querySelector(sel).textContent;
  const main = element();
  const context = vm.createContext({
    console: { log() {}, warn() {} },
    URL,
    setTimeout: (fn) => setImmediate(fn),
    setInterval: () => 1,
    clearInterval() {},
    confirm: () => true,
    document: {
      createElement: () => {
        const el = element();
        page.created.push(el);
        return el;
      },
      querySelector: () => main,
      querySelectorAll: () => [],
      documentElement: element(),
      body,
    },
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { page.receive = (msg) => fn(msg, {}, () => {}); } },
        async sendMessage(msg) {
          if (msg.cmd === 'getJob') return { job };
          page.sent.push({ msg, guarded: page.guarded });
          await onSend(msg, page);
          return { ok: true };
        },
      },
    },
  });
  context.location = { href: 'https://www.facebook.com/me/friends', origin: 'https://www.facebook.com' };
  context.window = context;
  Object.assign(context, {
    scrollTo() {},
    addEventListener: (type) => { if (type === 'beforeunload') page.guarded = true; },
    removeEventListener: (type) => { if (type === 'beforeunload') page.guarded = false; },
  });
  if (graph) context.FriendSweepGraph = graph;
  vm.runInContext(source, context);
  return page;
}

async function until(fn) {
  for (let i = 0; i < 500; i++) {
    if (fn()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail('timed out');
}

const graph = (over) => ({
  setPersistedDocIds() {},
  waitForReady: async () => true,
  getFriendsToken: () => 'token',
  scanFriends: async ({ onBatch }) => {
    await onBatch([{ name: 'Ann Lee', profileId: '1' }]);
    return { ok: true, complete: true };
  },
  ...over,
});

test('the list scan shows the notice and lets the tab go for the next page', async () => {
  let during;
  const page = run({ type: 'friendScan', phase: 'all' }, {
    graph: graph(),
    onSend: (msg, p) => {
      if (!msg.done) during = { title: p.text('.friendsweep-overlay-title'), stop: p.text('.friendsweep-progress-stop'), status: p.text('.friendsweep-overlay-status') };
    },
  });
  await until(() => page.sent.some((s) => s.msg.done) && page.overlay().removed);
  assert.match(during.title, /^Scanning friends — don't close this window/);
  assert.equal(during.stop, 'Stop scanning');
  assert.match(during.status, /1 found/);
  assert.deepEqual(page.sent.map((s) => [s.msg.done, s.guarded]), [[false, true], [true, false]]);
});

for (const job of [
  { type: 'friendScan', phase: 'all' }, // no API here: the page-reading fallback
  { type: 'friendScan', phase: 'recent' },
  { type: 'friendScan', phase: 'dates' },
]) {
  test(`the ${job.phase} page is guarded until its last result`, async () => {
    let guardedBefore = false;
    const page = run(job);
    await until(() => (guardedBefore ||= page.guarded) && page.sent.some((s) => s.msg.done));
    assert.match(page.overlay().className, /is-scan/);
    assert.equal(page.sent.at(-1).guarded, false);
  });
}

test('an engagement scan through the API shows the notice until its last result', async () => {
  let during;
  const page = run({ type: 'engagementScan', days: 30 }, {
    graph: graph({
      getActorId: () => '99',
      scanEngagement: async ({ onPost }) => {
        await onPost({ feedbackId: 'p1', atMs: 1, reactions: [{ profileId: '1' }], comments: [], postsScanned: 1 });
        return { ok: true, postsScanned: 1 };
      },
    }),
    onSend: (msg, p) => {
      if (!msg.done) during = [p.text('.friendsweep-overlay-title'), p.text('.friendsweep-progress-stop')];
    },
  });
  await until(() => page.sent.some((s) => s.msg.done) && page.overlay().removed);
  assert.deepEqual(during, ["Scanning engagement — don't close this window", 'Stop scanning']);
  assert.deepEqual(page.sent.map((s) => [s.msg.done, s.guarded]), [[false, true], [true, false]]);
});

test('the page-reading engagement scan is guarded until its last result', async () => {
  let guardedBefore = false;
  const page = run({ type: 'engagementScan', days: 30 });
  await until(() => (guardedBefore ||= page.guarded) && page.sent.some((s) => s.msg.done));
  assert.match(page.overlay().className, /is-scan/);
  assert.equal(page.sent.at(-1).guarded, false);
});

test('Stop scanning cancels the job and the notice stays gone', async () => {
  let overlays;
  const page = run({ type: 'friendScan', phase: 'all' }, {
    graph: graph({
      scanFriends: async ({ onBatch }) => {
        await page.overlay().querySelector('.friendsweep-progress-stop').handlers.click();
        overlays = page.created.length;
        await onBatch([{ name: 'Ann Lee', profileId: '1' }]);
      },
    }),
    onSend: (msg, p) => { if (msg.cmd === 'cancelJob') p.receive({ cmd: 'abort' }); },
  });
  await until(() => overlays);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(page.sent.map((s) => s.msg.cmd), ['cancelJob']);
  assert.equal(page.overlay().removed, true);
  assert.equal(page.created.length, overlays);
  assert.equal(page.guarded, false);
});

test('a scan that errors lets the tab go before reporting it', async () => {
  // No page body: the scan throws as soon as it tries to scroll.
  const page = run({ type: 'friendScan', phase: 'dates' }, { body: null });
  await until(() => page.sent.length);
  assert.deepEqual(page.sent.map((s) => [s.msg.cmd, s.guarded]), [['jobError', false]]);
});
