import type { Command } from "commander";
import {
  AGENT_PROGRESS_METADATA_KEY,
  normalizeAgentProgressPercent,
  normalizeAgentProgressStatus,
  parseAgentProgress,
  toAgentProgressMetadataValue,
  type AgentProgress,
} from "@getpaseo/protocol/agent-progress";
import { connectToDaemon, getDaemonHost } from "../../utils/client.js";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";

export interface AgentProgressCommandResult {
  agentId: string;
  percent: number | null;
  status: string | null;
  updatedAt: string | null;
}

export const agentProgressSchema: OutputSchema<AgentProgressCommandResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId", width: 12 },
    { header: "PROGRESS", field: "percent", width: 10 },
    { header: "STATUS", field: "status", width: 40 },
  ],
};

export interface AgentProgressOptions extends CommandOptions {
  agent?: string;
  clear?: boolean;
}

function invalidUsage(message: string): CommandError {
  return {
    code: "INVALID_ARGUMENT",
    message,
    details:
      "Usage: paseo agent progress <0-100> [status] [--agent <id>] | paseo agent progress --clear [--agent <id>]",
  };
}

/** Returns null when `--clear` removes the progress. */
function parsePercent(
  percentArg: string | undefined,
  statusArg: string | undefined,
  options: AgentProgressOptions,
): number | null {
  if (options.clear) {
    if (percentArg !== undefined || statusArg !== undefined) {
      throw invalidUsage("--clear cannot be combined with a percent or status argument");
    }
    return null;
  }
  if (percentArg === undefined) {
    throw invalidUsage("Specify a percentage (0-100) or --clear");
  }
  const parsed = Number(percentArg.trim().replace(/%$/, ""));
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    throw invalidUsage(`Invalid percentage "${percentArg}": expected a number from 0 to 100`);
  }
  return normalizeAgentProgressPercent(parsed);
}

export async function runProgressCommand(
  percentArg: string | undefined,
  statusArg: string | undefined,
  options: AgentProgressOptions,
  _command: Command,
): Promise<SingleResult<AgentProgressCommandResult>> {
  const host = getDaemonHost({ target: options.daemonTarget });
  const targetAgent = options.agent?.trim() || process.env.PASEO_AGENT_ID?.trim();
  if (!targetAgent) {
    throw invalidUsage("Agent ID is required (pass --agent <id> or run with PASEO_AGENT_ID set)");
  }

  const percent = parsePercent(percentArg, statusArg, options);

  let client: Awaited<ReturnType<typeof connectToDaemon>> | undefined;
  try {
    client = await connectToDaemon({ target: options.daemonTarget });
    const fetchResult = await client.fetchAgent({ agentId: targetAgent });
    if (!fetchResult) {
      const error: CommandError = {
        code: "AGENT_NOT_FOUND",
        message: `No agent found matching: ${targetAgent}`,
        details: "Use `paseo ls` to list available agents",
      };
      throw error;
    }

    const resolvedId = fetchResult.agent.id;
    if (percent === null) {
      await client.setAgentMetadata(resolvedId, { [AGENT_PROGRESS_METADATA_KEY]: null });
      return {
        type: "single",
        data: {
          agentId: resolvedId.slice(0, 7),
          percent: null,
          status: null,
          updatedAt: null,
        },
        schema: agentProgressSchema,
      };
    }

    const resolvedStatus =
      statusArg !== undefined
        ? normalizeAgentProgressStatus(statusArg)
        : parseAgentProgress(fetchResult.agent.metadata)?.status;

    const nextProgress: AgentProgress = {
      percent,
      ...(resolvedStatus ? { status: resolvedStatus } : {}),
      updatedAt: new Date().toISOString(),
    };
    await client.setAgentMetadata(resolvedId, {
      [AGENT_PROGRESS_METADATA_KEY]: toAgentProgressMetadataValue(nextProgress),
    });

    return {
      type: "single",
      data: {
        agentId: resolvedId.slice(0, 7),
        percent: nextProgress.percent,
        status: nextProgress.status ?? null,
        updatedAt: nextProgress.updatedAt,
      },
      schema: agentProgressSchema,
    };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }
    if (!client) {
      const message = err instanceof Error ? err.message : String(err);
      const error: CommandError = {
        code: "DAEMON_NOT_RUNNING",
        message: `Cannot connect to daemon at ${host}: ${message}`,
        details: "Start the daemon with: paseo daemon start",
      };
      throw error;
    }
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "PROGRESS_UPDATE_FAILED",
      message: `Failed to update agent progress: ${message}`,
    };
    throw error;
  } finally {
    await client?.close();
  }
}
