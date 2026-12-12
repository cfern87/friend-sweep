// The removal overlay shows the removed count twice: the counter under the
// progress bar and the status line at the bottom. They have to agree, including
// while the background worker is still saving a result.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../content/scanner.js', import.meta.url), 'utf8');

// Just enough DOM for the overlay: each selector resolves to one stable element.
function element() {
  const found = new Map();
  return {
    style: {}, dataset: {}, textContent: '', hidden: false,
    classList: { toggle() {} },
    firstElementChild: { style: {} },
    lastElementChild: { style: {} },
    append() {}, appendChild() {}, remove() {}, addEventListener() {}, setAttribute() {},
    querySelector(sel) {
      if (!found.has(sel)) found.set(sel, element());
      return found.get(sel);
    },
  };
}

test('both removed counts match while each result is being saved', async () => {
  const friends = ['1', '2', '3'].map((id) => ({ key: 'id:' + id, profileId: id, name: 'Friend ' + id }));
  const created = [];
  const seen = [];
  let finish;
  const finished = new Promise((r) => (finish = r));
  const text = (sel) => created[0].querySelector(sel).textContent;

  const context = vm.createContext({
    console: { log() {}, warn() {} },
    setTimeout: (fn) => setImmediate(fn),
    setInterval: () => 1,
    clearInterval() {},
    document: {
      createElement: (tag) => {
        const el = element();
        if (tag === 'div') created.push(el);
        return el;
      },
      documentElement: element(),
      body: { scrollHeight: 0 },
    },
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        async sendMessage(msg) {
          if (msg.cmd === 'getJob') {
            return { job: { type: 'removal', mode: 'batch' }, friends };
          }
          if (msg.cmd === 'removalResult') {
            seen.push({
              stats: text('.friendsweep-progress-stats'),
              status: text('.friendsweep-overlay-status'),
              next: text('.friendsweep-progress-next'),
            });
          }
          if (msg.cmd === 'removalBatchComplete') finish();
          return { ok: true };
        },
      },
    },
  });
  context.location = { href: 'https://www.facebook.com/friends', origin: 'https://www.facebook.com' };
  context.window = context;
  Object.assign(context, { addEventListener() {}, removeEventListener() {}, scrollTo() {} });
  context.FriendSweepGraph = {
    setPersistedDocIds() {},
    waitForReady: async () => true,
    getActorId: () => '99',
    getFriendsToken: () => 'token',
    unfriend: async () => ({ ok: true }),
  };

  vm.runInContext(source, context);
  await finished;

  assert.equal(seen.length, 3);
  seen.forEach(({ stats, status, next }, i) => {
    assert.match(stats, new RegExp(`^${i + 1} of 3 removed`));
    assert.match(status, new RegExp(`${i + 1} removed \\(${i + 1}/3\\)`));
    if (i < 2) assert.match(next, /^Next friend in /);
  });
});
