import { app, type BrowserWindow, powerMonitor } from "electron";

// COMPAT(darwinCompositorWatchdog): added in v0.1.78, target removal after
// 2026-11-19. Workaround for Electron/Chromium macOS display-sleep compositor
// stalls; re-test when Electron/Chromium is upgraded.

// Delay after display wake / unlock before running the one-shot frame probe.
const FRAME_PROBE_POST_WAKE_DELAY_MS = 250;
// Delay between consecutive stalled probes while confirming a sustained stall.
const FRAME_PROBE_INTERVAL_MS = 2000;
// A probed frame must arrive within this window or the probe counts as stalled.
const FRAME_PROBE_DEADLINE_MS = 300;
// Consecutive stalled probes before the watchdog restarts the GPU process (~6 s).
const FRAME_STALL_CHECKS_TO_RECOVER = 3;
// Minimum gap between GPU-process restarts.
const COMPOSITOR_RECOVERY_COOLDOWN_MS = 60_000;
// Grace period for Chromium to relaunch the GPU process before probing resumes.
const GPU_RELAUNCH_GRACE_MS = 5_000;
// Stop restarting the GPU process after this many tries without frames returning.
const MAX_CONSECUTIVE_RECOVERIES = 3;

// Resolves { producedFrame, visibilityState } for the renderer. The frame is
// requested with requestAnimationFrame; setTimeout (not vsync-driven) bounds the
// wait so the probe always resolves even when frame production has stopped.
const FRAME_PROBE_SOURCE = `new Promise((resolve) => {
  let settled = false;
  const finish = (producedFrame) => {
    if (settled) return;
    settled = true;
    resolve({ producedFrame, visibilityState: document.visibilityState });
  };
  requestAnimationFrame(() => finish(true));
  setTimeout(() => finish(false), ${FRAME_PROBE_DEADLINE_MS});
})`;

interface FrameStallState {
  stalledChecks: number;
  recovering: boolean;
  msSinceLastRecovery: number;
  consecutiveRecoveries: number;
}

export function shouldRecoverFromFrameStall(state: FrameStallState): boolean {
  return (
    state.stalledChecks >= FRAME_STALL_CHECKS_TO_RECOVER &&
    !state.recovering &&
    state.msSinceLastRecovery >= COMPOSITOR_RECOVERY_COOLDOWN_MS &&
    state.consecutiveRecoveries < MAX_CONSECUTIVE_RECOVERIES
  );
}

function findGpuProcessPid(): number | null {
  for (const metric of app.getAppMetrics()) {
    if (metric.type === "GPU") {
      return metric.pid;
    }
  }
  return null;
}

