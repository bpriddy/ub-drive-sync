import { describe, expect, it } from 'vitest';
import { currentPriority, currentTaskContext, taskSlot, withTaskContext } from '../context';

describe('task context', () => {
  it('follows a task through awaits, and is absent outside one', async () => {
    expect(currentTaskContext()).toBeUndefined();
    expect(currentPriority()).toBe('file');
    expect(taskSlot('k', () => 1)).toBeNull();
    await withTaskContext({ priority: 'merge', scope: 'a:global', day: '2025-01-02' }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(currentPriority()).toBe('merge');
      expect(currentTaskContext()?.day).toBe('2025-01-02');
    });
  });

  it('keeps concurrent tasks apart', async () => {
    const seen: string[] = [];
    const task = (day: string, ms: number) =>
      withTaskContext({ priority: 'file', scope: 's', day }, async () => {
        const slot = taskSlot('log', () => [] as string[])!;
        slot.push(day);
        await new Promise((r) => setTimeout(r, ms));
        seen.push(`${currentTaskContext()!.day}:${slot.join(',')}`);
      });
    await Promise.all([task('d1', 5), task('d2', 1)]);
    expect(seen.sort()).toEqual(['d1:d1', 'd2:d2']);
  });
});
