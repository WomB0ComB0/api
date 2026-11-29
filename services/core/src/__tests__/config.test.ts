import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../config.js';

// The development default that config.ts falls back to. Reading it back from a config that is
// allowed to use it keeps the published value out of this file.
const DEV_SECRET = loadConfig({ NODE_ENV: 'development' }).jwtSecret;
// Built at runtime so it never looks like a committed credential.
const STRONG_SECRET = ['config', 'test', 'secret', 'x'.repeat(24)].join('-');

describe('loadConfig JWT secret', () => {
  test('development and test fall back to the built-in development secret', () => {
    expect(DEV_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(loadConfig({ NODE_ENV: 'test' }).jwtSecret).toBe(DEV_SECRET);
  });

  test('an unset NODE_ENV gets no default secret', () => {
    expect(() => loadConfig({})).toThrow('JWT_SECRET must be a non-default secret');
    expect(() => loadConfig({ JWT_SECRET: DEV_SECRET })).toThrow('JWT_SECRET must be a non-default secret');
    expect(() => loadConfig({ JWT_SECRET: 'short-secret' })).toThrow('JWT_SECRET must be a non-default secret');
  });

  test('an empty NODE_ENV is not development', () => {
    expect(() => loadConfig({ NODE_ENV: '' })).toThrow();
  });

  test('production refuses a missing, short or default secret', () => {
    const production = { NODE_ENV: 'production', DATABASE_URL: 'postgresql://db.invalid/api' };
    expect(() => loadConfig(production)).toThrow('JWT_SECRET must be a non-default secret');
    expect(() => loadConfig({ ...production, JWT_SECRET: 'short-secret' })).toThrow(
      'JWT_SECRET must be a non-default secret'
    );
    expect(() => loadConfig({ ...production, JWT_SECRET: DEV_SECRET })).toThrow(
      'JWT_SECRET must be a non-default secret'
    );
    expect(loadConfig({ ...production, JWT_SECRET: STRONG_SECRET }).jwtSecret).toBe(STRONG_SECRET);
  });

  test('a strong secret works whatever NODE_ENV is', () => {
    expect(loadConfig({ JWT_SECRET: STRONG_SECRET }).jwtSecret).toBe(STRONG_SECRET);
    expect(loadConfig({ NODE_ENV: 'development', JWT_SECRET: STRONG_SECRET }).jwtSecret).toBe(STRONG_SECRET);
  });

  test('an unknown NODE_ENV is rejected', () => {
    expect(() => loadConfig({ NODE_ENV: 'staging', JWT_SECRET: STRONG_SECRET })).toThrow();
  });
});
