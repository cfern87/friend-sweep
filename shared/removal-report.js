// The text the dashboard's "Copy failure logs" button puts on the clipboard:
// every friend a removal couldn't get to, with the error Facebook gave and the
// step-by-step log the content script recorded. Meant to be pasted into a bug
// report, so it carries ids, URLs and error text — never cookies or tokens.

(function (root) {
  /** Friends still flagged as failed removals, most recent failure first. */
  function failedRemovals(friends) {
    return Object.values(friends || {})
      .filter((f) => f && !f.removedAt && f.removeFailedAt)
      .sort((a, b) => (b.removeFailedAt || 0) - (a.removeFailedAt || 0));
  }

  root.failedRemovals = failedRemovals;

  /** A plain-text report of every failed removal. */
  root.buildRemovalFailureReport = function (friends, { version = "?", now = Date.now() } = {}) {
    const failed = failedRemovals(friends);
    const iso = (ts) => (ts ? new Date(ts).toISOString() : "never");
    const out = [
      "Friend Sweep — removal failure log",
      `Generated ${iso(now)} · extension v${version} · ${failed.length} friend${failed.length === 1 ? "" : "s"} couldn't be removed`,
    ];
    // How often each error came up, so a shared cause stands out at the top.
    const byError = {};
    for (const f of failed) {
      const e = f.removeError || "unknown";
      byError[e] = (byError[e] || 0) + 1;
    }
    out.push("", "Errors:");
    for (const [e, n] of Object.entries(byError).sort((a, b) => b[1] - a[1])) out.push(`  ${n}× ${e}`);

    failed.forEach((f, i) => {
      out.push(
        "",
        `=== ${i + 1}/${failed.length}: ${f.name || "(no name)"} ===`,
        `key: ${f.key} · profileId: ${f.profileId || "none"} · url: ${f.url || "none"}`,
        `error: ${f.removeError || "unknown"}`,
        `last tried: ${iso(f.removeFailedAt)} · attempts: ${f.removeAttempts || 1}`
      );
      const log = Array.isArray(f.removeLog) ? f.removeLog : [];
      if (log.length) {
        out.push("log:");
        for (const line of log) out.push("  " + line);
      } else {
        out.push("log: (none — this failure was recorded before detailed logging was added; retry it to capture one)");
      }
    });
    return out.join("\n");
  };
})(globalThis);
