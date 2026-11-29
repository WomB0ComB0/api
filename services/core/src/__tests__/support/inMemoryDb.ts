import { randomUUID } from 'node:crypto';
import type { UserRole } from '../../auth/tokens.js';
import type { Database, QueryResult } from '../../db.js';

interface StoredUser {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: UserRole;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface StoredRefreshToken {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
}

interface StoredApiKey {
  id: string;
  user_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  scopes: string[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

/**
 * In-memory stand-in for the Postgres `Database` that understands exactly the SQL statements the
 * core service issues, so app-level tests run without a real database.
 */
export function createInMemoryDb() {
  const users = new Map<string, StoredUser>();
  const refreshTokens = new Map<string, StoredRefreshToken>();
  const apiKeys = new Map<string, StoredApiKey>();
  let healthy = true;
  let queryCount = 0;

  const db: Database & {
    users: Map<string, StoredUser>;
    setHealthy: (v: boolean) => void;
    getQueryCount: () => number;
    resetQueryCount: () => void;
  } = {
    users,
    setHealthy(v: boolean) {
      healthy = v;
    },
    getQueryCount() {
      return queryCount;
    },
    resetQueryCount() {
      queryCount = 0;
    },
    async healthCheck() {
      return healthy;
    },
    async close() {},
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<QueryResult<T>> {
      queryCount += 1;
      const sql = text.replace(/\s+/g, ' ').trim();

      // Atomic CTE: register user + initial refresh token
      if (sql.startsWith('WITH created_user AS (')) {
        const [email, name, passwordHash, tokenHash, expiresAt] = params as [
          string,
          string,
          string,
          string,
          string,
        ];
        for (const u of users.values()) {
          if (u.email === email) {
            const err = new Error('duplicate key') as Error & { code: string };
            err.code = '23505';
            throw err;
          }
        }
        const now = new Date().toISOString();
        const user: StoredUser = {
          id: randomUUID(),
          email,
          name,
          password_hash: passwordHash,
          role: 'user',
          is_active: true,
          created_at: now,
          updated_at: now,
        };
        users.set(user.id, user);

        const rt: StoredRefreshToken = {
          id: randomUUID(),
          user_id: user.id,
          token_hash: tokenHash,
          expires_at: expiresAt,
          revoked_at: null,
        };
        refreshTokens.set(rt.id, rt);
        return { rows: [user as unknown as T], rowCount: 1 };
      }

      // Atomic CTE: revoke old refresh token + insert rotated token
      if (sql.startsWith('WITH revoked AS (')) {
        const [oldHash, newHash, newExpiresAt] = params as [string, string, string];
        const rt = [...refreshTokens.values()].find(
          (r) => r.token_hash === oldHash && !r.revoked_at && new Date(r.expires_at).getTime() > Date.now()
        );
        if (!rt) return { rows: [], rowCount: 0 };
        const u = users.get(rt.user_id);
        if (!u || !u.is_active) return { rows: [], rowCount: 0 };

        rt.revoked_at = new Date().toISOString();
        const rotated: StoredRefreshToken = {
          id: randomUUID(),
          user_id: u.id,
          token_hash: newHash,
          expires_at: newExpiresAt,
          revoked_at: null,
        };
        refreshTokens.set(rotated.id, rotated);

        return {
          rows: [
            {
              id: rt.id,
              user_id: rt.user_id,
              expires_at: rt.expires_at,
              revoked_at: rt.revoked_at,
              email: u.email,
              name: u.name,
              role: u.role,
              is_active: u.is_active,
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }

      // Atomic UPDATE ... FROM core.users: verify API key + touch last_used_at
      if (sql.startsWith('UPDATE core.api_keys k SET last_used_at = NOW() FROM core.users u')) {
        const [keyHash] = params as [string];
        const k = [...apiKeys.values()].find(
          (item) =>
            item.key_hash === keyHash &&
            !item.revoked_at &&
            (!item.expires_at || new Date(item.expires_at).getTime() > Date.now())
        );
        if (!k) return { rows: [], rowCount: 0 };
        const u = users.get(k.user_id);
        if (!u || !u.is_active) return { rows: [], rowCount: 0 };
        k.last_used_at = new Date().toISOString();
        return {
          rows: [
            {
              key_id: k.id,
              user_id: k.user_id,
              email: u.email,
              role: u.role,
              is_active: u.is_active,
              scopes: k.scopes,
              expires_at: k.expires_at,
              revoked_at: k.revoked_at,
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM core.users WHERE email = $1')) {
        const [email] = params as [string];
        const found = [...users.values()].find((u) => u.email === email);
        return { rows: found ? [found as unknown as T] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.includes('FROM core.users WHERE id = $1')) {
        const [id] = params as [string];
        const found = users.get(id);
        return { rows: found ? [found as unknown as T] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.includes('FROM core.users ORDER BY created_at DESC')) {
        const [limit, offset] = params as [number, number];
        const all = [...users.values()];
        const page = all.slice(offset, offset + limit).map((u) => ({
          ...u,
          total_count: all.length,
        }));
        return { rows: page as unknown as T[], rowCount: page.length };
      }

      if (sql.startsWith('UPDATE core.users SET name')) {
        const [name, id] = params as [string | null, string];
        const found = users.get(id);
        if (!found) return { rows: [], rowCount: 0 };
        if (name) found.name = name;
        found.updated_at = new Date().toISOString();
        return { rows: [found as unknown as T], rowCount: 1 };
      }

      if (sql.startsWith('DELETE FROM core.users WHERE id = $1')) {
        const [id] = params as [string];
        const existed = users.delete(id);
        return { rows: existed ? [{ id } as unknown as T] : [], rowCount: existed ? 1 : 0 };
      }

      if (sql.startsWith('INSERT INTO core.refresh_tokens')) {
        const [userId, tokenHash, expiresAt] = params as [string, string, string];
        const rt: StoredRefreshToken = {
          id: randomUUID(),
          user_id: userId,
          token_hash: tokenHash,
          expires_at: expiresAt,
          revoked_at: null,
        };
        refreshTokens.set(rt.id, rt);
        return { rows: [rt as unknown as T], rowCount: 1 };
      }

      if (sql.startsWith('UPDATE core.refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1')) {
        const [tokenHash] = params as [string];
        const rt = [...refreshTokens.values()].find((r) => r.token_hash === tokenHash && !r.revoked_at);
        if (rt) rt.revoked_at = new Date().toISOString();
        return { rows: [], rowCount: rt ? 1 : 0 };
      }

      if (sql.startsWith('INSERT INTO core.api_keys')) {
        const [userId, name, prefix, hash, scopes, expiresAt] = params as [
          string,
          string,
          string,
          string,
          string[],
          string | null,
        ];
        const key: StoredApiKey = {
          id: randomUUID(),
          user_id: userId,
          name,
          key_prefix: prefix,
          key_hash: hash,
          scopes,
          last_used_at: null,
          expires_at: expiresAt,
          revoked_at: null,
          created_at: new Date().toISOString(),
        };
        apiKeys.set(key.id, key);
        return { rows: [key as unknown as T], rowCount: 1 };
      }

      if (sql.includes('FROM core.api_keys WHERE user_id = $1')) {
        const [userId] = params as [string];
        const list = [...apiKeys.values()].filter((k) => k.user_id === userId && !k.revoked_at);
        return { rows: list as unknown as T[], rowCount: list.length };
      }

      if (sql.startsWith('UPDATE core.api_keys SET revoked_at')) {
        const [id, userId] = params as [string, string];
        const k = apiKeys.get(id);
        if (!k || k.user_id !== userId || k.revoked_at) return { rows: [], rowCount: 0 };
        k.revoked_at = new Date().toISOString();
        return { rows: [{ id: k.id } as unknown as T], rowCount: 1 };
      }

      throw new Error(`Unhandled SQL in test mock: ${sql}`);
    },
  };

  return db;
}
