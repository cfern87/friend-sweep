// FriendSweep GraphQL client (isolated world).
//
// This is the fast path for scanning and removal. Instead of scrolling and
// scraping Facebook's obfuscated DOM, it talks to Facebook's internal GraphQL
// endpoint the same way the page itself does:
//
//   * fb-interceptor.js (page/MAIN world) captures a real GraphQL request as
//     "boilerplate" — a form body already carrying every auth token — and
//     relays it here over window.postMessage.
//   * We clone that boilerplate and swap only doc_id + variables to perform
//     the operation we want (list friends, unfriend, …), then hand the body
//     back to the interceptor to POST in page context.
//
// The isolated scanner uses this via `window.FriendSweepGraph`. If no
// boilerplate is ever captured (e.g. Facebook changes transports, or the
// MAIN-world script is blocked), callers fall back to the DOM path.
//
// Persisted-query doc_ids drift over time. For each operation we try, in order:
//   1. the doc_id Facebook itself used on this page (live),
//   2. the last one Facebook was seen using in any tab/browser (persisted by
//      the background worker and shared through browser sync),
//   3. the seed shipped with the extension.
// A doc_id Facebook rejects as unknown raises StaleDocIdError: that id is
// dropped and the next candidate is tried. When none is left, the caller falls
// back to its DOM path and the job reports which operation needs an update.

