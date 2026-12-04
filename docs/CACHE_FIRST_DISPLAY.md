# Cache-first display

A shared standard for Not Another Social CRM (`ee-chrome-crm`) and Not Another
Friend Sweeper (`friend-sweep`): **show what this machine already knows, then
fetch the real answer in the background and swap it in.**

## The problem

An extension popup is a new page every time it opens. If it waits for anything
slow before drawing, it looks broken. In Manifest V3 the slow things stack up:

- The service worker is usually asleep (Chrome stops it after about 30 s idle),
  so the first message pays its startup cost.
- Answering often means the network: a token refresh, a plan check, a Drive read.
- A stalled connection does not fail. Without a time limit it waits indefinitely.
- If the steps run one after another, the delays add up.

Both extensions had this. The CRM popup waited for the account, then for the
store. The Friend Sweeper popup hid both its signed-in and signed-out blocks
until the worker answered `getAccount`, so it showed a title, two links and no
body.

## Where it came from

The CRM fixed this first: commit `eead2de` (26 Nov 2026), "Faster first paint:
dashboard and popup draw from the local cache, Drive and plan checks are
bounded", from a session investigating popup lag and a dashboard stuck on
"Loading...". The agreed fixes were:

1. Show the local copy first, then sync.
2. Say so while syncing, and say so if it fails.
3. Put time limits on network requests; past them, keep the cached answer.
4. Don't chain requests: decide the sign-in gate locally, load the rest in parallel.
5. Always leave the loading state, even on failure.
6. Persist cheap lookups that die with the worker (the CRM keeps Drive file ids
   in `chrome.storage.session`).

A related bug was fixed alongside: a failed token refresh cached the account as
Free. A failure to *check* must never be recorded as an *answer*.

This is the "stale-while-revalidate" pattern, applied to extension surfaces.

## The standard

### Painting

1. **The static HTML is never empty.** Header plus a placeholder, visible before
   any script runs.
2. **First paint comes from `chrome.storage.local`**, read directly by the page.
   No worker message, no network, nothing awaited before it.
3. **The real answer is requested at the same time**, not after.
4. **The real answer always wins.** A cached read that arrives late is ignored.
5. **A failed refresh keeps what is on screen.** No answer is not "signed out",
   "zero" or "free".
6. **Be honest.** Say "Updating…" only when it is taking noticeably long, and
   "showing saved info" when it failed. A fast refresh shows nothing extra.
7. **Unknown is not a value.** If a saved fact can't be trusted, show "Checking…"
   or "—", never a default that looks real.
8. **Answers for an old screen are dropped** (after sign-out or a workspace
   switch).

### What may be shown from cache

| Show it | Don't show it |
|---|---|
| Counts, names, labels, plan badge | Anything saved for a different account or workspace |
| The sign-in gate, from whether a session exists | An entitlement older than its offline grace period |
| Data that is slightly behind but harmless to read | Data that is wrong until post-processed (CRM team contacts need per-member chat links filled in) |

### Safety

- **Cached data is for display only.** Permission checks stay in the background
  worker, on every command. A cached "Pro" must unlock nothing.
