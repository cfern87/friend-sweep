// Toolbar popup. Draws from chrome.storage.local first — no worker, no network —
// then swaps in the real answers (shared/, docs/CACHE_FIRST_DISPLAY.md).
// Display only: nothing here decides what the account may do; the background
// worker checks that itself on every command.

const $ = (id) => document.getElementById(id);

// The counts as last shown, so opening the popup needn't read the whole friend
// list before it can draw them. sync.js removes it on a wipe.
const SNAPSHOT_KEY = "popupSnapshot";

try { $("version").textContent = "v" + chrome.runtime.getManifest().version; } catch (e) { /* cosmetic */ }

function esc(s) {
  return String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

// ------------------------------------------------------------- account

function paintAccount(a) {
  $("booting").classList.add("hidden");
  $("signedOut").classList.toggle("hidden", !!a.signedIn);
  $("signedIn").classList.toggle("hidden", !a.signedIn);
  $("signOut").classList.toggle("hidden", !a.signedIn);
  $("account").classList.toggle("hidden", !a.signedIn);
  if (!a.signedIn) return;

  if (a.planUnknown) {
    $("acct").innerHTML = `${esc(a.email)}<br>Checking your plan…`;
  } else {
    const usage = a.isPro
      ? "Unlimited removals"
      : `<b>${a.removalsRemaining ?? 0}</b> of ${a.removalsLimit ?? 40} free removals left this month`;
    $("acct").innerHTML =
      `<span class="plan${a.isPro ? " pro" : ""}">${a.isPro ? "Pro" : "Free"}</span>${esc(a.email)}<br>${usage}`;
  }
  $("upgrade").classList.toggle("hidden", !!a.isPro || !!a.planUnknown);
}

// ------------------------------------------------------------- counts

async function peekStats() {
  return (await chrome.storage.local.get(SNAPSHOT_KEY))[SNAPSHOT_KEY] || null;
}

async function loadStats() {
  const { friends = {}, engagement = {} } = await chrome.storage.local.get(["friends", "engagement"]);
  const stats = {
    total: Object.keys(friends).length,
    events: Object.keys(engagement).length,
    removed: Object.values(friends).filter((f) => f.removedAt).length,
  };
  // Not awaited: saving the copy for next time must not delay this paint.
  chrome.storage.local.set({ [SNAPSHOT_KEY]: stats }).catch(() => {});
  return stats;
}

function paintStats(s) {
  $("stat").innerHTML = s.total
    ? `<b>${Number(s.total)}</b> friends scanned · <b>${Number(s.events)}</b> events · <b>${Number(s.removed)}</b> removed`
    : "No scans yet — open the dashboard to start.";
}

// ------------------------------------------------------------- render

function note(text) {
  $("note").textContent = text;
  $("note").classList.toggle("hidden", !text);
}

// Bumped on every render, so answers for an earlier one (before a sign-out)
// are dropped instead of painted.
let generation = 0;

function render() {
  const mine = ++generation;
  const isCurrent = () => mine === generation;
  let painted = false;
  note("");

  const account = cacheFirst({
    peek: peekAccount,
    load: () => fetchAccount(),
    paint: (a) => {
      painted = true;
      paintAccount(a);
    },
    onState: (state) => {
      if (state === "live") note("");
      else if (!painted) {
        $("booting").textContent =
          state === "slow" ? "Still loading…" : "Couldn't load your account. Close this and try again.";
      } else {
        note(state === "slow" ? "Updating…" : "Couldn't refresh — showing saved info.");
      }
    },
    isCurrent,
  });

  const stats = cacheFirst({ peek: peekStats, load: loadStats, paint: paintStats, isCurrent });

  return Promise.all([account, stats]);
}

// ------------------------------------------------------------- actions

$("signIn").addEventListener("click", () => {
  chrome.runtime.sendMessage({ cmd: "signIn" });
  window.close();
});
$("open").addEventListener("click", () => {
  chrome.runtime.sendMessage({ cmd: "openDashboard" });
  window.close();
});
$("upgrade").addEventListener("click", () => {
  chrome.runtime.sendMessage({ cmd: "openBilling" });
  window.close();
});
$("account").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.sendMessage({ cmd: "openAccount" });
  window.close();
});
$("help").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.sendMessage({ cmd: "openSupport" });
  window.close();
});
$("signOut").addEventListener("click", async (e) => {
  e.preventDefault();
  await chrome.runtime.sendMessage({ cmd: "signOut" });
  render();
});

// Signed in or out elsewhere while the popup is open. Appearing or disappearing
// only: a token refresh also rewrites the session.
chrome.storage.onChanged.addListener((changes, area) => {
  const c = area === "local" && changes[SESSION_KEY];
  if (c && !c.oldValue !== !c.newValue) render();
});

render();
