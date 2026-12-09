/**
 * The task a piece of async work belongs to (D54, ub-drive-sync#115).
 *
 * One process runs many days at once, so what used to be per process is per
 * task: the log capture, the phase timer and the usage tally follow the task
 * through every await, and the limits read its priority (a merge is served
 * before a file read). Code outside any task (the CLI, tests, the legacy
 * one-day path) sees no context and keeps its process-wide behaviour.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ScopeKey, TaskPriority } from './types';

export interface TaskContext {
  priority: TaskPriority;
  scope: ScopeKey;
  /** YYYY-MM-DD */
  day: string;
  /**
   * Per-task state owned by other modules (log capture, timer, usage tally),
   * keyed by module so each keeps its own shape.
   */
  slots: Map<string, unknown>;
}

const storage = new AsyncLocalStorage<TaskContext>();

/** Run `fn` as part of a task. A nested call starts a new task. */
export function withTaskContext<T>(
  ctx: Omit<TaskContext, 'slots'> & { slots?: Map<string, unknown> },
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run({ ...ctx, slots: ctx.slots ?? new Map() }, fn);
}

/** The current task, or undefined outside one. */
export function currentTaskContext(): TaskContext | undefined {
  return storage.getStore();
}

/** The current task's priority; work outside a task counts as a file read. */
export function currentPriority(): TaskPriority {
  return storage.getStore()?.priority ?? 'file';
}

/**
 * A module's per-task slot: created on first use within a task, or null
 * outside one (the caller then uses its process-wide state).
 */
export function taskSlot<T>(key: string, init: () => T): T | null {
  const ctx = storage.getStore();
  if (!ctx) return null;
  if (!ctx.slots.has(key)) ctx.slots.set(key, init());
  return ctx.slots.get(key) as T;
}
