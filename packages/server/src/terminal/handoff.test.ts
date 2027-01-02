import { describe, expect, it, vi } from "vitest";
import {
  allowsTerminalToolAccess,
  allowsTerminalUserInput,
  applyTerminalHandoff,
  terminalHandoffInfo,
  trackAgentTerminal,
} from "./handoff.js";
import type { TerminalExitInfo, TerminalSession } from "./terminal.js";

function terminalFixture() {
  let listener: ((exit: TerminalExitInfo) => void) | undefined;
  const terminal = {
    onExit(next: (exit: TerminalExitInfo) => void) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  } as TerminalSession;
  return {
    terminal,
    exit(exit: TerminalExitInfo) {
      listener?.(exit);
    },
  };
}

describe("terminal handoff", () => {
  it("gates live client input and agent access by owner", () => {
    const { terminal } = terminalFixture();
    expect(allowsTerminalUserInput(terminal)).toBe(true);
    expect(allowsTerminalToolAccess(terminal, "other")).toBe(true);

    trackAgentTerminal(terminal, "owner");
    expect(allowsTerminalUserInput(terminal)).toBe(false);
    expect(allowsTerminalToolAccess(terminal, "owner")).toBe(true);
    expect(allowsTerminalToolAccess(terminal, "other")).toBe(false);
    expect(() => applyTerminalHandoff(terminal, "promote")).toThrow("no promotable command");

    applyTerminalHandoff(terminal, "user");
    expect(allowsTerminalUserInput(terminal)).toBe(true);
    expect(allowsTerminalToolAccess(terminal, "owner")).toBe(false);

    applyTerminalHandoff(terminal, "agent");
    expect(allowsTerminalUserInput(terminal)).toBe(false);
    expect(allowsTerminalToolAccess(terminal, "owner")).toBe(true);
  });

  it("registers a running job once and reports its process exit", () => {
    const { terminal, exit } = terminalFixture();
    const job = { start: vi.fn(), finish: vi.fn() };
    trackAgentTerminal(terminal, "owner", job);
    expect(terminalHandoffInfo(terminal)?.canPromote).toBe(true);
    applyTerminalHandoff(terminal, "promote");
    applyTerminalHandoff(terminal, "promote");
    expect(job.start).toHaveBeenCalledTimes(1);
    expect(terminalHandoffInfo(terminal)).toEqual({
      owner: "agent",
      canPromote: false,
      promoted: true,
    });

    const status = { exitCode: 7, signal: null, lastOutputLines: [] };
    exit(status);
    expect(job.finish).toHaveBeenCalledExactlyOnceWith(status);
    expect(terminalHandoffInfo(terminal)).toBeUndefined();
    expect(() => applyTerminalHandoff(terminal, "promote")).toThrow("unavailable");
  });

  it("does not deliver a wake for an unpromoted command", () => {
    const { terminal, exit } = terminalFixture();
    const job = { start: vi.fn(), finish: vi.fn() };
    trackAgentTerminal(terminal, "owner", job);
    exit({ exitCode: 0, signal: null, lastOutputLines: [] });
    expect(job.start).not.toHaveBeenCalled();
    expect(job.finish).not.toHaveBeenCalled();
  });
});
