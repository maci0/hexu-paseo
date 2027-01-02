# hexu-paseo architecture

`hexu-paseo` is the first backend for [hexu](https://github.com/hexuai/hexu). It follows upstream [Paseo](https://github.com/getpaseo/paseo) `v0.23.2` on branch `0.23.2-tp` and owns the daemon runtime, protocol schemas, provider adapters, MCP server, terminal workers, and relay client.

Back to [docs/hexu/README.md](README.md).

## Gateway connection

The Hexu 1.0 self-extracting launcher unpacks the Tokio gateway, the `hexu-paseo` CLI and its helpers, and bundled plugins. Non-daemon subcommands pass through to the sibling CLI.

In daemon mode (`hexu-server daemon run`), the gateway uses `PaseoBackend`, an implementation of its `Backend` trait, to start the sibling `hexu-paseo-daemon` supervisor. For a loopback TCP listener (default `127.0.0.1:6767`), the gateway accepts client connections and forwards bytes in both directions to the backend worker on a private loopback port. The backend serves external, Unix socket, named pipe, and additional listeners directly.

```mermaid
flowchart LR
    cli["hexu CLI"] <-->|Loopback TCP| gateway["hexu-server (Tokio gateway)"]
    ui["hexu-ui"] <--> gateway
    gateway -->|Supervises| daemon["hexu-paseo-daemon"]
    daemon -->|Runs| worker["hexu-paseo-worker"]
    gateway <-->|Private loopback TCP| worker
```

The `hexu-server-v1.0.0` release tag versions the gateway bundle independently of the `hexu-paseo-v*` backend releases. See the [server architecture](https://github.com/hexuai/hexu-server/blob/main/docs/architecture.md) for gateway transports, process supervision, and the backend interface used to add future backends. See the [platform architecture](https://github.com/hexuai/hexu/blob/main/docs/architecture.md) for repository and release ownership.

## Naming and interop boundaries

hexu uses hexu names for hexu-owned executables and paths, while keeping upstream Paseo names strictly at protocol, package, and runtime interop boundaries (per [hexuai/hexu-brand](https://github.com/hexuai/hexu-brand)):

| Boundary | hexu-owned naming | Preserved Paseo interop |
| --- | --- | --- |
| Backend and gateway | `hexu-paseo` and `hexu-server` executables, with `hexu-server-<os>-<arch>` download names | `@getpaseo/*` npm workspace package names |
| Daemon and worker helpers | `hexu-paseo-daemon`, `hexu-paseo-worker`, `hexu-paseo-terminal-worker` | Fallback resolution for upstream helper names |
| Speech and plugin helpers | `hexu-paseo-speech-worker`, `hexu-paseo-transcribe`, `hexu-paseo-plugin-compiler` | Legacy name fallback for the speech worker and plugin compiler |
| Native libraries | `libhexu-paseo-pty`, `libhexu-paseo-sherpa` | Legacy name fallback for the PTY library |
| Worker flags and markers | Release directory layout under `opt/hexu/current` | `--paseo-terminal-worker`, `paseo-terminal-worker-runtime.json`, `PASEO_WORKER_BIN` |
| Data directory | `~/.hexu/paseo` (links to upstream home) | `~/.paseo`, `PASEO_HOME`, `PASEO_LISTEN` |
| Wire protocol | Feature-gated extensions and TP3 binary transport | Upstream JSON WebSocket protocol, `server_info.features.*`, `COMPAT(name)` shims |

## Capabilities on `0.23.2-tp` over upstream `0.23.2`

Fork additions stay localized to server, protocol, plugin, and skill seams so upstream merges stay clean:

### Orchestration, MCP, and plugins

- **`detach_agent` MCP tool:** detaches agents locally or on a remote `serverId` with short-ID resolution, lineage checks, workspace update broadcasts, and parent-bound subscription cleanup (documented in [public-docs/reference/mcp.md](../../public-docs/reference/mcp.md)).
- **Workspace boards and swarm bridge:** board posts, pins, threads, LAN workspace controls, and confirmed board deletion with permission-checked server plugin actions.
- **Eager agent tools:** allows plugins to expose agent tools in the prompt from the start of a turn.
- **Microagent provider:** adds the microagent provider alongside upstream agent providers and hardens provider lifecycles, subagent recognition, and Vertex AI Claude model validation.

### Terminals, voice, and reliability

- **Terminal transport and remote workflows:** byte-offset terminal output resume, reverse loopback port forwarding, private uploads, and opt-in clipboard sync.
- **Live local dictation:** streams local dictation text while speaking and caps CPU inference threads to free cores.
- **Graceful daemon handover and worker hot-reload:** keeps active agents alive across daemon handover and resolves native worker binaries through `opt/hexu/current` ([native-worker-resolution.ts](../../packages/server/scripts/native-worker-resolution.ts)).
- **Atomicity and Git defaults:** hardens daemon, workspace, Git, schedule, and skill state transitions; defaults daemon Git commands to regular `git`; aligns storage tests with bounded agent storage.

## Protocol compatibility contract

In Hexu 1.0, `hexu-paseo` continues to own the Paseo service identity, device pairing and admission, and end-to-end encrypted relay transport. The backend handles the wire protocol and application requests. See the [platform roadmap](https://github.com/hexuai/hexu/blob/main/docs/roadmap.md) for planned host services and backend evolution in 1.1 and later.

Every protocol change in [packages/protocol/](../../packages/protocol/) must follow [../protocol-compatibility.md](../protocol-compatibility.md):

1. Keep wire compatibility bidirectional between newer `hexu-ui` clients and standard Paseo daemons, and between older clients and `hexu-paseo`.
2. Gate optional capabilities behind `server_info.features.*`.
3. Mark temporary compatibility shims with `COMPAT(name)` so they can be retired once minimum supported versions advance.
4. Keep upstream daemon subsystems documented once in [../architecture.md](../architecture.md), [../data-model.md](../data-model.md), and [../agent-lifecycle.md](../agent-lifecycle.md) instead of duplicating them here.
