/**
 * Per-profile Browser lifecycle actor.
 *
 * Starts and destructive transitions share one settled serial tail. Ordinary
 * tab/action work uses generation leases, so it remains concurrent while a
 * transition can still abort and drain all previously admitted work.
 *
 * The drain is bounded. Work that ignores its abort signal is abandoned: its
 * caller fails, it can no longer commit or reach the browser, and it only keeps
 * profile data from being released until it really finishes.
 */
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { getChromeMcpModule } from "./chrome-mcp.runtime.js";
import type { RunningChrome } from "./chrome.js";
import { stopOpenClawChrome, stopOwnedOpenClawChrome } from "./chrome.js";
import type { ResolvedBrowserConfig, ResolvedBrowserProfile } from "./config.js";
import { BrowserProfileUnavailableError } from "./errors.js";
import type { ExtensionRelayResource } from "./extension-relay/relay-access.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import {
  createProfileOperationLease,
  type ProfileLeaseContext,
  type ProfileOperationLease,
  profileLeaseStorage,
} from "./profile-operation-lease.js";
import { getLoadedPwAiModule } from "./pw-ai-module.js";
import type { PlaywrightConnectionRetirement } from "./pw-session.js";
import type { BrowserServerState, ProfileRuntimeState } from "./server-context.types.js";

const log = createSubsystemLogger("browser").child("lifecycle");

// Aborted work normally settles at once, or within the 2 s bounds of its own
// adapter calls. Managed Chrome cleanup can then take about 10 s, and clients
// give a stop request 15-20 s, so the drain has to stay well below the rest.
const PROFILE_OPERATION_DRAIN_TIMEOUT_MS = 3_000;
// An aborted start may still be terminating the Chrome process it spawned
// (SIGTERM, then SIGKILL, 5 s each). Give up only once that has to be over.
const PROFILE_START_DRAIN_TIMEOUT_MS = 12_000;

type ProfileLifecycleTerminal = "deleted" | "config-removed";

type ProfileLifecycleActor = {
  generation: number;
  configRevision: number;
  controller: AbortController;
  /** Settled-only tail: failed starts/transitions never poison later work. */
  tail: Promise<void>;
  starts: Map<string, Promise<void>>;
  /** Admitted work a transition still has to drain. */
  leases: Set<ProfileOperationLease>;
  /** Work a transition gave up on that has not finished yet. */
  abandonedLeases: Set<ProfileOperationLease>;
  handles: Set<RunningChrome>;
  cleanupChromeMcp: Set<string>;
  cleanupPlaywright: Map<string, PlaywrightConnectionRetirement>;
  cleanupRelays: Set<ExtensionRelayResource>;
  terminal: ProfileLifecycleTerminal | null;
  transitionReason: string | null;
  blockedReason: string | null;
};

type ProfileTransitionOptions = {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  reason: string;
  terminal?: ProfileLifecycleTerminal;
  advanceConfigRevision?: boolean;
  closeRelay?: boolean;
  captureProfileResources?: boolean;
  /** Bridge runtimes must not retire process-global adapters shared by another runtime. */
  closeSharedAdapters?: boolean;
  managedChrome?: "stop" | "release-profile-data";
  exposeReason?: boolean;
  afterCleanup?: () => Promise<void>;
  rollbackTerminalOnFailure?: boolean;
};

type ProfileTransitionResult = {
  stopped: boolean;
};

const profileLifecycles = new WeakMap<ProfileRuntimeState, ProfileLifecycleActor>();
const stoppingBrowserRuntimes = new WeakSet<BrowserServerState>();

function createProfileLifecycleActor(): ProfileLifecycleActor {
  return {
    generation: 0,
    configRevision: 0,
    controller: new AbortController(),
    tail: Promise.resolve(),
    starts: new Map(),
    leases: new Set(),
    abandonedLeases: new Set(),
    handles: new Set(),
    cleanupChromeMcp: new Set(),
    cleanupPlaywright: new Map(),
    cleanupRelays: new Set(),
    terminal: null,
    transitionReason: null,
    blockedReason: null,
  };
}

