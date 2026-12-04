// The account for the popup and dashboard: what storage says now (peekAccount)
// and what the background worker answers (fetchAccount). Display only — the
// worker checks the plan itself on every command.

(function (root) {
  // license.js keys; pages can't import the worker's module. Keep in step
  // (test/popup.test.mjs checks).
  const SESSION_KEY = "nafsAccount";
  const ENT_KEY = "nafsEntitlement";
  const PENDING_KEY = "nafsPendingRemovals";
  const PRO_GRACE_MS = 7 * 24 * 3600 * 1000;

  /** What storage says about the account, in the shape the worker answers with. */
  root.peekAccount = async function () {
    const got = await chrome.storage.local.get([SESSION_KEY, ENT_KEY, PENDING_KEY]);
    const session = got[SESSION_KEY];
    if (!session) return { signedIn: false };

    const unknown = { signedIn: true, email: session.email, planUnknown: true };
    const ent = got[ENT_KEY];
    if (!ent) return unknown;
    // A plan saved for a different account, or Pro saved too long ago to trust.
    if (ent.email && session.email && ent.email !== session.email) return unknown;
    if (ent.isPro && Date.now() - ent.checkedAt > PRO_GRACE_MS) return unknown;

    const pending = ent.isPro ? 0 : got[PENDING_KEY] || 0;
    return pending ? { ...ent, removalsRemaining: Math.max(0, (ent.removalsRemaining || 0) - pending) } : ent;
  };

  /** The worker's answer; null (or a rejection) when it couldn't give one. */
  root.fetchAccount = async function (force) {
    const resp = await chrome.runtime.sendMessage({ cmd: "getAccount", force: !!force });
    return (resp && resp.entitlement) || null;
  };
})(globalThis);
