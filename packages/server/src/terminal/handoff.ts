import type { TerminalExitInfo, TerminalSession } from "./terminal.js";

type ControlOwner = "agent" | "user";

interface Handoff {
  agentId: string;
  owner: ControlOwner;
  promoted: boolean;
  job?: { start: () => void; finish: (exit: TerminalExitInfo) => void };
}

const handoffs = new WeakMap<TerminalSession, Handoff>();
const listeners = new Set<(terminal: TerminalSession) => void>();

function changed(terminal: TerminalSession): void {
  for (const listener of listeners) listener(terminal);
}

export function subscribeTerminalHandoff(
  listener: (terminal: TerminalSession) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function trackAgentTerminal(
  terminal: TerminalSession,
  agentId: string,
  job?: {
    start: () => void;
    finish: (exit: TerminalExitInfo) => void;
  },
): void {
  const handoff: Handoff = {
    agentId,
    owner: "agent",
    promoted: false,
    job,
  };
  handoffs.set(terminal, handoff);
  terminal.onExit((exit) => {
    handoffs.delete(terminal);
    if (handoff.promoted) handoff.job?.finish(exit);
  });
  // The manager can publish the new terminal before the creating tool returns.
  changed(terminal);
}

export function terminalHandoffInfo(terminal: TerminalSession) {
  const handoff = handoffs.get(terminal);
  return (
    handoff && {
      owner: handoff.owner,
      canPromote: !!handoff.job && !handoff.promoted,
      promoted: handoff.promoted,
    }
  );
}

export function allowsTerminalUserInput(terminal: TerminalSession): boolean {
  return handoffs.get(terminal)?.owner !== "agent";
}

export function allowsTerminalToolAccess(terminal: TerminalSession, agentId?: string): boolean {
  const handoff = handoffs.get(terminal);
  if (!handoff) return true;
  if (agentId === undefined) return handoff.owner === "user";
  return handoff.owner === "agent" && handoff.agentId === agentId;
}

export function applyTerminalHandoff(
  terminal: TerminalSession,
  action: ControlOwner | "promote",
): void {
  const handoff = handoffs.get(terminal);
  if (!handoff) throw new Error("Terminal handoff is unavailable");
  if (action === "promote") {
    if (handoff.promoted) return;
    if (!handoff.job) throw new Error("This terminal has no promotable command");
    handoff.job.start();
    handoff.promoted = true;
  } else {
    if (handoff.owner === action) return;
    handoff.owner = action;
  }
  changed(terminal);
}
