/**
 * Runs one feed callback and reports a failure instead of letting it escape.
 *
 * The trainer reacts to each quote, spot price and minute bar without
 * waiting for the work to finish. A promise started that way has nobody to
 * hand its error to, and Node ends the process on an unhandled rejection.
 * One failed Schwab option-chain request while the trainer was looking for
 * an entry therefore restarted the whole backend, for every user, in the
 * middle of the session (production, 2026-12-23 11:31 ET).
 *
 * The callbacks reset their own busy flags in `finally`, so the next quote
 * or bar simply tries again.
 */
export function runFeedCallback(
  run: () => Promise<void>,
  onError: (err: unknown) => void,
): void {
  let pending: Promise<void>;
  try {
    pending = run();
  } catch (err) {
    onError(err);
    return;
  }
  pending.catch(onError);
}
