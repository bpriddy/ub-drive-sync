/**
 * prisma.ts — single Prisma client for the Job process.
 *
 * The Job is short-lived: it boots, runs ONE mode (poll | run-full-sync |
 * continue | cron | notify | sweep-expired), and exits. A module-level
 * singleton is fine; main.ts calls `prisma.$disconnect()` before process
 * exit so the pool drains cleanly.
 *
 * Pool size override: Prisma's default is `num_physical_cpus * 2 + 1`,
 * which on Cloud Run with --cpu=1 resolves to 3. That's too tight for
 * the parallel per-entity synthesis worker pool (concurrency 8 burns
 * through the default in a hurry). We append `connection_limit` to the
 * DATABASE_URL: DB_CONNECTION_LIMIT, default 20 (D54: drive-sync's share
 * of the Cloud SQL instance's 50). limits().db is a counter of the same
 * size. `pool_timeout` (seconds waiting for a free connection, Prisma's
 * default 10) becomes 60, so a burst of parallel days queues for a
 * connection instead of failing. A value already in the URL wins for both.
 *
 * Reads process.env directly, not config, so importing the client never
 * pulls in the whole env schema; config.ts validates the same variable.
 */
import { PrismaClient } from '@prisma/client';

export const DEFAULT_DB_CONNECTION_LIMIT = 20;
export const DEFAULT_DB_POOL_TIMEOUT_S = 60;

/** DATABASE_URL with the pool settings added where the caller hasn't set them. */
export function buildDatabaseUrl(
  raw: string | undefined,
  connectionLimit: number = DEFAULT_DB_CONNECTION_LIMIT,
  poolTimeoutS: number = DEFAULT_DB_POOL_TIMEOUT_S,
): string | undefined {
  if (!raw) return undefined;
  let url = raw;
  for (const [key, value] of [
    ['connection_limit', connectionLimit],
    ['pool_timeout', poolTimeoutS],
  ] as const) {
    if (url.includes(`${key}=`)) continue;
    url += `${url.includes('?') ? '&' : '?'}${key}=${value}`;
  }
  return url;
}

function connectionLimitFromEnv(): number {
  const n = Number(process.env.DB_CONNECTION_LIMIT);
  return Number.isSafeInteger(n) && n >= 1 ? n : DEFAULT_DB_CONNECTION_LIMIT;
}

const url = buildDatabaseUrl(process.env.DATABASE_URL, connectionLimitFromEnv());
export const prisma = url ? new PrismaClient({ datasources: { db: { url } } }) : new PrismaClient();