(() => {
  if (window.FriendSweepGraph) return;

  const CHANNEL = "friendsweep";
  const SELF_MARK = "__fs_self";

  // Diagnostics. Everything on the GraphQL path logs through here so a failing
  // scan/removal leaves a visible trail in the page console. Flip DEBUG off (or
  // set window.__FRIENDSWEEP_DEBUG = false) to silence the verbose logs; errors
  // and warnings always print.
  const DEBUG = window.__FRIENDSWEEP_DEBUG !== false;
  const log = (...a) => DEBUG && console.log("[FriendSweep/graph]", ...a);
  const warn = (...a) => console.warn("[FriendSweep/graph]", ...a);

  // type -> { friendlyName, docId (seed), label }. Friendly names are stable;
  // doc_ids are seeds that live/persisted ids override. `label` names the
  // operation in user-facing errors. The dashboard keeps a matching label list
  // (DOC_ID_LABELS in dashboard/dashboard.js) for its diagnostics line.
  const OPS = {
    user_friends: {
      // Facebook's own-friends list. Renamed from the generic
      // ProfileCometAppCollectionListRendererPaginationQuery; both are accepted
      // for token lookup (see FRIENDS_TOKEN_NAMES) and the doc_id self-heals.
      friendlyName: "ProfileCometAppCollectionSelfFriendsListRendererPaginationQuery",
      docId: "27590483443942457",
      label: "friends-list",
    },
    user_unfriend: {
      friendlyName: "FriendingCometUnfriendMutation",
      docId: "4281078165250156",
      label: "unfriend",
    },
    user_posts: {
      friendlyName: "ProfileCometTimelineFeedRefetchQuery",
      docId: "4430909743683968",
      label: "timeline",
    },
    user_reactions: {
      friendlyName: "CometUFIReactionsDialogTabContentRefetchQuery",
      docId: "9515494628524128",
      label: "reactions",
    },
    user_comments: {
      friendlyName: "CometUFICommentsProviderPaginationQuery",
      docId: "4401540983249473",
      label: "comments",
    },
  };
  const OP_NAMES = new Set(Object.values(OPS).map((op) => op.friendlyName));

  const state = {
    ready: false, // MAIN-world bridge has announced itself
    boilerplate: null, // most recent Facebook GraphQL body (string)
    boilerplateAt: 0,
    actorId: null, // our own FB user id, read from the boilerplate's __user
    docIdByName: Object.create(null), // friendlyName -> doc_id (live, this page)
    persistedDocIds: Object.create(null), // friendlyName -> doc_id (from the background)
    rejectedDocIds: Object.create(null), // friendlyName -> Set of ids Facebook rejected
    reportedDocIds: Object.create(null), // friendlyName -> doc_id already sent to the background
    reportedBroken: new Set(), // op types already reported as having no usable doc_id
    tokenByName: Object.create(null), // friendlyName -> collection token (live)
    varsByName: Object.create(null), // friendlyName -> full variables template (live)
  };

  // Thrown when Facebook rejects an operation's doc_id as unknown — it has
  // retired that persisted query. Distinct from transient errors so callers
  // don't retry the same id, and so the job can name the broken operation.
  class StaleDocIdError extends Error {
    constructor(type, docId, detail) {
      const op = OPS[type];
      super(
        "Facebook changed its " + op.label + " request — update the extension" +
          (detail ? " (" + detail + ")" : "")
      );
      this.name = "StaleDocIdError";
      this.type = type;
      this.friendlyName = op.friendlyName;
      this.label = op.label;
      this.docId = docId;
    }
  }

  // Background messaging (isolated world only). Never throws.
  function notifyBackground(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && p.catch) p.catch(() => {});
    } catch (e) {
      /* extension reloaded underneath this page — nothing to tell */
    }
  }

  // Remember a doc_id Facebook itself just used for one of our operations, so
  // the next page (or another browser) starts from it. Sent once per id per
  // page; the background skips writes when nothing changed.
  function reportObservedDocId(friendlyName, docId) {
    if (!OP_NAMES.has(friendlyName) || !/^\d{5,25}$/.test(docId)) return;
    if (state.rejectedDocIds[friendlyName]) state.rejectedDocIds[friendlyName].delete(docId);
    if (state.reportedDocIds[friendlyName] === docId) return;
    if (state.persistedDocIds[friendlyName] === docId) return;
    state.reportedDocIds[friendlyName] = docId;
    const op = Object.values(OPS).find((o) => o.friendlyName === friendlyName);
    notifyBackground({ cmd: "observedDocId", friendlyName, docId, seed: op.docId });
  }

  const waiters = []; // resolvers waiting for boilerplate to arrive
  const pending = new Map(); // id -> {resolve,reject} for in-flight sends
  let seq = 0;

  // ------------------------------------------------------------- inbound
  // Messages come from the MAIN-world interceptor over the shared window. We
  // identify them by the private __source marker + same origin rather than an
  // `event.source === window` identity check, which is unreliable across the
  // isolated/MAIN world boundary and would silently drop every message.
  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.__source !== CHANNEL) return;

    switch (msg.kind) {
      case "ready":
        state.ready = true;
        log("bridge ready (MAIN-world interceptor connected)");
        break;

      case "observed":
        if (msg.friendlyName && msg.docId) {
          const known = state.docIdByName[msg.friendlyName];
          state.docIdByName[msg.friendlyName] = msg.docId;
          if (!known) log("observed live doc_id", msg.friendlyName, "=", msg.docId);
          reportObservedDocId(msg.friendlyName, String(msg.docId));
        }
        if (msg.friendlyName && msg.collectionToken) {
          if (!state.tokenByName[msg.friendlyName])
            log("observed collection token for", msg.friendlyName);
          state.tokenByName[msg.friendlyName] = msg.collectionToken;
        }
        if (msg.friendlyName && msg.variables) state.varsByName[msg.friendlyName] = msg.variables;
        break;

      case "boilerplate": {
        const first = !state.boilerplate;
        state.boilerplate = msg.body;
        state.boilerplateAt = Date.now();
        try {
          state.actorId = new URLSearchParams(msg.body).get("__user") || state.actorId;
        } catch (e) {
          /* ignore */
        }
        if (first) log("captured Facebook GraphQL boilerplate; actor id =", state.actorId);
        while (waiters.length) waiters.shift()();
        break;
      }

      case "sendResult": {
        const p = pending.get(msg.id);
        if (!p) break;
        pending.delete(msg.id);
        if (msg.ok) p.resolve({ status: msg.status, text: msg.text });
        else p.reject(new Error(msg.error || "send failed"));
        break;
      }
    }
  });

  // Handshake: this isolated-world script loads after the MAIN-world interceptor,
  // so ask it to replay anything (boilerplate, tokens, doc_ids) it captured
  // before our listener existed. Sent a few times in case of load-order jitter.
  function hello() {
    window.postMessage({ __source: CHANNEL, kind: "hello" }, window.location.origin);
  }
  hello();
  setTimeout(hello, 250);
  setTimeout(hello, 1000);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ------------------------------------------------------------- helpers
  function hasBoilerplate() {
    return !!state.boilerplate;
  }

  // Resolve once boilerplate is available, or false on timeout.
  function waitForReady(timeoutMs = 12000) {
    if (state.boilerplate) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        resolve(v);
      };
      waiters.push(() => finish(true));
      setTimeout(() => finish(!!state.boilerplate), timeoutMs);
    });
  }

  // Doc_ids to try for an operation, best first: live (this page) > persisted
  // > seed, minus any Facebook already rejected on this page.
  function docIdCandidates(type) {
    const op = OPS[type];
    const name = op.friendlyName;
    const rejected = state.rejectedDocIds[name];
    const out = [];
    const add = (docId, source) => {
      if (!docId || (rejected && rejected.has(docId)) || out.some((c) => c.docId === docId)) return;
      out.push({ docId, source });
    };
    add(state.docIdByName[name], "live");
    add(state.persistedDocIds[name], "persisted");
    add(op.docId, "seed");
    return out;
  }

  function docIdFor(type) {
    const c = docIdCandidates(type)[0];
    return c ? c.docId : null;
  }

  // Drop a doc_id Facebook rejected: skip it for the rest of this page and
  // tell the background, which removes it from storage (and so from sync).
  function rejectDocId(type, docId, source) {
    const name = OPS[type].friendlyName;
    (state.rejectedDocIds[name] ||= new Set()).add(docId);
    if (state.docIdByName[name] === docId) delete state.docIdByName[name];
    if (state.persistedDocIds[name] === docId) delete state.persistedDocIds[name];
    warn(type, "doc_id", docId, "(" + source + ") rejected by Facebook as unknown — dropping it");
    notifyBackground({ cmd: "staleDocId", friendlyName: name, docId, seed: OPS[type].docId });
  }

  // Seed state from the background (getJob response): `docIds` maps
  // friendlyName -> last doc_id Facebook was seen using; `rejected` maps
  // friendlyName -> ids recently rejected (e.g. a retired seed), so a page
  // doesn't re-send a request that is known to fail.
  function setPersistedDocIds(docIds, rejected) {
    for (const [name, docId] of Object.entries(docIds || {})) {
      if (OP_NAMES.has(name) && /^\d{5,25}$/.test(String(docId))) state.persistedDocIds[name] = String(docId);
    }
    for (const [name, ids] of Object.entries(rejected || {})) {
      if (!OP_NAMES.has(name) || !Array.isArray(ids)) continue;
      const set = (state.rejectedDocIds[name] ||= new Set());
      // Facebook's own use on this page outranks an old rejection.
      for (const id of ids) if (id && state.docIdByName[name] !== id) set.add(String(id));
    }
  }

  // Which source each operation would use right now (diagnostics).
  function docIdStatus() {
    const out = {};
    for (const [type, op] of Object.entries(OPS)) {
      const c = docIdCandidates(type)[0];
      out[type] = { friendlyName: op.friendlyName, docId: c ? c.docId : null, source: c ? c.source : "none" };
    }
    return out;
  }

  function collectionToken(friendlyName) {
    return state.tokenByName[friendlyName] || null;
  }

  // Friends-list pagination query names Facebook has used, newest first. The
  // collection token seeds friends pagination and is captured from whichever of
  // these fired; we read them back in priority order so a rename doesn't break
  // the scan.
  const FRIENDS_TOKEN_NAMES = [
    "ProfileCometAppCollectionSelfFriendsListRendererPaginationQuery",
    "ProfileCometAppCollectionListRendererPaginationQuery",
  ];
  function friendsToken() {
    for (const name of FRIENDS_TOKEN_NAMES) if (state.tokenByName[name]) return state.tokenByName[name];
    // Last resort: any captured token from an AppCollection pagination query.
    for (const name in state.tokenByName)
      if (/AppCollection.*Friends.*PaginationQuery/.test(name)) return state.tokenByName[name];
    return null;
  }

  // Facebook's own variables object for the friends-list query, captured live.
  // Reused as the base for our forged requests so every variable the persisted
  // query requires is present — we only override id/count/cursor.
  function friendsVariablesTemplate() {
    for (const name of FRIENDS_TOKEN_NAMES) if (state.varsByName[name]) return state.varsByName[name];
    for (const name in state.varsByName)
      if (/AppCollection.*Friends.*PaginationQuery/.test(name)) return state.varsByName[name];
    return null;
  }

  // Captured variables template for a query by exact friendly name, falling back
  // to a structural pattern so a Facebook rename doesn't lose it. Returns {} when
  // none was captured, so callers can spread it unconditionally.
  function templateFor(exactName, pattern) {
    if (state.varsByName[exactName]) return state.varsByName[exactName];
    if (pattern) for (const name in state.varsByName) if (pattern.test(name)) return state.varsByName[name];
    return {};
  }

  // Clone the captured boilerplate and swap in our operation. Everything else
  // (all the auth tokens) is carried over untouched.
  function forge(type, variables, docId) {
    if (!state.boilerplate) throw new Error("no boilerplate captured");
    const op = OPS[type];
    const params = new URLSearchParams(state.boilerplate);
    params.set("fb_api_req_friendly_name", op.friendlyName);
    params.set("doc_id", docId || docIdFor(type) || op.docId);
    params.set("variables", JSON.stringify(variables));
    params.set(SELF_MARK, "1"); // so the interceptor ignores our own traffic
    return params.toString();
  }

  // Hand a request to the MAIN world (which runs it in page context) and await
  // the result, keyed by a fresh id. `extra` carries kind-specific fields.
  function dispatch(kind, extra, timeoutMs = 20000) {
    const id = "s" + ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error("request timed out"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      window.postMessage({ __source: CHANNEL, kind, id, ...extra }, window.location.origin);
    });
  }

  // POST a forged GraphQL body; GET an arbitrary same-origin URL.
  const rawSend = (body, timeoutMs) => dispatch("send", { body }, timeoutMs);
  const rawFetch = (url, timeoutMs) => dispatch("fetchText", { url }, timeoutMs);

  // Facebook prefixes JSON responses with `for (;;);` as an anti-hijack guard,
  // and streams multi-part responses (@defer / incremental delivery) as one
  // JSON object per line. Split into every object it contains — single-object
  // responses come back as a one-element array. Mirrors FriendFilter's
  // extract_glued_json: strip to the outermost braces on each line and parse.
  function extractGluedJson(text) {
    return (text || "")
      .split("\n")
      .map((line) => line.substring(line.indexOf("{")))
      .map((line) => line.substring(0, line.lastIndexOf("}") + 1))
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean);
  }

  function criticalError(obj) {
    const errors = (obj && obj.errors) || [];
    return errors.find((e) => e && e.severity === "CRITICAL") || null;
  }

  // Every error Facebook returned across all parts of a response (regardless of
  // severity), so a non-CRITICAL rejection — e.g. a stale doc_id or a bad
  // variable — is still visible instead of collapsing to "empty response".
  function allErrors(objects) {
    const out = [];
    for (const obj of objects) for (const e of (obj && obj.errors) || []) out.push(e);
    return out;
  }

  // Wording Facebook could use for "no persisted query with this doc_id": a
  // doc_id/document/persisted-query noun next to a not-found/unknown/invalid
  // state, in either order, as words or snake_case (Facebook's server errors
  // read like "A server error <snake_case_name> occured"). Deliberately narrow:
  // variable errors ("missing_required_variable_value", "field … not found")
  // must NOT match, or a bad variable would throw away a good doc_id. If
  // Facebook's real wording turns out different, the unmatched errors are
  // logged by sendForged — add the observed shape here.
  const STALE_DOC_ID_RE =
    /(?:persisted[\s_]?query|doc(?:ument)?[\s_]?id|document)[\W_]{0,3}(?:[A-Za-z0-9]+[\W_]+){0,3}?(?:not[\s_]?found|unknown|invalid|does(?:n'?t|[\s_]not)[\s_]exist|no[\s_]longer[\s_](?:exists?|valid|available)|expired|deprecated)|(?:not[\s_]?found|unknown|invalid|does(?:n'?t|[\s_]not)[\s_]exist|no[\s_]longer[\s_](?:exists?|valid|available)|expired|deprecated)[\W_]{0,3}(?:[A-Za-z0-9]+[\W_]+){0,3}?(?:persisted[\s_]?query|doc(?:ument)?[\s_]?id|document)/i;

  // Error text from every error shape Facebook returns: GraphQL `errors[]`
  // entries and the older top-level {error, errorSummary, errorDescription}.
  function errorTexts(objects) {
    const out = [];
    for (const e of allErrors(objects)) {
      out.push([e.message, e.summary, e.description, e.debug_info].filter(Boolean).join(" "));
    }
    for (const obj of objects) {
      if (obj && obj.error && (obj.errorSummary || obj.errorDescription)) {
        out.push([obj.errorSummary, obj.errorDescription].filter(Boolean).join(" "));
      }
    }
    return out.filter(Boolean);
  }

  // A response is a stale-doc_id rejection only when it carries no data at all
  // and one of its errors names the doc_id/persisted query as unknown.
  function staleDocIdReason(objects) {
    if (objects.some((o) => o && o.data)) return null;
    return errorTexts(objects).find((t) => STALE_DOC_ID_RE.test(t)) || null;
  }

  // Send a forged operation, trying each doc_id candidate (live > persisted >
  // seed) until Facebook accepts one. Returns every JSON object in the
  // (possibly multi-part) response. A stale doc_id moves on to the next
  // candidate; when none is left it throws StaleDocIdError (once per page and
  // operation it also tells the background, which flags the job).
  async function sendForged(type, variables, opts) {
    const op = OPS[type];
    for (;;) {
      const cand = docIdCandidates(type)[0];
      if (!cand) {
        const err = new StaleDocIdError(type, null);
        if (!state.reportedBroken.has(type)) {
          state.reportedBroken.add(type);
          warn(type, "no usable doc_id left for", op.friendlyName, "— falling back");
          notifyBackground({ cmd: "docIdBroken", friendlyName: op.friendlyName, message: err.message });
        }
        throw err;
      }
      try {
        return await sendWithDocId(type, variables, cand.docId, cand.source, opts);
      } catch (e) {
        if (!(e instanceof StaleDocIdError)) throw e;
        rejectDocId(type, cand.docId, cand.source);
        // loop: retry once with the next candidate, if any
      }
    }
  }

  // Send with one specific doc_id, with retry + exponential backoff for
  // transient failures. A CRITICAL error in any part throws; rate-limit errors
  // cool down and retry; a stale doc_id throws StaleDocIdError immediately.
  async function sendWithDocId(type, variables, docId, source, opts = {}) {
    const op = OPS[type];
    const retries = opts.retries == null ? 3 : opts.retries;
    // Optional diagnostics sink: one line per attempt, kept for the failure log
    // the dashboard can copy. Never carries request bodies or tokens.
    const trace = Array.isArray(opts.trace) ? opts.trace : null;
    const note = (line) => trace && trace.push(new Date().toISOString().slice(11, 23) + " " + line);
    let attempt = 0;
    for (;;) {
      try {
        const body = forge(type, variables, docId);
        log("→", type, "(" + op.friendlyName + " doc_id=" + docId + ", " + source + ") attempt", attempt + 1);
        const { status, text } = await rawSend(body);
        const objects = extractGluedJson(text);
        note(type + " doc_id=" + docId + " (" + source + ") attempt " + (attempt + 1) +
          " → HTTP " + status + ", " + (text || "").length + " bytes, " + objects.length + " object(s)");

        const staleReason = staleDocIdReason(objects);
        if (staleReason) {
          note("  stale doc_id: " + staleReason.slice(0, 200));
          throw new StaleDocIdError(type, docId, staleReason.slice(0, 160));
        }

        // Surface any errors Facebook returned, whichever severity. The raw
        // shape is logged too, so a doc_id rejection worded differently from
        // STALE_DOC_ID_RE can be spotted and added.
        const errs = allErrors(objects);
        if (errs.length) {
          warn(type, "response carried", errs.length, "error(s):", errs.map((e) => e.message || e.summary || e.code).join(" | "));
          log(type, "raw error(s):", JSON.stringify(errs).slice(0, 600));
          note("  error(s): " + JSON.stringify(errs).slice(0, 600));
        }
        if (!objects.length) note("  unparseable body: " + JSON.stringify((text || "").slice(0, 300)));

        const crit = objects.map(criticalError).find(Boolean);
        if (crit) {
          const rateLimited = /rate|limit|too many|temporarily/i.test(
            (crit.message || "") + (crit.description || "")
          );
          note("  critical error" + (rateLimited ? " (rate-limited)" : "") + ": " +
            (crit.message || crit.summary || "") + (crit.description ? " — " + crit.description : "") +
            (crit.code ? " [code " + crit.code + "]" : ""));
          if (rateLimited && attempt < retries) {
            attempt++;
            log(type, "rate-limited; cooling down");
            await sleep(Math.min(8000, 1000 * Math.pow(2, attempt)));
            continue;
          }
          throw new Error(crit.message || crit.summary || "GraphQL error");
        }
        if (status && status >= 400 && !objects.length) throw new Error("HTTP " + status);
        if (!objects.length) warn(type, "empty/unparseable response (HTTP " + status + "):", (text || "").slice(0, 300));
        log("←", type, "ok — HTTP", status, "-", objects.length, "object(s)");
        return objects;
      } catch (e) {
        if (e instanceof StaleDocIdError) throw e; // retrying the same id can't help
        note("  attempt " + (attempt + 1) + " threw: " + ((e && e.message) || e));
        attempt++;
        if (attempt > retries) {
          warn(type, "failed after", retries, "retries:", (e && e.message) || e);
          throw e;
        }
        const backoff = Math.min(5000, 400 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 200);
        log(type, "retry", attempt, "after", backoff + "ms —", (e && e.message) || e);
        await sleep(backoff);
      }
    }
  }

  // Breadth-first search for the shallowest node satisfying `predicate(node,
  // path)`. The predicate returns the value to yield, or undefined/null/false
  // to keep looking. BFS means the top-level match wins over nested ones (e.g.
  // a post's own feedback over a comment's feedback). Facebook nests the same
  // shapes under different keys across surfaces, so we locate them structurally
  // rather than by a hard-coded path.
  function bfsFind(root, predicate) {
    const queue = [[root, []]];
    const seen = new Set();
    while (queue.length) {
      const [node, path] = queue.shift();
      if (!node || typeof node !== "object" || seen.has(node)) continue;
      seen.add(node);
      const hit = predicate(node, path);
      if (hit !== undefined && hit !== null && hit !== false) return hit;
      for (const k in node) {
        const v = node[k];
        if (v && typeof v === "object") queue.push([v, path.concat(k)]);
      }
    }
    return null;
  }

  function findConnection(objects) {
    for (const obj of objects) {
      const found = bfsFind(obj, (node) => {
        if (Array.isArray(node.edges)) return node;
        if (node.pageItems && (Array.isArray(node.pageItems.edges) || node.pageItems.page_info))
          return node.pageItems;
      });
      if (found) return found;
    }
    return null;
  }

  // Find the connection node reached via a specific parent key (e.g. "reactors",
  // "display_comments") across every part of a response.
  function findNodeByParentKey(objects, key) {
    for (const obj of objects) {
      const hit = bfsFind(obj, (n, p) => {
        if (p[p.length - 1] === key && Array.isArray(n.edges)) return n;
      });
      if (hit) return hit;
    }
    return null;
  }

  // Extract a friend's numeric id from a collection edge node. Tries the
  // action's profile_owner (FriendFilter's path), any nested profile_owner.id,
  // then a profile.php?id= url. Requires an all-digit id so a Relay node id
  // (base64) never gets mistaken for a user id.
  function friendProfileId(node) {
    const numeric = (v) => (v && /^\d+$/.test(String(v)) ? String(v) : null);
    const actorId = state.actorId ? String(state.actorId) : null;

    // 1. Primary: the collection-item node.id is base64 of
    //    "app_item:<ourActorId>:<collection>:<n>::<friendId>". The friend's
    //    numeric id is the last segment. This is present on every edge.
    if (typeof node.id === "string" && /^[A-Za-z0-9+/=]+$/.test(node.id)) {
      try {
        const decoded = atob(node.id);
        if (decoded.indexOf("app_item") === 0) {
          const segs = decoded.split(":").filter(Boolean);
          const owner = segs[1]; // must be our own account for this to be trusted
          const last = segs[segs.length - 1];
          const ownerOk = !actorId || !owner || owner === actorId;
          // Must belong to our collection, be a plausible profile id, and NOT be
          // our own actor id — never risk unfriending the wrong person.
          if (ownerOk && numeric(last) && last !== actorId && last.length >= 8) return last;
        }
      } catch (e) {
        /* not base64 — fall through */
      }
    }

    // 2. The action target's profile_owner (definitively this friend).
    const viaAction =
      node.actions_renderer &&
      node.actions_renderer.action &&
      node.actions_renderer.action.profile_owner &&
      node.actions_renderer.action.profile_owner.id;
    if (numeric(viaAction) && numeric(viaAction) !== actorId) return numeric(viaAction);

    // 3. A profile.php?id= url. (NOT a generic User-node search — the edge's
    //    subtitle lists MUTUAL friends as User nodes, and grabbing one of those
    //    would unfriend the wrong person.)
    const m = (node.url || "").match(/profile\.php\?id=(\d+)/);
    return m ? m[1] : null;
  }

  // ------------------------------------------------------------- public ops

  // Paginate the friends collection. Yields raw friend records; the caller is
  // responsible for keying/deduping. Returns { ok, reason } — ok:false lets the
  // caller fall back to the DOM scan without losing anything.
  async function scanFriends({ token, onBatch, maxPages = 400 } = {}) {
    if (!state.boilerplate) return { ok: false, reason: "no-boilerplate" };
    const id = token || friendsToken();
    if (!id) return { ok: false, reason: "no-token" };

    // Base our variables on Facebook's own captured template (so every required
    // variable is present), overriding only id/count/cursor. Fall back to a
    // minimal set if no template was captured.
    const baseVars = friendsVariablesTemplate();
    log(
      "scanFriends: variable template",
      baseVars ? "captured — keys: " + Object.keys(baseVars).join(",") : "NOT captured; using minimal set"
    );
    // Override only keys that exist in Facebook's template so we never inject an
    // undeclared variable, and use whichever pagination key it uses.
    const varsFor = (cursor) => {
      if (!baseVars) return { id, count: 30, cursor, search: null };
      const v = { ...baseVars, id };
      if ("count" in v) v.count = 30;
      if ("cursor" in v) v.cursor = cursor;
      else if ("after" in v) v.after = cursor;
      else v.cursor = cursor;
      return v;
    };

    let cursor = null;
    let pages = 0;
    let total = 0;
    let loggedShape = false;
    // True only when Facebook said there's no next page — the list is whole.
    let complete = false;
    for (;;) {
      const objects = await sendForged("user_friends", varsFor(cursor));
      const conn = findConnection(objects);
      const edges = (conn && conn.edges) || [];
      const pageInfo = (conn && conn.page_info) || {};

      // One-time check of the first edge: confirm we extract a numeric id and
      // whether the node carries a url (needed to key/merge with existing
      // vanity-keyed records).
      if (!loggedShape && edges.length) {
        loggedShape = true;
        const n0 = (edges[0] && edges[0].node) || {};
        log(
          "scanFriends: first edge — name:",
          (n0.title && n0.title.text) || "?",
          "| extracted id:",
          friendProfileId(n0),
          "| node.url:",
          n0.url || "(none)"
        );
      }

      const batch = [];
      for (const edge of edges) {
        const node = (edge && edge.node) || {};
        const url = node.url || null;
        const profileId = friendProfileId(node);
        const name = (node.title && node.title.text) || "";
        const photo =
          (node.image_v2 && node.image_v2.uri) || (node.image && node.image.uri) || "";
        if (!name && !profileId) continue;
        batch.push({ name, photo, url, profileId });
      }
      total += batch.length;
      if (batch.length && onBatch) await onBatch(batch, { total });

      pages++;
      const next = pageInfo.end_cursor || null;
      // Stop on last page, missing cursor, a cursor that didn't advance (guards
      // against a stuck loop), or the page cap.
      if (!pageInfo.has_next_page) { complete = true; break; }
      if (!next || next === cursor || pages >= maxPages) break;
      cursor = next;
    }
    return { ok: true, total, complete };
  }

  // Resolve a single friend's numeric id by searching the friends collection by
  // name (the `search` variable the query already supports). Reuses the exact
  // proven friends query, so it's as reliable as the scan and far cheaper than
  // scraping a 1 MB profile page. Prefers the result whose vanity URL matches.
  // Requires the collection token (be on the friends page). Returns id or null.
  async function searchFriendId({ name, vanity } = {}) {
    const token = friendsToken();
    if (!token) {
      log("searchFriendId: no collection token yet");
      return null;
    }
    const query = name || vanity;
    if (!query) return null;

    const base = friendsVariablesTemplate();
    const vars = base
      ? { ...base, id: token, count: 20, search: query }
      : { id: token, count: 20, cursor: null, search: query };
    if ("cursor" in vars) vars.cursor = null;

    let objects;
    try {
      objects = await sendForged("user_friends", vars);
    } catch (e) {
      warn("searchFriendId:", query, "search failed —", (e && e.message) || e);
      return null;
    }
    const conn = findConnection(objects);
    const edges = (conn && conn.edges) || [];

    // Require a DEFINITE match — an exact vanity or exact (case-insensitive) name.
    // We must never return an unverified "first result": unfriending is
    // irreversible, and Facebook's search can return near-matches for a query.
    const wantVanity = vanity ? vanity.toLowerCase() : null;
    const wantName = name ? name.trim().toLowerCase() : null;
    let byName = null;
    for (const edge of edges) {
      const node = (edge && edge.node) || {};
      const id = friendProfileId(node);
      if (!id) continue;
      const nodeVanity = (vanityFromUrl(node.url || "") || "").toLowerCase();
      const nodeName = ((node.title && node.title.text) || "").trim().toLowerCase();
      if (wantVanity && nodeVanity && nodeVanity === wantVanity) {
        log("searchFriendId:", query, "→", id, "(vanity match)");
        return id;
      }
      if (wantName && nodeName === wantName && !byName) byName = id;
    }
    if (byName) log("searchFriendId:", query, "→", byName, "(exact name match)");
    else log("searchFriendId:", query, "→ no definite match among", edges.length, "result(s)");
    return byName;
  }

  // Remove a single friend by numeric id. Returns { ok, error }. `trace`, when
  // given, collects one diagnostics line per step for the failure log.
  async function unfriend(unfriendedUserId, trace) {
    const note = (line) => Array.isArray(trace) && trace.push(new Date().toISOString().slice(11, 23) + " " + line);
    note("unfriend via API: target=" + unfriendedUserId + " actor=" + (state.actorId || "none") +
      " boilerplate=" + (state.boilerplate ? "yes" : "no") +
      " doc_id candidates=" + docIdCandidates("user_unfriend").map((c) => c.docId + "/" + c.source).join(",") );
    if (!state.boilerplate) {
      warn("unfriend aborted: no boilerplate captured (browse Facebook first)");
      return { ok: false, error: "no boilerplate captured" };
    }
    if (!state.actorId) {
      warn("unfriend aborted: no actor id (own user id missing from boilerplate)");
      return { ok: false, error: "no actor id" };
    }
    if (!unfriendedUserId) {
      warn("unfriend aborted: no target id");
      return { ok: false, error: "no target id" };
    }
    log("unfriend", unfriendedUserId, "as actor", state.actorId);
    try {
      const objects = await sendForged("user_unfriend", {
        input: {
          source: "bd_profile_button",
          unfriended_user_id: String(unfriendedUserId),
          actor_id: String(state.actorId),
          client_mutation_id: "1",
        },
        scale: 2,
      }, { trace });
      // sendForged already threw on any CRITICAL error, so a response carrying a
      // data payload means the mutation ran. We require the payload so an
      // empty/blocked response isn't mistaken for a removal.
      if (objects.some((o) => o && o.data)) {
        log("unfriend", unfriendedUserId, "→ ok");
        return { ok: true };
      }
      // No data payload — dig out whatever error Facebook gave (any severity),
      // and log the raw first object so a stale doc_id / bad variable is visible.
      const errs = allErrors(objects);
      const reason = errs.length
        ? errs[0].message || errs[0].summary || errs[0].code || JSON.stringify(errs[0])
        : "no data in response (possible stale doc_id or blocked action)";
      warn("unfriend", unfriendedUserId, "→ failed:", reason, "| first object:", JSON.stringify(objects[0] || null).slice(0, 400));
      note("no data payload: " + reason);
      note("first object: " + JSON.stringify(objects[0] || null).slice(0, 600));
      return { ok: false, error: reason };
    } catch (e) {
      warn("unfriend", unfriendedUserId, "→ threw:", (e && e.message) || e);
      note("threw " + ((e && e.name) || "Error") + ": " + ((e && e.message) || e));
      // stale: every doc_id was rejected — the caller switches to the DOM flow
      // rather than failing each remaining friend the same way.
      return { ok: false, error: (e && e.message) || String(e), stale: e instanceof StaleDocIdError };
    }
  }

  // Resolve a vanity profile (e.g. https://www.facebook.com/john.doe) to the
  // owner's numeric id by fetching the profile page and reading an
  // owner-specific marker out of the HTML. Used to backfill ids the friend scan
  // didn't capture, so removal doesn't dead-end. Only owner-specific patterns
  // are trusted (never the viewer's __user id) — unfriending a wrong id would be
  // worse than failing — and it returns null rather than guess.
  // Pull the vanity username out of a profile URL (…/john.doe → "john.doe").
  function vanityFromUrl(url) {
    try {
      const u = new URL(url, "https://www.facebook.com");
      const seg = u.pathname.split("/").filter(Boolean)[0] || "";
      return /^[A-Za-z0-9.\-]+$/.test(seg) ? seg : null;
    } catch (e) {
      return null;
    }
  }

  const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  async function resolveProfileId(url, name) {
    if (!url) return null;
    let text = "";
    try {
      const res = await rawFetch(url);
      text = res.text || "";
      log("resolveProfileId: fetched", url, "HTTP", res.status, "(" + text.length + " bytes)");
    } catch (e) {
      warn("resolveProfileId: fetch failed for", url, "-", (e && e.message) || e);
      return null;
    }
    if (!text) return null;

    const vanity = vanityFromUrl(url);

    // Ordered by confidence. The owner's User node holds the numeric id right
    // next to the person's name, so name-anchoring is the most reliable — the
    // vanity alone shows up in route params with no id nearby. Facebook stores
    // Relay references as {"__ref":"<id>"} and slash-escapes URLs in its JSON.
    const patterns = [];
    if (name) {
      const nesc = reEscape(name);
      patterns.push(new RegExp('"id":"(\\d+)"[\\s\\S]{0,240}?"name":"' + nesc + '"', "i"));
      patterns.push(new RegExp('"name":"' + nesc + '"[\\s\\S]{0,240}?"id":"(\\d+)"', "i"));
      patterns.push(new RegExp('"short_name":"[^"]*"[\\s\\S]{0,80}?"id":"(\\d+)"[\\s\\S]{0,240}?"' + nesc + '"', "i"));
    }
    if (vanity) {
      const vesc = reEscape(vanity);
      patterns.push(new RegExp('"vanity":"' + vesc + '"[\\s\\S]{0,240}?"id":"(\\d+)"', "i"));
      patterns.push(new RegExp('"id":"(\\d+)"[\\s\\S]{0,240}?"vanity":"' + vesc + '"', "i"));
      // owner's canonical url in a User node: …facebook.com\/name" or "url":"\/name"
      patterns.push(new RegExp('"id":"(\\d+)"[\\s\\S]{0,240}?(?:facebook\\.com)?\\\\?/' + vesc + '(?:\\\\?["?])', "i"));
    }
    // Relay-reference and structural fallbacks (owner-specific).
    patterns.push(/"profile_owner":\{"__ref":"(\d+)"/);
    patterns.push(/"profile_owner":\{[\s\S]{0,160}?"id":"(\d+)"/);
    patterns.push(/"__isProfile":"User"[\s\S]{0,160}?"id":"(\d+)"/);
    patterns.push(/fb:\\?\/\\?\/profile\\?\/(\d+)/);

    const actorId = state.actorId ? String(state.actorId) : null;
    for (const re of patterns) {
      const m = text.match(re);
      if (m && m[1]) {
        // Never return the viewer's own id — a wrong match must fail, not
        // unfriend the wrong person.
        if (actorId && m[1] === actorId) {
          log("resolveProfileId:", url, "matched viewer id via", re.source.slice(0, 30), "— rejecting");
          continue;
        }
        log("resolveProfileId:", url, "→", m[1], "(via", re.source.slice(0, 34) + "…)");
        return m[1];
      }
    }

    // Diagnostics: show the markup around the name (best anchor) and vanity.
    if (name) {
      const at = text.indexOf('"name":"' + name + '"');
      if (at >= 0) warn("resolveProfileId: context near name:", text.slice(Math.max(0, at - 260), at + 60));
      else warn("resolveProfileId: exact name", JSON.stringify(name), "not found (may be unicode-escaped in JSON)");
    }
    warn("resolveProfileId: no owner id found in", url);
    return null;
  }

  // ---------------------------------------------------- engagement (posts)

  // Known-good variables for the timeline refetch query (from FriendFilter). Any
  // captured live template is layered on top so a newly-required variable is
  // supplied automatically; we always set id/count/cursor last.
  const POSTS_VARS = {
    UFI2CommentsProvider_commentsKey: "ProfileCometTimelineRoute",
    afterTime: null,
    beforeTime: null,
    displayCommentsContextEnableComment: null,
    displayCommentsContextIsAdPreview: null,
    displayCommentsContextIsAggregatedShare: null,
    displayCommentsContextIsStorySet: null,
    displayCommentsFeedbackContext: null,
    feedLocation: "TIMELINE",
    feedbackSource: 0,
    focusCommentID: null,
    memorializedSplitTimeFilter: null,
    omitPinnedPost: true,
    postedBy: null,
    privacy: null,
    privacySelectorRenderLocation: "COMET_STREAM",
    renderLocation: "timeline",
    scale: 1.5,
    should_show_profile_pinned_post: true,
    stream_count: 1,
    taggedInOnly: null,
    useDefaultActor: false,
  };
  function postsVariables(id, cursor, count) {
    const tmpl = templateFor("ProfileCometTimelineFeedRefetchQuery", /TimelineFeedRefetchQuery/);
    return { ...POSTS_VARS, ...tmpl, id, cursor, count };
  }

  // Reactions dialog query. Template (if captured) supplies any extra required
  // variables; the known per-request fields are always set.
  function reactionsVariables(feedbackId, cursor, count) {
    const tmpl = templateFor("CometUFIReactionsDialogTabContentRefetchQuery", /UFIReactions.*Query/);
    return {
      ...tmpl,
      count,
      cursor,
      feedbackTargetID: feedbackId,
      id: feedbackId,
      reactionType: "NONE",
      scale: 2,
    };
  }

  // Comments pagination query.
  function commentsVariables(feedbackId, cursor) {
    const tmpl = templateFor("CometUFICommentsProviderPaginationQuery", /UFIComments.*Query/);
    return {
      ...tmpl,
      feedbackID: feedbackId,
      after: cursor,
      before: null,
      first: null,
      last: null,
      includeHighlightedComments: false,
      includeNestedComments: true,
      isComet: true,
      isInitialFetch: false,
      isPaginating: true,
      topLevelViewOption: null,
      viewOption: null,
    };
  }

  // Collapse a (multi-part) timeline response into { edges, page_info }.
  // Mirrors FriendFilter's parse_user_posts_glued_response: the User node
  // carries the first units + page_info; deferred parts each stream one story.
  function parsePosts(objects) {
    const result = { edges: [] };
    for (const obj of objects) {
      const data = obj && obj.data;
      if (!data) continue;
      if (data.page_info) {
        result.page_info = data.page_info;
      } else if (data.node && data.node.__typename === "User") {
        const tl = data.node.timeline_list_feed_units;
        if (tl) {
          if (tl.page_info && !result.page_info) result.page_info = tl.page_info;
          for (const ed of tl.edges || []) if (ed && ed.node) result.edges.push(ed.node);
        }
      } else if (data.node) {
        result.edges.push(data.node);
      }
    }
    return result;
  }

  // Pull the post's feedback id (needed to fetch reactions/comments) and its
  // creation time out of a story node.
  function beautifyPost(node) {
    const feedbackId = bfsFind(node, (n, p) => {
      if (typeof n.id !== "undefined" && p[p.length - 1] === "feedback") return n.id;
    });
    const story = bfsFind(node, (n, p) => {
      if ("url" in n && "creation_time" in n && "id" in n && !p.includes("attached_story"))
        return { url: n.url, creationTime: n.creation_time };
    });
    if (!story) return null;
    return {
      feedbackId,
      url: story.url,
      // creation_time is unix seconds; convert to ms (null if absent).
      atMs: typeof story.creationTime === "number" ? story.creationTime * 1000 : null,
    };
  }

  function engagerFromNode(node) {
    if (!node) return null;
    const url = node.url || null;
    const profileId = node.id || null;
    if (!url && !profileId) return null;
    return { profileId, url, name: node.name || "" };
  }

  // Paginate one post's reactors. Returns [{ profileId, url, name }], capped.
  async function getReactions(feedbackId, max) {
    const out = [];
    let cursor = null;
    let page = 0;
    for (;;) {
      if (page > 0) await sleep(600 + Math.random() * 600);
      const objects = await sendForged("user_reactions", reactionsVariables(feedbackId, cursor, 50));
      const reactors = findNodeByParentKey(objects, "reactors");
      const edges = (reactors && reactors.edges) || [];
      for (const edge of edges) {
        const e = engagerFromNode(edge && edge.node);
        if (e) out.push(e);
        if (out.length >= max) return out;
      }
      const pi = (reactors && reactors.page_info) || {};
      const next = pi.end_cursor || null;
      page++;
      // Stop if there's no next page, the cursor didn't advance, or we've paged
      // an unreasonable number of times (guards against a stuck cursor).
      if (!pi.has_next_page || !next || next === cursor || page >= 60) break;
      cursor = next;
    }
    return out;
  }

  // Paginate one post's top-level commenters. Returns [{ profileId, url, name }].
  async function getComments(feedbackId, max) {
    const out = [];
    let cursor = null;
    let page = 0;
    for (;;) {
      if (page > 0) await sleep(600 + Math.random() * 600);
      const objects = await sendForged("user_comments", commentsVariables(feedbackId, cursor));
      const comments = findNodeByParentKey(objects, "display_comments");
      const edges = (comments && comments.edges) || [];
      for (const edge of edges) {
        const e = engagerFromNode(edge && edge.node && edge.node.author);
        if (e) out.push(e);
        if (out.length >= max) return out;
      }
      const pi = (comments && comments.page_info) || {};
      const next = pi.end_cursor || null;
      page++;
      if (!pi.has_next_page || !next || next === cursor || page >= 60) break;
      cursor = next;
    }
    return out;
  }

  // Walk the user's own timeline back through a time window, fetching each
  // post's reactors and commenters via the API. `onPost({ feedbackId, atMs,
  // reactions, comments, postsScanned })` is called per post. Returns
  // { ok, reason, postsScanned }.
  async function scanEngagement({
    actorId,
    cutoffMs,
    maxPosts = 400,
    reactionsPerPost = 500,
    commentsPerPost = 200,
    onPost,
  } = {}) {
    if (!state.boilerplate) return { ok: false, reason: "no-boilerplate" };
    const id = actorId || state.actorId;
    if (!id) return { ok: false, reason: "no-actor-id" };

    let cursor = null;
    let pages = 0;
    let postsScanned = 0;
    let oldStreak = 0;
    for (;;) {
      const objects = await sendForged("user_posts", postsVariables(id, cursor, 5));
      const { edges, page_info: pageInfo } = parsePosts(objects);

      for (const node of edges) {
        const post = beautifyPost(node);
        if (!post || !post.feedbackId) continue;

        // Older than the window? Stop after a few in a row (a pinned/old post
        // near the top shouldn't end the scan early).
        if (post.atMs !== null && post.atMs < cutoffMs) {
          if (++oldStreak >= 3) return { ok: true, postsScanned };
          continue;
        }
        if (post.atMs !== null) oldStreak = 0;

        const reactions = await getReactions(post.feedbackId, reactionsPerPost);
        await sleep(500 + Math.random() * 700);
        const comments = await getComments(post.feedbackId, commentsPerPost);

        postsScanned++;
        if (onPost)
          await onPost({
            feedbackId: post.feedbackId,
            atMs: post.atMs,
            reactions,
            comments,
            postsScanned,
          });
        if (postsScanned >= maxPosts) return { ok: true, postsScanned };
        await sleep(800 + Math.random() * 800);
      }

      pages++;
      cursor = (pageInfo && pageInfo.end_cursor) || null;
      if (!pageInfo || !pageInfo.has_next_page || !cursor || pages >= maxPosts) break;
    }
    return { ok: true, postsScanned };
  }

  window.FriendSweepGraph = {
    hasBoilerplate,
    waitForReady,
    getActorId: () => state.actorId,
    getCollectionToken: collectionToken,
    getFriendsToken: friendsToken,
    scanFriends,
    searchFriendId,
    unfriend,
    resolveProfileId,
    scanEngagement,
    setPersistedDocIds,
    docIdStatus,
    isStaleDocIdError: (e) => e instanceof StaleDocIdError,
  };
})();
