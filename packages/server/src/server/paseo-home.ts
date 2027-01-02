import os from "node:os";
import path from "node:path";

function expandHomeDir(input: string): string {
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  if (input === "~") {
    return os.homedir();
  }
  return input;
}

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  // A blank value counts as unset: path.resolve("") is the working directory.
  const hexuHome = env.HEXU_HOME?.trim();
  if (hexuHome) {
    return path.join(path.resolve(expandHomeDir(hexuHome)), "server", "paseo");
  }
  const paseoHome = env.PASEO_HOME?.trim();
  const configured = paseoHome || "~/.paseo";
  return path.resolve(expandHomeDir(configured));
}
