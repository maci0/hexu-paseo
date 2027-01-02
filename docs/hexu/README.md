# hexu-paseo documentation

## Summary

Use `hexu-paseo` to run and extend the Paseo-compatible backend for [hexu](https://github.com/hexuai/hexu). Branch `0.23.3-hexu` tracks upstream [Paseo](https://github.com/getpaseo/paseo) `v0.23.3` and delivers agent orchestration, terminal sessions, live local dictation, TypeScript and WebAssembly (`WasmServerHost` ABI v1) plugins, TurboPaseo TP3 binary transport, and warm-standby handover.

In Hexu, the `hexu-server` gateway supervises the bundled `hexu-paseo-daemon` as a sibling process and delegates non-daemon subcommands to `hexu-paseo`. See [architecture.md](architecture.md) for process, naming, and protocol boundaries, and [docs/README.md](../README.md) for the complete index separating Hexu-maintained docs from upstream Paseo reference docs.

## Quickstart

Requires Node.js 22.16 or newer and `npm`. Local development uses `.dev/paseo-home` on `127.0.0.1:6768`. Never stop or restart a running daemon on port `6767`.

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

# Run a single test file (never run the full suite locally)
npx vitest run packages/server/scripts/native-worker-resolution.test.ts --bail=1
```

See [development.md](development.md) for dev daemon startup, lint/format checks, CI workflows, and release tags, and [testing.md](testing.md) for stock Paseo client and browser interoperability verification.

## Hexu backend docs

| Document                           | Scope                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [architecture.md](architecture.md) | Gateway connection, bundled helpers, WASM server host, TurboPaseo TP3, context stats, warm handover, and interop boundaries |
| [development.md](development.md)   | Local build, test, lint, upstream sync discipline, and standalone CI/release pipelines                                      |
| [testing.md](testing.md)           | Stock Paseo client and Playwright browser compatibility suite (`./scripts/hexu/interop/run.sh`)                             |
| [roadmap.md](roadmap.md)           | Current `0.23.3-hexu` baseline, active backend tracks, and non-goals                                                        |
| [AGENTS.md](AGENTS.md)             | Repository rules, documentation standards, and release notes and changelog standards                                        |

## Directory ownership

| Path                                                                                       | Ownership             | Notes                                                                            |
| ------------------------------------------------------------------------------------------ | --------------------- | -------------------------------------------------------------------------------- |
| [docs/hexu/](README.md)                                                                    | Hexu-owned            | Hexu backend docs kept isolated for conflict-free upstream syncs                 |
| [docs/README.md](../README.md)                                                             | Hexu-owned            | Top-level docs index separating Hexu docs from upstream Paseo docs               |
| [.github/workflows/hexu-paseo-ci.yml](../../.github/workflows/hexu-paseo-ci.yml)           | Hexu-owned            | Standalone CI for the server/CLI stack and `WasmServerHost`                      |
| [.github/workflows/stock-interop.yml](../../.github/workflows/stock-interop.yml)           | Hexu-owned            | Stock Paseo client and browser compatibility workflow                            |
| [.github/workflows/hexu-paseo-release.yml](../../.github/workflows/hexu-paseo-release.yml) | Hexu-owned            | Standalone backend releases tagged `hexu-paseo-v*`                               |
| [packages/server/](../../packages/server/)                                                 | Upstream + fork delta | Daemon, WebSocket API, MCP server, providers, WASM plugin host, terminals, voice |
| [packages/protocol/](../../packages/protocol/)                                             | Upstream + fork delta | Wire schemas, TurboPaseo TP3 codec, and feature flags                            |
| [packages/client/](../../packages/client/)                                                 | Upstream + fork delta | TypeScript daemon client SDK (`@getpaseo/client`)                                |
| [packages/cli/](../../packages/cli/)                                                       | Upstream + fork delta | `paseo` CLI compatibility layer                                                  |
| [packages/relay/](../../packages/relay/)                                                   | Upstream + fork delta | End-to-end encrypted relay transport                                             |
| [packages/plugin/](../../packages/plugin/)                                                 | Upstream + fork delta | Plugin SDK and runtime contracts                                                 |
| [packages/highlight/](../../packages/highlight/)                                           | Upstream              | Syntax highlighting package                                                      |
| [plugins/](../../plugins/)                                                                 | Upstream + fork delta | Built-in providers, usage sources, and workspace plugins                         |
| [skills/](../../skills/)                                                                   | Upstream + fork delta | Bundled `paseo` and `paseo-board` agent skills                                   |

## Upstream Paseo references

Upstream internal docs in `docs/` remain the single source of truth for shared Paseo subsystems. See [docs/README.md](../README.md#upstream-paseo-internal-reference-documentation-docs) for the full categorized directory.

For hexu naming, logo, and voice standards, see [hexuai/hexu-brand](https://github.com/hexuai/hexu-brand).
