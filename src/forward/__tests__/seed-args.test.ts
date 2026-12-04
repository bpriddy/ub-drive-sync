import { describe, expect, it, vi } from 'vitest';

vi.mock('../../prisma', () => ({ prisma: {} }));
vi.mock('../../config', () => ({ config: {} }));

import { parseSeedEditStatsArgs } from '../seed';

describe('parseSeedEditStatsArgs', () => {
  it('reads an account id in either form, and nothing at all', () => {
    expect(parseSeedEditStatsArgs([])).toEqual({});
    expect(parseSeedEditStatsArgs(['--account-id', 'acct-1'])).toEqual({ accountId: 'acct-1' });
    expect(parseSeedEditStatsArgs(['--account-id=acct-1'])).toEqual({ accountId: 'acct-1' });
  });

  it('refuses a missing value or a flag where the id should be', () => {
    expect(() => parseSeedEditStatsArgs(['--account-id'])).toThrow(/needs a value/);
    expect(() => parseSeedEditStatsArgs(['--account-id='])).toThrow(/needs a value/);
    expect(() => parseSeedEditStatsArgs(['--account-id', '--confirm'])).toThrow(/needs a value/);
  });

  it('refuses an unknown argument instead of widening the scope', () => {
    expect(() => parseSeedEditStatsArgs(['--acount-id', 'acct-1'])).toThrow(/unknown argument/);
  });
});
