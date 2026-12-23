import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withBrowserFetchPreconnect } from "../../test-fetch.js";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";
import "./server-context.chrome-test-harness.js";
import { fetchOk } from "./cdp.helpers.js";
import * as chrome from "./chrome.js";
import { createBrowserRouteContext, runProfileContextOperation } from "./server-context.js";
import { makeBrowserServerState } from "./server-context.test-harness.js";
import { stopKnownBrowserProfiles } from "./server-lifecycle.js";
import { movePathToTrash } from "./trash.js";

vi.mock("./trash.js", () => ({
  movePathToTrash: vi.fn(async (targetPath: string) => targetPath),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

function createHarness() {
  const state = makeBrowserServerState();
  const profile = createBrowserRouteContext({ getState: () => state }).forProfile();
  return { state, profile };
}

type Profile = ReturnType<typeof createHarness>["profile"];

function track(promise: Promise<unknown>) {
  const tracked = { state: "pending", promise };
  void promise.then(
    () => (tracked.state = "resolved"),
    () => (tracked.state = "rejected"),
  );
  return tracked;
}

/** Admit work that ignores its abort signal until the returned gate opens. */
async function admitStuckOperation(
  profile: Profile,
  options: {
    afterGate?: () => Promise<void>;
    commit?: (result: string) => Promise<void>;
  } = {},
) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const operation = track(
    runProfileContextOperation(
      profile,
      undefined,
      async () => {
        entered.resolve();
        try {
          await gate.promise;
          await options.afterGate?.();
          return "late result";
        } finally {
          finished.resolve();
        }
      },
      options.commit ? { commit: options.commit } : undefined,
    ),
  );
  await entered.promise;
  return { operation, gate, finished: finished.promise };
}

describe("browser work that ignores its abort signal", () => {
  it("cannot keep a profile from stopping and starting again", async () => {
    const { profile } = createHarness();
    const { operation } = await admitStuckOperation(profile);

    const stopping = track(profile.stopRunningBrowser());
    await vi.advanceTimersByTimeAsync(5_000);

    expect(stopping.state).toBe("resolved");
    // The original caller learns that its work was cut off instead of hanging too.
    await expect(operation.promise).rejects.toThrow(/lifecycle changed.*stop requested/);
    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();
    await expect(
      runProfileContextOperation(profile, undefined, async () => "next result"),
    ).resolves.toBe("next result");
  });

  it("cannot keep a hung start from being stopped and retried", async () => {
    const { profile } = createHarness();
    vi.mocked(chrome.isChromeReachable).mockImplementationOnce(
      async () => await new Promise<boolean>(() => {}),
    );
    const starting = track(profile.ensureBrowserAvailable());
    await vi.advanceTimersByTimeAsync(0);
    expect(chrome.isChromeReachable).toHaveBeenCalledOnce();

    const stopping = track(profile.stopRunningBrowser());
    await vi.advanceTimersByTimeAsync(15_000);

    expect(starting.state).toBe("rejected");
    expect(stopping.state).toBe("resolved");
    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();
  });

  it("cannot keep the runtime from shutting down for a plugin reload", async () => {
    const { profile, state } = createHarness();
    const { operation } = await admitStuckOperation(profile);

    const shutdown = track(
      stopKnownBrowserProfiles({ current: state, closeSharedAdapters: true, onWarn: vi.fn() }),
    );
    await vi.advanceTimersByTimeAsync(5_000);

    expect(shutdown.state).toBe("resolved");
    expect(operation.state).toBe("rejected");
  });

  it("is still awaited when it settles shortly after the abort", async () => {
    const { profile } = createHarness();
    const { operation, gate } = await admitStuckOperation(profile);

    const stopping = track(profile.stopRunningBrowser());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(operation.state).toBe("pending");
    expect(stopping.state).toBe("pending");
    expect(chrome.stopOwnedOpenClawChrome).not.toHaveBeenCalled();

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(operation.state).toBe("rejected");
    expect(stopping.state).toBe("resolved");
    expect(chrome.stopOwnedOpenClawChrome).toHaveBeenCalledOnce();
  });

  it("neither commits nor reaches the successor browser when it finishes late", async () => {
    const { profile } = createHarness();
    const fetch = vi.fn(async () => new Response());
    globalThis.fetch = withBrowserFetchPreconnect(fetch);
    const commit = vi.fn(async () => {});
    let browserAccess: Promise<void> | undefined;
    const { gate, finished } = await admitStuckOperation(profile, {
      commit,
      // The successor listens on the same CDP endpoint.
      afterGate: async () => {
        browserAccess = fetchOk("http://127.0.0.1:18800/json/new", undefined, { method: "PUT" });
        await browserAccess.catch(() => {});
      },
    });
    const stopping = track(profile.stopRunningBrowser());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stopping.state).toBe("resolved");
    await profile.ensureBrowserAvailable();
    const successor = await admitStuckOperation(profile);

    gate.resolve();
    await finished;
    await vi.advanceTimersByTimeAsync(0);

    await expect(browserAccess).rejects.toThrow("stop requested");
    expect(fetch).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    // Finishing the old work releases only its own lease: the next stop still
    // waits for the successor's work.
    const stoppingAgain = track(profile.stopRunningBrowser());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stoppingAgain.state).toBe("pending");
    successor.gate.resolve();
    await stoppingAgain.promise;
  });

  it("completes and reports a commit that was admitted before the stop", async () => {
    const { profile } = createHarness();
    const committing = Promise.withResolvers<void>();
    const persisted = Promise.withResolvers<void>();
    const { operation, gate } = await admitStuckOperation(profile, {
      commit: async () => {
        committing.resolve();
        await persisted.promise;
      },
    });
    gate.resolve();
    await committing.promise;

    const stopping = track(profile.stopRunningBrowser());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stopping.state).toBe("resolved");
    expect(operation.state).toBe("pending");

    persisted.resolve();
    await expect(operation.promise).resolves.toBe("late result");
  });
});

describe("profile reset with unfinished browser work", () => {
  function createResetHarness() {
    const userDataDir = path.join(tempDirs.make("browser-abandoned-reset-"), "user-data");
    fs.mkdirSync(userDataDir);
    vi.mocked(chrome.resolveOpenClawUserDataDir).mockReturnValue(userDataDir);
    return { ...createHarness(), userDataDir };
  }

  it("keeps the profile data until the abandoned work has finished", async () => {
    const { profile, userDataDir } = createResetHarness();
    const { gate, finished } = await admitStuckOperation(profile);

    const resetting = track(profile.resetProfile());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(resetting.state).toBe("rejected");
    await expect(resetting.promise).rejects.toThrow(/data was kept.*restart the Gateway/);
    expect(movePathToTrash).not.toHaveBeenCalled();

    // Refusing the reset must not cost the user their browser.
    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    gate.resolve();
    await finished;
    await expect(profile.resetProfile()).resolves.toMatchObject({ moved: true });
    expect(movePathToTrash).toHaveBeenCalledExactlyOnceWith(userDataDir);
  });

  it("goes ahead when closing the browser unblocks the work", async () => {
    const { profile, userDataDir } = createResetHarness();
    const { gate } = await admitStuckOperation(profile);
    vi.mocked(chrome.stopOwnedOpenClawChrome).mockImplementationOnce(async () => {
      gate.resolve();
      return { status: "stopped" };
    });

    const resetting = track(profile.resetProfile());
    await vi.advanceTimersByTimeAsync(3_000);

    expect(resetting.state).toBe("resolved");
    await expect(resetting.promise).resolves.toMatchObject({ moved: true, from: userDataDir });
  });
});