// macOS display sleep can leave Chromium's GPU-process display link (the vsync
// source that drives frame production) stuck on a stale display. The compositor
// then stops producing frames and the window looks frozen: unresponsive to
// clicks and keys even though the renderer and every process stay alive. This
// watchdog polls the renderer for frame production and, on a sustained stall,
// restarts the GPU process so Chromium rebuilds the display link.
export function setupDarwinCompositorWatchdog(win: BrowserWindow): void {
  if (process.platform !== "darwin") {
    return;
  }

  // Deliberately do NOT call win.webContents.setBackgroundThrottling(false) here.
  // Disabling background throttling keeps Chromium's compositor producing frames
  // continuously, which pins ProMotion displays at their max refresh rate (120Hz)
  // forever and drains the battery even while the app sits idle. The probe does
  // not need it: the visibility guards below (screen lock / isVisible /
  // isMinimized / document.visibilityState) already skip windows that legitimately
  // stop producing frames, so throttling cannot fool the probe into a false stall.
  // The freeze this watchdog targets happens while the window is visible and
  // focused (just after display wake), where background throttling never applies.

  let stalledChecks = 0;
  let recovering = false;
  let lastRecoveryAt = 0;
  let consecutiveRecoveries = 0;
  let screenLocked = false;
  let pendingPostWakeCheck = false;
  let closed = false;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearProbeTimer = () => {
    if (probeTimer !== null) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
  };

  const clearGraceTimer = () => {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const scheduleProbe = (delayMs: number) => {
    clearProbeTimer();
    if (closed || win.isDestroyed() || recovering || screenLocked) {
      return;
    }
    probeTimer = setTimeout(() => {
      probeTimer = null;
      void probeFrameProduction();
    }, delayMs);
    probeTimer.unref?.();
  };

  const triggerPostWakeProbe = () => {
    if (closed || win.isDestroyed() || screenLocked) {
      return;
    }
    if (!win.isVisible() || win.isMinimized()) {
      pendingPostWakeCheck = true;
      return;
    }
    pendingPostWakeCheck = false;
    stalledChecks = 0;
    scheduleProbe(FRAME_PROBE_POST_WAKE_DELAY_MS);
  };

  const recoverCompositor = async () => {
    clearProbeTimer();
    recovering = true;
    lastRecoveryAt = Date.now();
    consecutiveRecoveries += 1;
    stalledChecks = 0;
    const gpuPid = findGpuProcessPid();
    console.warn(
      `[compositor-watchdog] Desktop window stopped producing frames; restarting GPU process ` +
        `(pid=${gpuPid ?? "unknown"}, attempt ${consecutiveRecoveries}) to recover`,
    );
    if (gpuPid !== null) {
      try {
        process.kill(gpuPid, "SIGKILL");
      } catch (error) {
        console.warn("[compositor-watchdog] Could not restart GPU process", error);
      }
    }
    await new Promise<void>((resolve) => {
      graceTimer = setTimeout(() => {
        graceTimer = null;
        resolve();
      }, GPU_RELAUNCH_GRACE_MS);
      graceTimer.unref?.();
    });
    recovering = false;
    if (!closed && !win.isDestroyed() && consecutiveRecoveries < MAX_CONSECUTIVE_RECOVERIES) {
      scheduleProbe(FRAME_PROBE_INTERVAL_MS);
    }
  };

  const probeFrameProduction = async () => {
    if (closed || win.isDestroyed() || recovering) {
      return;
    }
    // A freeze is only meaningful, and only distinguishable from a normal idle
    // window, while the window is actually on screen. A locked screen, a
    // minimized window, or a hidden one legitimately stops producing frames.
    if (screenLocked || !win.isVisible() || win.isMinimized()) {
      stalledChecks = 0;
      return;
    }

    let result: { producedFrame?: unknown; visibilityState?: unknown } | null;
    try {
      result = await win.webContents.executeJavaScript(FRAME_PROBE_SOURCE);
    } catch {
      return;
    }
    if (closed || win.isDestroyed() || recovering) {
      return;
    }
    if (!result || result.visibilityState !== "visible") {
      stalledChecks = 0;
      return;
    }
    if (result.producedFrame === true) {
      stalledChecks = 0;
      consecutiveRecoveries = 0;
      return;
    }

    stalledChecks += 1;
    if (
      shouldRecoverFromFrameStall({
        stalledChecks,
        recovering,
        msSinceLastRecovery: Date.now() - lastRecoveryAt,
        consecutiveRecoveries,
      })
    ) {
      void recoverCompositor();
      return;
    }
    if (
      stalledChecks < FRAME_STALL_CHECKS_TO_RECOVER &&
      consecutiveRecoveries < MAX_CONSECUTIVE_RECOVERIES
    ) {
      scheduleProbe(FRAME_PROBE_INTERVAL_MS);
    }
  };

  const handleSuspend = () => {
    clearProbeTimer();
    stalledChecks = 0;
  };
  const handleScreenLocked = () => {
    screenLocked = true;
    clearProbeTimer();
    stalledChecks = 0;
  };
  const handleScreenUnlocked = () => {
    screenLocked = false;
    pendingPostWakeCheck = true;
    triggerPostWakeProbe();
  };
  const handleResume = () => {
    pendingPostWakeCheck = true;
    triggerPostWakeProbe();
  };
  const handleWindowVisible = () => {
    if (pendingPostWakeCheck) {
      triggerPostWakeProbe();
    }
  };
  const handleWindowHidden = () => {
    clearProbeTimer();
    stalledChecks = 0;
  };

  powerMonitor.on("suspend", handleSuspend);
  powerMonitor.on("resume", handleResume);
  powerMonitor.on("lock-screen", handleScreenLocked);
  powerMonitor.on("unlock-screen", handleScreenUnlocked);
  win.on("show", handleWindowVisible);
  win.on("restore", handleWindowVisible);
  win.on("focus", handleWindowVisible);
  win.on("hide", handleWindowHidden);
  win.on("minimize", handleWindowHidden);

  win.once("closed", () => {
    closed = true;
    clearProbeTimer();
    clearGraceTimer();
    powerMonitor.off("suspend", handleSuspend);
    powerMonitor.off("resume", handleResume);
    powerMonitor.off("lock-screen", handleScreenLocked);
    powerMonitor.off("unlock-screen", handleScreenUnlocked);
    win.off("show", handleWindowVisible);
    win.off("restore", handleWindowVisible);
    win.off("focus", handleWindowVisible);
    win.off("hide", handleWindowHidden);
    win.off("minimize", handleWindowHidden);
  });
}
