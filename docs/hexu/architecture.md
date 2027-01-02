# hexu-paseo architecture

## Summary

This document explains how `hexu-paseo` (`0.23.3-hexu`) integrates behind the `hexu-server` gateway, where Hexu naming meets Paseo interop boundaries, and how Hexu-specific backend subsystems work in current `0.23.3-hexu` source: the `WasmServerHost` ABI v1 plugin runtime, plugin context-budget measurement and storage management, TurboPaseo binary wire transport (TP3), and warm-standby daemon handover.

Back to [docs/hexu/README.md](README.md) · [docs/README.md](../README.md).

## Table of Contents

- [Gateway connection](#gateway-connection)
- [Naming and interop boundaries](#naming-and-interop-boundaries)
- [Plugin host, WASM server runtime, and context stats](#plugin-host-wasm-server-runtime-and-context-stats)
- [TurboPaseo binary wire transport (TP3)](#turbopaseo-binary-wire-transport-tp3)
- [Warm-standby handover and daemon reliability](#warm-standby-handover-and-daemon-reliability)
- [Orchestration, terminals, and voice additions](#orchestration-terminals-and-voice-additions)
- [Protocol compatibility contract](#protocol-compatibility-contract)

## Gateway connection

The `hexu-server` self-extracting launcher unpacks the Tokio gateway, the `hexu-paseo` CLI and helper binaries, and bundled plugins. Non-daemon subcommands pass through to the sibling `hexu-paseo` CLI.

In daemon mode (`hexu-server daemon run`), the gateway uses `PaseoBackend` (implementing its `Backend` trait) to supervise `hexu-paseo-daemon`, which in turn runs `hexu-paseo-worker`. For a loopback TCP listener (default `127.0.0.1:6767`), the gateway accepts client connections and proxies bytes bidirectionally to the worker on a private loopback port. External, Unix socket, named pipe, and relay listeners are served directly by the backend.

```mermaid
flowchart LR
    cli["hexu CLI"] <-->|Loopback TCP| gateway["hexu-server (Tokio gateway)"]
    ui["hexu-ui"] <--> gateway
    gateway -->|Supervises| daemon["hexu-paseo-daemon"]
    daemon -->|Runs| worker["hexu-paseo-worker"]
    gateway <-->|Private loopback TCP| worker
```

Gateway bundles release under `hexu-server-v*` in `hexuai/hexu-server`, independently of `hexu-paseo-v*` backend releases. See the [server architecture](https://github.com/hexuai/hexu-server/blob/main/docs/architecture.md) and [platform architecture](https://github.com/hexuai/hexu/blob/main/docs/architecture.md) for cross-repo boundaries.

## Naming and interop boundaries

Hexu uses `hexu-*` names for Hexu-owned executables and paths while keeping upstream Paseo names strictly at protocol, package, and runtime interop boundaries (per [hexuai/hexu-brand](https://github.com/hexuai/hexu-brand)):

| Boundary                    | Hexu-owned naming                                                                                    | Preserved Paseo interop                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Backend and gateway         | `hexu-paseo` and `hexu-server` executables, `hexu-server-<os>-<arch>` downloads                      | `@getpaseo/*` npm workspace package names                                           |
| Daemon and worker helpers   | `hexu-paseo-daemon`, `hexu-paseo-worker`, `hexu-paseo-terminal-worker`                               | Fallback resolution for upstream `paseo-*` helper names                             |
| Speech and plugin helpers   | `hexu-paseo-speech-worker`, `hexu-paseo-transcribe`, `hexu-paseo-plugin-compiler`, `hexu-paseo-wasm` | Legacy name fallback for speech worker and plugin compiler                          |
| Native libraries            | `libhexu-paseo-pty`, `libhexu-paseo-sherpa`                                                          | Legacy name fallback for the PTY library                                            |
| Worker flags and markers    | Release directory layout under `opt/hexu/current`                                                    | `--paseo-terminal-worker`, `paseo-terminal-worker-runtime.json`, `PASEO_WORKER_BIN` |
| Data directory and registry | `~/.hexu/paseo` (links to upstream home), `PASEO_PLUGIN_REGISTRY`                                    | `~/.paseo`, `PASEO_HOME`, `PASEO_LISTEN`, default `https://plugins.paseo.sh`        |
| Wire protocol               | Feature-gated extensions (`warmHandover`, `pluginStorage`) and TP3 binary transport                  | Upstream JSON WebSocket protocol, `server_info.features.*`, `COMPAT(name)` shims    |

## Plugin host, WASM server runtime, and context stats

`hexu-paseo` extends the upstream plugin host ([../plugins.md](../plugins.md)) with four Hexu backend capabilities:

### `WasmServerHost` (ABI v1)

Implemented in [wasm-server-host.ts](../../packages/server/src/server/plugins/wasm-server-host.ts), [wasm-server-process.ts](../../packages/server/src/server/plugins/wasm-server-process.ts), [wasm-native.ts](../../packages/server/src/server/plugins/wasm-native.ts), [wasm-settings.ts](../../packages/server/src/server/plugins/wasm-settings.ts), and [wasm-loopback-http.ts](../../packages/server/src/server/plugins/wasm-loopback-http.ts):

- **Manifest contract (`paseo-plugin.json`):** Declares `"wasm": { "abi": 1, "server": "<rel>.wasm", "ui": "<rel>.wasm" }` (at least one role required; mutually exclusive with `build` commands in [manifest.ts](../../packages/server/src/server/plugins/manifest.ts)).
- **Disposable isolation:** Each `server.wasm` plugin runs in a disposable per-plugin child process with `env: {}` (forked Node worker in JS mode, or sibling `hexu-paseo-wasm` over newline-delimited JSON pipes in native builds with a 2 MiB frame cap). Any trap or timeout kills the child; the next call restarts cleanly from in-memory bytes.
- **Pre-instantiation ABI validation:** Modules must be `<= 512 KiB`, contain no start section (section 8), declare exactly one 32-bit linear memory with an explicit maximum `<= 256` pages (16 MiB), and declare at most one optional `funcref` table with an explicit maximum `<= 4,096` entries.
- **Guest exports and host imports:** Guests export `memory`, `hexu_input_v1() -> i32`, `hexu_eval_v1(len: i32) -> i64` (packed `(offset << 32) | len`), and optional `hexu_server_shutdown()`. Only four `"env"` imports are allowed (`hexu_host_log`, `hexu_host_kv_get`, `hexu_host_kv_set`, `hexu_host_now_ms`), capped at 128 calls per evaluation, with zero WASI or raw socket/filesystem imports.
- **Limits and atomic persistence:** UTF-8 JSON requests/responses are capped at `512 KiB` (nesting depth `<= 32`), cold startup timeout is `3 s`, subsequent calls time out at `1 s`, and the serial lane queues at most `32` calls. KV storage is capped at `64` keys and `65,536` serialized bytes and persisted atomically to `wasm-kv.json` (`0600`) after successful calls.
- **Discovery and versioned settings:** `{"method":"hexu.manifest"}` registers up to 32 RPC methods, up to 32 flat-schema agent tools, and an optional host-managed `stringMap` setting (`<= 256` entries, `<= 512 KiB`) with read/write/reset RPCs and live subscriptions.
- **Opt-in `loopbackHttp` capability:** `{"method":"hexu.capabilities"}` can register `loopbackHttp` (`configMethod`, `requestMethod`, `continueMethod`). The host binds strictly to `127.0.0.1:<port>`, checks loopback remote addresses, caps bodies at `256 KiB`, passes up to 4 allowlisted environment keys, and mediates up to 16 streaming `provider_turn` steps per HTTP request.

### Plugin context stats and storage lifecycle

- **Per-plugin `contextStats` ([context-stats.ts](../../packages/server/src/server/plugins/context-stats.ts)):** Tracks `systemPromptBytes`, `toolCount`, `toolSchemaBytes`, `totalBytes`, `totalTokens` (`Math.ceil(bytes / 4)`), up to 20 largest tool entries, and `measuredAgents` per plugin, attributing final appended system-prompt entries accurately across plugins and returning `contextStats` on plugin list/catalog payloads.
- **Preserved and manageable plugin storage ([legacy-storage.ts](../../packages/server/src/server/plugins/legacy-storage.ts), [storage.ts](../../packages/server/src/server/plugins/storage.ts)):** Preserves plugin data directories across removal and legacy ID changes, and exposes `server_info.features.pluginStorage` RPCs for inspecting and managing plugin storage safely.
- **Startup synchronization and eager tools:** RPC dispatch waits for plugin startup before routing calls, cached plugin startup avoids blocking, and plugins can expose eager agent tools in the prompt from turn start.

## TurboPaseo binary wire transport (TP3)

Implemented in [turbopaseo.ts](../../packages/protocol/src/turbopaseo.ts), [turbopaseo-node.ts](../../packages/protocol/src/turbopaseo-node.ts), [websocket-server.ts](../../packages/server/src/server/websocket-server.ts), and [relay-transport.ts](../../packages/server/src/server/relay-transport.ts):

- **Framing and negotiation:** Uses WebSocket subprotocol `"turbopaseo"` (and relay header `x-turbopaseo-protocol: "1"` or `"3"`) plus client capability negotiation in `hello`. Frames begin with magic byte `0x54` (`'T'`), disjoint from standard Paseo binary opcodes (`0x01..0x43`), and cap at `32 MiB`.
- **Compression and batching:** Supports TP3 (`TP_FLAG_V3`) and backwards-compatible TP1, message batching (`TP_FLAG_BATCH`), stateless string interning (`TP_FLAG_STATELESS_INTERN`), rolling 64 KiB LZ4 stream dictionaries pre-seeded with `TP3_STATIC_DICT`, and a shared 2 KiB RFC 8878 Zstd dictionary (`dictID 0x54503301`) for WAN frames (`>= 2,048` bytes), with optional native N-API LZ4 acceleration.
- **Delta hints and local IPC:** Stamps `TP3_AGENT_DIRTY` and workspace dirty bitmasks on agent/workspace upserts and supports `Tp3UnixSocketAdapter` for local Unix-socket transport.
- **Graceful downgrade:** If a relay or client does not confirm `turbopaseo`, the daemon and relay transport downgrade cleanly to standard Paseo JSON framing without dropping the session.

## Warm-standby handover and daemon reliability

Implemented across [bootstrap.ts](../../packages/server/src/server/bootstrap.ts), [daemon-worker.ts](../../packages/server/src/server/daemon-worker.ts), [supervisor.ts](../../packages/server/scripts/supervisor.ts), and [native-worker-resolution.ts](../../packages/server/scripts/native-worker-resolution.ts):

- **Warm-standby boot and atomic activation (`server_info.features.warmHandover`):** Boots a warm-standby worker, signals event-driven warm readiness, quiesces the outgoing worker, and activates the replacement atomically so active coding agents stay alive across daemon handover.
- **Hot-reload resilience:** Retains the active daemon configuration if a hot reload fails validation.
- **Native worker resolution:** Resolves `hexu-paseo-*` native helper binaries through `opt/hexu/current` with automatic fallback to upstream `paseo-*` names.
- **SQLite and I/O hardening:** Reads only selected SQLite timeline text chunks in active sequence order, stops source writes cleanly on peer disconnect, and defaults daemon Git commands to regular `git`.

## Orchestration, terminals, and voice additions

- **`detach_agent` MCP tool:** Detaches agents locally or on a remote `serverId` with short-ID resolution, lineage checks, workspace update broadcasts, and parent-bound subscription cleanup ([public-docs/reference/mcp.md](../../public-docs/reference/mcp.md)).
- **Workspace boards and swarm steering:** Board posts, pins, threads, LAN workspace controls, mention steering without replacing active turns, and permission-checked board actions.
- **Microagent provider:** Adds the microagent provider alongside upstream providers and hardens provider lifecycles, ACP follow-up preservation when steering is blocked, subagent recognition, and Vertex AI Claude model validation.
- **Terminals and voice:** Byte-offset terminal output resume, reverse loopback port forwarding, private uploads, opt-in clipboard sync, and live local dictation with CPU thread capping.

## Protocol compatibility contract

In Hexu, `hexu-paseo` continues to own the Paseo service identity, device pairing and admission, and end-to-end encrypted relay transport. Every protocol change in [packages/protocol/](../../packages/protocol/) must follow [../protocol-compatibility.md](../protocol-compatibility.md):

1. Keep wire compatibility bidirectional between newer `hexu-ui` clients and stock Paseo daemons, and between stock Paseo clients and `hexu-paseo`.
2. Gate optional capabilities behind `server_info.features.*`.
3. Mark temporary shims with `COMPAT(name)` so they can be retired once minimum supported versions advance.
4. Keep upstream daemon subsystems documented once in [../architecture.md](../architecture.md), [../data-model.md](../data-model.md), and [../agent-lifecycle.md](../agent-lifecycle.md) instead of duplicating them here.