- **Never write a cached copy back as truth.** Send changes as individual
  operations to the owner of the data (the CRM's `MUTATE_STORE`), and repaint
  from what it returns. A page's snapshot saved wholesale overwrites newer work.
- **Invalidate on every destructive path**: sign-out, wipe, account switch.
- **Keep snapshots small and unsensitive**: counts, not records; never tokens.

### Time limits

Every request that a screen might wait on needs one. Values in use:

| Request | Limit |
|---|---|
| Plan / entitlement check | 6 s |
| Account token refresh and sign-out | 10 s (Friend Sweeper), refresh 10 s (CRM) |
| Drive reads / writes (to response headers) | 12 s / 45 s (CRM only) |

- Start the clock at the request itself. Creating the signal earlier lets a slow
  token refresh consume the plan check's time (caught by a test here).
- Timing out follows the same path as being offline: serve the cached answer,
  marked stale; keep the session.
- Be careful with non-idempotent writes. If the server may have applied a request
  you gave up on, retrying can apply it twice. Friend Sweeper leaves the
  removal-count POST unlimited for this reason.

## Architecture

```
popup opens
 ├─ static HTML: header + "Loading…"
 ├─ peek: storage.local ───────────────► paint(cache)        milliseconds
 └─ load: worker ──► network ──────────► paint(live)         whenever it lands
                         │                  └─ worker saves the answer for next time
                         └─ time limit / offline ──► keep cache, show a note
```

### Two kinds of cache

- **Source cache**: the data is already in `storage.local` (the CRM's
  `facebook_crm_store`, Friend Sweeper's `nafsEntitlement`). Read it as is. No
  new storage, nothing extra to keep in step.
- **Display snapshot**: the screen shows something *derived* from large data
  (Friend Sweeper counts the whole friend list). Save the derived result, paint
  it, then recompute and save again.

Prefer the source cache. Add a snapshot only when deriving is the slow part.

## Implementing it

### 1. The helper

[`shared/cache-first.js`](../shared/cache-first.js) holds the ordering rules and
knows nothing about either extension:

```js
cacheFirst({
  peek,       // local only; resolve null if nothing is saved
  load,       // authoritative; may be slow or reject; null counts as failure
  paint,      // (value, "cache" | "live"); must be safe to call twice
  onState,    // "slow" | "live" | "failed"
  isCurrent,  // false once a newer render replaced this one
  slowMs,     // default 1000
});            // resolves when both settle; never rejects
```

Use one call per independent part of the screen, so a slow one can't hold back a
fast one.

### 2. The page

```html
<div id="booting" role="status">Loading…</div>
<div id="signedOut" class="hidden">…</div>
<div id="signedIn" class="hidden">…</div>
<div id="note" class="hidden" role="status"></div>
<script src="../shared/cache-first.js"></script>
<script src="../shared/account-cache.js"></script>
<script src="popup.js"></script>
```

### 3. Peek and load

`peek` mirrors the *shape* `load` returns, so one `paint` serves both. It must
also apply the adjustments the worker would (Friend Sweeper subtracts removals
not yet reported to the server) and reject entries it can't trust:

```js
async function peekAccount() {
  const got = await chrome.storage.local.get([SESSION_KEY, ENT_KEY]);
  const session = got[SESSION_KEY];
  if (!session) return { signedIn: false };
  const unknown = { signedIn: true, email: session.email, planUnknown: true };
  const ent = got[ENT_KEY];
  if (!ent) return unknown;
  if (ent.email && session.email && ent.email !== session.email) return unknown;
  if (ent.isPro && Date.now() - ent.checkedAt > PRO_GRACE_MS) return unknown;
  return ent;
}
```

Read only the keys you need. Keep large values out of the first `get`.

A plain popup script can't import the worker's modules, so storage keys get
repeated. Add a test that compares them.

### 4. Staying current while open

Listen to `chrome.storage.onChanged` and re-render when the session appears or
disappears. Compare presence, not value: a token refresh rewrites the session and
would otherwise cause needless re-renders.

### 5. Long-lived pages (dashboards)

The same rules, with three differences.

**Peek only while nothing is on screen.** A later refresh (window focus, a
storage change) must not repaint an older saved copy over a live answer:

```js
peek: () => (account ? null : peekAccount()),
```

**Render local data before any worker message.** Friend Sweeper's table draws
from storage, then asks `getSchedule` for the worker's defaults.

**Review every control that reads the account.** Code written when the account
always arrived first can misread "not yet known". Here, an unknown plan would
have read as "free, no removals left" and hidden CSV export behind an upgrade
prompt. With `planUnknown`, plan badges and locks are left alone, export asks the
user to wait, and the removal pre-check is skipped because the worker enforces
the allowance anyway. Where the client alone enforces a limit (CSV export),
note that a cached plan is trusted for the same grace period the worker allows.

Where refreshes and edits can overlap, add a sequence ticket: take a number before each read, and apply a result only if no later
read or local edit has taken one since. The CRM dashboard does this with
`peekStore()` and `storeSeqRef`, shows a "Syncing latest changes…" pill after
150 ms, and a dismissible "Can't reach Google Drive" note.

## How each extension does it

| | CRM (`public/popup.js`) | Friend Sweeper (popup and dashboard) |
|---|---|---|
| Static placeholder | Header only | Header plus "Loading…" |
| Sign-in gate | Session key in storage | Session key in storage |
| Cached data | Source cache (whole store) | Entitlement as saved, plus `popupSnapshot` counts |
| Background load | `GET_ACCOUNT` and `GET_STORE` in parallel | `getAccount`, and a recount of the friend list |
| Syncing note | "Syncing…" in the Sync row, at once | "Updating…" after 1 s |
| Failure | Keeps the screen | Keeps the screen and says so |
| Excluded | Team workspace contacts | Other accounts' plan, Pro past 7 days |
| Ordering | Hand-written in `bootFromLocal` | `cacheFirst` helper |
| Also applied to | Dashboard | Dashboard |

Friend Sweeper's dashboard used to run `loadAccount().then(load)`, holding the
friend table until the plan check finished. The two now run side by side.

## Testing

`npm test` here uses only `node:test`; no dependencies or browser.

### Ordering (`test/cache-first.test.mjs`)

Drive `peek` and `load` with promises you resolve by hand. Cover:

| Case | Expected |
|---|---|
| Peek resolves, load pending | Cache painted |
| Load, then peek | Only live painted |
| Load rejects or returns null before peek | Cache painted, then "failed" |
| Peek returns null or throws | Only live painted |
| Load slower than `slowMs` | "slow", then live |
| Run superseded | Nothing painted |

### The real page (`test/popup.test.mjs`)

Run the shipped scripts in `node:vm` against a stub DOM built from the shipped
HTML, and a stub `chrome` whose `sendMessage` **does not answer until the test
says so**. That one choice is what proves the first paint needs no worker. Cover:

- Static HTML has visible content with no script run.
- Signed in and signed out both draw while the worker is silent.
- The live answer replaces the cached one; a revoked session shows the gate.
- A rejected message keeps the screen and does not sign the user out.
- Untrusted cache entries show "Checking…".
- The snapshot is recomputed and saved.
- Duplicated storage keys match; wipe removes the snapshot.

### Long-lived pages (`test/dashboard.test.mjs`)

Runs the shipped `dashboard.js` with a permissive stub DOM and a worker that
never answers. Covers the table and account drawing anyway, the sign-in lock,
and the controls that read an unconfirmed plan.

### Time limits (`test/license.test.mjs`)

Stub `fetch` to settle only when its signal aborts, and `AbortSignal.timeout` to
record the limit and abort at once. A request without a signal fails the test, as
does a downgrade or sign-out after a timeout. The CRM's equivalent is
`packages/extension/src/firstPaint.test.ts`, which also asserts that a peek never
calls `fetch`.

### By hand, before release

1. Load `build/` and sign in, then open the popup once to save the snapshot.
2. At `chrome://extensions`, wait for the service worker to show as inactive and
   open the popup, then the dashboard: both should fill at once.
3. Open the worker's DevTools, set Network to **Offline**, and expire the cached
   plan from its console so the next open has to try the network:
   ```js
   const { nafsEntitlement: e } = await chrome.storage.local.get("nafsEntitlement");
   await chrome.storage.local.set({ nafsEntitlement: { ...e, checkedAt: 0 } });
   ```
   With a Free account the plan should still show. A Pro entry expired this far
   is past the grace period and shows "Checking your plan…", which is intended.
4. Sign out: the gate appears, and stays on reopen.
5. Delete all data: the next open must not show the old counts.

## Adoption checklist

- [ ] Static HTML shows a placeholder
- [ ] Nothing is awaited before the local read
- [ ] Local read and background load start together
- [ ] A late cache read cannot overwrite a live answer
- [ ] Failure keeps the screen and says so
- [ ] Cache is rejected for another account or workspace, and past its trust window
- [ ] No permission decision and no write uses cached data
- [ ] Sign-out and wipe invalidate it
- [ ] Every awaited request has a time limit
- [ ] Tests run with a worker that never answers

## Toward a shared library

1. **Share as is:** `cache-first.js` and its test. It is a classic script that
   sets `globalThis.cacheFirst`, so it loads with a `<script>` tag or
   `importScripts`. The CRM's React dashboard would want a small ES module export
   and a hook around it.
2. **Keep per product:** `peek`, `load`, `paint`, storage keys and trust rules.
3. **Possible next pieces:** a snapshot helper (read, recompute, save), a fetch
   wrapper with the standard limits, and the sync pill.
4. **How to share** is undecided. With no bundler in Friend Sweeper, the simplest
   start is copying the file into each repo, with a test that fails when a copy
   drifts from the source.
5. **CRM changes to consider when adopting it:** a visible placeholder in
   `popup.html`, and an explicit "showing saved copy" note in the popup.
