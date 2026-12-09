/**
 * The scheduler's resource probe (D54, ub-drive-sync#115): whether a file's
 * read may start now, given what the files already started will need.
 *
 * `canStart` is only a check, and the scheduler starts files in a loop, so a
 * probe that looked only at the limits would start ten Sheets files at once
 * that then sit in the pacer holding file slots. This one RESERVES: a file
 * that starts takes a reservation (`begin`, called synchronously as its read
 * starts) and holds it until the read settles. Against those reservations a
 * file is refused while:
 *
 *   - a gate (Drive, Docs, Slides, Sheets) it calls has a started file whose
 *     first call through it hasn't got through yet, and the gate's pacer
 *     would make a call starting now wait (`delayUntilNextMs() > 0`): it
 *     would only queue behind that file;
 *   - for Drive, the same with the limiter's in-flight cap full;
 *   - its download doesn't fit the byte budget beside the started files'
 *     (ByteBudget's rule: a light file fits under the capacity, a heavy one,
 *     or one of unknown size, runs alone);
 *   - it reads a Google-native file (Docs, Slides, Sheets: the API response
 *     is held whole in memory, outside the byte budget) and NATIVE_READS_MAX
 *     are already in flight.
 *
 * "Got through" is told by the pacers' start hooks, which run in the async
 * context of the call that started: each read runs inside its reservation's
 * own AsyncLocalStorage, so a call is matched to its file, and calls from a
 * merge or another file don't count. Whenever room frees (a call gets
 * through, a call ends, a reservation ends, a pacer's wait runs out),
 * `onChange` fires so the scheduler dispatches again; without it the
 * scheduler could stall with every file refused.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ResourceProbe } from './core';
import type { FileProfile, PacedApi } from './types';

/** A paced API, as the probe sees it. */
export interface GatePacer {
  /** How long a call starting now would wait for its start slot; 0: at once. */
  delayUntilNextMs(): number;
  /** Called in the caller's async context whenever a call's start slot comes up. */
  onStart(fn: () => void): () => void;
}

/** The Drive limiter's in-flight cap. */
export interface InFlightCap {
  readonly inFlight: number;
  readonly maxCallsInFlight: number;
  onCallEnd(fn: () => void): () => void;
}

export interface ReservingProbeOptions {
  pacers: Record<PacedApi, GatePacer>;
  drive: InFlightCap;
  /** The download budget's shape (DOWNLOAD_INFLIGHT_BYTES, DOWNLOAD_HEAVY_BYTES). */
  bytes: { capacityBytes: number; heavyBytes: number };
  nativeReadsMax: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

/** A started file's hold on the probe: run its read inside it. */
export interface FileReservation {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

interface Held {
  /** Gates whose first call hasn't got through yet. */
  pending: Set<PacedApi>;
  /** It downloads, charged `charge` bytes (the whole capacity for a heavy file). */
  downloads: boolean;
  charge: number;
  heavy: boolean;
  native: boolean;
  ended: boolean;
}

const NATIVE: ReadonlySet<PacedApi> = new Set(['docs', 'slides', 'sheets']);
const GATES: readonly PacedApi[] = ['drive', 'docs', 'slides', 'sheets'];

export class ReservingProbe implements ResourceProbe {
  private readonly store = new AsyncLocalStorage<Held>();
  private readonly listeners = new Set<() => void>();
  private readonly outstanding: Record<PacedApi, number> = {
    drive: 0,
    docs: 0,
    slides: 0,
    sheets: 0,
  };
  private reservedBytes = 0;
  private byteHolders = 0;
  private heavyHeld = false;
  private nativeInFlight = 0;
  /** One wake-up timer per gate while a file waits for its pacer. */
  private readonly timers = new Set<PacedApi>();
  private readonly unhook: Array<() => void> = [];
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(private readonly o: ReservingProbeOptions) {
    this.setTimer =
      o.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    for (const gate of GATES) {
      this.unhook.push(o.pacers[gate].onStart(() => this.gotThrough(gate)));
    }
    this.unhook.push(o.drive.onCallEnd(() => this.changed()));
  }

