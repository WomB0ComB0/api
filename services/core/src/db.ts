import { Logger, LogLevel } from '@resq-systems/logger';
import pg from 'pg';

const { Pool } = pg;

const dbLog = Logger.getLogger('[core-db]', {
  minLevel: LogLevel.WARN,
  includeTimestamp: true,
  colorize: false,
});

export interface QueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface QueryExecutor {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResult<T>>;
}

export interface Database extends QueryExecutor {
  withTransaction?<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T>;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
}

export function createDatabase(connectionString: string): Database {
  const pool = new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    query_timeout: 12_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    maxUses: 7_500,
  });

  // Prevent unhandled pool errors from crashing the process on transient Postgres restarts
  pool.on('error', (err) => {
    dbLog.error('Unexpected idle PostgreSQL client error', err);
  });

  return {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params?: unknown[]
    ): Promise<QueryResult<T>> {
      const result = await pool.query<T>(text, params);
      return {
        rows: result.rows,
        rowCount: result.rowCount,
      };
    },

    async withTransaction<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      const tx: QueryExecutor = {
        async query<R extends Record<string, unknown> = Record<string, unknown>>(
          text: string,
          params?: unknown[]
        ): Promise<QueryResult<R>> {
          const result = await client.query<R>(text, params);
          return {
            rows: result.rows,
            rowCount: result.rowCount,
          };
        },
      };
      try {
        await client.query('BEGIN');
        const value = await fn(tx);
        await client.query('COMMIT');
        return value;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          dbLog.error('Failed to rollback PostgreSQL transaction', rollbackErr);
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async healthCheck(): Promise<boolean> {
      await pool.query('SELECT 1');
      return true;
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}
