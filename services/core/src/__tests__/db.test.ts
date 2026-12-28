import { describe, expect, test } from 'bun:test';
import { runClientTransaction, type TransactionClient } from '../db.js';

describe('runClientTransaction pool hygiene (TLA-ts verified)', () => {
  test('releases cleanly (undefined) on COMMIT or successful ROLLBACK', async () => {
    const queries: string[] = [];
    const releaseArgs: Array<Error | boolean | undefined> = [];
    const client: TransactionClient = {
      async query(text) {
        queries.push(text);
        return { rows: [], rowCount: 0 };
      },
      release(err) {
        releaseArgs.push(err);
      },
    };

    const committed = await runClientTransaction(client, async (tx) => {
      await tx.query('SELECT 1');
      return 'ok';
    });
    expect(committed).toBe('ok');
    expect(queries).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
    expect(releaseArgs).toEqual([undefined]);

    queries.length = 0;
    releaseArgs.length = 0;
    await expect(
      runClientTransaction(client, async () => {
        throw new Error('domain failure');
      })
    ).rejects.toThrow('domain failure');
    expect(queries).toEqual(['BEGIN', 'ROLLBACK']);
    expect(releaseArgs).toEqual([undefined]);
  });

  test('destroys client via release(true) when ROLLBACK fails so poisoned connections never return to pg-pool', async () => {
    const releaseArgs: Array<Error | boolean | undefined> = [];
    const client: TransactionClient = {
      async query(text) {
        if (text === 'ROLLBACK') {
          throw new Error('connection terminated unexpectedly');
        }
        return { rows: [], rowCount: 0 };
      },
      release(err) {
        releaseArgs.push(err);
      },
    };

    await expect(
      runClientTransaction(client, async () => {
        throw new Error('query aborted');
      })
    ).rejects.toThrow('query aborted');

    expect(releaseArgs).toEqual([true]);
  });
});
