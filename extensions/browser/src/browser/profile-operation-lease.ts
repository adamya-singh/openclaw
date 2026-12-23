/**
 * Leases held by admitted Browser profile work.
 *
 * The profile lifecycle owns admission and draining. This module only carries the
 * lease through async context, so browser entry points can refuse work whose
 * lease was abandoned without importing the lifecycle owner.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { ProfileRuntimeState } from "./server-context.types.js";

export type ProfileOperationLease = {
  readonly generation: number;
  readonly signal: AbortSignal;
  /** How long a transition waits for this work after aborting it. */
  readonly drainTimeoutMs: number;
  /** Resolves only when the work itself has finished. */
  readonly settled: Promise<void>;
  /** Resolves when a transition no longer has to wait: finished or abandoned. */
  readonly drained: Promise<void>;
  /** Rejects when the work is abandoned before its commit was admitted. */
  readonly superseded: Promise<never>;
  readonly abandoned: Error | null;
  /** Admitted commits finish and report their own result, even when abandoned. */
  admitCommit: () => void;
  abandon: (reason: Error) => void;
  settle: () => void;
};

export type ProfileLeaseContext = { generation: number; signal: AbortSignal };

type StoredLeaseContext = ProfileLeaseContext & { lease: ProfileOperationLease };

export const profileLeaseStorage = new AsyncLocalStorage<
  Map<ProfileRuntimeState, StoredLeaseContext>
>();

export function createProfileOperationLease(params: {
  generation: number;
  signal: AbortSignal;
  drainTimeoutMs: number;
}): ProfileOperationLease {
  const settled = createDeferred<void>();
  const drained = createDeferred<void>();
  const superseded = createDeferred<never>();
  void superseded.promise.catch(() => {});
  let abandoned: Error | null = null;
  let committing = false;
  return {
    ...params,
    settled: settled.promise,
    drained: drained.promise,
    superseded: superseded.promise,
    get abandoned() {
      return abandoned;
    },
    admitCommit: () => {
      committing = true;
    },
    abandon: (reason) => {
      abandoned ??= reason;
      drained.resolve();
      if (!committing) {
        superseded.reject(reason);
      }
    },
    settle: () => {
      settled.resolve();
      drained.resolve();
    },
  };
}

/**
 * Refuse browser access from work a finished transition stopped waiting for.
 *
 * A profile keeps its CDP endpoint across restarts, so late work that reconnects
 * by endpoint would otherwise reach the successor browser. Merely aborted work is
 * still drained and may use the browser for its own bounded cleanup.
 */
export function assertProfileOperationNotAbandoned(): void {
  for (const { lease } of profileLeaseStorage.getStore()?.values() ?? []) {
    if (lease.abandoned) {
      throw lease.abandoned;
    }
  }
}
