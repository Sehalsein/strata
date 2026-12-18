import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<true>();

/**
 * Runs `work` as background work: nobody is waiting for its answer (a job). Rate-limited
 * lanes (AniList's) serve work someone is waiting for first.
 */
export function inBackground<T>(work: () => Promise<T>): Promise<T> {
  return scope.run(true, work);
}

/** Whether the work running now is background work (`inBackground`). */
export function isBackground(): boolean {
  return scope.getStore() === true;
}
