import { output, providerFor, splitArgs, type ProcessRow } from "./processes.js";

interface CimProcess {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  ExecutablePath?: string;
  CommandLine?: string;
  CreationDate: string;
}

const encoding =
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference='Stop'; ";
function powershell(script: string) {
  return output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", encoding + script]);
}

export function parseCim(json: string): ProcessRow[] {
  const result = JSON.parse(json.replace(/^\uFEFF/, "") || "[]");
  const rows: CimProcess[] = Array.isArray(result) ? result : [result];
  return rows
    .filter((row) => row?.ProcessId && row.CreationDate)
    .map((row) => {
      const argv = splitArgs(row.CommandLine ?? "");
      if (row.ExecutablePath && argv.length) argv[0] = row.ExecutablePath;
      return {
        pid: row.ProcessId,
        parent: row.ParentProcessId,
        argv,
        start: row.CreationDate,
        startedAt: Date.parse(row.CreationDate),
        managed:
          !row.ExecutablePath || !row.CommandLine || !Number.isFinite(Date.parse(row.CreationDate)),
      };
    });
}

// CIM has no current directory. If installed, psutil reads only same-user CLI
// candidates. No environment values or command lines cross the RPC boundary.
const inspect = String.raw`
import json,sys,psutil
rows={}
for arg in sys.argv[1:]:
    try:
        p=psutil.Process(int(arg))
        env=p.environ()
        rows[arg]=[p.cwd(), 'HEXU_AGENT_ID' in env or 'PASEO_AGENT_ID' in env]
    except (psutil.Error,OSError): pass
print(json.dumps(rows))
`;

export async function windowsProcesses() {
  const rows = parseCim(
    await powershell(String.raw`
    $sid=(Get-Process -Id $PID).SessionId
    Get-CimInstance Win32_Process -Filter "SessionId=$sid" |
      Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,@{n='CreationDate';e={$_.CreationDate.ToUniversalTime().ToString('o')}} |
      ConvertTo-Json -Compress
  `),
  );
  const candidates = rows.filter((row) => !row.managed && providerFor(row.argv));
  if (candidates.length) {
    const extra = await output("python.exe", [
      "-I",
      "-c",
      inspect,
      ...candidates.map((r) => String(r.pid)),
    ]).catch(() => "{}");
    const details: Record<string, [string, boolean]> = JSON.parse(extra);
    for (const row of candidates) {
      const entry = details[row.pid];
      if (entry) [row.cwd, row.managed] = entry;
      else if (extra !== "{}") row.managed = true;
    }
  }
  return rows;
}

export async function closeWindow(row: ProcessRow, file: string, modified: bigint) {
  // Hold an open handle across the final CIM query and close. Windows cannot
  // recycle the process object while that handle exists. Never close a tree.
  const data = Buffer.from(
    JSON.stringify({
      pid: row.pid,
      start: row.start,
      file,
      ticks: String(modified / 100n + 116444736000000000n),
      executable: row.argv[0],
      args: row.argv.slice(1),
    }),
  ).toString("base64");
  const result = await powershell(String.raw`
    $r=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json
    $p=Get-Process -Id $r.pid
    $null=$p.Handle
    $c=Get-CimInstance Win32_Process -Filter "ProcessId=$($r.pid)"
    if($p.HasExited -or $c.CreationDate.ToUniversalTime().ToString('o') -ne $r.start -or $c.ExecutablePath -ne $r.executable) {throw 'Process changed'}
    $a=@([regex]::Matches($c.CommandLine,'(?:[^\s"]+|"[^"]*")+') | Select-Object -Skip 1 | ForEach-Object {$_.Value.Replace('"','')})
    if (($a -join [char]0) -cne ($r.args -join [char]0)) {throw 'Command changed'}
    if(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($r.pid)") {throw 'Active tool'}
    if([IO.File]::GetLastWriteTimeUtc($r.file).ToFileTimeUtc() -ne [long]$r.ticks) {throw 'History changed'}
    if(!$p.CloseMainWindow() -and !$p.HasExited) {
      & "$env:SystemRoot\System32\taskkill.exe" /PID $r.pid | Out-Null
    }
    $p.WaitForExit(5000)
    $p.Dispose()
  `);
  return result.trim() === "True";
}
