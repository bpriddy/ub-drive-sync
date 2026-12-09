/**
 * The pool settings prisma.ts adds to DATABASE_URL (D54): connection_limit
 * and pool_timeout, each only when the URL doesn't already set it.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@prisma/client', () => ({ PrismaClient: class {} }));

import { buildDatabaseUrl } from '../prisma';

const BASE = 'postgresql://u:p@localhost:5432/db';

describe('buildDatabaseUrl', () => {
  it('adds the defaults: 20 connections, a 60 s pool timeout', () => {
    expect(buildDatabaseUrl(BASE)).toBe(`${BASE}?connection_limit=20&pool_timeout=60`);
  });

  it('appends to an existing query string', () => {
    expect(buildDatabaseUrl(`${BASE}?schema=public`, 12)).toBe(
      `${BASE}?schema=public&connection_limit=12&pool_timeout=60`,
    );
  });

  it('keeps values the URL already sets', () => {
    expect(buildDatabaseUrl(`${BASE}?connection_limit=5`)).toBe(
      `${BASE}?connection_limit=5&pool_timeout=60`,
    );
    expect(buildDatabaseUrl(`${BASE}?pool_timeout=0`, 20)).toBe(
      `${BASE}?pool_timeout=0&connection_limit=20`,
    );
  });

  it('returns undefined without a URL', () => {
    expect(buildDatabaseUrl(undefined)).toBeUndefined();
  });
});