  canStart(p: FileProfile): boolean {
    for (const gate of p.gates) {
      if (this.outstanding[gate] === 0) continue;
      const delay = this.o.pacers[gate].delayUntilNextMs();
      if (delay > 0) {
        this.wakeAfter(gate, delay);
        return false;
      }
      if (gate === 'drive' && this.o.drive.inFlight >= this.o.drive.maxCallsInFlight) return false;
    }
    if (p.gates.some((g) => NATIVE.has(g)) && this.nativeInFlight >= this.o.nativeReadsMax) {
      return false;
    }
    const dl = this.download(p);
    if (dl) {
      if (dl.heavy) return this.byteHolders === 0;
      return !this.heavyHeld && this.reservedBytes + dl.charge <= this.o.bytes.capacityBytes;
    }
    return true;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Reserve for a file that starts now. Call synchronously as its read starts. */
  begin(p: FileProfile): FileReservation {
    const dl = this.download(p);
    const held: Held = {
      pending: new Set(p.gates),
      downloads: dl !== null,
      charge: dl?.charge ?? 0,
      heavy: dl?.heavy ?? false,
      native: p.gates.some((g) => NATIVE.has(g)),
      ended: false,
    };
    for (const gate of held.pending) this.outstanding[gate]++;
    if (dl) {
      this.byteHolders++;
      this.reservedBytes += held.charge;
      if (held.heavy) this.heavyHeld = true;
    }
    if (held.native) this.nativeInFlight++;
    return {
      run: <T>(fn: () => Promise<T>) =>
        this.store.run(held, async () => {
          try {
            return await fn();
          } finally {
            this.end(held);
          }
        }),
    };
  }

  /** Unhook from the pacers and the limiter. */
  close(): void {
    for (const fn of this.unhook.splice(0)) fn();
  }

  /** Bookkeeping, for the tests and the util line. */
  snapshot(): {
    outstanding: Record<PacedApi, number>;
    reservedBytes: number;
    nativeInFlight: number;
  } {
    return {
      outstanding: { ...this.outstanding },
      reservedBytes: this.reservedBytes,
      nativeInFlight: this.nativeInFlight,
    };
  }

  // ── internals ──

  /** A file downloads when it has bytes, or a Drive gate and an unknown size. */
  private download(p: FileProfile): { charge: number; heavy: boolean } | null {
    const { capacityBytes, heavyBytes } = this.o.bytes;
    if (p.bytes === null) {
      return p.gates.includes('drive') ? { charge: capacityBytes, heavy: true } : null;
    }
    if (!Number.isFinite(p.bytes) || p.bytes < 0 || p.bytes >= heavyBytes) {
      return { charge: capacityBytes, heavy: true };
    }
    return { charge: p.bytes, heavy: false };
  }

  /** A call started through `gate`: if it is a reserved file's first, that gate frees. */
  private gotThrough(gate: PacedApi): void {
    const held = this.store.getStore();
    if (!held || held.ended || !held.pending.delete(gate)) return;
    this.outstanding[gate]--;
    this.changed();
  }

  private end(held: Held): void {
    if (held.ended) return;
    held.ended = true;
    for (const gate of held.pending) this.outstanding[gate]--;
    held.pending.clear();
    if (held.downloads) {
      this.byteHolders--;
      this.reservedBytes -= held.charge;
      if (held.heavy) this.heavyHeld = false;
    }
    if (held.native) this.nativeInFlight--;
    this.changed();
  }

  private wakeAfter(gate: PacedApi, ms: number): void {
    if (this.timers.has(gate)) return;
    this.timers.add(gate);
    this.setTimer(() => {
      this.timers.delete(gate);
      this.changed();
    }, ms);
  }

  private changed(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        // a listener never breaks the probe
      }
    }
  }
}
