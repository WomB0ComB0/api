/**
 * Formal model of PostgreSQL transaction client release in `services/core/src/db.ts`
 * (`withTransaction`) — POST-FIX.
 *
 * POST-FIX guarantee:
 *   When `fn(tx)` or `COMMIT` throws, `withTransaction` attempts `ROLLBACK` inside `catch`
 *   and records `rollbackFailed = true` if `ROLLBACK` throws. In `finally`, it calls
 *   `client.release(rollbackFailed ? true : undefined)` so `pg-pool` destroys any client
 *   whose transaction could not be cleanly rolled back instead of returning a poisoned
 *   connection to the pool.
 *
 * Invariant:
 *   - NoPoisonedClientInPool: A client whose `ROLLBACK` failed is destroyed, never returned
 *     to the pool (`!poisonedClientInPool`).
 */

export let txPhase: 'idle' | 'in_tx' | 'rolling_back' | 'done' = 'idle';
export let clientInAbortedTx = false;
export let rollbackFailed = false;
export let clientDestroyed = false;
export let poisonedClientInPool = false;

export function beginAndFailBody() {
  if (txPhase !== 'idle') return;
  clientInAbortedTx = true;
  txPhase = 'rolling_back';
}

export function rollbackSucceeds() {
  if (txPhase !== 'rolling_back') return;
  clientInAbortedTx = false;
  rollbackFailed = false;
  clientDestroyed = false;
  // Clean client returned to pool via `client.release(undefined)`
  txPhase = 'done';
}

export function rollbackFailsAndDestroysClient() {
  if (txPhase !== 'rolling_back') return;
  rollbackFailed = true;
  // POST-FIX: `finally` calls `client.release(true)` to destroy the tainted client.
  clientDestroyed = true;
  if (clientInAbortedTx && !clientDestroyed) {
    poisonedClientInPool = true;
  }
  txPhase = 'done';
}

export const invariant = () => !poisonedClientInPool;
