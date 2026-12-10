import {
  captureSqliteWorkerClosePolicy,
  ensureSqliteLibrarySelected,
} from "../../infra/bun-sqlite-library.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { resolveWorkerPoolSize } from "../../infra/worker-pool-sizing.js";
import { createOwnedWorkerTaskPool, WorkerTaskPool } from "../../infra/worker-task-pool.js";
import type {
  SessionHistoryWorkerInput,
  SessionTranscriptWorkerInput,
  SessionTranscriptWorkerReply,
} from "./session-transcript-worker.types.js";

const workerUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sessionTranscript);
// V8's default young generation lets each idle reader keep ~60 MiB of nursery.
export const SESSION_TRANSCRIPT_WORKER_LIMITS = {
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 32,
};
// Each transcript worker is its own isolate (~50-90 MiB). Lanes retire every
// worker this long after their last task, and multi-worker lanes retire surplus
// workers this long after each one idles. SQLite handle TTLs stay separate.
export const SESSION_TRANSCRIPT_WORKER_IDLE_MS = 2 * 60_000;

export function createSessionTranscriptReadPool<Input extends SessionTranscriptWorkerInput>(
  maxWorkers: number,
  sharedCompute = false,
) {
  return new WorkerTaskPool<Input, SessionTranscriptWorkerReply<Input["kind"]>>({
    workerUrl,
    prepareWorker: () => {
      // Bun loads one SQLite library per process; workers inherit the parent's selection.
      ensureSqliteLibrarySelected();
      return { options: {} };
    },
    workerOptions: { resourceLimits: SESSION_TRANSCRIPT_WORKER_LIMITS },
    maxWorkers,
    sharedCompute,
  });
}

export function createSessionTranscriptHistoryPool(
  maxWorkers = resolveWorkerPoolSize("singleton"),
) {
  const generations = new Set<{ canCloseNativeResources: boolean }>();
  const pool = createOwnedWorkerTaskPool<
    SessionHistoryWorkerInput,
    SessionTranscriptWorkerReply<SessionHistoryWorkerInput["kind"]>
  >({
    workerUrl,
    workerOptions: { resourceLimits: SESSION_TRANSCRIPT_WORKER_LIMITS },
    maxWorkers,
    // The lane owns full retirement because it must release database custody.
    idleTimeoutMs: 0,
    // Surplus slots exit alone; lane rotation and resource closes join that exit.
    burstIdleTimeoutMs: SESSION_TRANSCRIPT_WORKER_IDLE_MS,
    prepareWorker: () => {
      ensureSqliteLibrarySelected();
      // The worker inherits this same fact at creation; later admission cannot upgrade it.
      const current = { canCloseNativeResources: captureSqliteWorkerClosePolicy() };
      generations.add(current);
      return {
        options: {},
        async releaseResources() {
          generations.delete(current);
        },
      };
    },
    onRetirementFailure() {
      for (const generation of generations) {
        generation.canCloseNativeResources = false;
      }
    },
  });
  return {
    ...pool,
    canCloseNativeResources: () =>
      generations.size > 0 && [...generations].every((entry) => entry.canCloseNativeResources),
  };
}
