// Time limits for the page's proving work. Only time the page is visible counts: a phone that is locked or a tab in the background
// may be slowed or paused, and that is not the work being stuck.

/**
 * For one proof. The largest circuit takes about half a second on a desktop in Node and up to 8 s single-threaded on a busy
 * two-core machine in Chrome; five minutes leaves a phone many times slower than that room to finish.
 */
export const PROOF_LIMIT_MS = 5 * 60_000;
/** For downloading one proving file (the largest is about 4.5 MB, so this allows a very slow mobile link). */
export const FILE_LIMIT_MS = 10 * 60_000;
/** For one Cache Storage operation, which is only a shortcut. */
export const CACHE_LIMIT_MS = 5_000;

const pageHidden = () => globalThis.document?.visibilityState === "hidden";

/** `work`, or `expired()` once `limitMs` of visible time has passed. The result of work that expired is dropped. */
export function withinVisible<T>(work: Promise<T>, limitMs: number, expired: () => Error, hidden: () => boolean = pageHidden): Promise<T> {
  return new Promise((resolve, reject) => {
    const tick = Math.max(1, Math.min(1000, Math.floor(limitMs / 10)));
    let seen = 0, last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      // A sleeping device runs no timers: one late tick does not count as the whole gap.
      if (!hidden()) seen += Math.min(now - last, 2 * tick);
      last = now;
      if (seen >= limitMs) { clearInterval(timer); reject(expired()); }
    }, tick);
    work.then((v) => { clearInterval(timer); resolve(v); }, (e) => { clearInterval(timer); reject(e); });
  });
}
