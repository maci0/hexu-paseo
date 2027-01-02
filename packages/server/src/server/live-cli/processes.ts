import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { windowsProcesses, closeWindow } from "./windows.js";

export interface ProcessRow {
  pid: number;
  parent: number;
  start: string;
  startedAt: number;
  argv: string[];
  cwd?: string;
  files?: string[];
  managed?: boolean;
  busy?: boolean;
}

const run = promisify(execFile);
export async function output(cmd: string, args: string[]): Promise<string> {
  const { stdout } = await run(cmd, args, {
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 16 << 20,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

const providers = new Set(["claude", "codex", "opencode", "grok", "pi", "omp", "gemini"]);
function executable(arg: string) {
  return basename(arg.replaceAll("\\", "/"))
    .toLowerCase()
    .replace(/\.(exe|cmd|c?js|mjs|py)$/, "");
}

// Only inspect the executable or an interpreter's script, never an arbitrary argument.
export function providerFor(argv: string[]): string | undefined {
  const first = executable(argv[0] ?? "");
  const script = /^(node|bun|python[0-9.]*)$/.test(first) ? (argv[1] ?? "") : (argv[0] ?? "");
  let name = executable(script);
  if (name === "cli" && /[\\/]claude-code[\\/]/.test(script)) name = "claude";
  if (name === "cli" && /[\\/]pi-coding-agent[\\/]/.test(script)) name = "pi";
  if (
    !providers.has(name) ||
    argv.some((arg) =>
      [
        "app-server",
        "exec",
        "mcp-server",
        "serve",
        "--print",
        "--version",
        "--help",
        "--output-format",
      ].includes(arg),
    )
  )
    return;
  return name;
}

export function external(rows: ProcessRow[], daemon = process.pid) {
  const parents = new Map(rows.map((row) => [row.pid, row]));
  const roots = new Set([daemon]);
  // Include a supervising daemon, but never claim a shared shell or init.
  let parent = parents.get(daemon)?.parent;
  while (parent && parent > 1 && !roots.has(parent)) {
    const row = parents.get(parent);
    if (
      !row ||
      !row.argv
        .slice(0, 3)
        .some((arg) =>
          /(?:paseo|hexu)[-./\\].*(?:supervisor|daemon)|^(?:paseo|hexu)(?:\.exe)?$/i.test(arg),
        )
    )
      break;
    roots.add(parent);
    parent = row.parent;
  }
  const hasChildren = new Set(rows.map((row) => row.parent));
  return rows.flatMap((row) => {
    const provider = providerFor(row.argv);
    if (!provider || row.pid <= 1 || !row.start || row.managed) return [];
    const visited = new Set<number>();
    for (let id = row.pid; id > 1; id = parents.get(id)?.parent ?? 0) {
      if (roots.has(id) || visited.has(id) || parents.get(id)?.managed) return [];
      visited.add(id);
    }
    // npm launchers can wrap a native CLI. Only the leaf owns the conversation.
    if (rows.some((child) => child.parent === row.pid && providerFor(child.argv) === provider))
      return [];
    return [{ ...row, provider, busy: hasChildren.has(row.pid) }];
  });
}

export function parseStat(input: string) {
  const fields = input
    .slice(input.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
  return { parent: Number(fields[1]), start: fields[19], zombie: fields[0] === "Z" };
}

const marker = /^(?:HEXU|PASEO)_AGENT_ID=/;
async function linuxProcesses(): Promise<ProcessRow[]> {
  const ticks = Number(await output("getconf", ["CLK_TCK"]).catch(() => "100"));
  const boot = Date.now() - Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]) * 1000;
  const ids = (await readdir("/proc")).filter((id) => /^\d+$/.test(id));
  const rows: ProcessRow[] = [];
  for (let n = 0; n < ids.length; n += 32) {
    await Promise.all(
      ids.slice(n, n + 32).map(async (id) => {
        const dir = "/proc/" + id;
        try {
          if ((await stat(dir)).uid !== process.getuid?.()) return;
          const { parent, start, zombie } = parseStat(await readFile(dir + "/stat", "utf8"));
          if (!start || zombie) return;
          const argv = (await readFile(dir + "/cmdline", "utf8")).split("\0").filter(Boolean);
          const row: ProcessRow = {
            pid: Number(id),
            parent,
            start,
            startedAt: boot + (Number(start) * 1000) / ticks,
            argv,
          };
          rows.push(row);
          if (!providerFor(argv)) return;
          row.managed = true;
          const env = await readFile(dir + "/environ", "utf8");
          if (env.split("\0").some((key) => marker.test(key))) return;
          const comm = (await readFile(dir + "/comm", "utf8")).trim();
          if (!comm) return;
          row.cwd = await readlink(dir + "/cwd");
          const fds = await readdir(dir + "/fd");
          row.files = [];
          for (const fd of fds) {
            const file = await readlink(dir + "/fd/" + fd).catch(() => "");
            if (/\.(jsonl|sqlite3?|db)$/.test(file)) row.files.push(file);
          }
          row.managed = parseStat(await readFile(dir + "/stat", "utf8")).start !== start;
        } catch {
          // A process can disappear or deny access at any point. Never offer it.
        }
      }),
    );
  }
  return rows;
}

export function splitArgs(command: string): string[] {
  return (command.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((arg) => arg.replaceAll('"', ""));
}

export function parsePs(text: string): ProcessRow[] {
  return text.split("\n").flatMap((line) => {
    const match = line.match(
      /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/,
    );
    if (!match) return [];
    const [, pid, parent, start, command] = match;
    const startedAt = Date.parse(start!);
    if (!Number.isFinite(startedAt)) return [];
    return [
      {
        pid: Number(pid),
        parent: Number(parent),
        start: start!,
        startedAt,
        argv: splitArgs(command!),
      },
    ];
  });
}

export function parseLsof(text: string) {
  const files: string[] = [];
  let cwd: string | undefined;
  let fd = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("f")) fd = line.slice(1);
    if (line.startsWith("n") && line[1] === "/") {
      if (fd === "cwd") cwd = line.slice(1);
      else if (/\.(jsonl|db|sqlite3?)$/.test(line)) files.push(line.slice(1));
    }
  }
  return { cwd, files };
}

async function macProcesses() {
  const rows = parsePs(
    await output("/bin/ps", [
      "-ww",
      "-U",
      String(process.getuid!()),
      "-o",
      "pid=,ppid=,lstart=,command=",
    ]),
  );
  await Promise.all(
    rows
      .filter((row) => providerFor(row.argv))
      .map(async (row) => {
        const id = String(row.pid);
        const env = await output("/bin/ps", ["eww", "-p", id, "-o", "command="]).catch(() => "");
        row.managed = !env || /(?:^|\s)(HEXU|PASEO)_AGENT_ID=/.test(env);
        if (row.managed) return;
        Object.assign(
          row,
          parseLsof(
            await output("/usr/sbin/lsof", ["-nP", "-a", "-p", id, "-Ffn"]).catch(() => ""),
          ),
        );
      }),
  );
  return rows;
}

export async function processes() {
  if (process.platform === "linux") return external(await linuxProcesses());
  if (process.platform === "darwin") return external(await macProcesses());
  if (process.platform === "win32") return external(await windowsProcesses());
  return [];
}

export function sameIdentity(a: ProcessRow, b: ProcessRow) {
  return (
    a.pid === b.pid &&
    a.start === b.start &&
    a.cwd === b.cwd &&
    JSON.stringify(a.argv) === JSON.stringify(b.argv) &&
    !b.managed
  );
}

// Pin the process before the last identity check. A check followed by kill(pid)
// alone would still allow PID reuse between the two system calls.
const linuxClose = String.raw`
import os,sys,signal,pathlib,json
pid=int(sys.argv[1])
fd=os.pidfd_open(pid)
p=pathlib.Path('/proc')/str(pid)
argv=[os.fsdecode(s) for s in (p/'cmdline').read_bytes().split(b'\0') if s]
env=(p/'environ').read_bytes().split(b'\0')
if (p/'stat').read_text().rsplit(')',1)[1].split()[19]!=sys.argv[2] or argv!=json.loads(sys.stdin.readline()) or any(k.startswith((b'HEXU_AGENT_ID=',b'PASEO_AGENT_ID=')) for k in env):
    sys.exit(1)
if any(f.read_bytes().strip() for f in (p/'task').glob('*/children')):
    sys.exit(1)
if os.stat(sys.argv[3]).st_mtime_ns!=int(sys.argv[4]):
    sys.exit(1)
signal.pidfd_send_signal(fd,signal.SIGTERM)
`;

export async function gracefulExit(row: ProcessRow, file: string, modified: bigint) {
  const id = String(row.pid);
  try {
    if (process.platform === "win32") {
      if (await closeWindow(row, file, modified)) return;
    } else if (process.platform === "linux") {
      await new Promise<void>((resolve, reject) => {
        const child = execFile(
          "/usr/bin/python3",
          ["-I", "-c", linuxClose, id, row.start, file, String(modified)],
          { timeout: 3000 },
          (error) => {
            if (error) reject(error);
            else resolve();
          },
        );
        child.stdin?.on("error", () => child.stdin?.destroy()).end(JSON.stringify(row.argv) + "\n");
      });
    } else {
      const current = parsePs(
        await output("/bin/ps", ["-ww", "-p", id, "-o", "pid=,ppid=,lstart=,command="]),
      )[0];
      if (
        !current ||
        !sameIdentity(row, { ...current, cwd: row.cwd }) ||
        (await stat(file, { bigint: true })).mtimeNs !== modified
      )
        throw new Error();
      process.kill(row.pid, "SIGTERM");
    }
  } catch {
    throw new Error(
      "Could not safely close PID " +
        id +
        ". Check its identity and activity, then close it manually and retry import.",
    );
  }
  // Windows already waited on the verified process handle.
  const until = Date.now() + (process.platform === "win32" ? 0 : 5000);
  while (Date.now() < until) {
    try {
      process.kill(row.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    await sleep(100);
  }
  throw new Error(
    "PID " + id + " is still running. Import rolled back. Close it and retry in Session Import.",
  );
}
