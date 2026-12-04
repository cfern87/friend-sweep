// Cache-first display: paint what this machine already knows, then replace it
// with the real answer. No dependencies and no knowledge of this extension, so
// it can be shared (see docs/CACHE_FIRST_DISPLAY.md).
//
//   peek()   fast, local only (storage). Resolve null when nothing is saved.
//   load()   the authoritative answer; may be slow, may reject.
//   paint(value, source)   source is "cache" or "live". Must be repeatable.
//   onState(state)   "slow"  load is taking longer than slowMs
//                    "live"  the real answer is on screen
//                    "failed" load rejected; whatever was painted stays
//   isCurrent()   false once a newer run has replaced this one
//
// Rules it enforces: peek and load run side by side; a peek that lands after
// the live answer is ignored; a failed load never clears the screen; the
// returned promise never rejects.

(function (root) {
  function cacheFirst({ peek, load, paint, onState = () => {}, isCurrent = () => true, slowMs = 1000 }) {
    let settled = false;
    let live = false;

    const cached = Promise.resolve()
      .then(peek)
      .then((value) => {
        if (value != null && !live && isCurrent()) paint(value, "cache");
      })
      .catch((e) => console.warn("[cache-first] saved copy unreadable:", e));

    const timer = setTimeout(() => {
      if (!settled && isCurrent()) onState("slow");
    }, slowMs);

    const fresh = Promise.resolve()
      .then(load)
      .then((value) => {
        if (value == null) throw new Error("No answer.");
        if (!isCurrent()) return;
        live = true;
        paint(value, "live");
        onState("live");
      })
      .catch(async (e) => {
        console.warn("[cache-first] refresh failed:", e);
        // Let the saved copy get on screen before reporting on it.
        await cached;
        if (isCurrent()) onState("failed");
      })
      .finally(() => {
        settled = true;
        clearTimeout(timer);
      });

    return Promise.all([cached, fresh]).then(() => {});
  }

  root.cacheFirst = cacheFirst;
})(globalThis);