/** Internal lifecycle state stays outside the public Browser runtime API shape. */
export function getProfileLifecycle(runtime: ProfileRuntimeState): ProfileLifecycleActor {
  let actor = profileLifecycles.get(runtime);
  if (!actor) {
    actor = createProfileLifecycleActor();
    profileLifecycles.set(runtime, actor);
  }
  return actor;
}

export function isBrowserRuntimeRunning(state: BrowserServerState): boolean {
  return !stoppingBrowserRuntimes.has(state);
}

export function markBrowserRuntimeStopping(state: BrowserServerState): void {
  stoppingBrowserRuntimes.add(state);
}

/** Internal control flow: an owned unhealthy process needs a destructive fence. */
export class ProfileRestartRequiredError extends Error {
  constructor() {
    super("Managed browser restart requires a lifecycle transition.");
    this.name = "ProfileRestartRequiredError";
  }
}

export function isProfileRestartRequiredError(err: unknown): boolean {
  return err instanceof ProfileRestartRequiredError;
}

export function isWithinProfileOperationLease(runtime: ProfileRuntimeState): boolean {
  return profileLeaseStorage.getStore()?.has(runtime) === true;
}

function lifecycleError(profileName: string, detail: string): BrowserProfileUnavailableError {
  return new BrowserProfileUnavailableError(
    `Browser profile "${profileName}" lifecycle changed while work was pending (${detail}).`,
  );
}

function toLifecycleError(value: unknown, message: string): Error {
  return value instanceof Error ? value : new Error(message, { cause: value });
}

function assertRuntimeAdmission(state: BrowserServerState): void {
  if (!isBrowserRuntimeRunning(state)) {
    throw new BrowserProfileUnavailableError("Browser runtime is stopping.");
  }
}

function assertProfileCurrent(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  configRevision: number;
  generation?: number;
  allowBlocked?: boolean;
}): void {
  assertRuntimeAdmission(params.state);
  const actor = getProfileLifecycle(params.runtime);
  if (actor.terminal) {
    throw lifecycleError(params.runtime.profile.name, actor.terminal);
  }
  if (actor.blockedReason && !params.allowBlocked) {
    throw lifecycleError(params.runtime.profile.name, actor.blockedReason);
  }
  if (actor.configRevision !== params.configRevision) {
    throw lifecycleError(params.runtime.profile.name, "profile config changed");
  }
  if (params.generation != null && actor.generation !== params.generation) {
    throw lifecycleError(params.runtime.profile.name, "operation superseded");
  }
}

/** Allow a lifecycle retry to repair a failed cleanup while fencing stale config. */
export function assertProfileLifecycleContext(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  configRevision: number;
}): void {
  assertProfileCurrent({ ...params, allowBlocked: true });
}

function combineSignals(lifecycleSignal: AbortSignal, callerSignal?: AbortSignal): AbortSignal {
  if (!callerSignal || callerSignal === lifecycleSignal) {
    return lifecycleSignal;
  }
  return AbortSignal.any([lifecycleSignal, callerSignal]);
}

