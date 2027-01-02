import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

const electronMocks = await vi.hoisted(async () => {
  const { EventEmitter: HoistedEventEmitter } = await import("node:events");
  const powerMonitor = new HoistedEventEmitter();
  const getAppMetrics = vi.fn(() => [{ type: "GPU", pid: 4242 }]);
  return { powerMonitor, getAppMetrics };
});

vi.mock("electron", () => ({
  app: { getAppMetrics: electronMocks.getAppMetrics },
  powerMonitor: electronMocks.powerMonitor,
}));

import { setupDarwinCompositorWatchdog, shouldRecoverFromFrameStall } from ".";

function createFakeWindow({ visible = true, minimized = false } = {}) {
  const emitter = new EventEmitter();
  let isVisibleState = visible;
  let isMinimizedState = minimized;
  let destroyed = false;
  const executeJavaScript = vi.fn(async () => ({
    producedFrame: true,
    visibilityState: "visible",
  }));

  const win = Object.assign(emitter, {
    isDestroyed: () => destroyed,
    isVisible: () => isVisibleState,
    isMinimized: () => isMinimizedState,
    webContents: { executeJavaScript },
  });

  return {
    win: win as unknown as BrowserWindow,
    emitter,
    executeJavaScript,
    setVisible: (next: boolean) => {
      isVisibleState = next;
    },
    setMinimized: (next: boolean) => {
      isMinimizedState = next;
    },
    close: () => {
      destroyed = true;
      emitter.emit("closed");
    },
  };
}

function mockPlatform(platform: NodeJS.Platform): () => void {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  return () => {
    if (original) {
      Object.defineProperty(process, "platform", original);
    }
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  electronMocks.powerMonitor.removeAllListeners();
  electronMocks.getAppMetrics.mockClear();
});

describe("compositor-watchdog", () => {
  describe("shouldRecoverFromFrameStall", () => {
    const recoverable = {
      stalledChecks: 3,
      recovering: false,
      msSinceLastRecovery: 120_000,
      consecutiveRecoveries: 0,
    };

    it("recovers once the stall threshold is reached", () => {
      expect(shouldRecoverFromFrameStall(recoverable)).toBe(true);
    });

    it("waits until the stall threshold is reached", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, stalledChecks: 2 })).toBe(false);
    });

    it("does not recover while a recovery is already in progress", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, recovering: true })).toBe(false);
    });

    it("respects the cooldown between recoveries", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, msSinceLastRecovery: 30_000 })).toBe(
        false,
      );
    });

    it("stops recovering after the consecutive-recovery cap", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, consecutiveRecoveries: 3 })).toBe(false);
    });
  });

  describe("setupDarwinCompositorWatchdog", () => {
    it("stays at 0 Hz with zero timers and zero frame probes while idle", async () => {
      vi.useFakeTimers();
      const restorePlatform = mockPlatform("darwin");
      const fake = createFakeWindow();

      try {
        setupDarwinCompositorWatchdog(fake.win);

        // Idle visible window must not run any periodic 2s probes (0 Hz vs 0.5 Hz before).
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fake.executeJavaScript).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        fake.close();
        restorePlatform();
      }
    });

    it("runs a single one-shot probe after resume and returns to 0 Hz when healthy", async () => {
      vi.useFakeTimers();
      const restorePlatform = mockPlatform("darwin");
      const fake = createFakeWindow();

      try {
        setupDarwinCompositorWatchdog(fake.win);
        electronMocks.powerMonitor.emit("resume");

        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(250);
        expect(fake.executeJavaScript).toHaveBeenCalledTimes(1);

        // Healthy frame production must disarm completely back to 0 Hz.
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fake.executeJavaScript).toHaveBeenCalledTimes(1);
      } finally {
        fake.close();
        restorePlatform();
      }
    });

    it("defers the post-wake probe until a minimized window is restored", async () => {
      vi.useFakeTimers();
      const restorePlatform = mockPlatform("darwin");
      const fake = createFakeWindow({ minimized: true });

      try {
        setupDarwinCompositorWatchdog(fake.win);
        electronMocks.powerMonitor.emit("resume");

        await vi.advanceTimersByTimeAsync(10_000);
        expect(fake.executeJavaScript).not.toHaveBeenCalled();

        fake.setMinimized(false);
        fake.emitter.emit("restore");
        await vi.advanceTimersByTimeAsync(250);
        expect(fake.executeJavaScript).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        fake.close();
        restorePlatform();
      }
    });

    it("confirms a sustained post-wake stall and restarts the GPU process", async () => {
      vi.useFakeTimers();
      const restorePlatform = mockPlatform("darwin");
      const fake = createFakeWindow();
      const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
      const warnSpy = vi.spyOn(console, "warn").mockReturnValue(undefined);

      try {
        fake.executeJavaScript
          .mockResolvedValueOnce({ producedFrame: false, visibilityState: "visible" })
          .mockResolvedValueOnce({ producedFrame: false, visibilityState: "visible" })
          .mockResolvedValueOnce({ producedFrame: false, visibilityState: "visible" })
          .mockResolvedValueOnce({ producedFrame: true, visibilityState: "visible" });

        setupDarwinCompositorWatchdog(fake.win);
        electronMocks.powerMonitor.emit("unlock-screen");

        await vi.advanceTimersByTimeAsync(250);
        await vi.advanceTimersByTimeAsync(2_000);
        await vi.advanceTimersByTimeAsync(2_000);

        expect(fake.executeJavaScript).toHaveBeenCalledTimes(3);
        expect(killSpy).toHaveBeenCalledWith(4242, "SIGKILL");

        // After relaunch grace + one verification probe confirming recovery, returns to 0 Hz.
        await vi.advanceTimersByTimeAsync(5_000 + 2_000);
        expect(fake.executeJavaScript).toHaveBeenCalledTimes(4);
        expect(vi.getTimerCount()).toBe(0);
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        fake.close();
        restorePlatform();
      }
    });

    it("cleans up pending timers and listeners when the window closes", () => {
      vi.useFakeTimers();
      const restorePlatform = mockPlatform("darwin");
      const fake = createFakeWindow();

      try {
        setupDarwinCompositorWatchdog(fake.win);
        electronMocks.powerMonitor.emit("resume");
        expect(vi.getTimerCount()).toBe(1);

        fake.close();
        expect(vi.getTimerCount()).toBe(0);
        expect(electronMocks.powerMonitor.listenerCount("resume")).toBe(0);
        expect(electronMocks.powerMonitor.listenerCount("unlock-screen")).toBe(0);
      } finally {
        restorePlatform();
      }
    });
  });
});
