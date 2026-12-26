import { describe, expect, test } from 'bun:test';
import type { Database, QueryExecutor, QueryResult } from '../db.js';
import { BOOTSTRAP_SQL, ensureSchema, SCHEMA_BOOTSTRAP_LOCK_KEY } from '../schema.js';

describe('ensureSchema bootstrap safety', () => {
  test('uses atomic CREATE OR REPLACE TRIGGER without DROP TRIGGER windows', () => {
    expect(BOOTSTRAP_SQL).not.toMatch(/DROP\s+TRIGGER/i);
    expect(BOOTSTRAP_SQL).toContain('CREATE OR REPLACE TRIGGER update_users_updated_at');
    expect(BOOTSTRAP_SQL).toContain('CREATE OR REPLACE TRIGGER update_assets_updated_at');
    expect(BOOTSTRAP_SQL).toContain('CREATE OR REPLACE TRIGGER update_links_updated_at');
    expect(BOOTSTRAP_SQL).toContain('CREATE OR REPLACE TRIGGER increment_clicks');
  });

  test('serializes concurrent replica startups under pg_advisory_xact_lock inside a transaction', async () => {
    const events: string[] = [];
    let lockHeld = false;
    let maxConcurrentInsideLock = 0;
    let currentInsideLock = 0;
    const waiters: Array<() => void> = [];

    const acquireLock = async () => {
      while (lockHeld) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      lockHeld = true;
      currentInsideLock += 1;
      maxConcurrentInsideLock = Math.max(maxConcurrentInsideLock, currentInsideLock);
    };

    const releaseLock = () => {
      if (!lockHeld) return;
      currentInsideLock -= 1;
      lockHeld = false;
      const next = waiters.shift();
      if (next) next();
    };

    const db: Database = {
      async query<T extends Record<string, unknown>>(): Promise<QueryResult<T>> {
        throw new Error('expected ensureSchema to execute inside withTransaction');
      },
      async withTransaction<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T> {
        let txHoldsLock = false;
        const tx: QueryExecutor = {
          async query<R extends Record<string, unknown>>(text: string): Promise<QueryResult<R>> {
            if (text.includes(`pg_advisory_xact_lock(${SCHEMA_BOOTSTRAP_LOCK_KEY})`)) {
              await acquireLock();
              txHoldsLock = true;
              events.push('lock');
              return { rows: [], rowCount: 1 };
            }
            // Yield across a macrotask to force interleaving if locks were not held
            await new Promise((r) => setTimeout(r, 15));
            expect(txHoldsLock).toBe(true);
            events.push('bootstrap');
            return { rows: [], rowCount: 0 };
          },
        };
        try {
          const result = await fn(tx);
          events.push('commit');
          return result;
        } catch (err) {
          events.push('rollback');
          throw err;
        } finally {
          if (txHoldsLock) releaseLock();
        }
      },
      async healthCheck() {
        return true;
      },
      async close() {},
    };

    await Promise.all([ensureSchema(db), ensureSchema(db)]);

    expect(maxConcurrentInsideLock).toBe(1);
    expect(events).toEqual(['lock', 'bootstrap', 'commit', 'lock', 'bootstrap', 'commit']);
  });

  test('releases advisory xact lock on failure so subsequent replica startup succeeds', async () => {
    let lockHeld = false;
    let attempts = 0;

    const db: Database = {
      async query<T extends Record<string, unknown>>(): Promise<QueryResult<T>> {
        return { rows: [], rowCount: 0 };
      },
      async withTransaction<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T> {
        let txHoldsLock = false;
        const tx: QueryExecutor = {
          async query<R extends Record<string, unknown>>(text: string): Promise<QueryResult<R>> {
            if (text.includes('pg_advisory_xact_lock')) {
              expect(lockHeld).toBe(false);
              lockHeld = true;
              txHoldsLock = true;
              return { rows: [], rowCount: 1 };
            }
            attempts += 1;
            if (attempts === 1) {
              throw new Error('transient connection drop');
            }
            return { rows: [], rowCount: 0 };
          },
        };
        try {
          return await fn(tx);
        } finally {
          if (txHoldsLock) lockHeld = false;
        }
      },
      async healthCheck() {
        return true;
      },
      async close() {},
    };

    await expect(ensureSchema(db)).rejects.toThrow('transient connection drop');
    expect(lockHeld).toBe(false);
    await expect(ensureSchema(db)).resolves.toBeUndefined();
    expect(lockHeld).toBe(false);
  });
});
