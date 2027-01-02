import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";

export interface PiLikeLaunchBase {
  cwd: string;
  env?: Record<string, string>;
  wrap?: readonly [string, ...string[]];
  protocolMode?: "rpc" | "rpc-ui";
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  session?: string;
  noSession?: boolean;
  extraArgs?: string[];
}

export interface PiLikeRuntimeLaunch extends PiLikeLaunchBase {
  argv: string[];
}

export interface PiLikeStartSessionInput extends PiLikeLaunchBase {
  signal?: AbortSignal;
}

export interface PiLikeImageInput {
  type: "image";
  data: string;
  mimeType: string;
}

export function buildPiLikeLaunch<TSession extends PiLikeStartSessionInput>(input: {
  command: [string, ...string[]];
  runtimeSettings?: ProviderRuntimeSettings;
  session: TSession;
}): PiLikeRuntimeLaunch {
  const command =
    input.runtimeSettings?.command?.mode === "replace" && input.runtimeSettings.command.argv[0]
      ? input.runtimeSettings.command.argv
      : input.command;
  const argv = [...command];

  const protocolMode = input.session.protocolMode ?? "rpc";
  appendCommonLaunchArgs(argv, input.session, protocolMode);

  return {
    cwd: input.session.cwd,
    argv,
    env:
      input.runtimeSettings?.env || input.session.env
        ? {
            ...input.runtimeSettings?.env,
            ...input.session.env,
          }
        : undefined,
    wrap: input.session.wrap,
    model: input.session.model,
    thinkingOptionId: input.session.thinkingOptionId,
    protocolMode,
    modeId: input.session.modeId,
    session: input.session.session,
    noSession: input.session.noSession,
    extraArgs: input.session.extraArgs,
  };
}

function appendCommonLaunchArgs(
  argv: string[],
  session: PiLikeStartSessionInput,
  protocolMode: "rpc" | "rpc-ui",
): void {
  if (!hasModeFlag(argv)) {
    argv.push("--mode", protocolMode);
  }
  if (session.extraArgs?.length) {
    argv.push(...session.extraArgs);
  }
  if (session.model) {
    argv.push("--model", session.model);
  }
  if (session.thinkingOptionId) {
    argv.push("--thinking", session.thinkingOptionId);
  }
  if (session.noSession) {
    argv.push("--no-session");
  } else if (session.session) {
    argv.push("--session", session.session);
  }
}

function hasModeFlag(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode") {
      return true;
    }
    if (argv[i]?.startsWith("--mode=")) {
      return true;
    }
  }
  return false;
}
