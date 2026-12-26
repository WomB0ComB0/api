/**
 * TLA-ts formal model of `services/core/src/modules/auth/service.ts` (post-fix):
 *   1. `getDummyPasswordHash()` memoized promise clears `dummyHashPromise` on rejection so
 *      subsequent logins retry and recover instead of failing permanently.
 *   2. Atomic refresh-token rotation + logout + concurrent replay (`refresh(t1)` by `c1`, `c2`).
 *
 * Safety invariants:
 *   1. `noPermanentDummyHashPoisoning`: Subsequent calls after a transient failure never hit
 *      a cached rejected promise.
 *   2. `atMostOneRefreshWins`: Two concurrent `refresh()` calls with `t1` issue at most one `t2`.
 */

type Client = 'c1' | 'c2';
type DummyState = 'empty' | 'computing' | 'resolved' | 'rejected_cached';

export let dummyState: DummyState = 'empty';
export let transientFailed = false;
export let retryAttemptedAfterFailure = false;
export let poisonedRetryHit = false;

export let t1Revoked = false;
export let t2IssuedCount = 0;
export let clientRefreshed: Record<Client, boolean> = { c1: false, c2: false };

// --- `getDummyPasswordHash()` transitions (post-fix) ---

export const startDummyHash = () => {
  if (dummyState === 'empty') {
    if (transientFailed) retryAttemptedAfterFailure = true;
    dummyState = 'computing';
  } else if (dummyState === 'rejected_cached') {
    retryAttemptedAfterFailure = true;
    poisonedRetryHit = true;
  }
};

export const dummyHashFails = () => {
  if (dummyState !== 'computing' || transientFailed) return;
  transientFailed = true;
  // Post-fix: `.catch` clears `dummyHashPromise = null` when identity matches
  dummyState = 'empty';
};

export const dummyHashSucceeds = () => {
  if (dummyState !== 'computing') return;
  dummyState = 'resolved';
};

// --- Atomic CTE refresh rotation ---

export const refreshWithT1 = (c: Client) => {
  if (clientRefreshed[c]) return;
  clientRefreshed[c] = true;
  if (!t1Revoked) {
    t1Revoked = true;
    t2IssuedCount += 1;
  }
};

export const logoutT1 = () => {
  if (t1Revoked) return;
  t1Revoked = true;
};

// --- Safety Invariants ---

export const noPermanentDummyHashPoisoning = () => !poisonedRetryHit;

export const atMostOneRefreshWins = () => t2IssuedCount <= 1;
