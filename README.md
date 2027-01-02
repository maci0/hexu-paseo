# hexu-paseo

## Summary

Use `hexu-paseo` to run, develop, and test the Paseo-compatible backend daemon for [hexu](https://hexu.ai). Branch `0.23.3-hexu` tracks upstream [Paseo](https://github.com/getpaseo/paseo) `v0.23.3` and adds Hexu's WebAssembly server plugin host (`WasmServerHost` ABI v1), plugin context-budget measurement, TurboPaseo binary wire transport (TP3), warm-standby daemon handover, and workspace board orchestration while preserving bidirectional wire compatibility with stock Paseo clients.

- **Documentation index:** [docs/README.md](docs/README.md) (separates Hexu-maintained docs from upstream Paseo reference docs)
- **Hexu backend hub:** [docs/hexu/README.md](docs/hexu/README.md)
- **Upstream Paseo overview:** [README.upstream.md](README.upstream.md) (kept intact for upstream reference)
- **Contributing and security:** [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md)

## What `0.23.3-hexu` adds over upstream `v0.23.3`

- **Sandboxed WebAssembly server plugins (`WasmServerHost` ABI v1):** Executes `server.wasm` guests in a disposable per-plugin child process (or `hexu-paseo-wasm` on native builds) with bounded 512 KiB modules, up to 16 MiB linear memory, four `env` host imports, atomic `0600` KV storage, versioned `stringMap` settings, and opt-in host-mediated `127.0.0.1` `loopbackHttp` with provider-turn streaming.
- **Plugin observability and storage:** Measures per-plugin `contextStats` (system prompt and tool schema bytes/tokens), preserves plugin data across removal and legacy ID changes, and exposes `pluginStorage` management RPCs.
- **TurboPaseo binary wire protocol (TP3):** Negotiates `turbopaseo` WebSocket and Unix-socket binary framing (`0x54` magic prefix, rolling 64 KiB LZ4 dictionary, Zstd WAN dictionary, batching, dirty bitmasks) while downgrading cleanly to standard JSON for stock clients and legacy relays.
- **Warm-standby daemon handover (`warmHandover`):** Boots a warm-standby worker, activates atomically, quiesces handover without dropping active agent sessions, and retains the active daemon config if a hot reload fails.
- **Multi-agent orchestration and remote workflows:** Adds `detach_agent` MCP, workspace boards and swarm steering, eager agent tools, the microagent provider, live local dictation, terminal byte-offset resume, and reverse loopback port forwarding.

See [docs/hexu/architecture.md](docs/hexu/architecture.md) for process boundaries, naming/interop rules, and exact subsystem contracts.

## Quickstart

Requires Node.js 22.16 or newer and `npm`. Local development uses an isolated daemon on `127.0.0.1:6768` backed by `.dev/paseo-home`. Never stop or restart a live daemon on port `6767`.

```sh
# Install server-stack workspaces
npm ci --include-workspace-root \
  --workspace=@getpaseo/protocol --workspace=@getpaseo/relay \
  --workspace=@getpaseo/highlight --workspace=@getpaseo/plugin \
  --workspace=@getpaseo/client --workspace=@getpaseo/builtin-plugins \
  --workspace=@getpaseo/server --workspace=@getpaseo/cli

# Build and typecheck the backend stack
npm run build:server
npm run typecheck:server

# Start an isolated dev daemon on 127.0.0.1:6768
npm run dev:server

# Run a targeted unit test (never run the full suite locally)
npx vitest run packages/server/src/server/plugins/wasm-server-host.test.ts --bail=1
```

## Documentation map

| Document                                               | Scope                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| [docs/README.md](docs/README.md)                       | Master documentation index separating Hexu-maintained docs from upstream Paseo reference docs           |
| [docs/hexu/README.md](docs/hexu/README.md)             | Hexu backend quickstart, directory ownership, and links to upstream specs                               |
| [docs/hexu/architecture.md](docs/hexu/architecture.md) | Gateway connection, helper naming, WASM server host, TurboPaseo TP3, context stats, and handover        |
| [docs/hexu/development.md](docs/hexu/development.md)   | Guardrails, build/lint/test commands, upstream sync discipline, and Hexu CI/release workflows           |
| [docs/hexu/testing.md](docs/hexu/testing.md)           | Stock upstream Paseo client and browser interoperability verification (`./scripts/hexu/interop/run.sh`) |
| [docs/hexu/roadmap.md](docs/hexu/roadmap.md)           | Current `0.23.3-hexu` baseline, active backend tracks, and non-goals                                    |
| [docs/hexu/AGENTS.md](docs/hexu/AGENTS.md)             | Repository rules, documentation standards, and release-note policy                                      |

## License

Apache-2.0. See [LICENSE](LICENSE).