/** Observe shared lifecycle work without transferring cancellation ownership. */
export function waitForProfileOperation<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  signal.throwIfAborted();
  let onAbort!: () => void;
  const waiting = new Promise<T>((resolve, reject) => {
    onAbort = () => reject(toLifecycleError(signal.reason, "Browser operation aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolve, reject);
  });
  return waiting.finally(() => signal.removeEventListener("abort", onAbort));
}

/**
 * Run admitted work under a lease. The caller stops waiting when a transition
 * abandons the lease; the work itself keeps it until it finishes.
 */
async function runWithLease<T>(
  runtime: ProfileRuntimeState,
  context: ProfileLeaseContext & { drainTimeoutMs: number },
  work: (
    lease: ProfileOperationLease,
    runInLease: <R>(run: () => Promise<R>) => Promise<R>,
  ) => Promise<T>,
): Promise<T> {
  const actor = getProfileLifecycle(runtime);
  const lease = createProfileOperationLease(context);
  const contexts = new Map(profileLeaseStorage.getStore());
  contexts.set(runtime, { generation: context.generation, signal: context.signal, lease });
  actor.leases.add(lease);
  const running = (async () => {
    try {
      return await work(lease, (run) => profileLeaseStorage.run(contexts, run));
    } finally {
      actor.leases.delete(lease);
      actor.abandonedLeases.delete(lease);
      lease.settle();
    }
  })();
  return await Promise.race([running, lease.superseded]);
}

/** Wait for aborted work, but never longer than each lease allows. */
async function drainProfileLeases(
  runtime: ProfileRuntimeState,
  abortReason: Error,
  transitionReason: string,
): Promise<void> {
  const actor = getProfileLifecycle(runtime);
  let abandonedCount = 0;
  await Promise.all(
    [...actor.leases].map((lease) =>
      raceWithTimeout(lease.drained, lease.drainTimeoutMs, () => {
        actor.leases.delete(lease);
        actor.abandonedLeases.add(lease);
        lease.abandon(abortReason);
        abandonedCount += 1;
      }),
    ),
  );
  if (abandonedCount > 0) {
    log.warn(
      `Browser profile "${runtime.profile.name}": ${abandonedCount} operation(s) did not stop in time (${transitionReason}). Continuing without them; their results are discarded.`,
    );
  }
}

/** Profile data must outlive every operation that could still be using it. */
async function assertProfileDataReleasable(runtime: ProfileRuntimeState): Promise<void> {
  const { abandonedLeases } = getProfileLifecycle(runtime);
  if (abandonedLeases.size === 0) {
    return;
  }
  // Closing the adapters and Chrome usually unblocks work that ignored its abort.
  await raceWithTimeout(
    Promise.all([...abandonedLeases].map((lease) => lease.settled)),
    PROFILE_OPERATION_DRAIN_TIMEOUT_MS,
    () => undefined,
  );
  if (abandonedLeases.size > 0) {
    throw new BrowserProfileUnavailableError(
      `Cannot release browser profile "${runtime.profile.name}" data: ${abandonedLeases.size} earlier operation(s) have not finished. The browser is stopped and its data was kept. Retry in a moment; if this persists, restart the Gateway.`,
    );
  }
}

/** Return the current runtime object; terminal tombstones stay until exact cleanup removes them. */
export function getOrCreateProfileRuntime(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
): ProfileRuntimeState {
  assertRuntimeAdmission(state);
  const current = state.profiles.get(profile.name);
  if (current) {
    getProfileLifecycle(current);
    return current;
  }
  const created: ProfileRuntimeState = { profile, running: null, lastTargetId: null };
  getProfileLifecycle(created);
  state.profiles.set(profile.name, created);
  return created;
}

/** Track an exact managed-process handle before it can be adopted or retired. */
export function registerProfileHandle(
  runtime: ProfileRuntimeState,
  running: RunningChrome,
): boolean {
  getProfileLifecycle(runtime).handles.add(running);
  running.proc.on("exit", () => releaseProfileHandle(runtime, running));
  if (running.proc.exitCode != null || running.proc.signalCode != null) {
    releaseProfileHandle(runtime, running);
    return false;
  }
  return true;
}

/** Release only the exact managed-process handle that completed cleanup. */
export function releaseProfileHandle(runtime: ProfileRuntimeState, running: RunningChrome): void {
  getProfileLifecycle(runtime).handles.delete(running);
  if (runtime.running === running) {
    runtime.running = null;
  }
}

/** True only while a captured start still owns the current profile generation. */
export function isProfileGenerationCurrent(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  configRevision: number;
  generation: number;
}): boolean {
  const actor = getProfileLifecycle(params.runtime);
  return (
    isBrowserRuntimeRunning(params.state) &&
    !actor.terminal &&
    !actor.blockedReason &&
    actor.configRevision === params.configRevision &&
    actor.generation === params.generation
  );
}

