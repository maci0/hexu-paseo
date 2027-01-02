import { createSwitchDiagnostics } from "./workspace-switch";
import { pairClocks } from "./clock";
import type { DaemonClientTrace } from "@getpaseo/client/internal/daemon-client";

type Fields = Record<string, string>;
interface RenderSample {
  id: string;
  phase: string;
  actualDuration: number;
  startTime: number;
  commitTime: number;
}

export interface NativeRecorder {
  startRecorder(metadata: Record<string, string>): number;
  record(name: string, fields: Record<string, string>): void;
  heartbeat(): void;
  elapsedMs(): number;
}

export interface DiagnosticBuild {
  version: string;
  revision: string;
  builtAt: string;
  reactProfiling: boolean;
}

const RENDER_FLUSH_INTERVAL_MS = 1000;

/** Bounded render aggregation and scoped trace identity; no payloads enter this boundary. */
export function createRecorder(native: NativeRecorder, build: DiagnosticBuild, now: () => number) {
  let started = false;
  let nextClient = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let renderFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const renders = new Map<string, { count: number; totalMs: number; maxMs: number }>();
  const record = (name: string, fields: Fields = {}, at = now()) =>
    native.record(name, { ...fields, jsMonoMs: String(at) });
  const workspaceSwitch = createSwitchDiagnostics(record, {
    reactProfiling: build.reactProfiling,
    pressClocks: () => pairClocks(now, () => native.elapsedMs()),
  });
  function flushRenders() {
    for (const [region, summary] of renders) {
      record("react.render.summary", {
        region,
        count: String(summary.count),
        totalMs: String(summary.totalMs),
        maxMs: String(summary.maxMs),
      });
    }
    renders.clear();
  }
  function scheduleRenderFlush() {
    if (!started || renderFlushTimer !== null || renders.size === 0) return;
    renderFlushTimer = setTimeout(() => {
      renderFlushTimer = null;
      flushRenders();
    }, RENDER_FLUSH_INTERVAL_MS);
  }
  return {
    start() {
      if (started) return;
      started = true;
      const heartbeatMs = native.startRecorder({
        version: build.version,
        build: build.revision,
        builtAt: build.builtAt,
        reactProfiling: String(build.reactProfiling),
      });
      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => native.heartbeat(), heartbeatMs);
      }
      scheduleRenderFlush();
    },
    stop() {
      if (!started) return;
      started = false;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (renderFlushTimer !== null) {
        clearTimeout(renderFlushTimer);
        renderFlushTimer = null;
      }
    },
    record,
    now,
    workspaceSwitch: workspaceSwitch.diagnostics,
    trace(context: Fields): DaemonClientTrace {
      const client = String(++nextClient);
      let sequence = 0;
      const sections: { id: string; name: string; start: number }[] = [];
      return {
        isEnabled: () => true,
        beginSection(name, fields) {
          const id = `${client}:${++sequence}`;
          record(`${name}.begin`, {
            ...context,
            ...fields,
            client,
            span: id,
            parent: sections.at(-1)?.id ?? "",
          });
          sections.push({ id, name, start: now() });
        },
        endSection() {
          const section = sections.pop();
          if (section)
            record(`${section.name}.end`, {
              ...context,
              client,
              span: section.id,
              durationMs: String(now() - section.start),
            });
        },
      };
    },
    render(sample: RenderSample) {
      const slow = sample.actualDuration >= 16;
      // The root includes every nested region in the commit.
      if (sample.id === "App") workspaceSwitch.appCommit(sample.actualDuration, slow);
      if (slow) {
        record("react.render.slow", {
          region: sample.id,
          phase: sample.phase,
          renderMs: String(sample.actualDuration),
          startMs: String(sample.startTime),
          commitMs: String(sample.commitTime),
        });
      }
      // Dynamic agent/tab IDs cannot grow this map without bound.
      const key = renders.has(sample.id) || renders.size < 128 ? sample.id : "other";
      const summary = renders.get(key) ?? { count: 0, totalMs: 0, maxMs: 0 };
      summary.count++;
      summary.totalMs += sample.actualDuration;
      summary.maxMs = Math.max(summary.maxMs, sample.actualDuration);
      renders.set(key, summary);
      scheduleRenderFlush();
    },
  };
}
