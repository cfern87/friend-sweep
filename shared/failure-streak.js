// The failure-streak safeguard for removals, the same rule the CRM uses for
// campaigns (its failureStreak.ts). A run of failures one after another is the
// clearest sign something is wrong on Facebook's side, and carrying on only
// adds to the pattern Facebook flags. So the removal stops itself, and starting
// another within 24 hours asks first. Used by background.js and the dashboard.

(function (root) {
  const DEFAULT_LIMIT = 5;
  const MIN_LIMIT = 1;
  const MAX_LIMIT = 100;
  const RISK_WINDOW_MS = 24 * 60 * 60 * 1000;

  root.FailureStreak = {
    DEFAULT_LIMIT,
    RISK_WINDOW_MS,

    /** The limit as a whole number in range; anything unusable is the default. */
    clampLimit(v) {
      if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_LIMIT;
      return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.round(v)));
    },

    /** Failures in a row that stop a removal, from the saved settings. */
    limitFrom(settings) {
      return this.clampLimit(settings && settings.failureStreakLimit);
    },

    stopMessage(failures) {
      return `Stopped automatically after ${failures} failed ${failures === 1 ? "removal" : "removals in a row"}. ` +
        "Check Facebook for a warning before removing anyone else.";
    },

    /** When it's safer to start again, or 0 outside the 24-hour window. */
    riskyUntil(settings, now = Date.now()) {
      const at = settings && settings.failureStoppedAt;
      if (typeof at !== "number") return 0;
      return now < at + RISK_WINDOW_MS ? at + RISK_WINDOW_MS : 0;
    },
  };
})(globalThis);