/**
 * Run ordinary profile work under a concurrent generation lease.
 *
 * Passing the current lifecycle signal denotes nested work already covered by
 * an outer lease; this avoids self-deadlock while preserving cancellation.
 */
export async function withProfileOperationLease<T>(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  configRevision: number;
  signal?: AbortSignal;
  /** Shared producers belong to the lifecycle, never to their first caller. */
  ownership?: "caller" | "lifecycle";
  run: (signal: AbortSignal) => Promise<T>;
  commit?: (result: T) => void | Promise<void>;
}): Promise<T> {
  params.signal?.throwIfAborted();
  const actor = getProfileLifecycle(params.runtime);
  const inherited = profileLeaseStorage.getStore();
  const parent = params.ownership === "lifecycle" ? undefined : inherited?.get(params.runtime);
  if (parent) {
    const signal = combineSignals(parent.signal, params.signal);
    signal.throwIfAborted();
    assertProfileCurrent({ ...params, generation: parent.generation });
    const result = await params.run(signal);
    signal.throwIfAborted();
    assertProfileCurrent({ ...params, generation: parent.generation });
    await params.commit?.(result);
    return result;
  }

  const requestedGeneration = actor.generation;
  assertProfileCurrent({ ...params, generation: requestedGeneration });
  // The settled actor tail is the readiness barrier for new ordinary work.
  // Re-read after every await so a synchronously-started transition cannot be
  // skipped between observing an old settled tail and lease admission.
  for (;;) {
    const ready = actor.tail;
    await waitForProfileOperation(ready, params.signal);
    if (actor.tail === ready) {
      break;
    }
  }
  assertProfileCurrent({ ...params, generation: requestedGeneration });
  const generation = requestedGeneration;
  const lifecycleSignal = actor.controller.signal;
  const signal =
    params.ownership === "lifecycle"
      ? lifecycleSignal
      : combineSignals(lifecycleSignal, params.signal);
  signal.throwIfAborted();
  return await runWithLease(
    params.runtime,
    { generation, signal, drainTimeoutMs: PROFILE_OPERATION_DRAIN_TIMEOUT_MS },
    async (lease, runInLease) => {
      const result = await runInLease(async () => await params.run(signal));
      signal.throwIfAborted();
      assertProfileCurrent({ ...params, generation });
      // This assertion is the operation's linearization point. Once admitted,
      // an async persistent commit is never cancelled: a later reset/delete/stop
      // drains behind it. If it outlasts that drain it still completes and
      // reports its result, and reset/delete keep the profile data until then.
      lease.admitCommit();
      await params.commit?.(result);
      return result;
    },
  );
}

/** Queue one lifecycle-owned start, coalescing callers with the same start key. */
export function enqueueProfileStart(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  configRevision: number;
  key: string;
  signal?: AbortSignal;
  run: (signal: AbortSignal, generation: number) => Promise<void>;
}): Promise<void> {
  assertProfileCurrent(params);
  params.signal?.throwIfAborted();
  const actor = getProfileLifecycle(params.runtime);
  const existing = actor.starts.get(params.key);
  if (existing) {
    return waitForProfileOperation(existing, params.signal);
  }

  const generation = actor.generation;
  const signal = actor.controller.signal;
  const promise = actor.tail.then(async () => {
    assertProfileCurrent({ ...params, generation });
    signal.throwIfAborted();
    await runWithLease(
      params.runtime,
      { generation, signal, drainTimeoutMs: PROFILE_START_DRAIN_TIMEOUT_MS },
      async (_lease, runInLease) => {
        await runInLease(async () => await params.run(signal, generation));
        assertProfileCurrent({ ...params, generation });
        signal.throwIfAborted();
      },
    );
  });
  actor.starts.set(params.key, promise);
  const settleStart = () => {
    if (actor.starts.get(params.key) === promise) {
      actor.starts.delete(params.key);
    }
  };
  actor.tail = promise.then(settleStart, settleStart);
  return waitForProfileOperation(promise, params.signal);
}

