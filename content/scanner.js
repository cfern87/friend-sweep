// Not Another Friend Sweeper content script (FriendSweep engine).
// Runs on facebook.com. On load it asks the background worker whether a job
// is assigned to this tab, then executes it: scanning the friends list,
// scanning timeline engagement, or performing a single unfriend.
//
// Facebook's DOM is obfuscated and changes regularly, so every lookup here
// uses role/aria attributes and visible text (English UI) with fallbacks.

(() => {
  if (window.__friendSweepLoaded) return;
  window.__friendSweepLoaded = true;

  let aborted = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (min, max) => min + Math.random() * (max - min);

  const DEBUG = window.__FRIENDSWEEP_DEBUG !== false;
  const log = (...a) => DEBUG && console.log("[FriendSweep/scan]", ...a);
  const warn = (...a) => console.warn("[FriendSweep/scan]", ...a);

  // ------------------------------------------------------------- HUD

  let hud = null;
  // Removals and scans dim the whole page and show a large "don't close
  // this window" notice instead of the small pill, because closing the tab
  // partway leaves the job half done. Set by each job's entry point; null
  // means the pill.
  let overlayKind = null; // "removal" | "scan" | "engagement"
  const OVERLAY_TEXT = {
    removal: {
      title: "Removing friends — don't close this window",
      sub: "Closing this window or tab stops the removal partway through. Leave it open and don't click on the page; it will tell you when it's finished.",
      done: "All done — this window closes by itself",
      stop: "Stop removing",
      confirm: "Stop removing friends?\n\nAnyone already removed stays removed.",
    },
    scan: {
      title: "Scanning friends — don't close this window",
      sub: "Closing this window or tab stops the scan partway through. Leave it open and don't click on the page; it will tell you when it's finished. The page reloads a couple of times along the way.",
      done: "Friend scan finished",
      stop: "Stop scanning",
      confirm: "Stop scanning friends?\n\nAnything found so far is kept.",
    },
    engagement: {
      title: "Scanning engagement — don't close this window",
      sub: "Closing this window or tab stops the scan partway through. Leave it open and don't click on the page; it will tell you when it's finished. A long look-back can take a while.",
      done: "Engagement scan finished",
      stop: "Stop scanning",
      confirm: "Stop scanning engagement?\n\nAnything found so far is kept.",
    },
  };
  let overlay = null;

  // While a removal or scan is running, closing or reloading this tab asks the
  // browser's "Leave site?" question first. The guard is dropped before every
  // message that lets the background worker move or close the tab itself
  // (next profile or scan page, fallback, finish, stop), so the extension never trips it.
  // Browsers only show the question once the page has had a click or key
  // press, and they use their own wording, not ours.
  let closeGuard = false;
  function onBeforeUnload(e) {
    e.preventDefault();
    e.returnValue = "";
    return "";
  }
  function setCloseGuard(on) {
    if (on === closeGuard) return;
    closeGuard = on;
    if (on) window.addEventListener("beforeunload", onBeforeUnload);
    else window.removeEventListener("beforeunload", onBeforeUnload);
  }

  function showHud(text) {
    // A stopped job can still be finishing its last step; don't let it bring
    // the notice back after the abort cleared it.
    if (aborted) return;
    if (overlayKind) return showOverlay(text);
    if (!hud) {
      hud = document.createElement("div");
      hud.className = "friendsweep-hud";
      document.documentElement.appendChild(hud);
    }
    hud.textContent = "Not Another Friend Sweeper — " + text;
  }

  function showOverlay(text) {
    ensureOverlay();
    const finished = /^done\b/i.test(text);
    const words = OVERLAY_TEXT[overlayKind];
    overlay.classList.toggle("is-done", finished);
    overlay.querySelector(".friendsweep-overlay-title").textContent = finished
      ? words.done
      : words.title;
    overlay.querySelector(".friendsweep-overlay-sub").textContent = finished
      ? ""
      : words.sub;
    overlay.querySelector(".friendsweep-overlay-status").textContent = text;
    // A scan has no progress panel to hide its Stop button when it's over.
    if (overlayKind !== "removal") overlay.querySelector(".friendsweep-progress-stop").hidden = finished;
    renderProgress();
  }

  function ensureOverlay() {
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "friendsweep-overlay" + (overlayKind === "removal" ? "" : " is-scan");
      overlay.innerHTML =
        '<div class="friendsweep-overlay-card" role="alertdialog">' +
        '<div class="friendsweep-overlay-brand">Not Another Friend Sweeper</div>' +
        '<div class="friendsweep-overlay-title"></div>' +
        '<div class="friendsweep-overlay-sub"></div>' +
        '<div class="friendsweep-progress">' +
        '<div class="friendsweep-progress-bar"><span class="ok"></span><span class="bad"></span></div>' +
        '<div class="friendsweep-progress-stats"></div>' +
        '<div class="friendsweep-progress-next"></div>' +
        '<div class="friendsweep-progress-daily"></div>' +
        '<div class="friendsweep-progress-actions">' +
        '<button type="button" class="friendsweep-progress-toggle" aria-expanded="false">Show who\'s left</button>' +
        '<button type="button" class="friendsweep-progress-stop"></button>' +
        "</div>" +
        '<ul class="friendsweep-progress-list" hidden></ul>' +
        "</div>" +
        '<div class="friendsweep-overlay-status" aria-live="polite"></div>' +
        "</div>";
      overlay.querySelector(".friendsweep-progress-toggle").addEventListener("click", toggleProgressList);
      const stop = overlay.querySelector(".friendsweep-progress-stop");
      stop.textContent = OVERLAY_TEXT[overlayKind].stop;
      stop.addEventListener("click", stopJob);
      document.documentElement.appendChild(overlay);
      // Rows may have been queued before the overlay existed.
      if (progress) progress.items.forEach((item) => overlay.querySelector(".friendsweep-progress-list").appendChild(item.el));
    }
  }

  function hideHud() {
    setCloseGuard(false);
    if (hud) hud.remove();
    hud = null;
    stopProgressTimer();
    progress = null;
    if (overlay) overlay.remove();
    overlay = null;
  }

  // ------------------------------------------------------------- progress
  // The live progress panel inside the removal overlay. It mirrors the
  // dashboard's removal banner: how many are done, failed and left, the
  // countdown to the next friend, and today's count against the daily safety
  // limit. Each row of the list is one friend in the queue.

  let progress = null; // { items: [{ name, state, el }], current, nextAt, dailyStart, dailyCap, paceSec, finished }
  let progressTimer = null;

  const PROGRESS_LABELS = {
    waiting: "waiting",
    working: "removing…",
    removed: "removed ✓",
    failed: "failed ✗",
    skipped: "skipped",
  };

  function startProgress(names, daily, paceSec) {
    stopProgressTimer();
    setCloseGuard(true);
    ensureOverlay();
    const list = overlay.querySelector(".friendsweep-progress-list");
    const items = names.map((name) => {
      const li = document.createElement("li");
      const nameEl = document.createElement("span");
      nameEl.className = "friendsweep-progress-name";
      nameEl.textContent = name || "Friend";
      const stateEl = document.createElement("span");
      stateEl.className = "friendsweep-progress-state";
      li.append(nameEl, stateEl);
      if (list) list.appendChild(li);
      return { name: name || "Friend", state: "waiting", el: li, stateEl, error: "" };
    });
    progress = {
      items,
      current: -1,
      nextAt: 0,
      dailyStart: (daily && daily.today) || 0,
      dailyCap: (daily && daily.cap) || 0,
      paceSec: paceSec || 0,
      finished: false,
    };
    progressTimer = setInterval(renderProgress, 250);
    renderProgress();
  }

  // Legacy one-friend-per-tab flow: this tab only sees the current friend, so
  // the totals come from the job and there is no per-friend list to show.
  function startSingleProgress(name, job, daily) {
    const p = (job && job.progress) || {};
    const finishedSoFar = (p.done || 0) + (p.failed || 0);
    const total = Math.max(p.total || 0, finishedSoFar + 1);
    startProgress(Array.from({ length: total }, (_, i) => (i === finishedSoFar ? name : "")), daily, 0);
    progress.noList = true;
    progress.items.forEach((item, i) => {
      if (i < (p.done || 0)) item.state = "removed";
      else if (i < finishedSoFar) item.state = "failed";
    });
    progress.items[finishedSoFar].state = "working";
    progress.current = finishedSoFar;
    if (job && job.nextStepAt > Date.now()) progress.nextAt = job.nextStepAt;
    renderProgress();
  }

  function setItemState(index, state, error) {
    if (!progress || !progress.items[index]) return;
    const item = progress.items[index];
    item.state = state;
    item.error = error || "";
    item.el.dataset.state = state;
    item.stateEl.textContent = PROGRESS_LABELS[state] || state;
    item.el.title = state === "failed" && item.error ? item.error : "";
    renderProgress();
  }

  function stopProgressTimer() {
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = null;
  }

  function fmtDuration(sec) {
    if (sec < 60) return `${Math.max(0, Math.round(sec))}s`;
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function renderProgress() {
    if (!overlay || !progress) return;
    const p = progress;
    const items = p.items;
    const total = items.length;
    const count = (state) => items.filter((i) => i.state === state).length;
    const done = count("removed");
    const failed = count("failed");
    const left = total - done - failed - count("skipped");
    const pct = (n) => (total ? `${(100 * n) / total}%` : "0%");

    const bar = overlay.querySelector(".friendsweep-progress-bar");
    bar.firstElementChild.style.width = pct(done);
    bar.lastElementChild.style.width = pct(failed);

    const now = Date.now();
    const parts = [`${done} of ${total} removed`];
    if (failed) parts.push(`${failed} failed`);
    if (left > 0) parts.push(`${left} left`);
    if (left > 0 && p.paceSec) parts.push(`about ${fmtDuration(left * p.paceSec)} to go`);
    overlay.querySelector(".friendsweep-progress-stats").textContent = parts.join(" · ");

    let next = "";
    if (p.finished) next = "Finished";
    else if (p.current >= 0 && items[p.current]) next = `Removing ${items[p.current].name}…`;
    else if (p.nextAt > now) next = `Next friend in ${fmtDuration((p.nextAt - now) / 1000)}`;
    else if (left > 0) next = "Next friend up now";
    overlay.querySelector(".friendsweep-progress-next").textContent = next;

    const daily = p.dailyCap
      ? `Today: ${p.dailyStart + done} of ${p.dailyCap} (daily safety limit)`
      : "";
    overlay.querySelector(".friendsweep-progress-daily").textContent = daily;

    const stop = overlay.querySelector(".friendsweep-progress-stop");
    stop.hidden = p.finished;
    const toggle = overlay.querySelector(".friendsweep-progress-toggle");
    toggle.hidden = !total || p.noList;
    overlay.querySelector(".friendsweep-progress").classList.toggle("is-finished", p.finished);
  }

  function toggleProgressList() {
    if (!overlay) return;
    const list = overlay.querySelector(".friendsweep-progress-list");
    const toggle = overlay.querySelector(".friendsweep-progress-toggle");
    const open = list.hidden;
    list.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "Hide list" : "Show who's left";
    if (open && progress) {
      // Keep the friend being worked on in view.
      const cur = progress.items[progress.current];
      if (cur) cur.el.scrollIntoView({ block: "nearest" });
    }
  }

  async function stopJob() {
    if (!confirm(OVERLAY_TEXT[overlayKind].confirm)) return;
    const stop = overlay && overlay.querySelector(".friendsweep-progress-stop");
    if (stop) {
      stop.disabled = true;
      stop.textContent = "Stopping…";
    }
    // The background worker tells this tab to abort, which clears the overlay.
    setCloseGuard(false);
    await send({ cmd: "cancelJob" });
  }

  // ------------------------------------------------------------- helpers

  const PROFILE_PATH_BLACKLIST = new Set([
    "friends", "photos", "photo", "videos", "watch", "groups", "gaming",
    "marketplace", "events", "pages", "stories", "story", "reel", "reels",
    "me", "messages", "notifications", "search", "settings", "bookmarks",
    "memories", "fundraisers", "saved", "help", "policies", "privacy",
    "business", "ads", "games", "live", "places", "media", "hashtag",
    "sharer.php", "dialog", "login", "recover", "checkpoint", "l.php",
    "people", "public", "directory", "pg", "profile.php",
  ]);

  // Normalize any facebook link into a canonical profile key, or null if it
  // isn't a profile link. Keys look like "id:123456" or "u:john.doe".
  function profileKeyFromHref(href) {
    let u;
    try {
      u = new URL(href, location.origin);
    } catch (e) {
      return null;
    }
    if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;

    if (u.pathname === "/profile.php") {
      const id = u.searchParams.get("id");
      return id ? { key: "id:" + id, url: "https://www.facebook.com/profile.php?id=" + id } : null;
    }
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length !== 1) return null;
    const seg = segs[0];
    if (PROFILE_PATH_BLACKLIST.has(seg.toLowerCase())) return null;
    if (!/^[A-Za-z0-9.\-]+$/.test(seg)) return null;
    return { key: "u:" + seg.toLowerCase(), url: "https://www.facebook.com/" + seg };
  }

  function visibleText(el) {
    return (el.textContent || "").replace(/\s+/g, " ").trim();
  }

  // Short labels of the buttons under `root`, for the removal failure log: shows
  // what Facebook rendered when an expected button wasn't there.
  function buttonLabels(root, sel = '[role="button"]') {
    const out = [];
    for (const el of root.querySelectorAll(sel)) {
      const s = (el.getAttribute("aria-label") || visibleText(el)).trim();
      if (s && s.length < 40 && !out.includes(s)) out.push(s);
      if (out.length >= 25) break;
    }
    return out.map((s) => JSON.stringify(s)).join(", ") || "(none)";
  }

  // Find clickable elements by role + exact/regex text or aria-label.
  function findByText(root, roles, matcher) {
    const sel = roles.map((r) => `[role="${r}"]`).join(",");
    const test = (s) =>
      typeof matcher === "string"
        ? s.toLowerCase() === matcher.toLowerCase()
        : matcher.test(s);
    for (const el of root.querySelectorAll(sel)) {
      const label = el.getAttribute("aria-label") || "";
      const text = visibleText(el);
      if ((label && test(label)) || (text && text.length < 80 && test(text))) {
        return el;
      }
    }
    return null;
  }

  async function waitFor(fn, timeoutMs = 10000, pollMs = 300) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (aborted) throw new Error("aborted");
      const v = fn();
      if (v) return v;
      await sleep(pollMs);
    }
    return null;
  }

  function realClick(el) {
    el.scrollIntoView({ block: "center" });
    for (const type of ["mousedown", "mouseup", "click"]) {
      el.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, view: window })
      );
    }
  }

  function send(msg) {
    return chrome.runtime.sendMessage(msg).catch(() => null);
  }

  // ------------------------------------------------------------- friend scan

  // Every scan page (friends list, recently added, activity log, timeline) shows
  // the full-page notice and asks before the tab is closed.
  function startScanOverlay(kind = "scan") {
    overlayKind = kind;
    setCloseGuard(true);
  }

  // A page's last result makes the background worker move this tab to the next
  // page or close it, so let the tab go first.
  function sendScanDone(msg) {
    setCloseGuard(false);
    return send({ ...msg, done: true });
  }

  // Anchor texts that point at a profile but are NOT the person's name:
  // the "N mutual friends" link, follower counts, action buttons, etc.
  const NAME_NOISE_RE =
    /^(\d[\d,.]*\s+mutual friends?|\d[\d,.]*\s+(followers?|friends|following)|mutual friends?|follow|following|add friend|message|friends|unfriend|see all|view profile)$/i;

  function isValidName(t) {
    return (
      !!t && t.length > 1 && t.length < 60 && !NAME_NOISE_RE.test(t.trim()) &&
      !/^\d[\d,.]*$/.test(t.trim()) // bare numbers are never names
    );
  }

  function extractFriends(selfUrl) {
    const root = document.querySelector('[role="main"]') || document.body;
    const byKey = new Map();
    for (const a of root.querySelectorAll("a[href]")) {
      const prof = profileKeyFromHref(a.href);
      if (!prof) continue;
      if (selfUrl && prof.url === selfUrl) continue;
      const entry = byKey.get(prof.key) || { ...prof, name: "", photo: "" };
      const img = a.querySelector("img");
      if (img) {
        if (!entry.photo) entry.photo = img.src || "";
        const alt = (img.alt || "").trim();
        if (!entry.name && isValidName(alt)) entry.name = alt;
      }
      // The name anchor is short plain text; the first valid candidate wins
      // (avatar alt is checked above, name link next, noise links rejected).
      const text = visibleText(a);
      if (!entry.name && isValidName(text)) entry.name = text;
      byKey.set(prof.key, entry);
    }
    // Drop obvious non-friend links that slipped through (no name at all).
    return [...byKey.values()].filter((f) => f.name);
  }

  // Map a GraphQL friend record ({ name, photo, url, profileId }) onto the same
  // canonical key the DOM scan uses, so records from either path merge cleanly.
  function keyForGraphFriend(rec) {
    if (rec.url) {
      const p = profileKeyFromHref(rec.url);
      if (p) return p;
    }
    if (rec.profileId) {
      return {
        key: "id:" + rec.profileId,
        url: "https://www.facebook.com/profile.php?id=" + rec.profileId,
      };
    }
    return null;
  }

  // Fast path: list the entire friends collection through Facebook's own
  // GraphQL API (cursor pagination, no scrolling). Returns true on success;
  // false hands control back to the DOM scroll-scan below with nothing lost.
  async function runFriendScanGraph(selfUrl) {
    const G = window.FriendSweepGraph;
    if (!G) {
      warn("friend scan: graph client not present — using DOM scan");
      return false;
    }

    showHud("scanning friends (fast API mode)… don't touch this tab");
    if (!(await G.waitForReady(12000))) {
      warn("friend scan: no boilerplate captured within 12s — using DOM scan");
      return false;
    }

    // The friends collection paginates from an opaque token that only
    // Facebook's own pagination request reveals. Nudge the page to fire one by
    // scrolling, then read the token the interceptor captured (any friends-list
    // pagination query variant).
    let token = G.getFriendsToken();
    for (let i = 0; i < 10 && !token; i++) {
      if (aborted) return false;
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(jitter(900, 1600));
      token = G.getFriendsToken();
    }
    if (!token) {
      warn("friend scan: never captured the friends collection token — using DOM scan (this means removals won't get numeric ids from the API path)");
      return false;
    }
    log("friend scan: using API path with collection token");

    const byKey = new Map();
    const snapshot = () =>
      [...byKey.values()].filter((f) => f.name || f.profileId);

    let result;
    try {
      result = await G.scanFriends({
        token,
        onBatch: async (batch) => {
          if (aborted) throw new Error("aborted");
          // Collect only THIS page's entries to stream (not the whole cumulative
          // list each time — that is O(n²) for large friend lists). The
          // background upserts by key, so partial updates are safe.
          const pageEntries = [];
          for (const rec of batch) {
            const k = keyForGraphFriend(rec);
            if (!k) continue;
            if (selfUrl && k.url === selfUrl) continue;
            const entry = byKey.get(k.key) || { ...k, name: "", photo: "" };
            if (!entry.name && isValidName(rec.name)) entry.name = rec.name;
            if (!entry.photo && rec.photo) entry.photo = rec.photo;
            if (rec.profileId) entry.profileId = String(rec.profileId);
            byKey.set(k.key, entry);
            pageEntries.push(entry);
          }
          showHud(`scanning friends (fast API mode)… ${byKey.size} found`);
          if (pageEntries.length)
            await send({ cmd: "friendScanResult", friends: pageEntries, phase: "all", done: false });
        },
      });
    } catch (e) {
      if (e && e.message === "aborted") return true; // aborted: nothing more to do
      warn("friend scan: API pagination failed — using DOM scan:", (e && e.message) || e);
      return false; // any API failure → fall back to DOM
    }
    if (!result || !result.ok) return false;

    const friends = snapshot();
    if (!friends.length) return false; // empty API result is suspicious; use DOM
    const withId = friends.filter((f) => f.profileId).length;
    log("friend scan: captured", friends.length, "friends via API,", withId, "with numeric ids");
    await sendScanDone({ cmd: "friendScanResult", friends, phase: "all", complete: !!result.complete });
    showHud(`${friends.length} friends captured via API — now capturing friend order…`);
    await sleep(3000);
    hideHud();
    return true;
  }

  async function runFriendScan(selfUrl, phase) {
    startScanOverlay();
    // The full-list phase can use the fast GraphQL path; the "recent order"
    // phase relies on the Recently-Added tab's DOM ordering, so it stays below.
    if (phase !== "recent") {
      try {
        if (await runFriendScanGraph(selfUrl)) return;
      } catch (e) {
        if (e && e.message === "aborted") return;
        // fall through to the DOM scan
      }
    }

    const what =
      phase === "recent" ? "capturing friend order (recently added)" : "scanning friends";
    showHud(`${what}… don't touch this tab`);
    let stableRounds = 0;
    let lastCount = 0;
    let lastHeight = 0;

    while (stableRounds < 6) {
      if (aborted) return;
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(jitter(1200, 2200));

      const friends = extractFriends(selfUrl);
      if (friends.length !== lastCount) {
        await send({ cmd: "friendScanResult", friends, phase, done: false });
      }
      showHud(`${what}… ${friends.length} found`);

      const h = document.body.scrollHeight;
      if (friends.length === lastCount && h === lastHeight) stableRounds++;
      else stableRounds = 0;
      lastCount = friends.length;
      lastHeight = h;
    }

    const friends = extractFriends(selfUrl);
    await sendScanDone({ cmd: "friendScanResult", friends, phase });
    if (phase === "recent") {
      showHud(`friend order captured for ${friends.length} friends — now capturing friend dates…`);
    } else {
      showHud(`${friends.length} friends captured — now capturing friend order…`);
    }
    await sleep(4000);
    hideHud();
  }

  // ------------------------------------------------------------- friend dates
  // Parses the Activity Log (category FRIENDS), which lists entries like
  // "Christopher Fern became friends with Fred Smith." grouped under date
  // headers ("July 22, 2026"). This yields real friendship dates.

  const DATE_HEADER_RE =
    /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/;

  function collectDateHeaders(root) {
    const headers = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (const el of root.querySelectorAll("h1,h2,h3,h4,span,div")) {
      if (el.firstElementChild) continue; // innermost text holders only
      const t = visibleText(el);
      if (!t || t.length > 40) continue;
      let ts = null;
      if (DATE_HEADER_RE.test(t)) {
        const d = new Date(t);
        if (!isNaN(d)) ts = d.getTime();
      } else if (/^today$/i.test(t)) {
        ts = today.getTime();
      } else if (/^yesterday$/i.test(t)) {
        ts = today.getTime() - 86400000;
      }
      if (ts !== null) headers.push({ el, ts });
    }
    return headers; // already in document order
  }

  function extractFriendDates(seenRows) {
    const root = document.querySelector('[role="main"]') || document.body;
    const headers = collectDateHeaders(root);
    const entries = [];

    for (const el of root.querySelectorAll("div,span,li")) {
      const text = el.textContent || "";
      if (!/became friends with/i.test(text)) continue;
      // Only the innermost element holding the sentence.
      let minimal = true;
      for (const c of el.children) {
        if (/became friends with/i.test(c.textContent || "")) {
          minimal = false;
          break;
        }
      }
      if (!minimal || seenRows.has(el)) continue;

      const m = visibleText(el).match(/became friends with (.+?)\.?$/i);
      if (!m) continue;
      const friendName = m[1].trim();
      if (!friendName || friendName.length > 80) continue;

      // Date = nearest header above this row.
      let ts = null;
      for (const h of headers) {
        if (h.el.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) ts = h.ts;
        else break;
      }
      if (ts === null) continue;

      // Try to resolve the friend's profile link: an anchor in the row (or
      // its enclosing card) whose text or avatar alt matches the name.
      let prof = null;
      const card = el.closest('div[role="article"]') || el.parentElement || el;
      for (const a of card.querySelectorAll("a[href]")) {
        const p = profileKeyFromHref(a.href);
        if (!p) continue;
        const label =
          visibleText(a) || (a.querySelector("img") && a.querySelector("img").alt) || "";
        if (label.trim() === friendName) {
          prof = p;
          break;
        }
      }

      seenRows.add(el);
      entries.push({
        key: prof ? prof.key : null,
        url: prof ? prof.url : null,
        name: friendName,
        friendedAt: ts,
      });
    }
    return entries;
  }

  async function runFriendDatesScan() {
    startScanOverlay();
    showHud("scanning friendship dates… don't touch this tab");
    const seenRows = new WeakSet();
    let total = 0;
    let stableRounds = 0;
    let lastHeight = 0;

    while (stableRounds < 6) {
      if (aborted) return;
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(jitter(1400, 2400));

      const entries = extractFriendDates(seenRows);
      if (entries.length) {
        total += entries.length;
        await send({ cmd: "friendDatesResult", entries, done: false });
      }
      showHud(`scanning friendship dates… ${total} dated`);

      const h = document.body.scrollHeight;
      if (!entries.length && h === lastHeight) stableRounds++;
      else stableRounds = 0;
      lastHeight = h;
    }

    await sendScanDone({ cmd: "friendDatesResult", entries: [] });
    showHud(`done — ${total} friendship dates captured. You can close this tab.`);
    await sleep(4000);
    hideHud();
  }

  // ------------------------------------------------------------- engagement

  function getPostArticles() {
    // Top-level posts. Comments are also role="article" but carry an
    // aria-label starting with "Comment", so exclude those.
    let posts = [...document.querySelectorAll("div[aria-posinset]")];
    if (!posts.length) {
      posts = [...document.querySelectorAll('div[role="article"]')].filter((el) => {
        const label = el.getAttribute("aria-label") || "";
        if (/^comment/i.test(label)) return false;
        return !el.parentElement.closest('div[role="article"]');
      });
    }
    return posts;
  }

  function postIdOf(post) {
    for (const a of post.querySelectorAll("a[href]")) {
      const href = a.href;
      const m =
        href.match(/\/posts\/([\w:]+)/) ||
        href.match(/story_fbid=([\w:]+)/) ||
        href.match(/fbid=(\d+)/) ||
        href.match(/\/(?:videos|reel)\/(\d+)/);
      if (m) return m[1];
    }
    // Fallback: stable-ish hash of the post's text.
    const t = visibleText(post).slice(0, 200);
    let h = 0;
    for (let i = 0; i < t.length; i++) h = ((h << 5) - h + t.charCodeAt(i)) | 0;
    return "hash:" + (h >>> 0).toString(36);
  }

  // Parse Facebook's timestamp strings: "5m", "3h", "2d", "1w", "Yesterday",
  // "June 5", "June 5 at 4:30 PM", "May 12, 2025". Returns ms or null.
  function parseFbTimestamp(s) {
    if (!s) return null;
    s = s.replace(/ /g, " ").replace(/\s+/g, " ").trim();
    let m;
    if (/^just now$/i.test(s)) return Date.now();
    if ((m = s.match(/^(\d+)\s*(?:m|min|mins|minutes?)( ago)?$/i)))
      return Date.now() - m[1] * 60000;
    if ((m = s.match(/^(\d+)\s*(?:h|hrs?|hours?)( ago)?$/i)))
      return Date.now() - m[1] * 3600000;
    if ((m = s.match(/^(\d+)\s*(?:d|days?)( ago)?$/i)))
      return Date.now() - m[1] * 86400000;
    if ((m = s.match(/^(\d+)\s*(?:w|wks?|weeks?)( ago)?$/i)))
      return Date.now() - m[1] * 7 * 86400000;
    if ((m = s.match(/^(\d+)\s*(?:y|yrs?|years?)( ago)?$/i)))
      return Date.now() - m[1] * 365 * 86400000;
    if (/^yesterday\b/i.test(s)) return Date.now() - 86400000;

    // Absolute dates. Strip the "at 4:30 PM" part; day precision is enough.
    const cleaned = s.replace(/\s+at\s+.+$/i, "");
    if (!/^[A-Z][a-z]+ \d{1,2}(, \d{4})?$/.test(cleaned)) return null;
    const hasYear = /\d{4}/.test(cleaned);
    const d = new Date(hasYear ? cleaned : `${cleaned}, ${new Date().getFullYear()}`);
    if (isNaN(d)) return null;
    let ts = d.getTime();
    // "June 5" with no year that lands in the future means last year.
    if (!hasYear && ts > Date.now() + 86400000) {
      const prev = new Date(`${cleaned}, ${new Date().getFullYear() - 1}`);
      if (!isNaN(prev)) ts = prev.getTime();
    }
    return ts;
  }

  function postDateOf(post) {
    // The timestamp is the permalink anchor. Its aria-label is usually the
    // cleanest source; innerText skips the hidden junk spans Facebook
    // injects into timestamp text to deter scraping.
    const candidates = [];
    for (const a of post.querySelectorAll("a[href]")) {
      if (!/\/posts\/|story_fbid=|fbid=|\/videos\/|\/reel\//.test(a.href)) continue;
      const label = a.getAttribute("aria-label");
      if (label) candidates.push(label);
      const t = (a.innerText || "").trim();
      if (t && t.length < 40) candidates.push(t);
    }
    for (const c of candidates) {
      const ts = parseFbTimestamp(c);
      if (ts !== null) return ts;
    }
    return null;
  }

  function collectProfileKeys(root, selfUrl, out) {
    for (const a of root.querySelectorAll("a[href]")) {
      const prof = profileKeyFromHref(a.href);
      if (!prof || (selfUrl && prof.url === selfUrl)) continue;
      out.add(prof.key);
    }
  }

  // ------------------------------------------------------------- dialogs
  // Opening the reaction list is the flakiest step: a mis-aimed click can
  // land on Comment/Share and pop a composer instead, and Facebook sometimes
  // leaves a dialog mounted after we ask it to close. If a stray modal is
  // left open it overlays the feed, blocks scrolling, and the scan stalls a
  // few dozen posts in. These helpers make open/close explicit and verified.

  const openDialogs = () => [...document.querySelectorAll('div[role="dialog"]')];

  function pressEscape() {
    for (const target of [document.activeElement, document.body, document]) {
      if (!target) continue;
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          which: 27,
          bubbles: true,
          cancelable: true,
        })
      );
    }
  }

  function closeDialogOnce(dialog) {
    const close =
      dialog.querySelector('div[aria-label="Close"][role="button"]') ||
      dialog.querySelector('[aria-label="Close"][role="button"]') ||
      findByText(dialog, ["button"], /^close$/i);
    if (close) realClick(close);
    else pressEscape();
  }

  // Close every open dialog and wait until the DOM is actually clear. If a
  // composer was opened by accident, closing it raises a "Discard post?"
  // confirm — accept that too so nothing is left hanging.
  async function dismissAnyDialog() {
    for (let attempt = 0; attempt < 5; attempt++) {
      const dialogs = openDialogs();
      if (!dialogs.length) return true;
      for (const d of dialogs) closeDialogOnce(d);
      await sleep(jitter(300, 600));
      const discard = findByText(
        document,
        ["button"],
        /^(discard|discard post|leave page|leave|delete)$/i
      );
      if (discard) {
        realClick(discard);
        await sleep(jitter(300, 600));
      }
    }
    return openDialogs().length === 0;
  }

  // The share/create-post composer carries an editable body and a
  // create/share-ish label; the reactions list and post permalink dialogs
  // do not. We must never scrape or get stuck on a composer.
  function isComposerDialog(dialog) {
    const label = (dialog.getAttribute("aria-label") || "").toLowerCase();
    if (!/create|share|write|say something|post to|new post/.test(label)) return false;
    return !!dialog.querySelector('[role="textbox"],[contenteditable="true"]');
  }

  // Pick the "see who reacted" control without ever grabbing the
  // Like/Comment/Share action bar (clicking those opens the wrong thing).
  const ACTION_LABEL_RE = /^(like|love|comment|share|send|reply|save)$/i;
  function findReactionButton(post) {
    const specific =
      post.querySelector('[aria-label*="reacted" i][role="button"]') ||
      post.querySelector('span[aria-label*="reacted" i]') ||
      findByText(post, ["button"], /see who reacted/i);
    if (specific) return specific;
    // Last resort: the reaction-count summary ("You and 5 others"). Reject it
    // if it's actually an action button so we don't trip a composer.
    const cand = findByText(
      post,
      ["button"],
      /^(you|[\d,.]+[km]?)( and [\d,.]+[km]? others?)?$/i
    );
    if (!cand) return null;
    const label = (cand.getAttribute("aria-label") || "").trim();
    if (ACTION_LABEL_RE.test(label) || ACTION_LABEL_RE.test(visibleText(cand))) return null;
    return cand;
  }

  async function collectReactions(post, selfUrl) {
    const keys = new Set();

    // Clear any modal a previous post may have left mounted before we open a
    // new one — otherwise the stale dialog gets scraped/scrolled instead.
    await dismissAnyDialog();

    const btn = findReactionButton(post);
    if (!btn) return keys;

    const before = openDialogs();
    realClick(btn);

    // Wait for a dialog that wasn't already present, so we never latch onto a
    // leftover modal.
    const dialog = await waitFor(() => {
      const fresh = openDialogs().filter((d) => !before.includes(d));
      return fresh[0] || null;
    }, 6000);
    if (!dialog) {
      await dismissAnyDialog();
      return keys;
    }

    // A mis-click opened the share/comment composer, not the reaction list —
    // back out cleanly and skip this post's reactions.
    if (isComposerDialog(dialog)) {
      await dismissAnyDialog();
      return keys;
    }

    // Scroll the reactions list a few times to load more names.
    for (let i = 0; i < 8; i++) {
      if (aborted) break;
      collectProfileKeys(dialog, selfUrl, keys);
      const scrollable = [...dialog.querySelectorAll("div")].find(
        (d) => d.scrollHeight > d.clientHeight + 50
      );
      if (!scrollable) break;
      const at = scrollable.scrollTop;
      scrollable.scrollTop = scrollable.scrollHeight;
      await sleep(jitter(700, 1200));
      if (scrollable.scrollTop === at) break;
    }
    collectProfileKeys(dialog, selfUrl, keys);

    // Verified close — don't move on until the modal is gone.
    await dismissAnyDialog();
    return keys;
  }

  async function collectCommenters(post, selfUrl) {
    const keys = new Set();
    // Expand a couple of "View more comments" rounds.
    for (let i = 0; i < 3; i++) {
      const more = findByText(
        post,
        ["button"],
        /view (\d[\d,]* )?(more |previous )?comments?/i
      );
      if (!more) break;
      realClick(more);
      await sleep(jitter(900, 1500));
    }
    const comments = post.querySelectorAll('div[role="article"][aria-label^="Comment" i]');
    for (const c of comments) {
      collectProfileKeys(c, selfUrl, keys);
    }
    return keys;
  }

  // Fast path: read timeline posts and each post's reactors/commenters through
  // Facebook's GraphQL API instead of opening reaction dialogs and expanding
  // comment threads in the DOM. Returns true on success; false falls back to
  // the DOM walk below. Emits the same engagementResult messages, so the
  // background handler and dashboard are unchanged — feedbackId serves as the
  // stable postId.
  async function runEngagementScanGraph(job, selfUrl) {
    const G = window.FriendSweepGraph;
    if (!G) return false;

    const days = job.days || 30;
    const cutoff = Date.now() - days * 86400000;
    showHud(`scanning engagement (last ${days} days, fast API mode)… don't touch this tab`);
    if (!(await G.waitForReady(12000))) return false;
    if (!G.getActorId()) return false;

    let totalEvents = 0;
    let result;
    try {
      result = await G.scanEngagement({
        cutoffMs: cutoff,
        maxPosts: job.maxPosts || 400,
        onPost: async ({ feedbackId, atMs, reactions, comments, postsScanned }) => {
          if (aborted) throw new Error("aborted");
          const at = atMs !== null ? atMs : Date.now();
          const events = [];
          const seenEvent = new Set();
          const add = (rec, type) => {
            const k = keyForGraphFriend({ url: rec.url, profileId: rec.profileId });
            if (!k) return;
            if (selfUrl && k.url === selfUrl) return;
            const dedup = k.key + "|" + type;
            if (seenEvent.has(dedup)) return;
            seenEvent.add(dedup);
            events.push({ postId: feedbackId, friendKey: k.key, type, at });
          };
          for (const r of reactions) add(r, "reaction");
          for (const c of comments) add(c, "comment");
          totalEvents += events.length;
          showHud(
            `scanning engagement (fast API mode)… ${postsScanned} posts, ${totalEvents} events (back to ${new Date(cutoff).toLocaleDateString()})`
          );
          await send({ cmd: "engagementResult", events, postsScanned, done: false });
        },
      });
    } catch (e) {
      if (e && e.message === "aborted") return true;
      return false; // any API failure → fall back to the DOM walk
    }
    if (!result || !result.ok) return false;

    await sendScanDone({ cmd: "engagementResult", events: [], postsScanned: result.postsScanned });
    showHud(
      `done — scanned ${result.postsScanned} posts via API (${totalEvents} engagement events). You can close this tab.`
    );
    await sleep(4000);
    hideHud();
    return true;
  }

  async function runEngagementScan(job, selfUrl) {
    startScanOverlay("engagement");
    try {
      if (await runEngagementScanGraph(job, selfUrl)) return;
    } catch (e) {
      if (e && e.message === "aborted") return;
      // fall through to the DOM walk
    }

    const days = job.days || 30;
    const cutoff = Date.now() - days * 86400000;
    const maxPosts = job.maxPosts || 400; // safety cap only
    const seen = new Set();
    let postsScanned = 0;
    let idleRounds = 0;
    let oldStreak = 0; // consecutive posts older than the window
    let reachedEnd = false;

    showHud(`scanning engagement (last ${days} days)… don't touch this tab`);

    while (!reachedEnd && postsScanned < maxPosts && idleRounds < 6) {
      if (aborted) return;
      const posts = getPostArticles().filter((p) => !seen.has(p));
      if (!posts.length) {
        // A modal left open by the previous round would overlay the feed and
        // stop new posts from loading — make sure we're clear before scrolling.
        await dismissAnyDialog();
        window.scrollTo(0, document.body.scrollHeight);
        await sleep(jitter(1500, 2500));
        idleRounds++;
        continue;
      }
      idleRounds = 0;

      for (const post of posts) {
        if (aborted || postsScanned >= maxPosts) break;
        seen.add(post);
        post.scrollIntoView({ block: "center" });
        await sleep(jitter(600, 1100));

        const postDate = postDateOf(post);
        if (postDate !== null && postDate < cutoff) {
          // Older than the window. Pinned posts put old items at the top,
          // so only stop after a few old posts in a row.
          oldStreak++;
          if (oldStreak >= 3) {
            reachedEnd = true;
            break;
          }
          continue;
        }
        if (postDate !== null) oldStreak = 0;
        // Undated posts (unparseable timestamp) are scanned but don't
        // affect the stop condition.

        const postId = postIdOf(post);
        const at = postDate !== null ? postDate : Date.now();
        const events = [];
        try {
          const reactors = await collectReactions(post, selfUrl);
          for (const k of reactors) {
            events.push({ postId, friendKey: k, type: "reaction", at });
          }
        } catch (e) {
          if (e.message === "aborted") return;
        }
        try {
          const commenters = await collectCommenters(post, selfUrl);
          for (const k of commenters) {
            events.push({ postId, friendKey: k, type: "comment", at });
          }
        } catch (e) {
          if (e.message === "aborted") return;
        }

        postsScanned++;
        const when = postDate !== null ? new Date(postDate).toLocaleDateString() : "undated";
        showHud(`scanning engagement… ${postsScanned} posts (at ${when}, back to ${new Date(cutoff).toLocaleDateString()})`);
        await send({
          cmd: "engagementResult",
          events,
          postsScanned,
          done: false,
        });
        await sleep(jitter(800, 1500));
      }
    }

    await sendScanDone({ cmd: "engagementResult", events: [], postsScanned });
    showHud(
      reachedEnd
        ? `done — covered the full ${days}-day window (${postsScanned} posts). You can close this tab.`
        : `done — scanned ${postsScanned} posts. You can close this tab.`
    );
    await sleep(4000);
    hideHud();
  }

  // ------------------------------------------------------------- unfriend

  // Recover a friend's numeric Facebook id for the GraphQL unfriend mutation.
  // Friends captured via the API carry profileId directly; older DOM-scanned
  // records still expose it through an "id:" key or a profile.php?id= URL.
  function friendNumericId(friend) {
    if (friend.profileId) return String(friend.profileId);
    if (friend.key && friend.key.indexOf("id:") === 0) return friend.key.slice(3);
    const m = (friend.url || "").match(/profile\.php\?id=(\d+)/);
    return m ? m[1] : null;
  }

  // Per-friend diagnostics for the dashboard's "Copy failure logs" button: a
  // timestamped line per step, shipped with a failed removalResult. Holds ids,
  // URLs and Facebook's own error text — never cookies, tokens or request bodies.
  function removalTrace(friend, mode) {
    const lines = [];
    const note = (line) => lines.push(new Date().toISOString().slice(11, 23) + " " + line);
    note("mode=" + mode + " page=" + location.href);
    note("friend name=" + JSON.stringify(friend.name || "") + " key=" + friend.key +
      " profileId=" + (friend.profileId || "none") + " url=" + (friend.url || "none"));
    return { lines, note };
  }

  async function runUnfriend(friend, job, daily) {
    overlayKind = "removal";
    const trace = removalTrace(friend, "per-profile");
    startSingleProgress(friend.name, job, daily);
    showHud(`removing ${friend.name}…`);
    const markRemoved = () => progress && setItemState(progress.current, "removed");
    // Each result moves this tab on to the next profile, so let it go first.
    const report = (msg) => {
      setCloseGuard(false);
      return send(msg);
    };
    const fail = async (error) => {
      trace.note("FAILED: " + error);
      if (progress) setItemState(progress.current, "failed", error);
      showHud(`could not remove ${friend.name}: ${error}`);
      await report({ cmd: "removalResult", friendKey: friend.key, ok: false, error, log: trace.lines });
      await sleep(2500);
      hideHud();
    };

    const main = await waitFor(() => document.querySelector('[role="main"]'), 15000);
    if (!main) return fail("profile did not load");
    trace.note("profile loaded: title=" + JSON.stringify(document.title) + " url=" + location.href);
    await sleep(jitter(1500, 3000));

    // Already not a friend? (deactivated, previously removed, etc.)
    if (findByText(main, ["button"], /^add friend$/i)) {
      markRemoved();
      return report({
        cmd: "removalResult",
        friendKey: friend.key,
        ok: true,
        note: "was not a friend",
      });
    }

    // Fast path: a single GraphQL mutation — no menu-clicking, no confirm modal.
    // Falls through to the DOM flow below if the API isn't usable for this
    // friend (no boilerplate captured yet, or no numeric id available).
    const G = window.FriendSweepGraph;
    const targetId = friendNumericId(friend);
    const apiReady = !!(G && targetId && (await G.waitForReady(10000)));
    trace.note("API fast path: graph=" + !!G + " targetId=" + (targetId || "none") + " ready=" + apiReady);
    if (apiReady) {
      const res = await G.unfriend(targetId, trace.lines);
      if (res.ok) {
        markRemoved();
        showHud(`removed ${friend.name}`);
        await report({ cmd: "removalResult", friendKey: friend.key, ok: true });
        await sleep(1500);
        hideHud();
        return;
      }
      // Non-fatal: log nothing to the user and try the DOM flow instead.
      trace.note("API path failed (" + res.error + ") — trying the page buttons");
    }

    const friendsBtn = findByText(main, ["button"], /^friends$/i);
    if (!friendsBtn) {
      trace.note("buttons in profile header: " + buttonLabels(main));
      return fail("Friends button not found (page layout changed?)");
    }
    trace.note("clicking Friends button");
    realClick(friendsBtn);

    const unfriendItem = await waitFor(
      () => findByText(document, ["menuitem", "menuitemcheckbox", "button"], /^unfriend$/i),
      8000
    );
    if (!unfriendItem) {
      trace.note("open dialogs/menus: " + openDialogs().map((d) => "[" + buttonLabels(d) + "]").join(" ") +
        " menuitems: " + buttonLabels(document, '[role="menuitem"],[role="menuitemcheckbox"]'));
      return fail("Unfriend menu item not found");
    }
    trace.note("clicking Unfriend menu item");
    await sleep(jitter(400, 900));
    realClick(unfriendItem);

    // The confirm modal is NOT reliably the first role="dialog": clicking the
    // "Friends" button leaves its dropdown mounted (Facebook renders that menu
    // as a role="dialog" too), and it sits earlier in the DOM than the confirm
    // modal. So scan every open dialog, and within the right one fall back to
    // "the primary button that isn't Cancel" if the label wording changed.
    const confirmBtn = await waitFor(() => {
      for (const dialog of openDialogs()) {
        const explicit = findByText(
          dialog,
          ["button"],
          /^(confirm|unfriend|remove|ok|yes)$/i
        );
        if (explicit) return explicit;
        // Positional fallback: a confirm dialog holds just Cancel + the primary
        // action. Take the last button that isn't a cancel/close/back control.
        const buttons = [...dialog.querySelectorAll('[role="button"]')].filter(
          (b) => {
            const s = (b.getAttribute("aria-label") || visibleText(b)).trim();
            return s && s.length < 40 && !/^(cancel|close|back|not now)$/i.test(s);
          }
        );
        // Only trust the fallback for a small, confirm-shaped dialog so we don't
        // misfire on the menu (which has many items).
        if (buttons.length && buttons.length <= 3) return buttons[buttons.length - 1];
      }
      return null;
    }, 8000);
    if (!confirmBtn) {
      trace.note("open dialogs: " + openDialogs().map((d) => "[" + buttonLabels(d) + "]").join(" "));
      return fail("confirmation dialog not found");
    }
    trace.note("clicking confirm: " + JSON.stringify((confirmBtn.getAttribute("aria-label") || visibleText(confirmBtn)).trim()));
    await sleep(jitter(400, 900));
    realClick(confirmBtn);

    // Verify: the button should flip to "Add friend".
    const verified = await waitFor(
      () => findByText(document, ["button"], /^add friend$/i),
      10000
    );
    if (!verified) {
      trace.note("after confirm, buttons in profile header: " + buttonLabels(main));
      return fail("could not verify removal");
    }

    markRemoved();
    showHud(`removed ${friend.name}`);
    await report({ cmd: "removalResult", friendKey: friend.key, ok: true });
    await sleep(2000);
    hideHud();
  }

  // Batch removal: remove the entire selected queue from this one tab via
  // GraphQL unfriend mutations — no per-friend profile navigation. Each friend
  // is one lightweight request; pacing between them is the safety valve. If the
  // API path isn't available, hand back to the background worker to run the
  // legacy per-profile flow.
  async function runRemovalBatch(friends, job, daily) {
    const G = window.FriendSweepGraph;
    const delays = (job && job.delays) || { minSec: 20, maxSec: 45 };
    const total = friends.length;
    const avgPaceSec = (delays.minSec + delays.maxSec) / 2;

    overlayKind = "removal";
    startProgress(friends.map((f) => f.name || f.key), daily, avgPaceSec);
    showHud(`removing ${total} friend${total === 1 ? "" : "s"} via API… don't touch this tab`);
    log("batch removal starting for", total, "friend(s)");

    const ready = G ? await G.waitForReady(12000) : false;
    const actorId = G ? G.getActorId() : null;
    if (!G || !ready || !actorId) {
      warn("API path unavailable — graph loaded:", !!G, "boilerplate ready:", ready, "actorId:", actorId, "→ falling back to per-profile DOM removal");
      setCloseGuard(false);
      await send({ cmd: "removalFallback" });
      showHud("API unavailable — switching to the standard removal method…");
      await sleep(2500);
      hideHud();
      return;
    }
    log("API path ready; actor id =", actorId);

    // We open removal on the friends page so the collection token is available
    // for the friends search API (used to backfill any missing numeric id).
    // Nudge the page to fire its pagination query so the token gets captured.
    let haveToken = !!G.getFriendsToken();
    for (let i = 0; i < 8 && !haveToken && !aborted; i++) {
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(jitter(700, 1200));
      haveToken = !!G.getFriendsToken();
    }
    log("batch removal: friends collection token", haveToken ? "available" : "NOT available (search backfill disabled)");

    // Derive a vanity username from a "u:" key or profile URL, for search matching.
    const vanityOf = (friend) => {
      if (friend.key && friend.key.indexOf("u:") === 0) return friend.key.slice(2);
      const m = (friend.url || "").match(/facebook\.com\/([A-Za-z0-9.\-]+)\/?$/);
      return m && m[1] !== "profile.php" ? m[1] : null;
    };

    let done = 0;
    let failed = 0;
    for (let i = 0; i < friends.length; i++) {
      if (aborted) break;
      const friend = friends[i];
      if (!friend) continue;
      if (progress) progress.current = i;
      setItemState(i, "working");

      const trace = removalTrace(friend, "batch API (" + (i + 1) + "/" + total + ")");
      trace.note("actor=" + actorId + " friendsToken=" + (haveToken ? "yes" : "no"));
      let targetId = friendNumericId(friend);
      let resolvedId = null;
      if (!targetId) {
        // 1. Backfill via the friends search API (reliable, ~1 KB).
        if (haveToken) {
          showHud(`looking up ${friend.name || "friend"} id…`);
          log("resolving numeric id for", friend.name || friend.key, "via friends search");
          resolvedId = await G.searchFriendId({ name: friend.name, vanity: vanityOf(friend) });
          trace.note("id lookup via friends search (vanity=" + (vanityOf(friend) || "none") + ") → " + (resolvedId || "no match"));
        }
        // 2. Last resort: scrape the profile page (fragile, ~1 MB).
        if (!resolvedId && friend.url) {
          log("resolving numeric id for", friend.name || friend.key, "from profile page", friend.url);
          resolvedId = await G.resolveProfileId(friend.url, friend.name);
          trace.note("id lookup via profile page → " + (resolvedId || "not found"));
        }
        if (resolvedId) targetId = resolvedId;
      } else {
        trace.note("numeric id known: " + targetId);
      }
      if (!targetId) {
        warn("skipping", friend.name || friend.key, "— could not obtain a numeric profile id (key:", friend.key + ", profileId:", friend.profileId + ", url:", friend.url + ")");
      }
      const res = targetId
        ? await G.unfriend(targetId, trace.lines)
        : { ok: false, error: "could not resolve a numeric profile id" };
      trace.note(res.ok ? "OK" : "FAILED: " + res.error + (res.stale ? " (stale doc_id)" : ""));

      if (res.stale) {
        // Facebook retired the unfriend request's doc_id (and every fallback).
        // Every remaining removal would fail the same way, so hand this friend
        // and the rest to the per-profile page flow instead. The job already
        // carries a note naming the operation (sent by the graph client).
        warn("unfriend doc_id is stale — switching to per-profile removal for the remaining", friends.length - i, "friend(s)");
        setCloseGuard(false);
        await send({ cmd: "removalFallback", warning: res.error });
        showHud("Facebook changed its unfriend request — switching to the standard removal method…");
        await sleep(2500);
        hideHud();
        return;
      }

      if (res.ok) {
        done++;
        log("removed", friend.name || friend.key);
      } else {
        failed++;
        warn("failed to remove", friend.name || friend.key, "—", res.error);
      }
      setItemState(i, res.ok ? "removed" : "failed", res.error);
      // Pacing to the next friend (none after the last one). Randomized, from
      // the user's removal-delay settings, to stay human-ish and avoid soft
      // blocks.
      const wait = i < friends.length - 1 ? jitter(delays.minSec * 1000, delays.maxSec * 1000) : 0;
      if (progress) {
        progress.current = -1;
        progress.nextAt = wait ? Date.now() + wait : 0;
      }
      // Update the status line with the counter above it, before waiting on the
      // background worker to save the result, so the two never disagree.
      showHud(
        `removing friends via API… ${done} removed${failed ? `, ${failed} failed` : ""} (${i + 1}/${total})`
      );
      const reply = await send({
        cmd: "removalResult",
        friendKey: friend.key,
        ok: res.ok,
        error: res.error,
        log: res.ok ? undefined : trace.lines,
        // Persist a freshly-resolved id even on failure, so a retry skips lookup.
        profileId: resolvedId || undefined,
      });

      // Too many failures in a row: the worker has already ended the job.
      if (reply && reply.stop) {
        warn("stopping: too many failed removals in a row");
        if (progress) {
          progress.finished = true;
          progress.nextAt = 0;
          renderProgress();
        }
        setCloseGuard(false);
        showHud(`stopped after too many failures in a row — ${done} removed, ${failed} failed. Check Facebook for a warning; the dashboard has the details.`);
        await sleep(15000);
        hideHud();
        return;
      }

      if (wait && !aborted) await sleep(wait);
    }

    if (aborted) return; // cancel already cleared the job and hid the HUD

    if (progress) {
      progress.finished = true;
      progress.current = -1;
      progress.nextAt = 0;
    }
    setCloseGuard(false);
    await send({ cmd: "removalBatchComplete" });
    showHud(
      `done — removed ${done} friend${done === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}.`
    );
    await sleep(4000);
    hideHud();
  }

  // ------------------------------------------------------------- entry

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.cmd === "abort") {
      aborted = true;
      hideHud();
      sendResponse({ ok: true });
    }
    return false;
  });

  async function main() {
    // Give Facebook's SPA a moment to settle before asking for work.
    await sleep(2000);
    const resp = await send({ cmd: "getJob" });
    // Last-known doc_ids (from earlier pages or other browsers) arrive with
    // every getJob reply, job or not, so this page starts from them.
    if (resp && window.FriendSweepGraph) {
      window.FriendSweepGraph.setPersistedDocIds(resp.docIds, resp.rejectedDocIds);
    }
    if (!resp || !resp.job) return;
    const { job } = resp;
    try {
      if (job.type === "friendScan" && job.phase === "dates") {
        // Step 3 of Scan friends, on the Activity Log page.
        await runFriendDatesScan();
      } else if (job.type === "friendScan") {
        await runFriendScan(resp.selfUrl, job.phase || "all");
      } else if (job.type === "friendDatesScan") {
        await runFriendDatesScan();
      } else if (job.type === "engagementScan") {
        await runEngagementScan(job, resp.selfUrl);
      } else if (job.type === "removal") {
        if (job.mode === "batch") {
          await runRemovalBatch(resp.friends || [], job, resp.daily);
        } else if (resp.friend) {
          await runUnfriend(resp.friend, job, resp.daily);
        }
      }
    } catch (e) {
      if (e.message !== "aborted") {
        setCloseGuard(false); // the background worker may close this tab
        await send({ cmd: "jobError", error: String(e) });
      }
      hideHud();
    }
  }

  main();
})();
