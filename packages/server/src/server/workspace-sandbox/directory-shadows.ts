import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { LaunchWrap } from "../../utils/launch-wrap.js";
import { findExecutableOnPath } from "./linux-systemd.js";

// The launcher has expanded ~/ and mounted global rules in the parent namespace.
// A matching workspace can overmount that target without exposing the original.
const directory = z
  .string()
  .refine(
    (value) =>
      value.startsWith("/") &&
      path.posix.normalize(value) === value &&
      !value.endsWith("/") &&
      !/^\/(proc|sys|dev|etc|usr|bin|sbin|lib|lib64|boot)(\/|$)/.test(value) &&
      !/^\/(home|var|run|tmp|opt|root)$/.test(value) &&
      !value.includes("\0"),
  );
const shadow = z
  .object({
    workspaceId: z.string().regex(/^[\w-]+$/),
    target: directory,
    source: directory.optional(),
    readOnly: z.boolean(),
    enabled: z.literal(true),
  })
  .strict();
type Rule = z.infer<typeof shadow>;

export function workspaceShadows(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const grouped = new Map<string, Rule[]>();
  const raw = env.PASEO_WORKSPACE_SHADOWS;
  if (!raw) return grouped;
  if (platform !== "linux") throw new Error("Workspace directory shadows require Linux");
  for (const rule of z.array(shadow).max(64).parse(JSON.parse(raw))) {
    const rules = grouped.get(rule.workspaceId) ?? [];
    rules.push(rule);
    grouped.set(rule.workspaceId, rules);
  }
  return grouped;
}

async function checkDirectory(dir: string) {
  // Paths can change between daemon startup and a later agent launch.
  if ((await realpath(dir)) !== dir || !(await stat(dir)).isDirectory()) {
    throw new Error(`Unsafe workspace shadow directory: ${dir}`);
  }
}

export async function shadowWrap(rules: Rule[], env: NodeJS.ProcessEnv): Promise<LaunchWrap> {
  const bwrap = await findExecutableOnPath("bwrap", env);
  if (!bwrap || !path.isAbsolute(bwrap)) throw new Error("Workspace shadows require Bubblewrap");
  const args = ["--dev-bind", "/", "/"];
  for (const { target, source, readOnly } of rules) {
    await checkDirectory(target);
    if (source) {
      await checkDirectory(source);
      args.push(readOnly ? "--ro-bind" : "--bind", source, target);
    } else {
      args.push("--perms", "0700", "--tmpfs", target);
      if (readOnly) args.push("--remount-ro", target);
    }
  }
  return [bwrap, ...args, "--"];
}