function capturePlaywrightRetirement(
  actor: ProfileLifecycleActor,
  cdpUrl: string,
): PlaywrightConnectionRetirement | null {
  const retained = actor.cleanupPlaywright.get(cdpUrl);
  if (retained) {
    retained.refresh?.();
    return retained;
  }
  const retirement =
    getLoadedPwAiModule()?.retirePlaywrightBrowserConnectionExact({ cdpUrl }) ?? null;
  if (retirement?.retired) {
    actor.cleanupPlaywright.set(cdpUrl, retirement);
  }
  return retirement;
}

async function cleanupProfileResources(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  eagerMcpClose: Promise<boolean> | null;
  hadPendingWork: boolean;
  managedChrome?: {
    mode: NonNullable<ProfileTransitionOptions["managedChrome"]>;
    profile: ResolvedBrowserProfile;
    resolved: ResolvedBrowserConfig;
  };
}): Promise<ProfileTransitionResult> {
  const { runtime } = params;
  let stopped = params.hadPendingWork;
  if (params.eagerMcpClose) {
    stopped = (await params.eagerMcpClose) || stopped;
  }
  let firstError: Error | undefined;
  const actor = getProfileLifecycle(runtime);
  // `running` remains part of the public runtime shape. Include handles
  // installed by older callers that predate lifecycle registration.
  const managedHandles = new Set(actor.handles);
  if (runtime.running) {
    managedHandles.add(runtime.running);
  }
  for (const running of managedHandles) {
    try {
      await stopOpenClawChrome(running);
      releaseProfileHandle(runtime, running);
      stopped = true;
    } catch (err) {
      firstError ??= toLifecycleError(err, "Managed browser cleanup failed.");
    }
  }

  if (actor.cleanupChromeMcp.size > 0) {
    try {
      const chromeMcp = await getChromeMcpModule.peek();
      for (const profileName of actor.cleanupChromeMcp) {
        stopped = (await chromeMcp?.closeChromeMcpSession(profileName)) || stopped;
        actor.cleanupChromeMcp.delete(profileName);
      }
    } catch (err) {
      firstError ??= toLifecycleError(err, "Chrome MCP cleanup failed.");
    }
  }

  stopped = actor.cleanupPlaywright.size > 0 || stopped;
  for (const [cdpUrl, retirement] of actor.cleanupPlaywright) {
    try {
      await retirement.close();
      actor.cleanupPlaywright.delete(cdpUrl);
    } catch (err) {
      firstError ??= toLifecycleError(err, "Playwright cleanup failed.");
    }
  }
  for (const relay of actor.cleanupRelays) {
    try {
      await relay.close();
      actor.cleanupRelays.delete(relay);
      if (params.state.extensionRelays?.get(runtime.profile.name) === relay) {
        params.state.extensionRelays.delete(runtime.profile.name);
        const tokens = { ...params.state.resolved.extensionRelayInternalTokens };
        delete tokens[runtime.profile.name];
        params.state.resolved = { ...params.state.resolved, extensionRelayInternalTokens: tokens };
      }
    } catch (err) {
      firstError ??= toLifecycleError(err, "Browser relay cleanup failed.");
    }
  }
  if (firstError) {
    throw firstError;
  }
  if (params.managedChrome) {
    const { mode, profile, resolved } = params.managedChrome;
    const result = await stopOwnedOpenClawChrome(resolved, profile);
    if (mode === "release-profile-data" && result.status === "unverified") {
      throw new BrowserProfileUnavailableError(
        `Cannot release browser profile "${profile.name}" data: ${result.reason}. Close that browser and retry.`,
      );
    }
    stopped = result.status === "stopped" || stopped;
  }
  return { stopped };
}

/**
 * Synchronously invalidate the current generation, eagerly begin owned adapter
 * teardown, then serialize exact-handle cleanup behind older starts and leases,
 * waiting only a bounded time for work that ignores its abort signal.
 */
export function beginProfileTransition(
  params: ProfileTransitionOptions,
): Promise<ProfileTransitionResult> {
  const actor = getProfileLifecycle(params.runtime);
  const ownerProfile = params.runtime.profile;
  const managedChrome =
    params.managedChrome &&
    ownerProfile.driver === "openclaw" &&
    ownerProfile.cdpIsLoopback &&
    !ownerProfile.attachOnly
      ? { mode: params.managedChrome, profile: ownerProfile, resolved: params.state.resolved }
      : undefined;
  const hadPendingWork = actor.starts.size > 0 || actor.leases.size > 0 || actor.handles.size > 0;
  const reason = lifecycleError(params.runtime.profile.name, params.reason);

  actor.generation += 1;
  params.runtime.externalBrowserMode = undefined;
  if (params.advanceConfigRevision) {
    actor.configRevision += 1;
  }
  actor.controller.abort(reason);
  actor.controller = new AbortController();
  actor.starts.clear();
  if (params.terminal) {
    actor.terminal = params.terminal;
  }
  // Every successor owns the visible transition slot, including clearing it.
  actor.transitionReason = params.exposeReason ? params.reason : null;
  const closeSharedAdapters = params.closeSharedAdapters !== false;
  const usesChromeMcp = getBrowserProfileCapabilities(ownerProfile).usesChromeMcp;
  if (closeSharedAdapters && usesChromeMcp) {
    actor.cleanupChromeMcp.add(ownerProfile.name);
  }
  const shouldClosePlaywright =
    closeSharedAdapters && params.captureProfileResources !== false && !usesChromeMcp;
  const eagerPlaywrightRetirement = shouldClosePlaywright
    ? capturePlaywrightRetirement(actor, ownerProfile.cdpUrl)
    : null;
  const captureRelay = () => {
    const relay =
      params.closeRelay && params.state.extensionRelays?.get(params.runtime.profile.name);
    if (relay) {
      actor.cleanupRelays.add(relay);
    }
  };
  captureRelay();

  // Start closing MCP before waiting for a start, lease, or older transition.
  const eagerMcpClose =
    closeSharedAdapters && usesChromeMcp
      ? (getChromeMcpModule
          .peek()
          ?.then(({ closeChromeMcpSession }) => closeChromeMcpSession(ownerProfile.name))
          .catch(() => false) ?? null)
      : null;
  const transitionGeneration = actor.generation;
  let cleanupCompleted = false;
  // Drain before joining the tail: a running start is on the tail itself, and
  // only its lease can end that wait when the start ignores its abort.
  const precedingWork = actor.tail;
  const transition = drainProfileLeases(params.runtime, reason, params.reason)
    .then(async () => {
      await precedingWork;
      if (shouldClosePlaywright && hadPendingWork) {
        capturePlaywrightRetirement(actor, ownerProfile.cdpUrl);
      }
      captureRelay();
      const result = await cleanupProfileResources({
        state: params.state,
        runtime: params.runtime,
        eagerMcpClose,
        hadPendingWork: hadPendingWork || Boolean(eagerPlaywrightRetirement?.retired),
        managedChrome,
      });
      cleanupCompleted = true;
      if (params.managedChrome === "release-profile-data") {
        await assertProfileDataReleasable(params.runtime);
      }
      await params.afterCleanup?.();
      if (actor.generation === transitionGeneration) {
        actor.blockedReason = null;
      }
      return result;
    })
    .catch((err: unknown) => {
      if (actor.generation === transitionGeneration) {
        if (cleanupCompleted) {
          if (params.rollbackTerminalOnFailure) {
            actor.terminal = null;
          }
          actor.blockedReason = null;
        } else {
          actor.blockedReason = `${params.reason} cleanup failed`;
        }
      }
      throw err;
    });
  const settleTransition = () => {
    if (actor.generation === transitionGeneration) {
      actor.transitionReason = null;
    }
  };
  actor.tail = transition.then(settleTransition, settleTransition);
  return transition;
}
